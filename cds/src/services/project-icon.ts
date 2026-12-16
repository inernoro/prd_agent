import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { parse, parseFragment, type DefaultTreeAdapterMap } from 'parse5';
import type { BranchEntry, Project } from '../types.js';

const git = promisify(execFile);
const limit = 24 * 1024;
type Element = DefaultTreeAdapterMap['element'];
const shapes = new Set(['svg', 'g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon']);
const paint = new Set(['viewBox', 'd', 'transform', 'x', 'y', 'width', 'height', 'x1', 'y1', 'x2', 'y2',
  'cx', 'cy', 'r', 'rx', 'ry', 'points', 'fill', 'opacity', 'fill-rule', 'fill-opacity', 'stroke',
  'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-opacity']);

/** Rebuild static geometry. Never return arbitrary repository markup, links,
 * styles, event handlers or executable content to the control plane. */
function geometry(el: Element, depth = 0): string {
  if (depth > 12 || !shapes.has(el.tagName) || el.namespaceURI !== 'http://www.w3.org/2000/svg') return '';
  let attrs = depth ? '' : ' xmlns="http://www.w3.org/2000/svg"';
  for (const attr of el.attrs) {
    if (attr.name === 'xmlns' || attr.prefix === 'xmlns' || attr.name === 'class' || attr.name === 'id') continue;
    if (attr.namespace || !paint.has(attr.name) || !/^[\w .,()+#%\s-]+$/.test(attr.value) || /url\s*\(/i.test(attr.value)) return '';
    attrs += ` ${attr.name}="${attr.value}"`;
  }
  let content = '';
  for (const child of el.childNodes) {
    if (!('tagName' in child) || ['title', 'desc'].includes(child.tagName)) continue;
    const item = geometry(child, depth + 1);
    if (!item) return '';
    content += item;
  }
  if (!depth && !content) return '';
  return `<${el.tagName}${attrs}>${content}</${el.tagName}>`;
}

function iconData(path: string, data: Buffer): string | undefined {
  if (!data.length || data.length > limit) return;
  if (/\.png$/i.test(path)) {
    if (data.length < 33 || data.subarray(0, 16).toString('hex') !== '89504e470d0a1a0a0000000d49484452' ||
        ![data.readUInt32BE(16), data.readUInt32BE(20)].every(n => n > 0 && n <= 1024)) return;
    return 'data:image/png;base64,' + data.toString('base64');
  }
  const svg = parseFragment(data.toString()).childNodes.find(node => 'tagName' in node && node.tagName === 'svg');
  const clean = svg && 'tagName' in svg && geometry(svg);
  if (clean && clean.length <= limit) return 'data:image/svg+xml;base64,' + Buffer.from(clean).toString('base64');
}

function candidates(index: string, html: string) {
  const root = posix.dirname(index);
  const links: { score: number; path: string }[] = [];
  const doc = parse(html);
  const head = doc.childNodes.find((node): node is Element => 'tagName' in node && node.tagName === 'html')
    ?.childNodes.find((node): node is Element => 'tagName' in node && node.tagName === 'head');
  for (const tag of head?.childNodes ?? []) {
    if (!('tagName' in tag) || tag.tagName !== 'link') continue;
    const { rel, href, sizes } = Object.fromEntries(tag.attrs.map(a => [a.name, a.value]));
    const name = href?.split(/[?#]/)[0]?.replace(/^\.?\//, '');
    if (!/(?:^|\s)(?:apple-touch-)?icon(?:\s|$)/i.test(rel ?? '') || !name ||
        !/^[\w-]+(?:\/[\w-]+)*\.(svg|png)$/i.test(name)) continue;
    const score = (/\.svg$/i.test(name) ? 4 : 0) + (sizes === '16x16' ? -1 : 0);
    for (const dir of ['public', '']) links.push({ score, path: posix.join(root, dir, name) });
  }
  return links.sort((a, b) => b.score - a.score).map(row => row.path);
}

function priority(file: string) {
  return (file.includes('/') ? /(?:^|[/-])admin\//i.test(file) ? 1 : 2 : 0) * 10 + file.split('/').length;
}

export async function discoverProjectIcon(files: string[], read: (file: string) => Promise<Buffer>) {
  const allowed = files.filter(p => !/(?:^|\/)(?:node_modules|dist|build|vendor|examples?|tests?|fixtures?|docs?|storybook|\.[^/]+)\//i.test(p));
  const icons = new Set(allowed.filter(p => /\.(?:png|svg)$/i.test(p)));
  const paths: string[] = [];
  for (const index of allowed.filter(p => /(^|\/)index\.html$/.test(p)).sort((a, b) => priority(a) - priority(b)).slice(0, 5)) {
    const html = await read(index);
    if (html.length) paths.push(...candidates(index, html.toString()));
  }
  paths.push(...allowed.filter(p => /(?:^|\/)(?:favicon|apple-touch-icon)\.(?:svg|png)$/i.test(p))
    .sort((a, b) => priority(a) - priority(b)));
  for (const path of [...new Set(paths)].filter(p => icons.has(p)).slice(0, 8)) {
    const value = iconData(path, await read(path));
    if (value) return value;
  }
}

type Snapshot = { sha: string; icon?: string };
type Cached = { refreshed: number; tip?: string; value?: Snapshot; pending?: Promise<void> };
const cache = new Map<string, Cached>();
let active = 0;
const queue: (() => void)[] = [];

export async function inspectProjectIcon(root: string, branch: string, tip?: string, last?: Snapshot): Promise<Snapshot> {
  const run = async (args: string[], maxBuffer = 1024) => (await git('git', ['--no-replace-objects', '-C', root, ...args],
    { env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' }, encoding: 'buffer', timeout: 2500, maxBuffer })).stdout;
  const rev = (ref: string) => run(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']);
  let sha = (await rev('refs/remotes/origin/' + branch).catch(() => rev('refs/heads/' + branch))).toString().trim();
  if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('invalid revision');
  // Preview deployments can fetch the commit by SHA without moving origin/main.
  // Only use an available descendant in the same repository. Never follow the
  // checkout's HEAD or a pinned preview back to an older or unrelated revision.
  if (tip && tip !== sha && tip.length === sha.length) {
    const forward = await run(['merge-base', '--is-ancestor', sha, tip]).then(() => true, () => false);
    if (forward) sha = tip;
  }
  if (sha === last?.sha) return last;
  // Git objects only. No worktree reads, symlink following, fetches or project scripts.
  const tree = (await run(['ls-tree', '-r', '-z', sha], 8 * 1024 * 1024)).toString().split('\0');
  const files = new Map<string, string>();
  for (const row of tree) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t([\w./-]+\.(?:html|svg|png))$/i.exec(row);
    if (match) files.set(match[2], match[1]);
  }
  const icon = await discoverProjectIcon([...files.keys()], async path => {
    try {
      return await run(['cat-file', 'blob', files.get(path)!], path.endsWith('.html') ? 128 * 1024 : limit);
    } catch (error) {
      // Oversized files are ineligible. A failed read is not a new snapshot.
      if ((error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return Buffer.alloc(0);
      throw error;
    }
  });
  return { sha, icon };
}

// execFile 返回 Promise 之前的 spawn 会同步占用发起线程。大堆主控在一次
// 项目列表访问中可能连续创建数十个 Git 进程。将整个读取放在一个工作线程，
// 保留外层两项并发和缓存。没有读取时该线程不阻止主控正常退出。
type Inspection = Parameters<typeof inspectProjectIcon>;
type Complete = (value: Snapshot | undefined) => void;
type IconReader = { worker: Worker; inspect(args: Inspection): Promise<Snapshot | undefined> };
let reader: IconReader | undefined;

function createReaderWorker(): Worker {
  if (!import.meta.url.endsWith('.ts')) {
    return new Worker(new URL('./project-icon-worker.js', import.meta.url), { execArgv: [] });
  }
  // 仅源码运行时使用 tsx。入口固定在本模块旁，仓库信息只随消息传入。
  const api = createRequire(import.meta.url).resolve('tsx/esm/api');
  const entry = new URL('./project-icon-worker.ts', import.meta.url).href;
  const loader = `require(${JSON.stringify(api)}).tsImport(${JSON.stringify(entry)}, { parentURL: ${JSON.stringify(import.meta.url)} });`;
  return new Worker(loader, { eval: true, execArgv: [] });
}

function startReader(): IconReader {
  const worker = createReaderWorker();
  const pending = new Map<number, Complete>();
  let seq = 0;
  const stop = () => {
    if (reader?.worker === worker) reader = undefined;
    for (const finish of pending.values()) finish(undefined);
    pending.clear();
  };
  worker.on('message', ({ id, value }: { id: number; value?: Snapshot }) => {
    const finish = pending.get(id);
    pending.delete(id);
    finish?.(value);
  });
  worker.once('messageerror', () => { stop(); void worker.terminate(); });
  worker.once('error', stop);
  worker.once('exit', stop);
  worker.unref();
  return {
    worker,
    inspect: (args: Inspection) => new Promise<Snapshot | undefined>(resolve => {
      const id = ++seq;
      pending.set(id, resolve);
      try { worker.postMessage({ id, args }); }
      catch { pending.delete(id); resolve(undefined); }
    }),
  };
}

type BranchTip = Pick<BranchEntry, 'projectId' | 'branch' | 'pinnedCommit' | 'githubCommitSha'>;

/** A new default-branch tip wakes the cache. Otherwise check local refs at
 * most once a minute. Card requests never wait for Git. */
export function projectIcon(project: Project, warm = false, branches?: readonly BranchTip[]): string | undefined {
  const { repoPath, gitDefaultBranch = 'main' } = project;
  if (!repoPath || project.mirror || (!warm && project.cloneStatus && project.cloneStatus !== 'ready')) return;
  const branch = gitDefaultBranch || 'main';
  if (!/^[\w./-]+$/.test(branch) || branch.includes('..')) return;
  const head = branches?.find(b => b.projectId === project.id && b.branch === branch && !b.pinnedCommit)?.githubCommitSha;
  const tip = head && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head) ? head.toLowerCase() : undefined;
  const key = JSON.stringify([project.id, repoPath, project.gitRepoUrl, branch]);
  const item = cache.get(key) ?? { refreshed: 0 };
  if (!item.pending && (warm || tip !== item.tip || Date.now() - item.refreshed > 60_000)) {
    item.tip = tip;
    cache.set(key, item);
    if (cache.size > 512) cache.delete(cache.keys().next().value!);
    item.pending = (async () => {
      if (active >= 2) await new Promise<void>(resolve => queue.push(resolve));
      else active++;
      try {
        if (!reader) await new Promise<void>(resolve => setImmediate(resolve));
        const value = await (reader ??= startReader()).inspect([repoPath, branch, tip, item.value]);
        if (value) item.value = value;
      } catch { /* A temporary fetch/clone failure must not blank the last known icon. */ }
      finally {
        item.refreshed = Date.now();
        item.pending = undefined;
        const next = queue.shift();
        if (next) next(); else active--;
      }
    })();
  }
  return item.value?.icon;
}
