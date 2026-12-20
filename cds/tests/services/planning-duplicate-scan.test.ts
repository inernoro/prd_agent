import { describe, expect, it } from 'vitest';
import type { PlanningDebt } from '../../src/shared/engineering-planning.js';
import { duplicatePresentAtBaseline, planningDuplicateKey } from '../../src/services/engineering-planning-checkup.js';
import { duplicateDebtIds } from '../../src/services/engineering-planning-debt-views.js';
import { debtAnchorKey, debtTitleBigrams } from '../../src/services/engineering-planning-proposal-matching.js';
import { EngineeringPlanningService } from '../../src/services/engineering-planning.js';
import type { PlanningState } from '../../src/services/engineering-planning-domain.js';
import type { EngineeringPlanningCommit } from '../../src/services/engineering-planning-store.js';

const projectId = 'test';
const at = new Date(0).toISOString();
const debt = (id: number, title: string, ref?: string): PlanningDebt => ({
  id: String(id), title, projectId, source: { type: 'manual', ref: 'review' }, status: 'open', priority: 'mid',
  criteria: [], hitCount: 0, reopenCount: 0, version: 1, createdAt: at, updatedAt: at,
  ...(ref ? { anchor: { type: 'feature', ref, boundAt: at, status: 'alive', by: { kind: 'human', id: 'one', label: 'One' } } } : {}),
});

function fixture(debts: PlanningDebt[]) {
  const history: EngineeringPlanningCommit[] = [
    { projectId, revision: 1, debts, proposals: [], plans: [], decisions: [], events: [], duplicateBaselineRevision: 0 },
  ];
  const service = new EngineeringPlanningService({
    read: async (_, after) => history.slice(after),
    append: async row => { history.push(row); return true; },
  });
  return { history, service };
}

// Independent reference: compare every pair and order matches by anchor, then first shared bigram.
function expectedPairs(rows: PlanningDebt[]) {
  return rows.flatMap((right, index) => {
    const grams = [...debtTitleBigrams(right.title)];
    const rank = (left: PlanningDebt) => {
      if (right.anchor && debtAnchorKey(left) === debtAnchorKey(right)) return -1;
      const previous = debtTitleBigrams(left.title);
      return grams.findIndex(g => previous.has(g));
    };
    return rows.slice(0, index).filter(left => duplicatePresentAtBaseline(left, right))
      .sort((a, b) => rank(a) - rank(b)).map(left => planningDuplicateKey(left.id, right.id));
  });
}

describe('planning duplicate scans', () => {
  it('keeps pair order, 100-pair commits, anchor fallback and exclusions after resuming', async () => {
    const titles = ['清单：Ａbc 导出 CSV 失败！', '清单abc 导出 csv 失败', '🚀', '---',
      '队列重试时阻塞最近一笔导出请求', '队列重试时阻塞最近一笔导入任务', '支付订单回执异常'];
    const rows = Array.from({ length: 64 }, (_, i) => debt(i, titles[i % titles.length], i % 3 ? '清单' : undefined));
    rows[0].notDuplicateWith = ['1'];
    rows[7].status = 'dropped';
    rows[8].status = 'repaid';
    rows[15].notDuplicateWith = ['14'];
    const expected = expectedPairs(rows);
    expect(expected.length).toBeGreaterThan(100);
    const { history, service } = fixture(rows);
    await service.sweepDuplicatePairs(projectId);
    await service.sweepDuplicatePairs(projectId);
    const commits = history.slice(1);
    expect(commits[0].reportedDuplicatePairs).toHaveLength(100);
    expect(commits.flatMap(row => row.reportedDuplicatePairs)).toEqual(expected);
    expect(commits.flatMap(row => row.events)).toHaveLength(expected.length * 2);
    const list = await service.debts(projectId, { view: 'dup', limit: '100' });
    expect(list.items.map(row => row.id).sort()).toEqual([...new Set<string>(expected.flatMap(key => JSON.parse(key)))].sort());
  });

  it.each(['list', 'sweep'])('gives I/O a turn even without matching pairs on %s', async mode => {
    const rows = Array.from({ length: 540 }, (_, i) => debt(i, '导出' + String.fromCodePoint(0x5000 + i).repeat(4)));
    const { service, history } = fixture(rows);
    let serviced = false;
    setImmediate(() => { serviced = true; });
    if (mode === 'list') await service.debts(projectId);
    else await service.sweepDuplicatePairs(projectId);
    expect(serviced).toBe(true);
    expect(history).toHaveLength(1);
  });

  it('leaves no partial report on shutdown and resumes on the next sweep', async () => {
    const rows = Array.from({ length: 520 }, (_, i) => debt(i, '标签' + String.fromCodePoint(0x5000 + i).repeat(3)));
    rows[1].title = rows[0].title;
    const { service, history } = fixture(rows);
    const stop = new AbortController();
    setImmediate(() => stop.abort());
    await service.sweepDuplicatePairs(projectId, new Date(), stop.signal);
    expect(history).toHaveLength(1);
    await service.sweepDuplicatePairs(projectId);
    expect(history[1].reportedDuplicatePairs).toEqual([planningDuplicateKey('0', '1')]);
  });

  it('shares in-flight work per immutable snapshot, drops failed scans and retries cleanly', async () => {
    const rows = [debt(1, '导出任务'), debt(2, '导出任务')];
    const state = { debts: new Map(rows.map(row => [row.id, row])) } as PlanningState;
    const title = rows[1].title;
    let attempts = 0;
    Object.defineProperty(rows[1], 'title', { get() { if (++attempts === 1) throw Error('interrupted'); return title; } });
    const first = duplicateDebtIds(state);
    const second = duplicateDebtIds(state);
    await expect(Promise.all([first, second])).rejects.toThrow('interrupted');
    expect(attempts).toBe(1);
    const results = await Promise.all([duplicateDebtIds(state), duplicateDebtIds(state)]);
    expect(results[0]).toBe(results[1]);
    expect(results[0]).toEqual(new Set(['1', '2']));
    expect(attempts).toBe(2);
  });
});
