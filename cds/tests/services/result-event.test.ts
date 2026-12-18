import { describe, it, expect, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, stat, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { observe, type FinalResult, type ResultSource, type SourceState } from '../../src/services/monitor-results.js';
import { monitorProjection, projectResults } from '../../src/services/monitor-projection.js';
import { notifyTestReceipt, resultMessage, testDestination } from '../../src/services/result-notification.js';
import { phoneIncidentUrl } from '../../src/services/monitor-incident-link.js';
import { resultEventPath } from '../../src/shared/monitor-result.js';

const now = Date.parse('2026-12-15T10:20:00Z');
const source: ResultSource = { id: 'test', projectId: 'one', name: '任务交付', environment: 'staging',
  url: 'https://example.invalid/health', intervalSeconds: 30, kind: 'results', keyTasks: ['task'] };
const fail = (seq: number, userKey?: string, extra?: Partial<FinalResult>): FinalResult => ({
  seq, at: now / 1000 - 30 + seq, id: 'request-' + seq, final: true, userKey, outcome: 'failed', code: 502, route: 'primary', ...extra,
});
const pass = (seq: number, route: FinalResult['route'] = 'primary') => fail(seq, undefined, { route, outcome: 'delivered', code: 200 });
const read = (batch: FinalResult[], state?: SourceState, time = now) =>
  observe(source, state, { checks: { task: { 'cds:monitor': { name: '合同导出', op: 'eq', value: 0 }, finalResults: batch } } }, time);
const open = () => read([fail(1, 'opaque-alice'), fail(2, 'opaque-alice'), fail(3, 'opaque-bob', { reason: 'upstream_timeout' })]);

describe('按通知打开同一事件', () => {
  it('通知时的影响不会随新失败而改变，用户按匿名标识去重，缺报人数不估算', () => {
    const first = open();
    const second = read([fail(4, 'opaque-alice'), fail(5), fail(6, 'opaque-carol'), fail(7, 'opaque-user', { id: 'request-4' })],
      JSON.parse(JSON.stringify(first.state)));
    const record = second.state.incidents![0];
    expect(record.failure).toMatchObject({ id: first.receipts[0].id, reason: 'upstream_timeout', impact: { requests: 3, users: 2, anonymous: 0 } });
    expect(record.impact).toEqual({ requests: 6, users: 3, anonymous: 1 });
    expect(second.receipts).toEqual([]);
    expect(JSON.stringify(second)).not.toMatch(/opaque-|request-/);
    expect(JSON.stringify(projectResults([second.state]))).not.toMatch(/affected|userKey|pending|failures|seq/);
  });

  it('临时成功、采集断开和重试不结束事件，恢复与复发各有独立凭据', () => {
    const first = open();
    const lost = observe(source, first.state, null, now, '没有采集结果');
    const next = read([pass(4, 'backup'), pass(5), fail(6, 'opaque-bob')], lost.state);
    expect(next.receipts).toHaveLength(0);
    const again = read([pass(7), pass(8), fail(9, undefined, { block: 'billing', code: 402 })], next.state);
    const old = again.state.incidents!.find(i => i.failure.id === first.receipts[0].id)!;
    expect(old.recovery).toMatchObject({ id: again.receipts[0].id, impact: { requests: 4, users: 2 } });
    expect(again.state.incidents!.find(i => i.failure.id === again.receipts[1].id)?.impact.requests).toBe(1);
    const replay = read([fail(9)], JSON.parse(JSON.stringify(again.state)));
    expect(replay.receipts).toEqual([]);
    expect(replay.state.incidents).toHaveLength(2);
  });

  it('缺失序号、五分钟外读数、中间成功不会混入此次故障', () => {
    const stale = fail(1, 'older', { at: now / 1000 - 310 });
    const next = read([stale, fail(2), pass(3), fail(4), fail(6, 'in'), fail(7, 'in'), fail(8, 'in')]);
    const record = next.state.incidents![0];
    expect(record.impact).toEqual({ requests: 3, users: 1, anonymous: 0 });
    expect(record.startedAt).toBe(fail(6).at * 1000);
    const overdue = now + 400_000;
    const dedupe = read([fail(9, 'in', { id: 'request-8', at: overdue / 1000 })], next.state, overdue);
    expect(dedupe.state.incidents![0].impact.requests).toBe(3);
  });

  it('只返回获授权且匹配该通知的记录，恢复后点旧通知仍可对比', async () => {
    const first = open();
    const finished = read([pass(4), pass(5)], first.state);
    const dir = await mkdtemp(join(tmpdir(), 'monitor-events-'));
    try {
      await writeFile(join(dir, 'results.json'), JSON.stringify(projectResults([finished.state])));
      const lookup = (id?: string, project = 'one') => monitorProjection(project, dir, now, id);
      expect(JSON.stringify(await lookup())).not.toContain('incidents');
      for (const id of [first.receipts[0].id, finished.receipts[0].id]) {
        expect(await lookup(id)).toMatchObject({ resultIncident: { failure: { id: first.receipts[0].id }, recovery: { id: finished.receipts[0].id } } });
        expect(await lookup(id, 'two')).toEqual({ results: [] });
      }
      expect(await lookup('expired')).not.toHaveProperty('resultIncident');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('独立采集默认静默，按项目显式启用测试收件端，Bark 携带原通知链接', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'result-bark-'));
    const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"code":200}'));
    try {
      const first = open();
      const msg = first.receipts[0];
      const recovered = read([pass(4), pass(5)], first.state).receipts[0];
      const env = { CDS_MONITOR_TEST_BARK_KEY: 'test', CDS_MONITOR_TEST_BARK_SERVER: 'http://127.0.0.1:1234',
        CDS_MONITOR_TEST_CONSOLE: 'https://console.invalid/cds', CDS_MONITOR_TEST_PROJECT: 'one' };
      const cfg = testDestination(env)!;
      expect(testDestination({})).toBeUndefined();
      expect(() => testDestination({ ...env, CDS_MONITOR_TEST_CONSOLE: 'http://example.invalid' })).toThrow();
      await notifyTestReceipt(msg, undefined, dir);
      await notifyTestReceipt(msg, { ...cfg, projectId: 'two' }, dir);
      expect(send).not.toHaveBeenCalled();
      expect(await notifyTestReceipt(msg, cfg, dir)).toBe('accepted');
      const path = join(dir, 'bark-deliveries.json');
      expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject([
        { receiptId: msg.id, status: 'accepted', stage: 'accepted', response: { http: 200, code: 200 } },
      ]);
      expect((await stat(path)).mode & 0o077).toBe(0);
      const url = new URL(String(send.mock.calls[0][0]));
      expect(url.searchParams.get('url')).toBe(env.CDS_MONITOR_TEST_CONSOLE + resultEventPath(msg.id));
      expect(url.searchParams.get('icon')).toContain('monitor-failed.png');
      expect(resultMessage(recovered, cfg.consoleBase)).toMatchObject({ icon: expect.stringContaining('monitor-recovered.png'),
        level: 'passive', url: cfg.consoleBase + resultEventPath(recovered.id) });
    } finally { send.mockRestore(); await rm(dir, { recursive: true, force: true }); }
  });

  it('私有回执可区分通道拒绝、格式错误、超时和超长正文，不记录带密钥的地址或用户内容', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'result-bark-'));
    const cfg = { key: 'secret-bark-key', serverUrl: 'https://push.invalid/private-path',
      consoleBase: 'https://console.invalid', projectId: 'one' };
    const msg = open().receipts[0];
    const send = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('{"code":400,"message":"device not found","data":{"token":"private-key"}}',
        { headers: { 'content-type': 'application/json', 'x-request-id': 'private-id' } }))
      .mockResolvedValueOnce(new Response('<html>secret-bark-key account@example.com</html>', { status: 502 }))
      .mockRejectedValueOnce(new DOMException('secret-bark-key', 'TimeoutError'))
      .mockResolvedValueOnce(new Response('x'.repeat(70000)))
      .mockResolvedValueOnce(new Response('{"code":"200","message":"account@example.com"}'));
    try {
      for (let i = 0; i < 5; i++) {
        expect(await notifyTestReceipt({ ...msg, id: msg.id + i }, cfg, dir)).toBe('unconfirmed');
      }
      const raw = await readFile(join(dir, 'bark-deliveries.json'), 'utf8');
      expect(raw).not.toMatch(/secret-bark-key|private-|account@|<html>|xxxx/);
      expect(JSON.parse(raw)).toMatchObject([
        { receiptId: msg.id + '0', stage: 'rejected', response: { http: 200, code: 400, reason: 'device not found' } },
        { stage: 'parse', response: { http: 502, parsed: false, digest: expect.any(String) } },
        { stage: 'request', failure: 'timeout', response: null },
        { stage: 'limit', response: { truncated: true } },
        { stage: 'contract', response: { codeState: 'type', codeType: 'string' } },
      ]);
      expect(send).toHaveBeenCalledTimes(5);
    } finally { send.mockRestore(); await rm(dir, { recursive: true, force: true }); }
  });

  it('读取中断保留已收到的状态，回执按上限轮换，审计不可写时不重发', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'result-bark-'));
    const path = join(dir, 'bark-deliveries.json');
    const cfg = { key: 'test', serverUrl: 'https://push.invalid', consoleBase: 'https://console.invalid', projectId: 'one' };
    const msg = open().receipts[0];
    const send = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(new ReadableStream({ start(c) { c.error(new DOMException('timeout', 'TimeoutError')); } })))
      .mockResolvedValueOnce(new Response('{"code":200}'));
    try {
      await writeFile(path, JSON.stringify(Array.from({ length: 500 }, (_, i) => ({ receiptId: i }))));
      expect(await notifyTestReceipt(msg, cfg, dir)).toBe('unconfirmed');
      const rows = JSON.parse(await readFile(path, 'utf8'));
      expect(rows).toHaveLength(500);
      expect(rows[0].receiptId).toBe(1);
      expect(rows[499]).toMatchObject({ stage: 'body', failure: 'timeout', response: { http: 200, truncated: true } });
      await expect(notifyTestReceipt(msg, cfg, join(dir, 'missing'))).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(2);
    } finally { send.mockRestore(); await rm(dir, { recursive: true, force: true }); }
  });

  it('已有常规告警保留事件身份与报告入口，兼容路径前缀和缺失事件', () => {
    const base = 'https://example.invalid/cds/reports?report=r';
    const event = { targetId: 'a/b', incidentId: 'x+v', detectedAt: new Date(now).toISOString(), reportId: 'r' };
    const link = new URL(phoneIncidentUrl(base, event));
    expect(link.pathname).toBe('/cds/status');
    expect(Object.fromEntries(link.searchParams)).toEqual({ target: 'a/b', incident: 'x+v', report: 'r', notice: '1', detectedAt: event.detectedAt, view: 'home' });
    expect(phoneIncidentUrl(base, { ...event, incidentId: undefined })).toBe(base);
    expect(phoneIncidentUrl(base, { ...event, drill: true })).toBe(base);
  });
});
