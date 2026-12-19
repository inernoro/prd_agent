#!/usr/bin/env node
// 续版前先对齐：别人（另一个设计智能体，或实现智能体）在你之前发过版本时，把缺的版本从 CDS 取回、核对、登记，再和手上的稿子合并。
//
//   node release.mjs sync [--workspace-credential] --dir <稿件目录> [--design <稿件编号>] [--merge]
//
// 为什么需要：发 V10 时，CDS 要求附上从每个旧版本到 V10 的差异（G-07）。差异由本地 git 里的旧版本算出来，
// 而别人发的 V9 只在他的电脑上，所以发不出去。整包其实存在 CDS 里，取回来就行，不用找对方要。
//
// 做什么（程序判定，不靠智能体记）：
//   1. 读 CDS 的版本历史，和 versions.json 逐个比来源提交。本地登记的和 CDS 对不上就停下，不猜。
//   2. 缺的版本逐个取回，每个文件核对 sha256，存成本地 git 快照并打 tag design/<稿件>/v<N>。
//      versions.json 里 commit 仍写 CDS 记录的来源提交（G-07 核对它），snapshot 写本地快照（算差异用它）。
//   3. 三方合并：共同起点 = 你手上这份稿子出发的那一版；对方 = 取回的最新版；你 = 工作区。
//      只有对方改了 → 用对方的；只有你改了 → 用你的；都改了 → 按行合并，同一处都改了才算冲突，留给人定。
//      生成的东西（dist、checks、screens、changes、交接清单、versions.json）不合并，合并后重新生成。
//   不带 --merge 只预览。无冲突且再次核对版本后才写入稿件和登记，已有同内容的标签直接复用。
//
// 退出码：0 已对齐，或合并完没有冲突；1 有冲突要人定，或历史对不上；2 参数错误。
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sameDeliveryTree } from './delivery-tree.mjs';

export const generated = name => /^(dist|checks|screens|changes)\//.test(name) || ['versions.json', '交接清单.md'].includes(name);
const same = (a, b) => a === undefined ? b === undefined : b !== undefined && a.equals(b);
const binary = buffer => buffer.includes(0);

/* 纯函数：三份文件表（路径 → Buffer）→ 每个文件怎么处理。按行合并由 mergeText 做，返回 { text, conflicts } */
export function planMerge({ base, theirs, ours, mergeText }) {
  const plan = { take: [], keep: [], merged: [], conflicts: [], remove: [] };
  for (const name of [...new Set([...base.keys(), ...theirs.keys(), ...ours.keys()])].sort()) {
    if (generated(name)) continue;
    const b = base.get(name), t = theirs.get(name), o = ours.get(name);
    if (same(t, o) || same(t, b)) { if (!same(o, b)) plan.keep.push({ name }); continue; }
    if (same(o, b)) { if (t) plan.take.push({ name, content: t }); else plan.remove.push({ name }); continue; }
    if (!t || !o) { plan.conflicts.push({ name, why: t ? '你删了，对方改了' : '对方删了，你改了' }); continue; }
    if (binary(t) || binary(o)) { plan.conflicts.push({ name, why: '两边都改了，不是文字，没法按行合并' }); continue; }
    const result = mergeText(b ?? Buffer.alloc(0), t, o);
    if (result.conflicts) plan.conflicts.push({ name, why: `同一处两边都改了（${result.conflicts} 处）`, content: result.text });
    else plan.merged.push({ name, content: result.text });
  }
  return plan;
}

/* 本地登记和 CDS 历史比：返回缺的版本，或说明哪里对不上 */
export function compareHistory(local, remote) {
  for (const [index, row] of local.entries()) {
    const other = remote[index];
    if (!other) return { error: `本地登记了 V${row.version}，CDS 上没有` };
    if (other.version !== row.version || other.sourceCommit !== row.commit) {
      return { error: `V${row.version} 对不上：本地登记 ${String(row.commit).slice(0, 10)}，CDS 是 V${other.version} ${String(other.sourceCommit).slice(0, 10)}` };
    }
  }
  return { missing: remote.slice(local.length) };
}

function main() {
  const argv = process.argv.slice(2);
  const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  const tools = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.resolve(opt('dir') ?? '.');
  const fail = (message, code = 1) => { process.exitCode = code; throw new Error(message); };
  if (!existsSync(path.join(dir, 'design.json'))) fail(`${dir} 里没有 design.json`, 2);
  const registryPath = path.join(dir, 'versions.json');
  const registry = existsSync(registryPath) ? JSON.parse(readFileSync(registryPath, 'utf8')) : { versions: [] };
  const design = registry.design ?? opt('design');
  if (!design) fail('不知道是哪份稿件：versions.json 里没有编号，请带 --design <稿件编号>', 2);
  const git = (args, options = {}) => execFileSync('git', args, { cwd: dir, maxBuffer: 1 << 28, ...options });
  const root = git(['rev-parse', '--show-toplevel']).toString().trim();
  const rel = registry.path ?? path.relative(root, dir).split(path.sep).join('/');
  const merge = argv.includes('--merge');
  if (merge && git(['status', '--porcelain', '--', '.']).toString().trim()) fail('稿件目录有没提交的改动。先提交，再合并，这样合并不满意可以撤回。');

  const cli = process.env.CDS_DESIGN_CLI ?? path.join(tools, '..', '..', 'cli', 'cdscli.py');
  const python = process.env.CDSCLI_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
  const cds = (...args) => {
    const out = spawnSync(python, ['-I', '-X', 'utf8', cli, ...(argv.includes('--workspace-credential') ? ['--workspace-credential'] : []), 'design', ...args],
      { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, CDSCLI_NO_DRIFT_CHECK: '1' } });
    let body; try { body = JSON.parse(out.stdout); } catch { fail(`读取 CDS 失败：${(out.stderr || out.stdout || '').trim().slice(0, 300)}`); }
    if (!body.ok) fail(`读取 CDS 失败：${body.error ?? '未知错误'}`);
    return body.data ?? body;
  };
  const project = JSON.parse(readFileSync(path.join(dir, 'design.json'), 'utf8')).project;
  const history = () => {
    const intake = cds('intake');
    if (project && intake.projectId && project !== intake.projectId) fail('工作区和稿件的项目不同，未同步。');
    return (intake.designs ?? []).find(row => row.designId === design)?.versionHistory;
  };
  const head = () => git(['rev-parse', 'HEAD']).toString().trim();
  const initialHead = merge ? head() : null;
  const checkWorkspace = () => {
    if (merge && (head() !== initialHead || git(['status', '--porcelain', '--', '.']).toString().trim())) {
      fail('同步期间工作区被修改。保留当前文件，请核对后重新运行 sync。');
    }
  };
  const remote = history();
  if (!remote) fail(`当前项目里没有稿件 ${design}`);
  const { error, missing } = compareHistory(registry.versions, remote);
  if (error) fail(`${error}。不自动处理：先弄清哪边是对的，再改 versions.json。`);
  const startedFrom = registry.versions.at(-1)?.version;
  // 私有交付包中可能已登记了旧版，但本机没有发布者的 Git 对象。不能把登记当成可用的合并起点。
  const refs = registry.versions.map(row => row.snapshot ?? row.commit);
  if (refs.some(ref => !/^[0-9a-f]{7,64}$/i.test(ref)) || /[\r\n]/.test(rel)) fail('本地登记的提交或目录格式不正确。');
  const types = refs.length ? git(['cat-file', '--batch-check=%(objecttype)'], {
    input: refs.map(ref => `${ref}:${rel}\n`).join(''), env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  }).toString().trimEnd().split(/\r?\n/) : [];
  const repair = remote.slice(0, refs.length).filter((row, index) => types[index] !== 'tree');
  const latest = remote.at(-1)?.version;
  if (!missing.length && !repair.length) { console.log(JSON.stringify({ sync: 'current', latest })); return; }

  const temp = mkdtempSync(path.join(os.tmpdir(), 'cds-sync-'));
  const readTree = (folder, sub = '') => new Map(readdirSync(path.join(folder, sub), { withFileTypes: true }).flatMap(entry => {
    const name = sub ? `${sub}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return ['node_modules', '.git'].includes(entry.name) ? [] : [...readTree(folder, name)];
    return entry.isFile() ? [[name, readFileSync(path.join(folder, name))]] : [];
  }));
  // 只还原 Git 检出产生的 CRLF。交付包按原字节校验和登记，混合换行、二进制和仓库内的 CRLF 保持原样。
  const readCheckout = (folder, index) => {
    const files = readTree(folder), crlf = new Set();
    const list = ['ls-files', '--eol', '-z', '--', '.'];
    const rows = index ? git([`--work-tree=${folder}`, ...list], { cwd: folder, env: {
      ...process.env, GIT_DIR: git(['rev-parse', '--absolute-git-dir']).toString().trim(), GIT_INDEX_FILE: index,
    } }) : git(list);
    for (const row of rows.toString().split('\0')) {
      if (!/^i\/lf\s+w\/crlf\s+attr\/(?!-text)/.test(row)) continue;
      const name = row.slice(row.indexOf('\t') + 1), content = files.get(name);
      if (!content || binary(content)) continue;
      const lf = content.toString('latin1').replaceAll('\r\n', '\n');
      if (lf.includes('\r')) continue;
      files.set(name, Buffer.from(lf, 'latin1'));
      crlf.add(name);
    }
    const forDisk = (name, content) => crlf.has(name) && !binary(content) && !content.includes(13)
      ? Buffer.from(content.toString('latin1').replaceAll('\n', '\r\n'), 'latin1') : content;
    return { files, forDisk };
  };
  const readCommit = (commit, at = rel) => {
    const out = path.join(temp, 'base-' + commit.slice(0, 12)), index = out + '.index';
    git(['read-tree', `${commit}:${at}`], { env: { ...process.env, GIT_INDEX_FILE: index } });
    git(['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'checkout-index', '-a', `--prefix=${out.split(path.sep).join('/')}/`], { cwd: root, env: { ...process.env, GIT_INDEX_FILE: index } });
    return readCheckout(out, index).files;
  };
  try {
    /* 以真正合入的版本为共同起点，预览不能推进它。 */
    const last = registry.versions.at(-1);
    const fetched = [], deliveries = [];
    for (const row of [...repair, ...missing]) {
      const out = path.join(temp, 'v' + row.version);
      const receipt = cds('delivery', design, '--version', String(row.version), '--out', out);
      if (receipt.sourceCommit !== row.sourceCommit) fail(`V${row.version} 的来源提交和历史不符，没有登记`);
      if ((receipt.designId != null && receipt.designId !== design) || (receipt.version != null && receipt.version !== row.version)
        || (project && receipt.projectId && receipt.projectId !== project)) fail(`V${row.version} 的交付回执与稿件不符，没有登记`);
      const files = readTree(out);
      if (!files.has('design.json') || files.size !== receipt.files?.length ||
          new Set(receipt.files.map(file => file.path)).size !== files.size) fail(`V${row.version} 的文件清单不完整，没有登记`);
      for (const file of receipt.files) {
        const local = files.get(file.path);
        if (!local || createHash('sha256').update(local).digest('hex') !== file.sha256) fail(`V${row.version} 的 ${file.path} 和 CDS 的校验值不符，没有登记`);
      }
      deliveries.push({ row, receipt, out });
      fetched.push({ version: row.version, by: receipt.publisher?.label ?? null, role: receipt.publisher?.kind ?? null, files: files.size, note: String(receipt.note ?? '').split('\n')[0].slice(0, 120), tree: files });
    }
    checkWorkspace();
    registry.design ??= design; registry.path ??= rel;
    const { design: id, path: repo, note, versions, ...more } = registry;
    const { files: ours, forDisk } = readCheckout(dir);
    // 仅修复历史时不合并任何文件，尤其不能把刚取回的旧版本当作对方的最新改动。
    let base = ours, theirs = ours;
    if (missing.length) {
      base = last ? fetched.find(item => item.version === last.version)?.tree ?? readCommit(last.snapshot ?? last.commit) : new Map();
      theirs = fetched.at(-1).tree;
    }
    const plan = planMerge({ base, theirs, ours, mergeText: (b, t, o) => {
      const files = [['o', o], ['b', b], ['t', t]].map(([key, value]) => { const file = path.join(temp, 'merge-' + key); writeFileSync(file, value); return file; });
      const out = spawnSync('git', ['merge-file', '-p', '-L', '你的', '-L', `V${startedFrom ?? 0}`, '-L', `V${fetched.at(-1).version}`, ...files], { maxBuffer: 1 << 28 });
      if (out.status === null || out.status < 0 || out.status > 127) return { text: o, conflicts: 1 };
      return { text: out.stdout, conflicts: out.status };
    } });
    const applied = merge && !plan.conflicts.length;
    if (applied) {
      const current = history();
      if (!current || current.length !== remote.length || current.some((row, i) =>
        row.version !== remote[i].version || row.sourceCommit !== remote[i].sourceCommit)) {
        fail('取回期间 CDS 版本已变化。保留本地稿件，请重新运行 sync。');
      }
      const create = [];
      for (const { row, receipt, out } of deliveries) {
        /* 存成快照：不碰工作区和真实索引。孤立提交，只给 tag 用 */
        const identity = { GIT_AUTHOR_NAME: 'cds-design-sync', GIT_AUTHOR_EMAIL: 'noreply@cds.invalid', GIT_COMMITTER_NAME: 'cds-design-sync', GIT_COMMITTER_EMAIL: 'noreply@cds.invalid' };
        const index = path.join(temp, `v${row.version}.index`), nested = index + '.root';
        const plain = { ...process.env, GIT_INDEX_FILE: index };
        git(['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', `--work-tree=${out}`, 'add', '-A', '-f', '--', '.'], { cwd: out, env: { ...plain, GIT_DIR: git(['rev-parse', '--absolute-git-dir']).toString().trim() } });
        const tree = git(['write-tree'], { env: plain }).toString().trim();
        git(['read-tree', `--prefix=${rel}/`, tree], { cwd: root, env: { ...process.env, GIT_INDEX_FILE: nested } });
        const tag = `design/${design}/v${row.version}`;
        const existing = git(['tag', '-l', tag]).toString().trim() === tag;
        let snapshot;
        if (existing) {
          snapshot = git(['rev-parse', `refs/tags/${tag}^{commit}`]).toString().trim();
          const fromTag = spawnSync('git', ['rev-parse', '--verify', `${snapshot}:${rel}`], { cwd: root, encoding: 'utf8' });
          if (fromTag.status || !sameDeliveryTree(git, fromTag.stdout.trim(), tree)) fail(`已有标签 ${tag} 和本次取回的内容不同。保留原标签，请核对来源。`);
        } else {
          snapshot = git(['commit-tree', git(['write-tree'], { cwd: root, env: { ...process.env, GIT_INDEX_FILE: nested } }).toString().trim(), '-m', `从 CDS 取回 ${design} V${row.version}（来源提交 ${row.sourceCommit}）`],
            { env: { ...process.env, ...identity } }).toString().trim();
          create.push(`create refs/tags/${tag} ${snapshot}`);
        }
        const registered = registry.versions.find(v => v.version === row.version);
        if (registered) Object.assign(registered, { tag, snapshot });
        else registry.versions.push({ version: row.version, commit: row.sourceCommit, tag, snapshot, committedAt: receipt.createdAt ?? null, subject: `从 CDS 取回，${receipt.publisher?.label ?? '别人'}发布` });
      }
      checkWorkspace();
      // 工作区之间共享标签。一次提交全部新引用，若被并发占用就留待下一次核对。
      if (create.length) git(['update-ref', '--stdin'], { input: create.join('\n') + '\n' });
      for (const { name, content } of [...plan.take, ...plan.merged]) {
        const file = path.join(dir, name);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, forDisk(name, content));
      }
      for (const { name } of plan.remove) rmSync(path.join(dir, name), { force: true });
      const updated = JSON.stringify({ design: id, path: repo, note, ...more, versions }, null, 1) + '\n';
      writeFileSync(registryPath, forDisk('versions.json', Buffer.from(updated)));
    }
    const names = rows => rows.map(row => row.name);
    console.log(JSON.stringify({ sync: 'fetched', from: startedFrom ?? null, latest, restored: repair.map(row => row.version), fetched: fetched.map(({ tree, ...row }) => row), merged: applied,
      take: names(plan.take), remove: names(plan.remove), keep: names(plan.keep), combined: names(plan.merged), conflicts: plan.conflicts.map(({ name, why }) => ({ name, why })) }, null, 1));
    for (const row of fetched) console.error(`V${row.version} 由 ${row.by ?? '别人'} 发布，已核对 ${row.files} 个文件。${row.note}`);
    console.error(applied
      ? missing.length ? `合并并登记至 V${latest}。重新构建原型，再运行 release.mjs check。` : '已补齐旧版快照，当前稿内容未变。'
      : plan.conflicts.length
        ? `有 ${plan.conflicts.length} 个冲突文件，未改稿件、标签或登记。用 design delivery 取回对方版本到独立目录，保留双方修改，先对齐冲突位置再合并。`
        : '仅预览，未改稿件、标签或登记。确认后加 --merge 合并。');
    if (plan.conflicts.length) process.exitCode = 1;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { main(); } catch (error) {
    console.error(error.message);
    process.exitCode ||= 1;
  }
}
