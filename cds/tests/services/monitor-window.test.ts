import { describe, expect, it } from 'vitest';
import { observe, type ResultSource, type SourceState } from '../../src/services/monitor-results.js';
import { collectionIssue, collectionResponseIssue, previewSourceHeaders } from '../../src/monitor-runtime.js';
import { resultReason, resultTitle } from '../../src/shared/monitor-result.js';
import { projectResults } from '../../src/services/monitor-projection.js';

const source: ResultSource = { id: 'src', projectId: 'p', environment: 'preview', name: '自检',
  url: 'https://example.invalid/test', intervalSeconds: 30, kind: 'results', keyTasks: ['a'] };
const now = 1_797_328_970_000;
const sample = (i: number, fields = {}) => ({ id: 'task-' + i, at: (now + i * 1000) / 1000,
  final: true, route: 'business', outcome: 'failed', userKey: 'person-' + i, ...fields });
const ok = (i: number) => sample(i, { outcome: 'delivered' });
function read(results: unknown[], offset = 0, previous?: SourceState, stream = 'v1', extra = {}) {
  const through = now + offset * 1000;
  const check = { 'cds:monitor': { name: '生成图片', op: 'eq', value: 0, environment: 'staging' },
    finalWindow: { stream, through, results }, ...extra };
  return observe(source, previous, { checks: { a: check } }, through + 2000);
}

describe('完整终态窗口', () => {
  it('增量、重启重读和两次成功只生成一次失败与一次业务恢复，不宣称线路恢复', () => {
    const first = [sample(-2), sample(-1)];
    const a = read(first);
    expect(a.receipts).toHaveLength(0);
    const three = [...first, sample(0, { userKey: 'person--2' })];
    const b = read(three, 1, a.state);
    expect(b.receipts.map(r => r.title)).toEqual(['生成图片连续 3 次失败']);
    expect(b.state.incidents?.[0].impact).toMatchObject({ requests: 3, users: 2 });
    const replay = read(three, 2, JSON.parse(JSON.stringify(b.state)));
    expect(replay.receipts).toHaveLength(0);
    const c = read([...three, ok(3)], 4, replay.state);
    expect(c.state.tasks[0].row.state).toBe('verifying');
    const d = read([...three, ok(3), ok(5)], 6, c.state);
    expect(d.receipts.map(r => r.title)).toEqual(['生成图片已恢复，连续两笔任务完成']);
    expect(JSON.stringify(d.state)).not.toMatch(/task--1|person-/);
    expect(JSON.stringify(projectResults([d.state]))).not.toMatch(/userKey|stream|entries/);
  });

  it('跨窗口滚动只取新的记录，不重复计数', () => {
    const a = read([sample(-294), sample(-20)]);
    const b = read([sample(-20), sample(10)], 20, a.state);
    expect(b.state.tasks[0].row.consecutive).toBe(2);
    expect(b.receipts).toHaveLength(0);
  });

  it('改写、换版本和长时间失联后不拼接连续故障', () => {
    const fresh = () => read([sample(-2), sample(-1)]).state;
    for (const r of [read([sample(-1), sample(1)], 2, fresh()),
      read([sample(1)], 2, fresh(), 'v2'), read([sample(310)], 315, fresh())]) {
      expect(r.receipts).toHaveLength(0);
      expect(r.state.tasks[0].row.consecutive).toBe(1);
    }
  });

  it('重复、乱序、过期、非终态、混合协议都只提示读取问题', () => {
    for (const batch of [[sample(-2), sample(-2)], [sample(-1), sample(-2)], [sample(-401)],
      [sample(100)], [sample(-2, { final: false })], [sample(-2, { route: 'primary' })]]) {
      const r = read(batch);
      expect(r.state.tasks[0].row.gap).toBeTruthy();
      expect(r.receipts).toHaveLength(0);
    }
    expect(read([], 0, undefined, 'v1', { finalResults: [] }).state.tasks[0].row.gap).toBeTruthy();
  });

  it.each([['overdue', '欠费'], ['payment', '账单限制'], ['quota', '额度用尽'], ['billing', '余额不足']])(
    '业务确认 %s 时首笔提醒', (block, label) => {
      expect(read([sample(-1, { block })]).receipts[0].title).toContain(label);
    });

  it('普通限制只记一笔，不误报账单或阻断', () => {
    const a = read([sample(-1, { reason: 'request_limit' })]);
    expect(a.receipts).toHaveLength(0);
    expect(resultReason(a.state.tasks[0].row)).toBe('任务触发了请求限制');
    expect(resultTitle(a.state.tasks[0].row)).not.toMatch(/余额|欠费/);
  });

  it('独立预览授权不能被同地址的其他项目或心跳读取', () => {
    const env = { CDS_MONITOR_PREVIEW_PROJECT: 'p', CDS_MONITOR_PREVIEW_URL: source.url,
      CDS_MONITOR_PREVIEW_TOKEN: 'a'.repeat(40) };
    const other = { ...source, projectId: 'p2' };
    const headers = previewSourceHeaders([source, other], env);
    expect(headers(source)?.Authorization).toBeTruthy();
    expect(headers(other)).toBeUndefined();
    expect(previewSourceHeaders([source], {})(source)).toBeUndefined();
    expect(() => previewSourceHeaders([source, source], env)).toThrow();
    expect(() => previewSourceHeaders([{ ...source, kind: 'heartbeat' }], env)).toThrow();
    expect(() => previewSourceHeaders([{ ...source, url: source.url + '2' }], env)).toThrow();
  });
});

describe('采集与交付分开判断', () => {
  it.each([[401, '有效期'], [403, '项目授权'], [404, '接口'], [429, '采集频率'],
    [502, '后端服务'], [503, '完整结果'], [504, '响应超时']] as const)(
    '采集返回 %i 保留上次故障和影响，不新增或关闭业务事件', (status, label) => {
      const initial = read([sample(-3), sample(-2), sample(-1)]);
      const gap = collectionResponseIssue(status);
      expect(gap).toContain(label);
      const result = observe(source, initial.state, undefined, now + 30_000, gap);
      expect(result.receipts).toHaveLength(0);
      expect(result.state.tasks[0].row).toMatchObject({ state: 'failed', consecutive: 3, gap });
      expect(result.state.incidents?.[0].impact).toMatchObject({ requests: 3, users: 3 });
    });

  it.each([['ECONNREFUSED', '拒绝'], ['ECONNRESET', '断开'], ['ETIMEDOUT', '超时'],
    ['EHOSTUNREACH', '无法到达'], ['ENOTFOUND', '域名'], ['CERT_HAS_EXPIRED', '安全连接']])(
    '解释 %s 时不显示原始内容', (code, label) => {
      const detail = collectionIssue(new Error('private', { cause: { code, message: 'private' } }));
      expect(detail).toContain(label);
      expect(detail).not.toContain('private');
    });
});
