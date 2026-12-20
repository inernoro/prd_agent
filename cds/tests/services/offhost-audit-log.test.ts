import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { OffHostAuditLogSink, offHostAuditConfigFromEnv } from '../../src/services/offhost-audit-log.js';
import type { ServerEventLogSink, ServerEventRecord } from '../../src/services/server-event-log-store.js';
import { createExternalResponseAudit } from '../../src/services/standby-response-audit.js';

describe('预览登录按钮的只读检查', () => {
  const probe = {
    category: 'system', severity: 'info', source: 'preview-login', action: 'preview.binding.response',
    projectId: 'app', details: { policy: 'preview-login', httpStatus: 200, localDecision: 'success', challengeVerified: true },
  } as const;
  function fixture() {
    const rows = new Map<string, ServerEventRecord>();
    const copies = {
      stage: vi.fn(async (record: Omit<ServerEventRecord, '_id' | 'ts'>) => {
        const row = { ...record, _id: 'test:01', ts: new Date('2026-01-12T00:00:00Z') };
        rows.set(row._id, row);
        return row;
      }),
      pending: vi.fn(async () => [...rows.values()]),
      confirm: vi.fn(async (id: string) => { rows.delete(id); }),
    };
    const primary = { record: vi.fn(), recordImmediate: vi.fn(), previewCopies: copies, findRecent: vi.fn(copies.pending) };
    const config = { endpoint: 'https://storage.invalid', bucket: 'audit', prefix: 'unused',
      accessKeyId: 'access-id', secretAccessKey: 'secret-key' };
    let put: Buffer;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        put = Buffer.from(init.body as Buffer);
        return new Response(null, { status: 200 });
      }
      return new Response(null, { headers: { 'content-length': String(put.length),
        'x-amz-meta-sha256': crypto.createHash('sha256').update(put).digest('hex') } });
    });
    const open = () => new OffHostAuditLogSink({ primary, config, prefix: 'audit/events', fetchImpl });
    return { open, primary, copies, fetchImpl, rows };
  }

  it('本地持久化和回读都完成后才可返回，异地上传仍在进行，直到校验成功才签收', async () => {
    const { open, primary, copies, fetchImpl } = fixture();
    const sink = open();
    await sink.flush();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const transport = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementationOnce(async (input, init) => { await wait; return transport(input, init); });
    const audit = createExternalResponseAudit(sink, { projectId: 'app', remoteProjectId: 'branch', dryRun: false,
      policy: 'preview-login', ...{ challengeVerified: true } }, { ...probe, message: '绑定查询' });
    await audit.record({ peerId: 'branch', method: 'POST', url: 'https://app.invalid/status', durationMs: 40,
      startedAt: new Date().toISOString(), timeoutMs: 2000, responseReceived: true, httpStatus: 200,
      contentType: 'application/json', parseState: 'json', text: '{"state":"linked"}', json: { status: 'linked' },
      secrets: [], localDecision: 'success' });
    expect(copies.stage).toHaveBeenCalledOnce();
    expect(primary.findRecent).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(copies.confirm).not.toHaveBeenCalled();
    release();
    await sink.flush();
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['PUT', 'HEAD']);
    expect(copies.confirm).toHaveBeenCalledWith('test:01');
  });

  it('校验失败留下持久记录，重启只补传同一份副本', async () => {
    const { open, primary, copies, fetchImpl, rows } = fixture();
    const sink = open();
    await sink.flush();
    fetchImpl.mockImplementationOnce(fetchImpl.getMockImplementation()!).mockResolvedValueOnce(new Response(null));
    await sink.recordImmediate(probe);
    await sink.flush();
    expect(copies.confirm).not.toHaveBeenCalled();
    expect(sink.lastFailure()).toContain('远端长度或摘要不匹配');
    expect(rows.size).toBe(1);
    expect(primary.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'offhost.audit.write.failed' }));
    await open().flush();
    expect(fetchImpl.mock.calls[0][0]).toEqual(fetchImpl.mock.calls[2][0]);
    expect(copies.stage).toHaveBeenCalledOnce();
    expect(rows.size).toBe(0);
  });

  it.each(['PUT', 'HEAD', '写入本地回执'] as const)('副本失败记录脱敏阶段 %s，数据库失败不触发离机熔断', async stage => {
    const { open, copies, fetchImpl, primary, rows } = fixture();
    const sink = open();
    await sink.flush();
    if (stage === 'PUT') {
      fetchImpl.mockResolvedValueOnce(new Response('<Message>private-detail</Message>', { status: 403 }));
    } else if (stage === 'HEAD') {
      fetchImpl.mockImplementationOnce(fetchImpl.getMockImplementation()!)
        .mockRejectedValueOnce(Object.assign(new Error('private-detail'), { name: 'TimeoutError' }));
    } else {
      copies.confirm.mockRejectedValueOnce(Object.assign(new Error('private-detail'), { code: 91 }));
    }
    await sink.recordImmediate({ ...probe, requestId: 'test-request' });
    await sink.flush();
    expect(sink.lastFailure()).toContain(stage === 'PUT' ? 'PUT HTTP 403' :
      stage === 'HEAD' ? 'HEAD TimeoutError' : '写入本地回执 错误码 91');
    expect(primary.record.mock.calls[0][0].details).toMatchObject({ stage, auditRequestId: 'test-request' });
    expect(JSON.stringify(primary.record.mock.calls)).not.toContain('private-detail');
    expect(sink.consecutiveFailures()).toBe(stage === '写入本地回执' ? 0 : 1);
    expect(rows.size).toBe(1);
  });

  it('本地落库出错直接拒绝，错误响应、非预览和未核销请求仍同步校验副本', async () => {
    const { open, primary, copies, fetchImpl } = fixture();
    const sink = open();
    await sink.flush();
    copies.stage.mockRejectedValueOnce(new Error('unavailable'));
    await expect(sink.recordImmediate(probe)).rejects.toThrow('unavailable');
    expect(fetchImpl).not.toHaveBeenCalled();
    for (const row of [{ ...probe, source: 'other' }, { ...probe, action: 'login.grant' },
      { ...probe, details: { ...probe.details, challengeVerified: false } },
      { ...probe, details: { ...probe.details, localDecision: 'retry' } }]) {
      await sink.recordImmediate(row);
    }
    expect(primary.recordImmediate).toHaveBeenCalledTimes(4);
    expect(fetchImpl).toHaveBeenCalledTimes(8);
    expect(copies.stage).toHaveBeenCalledOnce();
  });

  it('本地待传列表暂时不可读不会熔断其他审计，空列表恢复后清除诊断', async () => {
    vi.useFakeTimers();
    try {
      const { open, copies, fetchImpl } = fixture();
      copies.pending.mockRejectedValueOnce(new Error('not ready'));
      const sink = open();
      await sink.flush();
      expect(sink.lastFailure()).toContain('读取待传记录');
      expect(sink.breakerState()).toMatchObject({ consecutiveFailures: 0, open: false });
      await vi.advanceTimersByTimeAsync(30_000);
      await sink.flush();
      expect(sink.lastFailure()).toBeNull();
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('多数写入超时拒绝本次检查，稍后只对已写入的记录补传', async () => {
    vi.useFakeTimers();
    try {
      const { open, copies, rows } = fixture();
      const sink = open();
      await sink.flush();
      const stage = copies.stage.getMockImplementation()!;
      copies.stage.mockImplementationOnce(async row => {
        await stage(row);
        throw new Error('MongoOperationTimeoutError');
      });
      await expect(sink.recordImmediate(probe)).rejects.toThrow('MongoOperationTimeoutError');
      expect(rows.size).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      await sink.flush();
      expect(copies.stage).toHaveBeenCalledOnce();
      expect(copies.confirm).toHaveBeenCalledOnce();
      expect(rows.size).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe('离机审计日志', () => {
  it('缺配置时明确禁用', () => {
    expect(offHostAuditConfigFromEnv({ R2_ENDPOINT: 'https://storage.invalid' })).toBeNull();
  });

  it('每条事件使用唯一对象并完成大小与 checksum 校验', async () => {
    const local: unknown[] = [];
    const primary: ServerEventLogSink = { record: (row) => { local.push(row); } };
    let uploaded = Buffer.alloc(0);
    const urls: string[] = [];
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      urls.push(String(input));
      if (init?.method === 'PUT') {
        uploaded = Buffer.from(init.body as Buffer);
        return new Response('', { status: 200 });
      }
      return new Response('', {
        status: 200,
        headers: {
          'content-length': String(uploaded.byteLength),
          'x-amz-meta-sha256': crypto.createHash('sha256').update(uploaded).digest('hex'),
        },
      });
    };
    const sink = new OffHostAuditLogSink({
      primary,
      config: {
        endpoint: 'https://storage.invalid', bucket: 'audit', prefix: 'unused',
        accessKeyId: 'access-id', secretAccessKey: 'secret-key',
      },
      prefix: 'audit/events',
      fetchImpl: fetchImpl as typeof fetch,
    });
    sink.record({
      category: 'system', severity: 'info', source: 'operator-console',
      action: 'operator.request.approved', message: 'approved',
      details: { token: 'must-not-leak', actor: 'admin' },
      ts: '2026-08-17T01:02:03Z',
    });
    await sink.flush();
    expect(local).toHaveLength(1);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('/audit/events/2026/08/17/');
    const payload = uploaded.toString('utf8');
    expect(payload).toContain('operator.request.approved');
    expect(payload).not.toContain('must-not-leak');
    expect(sink.pendingCount).toBe(0);
  });

  // 2026-09-08 宿主过载复盘：线上连续失败 54256 次，每条事件都撞一次上传并各写一条
  // 错误事件（每秒 2 条）。熔断后只留本地、限频上报、探路成功再恢复。
  describe('熔断', () => {
    const config = {
      endpoint: 'https://storage.invalid', bucket: 'audit', prefix: 'unused',
      accessKeyId: 'access-id', secretAccessKey: 'secret-key',
    };
    const event = (n: number) => ({
      category: 'system' as const, severity: 'info' as const, source: 'test',
      action: `test.event.${n}`, message: `e${n}`,
    });

    it('连续失败到阈值即打开：之后的事件只落本地、不再上传，失败事件限频', async () => {
      let now = 1_000_000;
      const local: Array<{ action: string; message?: string; details?: Record<string, unknown> }> = [];
      const primary: ServerEventLogSink = { record: (row) => { local.push(row as never); } };
      let puts = 0;
      const fetchImpl = async (): Promise<Response> => { puts += 1; return new Response('', { status: 500 }); };
      const sink = new OffHostAuditLogSink({
        primary, config, prefix: 'audit/events',
        fetchImpl: fetchImpl as typeof fetch,
        now: () => now,
        breakerOpenAfter: 3,
        breakerRetryMs: 5 * 60_000,
        failureEventMinIntervalMs: 60_000,
      });
      for (let i = 0; i < 3; i += 1) {
        sink.record(event(i));
        await sink.flush();
      }
      expect(puts).toBe(3);
      const failures = local.filter((r) => r.action === 'offhost.audit.write.failed');
      // 第 1 次失败一条 + 第 3 次（打开熔断）必发一条；第 2 次被 60s 限频压掉。
      expect(failures).toHaveLength(2);
      expect(failures[1].details).toMatchObject({ consecutiveFailures: 3, breakerOpen: true });
      expect(sink.breakerState()).toMatchObject({ open: true, consecutiveFailures: 3, skippedWhileOpen: 0 });

      // 熔断期间：只落本地，不再发起上传，也不再写失败事件。
      for (let i = 10; i < 30; i += 1) sink.record(event(i));
      await sink.flush();
      expect(puts).toBe(3);
      expect(local.filter((r) => r.action.startsWith('test.event.'))).toHaveLength(23);
      expect(local.filter((r) => r.action === 'offhost.audit.write.failed')).toHaveLength(2);
      expect(sink.breakerState().skippedWhileOpen).toBe(20);

      // 到探路时刻：放一条上传，失败则继续熔断并再延后。
      now += 5 * 60_000 + 1;
      sink.record(event(99));
      await sink.flush();
      expect(puts).toBe(4);
      expect(sink.breakerState().open).toBe(true);
    });

    it('熔断打开前已排队的事件轮到上传时再判一次，不再逐条撞 R2；到点只放一条半开探路（Codex P1）', async () => {
      let now = 3_000_000;
      const local: Array<{ action: string }> = [];
      const primary: ServerEventLogSink = { record: (row) => { local.push(row as never); } };
      let puts = 0;
      // 每次上传都卡 10ms 再失败：事件来得比失败快，队列里会积压。
      const fetchImpl = async (): Promise<Response> => {
        puts += 1;
        await new Promise((r) => setTimeout(r, 10));
        return new Response('', { status: 500 });
      };
      const sink = new OffHostAuditLogSink({
        primary, config, prefix: 'audit/events',
        fetchImpl: fetchImpl as typeof fetch,
        now: () => now, breakerOpenAfter: 3, breakerRetryMs: 60_000, failureEventMinIntervalMs: 0,
      });
      for (let i = 0; i < 50; i += 1) sink.record(event(i)); // 同步一次性入队 50 条
      await sink.flush();
      // 只有前 3 条真的上传（打开熔断），其余 47 条在轮到自己时被熔断拦下。
      expect(puts).toBe(3);
      expect(sink.breakerState()).toMatchObject({ open: true, skippedWhileOpen: 47 });

      // 到探路时刻一次性再入队 20 条：只放 1 条半开探路，其余 19 条跳过。
      now += 60_001;
      for (let i = 100; i < 120; i += 1) sink.record(event(i));
      await sink.flush();
      expect(puts).toBe(4);
      expect(sink.breakerState()).toMatchObject({ open: true, skippedWhileOpen: 47 + 19 });
    });

    it('探路成功即关闭熔断并补一条恢复事件（带跳过数）', async () => {
      let now = 2_000_000;
      let healthy = false;
      let uploaded = Buffer.alloc(0);
      const local: Array<{ action: string; details?: Record<string, unknown> }> = [];
      const primary: ServerEventLogSink = { record: (row) => { local.push(row as never); } };
      const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        if (!healthy) return new Response('', { status: 500 });
        if (init?.method === 'PUT') {
          uploaded = Buffer.from(init.body as Buffer);
          return new Response('', { status: 200 });
        }
        return new Response('', {
          status: 200,
          headers: {
            'content-length': String(uploaded.byteLength),
            'x-amz-meta-sha256': crypto.createHash('sha256').update(uploaded).digest('hex'),
          },
        });
      };
      const sink = new OffHostAuditLogSink({
        primary, config, prefix: 'audit/events',
        fetchImpl: fetchImpl as typeof fetch,
        now: () => now, breakerOpenAfter: 2, breakerRetryMs: 1000, failureEventMinIntervalMs: 0,
      });
      sink.record(event(1)); await sink.flush();
      sink.record(event(2)); await sink.flush();
      expect(sink.breakerState().open).toBe(true);
      sink.record(event(3));
      sink.record(event(4));
      expect(sink.breakerState().skippedWhileOpen).toBe(2);

      healthy = true;
      now += 1001;
      sink.record(event(5));
      await sink.flush();
      expect(sink.breakerState()).toMatchObject({ open: false, consecutiveFailures: 0, skippedWhileOpen: 0 });
      const recovered = local.find((r) => r.action === 'offhost.audit.write.recovered');
      expect(recovered?.details).toEqual({ skippedWhileOpen: 2 });
    });
  });
});
