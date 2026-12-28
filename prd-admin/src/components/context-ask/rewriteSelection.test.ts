// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { documentPicker, resolveTextHit } from './rewriteSelection';

it('正文点选与拖选都按真实位置改第二处同文，退出后不拦截正文', () => {
  const paper = document.createElement('article');
  paper.dataset.documentEntry = 'doc';
  Object.defineProperty(paper, 'clientWidth', { value: 300 });
  paper.innerHTML = '<p>第二批 37 个</p><p>第二批 37 个</p>';
  document.body.appendChild(paper);
  const body = '第二批 37 个\n\n第二批 37 个';
  const target = paper.querySelectorAll('p')[1], select = documentPicker('doc', body, 11);
  const picked = vi.fn(), invalid = vi.fn();
  try {
    select(picked, invalid);
    target.dispatchEvent(new MouseEvent('pointermove', { bubbles: true }));
    expect(target.hasAttribute('data-rewrite-hover')).toBe(true);
    target.click();
    expect(picked.mock.calls[0][0]).toMatchObject({ text: '第二批 37 个', offset: body.lastIndexOf('第二批') + 11 });
    expect(paper.hasAttribute('data-rewrite-pick')).toBe(false);
    target.click();
    expect(picked).toHaveBeenCalledTimes(1);
    const clear = select(picked, invalid);
    const range = document.createRange();
    range.setStart(target.firstChild!, 4);
    range.setEnd(target.firstChild!, 6);
    window.getSelection()!.addRange(range);
    target.click();
    expect(picked.mock.calls[1][0]).toMatchObject({ text: '37', offset: body.lastIndexOf('37') + 11 });
    expect(invalid).not.toHaveBeenCalled();
    clear();
  } finally { paper.remove(); window.getSelection()?.removeAllRanges(); }
});

it('网页同文出现次数变动、错误下标与过期偏移都不猜落点', () => {
  const parts = [{ text: '甲 37 37', offset: 0 }, { text: '乙 37', offset: 12 }];
  const hit = { text: '37', occurrence: { index: 2, total: 3 } };
  expect(resolveTextHit(parts, hit)).toMatchObject({ index: 1, start: 2, end: 4 });
  expect(resolveTextHit(parts.slice(1), hit)).toBeUndefined();
  expect(resolveTextHit(parts, { text: '37', offset: 9 })).toBeUndefined();
  expect(resolveTextHit(parts, { text: '37', occurrence: { index: 3, total: 3 } })).toBeUndefined();
  expect(resolveTextHit(parts, { text: '37' })).toBeUndefined();
});
