import { createHash } from 'node:crypto';
import { hasDatabaseInitializationSource } from './stack-detector.js';

const FULL_SHA = /^[0-9a-f]{40}$/;
const MAX_TREE_ENTRIES = 30_000;
const MAX_TREE_BYTES = 8 * 1024 * 1024;
const DEADLINE_MS = 5_000;

interface TreeEntry {
  mode: string;
  type: 'tree' | 'blob' | 'commit';
  path: string;
  sha: string;
}

const typeByMode = new Map<string, TreeEntry['type']>([
  ['040000', 'tree'], ['100644', 'blob'], ['100755', 'blob'], ['120000', 'blob'], ['160000', 'commit'],
]);

// Git hashes each directory's immediate children in byte order (tree names sort
// as though suffixed with "/"). This detects omitted entries even in a response
// that reports truncated=false and repeats the expected root SHA.
function verifiedEntries(payload: any, treeSha: string): TreeEntry[] | undefined {
  if (payload?.sha !== treeSha || payload.truncated !== false
    || !Array.isArray(payload.tree) || payload.tree.length > MAX_TREE_ENTRIES) return;
  const directories = new Map<string, string>([['', treeSha]]);
  const children = new Map<string, Array<{ sortKey: Buffer; record: Buffer }>>();
  const paths = new Set<string>();
  for (const entry of payload.tree) {
    if (!entry || !typeByMode.has(entry.mode) || typeByMode.get(entry.mode) !== entry.type
      || typeof entry.sha !== 'string' || !FULL_SHA.test(entry.sha) || typeof entry.path !== 'string'
      || entry.path.length > 4096 || entry.path.includes('\0') || Buffer.from(entry.path).toString() !== entry.path || paths.has(entry.path)
      || entry.path.split('/').some((part: string) => !part || part === '.' || part === '..')) return;
    paths.add(entry.path);
    if (entry.type === 'tree') directories.set(entry.path, entry.sha);
    const split = entry.path.lastIndexOf('/');
    const parent = split < 0 ? '' : entry.path.slice(0, split);
    const name = entry.path.slice(split + 1);
    const mode = entry.type === 'tree' ? '40000' : entry.mode;
    const record = Buffer.concat([Buffer.from(mode + ' ' + name + '\0'), Buffer.from(entry.sha, 'hex')]);
    const siblings = children.get(parent) || [];
    siblings.push({ sortKey: Buffer.from(entry.type === 'tree' ? name + '/' : name), record });
    children.set(parent, siblings);
  }
  for (const parent of children.keys()) if (!directories.has(parent)) return;
  for (const [directory, sha] of directories) {
    const entries = children.get(directory) || [];
    entries.sort((a, b) => Buffer.compare(a.sortKey, b.sortKey));
    const size = entries.reduce((sum, entry) => sum + entry.record.length, 0);
    const hash = createHash('sha1').update('tree ' + size + '\0');
    for (const entry of entries) hash.update(entry.record);
    if (hash.digest('hex') !== sha) return;
  }
  return payload.tree;
}

async function readBoundedJson(response: Response, byteLimit: number): Promise<any> {
  if (response.status !== 200 || response.redirected || !response.body
    || Number(response.headers.get('content-length')) > byteLimit) throw new Error('Incomplete GitHub response');
  const chunks: Uint8Array[] = [];
  const reader = response.body.getReader();
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > byteLimit) throw new Error('GitHub response exceeds budget');
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, received)));
}

export async function proveNoRepositoryInitialization(input: {
  repository: string;
  commitSha: string;
  workDirs: readonly string[];
  authorization?: (signal: AbortSignal) => Promise<string | undefined>;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const { repository, workDirs } = input;
  const commitSha = input.commitSha.toLowerCase();
  if (!FULL_SHA.test(commitSha) || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repository)
    || repository.split('/').some(part => part === '.' || part === '..')
    || workDirs.length > 128 || workDirs.some(dir => typeof dir !== 'string' || dir.length > 4096 || dir.split('/').length > 64
      || dir.includes('\0') || dir.includes('\\') || dir.startsWith('/') || dir.split('/').includes('..'))) return false;
  const controller = new AbortController();
  const expires = performance.now() + DEADLINE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function inspect(): Promise<boolean> {
    const authorization = await input.authorization?.(controller.signal);
    controller.signal.throwIfAborted();
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'CDS-Deployment-Source', 'X-GitHub-Api-Version': '2022-11-28',
      ...(authorization ? { Authorization: authorization } : {}) };
    const base = 'https://api.github.com/repos/' + repository + '/git/';
    const read = async (route: string, limit: number) => readBoundedJson(await (input.fetchImpl || fetch)(base + route, {
      headers, signal: controller.signal, redirect: 'error',
    }), limit);
    const commit = await read('commits/' + commitSha, 256 * 1024);
    const treeSha = commit?.tree?.sha;
    if (commit?.sha !== commitSha || typeof treeSha !== 'string' || !FULL_SHA.test(treeSha)) return false;
    const entries = verifiedEntries(await read('trees/' + treeSha + '?recursive=1', MAX_TREE_BYTES), treeSha);
    if (!entries) return false;
    const opaque = entries.filter(entry => entry.type === 'commit' || entry.mode === '120000');
    const needsSource = hasDatabaseInitializationSource(entries.map(entry => entry.path), workDirs, opaque.map(entry => entry.path));
    return !needsSource && performance.now() < expires;
  }
  try {
    const deadline = new Promise<boolean>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(false); }, DEADLINE_MS);
    });
    return await Promise.race([inspect(), deadline]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
