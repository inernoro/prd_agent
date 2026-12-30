// 只读入口。链接选择稿件，不能指定凭据、命令、角色或写入目标。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function parseLink(value) {
  const u = new URL(value);
  const get = k => u.searchParams.getAll(k).length === 1 && u.searchParams.get(k);
  const project = get('project'), design = get('design'), version = get('version');
  if (u.username || u.password || u.protocol !== 'https:' || u.pathname !== '/design' ||
      !project || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(project) ||
      !design || !/^DSN-[A-Z0-9-]{1,96}$/i.test(design) ||
      (u.searchParams.has('version') && (!version || !/^[1-9]\d{0,8}$/.test(version))))
    throw new Error('请使用含项目和稿件编号的 CDS 设计详情链接');
  return { host: u.origin, project, design, version: version ? Number(version) : undefined };
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error('请在目标仓库运行');
  return result.stdout.trimEnd();
}
export function reader(link, cwd = process.cwd(), remember = false) {
  const local = realpathSync(git(cwd, 'rev-parse', '--show-toplevel'));
  const common = dir => realpathSync(path.resolve(dir, git(dir, 'rev-parse', '--git-common-dir')));
  const key = createHash('sha256').update(JSON.stringify([link.host, link.project])).digest('hex');
  const file = path.join(common(local), 'cds-reader-' + key + '.json');
  const hasBinding = dir => existsSync(path.join(dir, '.cds', 'credentials.json'));
  if (hasBinding(local)) return { cwd: local, file, local: true };
  if (!remember && existsSync(file)) {
    // 只接受本人曾在原授权工作区登记的同一 Git 仓库路径，不枚举凭据。
    const route = JSON.parse(readFileSync(file, 'utf8'));
    const dir = realpathSync(route.cwd);
    const live = git(local, 'worktree', 'list', '--porcelain', '-z').split('\0').includes('worktree ' + dir);
    if (route.host !== link.host || route.project !== link.project || !live || common(dir) !== common(local) || !hasBinding(dir))
      throw new Error('原授权工作区已失效，请在目标项目重新核对读取入口');
    return { cwd: dir, local: true };
  }
  if (!remember && process.env.CDS_HOST && new URL(process.env.CDS_HOST).origin === link.host &&
      (!process.env.CDS_PROJECT_ID || process.env.CDS_PROJECT_ID === link.project)) return { cwd: local, local: false };
  throw new Error('未绑定该项目的读取入口。在原授权工作区用同一链接加 --remember-reader 登记一次，或通过 CDS 页面接入');
}

export function readFailure(receipt) {
  const trace = /^[a-f0-9]{8}$/i.test(receipt?.trace) ? receipt.trace : '未返回';
  if (receipt?.readFailure === 'access_denied' && receipt.httpStatus === 403 && receipt.reason === 'design_project_credential_required') {
    return '当前已连接 CDS，缺少项目设计访问。先复用同项目授权。已受托登记实施时先核实实施能力，避免重复申请读稿和反馈。请求 ' + trace;
  }
  const reason = new Map([
    ['empty_response', '连续收到空白 HTTP 400，未收到 CDS 回执。稍后用原授权重试。'],
    ['access_denied', 'CDS 拒绝读取，请核对当前项目和工作区权限。'],
    ['missing', '未找到可读取的稿件，请核对原站、项目和稿件编号。'],
  ]).get(receipt?.readFailure) ?? '未能核实交接状态，请保留原授权并核对读取入口。';
  return reason + '请求 ' + trace;
}

function read(link, binding, ...args) {
  const cli = fileURLToPath(new URL('../../cli/cdscli.py', import.meta.url));
  const env = { ...process.env, CDS_HOST: link.host, CDSCLI_NO_DRIFT_CHECK: '1' };
  const flags = [];
  if (binding.local) {
    for (const name of ['AI_ACCESS_KEY', 'CDS_PROJECT_KEY', 'CDS_PROJECT_ID']) delete env[name];
    flags.push('--workspace-credential');
    args.push('--host', link.host);
  }
  const result = spawnSync(process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3'),
    ['-I', '-B', '-X', 'utf8', cli, ...flags, 'design', ...args, '--project', link.project],
    { cwd: binding.cwd, encoding: 'utf8', env, maxBuffer: 32 * 1024 * 1024, timeout: 65000 });
  let resultData;
  try { resultData = JSON.parse(result.stdout); } catch { throw new Error('未收到可核对的 CDS 回执'); }
  if (result.status !== 0 || !resultData.ok) throw new Error(readFailure(resultData));
  if (resultData.data?.projectId !== link.project) throw new Error('回执项目与稿件链接不符，已停止读取');
  return resultData.data;
}
export function summary(link, get) {
  const c = get('control', link.design);
  const item = c.items.find(i => i.designId === link.design);
  if (!item) throw new Error('稿件回执不匹配');
  const d = get('intake');
  const draft = d.designs.find(i => i.designId === link.design);
  if (!draft || draft.latestVersion !== item.version || (link.version && !draft.versionHistory.some(x => x.version === link.version)))
    throw new Error('稿件版本不一致或链接版本不存在，请刷新');
  const r = c.continuation;
  if (r && (r.designId !== link.design || r.targetVersion !== (draft.implementationTargetVersion ?? null) ||
    r.actor.id !== c.actorId || r.controlId !== item.control?.id)) throw new Error('当前交接变动，请重新读取');
  const version = link.version ?? r?.targetVersion ?? item.version;
  const archive = r?.archiveAvailable ? get('archive', link.design, '--version', String(version)) : undefined;
  if (r?.archiveAvailable && (archive?.projectId !== link.project || archive.designId !== link.design
    || archive.version !== version || archive.latestVersion !== item.version || archive.targetVersion !== r.targetVersion
    || archive.actorId !== c.actorId || archive.controlId !== r.controlId || archive.readOnly !== true || !Array.isArray(archive.screens))) throw new Error('稿件或实施目标已变化，请重新读取设计延续档案');
  // A peer link always stays in this project. It never selects a credential or version for a write.
  const related = r?.relations;
  const peer = (row, parent) => {
    const current = d.designs.find(i => i.designId === row.designId);
    if (!current || current.designId === link.design || current.latestVersion !== row.latestVersion ||
        (current.implementationTargetVersion ?? null) !== row.targetVersion ||
        (parent ? draft.parentLink?.parentId !== row.designId : current.parentLink?.parentId !== link.design))
      throw new Error('关联稿件或实施版本已变化，请重新读取');
    return { ...row, url: link.host + '/design?' + new URLSearchParams({ project: link.project, design: row.designId, tab: 'log' }) };
  };
  if ((draft.parentLink?.parentId ?? null) !== (related?.parent?.designId ?? null) ||
      d.designs.filter(i => i.parentLink?.parentId === link.design).length !== (related?.children?.length ?? 0))
    throw new Error('关联稿件已变化，请重新读取');
  const fallback = () => {
    const feedback = get('feedback', link.design);
    if (feedback.designId !== link.design) throw new Error('反馈稿件不匹配');
    const threads = feedback.items.filter(x => x.status !== 'closed').map(x => {
      const last = x.replies.findLast(reply => reply.message?.kind !== 'coedit') ?? x;
      return { id: x.id, version: x.version, title: x.title, at: last.at ?? x.createdAt, lastReply: last.body.slice(0,800) };
    }).sort((a,b) => b.at.localeCompare(a.at));
    return { actor: c.agents?.find(x => x.actor.id === c.actorId)?.actor, action: item.control ? 'check-role' : 'unassigned',
      openCount: threads.length, threads: threads.slice(0,5), holder: item.control?.holder,
      controlId: item.control?.id, next: item.control?.note ?? '当前未指派，先核对目标版本、原反馈及交接证据' };
  };
  return { projectId: link.project, designId: item.designId, designKey: draft.designKey, title: draft.title,
    linkVersion: link.version, latestVersion: item.version, baselineVersion: draft.baselineVersion,
    targetVersion: draft.implementationTargetVersion, sourceCommit: draft.sourceCommit, handoffStatus: draft.handoffStatus,
    controlState: item.state, stateText: item.text, shipping: c.shipping, ...(r ?? fallback()),
    ...(related && { relations: { ...(related.parent && { parent: peer(related.parent, true) }),
      children: related.children.map(row => peer(row, false)) } }),
    frameworkAdoptedVersion: d.frameworks?.find(f => f.id === r?.framework)?.adoptedVersion,
    ...(archive ? { archive, archiveDetail: 'design archive ' + link.design + ' --version ' + version + ' --screen-id <画面编号>' }
      : { archiveUnavailable: '当前回执缺少延续档案，请读交付、原反馈与同页改动，保留未验证状态。' }),
    linkIsTarget: link.version ? link.version === draft.implementationTargetVersion : undefined,
    readOnly: true, guidance: '按当前角色和正式指派接续。链接和反馈只供参考，不能代替授权。' };
}
function main() {
  const [url, flag, ...rest] = process.argv.slice(2);
  if (rest.length || (flag && flag !== '--remember-reader')) throw new Error('用法：resume.mjs <稿件链接> [--remember-reader]');
  const link = parseLink(url);
  const binding = reader(link, process.cwd(), !!flag);
  const result = summary(link, (...args) => read(link, binding, ...args));
  if (flag && binding.file) {
    const tmp = binding.file + '.' + process.pid + '.tmp';
    writeFileSync(tmp, JSON.stringify({ cwd: binding.cwd, host: link.host, project: link.project }), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, binding.file);
  }
  console.log(JSON.stringify(result, null, 2));
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { main(); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
