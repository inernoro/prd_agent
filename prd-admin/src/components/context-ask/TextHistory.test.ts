import { describe, expect, it } from 'vitest';
import { groupChanges } from './TextHistory';
import { historicalOffset } from './documentChanges';

const change = { offset: 4, index: 1, before: '第二批 37', after: '第二批 55', undo: false };
const version = (minute: number, author = '甲') => ({
  id: String(minute), createdAt: new Date(minute * 60000).toISOString(), createdBy: author,
  textChange: change, status: 'published',
});

describe('历史记录', () => {
  it('按同一作者的五分钟窗口聚合，保留每次版本和顺序', () => {
    const rows = [version(1), version(2), version(6), version(7), version(8, '乙'),
      { ...version(9, '乙'), status: 'draft' }, version(10, '乙'), { ...version(11, '乙'), textChange: null }];
    const grouped = groupChanges(rows);
    expect(grouped.map(items => items.length)).toEqual([3, 1, 1, 1, 1, 1]);
    expect(grouped.flat()).toEqual(rows);
    expect(groupChanges(rows.slice(0, 3).reverse())).toHaveLength(1);
  });
  it('单独恢复第二行时保留第一行的修改，不猜测同文、移位和已修改的选区', () => {
    const original = '第一批\n第二批 55\n末尾';
    expect(historicalOffset(original, '第一批 80\n第二批 55\n末尾', change)).toBe(7);
    for (const next of ['第一批\n第二批 555\n末尾', '第二批 55\n第二批 55\n末尾',
      '第一批\n中间\n第二批 55\n末尾', '第一批\n第二批 60\n末尾']) {
      expect(historicalOffset(original, next, change)).toBeNull();
    }
  });
});
