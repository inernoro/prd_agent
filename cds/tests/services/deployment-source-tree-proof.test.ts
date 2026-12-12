import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ServerEventLogSink, ServerEventRecord } from '../../src/services/server-event-log-store.js';
import { proveNoRepositoryInitialization } from '../../src/services/deployment-source-tree-proof.js';

const project = 'fixture/repository';
const api = '/repos/' + project + '/git/';
type Entry = { path: string; mode: string; type: string; sha: string };
type Snapshot = { commit: { sha: string; tree: { sha: string } }; tree: { sha: string; truncated: boolean; tree: Entry[] } };
let repo: string, clean: Snapshot, migration: Snapshot, alias: Snapshot, submodule: Snapshot;
function git(...args: string[]) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: {
    ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  } });
}
function capture(): Snapshot {
  git('commit', '-qm', 'fixture');
  const sha = git('rev-parse', 'HEAD').trim(), root = git('rev-parse', 'HEAD^{tree}').trim();
  const tree = git('ls-tree', '-r', '-t', '-z', 'HEAD').split('\0').filter(Boolean).map(line => {
    const [meta, name] = line.split('\t');
    const [mode, type, oid] = meta.split(' ');
    return { mode, type, sha: oid, path: name };
  });
  return { commit: { sha, tree: { sha: root } }, tree: { sha: root, truncated: false, tree } };
}
function responses(snapshot: Snapshot): typeof fetch {
  return async url => Response.json(String(url).includes('/commits/') ? snapshot.commit : snapshot.tree);
}
// Use a new file read on each query so proof acceptance depends on persisted evidence.
const auditPath = () => path.join(repo, '.git', 'proof-events.jsonl');
const audit: ServerEventLogSink = {
  record() { throw new Error('expected immediate audit'); },
  async recordImmediate(row) { fs.appendFileSync(auditPath(), JSON.stringify(row) + '\n'); },
  async findRecent(filter) {
    const rows = fs.readFileSync(auditPath(), 'utf8').trim().split('\n').map(line => JSON.parse(line) as ServerEventRecord);
    return rows.filter(row => row.projectId === filter?.projectId && (!filter?.requestId || row.requestId === filter.requestId)
      && (!filter?.operationId || row.operationId === filter.operationId));
  },
};
const scope = { audit, projectId: 'project-a', branchId: 'branch-a', deploymentRunId: 'test-run' };
function check(snapshot: Snapshot, workDirs = ['apps/web'], fetchImpl = responses(snapshot)) {
  return proveNoRepositoryInitialization({ ...scope, repository: project, commitSha: snapshot.commit.sha, workDirs, fetchImpl });
}

beforeAll(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-source-tree-'));
  git('init', '-q');
  fs.mkdirSync(path.join(repo, 'apps/web'), { recursive: true });
  for (const name of ['apps/web/index.html', 'apps-web.txt', 'apps.legacy.txt']) fs.writeFileSync(path.join(repo, name), name);
  git('add', '.');
  const blob = git('rev-parse', ':apps/web/index.html').trim();
  // Use the index so the fixture doesn't require filesystem symlink privileges.
  git('update-index', '--add', '--cacheinfo', '120000,' + blob + ',docs/current');
  clean = capture();
  fs.mkdirSync(path.join(repo, 'apps/web/prisma'));
  fs.writeFileSync(path.join(repo, 'apps/web/prisma/schema.prisma'), '');
  git('add', 'apps/web/prisma'); migration = capture();
  git('read-tree', clean.commit.sha);
  git('update-index', '--add', '--cacheinfo', '120000,' + blob + ',apps/web/config');
  alias = capture();
  git('read-tree', clean.commit.sha);
  git('update-index', '--add', '--cacheinfo', '160000,' + clean.commit.sha + ',nested');
  submodule = capture();
});
afterAll(() => { if (repo) fs.rmSync(repo, { recursive: true, force: true }); });

describe('exact GitHub tree proof for prebuilt deployments', () => {
  it('reads the exact commit and recursively verifies its complete Git tree over HTTP', async () => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.url!);
      const route = req.url === api + 'commits/' + clean.commit.sha ? clean.commit
        : req.url === api + 'trees/' + clean.tree.sha + '?recursive=1' ? clean.tree : undefined;
      res.writeHead(route ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(route));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address() as { port: number };
      const localTransport: typeof fetch = (input, init) => {
        const url = new URL(String(input));
        expect(url.origin).toBe('https://api.github.com');
        expect(init?.redirect).toBe('error');
        return fetch('http://127.0.0.1:' + addr.port + url.pathname + url.search, init);
      };
      expect(await check(clean, ['apps/web'], localTransport)).toBe(true);
      expect(seen).toEqual([api + 'commits/' + clean.commit.sha, api + 'trees/' + clean.tree.sha + '?recursive=1']);
      const rows = await audit.findRecent!({ projectId: scope.projectId, operationId: scope.deploymentRunId });
      expect(rows).toMatchObject([
        { action: 'github.git.commit.response', details: { attempt: 1, localDecision: 'commit-bound', snapshot: { treeSha: { value: clean.tree.sha } } } },
        { action: 'github.git.tree.response', details: { attempt: 2, localDecision: 'tree-proven', snapshot: { tree: { length: clean.tree.tree.length } } } },
      ]);
      expect(rows[0].details!.proofId).toBe(rows[1].details!.proofId);
      expect(rows[0].requestId).not.toBe(rows[1].requestId);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('keeps the checkout for migration inputs and for relevant opaque paths', async () => {
    expect(await check(migration)).toBe(false);
    expect(await check(alias)).toBe(false);
    expect(await check(submodule, ['nested/web'])).toBe(false);
    expect(await check(clean, ['docs/current/app'])).toBe(false);
    expect(await check(clean)).toBe(true);
    expect(await check(clean, ['/tmp'])).toBe(false);
  });

  it('rejects a partial tree, an unbound root, missing entries, duplicates, unsupported modes and an HTTP error', async () => {
    for (const mutate of [
      (s: Snapshot) => { s.tree.truncated = true; },
      (s: Snapshot) => { s.commit.tree.sha = 'a'.repeat(40); },
      (s: Snapshot) => { s.tree.tree = s.tree.tree.filter(e => e.path !== 'apps/web/index.html'); },
      (s: Snapshot) => { s.tree.tree.push(s.tree.tree[0]); },
      (s: Snapshot) => { s.tree.tree[0].mode = '040777'; },
    ]) {
      const s = structuredClone(clean); mutate(s);
      expect(await check(s)).toBe(false);
    }
    const other = { ...clean, commit: { ...clean.commit, sha: 'b'.repeat(40) } };
    expect(await check(clean, ['apps/web'], responses(other))).toBe(false);
    expect(await check(clean, ['apps/web'], async () => new Response(null, { status: 403 }))).toBe(false);
  });

  it('declines responses above the size bound and malformed repository paths', async () => {
    const huge: typeof fetch = async () => new Response('[]', { headers: { 'content-length': String(64 * 1024 * 1024) } });
    expect(await check(clean, ['.'], huge)).toBe(false);
    const fetchImpl = vi.fn();
    for (const repository of ['../repository', 'fixture/..', 'fixture/repo?x', 'https://elsewhere/foreign']) {
      expect(await proveNoRepositoryInitialization({ ...scope, repository, workDirs: ['.'], commitSha: clean.commit.sha, fetchImpl })).toBe(false);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('persists an allowlisted GitHub rejection and its decision without credentials, private text or paths', async () => {
    const secret = 'ghs_private_access_123';
    const fail = { status: '403', message: 'Resource not accessible by integration: ' + secret,
      code: 'forbidden', errors: [{ token: secret, author: 'private@example.org' }], value: 'x'.repeat(50000) };
    const result = await proveNoRepositoryInitialization({ ...scope, repository: project, deploymentRunId: 'failure',
      workDirs: ['.'], commitSha: clean.commit.sha, authorization: async () => 'Bearer ' + secret,
      fetchImpl: async url => String(url).includes('/commits/') ? Response.json({ ...clean.commit, message: secret })
        : Response.json(fail, { status: 403, headers: { 'x-github-request-id': 'ABC:55:DE', 'set-cookie': secret } }) });
    expect(result).toBe(false);
    const rows = await audit.findRecent!({ projectId: scope.projectId, operationId: 'failure' });
    expect(rows).toHaveLength(2);
    expect(rows[1].details).toMatchObject({ httpStatus: 403, responseReceived: true, localDecision: 'http-error',
      upstreamRequestId: 'ABC:55:DE', parseState: 'json', recovery: 'git-checkout', originalBytes: Buffer.byteLength(JSON.stringify(fail)),
      snapshot: { upstreamReason: 'Resource not accessible by integration', upstreamStatus: 403, upstreamCode: 'forbidden' } });
    expect(JSON.stringify(rows)).not.toMatch(/ghs_private|private@example|Bearer|apps.web|x{100}/);
    expect(JSON.stringify(rows[1].details).length).toBeLessThan(4096);
  });

  it.each([
    ['network-error', async () => { throw new Error('secret'); }, 'no-response', false],
    ['invalid-json', async () => new Response('{secret'), 'invalid-json', true],
    ['oversize', async () => new Response('secret', { headers: { 'content-length': '400000' } }), 'body-read-failed', true],
    ['body-read-failed', async () => new Response(new ReadableStream({ start(c) { c.error(new Error('secret')); } })), 'body-read-failed', true],
    ['invalid-tree-sha', async () => Response.json({ sha: clean.commit.sha, tree: {} }), 'json', true],
    ['upstream-rejected', async () => Response.json({ ...clean.commit, success: false, code: 'invalid' }), 'json', true],
  ] as const)('records %s before falling back to Git', async (decision, fetchImpl, parseState, received) => {
    expect(await proveNoRepositoryInitialization({ ...scope, repository: project, deploymentRunId: decision,
      workDirs: ['.'], commitSha: clean.commit.sha, fetchImpl })).toBe(false);
    const rows = await audit.findRecent!({ projectId: scope.projectId, operationId: decision });
    expect(rows).toHaveLength(1);
    expect(rows[0].details).toMatchObject({ parseState, localDecision: decision, responseReceived: received });
    expect(JSON.stringify(rows)).not.toContain('secret');
    if (decision === 'invalid-tree-sha') expect(rows[0].details!.snapshot).toMatchObject({ treeSha: { state: 'missing' } });
  });

  it('records an unresponsive HTTP request once even when its transport ignores cancellation', async () => {
    vi.useFakeTimers();
    try {
      const pending = proveNoRepositoryInitialization({ ...scope, repository: project, deploymentRunId: 'stuck',
        workDirs: ['.'], commitSha: clean.commit.sha, fetchImpl: () => new Promise(() => {}) });
      await vi.advanceTimersByTimeAsync(5001);
      expect(await pending).toBe(false);
      const rows = await audit.findRecent!({ projectId: scope.projectId, operationId: 'stuck' });
      expect(rows).toMatchObject([{ details: { localDecision: 'timeout', responseReceived: false, httpStatus: null } }]);
    } finally { vi.useRealTimers(); }
  });

  it('refuses to make unauditable calls or continue after a missing read-back', async () => {
    const fetchImpl = vi.fn(responses(clean));
    const options = { ...scope, repository: project, workDirs: ['.'], commitSha: clean.commit.sha, fetchImpl };
    expect(await proveNoRepositoryInitialization({ ...options, audit: null })).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await proveNoRepositoryInitialization({ ...options, audit: { ...audit, recordImmediate: async () => {} } })).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('bounds even a credential lookup which does not settle', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn();
      const pending = proveNoRepositoryInitialization({ ...scope, repository: project, commitSha: clean.commit.sha,
        workDirs: ['.'], fetchImpl, authorization: () => new Promise(() => {}) });
      await vi.advanceTimersByTimeAsync(5001);
      expect(await pending).toBe(false);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
