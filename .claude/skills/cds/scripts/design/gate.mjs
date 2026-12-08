#!/usr/bin/env node
// 设计稿件发布门禁（程序判定，不靠智能体）。智能体只负责产出稿件包；不满足规则，程序直接驳回，不发布。
// 用法：node gate.mjs --expect <这次要发布的版本号> [--dir <稿件目录>]（默认当前目录）
// 退出码：0 通过；1 驳回（逐条列出违反的规则）；2 参数错误。
// 规则编号固定（G-01 到 G-14），驳回信息里写编号，智能体按编号修，修完重跑，直到通过。
// 判据分两部分：
//   1. CDS 发布接口运行的那一份（cli/design-publication-rules.mjs，和服务端逐字节相同），包括历史版本和发布提交的核对。本地通过，CDS 就不会因为同一条再退回。
//   2. 只在本地查的：清单字段的细处、G-10 应用框架、G-12 交接场景在本地跑通。
// 稿件自己的例外登记在 <稿件目录>/tools/gate-allow.json（CDS 只认这个位置）。
// 不能出现在稿件包里的真实站点，用环境变量 CDS_DESIGN_FORBIDDEN_HOSTS（逗号分隔）传入，不必写进稿件包。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { designAttachmentExtensions, designDemoDataFiles, inspectDesignPublication, isDesignAttachmentName } from '../../cli/design-publication-rules.mjs';

const argv = process.argv.slice(2);
const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const root = path.resolve(opt('dir') ?? '.');
const expect = Number(opt('expect'));
if (!Number.isInteger(expect) || expect < 1) { console.error('用法：node gate.mjs --expect <版本号> [--dir <稿件目录>]'); process.exit(2); }
if (!existsSync(path.join(root, 'design.json'))) { console.error(`${root} 里没有 design.json`); process.exit(2); }

const errors = [];
const reject = (rule, message) => errors.push(`${rule} ${message}`);
const read = rel => readFileSync(path.join(root, rel), 'utf8');
const readJson = rel => { try { return JSON.parse(read(rel)); } catch { return undefined; } };
const walk = (rel = '') => readdirSync(path.join(root, rel), { withFileTypes: true }).flatMap(entry => {
  const sub = rel ? `${rel}/${entry.name}` : entry.name;
  return entry.isDirectory() ? (['node_modules', '.git'].includes(entry.name) ? [] : walk(sub)) : [sub];
});
const files = walk();
const allowFile = files.includes('tools/gate-allow.json') ? 'tools/gate-allow.json' : undefined;
if (files.includes('gate-allow.json')) reject('G-05', '例外登记要放在 tools/gate-allow.json，CDS 不认根目录的 gate-allow.json');
const allow = (allowFile && readJson(allowFile)) ?? { checks: [] };
let zipMiB = 0;

const d = readJson('design.json');
if (!d || typeof d !== 'object') { console.error('驳回：G-01 design.json 无法解析'); process.exit(1); }

/* 只在本地查的清单细处：CDS 解析稿件时也会退回，这里先说清楚是哪一条 */
{
  /* 有源码目录就要声明 source：CDS 按声明的目录算源码差异，没声明时本地按 src/ 算、服务端按无源码算，两边的差异摘要就对不上
   * （2026-11-27 DSN-2A3B7293 V2 被 G-07「差异摘要与实际稿件变化不符」拒绝） */
  if (d.source === undefined && files.some(f => f.startsWith('src/'))) reject('G-01', 'design.json 要写 source（源码目录，例如 "src"）：CDS 按它计算源码差异');
  if (typeof d.source === 'string' && !files.some(f => f.startsWith(d.source.replace(/\/+$/, '') + '/'))) reject('G-01', `source 指向的目录不存在：${d.source}`);
  /* 演示数据和 CDS 服务端的格式一致：{ files, sha256, note }，sha256 是各文件按 LF 规范化后依次拼接的摘要 */
  if (d.demoData !== undefined) {
    const demo = d.demoData;
    if (!Array.isArray(demo?.files) || !demo.files.length || typeof demo.sha256 !== 'string') reject('G-01', 'demoData 要写成 { files: [...], sha256, note }');
    /* 文件集合由 CDS 规定（design-publication-rules.mjs 的 designDemoDataFiles，和服务端共用）：多一份、少一份都会在发布时被退回 */
    else if (demo.files.length !== designDemoDataFiles.length || new Set(demo.files).size !== demo.files.length || !designDemoDataFiles.every(f => demo.files.includes(f))) {
      reject('G-01', `demoData.files 只能正好是 ${designDemoDataFiles.join('、')} 这 ${designDemoDataFiles.length} 份（现在是 ${demo.files.join('、')}）。别的演示数据并进这两份源码，再按新的文件重算 sha256`);
    } else if (demo.files.some(f => !files.includes(f))) reject('G-01', `demoData 列的文件不存在：${demo.files.filter(f => !files.includes(f)).join('、')}`);
    else {
      const digest = createHash('sha256').update(Buffer.concat(demo.files.map(f => Buffer.from(read(f).replace(/\r\n/g, '\n'))))).digest('hex');
      if (digest !== demo.sha256) reject('G-01', `demoData.sha256 和文件内容对不上（应为 ${digest}）`);
    }
  }
}
const r = readJson(d.checks ?? 'checks/result.json');

/* G-02 画面：编号唯一、地址以 #/ 开头、视口和主题合法、交互入口是选择器列表。规则和 CDS 服务端（design-package.ts）一致 */
const screens = Array.isArray(d?.screens) ? d.screens : [];
const screenIds = new Set();
if (d && !screens.length) reject('G-02', '至少要有一个画面');
/* CDS 服务端：画面清单最多 80 个（design-package.ts：list(input.screens, '画面清单', 80)） */
if (screens.length > 80) reject('G-02', `画面 ${screens.length} 个，超过 CDS 上限 80`);
for (const s of screens) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(s.id ?? '')) reject('G-02', `画面编号不合法：${s.id}`);
  if (typeof s.name !== 'string' || !s.name.trim() || s.name.length > 120) reject('G-02', `${s.id} 的名称要有，且不超过 120 字`);
  if (screenIds.has(s.id)) reject('G-02', `画面编号重复：${s.id}`); screenIds.add(s.id);
  if (typeof s.route !== 'string' || !s.route.startsWith('#/')) reject('G-02', `${s.id} 的地址要以 #/ 开头`);
  if (!['desktop', 'phone'].includes(s.viewport)) reject('G-02', `${s.id} 的视口只能是 desktop 或 phone`);
  if (!Array.isArray(s.themes) || !s.themes.length || s.themes.some(t => !['light', 'dark'].includes(t))) reject('G-02', `${s.id} 的主题只能是 light、dark`);
  if (s.entryActions !== undefined && (!Array.isArray(s.entryActions) || s.entryActions.length > 6 || s.entryActions.some(a => typeof a !== 'string' || !a.trim() || a.length > 300))) reject('G-02', `${s.id} 的 entryActions 必须是不超过 6 个、每个不超过 300 字的选择器`);
  /* CDS 服务端要求每个画面都有就绪选择器，不只是有交互入口的画面 */
  if (typeof s.entryReadySelector !== 'string' || !s.entryReadySelector.trim()) reject('G-02', `${s.id} 要写 entryReadySelector（每个画面都要，CDS 用它判断画面已就绪）`);
}

/* G-03 验收项：不超过 60 条（CDS 上限）、编号唯一、指向存在的画面、写了规则；测量项写清楚测什么。级别、适用视口、文字长度和 CDS 服务端一致 */
const slotIds = ['desktop-light', 'desktop-dark', 'phone-light', 'phone-dark'];
const acceptance = Array.isArray(d?.acceptance) ? d.acceptance : [];
if (acceptance.length > 60) reject('G-03', `验收项 ${acceptance.length} 条，超过 CDS 上限 60`);
const ruleIds = new Set();
for (const a of acceptance) {
  /* 和 CDS 服务端一致：编号是 A-xx；每条都要引用画面、写预期和适用视口 */
  if (!/^A-\d{2,3}$/.test(a.id ?? '')) reject('G-03', `验收项编号要写成 A-01 这样：${a.id}`);
  if (ruleIds.has(a.id)) reject('G-03', `验收项编号重复：${a.id}`); ruleIds.add(a.id);
  if (!a.screenId) reject('G-03', `${a.id} 要引用一个画面（screenId）`);
  else if (!screenIds.has(a.screenId)) reject('G-03', `${a.id} 指向不存在的画面：${a.screenId}`);
  if (!(a.expected ?? '').trim()) reject('G-03', `${a.id} 要写预期（expected）`);
  if (!['measure', 'human', 'screenshot'].includes(a.how)) reject('G-03', `${a.id} 的检查方式只能是 measure、human、screenshot`);
  if (!(a.rule ?? '').trim()) reject('G-03', `${a.id} 要写规则`);
  if ((a.rule ?? '').length > 600 || (a.expected ?? '').length > 800) reject('G-03', `${a.id} 的规则不超过 600 字、预期不超过 800 字`);
  if (a.priority !== undefined && !['normal', 'high'].includes(a.priority)) reject('G-03', `${a.id} 的级别只能是 normal 或 high，现在是 ${a.priority}`);
  if (a.slots !== undefined && (!Array.isArray(a.slots) || !a.slots.length || a.slots.some(x => !slotIds.includes(x)))) reject('G-03', `${a.id} 的适用视口和主题只能是 ${slotIds.join('、')}`);
  if (a.probe !== undefined && (a.how !== 'measure' || a.probe?.type !== 'horizontal-overflow')) reject('G-03', `${a.id} 的 probe 只能用于测量项，类型是 horizontal-overflow`);
  if (a.how === 'measure' && !a.probe && !/检查：/.test(a.expected ?? '')) reject('G-03', `${a.id} 是测量项，要有 probe，或在预期里写「检查：」说明测什么`);
}

/* CDS 发布接口的同一份判据。历史取 versions.json 登记的各版：提交写发布时的来源提交，内容从 git 取（别人发的版本用 sync 取回的快照） */
{
  const registry = readJson('versions.json')?.versions ?? [];
  const last = registry.at(-1)?.version ?? 0;
  if (expect !== last + 1) reject('G-07', `要发布的版本必须是 V${last + 1}（versions.json 登记到 V${last}）。已发布过的稿件先用 release.mjs register 补登记`);
  const git = (args, input) => execFileSync('git', args, { cwd: root, input, maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'ignore'] }).toString('utf8');
  const history = registry.map(row => {
    const known = { version: row.version, sourceCommit: row.commit, screens: [], acceptance: [] };
    try {
      const prefix = readJson('versions.json').path, at = `${row.snapshot ?? row.commit}:${prefix ? prefix.replace(/\/*$/, '/') : git(['rev-parse', '--show-prefix']).trim()}`;
      const was = JSON.parse(git(['show', `${at}design.json`])), top = git(['rev-parse', '--show-toplevel']).trim();
      const tree = execFileSync('git', ['ls-tree', '-r', '-z', at.replace(/\/$/, '')], { cwd: top, maxBuffer: 1 << 28 }).toString('utf8').split('\0').filter(Boolean);
      return { ...known, screens: was.screens ?? [], acceptance: was.acceptance ?? [], delivery: { files: tree.map(line => { const [meta, name] = line.split('\t'); return { path: name, sha256: meta.split(' ')[2] }; }) } };
    } catch { reject('G-07', `git 里没有 V${row.version} 的稿件（${String(row.commit).slice(0, 10)}）。别人发的版本先运行 release.mjs sync 取回`); return known; }
  });
  /* 源码是否变过用 git 的内容号比，和将要提交的内容一致，不受检出时换行的影响 */
  const sources = files.filter(f => f.startsWith('src/'));
  let oids = []; try { oids = git(['hash-object', '--stdin-paths'], sources.map(f => path.join(root, f)).join('\n') + '\n').trim().split('\n'); } catch { if (history.length) reject('G-07', '稿件要放在 git 仓库里，才能核对历史版本'); }
  const bytes = rel => { const body = readFileSync(path.join(root, rel)); return body.includes(0) ? body : Buffer.from(body.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'); };
  const packed = files.reduce((sum, rel) => sum + deflateRawSync(readFileSync(path.join(root, rel)), { level: 9 }).length + 100 + Buffer.byteLength(rel) * 2, 22);
  for (const issue of inspectDesignPublication({ manifest: { rationale: '思路.md', prototype: 'dist/index.html', checks: 'checks/result.json', ...d }, archiveBytes: packed,
    files: new Map(files.map(rel => [rel, bytes(rel)])), indexedFiles: sources.map((rel, i) => ({ path: rel, sha256: oids[i] })), screens, acceptance },
  { history, designId: readJson('versions.json')?.design, privateHosts: privateHosts() })) reject(issue.rule, issue.message);
  zipMiB = Number((packed / 1048576).toFixed(2));
}
/* 写成赋值的凭据（Bearer 头、apiKey / secret / token / password = "…"）只在本地查：服务端的规则不区分写法 */
for (const rel of files.filter(f => /\.(md|json|ts|tsx|jsx|mjs|js|css|html|diff|txt|ya?ml|svg)$/.test(f) && f !== allowFile)) {
  if (/(Bearer\s+[A-Za-z0-9._~+/-]{24,}|(?:api[_-]?key|secret|token|password|projectKey)["']?\s*[:=]\s*["'][A-Za-z0-9._~+/-]{16,}["'])/i.test(read(rel))) reject('G-08', `${rel} 含有像密钥的字符串`);
}
/** 默认禁止本机授权里的 CDS 站点（连同它的上级域名，和服务端一致）。只读 host 一项，不读密钥 */
function privateHosts() {
  const found = [...(allow.forbiddenHosts ?? []), ...String(process.env.CDS_DESIGN_FORBIDDEN_HOSTS ?? '').split(','), process.env.CDS_HOST];
  for (let at = root; ; at = path.dirname(at)) {
    const file = path.join(at, '.cds', 'credentials.json');
    if (existsSync(file)) { try { found.push(JSON.parse(readFileSync(file, 'utf8')).host); } catch { /* 读不了就跳过 */ } break; }
    if (path.dirname(at) === at) break;
  }
  return found.filter(Boolean).map(value => {
    let host = String(value).trim(); try { host = new URL(host.includes('://') ? host : `https://${host}`).hostname; } catch { /* 按原样 */ }
    const parts = host.split('.');
    return /^[\d.]+$|:|localhost/.test(host) ? host : parts.slice(/^(?:com|net|org|gov|edu|co|ac)$/.test(parts.at(-2) ?? '') && (parts.at(-1) ?? '').length === 2 ? -3 : -2).join('.');
  });
}

/* G-10 应用框架（硬性条件）。使用手写页面、抄录令牌或登记框架规则例外会导致交付偏差。
 * 程序判定「应用了框架」：
 *   1 原型由正式前端构建（prototype-build.mjs 写的构建指纹，带基线提交）；
 *   2 原型里有框架的正式壳体（框架令牌 build.shellMarker；没写时 FW-CDS-UI 用 AppShell 的 cds-main）；
 *   3 spec/rules.md 里的每条框架规则都有通过的自检项，框架规则不能登记为例外。 */
if (d?.framework) {
  const proto = typeof d.prototype === 'string' ? d.prototype : 'dist/index.html';
  const html = files.includes(proto) ? read(proto) : '';
  const meta = html.match(/<meta name="cds-prototype-build" content='([^']+)'>/);
  let fingerprint; try { fingerprint = meta && JSON.parse(meta[1].replace(/&#39;/g, "'")); } catch { /* 解析不了就当没有 */ }
  if (fingerprint?.builder !== 'cds-design/prototype-build' || !/^[0-9a-f]{40}$/.test(fingerprint?.baseline ?? ''))
    reject('G-10', `原型不是由正式前端构建的（${proto} 没有构建指纹）。用 scripts/design/prototype-build.mjs 在正式代码上构建，不要手写 HTML、不要自己抄令牌`);
  let frameworkBuild; try { frameworkBuild = JSON.parse(read('spec/tokens.json')).build; } catch { /* 框架没带令牌 */ }
  const shellMarker = typeof frameworkBuild?.shellMarker === 'string' ? frameworkBuild.shellMarker : { 'FW-CDS-UI': 'cds-main' }[d.framework];
  if (shellMarker && !html.includes(shellMarker)) reject('G-10', `原型里没有 ${d.framework} 的正式壳体（${shellMarker}）：要演示的页面挂在正式的 AppShell 里`);
  /* 框架规则编号：标题（### R-01 …）或表格行（| R-01 | …），两种写法都认 */
  const ruleIdsOfFramework = [...new Set([...(files.includes('spec/rules.md') ? read('spec/rules.md') : '').matchAll(/^(?:#{2,4}\s*|\|\s*)(R-\d{2})\b/gm)].map(m => m[1]))];
  if (!ruleIdsOfFramework.length) reject('G-10', `缺少框架规则 spec/rules.md（cdscli design scaffold 会从 ${d.framework} 取下来）`);
  const checkItems = Array.isArray(r?.items) ? r.items : [];
  const ok = x => x.pass === true || ['pass', 'passed'].includes(x.status);
  const mentions = (text, id) => new RegExp(`(^|[^A-Za-z0-9-])${id}([^0-9]|$)`).test(text ?? '');
  for (const id of ruleIdsOfFramework) {
    const hits = checkItems.filter(x => mentions(`${x.ruleId ?? ''} ${x.id ?? ''} ${x.name ?? ''}`, id));
    if (!hits.length) reject('G-10', `框架规则 ${id} 没有对应的自检项（自检项的 ruleId 或名称写上 ${id}）`);
    else if (!hits.some(ok)) reject('G-10', `框架规则 ${id} 的自检没有通过：框架规则必须通过`);
  }
  for (const entry of allow.checks ?? []) if (ruleIdsOfFramework.some(id => mentions(entry.name, id))) reject('G-10', `框架规则不能登记为例外：${entry.name}`);
}

/* G-12 交接场景。CDS 对标了 interaction 的验收项要求可运行的场景，缺了就是「缺交接计划」，实施目标切不过去。
 * 结构规则逐条照 design-package.ts 的 parseDesignHandoffPlan；能不能跑通由 handoff-run.mjs 用 CDS 同一个运行器在本地跑，这里核对它的回执。 */
{
  const interaction = acceptance.filter(a => a.interaction === true);
  for (const a of acceptance) if (a.interaction !== undefined && a.interaction !== true) reject('G-12', `${a.id} 的 interaction 只能是 true`);
  const plan = d?.handoff;
  if (plan !== undefined || interaction.length) {
    const cases = Array.isArray(plan?.cases) ? plan.cases : [];
    const css = /^(?:css|text|xpath|internal:[^=]+)=|>>|[\u0000-\u001f]/i;
    const checks = ['text', 'value', 'attribute', 'visible', 'enabled', 'media-playing', 'audio-playing', 'fullscreen'];
    const reads = ['text', 'value', 'attribute'];
    /* 和服务端 designId 一致：字母、数字、下划线、点、连字符，不超过 120 字，不能是 . 或 .. */
    const idOk = v => typeof v === 'string' && v.length <= 120 && /^[A-Za-z0-9_.-]+$/.test(v) && v !== '.' && v !== '..';
    if (plan !== undefined && (typeof plan !== 'object' || Object.keys(plan).some(k => k !== 'cases'))) reject('G-12', 'handoff 只能有 cases');
    if (!cases.length) reject('G-12', `有 ${interaction.length} 条交互验收项（${interaction.map(a => a.id).join('、')}），要在 design.json.handoff.cases 写能跑通的场景`);
    if (cases.length > 160) reject('G-12', `交接场景 ${cases.length} 个，超过 CDS 上限 160`);
    const caseIds = new Set();
    for (const c of cases) {
      const where = `场景 ${c?.id ?? '?'}`;
      if (!idOk(c?.id)) reject('G-12', `${where} 的编号不合法`);
      if (caseIds.has(c?.id)) reject('G-12', `${where} 编号重复`); caseIds.add(c?.id);
      if (typeof c?.title !== 'string' || !c.title.trim() || c.title.length > 120) reject('G-12', `${where} 要有不超过 120 字的标题`);
      const screen = screens.find(s => s.id === c?.screenId);
      if (!screen) reject('G-12', `${where} 引用了不存在的画面：${c?.screenId}`);
      else if (c.theme !== undefined && !screen.themes?.includes(c.theme)) reject('G-12', `${where} 的主题要来自画面 ${screen.id} 的主题`);
      const ids = Array.isArray(c?.ruleIds) ? c.ruleIds : [];
      if (!ids.length || ids.length > 12 || new Set(ids).size !== ids.length) reject('G-12', `${where} 要关联 1 到 12 条不重复的验收项`);
      for (const id of ids) if (!ruleIds.has(id)) reject('G-12', `${where} 引用了不存在的验收项：${id}`);
      const steps = Array.isArray(c?.steps) ? c.steps : [];
      if (!steps.length || steps.length > 24) reject('G-12', `${where} 要有 1 到 24 步`);
      const remembered = new Set();
      steps.forEach((s, i) => {
        const at = `${where} 第 ${i + 1} 步`;
        if (typeof s?.selector !== 'string' || !s.selector.trim() || s.selector.length > 240 || css.test(s.selector)) reject('G-12', `${at} 的选择器要是本画面内的 CSS 选择器（不超过 240 字）`);
        if (['fill', 'select', 'attach'].includes(s?.action) && (typeof s.value !== 'string' || s.value.length > 1600)) reject('G-12', `${at} 要写不超过 1600 字的值`);
        /* 附件名规则和 CDS 解析交接计划共用（isDesignAttachmentName）：只收没有目录的文本文件 */
        if (s?.action === 'attach' && !isDesignAttachmentName(s.name)) {
          reject('G-12', `${at} 的附件名「${s?.name ?? ''}」CDS 不收：只能是 ${designAttachmentExtensions.join('、')} 结尾、不带目录和冒号的文本文件名（例如 材料.md）。要演示 PDF 等附件，场景里改用文本附件，后面检查文件名的步骤跟着改`);
        } else if (s?.action === 'remember') {
          if (!reads.includes(s.check)) reject('G-12', `${at} 的 remember 只能读 text、value、attribute`);
          if (!idOk(s.as) || remembered.has(s.as)) reject('G-12', `${at} 的 as 要是本场景里不重复的编号`); else remembered.add(s.as);
        } else if (s?.action === 'expect') {
          if (!checks.includes(s.check)) reject('G-12', `${at} 的检查方式不受支持：${s.check}`);
          if (s.sameAs !== undefined && (!reads.includes(s.check) || !remembered.has(s.sameAs) || s.equals !== undefined)) reject('G-12', `${at} 的 sameAs 要引用本场景前面 remember 过的状态`);
          if (s.sameAs === undefined && reads.includes(s.check) && typeof s.equals !== 'string') reject('G-12', `${at} 读文字、值或属性时要写 equals（文字）`);
          if (s.sameAs === undefined && !reads.includes(s.check) && s.equals !== undefined && typeof s.equals !== 'boolean') reject('G-12', `${at} 的 equals 只能是 true 或 false`);
        } else if (!['click', 'attach', 'fill', 'select'].includes(s?.action)) reject('G-12', `${at} 不支持的动作：${s?.action}`);
        if (s?.check === 'attribute' && !/^[a-zA-Z_][a-zA-Z0-9_.:-]*$/.test(s.attribute ?? '')) reject('G-12', `${at} 要写有效的属性名`);
      });
      const acts = steps.some(s => ['click', 'fill', 'select', 'attach'].includes(s?.action));
      if (steps.at(-1)?.action !== 'expect') reject('G-12', `${where} 最后一步要是结果检查（expect）`);
      if (!acts && ids.some(id => interaction.some(a => a.id === id))) reject('G-12', `${where} 覆盖交互验收项，至少要有一步操作（click、fill、select、attach）`);
    }
    for (const a of interaction) if (!cases.some(c => (c.ruleIds ?? []).includes(a.id))) reject('G-12', `交互验收项 ${a.id} 没有场景覆盖`);
    /* 本地跑通的回执：绑定这份原型和这组场景 */
    const receipt = readJson('checks/handoff.json');
    if (cases.length) {
      const proto = path.join(root, d?.prototype ?? 'dist/index.html');
      const used = new Set(cases.map(c => c.screenId));
      const binding = existsSync(proto) ? createHash('sha256').update(readFileSync(proto)).update(JSON.stringify({ cases, screens: screens.filter(s => used.has(s.id)) })).digest('hex') : '';
      if (!receipt) reject('G-12', '没有本地跑通的回执 checks/handoff.json：先运行 handoff-run.mjs（release.mjs check 带 --checkout 或设 CDS_WEB_CHECKOUT 时会自动跑）');
      else if (receipt.binding !== binding) reject('G-12', 'checks/handoff.json 不是这份原型和这组场景跑出来的（原型或场景改过），重跑 handoff-run.mjs');
      else if (receipt.status !== 'passed' || (receipt.cases ?? []).length !== cases.length) {
        const bad = (receipt.cases ?? []).filter(x => x.status !== 'passed').map(x => `${x.caseId} 第 ${x.step ?? '?'} 步 ${x.code}`);
        reject('G-12', `交接场景本地没有全部跑通：${bad.join('；') || receipt.status}`);
      }
    }
  }
}

const digest = createHash('sha256').update(files.map(rel => rel + ':' + createHash('sha256').update(readFileSync(path.join(root, rel))).digest('hex')).join('\n')).digest('hex');
if (errors.length) {
  console.error(`驳回：${errors.length} 条不满足（V${expect}）`);
  errors.forEach(line => console.error('  ' + line));
  process.exit(1);
}
console.log(JSON.stringify({ gate: 'passed', version: expect, files: files.length, screens: screens.length, acceptance: acceptance.length,
  checks: r ? `${r.passed}/${r.total}` : null, zipMiB, digest: digest.slice(0, 16) }));
