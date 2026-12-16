import { expect, it } from 'vitest';
import { describeChange, editDiff } from './editSummary';

it.each([['18:00', '20:00'], ['2026-12-15', '2026-12-20'], ['3月8日', '3月19日'], ['12.8%', '10%'], ['36小时', '48小时']])(
  '长段落只改末尾的 %s，前后各显示完整数值', (from, to) => {
    const left = '这是没有变化的内容。'.repeat(300) + '最终确认时间 ';
    const text = left + from + '。';
    const diff = editDiff(text, 0, text.length, left + to + '。');
    expect(diff.filter(s => s.type !== 'eq').map(s => s.text)).toEqual([from, to]);
    expect(describeChange(diff, false)).toBe('最终确认时间 ' + from + ' → ' + to);
    expect(describeChange(diff, true)).toBe('最终确认时间 ' + to + ' → ' + from);
  });

it('多个相同数字只标指定的一处，插入与删除能反向描述', () => {
  const text = '第一批 37，第二批 37 个名额。';
  const i = text.lastIndexOf('37');
  const diff = editDiff(text, i, i + 2, '55');
  expect(diff[0].text).toBe(text.slice(0, i));
  expect(describeChange(diff, false)).toBe('第二批 37 → 55 个名额');
  const inserted = editDiff('周五开始', 0, 4, '周五晚上开始');
  expect(describeChange(inserted, false)).toContain('新增「晚上」');
  expect(describeChange(inserted, true)).toContain('删除「晚上」');
});

it('只选择小时也显示完整时间，同一段前一个相同时间不动', () => {
  const text = '周四 18:00，周五 18:00。';
  const pos = text.lastIndexOf('18');
  const diff = editDiff(text, pos, pos + 2, '20');
  expect(describeChange(diff, false)).toBe('周五 18:00 → 20:00');
  expect(diff.filter(s => s.type !== 'del').map(s => s.text).join('')).toBe('周四 18:00，周五 20:00。');
});
