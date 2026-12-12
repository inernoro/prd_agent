import { createHash, randomUUID } from 'node:crypto';
import type { ServerEventLogSink } from './server-event-log-store.js';
import { selfStatusCache } from './self-status-cache.js';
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

interface TreeProofInput {
  repository: string;
  commitSha: string;
  workDirs: readonly string[];
  authorization?: (signal: AbortSignal) => Promise<string | undefined>;
  fetchImpl?: typeof fetch;
  audit: ServerEventLogSink | null | undefined;
  projectId: string;
  branchId: string;
  deploymentRunId?: string;
  instanceId?: string;
  configUpdatedAt?: string;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function field(value: unknown, expected: 'sha' | 'array' | 'boolean') {
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const state = value === undefined ? 'missing' : value === null ? 'null'
    : value === '' ? 'empty' : typeof value === 'string' && !value.trim() ? 'blank'
    : type !== (expected === 'sha' ? 'string' : expected) ? 'wrong-type'
    : expected === 'sha' && !FULL_SHA.test(String(value)) ? 'invalid-format' : 'valid';
  return { type, state, length: typeof value === 'string' || Array.isArray(value) ? value.length : undefined,
    value: state === 'valid' && expected !== 'array' ? value : undefined };
}

// GitHub commit messages, paths, authors and echoed errors may contain credentials or personal data.
// Keep only diagnostic fields. Unknown reasons are correlated by digest, never copied verbatim.
function responseSnapshot(body: any, commit: boolean, error: boolean) {
  const reason = error && typeof body?.message === 'string' ? body.message : '';
  const knownReason = /^(Bad credentials|Not Found|Resource not accessible by integration|API rate limit exceeded|Validation Failed|Requires authentication|Forbidden|Internal Server Error)\b/i.exec(reason)?.[1];
  const code = body?.code ?? body?.errors?.[0]?.code;
  return {
    sha: field(body?.sha, 'sha'),
    ...(commit ? { treeSha: field(body?.tree?.sha, 'sha') }
      : { tree: field(body?.tree, 'array'), truncated: field(body?.truncated, 'boolean') }),
    upstreamStatus: /^\d{3}$/.test(String(body?.status)) ? Number(body.status) : null,
    upstreamCode: typeof code === 'string' && /^(missing|missing_field|invalid|already_exists|unprocessable|custom|forbidden|rate_limited|not_found)$/i.test(code) ? code : null,
    upstreamSuccess: typeof body?.success === 'boolean' ? body.success : null,
    upstreamReason: knownReason || (reason ? 'other' : null),
    reasonSha256: reason ? sha256(reason) : null,
  };
}

export async function proveNoRepositoryInitialization(input: TreeProofInput): Promise<boolean> {
  const { repository, workDirs } = input;
  const commitSha = input.commitSha.toLowerCase();
  if (!FULL_SHA.test(commitSha) || repository.length > 256 || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repository)
    || repository.split('/').some(part => part === '.' || part === '..')
    || workDirs.length > 128 || workDirs.some(dir => typeof dir !== 'string' || dir.length > 4096 || dir.split('/').length > 64
      || dir.includes('\0') || dir.includes('\\') || dir.startsWith('/') || dir.split('/').includes('..'))) return false;
  const { audit, projectId, branchId } = input;
  const operationId = input.deploymentRunId || randomUUID();
  const proofId = randomUUID();
  const missingAudit = () => console.warn('[deployment-source-tree-proof] 无法确认响应审计，回退到 Git', proofId);
  if (!projectId || !branchId || !audit?.recordImmediate || !audit.findRecent) {
    missingAudit();
    return false;
  }
  const controller = new AbortController();
  const expires = performance.now() + DEADLINE_MS;
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('deadline')); }, DEADLINE_MS);
  });
  const bounded = <T>(task: Promise<T>) => Promise.race([task, deadline]);
  let authorization: string | undefined;

  async function read(kind: 'commit' | 'tree', expected: string): Promise<string | boolean> {
    controller.signal.throwIfAborted();
    const commit = kind === 'commit';
    const attempt = commit ? 1 : 2;
    const requestId = proofId + ':' + attempt;
    const url = 'https://api.github.com/repos/' + repository + '/git/' + (commit ? 'commits/' + expected : 'trees/' + expected + '?recursive=1');
    const limit = commit ? 256 * 1024 : MAX_TREE_BYTES;
    const started = Date.now();
    const digest = createHash('sha256');
    let response: Response | undefined;
    let received = 0, complete = false;
    let parseState = 'no-response', localDecision = 'network-error';
    let snapshot: ReturnType<typeof responseSnapshot> | undefined;
    try {
      response = await bounded((input.fetchImpl || fetch)(url, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'CDS-Deployment-Source',
          'X-GitHub-Api-Version': '2022-11-28', ...(authorization ? { Authorization: authorization } : {}) },
        signal: controller.signal, redirect: 'error',
      }));
      parseState = 'body-read-failed';
      localDecision = 'body-read-failed';
      if (!response.body) { localDecision = 'no-body'; return false; }
      const chunks: Uint8Array[] = [];
      const reader = response.body.getReader();
      try {
        if (Number(response.headers.get('content-length')) > limit) { localDecision = 'oversize'; return false; }
        while (true) {
          const { done, value } = await bounded(reader.read());
          if (done) { complete = true; break; }
          received += value.byteLength;
          if (received > limit) { localDecision = 'oversize'; return false; }
          digest.update(value);
          chunks.push(value);
        }
      } finally {
        if (!complete) void reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      localDecision = parseState = 'invalid-json';
      const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, received)));
      parseState = 'json';
      const rejected = response.status !== 200 || response.redirected || body?.success === false;
      snapshot = responseSnapshot(body, commit, rejected);
      if (rejected) { localDecision = response.status !== 200 ? 'http-error' : 'upstream-rejected'; return false; }
      localDecision = 'identity-mismatch';
      if (body?.sha !== expected) return false;
      if (commit) {
        const treeSha = body?.tree?.sha;
        if (typeof treeSha !== 'string' || !FULL_SHA.test(treeSha)) { localDecision = 'invalid-tree-sha'; return false; }
        localDecision = 'commit-bound';
        return treeSha;
      }
      localDecision = body.truncated === true ? 'truncated-tree' : 'invalid-git-tree';
      const entries = verifiedEntries(body, expected);
      if (!entries) return false;
      const opaque = entries.filter(entry => entry.type === 'commit' || entry.mode === '120000');
      const needsSource = hasDatabaseInitializationSource(entries.map(entry => entry.path), workDirs, opaque.map(entry => entry.path));
      localDecision = needsSource ? 'requires-source' : performance.now() >= expires ? 'timeout' : 'tree-proven';
      return localDecision === 'tree-proven';
    } catch {
      if (controller.signal.aborted) localDecision = 'timeout';
      return false;
    } finally {
      const media = response?.headers.get('content-type')?.split(';')[0].trim();
      const upstream = response?.headers.get('x-github-request-id');
      const size = Number(response?.headers.get('content-length') ?? NaN);
      const checked = localDecision === 'commit-bound' || localDecision === 'tree-proven';
      const ended = Date.now();
      // recordImmediate may no-op while the store is unavailable. Never use an unconfirmed proof.
      const persist = async () => {
        await audit!.recordImmediate!({
          category: 'system', severity: checked ? 'info' : 'warn', source: 'deployment-source-tree-proof',
          action: 'github.git.' + kind + '.response', projectId, branchId, operationId, requestId, commitSha,
          details: {
            proofId, attempt, deploymentRunId: input.deploymentRunId, method: 'GET', target: url,
            startedAt: new Date(started).toISOString(), endedAt: new Date(ended).toISOString(), durationMs: ended - started,
            timeoutMs: DEADLINE_MS, maxResponseBytes: limit, configUpdatedAt: input.configUpdatedAt,
            instanceId: input.instanceId, buildSha: selfStatusCache.getSnapshot().headSha || null,
            authorizationFingerprint: authorization ? sha256(authorization) : null,
            responseReceived: !!response, httpStatus: response?.status ?? null,
            contentType: media && /^(application\/(?:vnd.github\+|problem\+)?json|text\/(?:plain|html))$/i.test(media) ? media : null,
            upstreamRequestId: upstream && /^[a-f0-9:]{1,128}$/i.test(upstream) ? upstream : null,
            originalBytes: complete ? received : Number.isSafeInteger(size) && size >= 0 ? size : null,
            receivedBytes: received, responseSha256: complete ? digest.digest('hex') : null,
            truncated: !!response && !complete, omissionReason: complete ? 'allowlisted fields only, body and paths omitted' : localDecision,
            parseState, snapshot, localDecision, recovery: checked ? (commit ? 'verify-tree' : 'skip-checkout') : 'git-checkout',
          },
        });
        const saved = await audit!.findRecent!({ projectId, requestId, limit: 1 });
        if (!saved.some(row => row.requestId === requestId && row.projectId === projectId && row.operationId === operationId)) throw new Error('audit unavailable');
      };
      // A transport that already exhausted the deadline still gets its audit. Do not
      // wait on a stalled store past the Git fallback deadline or retry the HTTP call.
      const saved = persist().catch(() => { missingAudit(); return false; });
      if (!controller.signal.aborted && await bounded(saved) === false) throw new Error('audit unavailable');
    }
  }
  try {
    authorization = await bounded(Promise.resolve(input.authorization?.(controller.signal)));
    const treeSha = await read('commit', commitSha);
    return typeof treeSha === 'string' && await read('tree', treeSha) === true && performance.now() < expires;
  } catch {
    return false;
  } finally {
    clearTimeout(timer!);
    controller.abort();
  }
}
