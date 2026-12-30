/**
 * 发布中心「版本」一侧的只读 Git：最近的提交、标签、两版之间差了什么。
 * 只读本地引用，不 fetch、不连目标机器；读不到就如实给原因，不编数。
 */
import type { IShellExecutor } from '../types.js';
import { createReleaseGitRunner, type ReleaseGitRunner } from './release-git-reader.js';

const FULL_SHA = /^[0-9a-f]{40}$/i;
const SEP = '\x1f';
const FORMAT = ['%H', '%an', '%aI', '%s'].join('%x1f');

export interface ReleaseVersionCommit { sha: string; author: string; at: string; subject: string }
export interface ReleaseVersionList { commits: ReleaseVersionCommit[]; tags: Record<string, string>; unavailableReason?: string }
export interface ReleasePreviewFile { path: string; kind: 'added' | 'modified' | 'deleted'; area: string }
export interface ReleaseCommitPreview {
  fromCommit: string; toCommit: string; same?: boolean; backwards?: boolean; diverged?: boolean; comparedAt: string;
  commits: ReleaseVersionCommit[]; files: ReleasePreviewFile[];
  migrations: Array<{ name: string; effect: string; blocking: boolean }>;
  config: Array<{ key: string; change: 'added' | 'modified' | 'removed'; note: string }>;
  truncated?: boolean; unavailableReason?: string;
}

export function parseCommitLines(stdout: string): ReleaseVersionCommit[] {
  return stdout.split('\n').flatMap(line => {
    const [sha, author, at, ...subject] = line.split(SEP);
    return FULL_SHA.test(sha || '') ? [{ sha, author: author || '', at: at || '', subject: subject.join(SEP) }] : [];
  });
}

export function parseTags(stdout: string): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const line of stdout.split('\n')) {
    const [name, object, peeled] = line.split(SEP);
    const sha = peeled || object;
    // 引用按新到旧排好：同一提交有多个标签时取最新那个。
    if (name && FULL_SHA.test(sha || '') && !tags[sha]) tags[sha] = name;
  }
  return tags;
}

export function parseNameStatus(stdout: string): ReleasePreviewFile[] {
  return stdout.split('\n').flatMap(line => {
    const [status, first, second] = line.split('\t');
    const path = second || first;
    if (!status || !path) return [];
    return [{ path, kind: status[0] === 'A' ? 'added' as const : status[0] === 'D' ? 'deleted' as const : 'modified' as const, area: areaOf(path) }];
  });
}

/** 改到哪一块：按目录归类，只为让人一眼看出范围。 */
export function areaOf(path: string): string {
  if (/(^|\/)(docs?|README)|\.md$/i.test(path)) return '文档';
  if (/(^|\/)(tests?|__tests__|e2e)\/|\.(test|spec)\./i.test(path)) return '测试';
  if (/\.(tsx|jsx|vue|css|scss|html)$/i.test(path)) return '页面';
  if (/(^|\/)(scripts?|deploy|ops|\.github)\/|Dockerfile|compose.*\.ya?ml$|\.sh$/i.test(path)) return '部署与脚本';
  const top = path.split('/')[0];
  return path.includes('/') ? top : '根目录';
}

/** 数据库结构和运行配置单独列：它们决定要不要提前准备。只看文件名，具体内容仍要点开看。 */
export function migrationsIn(files: ReleasePreviewFile[]): ReleaseCommitPreview['migrations'] {
  return files.filter(file => file.kind !== 'deleted' && /(^|\/)migrations?\/|\.sql$|indexes?\.(ya?ml|json|md)$/i.test(file.path))
    .map(file => ({ name: file.path, effect: /index/i.test(file.path) ? '索引清单有改动，发布脚本会核对' : '数据库结构有改动', blocking: false }));
}
export function configIn(files: ReleasePreviewFile[]): ReleaseCommitPreview['config'] {
  return files.filter(file => /(^|\/)(\.env[^/]*|[^/]*compose[^/]*\.ya?ml|appsettings[^/]*\.json|nginx[^/]*\.conf)$/i.test(file.path))
    .map(file => ({ key: file.path, change: file.kind === 'deleted' ? 'removed' as const : file.kind, note: '发布前确认目标环境的配置跟得上' }));
}

export class ReleaseVersionReader {
  private readonly cache = new Map<string, { at: number; value: Promise<ReleaseVersionList> }>();
  private readonly previews = new Map<string, ReleaseCommitPreview>();
  private previewTail: Promise<unknown> = Promise.resolve();
  private readonly run: ReleaseGitRunner;

  constructor(private readonly rootOf: (projectId: string) => string | undefined, shell?: IShellExecutor,
    runner?: ReleaseGitRunner, private readonly ttlMs = 60_000, private readonly limit = 30) {
    this.run = runner ?? createReleaseGitRunner(shell);
  }

  /** head 是主干轴已经解析好的最新提交；extra 是各环境在跑、但可能不在最近 N 条里的提交。 */
  async list(projectId: string, head: string, extra: string[]): Promise<ReleaseVersionList> {
    const root = this.rootOf(projectId);
    if (!root) return { commits: [], tags: {}, unavailableReason: '项目仓库不在本机，读不到提交' };
    const wanted = [...new Set(extra.filter(sha => FULL_SHA.test(sha)))].sort();
    const key = [projectId, head, ...wanted].join('|');
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value;
    const value = this.read(root, head, wanted);
    this.cache.set(key, { at: Date.now(), value });
    if (this.cache.size > 50) this.cache.delete(this.cache.keys().next().value!);
    return value;
  }

  private async read(root: string, head: string, extra: string[]): Promise<ReleaseVersionList> {
    const git = async (...args: string[]): Promise<string | undefined> => { try { return await this.run(['-C', root, ...args]); } catch { return undefined; } };
    const recent = FULL_SHA.test(head) ? await git('log', '-n', String(this.limit), `--format=${FORMAT}`, head) : undefined;
    const commits = parseCommitLines(recent || '');
    const known = new Set(commits.map(commit => commit.sha));
    const missing = extra.filter(sha => !known.has(sha));
    // 某个提交本地没有时，整条命令会失败：逐条退回，能读多少读多少。
    if (missing.length) {
      const together = await git('log', '--no-walk=sorted', `--format=${FORMAT}`, ...missing);
      const rows = together !== undefined ? parseCommitLines(together)
        : await missing.reduce<Promise<ReleaseVersionCommit[]>>(async (done, sha) => [...await done, ...parseCommitLines(await git('log', '-n', '1', `--format=${FORMAT}`, sha) || '')], Promise.resolve([]));
      commits.push(...rows.sort((a, b) => b.at.localeCompare(a.at)));
    }
    const tags = parseTags(await git('for-each-ref', '--count=300', '--sort=-creatordate', '--format=%(refname:short)%1f%(objectname)%1f%(*objectname)', 'refs/tags') || '');
    return { commits, tags, ...(commits.length ? {} : { unavailableReason: '读不到主干提交，请确认项目仓库已同步' }) };
  }

  /** 两个固定提交之间的差异不会变，算出来就留着；读取失败的不留。Git 读取是全局单队列，这里也不并发。 */
  async preview(projectId: string, from: string, to: string): Promise<ReleaseCommitPreview> {
    const key = `${projectId}|${from}|${to}`;
    const hit = this.previews.get(key);
    if (hit) return { ...hit, comparedAt: new Date().toISOString() };
    const next = this.previewTail.then(() => this.previews.get(key) ?? this.compare(projectId, from, to));
    this.previewTail = next.catch(() => {});
    const value = await next;
    if (!value.unavailableReason) {
      this.previews.set(key, value);
      if (this.previews.size > 200) this.previews.delete(this.previews.keys().next().value!);
    }
    return value;
  }

  private async compare(projectId: string, from: string, to: string): Promise<ReleaseCommitPreview> {
    const base = { fromCommit: from, toCommit: to, comparedAt: new Date().toISOString(), commits: [], files: [], migrations: [], config: [] };
    if (from && from === to) return { ...base, same: true };
    const root = this.rootOf(projectId);
    if (!root) return { ...base, unavailableReason: '项目仓库不在本机，比不出差异' };
    if (!FULL_SHA.test(to) || (from && !FULL_SHA.test(from))) return { ...base, unavailableReason: '提交号不完整，比不出差异' };
    const git = (...args: string[]) => this.run(['-C', root, ...args]);
    try {
      if (!from) {
        const commits = parseCommitLines(await git('log', '-n', '20', `--format=${FORMAT}`, to));
        return { ...base, commits, truncated: commits.length === 20 };
      }
      const forward = Number((await git('rev-list', '--count', `${from}..${to}`)).trim());
      const back = Number((await git('rev-list', '--count', `${to}..${from}`)).trim());
      const backwards = forward === 0 && back > 0;
      const range = backwards ? `${to}..${from}` : `${from}..${to}`;
      const commits = parseCommitLines(await git('log', '-n', '50', `--format=${FORMAT}`, range));
      const files = parseNameStatus(await git('diff', '--name-status', '-M', from, to));
      return { ...base, backwards, diverged: forward > 0 && back > 0, commits, files: files.slice(0, 400), migrations: migrationsIn(files), config: configIn(files),
        truncated: files.length > 400 || (backwards ? back : forward) > commits.length };
    } catch { return { ...base, unavailableReason: '本机仓库里没有其中一版，比不出差异' }; }
  }
}
