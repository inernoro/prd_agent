// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { documentHit, documentPicker, resolveTextHit, takeDocumentRange } from './rewriteSelection';

it('改写接管划词后只留副本定位，松手回读不会弹回旧浮条，也不清掉其他区域的选择', () => {
  const paper = document.createElement('article');
  paper.innerHTML = '<p>37</p><p>37</p>';
  document.body.appendChild(paper);
  const selection = window.getSelection()!;
  const range = document.createRange();
  const last = paper.lastElementChild!;
  range.selectNodeContents(last);
  selection.removeAllRanges();
  selection.addRange(range);
  try {
    expect(takeDocumentRange(paper.firstElementChild as HTMLElement)).toBeNull();
    expect(takeDocumentRange(paper, '已变化')).toBeNull();
    expect(selection.toString()).toBe('37');
    const saved = takeDocumentRange(paper, '37')!;
    expect(selection.rangeCount).toBe(0);
    expect(saved.toString()).toBe('37');
    expect(documentHit(paper, saved, '37\n\n37', 0)).toMatchObject({ offset: 4, text: '37' });
    expect(takeDocumentRange(paper)).toBeNull();
  } finally { selection.removeAllRanges(); paper.remove(); }
});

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

it('选区跨越软换行时按原文验证换行和偏移，重选不会改变原来的分段', () => {
  const body = '# 示例\r\n第一行\r\n  第二行\r\n下一段';
  const fragments = ['# 示例', '第一行', '第二行', '下一段'].map(text => ({ text, offset: body.indexOf(text) }));
  const hit = { text: '一行\r\n  第二', offset: body.indexOf('一行') };
  const range = resolveTextHit(fragments, hit, body);
  expect(range).toMatchObject({ index: 1, start: 1, end: 9, lastIndex: 2,
    merged: { text: '第一行\r\n  第二行', offset: fragments[1].offset } });
  expect(range?.merged?.text.slice(range.start, range.end)).toBe(hit.text);
  expect(resolveTextHit(fragments, hit, body.replace('第二行', '已修改'))).toBeUndefined();
  expect(resolveTextHit(fragments, hit)).toBeUndefined();
  expect(resolveTextHit(fragments, { text: '第二行', offset: body.indexOf('第二行') }, body)).toMatchObject({ index: 2, start: 0, end: 3 });
});

it('点到连续相同字符的后两个时网页和知识库都不能改前两个', () => {
  const text = '111';
  expect(resolveTextHit([{ offset: 0, text }], { text: '11', occurrence: { index: 1, total: 2 } }))
    .toMatchObject({ index: 0, start: 1, end: 3 });
  const paper = document.createElement('article');
  paper.textContent = text;
  const range = document.createRange();
  range.setStart(paper.firstChild!, 1);
  range.setEnd(paper.firstChild!, 3);
  expect(documentHit(paper, range, text, 0)).toMatchObject({ offset: 1, text: '11' });
});

it('控件位置、总数、类型和全部可见标签同时吻合才允许转换，失败时不借用同名正文', () => {
  const group = { type: 'checkbox' as const, first: 2, total: 4, offset: 21, title: '检查项',
    selected: [], disabled: [], labels: ['第一项', '第二项'], renamesFields: false };
  const hit = { choice: group, text: '第一项' };
  const match = (choice: typeof group) => resolveTextHit([{ text: '第一项', offset: 3 }], hit, undefined, [choice]);
  expect(match(group)?.merged).toEqual({ choice: group, offset: 21, text: '检查项（2 项）多选' });
  expect(match({ ...group, first: 0 })).toBeUndefined();
  expect(match({ ...group, total: 5 })).toBeUndefined();
  expect(match({ ...group, labels: ['第二项', '第一项'] })).toBeUndefined();
  expect(resolveTextHit([{ text: '第一项', offset: 3 }], hit)).toBeUndefined();
});
