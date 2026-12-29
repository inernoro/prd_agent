// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { ChangeSummary, InlineChange } from './InlineChange';
import { editDiff } from './editSummary';
import { showEditLocation } from './editMotion';

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function review(before: string, after: string) {
  const el = document.createElement('div');
  el.className = 'context-ask-input';
  const parts = editDiff(before, 0, before.length, after);
  el.innerHTML = renderToStaticMarkup(<InlineChange parts={parts} />);
  document.body.appendChild(el);
  return el;
}

it('原句保留一份，两处修改各自成对，不会把相邻的数字连读', () => {
  const el = review('周五 18:00 开放 37 个名额', '周五 20:00 开放 55 个名额');
  expect(el.textContent).toBe('周五 18:00 → 20:00 开放 37 → 55 个名额');
  expect(Array.from(el.querySelectorAll('.micro-change'), e => e.getAttribute('aria-label'))).toEqual([
    '原文“18:00”，替换为“20:00”', '原文“37”，替换为“55”',
  ]);
});

it('只增或只删时不展示空值箭头，撤回方向取反，用户文字保留字面含义', () => {
  for (const [before, after, label] of [['甲乙', '甲早乙', '新增'], ['甲早乙', '甲乙', '删除']]) {
    const el = review(before, after);
    expect(el.querySelector('.micro-arrow')).toBeNull();
    expect(el.querySelector('.micro-change')?.getAttribute('aria-label')).toBe(label + '“早”');
  }
  const before = '第二批 37 个名额', parts = editDiff(before, 0, before.length, '第二批 55 个名额');
  const el = document.createElement('div');
  el.innerHTML = renderToStaticMarkup(<ChangeSummary parts={parts} undone />);
  expect(el.textContent).toBe('第二批 55 → 37 个名额');
  expect(el.querySelector('ins')?.textContent).toBe('37');
  expect(review('原文', '<em>内容</em>').querySelector('em')).toBeNull();
});

it('只向可核对的落点演示，窗口移动即停止，减少动态效果时不创建浮层', () => {
  const area = review('第二批 37', '第二批 55');
  const animate = vi.fn(() => ({ finished: Promise.resolve() }));
  const saved = Object.getOwnPropertyDescriptor(Element.prototype, 'animate');
  Object.defineProperty(Element.prototype, 'animate', { configurable: true, value: animate });
  try {
    area.getBoundingClientRect = () => new DOMRect(700, 0, 300, 700);
    area.querySelector('.micro-change')!.getBoundingClientRect = () => new DOMRect(770, 600, 100, 26);
    const locate = () => new DOMRect(180, 250, 78, 34);
    expect(showEditLocation(area, () => null)).toBeUndefined();
    expect(showEditLocation(area, () => new DOMRect(730, 120, 50, 20))).toBeUndefined();
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    expect(showEditLocation(area, locate)).toBeUndefined();
    expect(animate).not.toHaveBeenCalled();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const clear = showEditLocation(area, locate);
    expect(document.querySelector('.micro-flight')?.textContent).toBe('37 → 55');
    expect(document.querySelector<HTMLElement>('.micro-anchor')?.style.left).toBe('180px');
    window.dispatchEvent(new Event('scroll'));
    expect(document.querySelector('.micro-flight, .micro-anchor')).toBeNull();
    clear?.clear();
  } finally {
    if (saved) Object.defineProperty(Element.prototype, 'animate', saved);
    else Reflect.deleteProperty(Element.prototype, 'animate');
  }
});

it.each([
  ['把一份骑行产品需求，变成可演示的作品', '让骑行需求从纸上走进演示现场'],
  ['第一段。'.repeat(90) + '新的骑行计划', '第二段。'.repeat(85) + '按天气安排路线'],
])('多处改动各自读得通，完整保留字符和方向', (before, after) => {
  const el = review(before, after);
  expect(el.querySelectorAll('.micro-arrow')).toHaveLength(0);
  expect(el.querySelector('[data-side="del"] .rewrite-sentence')?.textContent).toBe(before);
  expect(el.querySelector('[data-side="add"] .rewrite-sentence')?.textContent).toBe(after);
  expect(el.querySelector('del')).not.toBeNull();
  expect(el.querySelector('ins')).not.toBeNull();
});
