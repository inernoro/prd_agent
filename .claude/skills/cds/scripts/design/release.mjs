#!/usr/bin/env node
// 设计稿件发布的固定流程（程序串起来，智能体不用记步骤、不用算版本号）。
//
//   node release.mjs check    [--dir <稿件目录>] [--full 1,11] [--baseline <实施基线>] [--checkout <CDS 检出>]
//     发布前要过的都在这一条命令里：画面在各种状态和机器上走一遍（states.mjs，G-13）、交接场景用 CDS 同一个运行器在本地跑
//     （handoff-run.mjs，G-12，检出取 --checkout 或 CDS_WEB_CHECKOUT）、模型写的内容拿真实模型跑（model-run.mjs，G-14），再跑门禁。
//     没变的画面和没改的提示词沿用上一次的结果。还会生成 交接清单.md（handoff.mjs）：按目标列验收项、相对实施基线的变化、源码和回复模板。
//     版本号 = versions.json 最后一版 + 1（没有登记过就是 V1；新稿件先写一份空的 versions.json）。
//     先生成 changes/（每个旧版本到这一版的净变化，V1 时为空索引；--full 列出的起点附完整源码差异），再跑门禁 G-01 到 G-14。
//     CDS 发布接口运行同一份判据：本地通过的，不会因为同一条规则再被退回。
//     通过后打印这次该用的发布命令；驳回就按规则编号修，修完重跑。
//
//   node release.mjs sync     [--workspace-credential] [--dir <稿件目录>] [--design <稿件编号>] [--merge]
//     续版前先对齐：别人在你之前发过版本时，从 CDS 取回缺的版本、登记，再和手上的稿子合并（sync.mjs）。
//     check 带 --workspace-credential 时会先看 CDS 有没有更新的版本，有就停下，让你先 sync，不等到发布才被退回。
//
//   node release.mjs register [--workspace-credential] --commit <来源提交> [--design <稿件编号>] [--dir <稿件目录>]
//     发布成功后登记：核对来源提交里的稿件目录和工作区一致，写 versions.json，打本地 tag design/<稿件编号>/v<N>。
//     登记前由程序确认这一版真的完整（不靠智能体自觉）：
//       1. 回读：CDS 上这一版的来源提交等于 --commit，交付文件逐个和来源提交里的字节一致（cdscli design delivery）；
//       2. 交接：有交互验收项或交接场景时，CDS 的交接检查回执是「通过」（cdscli design handoff）。没跑完就等它：机器忙时 CDS 自己排队重试。
//     任何一条不满足就不登记：这一版不算完成。
//     第一次登记（首发后，或给已有稿件补登记）要带 --design；给已有稿件补登记时再加 --version <已发布的最新版>。
//
//   node release.mjs scratch  [--workspace-credential] [--dir <稿件目录>] [--id <TMP-编号>] [--label A] [--note "<这一稿想试什么>"]
//     发非正式版本（临时区）：给人看方向、收反馈，不算交付。不跑自检、不过门禁、不登记 versions.json，也不占正式版本号。
//     把 design.json 指向的原型（默认 dist/index.html）作为新的一稿传进临时区；没带 --id 时先按 design.json 的标题新建一份。
//     CDS 只拒绝凭据、真实邮箱和本部署站点（和 G-08 同一份判据）以及超过 3.8 MiB 的原型。
//     要交付时照常走 check → publish → register；发布成功后用 cdscli design scratch promote 登记转正。
//
// 退出码：0 成功；1 门禁驳回或核对不一致；2 参数错误。
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const started = Date.now();
const tools = path.dirname(fileURLToPath(import.meta.url));
const [command, ...argv] = process.argv.slice(2);
const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const dir = path.resolve(opt('dir') ?? '.');
const fail = (message, code = 2) => { console.error(message); process.exit(code); };
if (!existsSync(path.join(dir, 'design.json'))) fail(`${dir} 里没有 design.json`);
const registryPath = path.join(dir, 'versions.json');
const registry = existsSync(registryPath) ? JSON.parse(readFileSync(registryPath, 'utf8')) : { versions: [] };
const last = registry.versions.at(-1)?.version ?? 0;
const run = (script, args) => spawnSync(process.execPath, [path.join(tools, script), ...args], { stdio: 'inherit' }).status ?? 1;

if (command === 'sync') {
  process.exit(run('sync.mjs', argv));
} else if (command === 'check') {
  const version = last + 1;
  /* 先看 CDS：别人已经发过更新的版本，这时生成差异和跑门禁都是白做 */
  if (argv.includes('--workspace-credential') && registry.design) {
    const out = spawnSync(process.env.CDSCLI_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3'),
      ['-I', '-X', 'utf8', process.env.CDS_DESIGN_CLI ?? path.join(tools, '..', '..', 'cli', 'cdscli.py'), '--workspace-credential', 'design', 'intake'],
      { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, CDSCLI_NO_DRIFT_CHECK: '1' } });
    let history; try { history = JSON.parse(out.stdout).data.designs.find(row => row.designId === registry.design)?.versionHistory; } catch { /* 读不到就照常往下，发布时 CDS 还会核对 */ }
    const newer = (history ?? []).filter(row => row.version > last).map(row => `V${row.version}`);
    /* 登记的提交和 CDS 记的不一样，差异摘要就会被 G-07 退回 */
    const wrong = registry.versions.filter(row => history?.some(known => known.version === row.version && known.sourceCommit && known.sourceCommit !== row.commit)).map(row => `V${row.version}`);
    if (wrong.length) fail(`versions.json 里 ${wrong.join('、')} 的提交和 CDS 记录的发布提交不一样。改成 CDS 记录的那个，本地快照写在 snapshot 里`, 1);
    if (newer.length) fail(`CDS 上已经有 ${newer.join('、')}，是别人发的，你手上还是 V${last}。先运行：node ${path.join(tools, 'release.mjs').split(path.sep).join('/')} sync --workspace-credential --dir ${path.relative(process.cwd(), dir).split(path.sep).join('/') || '.'}`, 1);
  }
  if (!existsSync(registryPath)) {
    /* 和 cdscli design scaffold 写的一样；稿件编号和路径到 register 时再写（CDS 不接受空的稿件编号） */
    writeFileSync(registryPath, JSON.stringify({ versions: [] }, null, 1) + '\n');
  }
  const full = opt('full') ?? (last ? String(registry.versions[0].version) : '');
  if (run('changes-index.mjs', ['--dir', dir, '--to', String(version), ...(full ? ['--full', full] : [])])) fail('生成版本差异失败', 1);
  /* 交接清单：按目标生成给实现方的唯一一份清单；基线取 --baseline，没给就取 --full 的第一个起点 */
  const baseline = Number(opt('baseline') ?? String(full).split(',')[0]);
  /* 首版（没有旧版本）也生成：基线记为 0，所有验收项算新增 */
  if (Number.isInteger(baseline) && baseline >= 0 && baseline < version && run('handoff.mjs', ['--dir', dir, '--to', String(version), '--from', String(baseline)])) process.exit(1);
  /* 交接场景先在本地用 CDS 同一个运行器跑；门禁 G-12 只认这份回执 */
  const manifest = JSON.parse(readFileSync(path.join(dir, 'design.json'), 'utf8'));
  if (manifest.handoff || (manifest.acceptance ?? []).some(rule => rule.interaction)) {
    const checkout = opt('checkout') ?? process.env.CDS_WEB_CHECKOUT;
    if (!checkout) fail('这份稿件有交互验收项：要用 --checkout <CDS 检出>（或 CDS_WEB_CHECKOUT）在本地跑交接场景，跑通了门禁才放行', 1);
    run('handoff-run.mjs', ['--dir', dir, '--checkout', checkout]);
  }
  /* 三项检查各写回执，过没过由门禁一次说全。画面检查量处理器占用，不和别的一起跑 */
  if (Array.isArray(manifest.modelOutputs)) run('model-run.mjs', ['--dir', dir]);
  run('states.mjs', ['--dir', dir]);
  if (run('gate.mjs', ['--dir', dir, '--expect', String(version)])) process.exit(1);
  console.log(`发布前检查用了 ${Math.round((Date.now() - started) / 1000)} 秒。`);
  const rel = path.relative(process.cwd(), dir).split(path.sep).join('/') || '.';
  console.log(last
    ? `门禁通过。发布：cdscli --workspace-credential design publish ${registry.design} --private --intent revise --expected-version ${last} --dir ${rel} --note "<本版修改>"`
    : '门禁通过。首发：cdscli --workspace-credential design publish --private --intent create --design-key <模块>/<稿件> --dir ' + rel + ' --note "<本版修改>"（或按已有稿件的接入口令续版）');
  console.log('沿用默认 CLI 自检通过的环境凭据时，在同一环境执行并省略 --workspace-credential。');
  console.log(`发布成功后：node ${path.join(tools, 'release.mjs').split(path.sep).join('/')} register --workspace-credential --dir ${rel} --commit <来源提交>${registry.design ? '' : ' --design <发布结果里的稿件编号>'}${last ? '' : ' [--version <已发布的最新版，仅补登记时>]'}`);
} else if (command === 'scratch') {
  /* 非正式版本：不读 checks/result.json，不跑 gate.mjs，不碰 versions.json 和 changes/ */
  const manifest = JSON.parse(readFileSync(path.join(dir, 'design.json'), 'utf8'));
  const prototype = path.join(dir, typeof manifest.prototype === 'string' ? manifest.prototype : 'dist/index.html');
  if (!existsSync(prototype)) fail(`没有原型 ${path.relative(process.cwd(), prototype)}：先用 prototype-build.mjs 构建`);
  const cli = (args) => {
    const out = spawnSync(process.env.CDSCLI_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3'),
      ['-I', '-X', 'utf8', process.env.CDS_DESIGN_CLI ?? path.join(tools, '..', '..', 'cli', 'cdscli.py'),
        ...(argv.includes('--workspace-credential') ? ['--workspace-credential'] : []), 'design', 'scratch', ...args],
      { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 26 });
    if (out.status !== 0) fail((out.stderr || out.stdout || '').trim() || 'cdscli design scratch 失败', 1);
    try { return JSON.parse(out.stdout).data; } catch { return undefined; }
  };
  let id = opt('id');
  if (!id) {
    const title = typeof manifest.title === 'string' && manifest.title.trim() ? manifest.title.trim().slice(0, 120) : path.basename(dir);
    id = cli(['create', '--title', title, '--notes', opt('note') ?? '', ...(registry.design ? ['--design', registry.design] : []),
      ...(opt('design-key') ? ['--design-key', opt('design-key')] : []), ...(opt('module') ? ['--module', opt('module')] : [])])?.result?.itemId;
    if (!id) fail('临时区没有返回临时稿编号', 1);
  } else if (opt('module')) {
    /* 已有临时稿改归属：归属没变就不写（CDS 会以「内容没有变化」拒绝）；变了交给 cdscli edit，它会先读到最新的修改号 */
    const current = cli(['show', id]);
    const scope = current?.scope ? `${current.scope.systemId}/${current.scope.moduleId}` : 'none';
    if (scope !== opt('module')) cli(['edit', id, '--module', opt('module')]);
  }
  const uploaded = cli(['upload', id, '--html', prototype, ...(opt('label') ? ['--label', opt('label')] : []), ...(opt('note') ? ['--note', opt('note')] : [])]);
  console.log(`已传入临时区 ${id} 第 ${uploaded?.result?.number ?? '?'} 稿（非正式，不算交付）。在 CDS 设计页点「临时区」查看和评论。`);
  console.log(`再传一稿：node ${path.join(tools, 'release.mjs').split(path.sep).join('/')} scratch --dir ${path.relative(process.cwd(), dir).split(path.sep).join('/') || '.'} --id ${id} --label <B>`);
} else if (command === 'register') {
  const commit = String(opt('commit') ?? '');
  if (!/^[0-9a-f]{7,40}$/.test(commit)) fail('register 需要 --commit <来源提交>');
  const git = (args, cwd = dir) => execFileSync('git', args, { cwd, maxBuffer: 1 << 26 }).toString('utf8').trim();
  let full;
  try { full = git(['rev-parse', '--verify', `${commit}^{commit}`]); } catch { fail(`git 里找不到提交 ${commit}`); }
  /* 来源提交里的稿件目录必须和工作区一致：登记的就是发布的那一份 */
  const changed = git(['status', '--porcelain', '--', '.']) || git(['diff', '--name-only', full, '--', '.']);
  if (changed) fail(`来源提交 ${full.slice(0, 10)} 和工作区的稿件目录不一致（先提交，再用发布时的提交登记）：\n${changed}`, 1);
  const version = opt('version') ? Number(opt('version')) : last + 1;
  if (last && version !== last + 1) fail(`版本号必须接着 V${last}`);
  const useWorkspace = argv.includes('--workspace-credential');
  let host = process.env.CDS_HOST, project = process.env.CDS_PROJECT_ID;
  try {
    const root = git(['rev-parse', '--show-toplevel']);
    if (useWorkspace && root !== git(['rev-parse', '--show-toplevel'], process.cwd())) {
      fail('请在已通过自检的稿件工作区登记。');
    }
    const { host: savedHost, projectId } = JSON.parse(readFileSync(path.join(root, '.cds', 'credentials.json'), 'utf8'));
    if (useWorkspace) {
      if (typeof savedHost !== 'string' || typeof projectId !== 'string' || !projectId.trim()) throw new Error();
      const url = new URL(savedHost.includes('://') ? savedHost : 'https://' + savedHost);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
      if (JSON.parse(readFileSync(path.join(dir, 'design.json'), 'utf8')).project !== projectId) {
        fail('稿件项目与工作区绑定不同，请核对发布回执后登记。');
      }
      host = url.origin;
      project = projectId;
    } else {
      host ??= savedHost;
      project ??= projectId;
    }
  } catch {
    if (useWorkspace) fail('当前工作区缺少有效的 CDS 主机或项目绑定，请在自检通过的工作区登记。');
  }
  /* 登记前确认这一版完整：回读逐文件一致 + CDS 交接回执通过。cdscli 在稿件工作区里用同一份凭据读 */
  {
    const designId = registry.design ?? opt('design');
    if (!designId) fail('登记要知道稿件编号：首次登记带 --design');
    const root = git(['rev-parse', '--show-toplevel']);
    /* 读 CDS 用本技能的 cdscli；CDS_DESIGN_CLI 只用于离线测试换成替身脚本，检查本身不变 */
    const cli = process.env.CDS_DESIGN_CLI ?? path.join(tools, '..', '..', 'cli', 'cdscli.py');
    const python = process.env.CDSCLI_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
    const cds = (...args) => {
      const out = spawnSync(python, ['-I', '-X', 'utf8', cli, ...(useWorkspace ? ['--workspace-credential'] : []), ...args], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, CDSCLI_NO_DRIFT_CHECK: '1' } });
      let body; try { body = JSON.parse(out.stdout); } catch { fail(`读取 CDS 失败：${(out.stderr || out.stdout || '').trim().slice(0, 300)}`, 1); }
      if (!body.ok) fail(`读取 CDS 失败：${body.error ?? '未知错误'}`, 1);
      return body.data ?? body;
    };
    const delivered = cds('design', 'delivery', designId, '--version', String(version));
    if (!String(delivered.sourceCommit ?? '').startsWith(full.slice(0, 10)) || !full.startsWith(String(delivered.sourceCommit ?? '').slice(0, 10))) {
      fail(`CDS 上 V${version} 的来源提交是 ${String(delivered.sourceCommit ?? '').slice(0, 10)}，不是 ${full.slice(0, 10)}：登记的必须是发布的那一份`, 1);
    }
    const rel = path.relative(root, dir).split(path.sep).join('/');
    /* 中文文件名：关掉 git 的路径转义，按 NUL 分隔 */
    const tracked = git(['-c', 'core.quotePath=false', 'ls-tree', '-r', '-z', '--name-only', full, '--', rel], root).split('\0').filter(Boolean).map(name => name.slice(rel.length + 1));
    const remote = new Map(((delivered.delivery ?? {}).files ?? []).map(file => [file.path, file.sha256]));
    const bad = [];
    for (const name of tracked) {
      const bytes = execFileSync('git', ['-c', 'core.autocrlf=false', 'show', `${full}:${rel}/${name}`], { cwd: root, maxBuffer: 1 << 28 });
      const local = createHash('sha256').update(bytes).digest('hex');
      if (!remote.has(name)) bad.push(`CDS 上缺少 ${name}`);
      else if (remote.get(name) !== local) bad.push(`${name} 和来源提交不一致`);
    }
    for (const name of remote.keys()) if (!tracked.includes(name)) bad.push(`CDS 上多出 ${name}`);
    if (bad.length) fail(`回读不一致（${bad.length} 处），这一版不算完成：\n  ${bad.slice(0, 12).join('\n  ')}`, 1);
    const manifest = JSON.parse(readFileSync(path.join(dir, 'design.json'), 'utf8'));
    let handoffStatus = 'none', modelGaps = [];
    if (manifest.handoff || (manifest.acceptance ?? []).some(rule => rule.interaction)) {
      const readHandoff = () => cds('design', 'handoff', designId, '--version', String(version)).handoff ?? {};
      let handoff = readHandoff();
      const waitMs = Number(process.env.CDS_DESIGN_WAIT_MS ?? 30 * 60_000), until = Date.now() + waitMs;
      for (let told = false; (['pending', 'running'].includes(handoff.status) || handoff.retryAt) && Date.now() < until; handoff = readHandoff()) {
        if (!told) console.log('CDS 还在跑交接检查，等它跑完。机器忙时它会自己排队重试。');
        told = true; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(15_000, waitMs));
      }
      /* 交接通过、只差真实模型：这一版已经完整发布，可以登记；补上之前 CDS 不让开始实施 */
      if (handoff.status !== 'passed' && handoff.status !== 'missing-model') {
        const how = ['pending', 'running', 'unavailable'].includes(handoff.status)
          ? `CDS 的检查环境还没跑完，不是稿件的问题。过一会儿再登记；自动重试用完了就运行 cdscli design handoff ${designId} --version ${version} --run`
          : '同一步连着失败两次，是稿件的问题：在同一稿件续版修好场景或原型，按新版的回执登记';
        fail(`CDS 交接检查是「${handoff.status ?? '没有'}」，这一版不算完成。${how}`, 1);
      }
      handoffStatus = handoff.status;
      modelGaps = Array.isArray(handoff.gaps) ? handoff.gaps : [];
    }
    /* 只差真实模型时可以登记，但要如实说清楚：补上真实样例之前 CDS 不让开始实施 */
    if (handoffStatus === 'missing-model') {
      console.log(`注意：${modelGaps.length ? modelGaps.join('、') : '有的模型输出'}还没用真实模型跑过。这一版可以给人看，但在同一稿件续版补上真实样例之前，CDS 不让开始实施。请把这一点告诉用户。`);
    }
    console.log(JSON.stringify({ readback: 'identical', files: tracked.length, handoff: handoffStatus,
      ...(handoffStatus === 'missing-model' ? { modelGaps, implementable: false } : {}) }));
  }
  const status = run('version-diff.mjs', ['--dir', dir, '--register', String(version), '--commit', full, ...(opt('design') ? ['--design', opt('design')] : [])]);
  if (status) process.exit(status);
  const design = JSON.parse(readFileSync(registryPath, 'utf8')).design ?? opt('design');
  console.log(host && project && design
    ? `稿件地址：${String(host).replace(/\/+$/, '')}/design?project=${encodeURIComponent(project)}&design=${encodeURIComponent(design)}&version=${version}`
    : '没有拿到 CDS 地址或项目编号（CDS_HOST、CDS_PROJECT_ID 或 .cds/credentials.json），稿件地址请从 cdscli design list 的结果里取，并交给用户。');
} else {
  fail('用法：node release.mjs scratch [--workspace-credential] [--dir <稿件目录>] [--id <TMP-编号>] [--label A] [--note <说明>]\n      node release.mjs sync [--workspace-credential] [--dir <稿件目录>] [--merge]\n      node release.mjs check [--dir <稿件目录>] [--full 1,11]\n      node release.mjs register [--workspace-credential] --commit <来源提交> [--design <稿件编号>] [--version <N>] [--dir <稿件目录>]');
}
