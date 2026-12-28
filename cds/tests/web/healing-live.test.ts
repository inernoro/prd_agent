import { describe, expect, it } from 'vitest';
import { HEALING_SLOT_MS, type HealingLiveIssue } from '../../src/shared/healing';
import { GRID_CAPACITY, issueTitle, liveWindow, matchesText, maxOffset, orderLane, sameIssueDisplay } from '../../web/src/pages/status/healing-live';

const at = 1_800_000_000_000;
const slot = HEALING_SLOT_MS;
const make = (id: string, patch: Partial<HealingLiveIssue> = {}): HealingLiveIssue => ({
  id, source: 'http', projectId: 'demo', operation: 'GET /branches/:id/resources/:resourceId/backups',
  branchId: 'review-demo', code: 'backup_storage_unwritable', priority: 1, state: 'queued', count: 1,
  firstSeenAt: at, lastSeenAt: at, attempts: 0, activity: [[at, 1]], ...patch,
});

describe('实时感知的时间、归集和诊断语义', () => {
  it('5 分钟按 60 个时间段呈现，同指纹跨段只算一个问题，分界处只计入一个时段', () => {
    const rows = [make('a', { count: 106, activity: [[at - 60 * slot, 3], [at - 59 * slot, 100], [at, 3]] }),
      make('b', { activity: [[at, 1]] })];
    const now = liveWindow(rows, at + 30, 5, 0);
    expect(now.total).toBe(104);
    expect(now.grouped.size).toBe(2);
    expect(now.events).toHaveLength(60);
    expect(now.events[0]).toBe(100);
    expect(now.events.at(-1)).toBe(4);
    expect(now.repeats.reduce((a, b) => a + b)).toBe(102);
    expect(now.unique.at(-1)).toBe(2);
    expect(now.cells).toHaveLength(104);
    const prev = liveWindow(rows, at + 30, 5, 1);
    expect(prev.end).toBe(now.start);
    expect(prev.total).toBe(3);
    expect(liveWindow(rows, at, 15, 0).total).toBe(107);
    expect([maxOffset(5), maxOffset(15), maxOffset(60)]).toEqual([11, 3, 0]);
  });

  it('突发上万次只渲染最近一千格，图表和合计仍使用全部计数', () => {
    const rows = [make('hot', { count: 10_000, activity: [[at - slot, 10_000]] }), make('new')];
    const data = liveWindow(rows, at, 5, 0);
    expect(data.cells).toHaveLength(GRID_CAPACITY);
    expect(data.cells.at(-1)!.issue.id).toBe('new');
    expect(data.counts.at(-1)).toBe(10_001);
    expect(data.grouped.get('hot')).toBe(10_000);
    expect(data.partial).toBe(false);
    expect(liveWindow([make('old', { incompleteBefore: at - 1 })], at, 5, 0).partial).toBe(true);
    expect(liveWindow([], at, 60, 0)).toMatchObject({ total: 0, cells: [], partial: false });
  });

  it('待处理包含观察和人工，排队沿用服务端的优先级与等待时间，已诊断不会被认作已恢复', () => {
    const rows = [make('new'), make('manual', { state: 'needs-human' }), make('old', { queuedAt: at - 1_900_000, priority: 2 }),
      make('w', { state: 'watching' }), make('running', { state: 'diagnosing' }),
      make('done', { state: 'diagnosed', lastSuccessAt: at + 100 })];
    expect(orderLane('waiting', rows).map(i => i.id)).toEqual(['manual', 'old', 'new', 'w']);
    expect(orderLane('running', rows).map(i => i.id)).toEqual(['running']);
    expect(orderLane('done', rows).map(i => i.id)).toEqual(['done']);
    expect(rows[0].id).toBe('new');
    const tied = [make('b', { queuedAt: at }), make('a', { queuedAt: at, lastSeenAt: at - slot })];
    expect(orderLane('waiting', tied).map(i => i.id)).toEqual(['a', 'b']);
  });

  it('刷新改变条目顺序时同一个五秒桶的位置保持稳定，按时间只显示最近的一千格', () => {
    const old = make('old', { activity: [[at - slot, 2_000]] });
    const same = [make('b'), make('a'), make('c')];
    const latest = (rows: HealingLiveIssue[]) => liveWindow(rows, at, 60, 0).cells.slice(-4).map(c => c.issue.id);
    expect(latest([old, ...same])).toEqual(['old', 'a', 'b', 'c']);
    expect(latest([...same.reverse(), old])).toEqual(['old', 'a', 'b', 'c']);
  });

  it('轮询只更新活动时间序列时复用明细和卡片，显示或状态变化必须重绘', () => {
    const issue = make('same');
    expect(sameIssueDisplay(issue, { ...issue, activity: [[at - slot, 1]], nextAt: at + slot })).toBe(true);
    for (const change of [
      { id: 'new' }, { priority: 0 }, { source: 'browser' }, { branchId: 'preview-other' }, { projectId: null },
      { operation: 'POST /backups' }, { code: 'backup_name_conflict' }, { count: 5 }, { lastSeenAt: at + slot },
      { state: 'diagnosing' }, { attempts: 1 }, { lastSuccessAt: at + 100 },
    ] satisfies Partial<HealingLiveIssue>[]) {
      expect(sameIssueDisplay(issue, { ...issue, ...change })).toBe(false);
    }
  });

  it('中文名称、请求 ID 和分支均可检索，范围区分大小写之外的文本差异', () => {
    const issue = make('abc', { lastRequestId: '7111bafc' });
    expect(issueTitle(issue)).toBe('备份列表查询失败');
    for (const text of ['备份', ' 7111BAFC ', 'review-demo', 'GET /branches', 'abc']) {
      expect(matchesText(issue, text)).toBe(true);
    }
    expect(matchesText(issue, 'another-branch')).toBe(false);
  });
});
