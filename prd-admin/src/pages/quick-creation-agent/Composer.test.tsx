// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Composer, useComposerVoice } from './Composer';
import { LessonPatterns } from './LessonGallery';
import { lessonPatterns, lessonRequest } from './lessonPatterns';

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('保留 Shift 换行和输入法确认键，单次 Enter 发送，快捷键直达生成', async () => {
  const submit = vi.fn();
  function Compose() {
    const voice = useComposerVoice('我的稿件', vi.fn());
    return <Composer value="我的稿件" onChange={vi.fn()} label="发给快速创作" voice={voice}
      placeholder="输入" onEnter={submit} />;
  }
  act(() => root.render(<Compose />));
  const input = host.querySelector('textarea')!;
  const enter = (options: KeyboardEventInit = {}) => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options }));
  expect(enter({ shiftKey: true })).toBe(true);
  expect(enter({ isComposing: true })).toBe(true);
  enter({ repeat: true });
  expect(submit).not.toHaveBeenCalled();
  expect(enter()).toBe(false);
  enter({ metaKey: true });
  enter({ ctrlKey: true });
  expect(submit.mock.calls).toEqual([[false], [true], [true]]);
});

it('试读不选中模板，能重试，主动使用后只交教学方法和目标', async () => {
  const pick = vi.fn();
  act(() => root.render(<LessonPatterns onPick={pick} />));
  const click = async (selector: string) => {
    const el = document.querySelector<HTMLButtonElement>(selector);
    expect(el?.disabled, selector).toBe(false);
    await act(async () => { el!.click(); });
  };
  await click('[aria-label="试读网关教程 · 案例推演"]');
  await click('fieldset button');
  expect(document.body.textContent).toContain('再想想');
  await click('fieldset button:nth-of-type(2)');
  expect(document.body.textContent).toContain('判断正确');
  await click('.prd-dialog-actions button:first-child');
  expect(document.body.textContent).not.toContain('判断正确');
  expect(pick).not.toHaveBeenCalled();
  await click('.prd-dialog-actions button:last-child');
  expect(pick).toHaveBeenCalledWith(lessonPatterns[0]);
  for (const pattern of lessonPatterns) {
    const text = lessonRequest('  让同事学会验收  ', pattern);
    expect(text).toContain('让同事学会验收');
    expect(text).toContain(pattern.prompt);
    expect(text).not.toContain(pattern.question);
    expect(text).not.toContain(pattern.context);
    expect(text).not.toContain(pattern.source);
  }
  expect(lessonRequest('  自由发挥  ')).toBe('自由发挥');
});

it('教学模板使用快速创作的真实风格目录，避免回退到默认的视觉笔记', () => {
  const file = resolve(__dirname, '../../../../prd-api/src/PrdAgent.Api/Content/QuickCreation/catalog.json');
  const { items }: { items: { id: string; name: string }[] } = JSON.parse(readFileSync(file, 'utf8'));
  const available = new Map(items.map(item => [item.id, item.name]));
  expect(lessonPatterns.map(entry => [entry.id, available.get(entry.styleId)])).toEqual([
    ['evidence', '数据叙事'], ['workshop', '孔版印刷'],
  ]);
});
