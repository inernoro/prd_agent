import type { Page } from 'playwright-core';
import type { BrowserViewportMeasurement } from './browser-contract.js';

type LessonAction = NonNullable<BrowserViewportMeasurement['lessonAction']>;

// Probe the actual experience after capturing its initial layout. Never return the page text.
export async function probeLesson(page: Page): Promise<LessonAction> {
  const button = page.locator('button[data-lesson-action]');
  const result = page.locator('[data-lesson-result]');
  const timeout = 1_500;
  try {
    if (await button.count() !== 1 || await result.count() !== 1 || !await button.isVisible()) return 'missing';
    const initial = await result.isVisible() ? (await result.innerText({ timeout })).trim() : '';
    await button.click({ timeout });
    await result.waitFor({ state: 'visible', timeout });
    const next = (await result.innerText({ timeout })).trim();
    return next && next !== initial ? 'updated' : 'unchanged';
  } catch {
    return 'unavailable';
  }
}

export function lessonReview(measurements: BrowserViewportMeasurement[]): string {
  return [
    '初稿实测。仅修复测得的问题，保留可用的内容、示例和交互。lessonAction 为 updated 说明点击后有可见文字变化。',
    '主练习必须有且只有一个 button[data-lesson-action]，单击后立刻更新唯一的 [data-lesson-result] 可见文字。',
    ...measurements.map(({ viewport, documentWidth, width, lessonAction, issues }) =>
      JSON.stringify({ viewport, width, documentWidth, lessonAction, issues: issues.map(i => i.issueCode) })),
  ].join('\n');
}
