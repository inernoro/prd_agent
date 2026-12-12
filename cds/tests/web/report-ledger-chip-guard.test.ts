/**
 * 「改动」那一格的守卫（分支 / commit / PR）。
 *
 * 2026-09-14：分支名装在定高胶囊里，长名字换行后第二行掉到框外；同一串 class 还抄了三份。
 * 2026-12-03：验收中心去掉边界，胶囊改成纯文字，整页清单一份一行。
 * 样子变了，当时要守的两件事没变：尾巴必须看得见，三处共用一个组件。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

const src = readFileSync(resolve(__dirname, '../..', 'web/src/pages/ReportsPage.tsx'), 'utf8');
const key = (() => {
  const i = src.indexOf('function ChangeKey(');
  expect(i, '找不到 ChangeKey —— 改了名字就得来更新这条守卫').toBeGreaterThan(-1);
  return src.slice(i, src.indexOf('\n}\n', i));
})();

describe('长分支名的尾巴必须看得见', () => {
  it('单行放不下时省略中间：截断的是前段，尾段不可收缩', () => {
    // ...-76rjsp 与 ...-t57jzo 只差尾巴，从末尾截掉就认不出是哪条分支了。
    expect(key).toContain('<span className="truncate">{text.slice(0, -TAIL)}</span>');
    expect(key).toContain('<span className="shrink-0">{text.slice(-TAIL)}</span>');
  });
  it('手机上整段换行，不省略也不断在词中间', () => {
    expect(key).toContain('break-words font-mono lg:hidden');
    expect(key).not.toContain('break-all');
  });
  it('不再有写死高度的框', () => {
    expect(key).not.toMatch(/\bh-\[|\bborder\b/);
  });
});

describe('三处共用一个组件，不许各抄一份', () => {
  it('分支 / commit / PR 都走 ChangeKey', () => {
    const cell = src.slice(src.indexOf('const changeFact = event'), src.indexOf('const hasChange ='));
    expect([...cell.matchAll(/<ChangeKey\b/g)]).toHaveLength(3);
    expect(cell).not.toMatch(/font-mono/);
  });
});
