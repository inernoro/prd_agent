import { describe, it, expect } from 'vitest';
import { observe, type ResultSource, type FinalResult, type SourceState } from '../../src/services/monitor-results.js';
import { resultTitle } from '../../src/shared/monitor-result.js';

const now = 1797328970000;
const source: ResultSource = { id: 's', projectId: 'p', name: '业务自检', environment: 'staging',
  url: 'https://example.invalid/health', intervalSeconds: 30, kind: 'results', keyTasks: ['a'] };
const result = (seq: number, extra: Partial<FinalResult> = {}): FinalResult => ({
  seq, id: 'req' + seq, at: now / 1000 - 30 + seq, final: true, outcome: 'failed', route: 'primary', code: 502, ...extra,
});
const check = (finalResults: FinalResult[], name = '生图') => ({ 'cds:monitor': { name, op: 'eq', value: 0 }, finalResults });
const read = (batch: FinalResult[], previous?: SourceState, time = now) =>
  observe(source, previous, { checks: { a: check(batch) } }, time);

describe('独立进程逐笔判定', () => {
  it('同一请求多次读取或重试只计一次，连续三笔触发一次，重启后复读不重发', () => {
    let state = read([result(1)]).state;
    for (let n = 0; n < 3; n++) state = read([result(1), result(2, { id: 'req1' })], state).state;
    expect(state.tasks[0].row.consecutive).toBe(1);
    const batch = [result(4), result(3)];
    const first = read(batch, state);
    expect(first.receipts.map(r => r.title)).toEqual(['生图连续 3 次失败']);
    expect(read(batch, JSON.parse(JSON.stringify(first.state))).receipts).toHaveLength(0);
    expect(JSON.stringify(first.state)).not.toContain('req1');
  });
  it('最近四笔按序展示，只保留交付证据，去重且兼容旧快照', () => {
    const old = read([result(1)]).state;
    delete old.tasks[0].row.recent;
    const { state } = read([result(3), result(2), result(4), result(5),
      result(6, { outcome: 'delivered', code: 200, route: 'backup' }), result(7, { id: 'req6' })], old);
    const { recent } = state.tasks[0].row;
    expect(recent).toEqual([3, 4, 5, 6].map(seq => ({
      at: result(seq).at * 1000, code: seq === 6 ? 200 : 502,
      route: seq === 6 ? 'backup' : 'primary', outcome: seq === 6 ? 'delivered' : 'failed',
    })));
  });
  it.each(['quota', 'billing', 'rate_block'] as const)('确认阻断 %s 首次就报，普通 429 仅记录', block => {
    expect(read([result(1, { code: 429 })]).receipts).toHaveLength(0);
    expect(read([result(1, { code: 429, block })]).receipts).toHaveLength(1);
  });
  it('成功、时间窗外的失败和序号缺失都会打断连续性', () => {
    for (const records of [
      [result(1), result(2, { outcome: 'delivered' }), result(3), result(4)],
      [result(1, { at: now / 1000 - 301 }), result(2), result(3)],
      [result(1), result(2), result(4)],
    ]) expect(read(records).receipts).toHaveLength(0);
  });
  it('采集断连保留原故障，备路交付不报恢复，原路两笔成功后可再次报警', () => {
    const first = read([result(1), result(2), result(3)]);
    const outage = observe(source, first.state, undefined, now, '采集接口返回 HTTP 503');
    expect(outage.state.tasks[0].row).toMatchObject({ state: 'failed', gap: '采集接口返回 HTTP 503' });
    const backup = read([result(4, { outcome: 'delivered', route: 'backup' })], outage.state);
    expect(backup.receipts).toHaveLength(0);
    expect(resultTitle(backup.state.tasks[0].row)).toContain('备用线路');
    const again = read([result(5, { outcome: 'delivered' }), result(6, { outcome: 'delivered' }),
      result(7), result(8), result(9)], backup.state);
    expect(again.receipts.map(r => r.state)).toEqual(['recovered', 'failed']);
    expect(again.receipts[1].id).not.toBe(first.receipts[0].id);
  });
  it('声明新增业务无需内置名称，忽略汇总量、生产声明与重复组件，优先级由项目给出', () => {
    const { state } = observe(source, undefined, { checks: { a: check([]), added: check([], '合同导出'),
      aggregate: { 'cds:monitor': { op: 'eq', value: 0 }, observedValue: 50 },
      prod: { 'cds:monitor': { op: 'eq', value: 0, environment: 'production' }, finalResults: [] },
      duplicate: [check([]), { finalResults: [result(1)] }] } }, now);
    expect(state.tasks.map(c => [c.row.name, c.row.priority])).toEqual([['生图', 'key'], ['合同导出', 'routine']]);
  });
});

it('同一秒内先成功再失败时，依据交付状态显示结果，不推测恢复', () => {
  const state = read([result(1, { block: 'quota' })]).state;
  const once = read([result(2, { outcome: 'delivered' })], state).state;
  expect(once.tasks[0].row.state).toBe('verifying');
  const again = read([result(3, { at: result(2).at })], once);
  expect(resultTitle(again.state.tasks[0].row)).toContain('再次未完成');
  expect(again.receipts).toHaveLength(0);
});
