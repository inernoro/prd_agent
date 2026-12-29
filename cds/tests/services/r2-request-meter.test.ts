import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { R2RequestMeter, r2RequestMeter } from '../../src/services/r2-request-meter.js';
import { inspectR2BackupObject, uploadAndVerifyR2Object, fetchR2ObjectBuffer } from '../../src/services/infra-backup-r2.js';
import { OffHostAuditLogSink } from '../../src/services/offhost-audit-log.js';
import { createReportObjectStore } from '../../src/services/report-object-store.js';

const config = { endpoint: 'https://storage.invalid', bucket: 'private-bucket', prefix: 'private-prefix',
  accessKeyId: 'test', secretAccessKey: 'test-only' };
const path = 'https://storage.invalid/private-key';

it('只计原请求，保持响应、错误及并发状态，来源和方法固定，快照不保留路径或正文', async () => {
  const meter = new R2RequestMeter();
  const error = new Error('private-detail');
  let finish!: (response: Response) => void;
  const done = new Promise<Response>(resolve => { finish = resolve; });
  const response = new Response(null, { status: 404 });
  const send = meter.observe('report', async () => done);
  const waiting = send(path, { method: 'GET' });
  const live = meter.snapshot();
  expect(live.rows).toMatchObject([{ inFlight: 1, attempts: 1 }]);
  finish(response);
  expect(await waiting).toBe(response);
  expect(live.rows[0].inFlight).toBe(1);
  await expect(meter.observe('report', async () => { throw error; })(path, { method: 'GET' })).rejects.toBe(error);
  for (const status of [429, 503, 200]) {
    await meter.observe('report', async () => new Response(null, { status }))(path, { method: 'GET' });
  }
  await send(path, { method: 'PRIVATE' });
  await meter.observe('private' as never, async () => response)(path, { method: 'GET' });
  expect(meter.snapshot().rows).toEqual([{ source: 'report', method: 'GET', attempts: 5, succeeded: 1,
    inFlight: 0, notFound: 1, throttled: 1, transportErrors: 1, otherHttpErrors: 1, acceptedPutBytes: 0 }]);
  expect(JSON.stringify(meter.snapshot())).not.toMatch(/private|storage\.invalid/);
  expect(new R2RequestMeter().snapshot().rows).toEqual([]);
});

it('真实客户端把审计和报告的写入、回读与备份检查分开，PUT 成功不掩盖回读失败', async () => {
  const sent: string[] = [];
  let payload = Buffer.alloc(0);
  const fetchImpl: typeof fetch = async (_url, init) => {
    const method = init!.method!;
    sent.push(method);
    if (method === 'PUT') payload = Buffer.from(init!.body as unknown as Uint8Array);
    if (method === 'GET') return new Response(null, { status: 404 });
    return new Response(null, { status: 200, headers: {
      'content-length': String(payload.length), 'x-amz-meta-sha256': createHash('sha256').update(payload).digest('hex'),
    } });
  };
  const audit = new OffHostAuditLogSink({ primary: null, config, prefix: 'private', fetchImpl });
  audit.record({ category: 'system', severity: 'info', source: 'test',
    action: 'test.record', message: 'private-body' });
  await audit.flush();
  const auditBytes = payload.length;
  expect(auditBytes).toBeGreaterThan(0);
  const store = createReportObjectStore(config, {
    upload: opts => uploadAndVerifyR2Object({ ...opts, fetchImpl }),
    fetchObject: opts => fetchR2ObjectBuffer({ ...opts, fetchImpl }),
  });
  const key = await store.put({ projectId: 'private', id: 'private', format: 'md' }, '模拟内容');
  expect(await store.get(key!)).toBeNull();
  await inspectR2BackupObject({ config, fileName: 'private-file', fetchImpl });
  expect(sent).toEqual(['PUT', 'HEAD', 'PUT', 'HEAD', 'GET', 'HEAD']);
  await expect(uploadAndVerifyR2Object({ config, objectKey: 'private', body: Buffer.from('x'),
    fetchImpl: async (_, init) => new Response(null, { status: init?.method === 'PUT' ? 200 : 404 }),
  })).rejects.toThrow();
  const snap = r2RequestMeter.snapshot();
  expect(snap.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: 'audit', method: 'PUT', attempts: 1, acceptedPutBytes: auditBytes }),
    expect.objectContaining({ source: 'audit', method: 'HEAD', succeeded: 1 }),
    expect.objectContaining({ source: 'report', method: 'PUT', acceptedPutBytes: Buffer.byteLength('模拟内容') }),
    expect.objectContaining({ source: 'report', method: 'HEAD', succeeded: 1 }),
    expect.objectContaining({ source: 'report', method: 'GET', notFound: 1 }),
    expect.objectContaining({ source: 'backup', method: 'HEAD', succeeded: 1 }),
    expect.objectContaining({ source: 'object', method: 'PUT', acceptedPutBytes: 1 }),
    expect.objectContaining({ source: 'object', method: 'HEAD', notFound: 1 }),
  ]));
  expect(JSON.stringify(snap)).not.toMatch(/private|storage\.invalid|模拟内容/);
});
