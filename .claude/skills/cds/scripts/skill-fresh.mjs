#!/usr/bin/env node
// 技能是不是最新的：开工前跑一次（用户说「获取最新代码」时也跑）。
//
//   node <技能根>/cds/scripts/skill-fresh.mjs
//
// 为什么需要：项目技能从主检出读取，在工作树里拉最新代码不会更新已经加载的技能。
// 2026-11-25 的教训：工作树已是最新，加载的却是主检出里落后 180 个提交的 v0.23.1，「提出设计」被当成了直接改代码。
//
// 已绑定的项目安装包先走受保护的整包升级。源码检出、未绑定项目和禁用升级时仍只检查。
// 在技能所在的仓库 fetch origin/main，比较技能目录在 HEAD 和 origin/main 的树。
//   一致 → 退出码 0。
//   不一致且本地落后 → 退出码 1：先看当前工作目录（工作树）里有没有和 origin/main 一致的技能，有就给出路径；
//     没有就给用户一条 git pull 命令。不自己 pull，不改主检出。
//   不是 git 检出（通过「接入 CDS」下载安装的技能）或连不上 origin → 改问 CDS：比较本地 cdscli 版本和
//     <CDS>/api/agent/setup.json 的 cliVersion，落后就退出码 1，并提示从公开技能归档更新。拿不到 CDS 地址时不拦。
//   和 origin/main 一致时也问 CDS：仓库里的 CLI 比线上旧时退出码 1，提示从同一 CDS 的公开归档更新。
//   本地有未提交改动 → 退出码 0 并说明原因（不拦）。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const skillDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const tryGit = (cwd, ...args) => { try { return git(cwd, ...args); } catch { return null; } };
const say = (code, text, extra = {}) => { console.log(JSON.stringify({ fresh: code === 0, ...extra })); console.log(text); process.exit(code); };

/* 外部接入：技能是从 CDS 下载的，对照 CDS 正在提供的技能包版本 */
async function againstCds(why, inGit = false) {
  let local;
  try { local = (readFileSync(path.join(skillDir, 'cli', 'cdscli.py'), 'utf8').match(/^VERSION = "([\d.]+)"/m) ?? [])[1]; } catch { /* 没有 CLI 就跳过 */ }
  let host = process.env.CDS_HOST;
  // A read-only version check must not recommend a site supplied by Git either.
  if (!host && rootDir && existsSync(updater)) {
    try {
      const check = JSON.parse(runUpdater(['--check-origin']));
      if (check.status) say(0, '无法确认原 CDS 站点，跳过版本检查。', { reason: check.status, fresh: false });
      host = check.origin;
    } catch { /* No verified binding. */ }
  }
  if (!local || !host) say(0, `${why}，也拿不到 CDS 地址，跳过新旧检查。`, { reason: 'no-host' });
  const origin = String(host).replace(/\/+$/, '');
  let remote;
  try {
    const res = await fetch(`${origin}/api/agent/setup.json?target=system&skills=cds`, { redirect: 'error', signal: AbortSignal.timeout(15000) });
    remote = (await res.json()).cliVersion;
  } catch { say(0, `${why}，连不上 CDS，跳过新旧检查。`, { reason: 'offline' }); }
  const older = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0); return false; };
  if (!remote || !older(local, remote)) say(0, '技能是最新的（对照 CDS 的技能包）。', { skillDir, local, remote });
  const status = inGit
    ? `仓库里的 CLI 比 CDS 旧。本地 ${local}，CDS 提供 ${remote}。`
    : `技能过期。本地 ${local}，CDS 提供 ${remote}。`;
  const update = `按接入说明从 ${origin}/api/skills/cds-pack/download 下载公开归档。核对清单后更新当前工作区，并复用已有授权自检。`;
  say(1, status + "\n" + update, { skillDir, local, remote, inGit });
}

const python = process.platform === 'win32' ? 'python' : 'python3';
const updater = path.join(skillDir, 'cli', 'skill_update.py');
const updaterSha256 = '2a7d44166e3d205276559ed2e4acba76600bb55d23afe544ebc6601fa0f7e9d0';
function runUpdater(options) {
  // The workspace receipt cannot authenticate its own helper. Check the
  // launcher's pin and pass exactly those bytes, with no second file read.
  let source;
  try {
    if (realpathSync(updater) === updater && statSync(updater).isFile()) {
      source = readFileSync(updater, 'utf8').replace(/\r\n/g, '\n');
    }
  } catch { /* Missing or unreadable helper. */ }
  if (!source || createHash('sha256').update(source).digest('hex') !== updaterSha256) {
    say(0, '无法确认升级脚本，已保留原版。', { reason: 'untrusted-helper', fresh: false });
  }
  return execFileSync(python, ['-I', '-B', '-', '--entry', updater, ...options],
    { input: source, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
}

// A trusted Agent may be using the current preflight outside the old checkout.
// Never select another project from a list or infer a host from an API payload.
// Use the same updater and the same lock, binding, recovery and opt-out checks.
function workspaceRoot() {
  const top = tryGit(process.cwd(), 'rev-parse', '--show-toplevel');
  try { return top && realpathSync(top); } catch { return null; }
}
const rootDir = workspaceRoot();
function workspaceJson(relative) {
  if (!rootDir) return null;
  const file = path.join(rootDir, relative);
  try {
    // Resolve the checkout itself once. Links below it remain untrusted.
    if (realpathSync(file) !== file || !statSync(file).isFile()) return null;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch { return null; }
}
function boundWorkspace() {
  if (!rootDir || existsSync(path.join(rootDir, 'cds/src/routes/bootstrap.ts'))) return false;
  const roots = ['.cds/managed-skills', '.agents', '.claude'];
  if (roots.some(dir => path.join(rootDir, dir, 'skills', 'cds') === skillDir)) return false;
  // Both hosts may exist at different versions. The updater validates the
  // complete installation and binding again, including any managed tree.
  return roots.some(dir => {
    const installed = workspaceJson(path.join(dir, 'skills/cds/cli/cds-skill-manifest.json'));
    return installed && ((dir === roots[0] && installed.updateProtocol === 'cds-skill-update.v2')
      || (/^0\.27\.2[45]$/.test(installed.version) && !installed.updateProtocol));
  });
}
const requested = process.argv.length === 3 && process.argv[2] === '--bound-project';
// An ordinary read-only check must still check freshness of the loaded host.
const bound = requested || (!process.env.CDSCLI_NO_AUTO_UPDATE && boundWorkspace());
const args = [];
if (bound) {
  if (process.env.CDSCLI_NO_AUTO_UPDATE) say(0, '已关闭自动更新。', { reason: 'disabled', fresh: false });
  // Never promote worktree data to an explicit host. The same trusted
  // helper checks provenance for the preflight, CLI and project migration.
  if (!rootDir || !existsSync(updater)) {
    say(0, '未确认当前项目的原有绑定，保留原版。', { reason: 'unbound', fresh: false });
  }
  args.push('--bound-project');
}
if (!process.env.CDSCLI_NO_AUTO_UPDATE && existsSync(updater)) {
  let status, skillsRoot;
  try {
    const output = runUpdater(args);
    ({ status, skillsRoot } = JSON.parse(output));
  } catch (error) {
    if (error.stdout?.includes('restore-required')) {
      say(1, '技能更新未完成。请按 .cds/skill-backups/pending 指向的备份恢复原版，确认完整后移除 pending 并重试。', { reason: 'restore-required' });
    }
    // The bootstrap helper also returns 1 for a deliberate skip (e.g. edited files).
    if (bound && error.status === 1) {
      try { ({ status } = JSON.parse(error.stdout)); } catch { /* no verified result */ }
    }
    if (error.signal || (error.status && !status)) say(1, '技能检查意外中断，请重试。', { reason: 'interrupted' });
  }
  if (status === 'busy') say(1, '另一个命令正在更新技能，请稍后重试。', { reason: status });
  if (status === 'interrupted') say(1, '技能更新已中断并回退，请重试。', { reason: status });
  if (bound && !skillsRoot && ['current', 'updated'].includes(status)) {
    say(0, '未找到当前项目的托管技能，保留原版。', { reason: 'unmanaged', fresh: false });
  }
  const activeDir = skillsRoot ? path.join(skillsRoot, 'cds') : skillDir;
  if (status === 'updated') say(0, '已升级，请重新读取本次所需的技能，并用已有授权自检。', { skillDir: activeDir, updated: true });
  if (status === 'current') say(0, '当前技能包已是最新版本。', { skillDir: activeDir });
  if (status === 'permission-required') say(1, '请先确认新版授权范围。保留原版，不自动申请权限。', { reason: status });
  if (['untrusted-binding', 'untrusted-host', 'binding-conflict'].includes(status)) {
    say(0, '无法确认原 CDS 站点，已保留原版。', { reason: status, fresh: false });
  }
  if (status === 'local-changes') say(0, '保留本地改动，跳过升级。', { reason: status, fresh: false });
  if (['unavailable', 'invalid-package'].includes(status)) {
    say(0, '本次未升级，继续使用原版，下次自动重试。', { reason: status, fresh: false });
  }
  if (bound) say(0, '当前项目未满足自动更新条件，保留原版。', { reason: status || 'unavailable', fresh: false });
}

const root = tryGit(skillDir, 'rev-parse', '--show-toplevel');
if (!root) await againstCds('技能不在 git 检出里（通过接入 CDS 安装）');
const rel = path.relative(root, skillDir).split(path.sep).join('/');
const local = tryGit(root, 'rev-parse', `HEAD:${rel}`);
if (!local) await againstCds('技能来自工作区安装包');
if (tryGit(root, 'fetch', '--quiet', 'origin', 'main') === null) await againstCds('连不上 origin', true);
const remote = tryGit(root, 'rev-parse', `origin/main:${rel}`);
if (!remote) await againstCds('origin/main 没有此技能目录的版本记录', true);
/* 和 origin/main 一致也要问 CDS：仓库里的 CLI 可能比线上旧（2026-11-25：main 0.26.10、线上 0.26.20，设计发布自检直接拒绝） */
if (local === remote) await againstCds('技能和 origin/main 一致', true);
if (tryGit(root, 'status', '--porcelain', '--untracked-files=no', '--', rel)) say(0, '技能目录有未提交的改动，按本地文件用。', { reason: 'local-edits', skillDir });
if (tryGit(root, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD') !== null) {
  await againstCds('当前分支已包含 origin/main', true);
}
const behind = Number(tryGit(root, 'rev-list', '--count', 'HEAD..origin/main') ?? 0);

/* 当前工作目录（多半是工作树）里有没有最新的技能 */
const cwdRoot = rootDir;
const fresher = cwdRoot && cwdRoot !== root && existsSync(path.join(cwdRoot, rel)) && tryGit(cwdRoot, 'rev-parse', `HEAD:${rel}`) === remote
  && !tryGit(cwdRoot, 'status', '--porcelain', '--untracked-files=no', '--', rel) ? path.join(cwdRoot, rel) : null;
say(1, [
  `技能过期：加载的是 ${skillDir}，比 origin/main 落后 ${behind} 个提交。不要用已加载的旧内容干活。`,
  fresher ? `改读这里的最新文件：${fresher}（SKILL.md 和 reference/ 都从这里读）。` : '当前目录里没有最新的技能。',
  `请用户在主检出更新（技能不会自己改主检出）：git -C "${root}" pull --ff-only`,
].join('\n'), { skillDir, behind, fresher });
