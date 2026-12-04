/**
 * 选中、聚焦的那一圈不许再被切掉。真的量要开浏览器（e2e/edge-audit.mjs），这里守住它成立的前提：
 * 外圈只有一处写法；自己会滚的地方都登记了留位。新加一个会滚的地方没登记，这里会红。
 */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const css = readFileSync(`${__dirname}/../workbench.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }));
const parts = (selector: string) => selector.split(/,(?![^(]*\))/).map((s) => s.trim());

/** 里面没有能聚焦的东西，或者自己四周就有地方 */
const QUIET = ['.emw-reader > .emw-reader-body', '.emw-export pre'];

it('自己会滚的地方，键盘走进来也会多滚出一圈', () => {
  const room = parts(rules.find((r) => r.body.trim() === 'scroll-padding: 8px;')!.selector);
  const scrollers = rules.filter((r) => /overflow(-[xy])?:\s*(auto|scroll)/.test(r.body)).flatMap((r) => parts(r.selector));
  expect(scrollers.length).toBeGreaterThan(12);
  expect(scrollers.filter((s) => !room.includes(s) && !QUIET.includes(s))).toEqual([]);
});

it('聚焦的外圈只有一处写法，占满一行的画在里侧', () => {
  const rings = rules.filter((r) => /:focus-visible/.test(r.selector) && /outline:\s*\d/.test(r.body) && !/outline:\s*0/.test(r.body));
  expect(rings.map((r) => r.body.trim())).toEqual(['outline: 2px solid var(--emw-core); outline-offset: 2px;']);
  expect(rules.find((r) => r.selector.includes('.emw-pick,') && r.selector.endsWith(':focus-visible'))!.body).toContain('outline-offset: -2px');
});
