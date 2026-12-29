import { expect, it } from 'vitest';
import { editInk, inkCaption, LIMIT } from '../hero/ink';

it('一次确认的词一起飞，改中间只带入新词，删除时不重播后半句', () => {
  const before = editInk([], '如果星球会说话', 1, false)!.letters;
  const after = editInk(before, '如果月亮会说话', 2, false)!;
  expect(after.added).toBe(2);
  expect(after.letters.map(x => x.born)).toEqual([1, 1, 2, 2, 1, 1, 1]);
  const removed = editInk(after.letters, '如果会说话', 3, false)!;
  expect(removed.added).toBe(0);
  expect(removed.letters[2]).toBe(before[4]);
  expect(editInk(removed.letters, '  如果会说话  ', 4, false)).toBeUndefined();
});

it('长句滚动只新增一个字，静态模式直接落位，清空后不留残字', () => {
  const full = '初' + '星'.repeat(LIMIT - 1);
  const before = editInk([], full, 1, false)!.letters;
  const next = editInk(before, full + '𠮷', 2, false)!;
  expect(next.added).toBe(1);
  expect(next.letters[0]).toBe(before[1]);
  expect(inkCaption(full + '𠮷').at(-1)).toBe('𠮷');
  expect(editInk([], full, 3, true)!.letters.at(-1)!.born).toBeLessThan(3);
  expect(editInk(next.letters, '  ', 4, false)!.letters).toEqual([]);
});
