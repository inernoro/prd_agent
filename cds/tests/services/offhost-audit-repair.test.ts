import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { r2RequestMeter } from '../../src/services/r2-request-meter.js';
import { expect, it } from 'vitest';
import { OffHostAuditLogSink } from '../../src/services/offhost-audit-log.js';
import { uploadAndVerifyR2Object } from '../../src/services/infra-backup-r2.js';
import { ServerEventLogStore } from '../../src/services/server-event-log-store.js';

const config = { endpoint: 'https://storage.invalid', bucket: 'audit', prefix: 'unused',
  accessKeyId: 'test', secretAccessKey: 'test' };
const source = { category: 'system', severity: 'info', source: 'test', action: 'test.action', details: { token: 'do-not-log' } } as const;
type Outcome = number | 'retryAfter' | 'private' | 'wrong' | 'timeout' | 'wrongSize' | 'missingDigest';
function fixture(...outcomes: Outcome[]) {
  let now = Date.now();
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const local: any[] = [];
  const primary = new ServerEventLogStore({} as any);
  // This suite exercises ordinary, fire-and-forget events only.
  Object.defineProperty(primary, 'previewCopies', { value: undefined });
  (primary as any).collection = { insertOne: async (doc: any) => { local.push(doc); } };
  (primary as any).schedulePrune = () => {};
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    calls.push({ url: String(input), init });
    const result = outcomes.shift();
    if (result == null) throw new Error('unexpected request');
    if (result === 'retryAfter') return new Response(null, { status: 503, headers: { 'retry-after': '60' } });
    if (result === 'private') return new Response('<Message>private-xml</Message>', { status: 403 });
    if (result === 'timeout') throw new DOMException('timeout', 'TimeoutError');
    if (result !== 200 && typeof result === 'number') return new Response(null, { status: result });
    if (init.method === 'PUT') return new Response(null);
    const payload = [...calls].reverse().find(c => c.init.method === 'PUT')!.init.body as Buffer;
    return new Response(null, { headers: {
      'content-length': String(payload.length + (result === 'wrongSize' ? 1 : 0)),
      ...result === 'missingDigest' ? {} : { 'x-amz-meta-sha256': result === 'wrong' ? '0'.repeat(64) : createHash('sha256').update(payload).digest('hex') },
    } });
  };
  const sink = new OffHostAuditLogSink({ primary, config, now: () => now, prefix: 'audit/events', fetchImpl, failureEventMinIntervalMs: 0 });
  async function write() {
    sink.record(source);
    await sink.flush();
    await new Promise<void>(r => setImmediate(r));
    expect(sink.pendingCount).toBe(0);
  }
  return { sink, calls, local, write, fetchImpl, advance: (ms: number) => { now += ms; }, methods: () => calls.map(v => v.init.method) };
}

it('a successful write stays at one PUT and one HEAD, with just one primary record', async () => {
  const f = fixture(200, 200);
  await f.write();
  expect(f.methods()).toEqual(['PUT', 'HEAD']);
  expect(f.sink.lastFailure()).toBeNull();
  expect(f.calls.every(c => c.init.signal instanceof AbortSignal)).toBe(true);
  expect(f.local).toHaveLength(1);
  expect(f.sink.consecutiveFailures()).toBe(0);
});
it.each([502, 503, 504])('a committed PUT returning %s is verified in place exactly once', async status => {
  const f = fixture(status, 200);
  await f.write();
  expect(f.methods()).toEqual(['PUT', 'HEAD']);
  expect(f.sink.consecutiveFailures()).toBe(0);
  expect(f.local).toHaveLength(2);
  expect(f.local[1]).toMatchObject({ action: 'offhost.audit.write.reconciled', details: {
    httpStatus: status, outcome: 'found', originalEventId: f.local[0]._id,
  } });
  expect(f.calls[1].init.signal).toBeInstanceOf(AbortSignal);
});
it.each([200, 412])('replays a missing object conditionally and verifies the final bytes after %s', async status => {
  const f = fixture(503, 404, status, 200);
  await f.write();
  expect(f.methods()).toEqual(['PUT', 'HEAD', 'PUT', 'HEAD']);
  expect(new Set(f.calls.map(a => a.url)).size).toBe(1);
  const put = f.calls[2].init;
  expect(put.body).toEqual(f.calls[0].init.body);
  expect(Buffer.from(put.body as Buffer).toString()).not.toContain('do-not-log');
  expect(new Headers(put.headers).get('if-none-match')).toBe('*');
  expect(new Headers(put.headers).get('authorization')).toMatch(/SignedHeaders=[^,]*if-none-match/);
  expect(f.calls.slice(1).every(c => c.init.signal != null && c.init.signal === put.signal && c.init.redirect === 'error')).toBe(true);
  expect(f.sink.lastFailure()).toBeNull();
  expect(f.local[1].details).toMatchObject({ outcome: status === 200 ? 'created' : 'raced', originalEventId: f.local[0]._id });
});
it.each<Outcome>([401, 403, 409, 429, 500, 'timeout', 'retryAfter'])('does not blindly replay %s', async failure => {
  const f = fixture(failure);
  await f.write();
  expect(f.methods()).toEqual(['PUT']);
  expect(f.sink.consecutiveFailures()).toBe(1);
  expect(f.local[1].details.originalEventId).toBe(f.local[0]._id);
});
it.each<Outcome>([400, 403, 500, 503, 'timeout', 'wrong', 'wrongSize', 'missingDigest'])('never overwrites unconfirmed HEAD %s', async failure => {
  const f = fixture(503, failure);
  await f.write();
  expect(f.methods()).toEqual(['PUT', 'HEAD']);
  expect(f.sink.consecutiveFailures()).toBe(1);
  expect(f.local[1]).toMatchObject({ action: 'offhost.audit.write.failed', details: { originalEventId: f.local[0]._id } });
});
it('a conflicting remote object after the conditional write never passes verification', async () => {
  const f = fixture(503, 404, 412, 'wrong');
  await f.write();
  expect(f.methods()).toEqual(['PUT', 'HEAD', 'PUT', 'HEAD']);
  expect(f.sink.consecutiveFailures()).toBe(1);
});
it('does not multiply outage traffic, never repeats the primary write, and preserves breaker behavior', async () => {
  const f = fixture(503, 404, 503, 503, 503, 503, 503);
  for (let i = 0; i < 6; i++) await f.write();
  expect(f.methods()).toEqual(['PUT', 'HEAD', 'PUT', 'PUT', 'PUT', 'PUT', 'PUT']);
  expect(f.sink.breakerState()).toMatchObject({ open: true, consecutiveFailures: 5, skippedWhileOpen: 1 });
  expect(f.local.filter(r => r.action === source.action)).toHaveLength(6);
});
it('a caller awaiting a durable acknowledgement retains its own policy', async () => {
  const f = fixture(503);
  await expect(f.sink.recordImmediate(source)).rejects.toThrow(/503/);
  expect(f.methods()).toEqual(['PUT']);
});
it('an unrelated report cannot trigger an audit repair', async () => {
  const f = fixture(503);
  await expect(uploadAndVerifyR2Object({ config, objectKey: 'example/report.json', purpose: 'report',
    body: Buffer.from('{}'), fetchImpl: f.fetchImpl })).rejects.toThrow(/503/);
  expect(f.methods()).toEqual(['PUT']);
});
it('keeps the original status and the final stage, without upstream messages or event content', async () => {
  const f = fixture(503, 'private');
  await f.write();
  expect(f.sink.lastFailure()).toContain('HEAD HTTP 403');
  expect(f.local[1].details).toMatchObject({ stage: 'HEAD', initialPutStatus: 503, httpStatus: 403 });
  expect(JSON.stringify(f.local[1])).not.toMatch(/private-xml|do-not-log/);
});
it('classifies a network error during the retry independently of the earlier missing key', async () => {
  const f = fixture(503, 404, 'timeout');
  await f.write();
  expect(f.sink.lastFailure()).toContain('PUT TimeoutError');
  expect(f.local[1].details.httpStatus).toBeUndefined();
  expect(f.local[1].details.initialPutStatus).toBe(503);
});
it('allows only one recovery per minute even while other uploads succeed', async () => {
  const f = fixture(503, 200, 200, 200, 503, 200, 200, 503, 200);
  await f.write();
  f.advance(59_999);
  await f.write();
  await f.write();
  expect(f.methods()).toEqual(['PUT', 'HEAD', 'PUT', 'HEAD', 'PUT']);
  expect(f.sink.consecutiveFailures()).toBe(1);
  f.advance(1);
  await f.write();
  await f.write();
  expect(f.methods().slice(-4)).toEqual(['PUT', 'HEAD', 'PUT', 'HEAD']);
  expect(f.local.filter(e => e.action === 'offhost.audit.write.reconciled')).toHaveLength(2);
});
it('counts actual recovery requests and retains the meter split between failed and accepted PUT', async () => {
  const count = (method: string, key: 'succeeded' | 'attempts' | 'notFound' | 'otherHttpErrors') =>
    r2RequestMeter.snapshot().rows.find(r => r.source === 'audit' && r.method === method)?.[key] ?? 0;
  const counts = () => [count('PUT', 'attempts'), count('PUT', 'succeeded'), count('PUT', 'otherHttpErrors'),
    count('HEAD', 'attempts'), count('HEAD', 'succeeded'), count('HEAD', 'notFound')];
  const before = counts();
  const f = fixture(503, 404, 200, 200);
  await f.write();
  expect(counts().map((n, i) => n - before[i])).toEqual([2, 1, 1, 2, 1, 1]);
});
it('a real HTTP race reuses one key and one payload, with no unconditional overwrite', async () => {
  const calls: Array<{ method?: string; key?: string; conditional?: string; body: Buffer }> = [];
  const server = createServer(async (req, res) => {
    const buffers: Buffer[] = [];
    for await (const chunk of req) buffers.push(chunk);
    calls.push({ key: req.url, method: req.method, conditional: req.headers['if-none-match'], body: Buffer.concat(buffers) });
    if (calls.length === 1) res.writeHead(503);
    else if (calls.length === 2) res.writeHead(404);
    else if (calls.length === 3) res.writeHead(412);
    else res.writeHead(200, { 'content-length': calls[0].body.length,
      'x-amz-meta-sha256': createHash('sha256').update(calls[0].body).digest('hex') });
    res.end();
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing loopback address');
    const sink = new OffHostAuditLogSink({ config: { ...config, endpoint: 'http://127.0.0.1:' + addr.port }, prefix: 'audit/events' });
    sink.record(source);
    await sink.flush();
    expect(calls.map(r => r.method)).toEqual(['PUT', 'HEAD', 'PUT', 'HEAD']);
    expect(new Set(calls.map(r => r.key)).size).toBe(1);
    expect(calls[0].conditional).toBe('*');
    expect(calls[2].conditional).toBe('*');
    expect(calls[0].body).toEqual(calls[2].body);
    expect(sink.lastFailure()).toBeNull();
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
