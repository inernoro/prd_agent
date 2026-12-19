import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { expect, it } from 'vitest';
import { buildPlatformRules, collectDesignTaskContext } from '../src/prompts.js';
import { lessonReview, probeLesson } from '../src/quality/lesson.js';

it('only opts in a lesson contract, leaving ordinary briefs alone', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-'));
  try {
    fs.mkdirSync(path.join(root, 'brief'));
    const task = path.join(root, 'brief/task.json');
    fs.writeFileSync(task, JSON.stringify({ instruction: 'map-interactive-lesson-v1' }));
    expect(collectDesignTaskContext(root).interactiveLesson).toBeUndefined();
    fs.writeFileSync(task, JSON.stringify({ lessonContract: 'map-interactive-lesson-v1' }));
    expect(collectDesignTaskContext(root).interactiveLesson).toBe(true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  [0, 'updated text', 'missing'],
  [2, 'updated text', 'missing'],
  [1, ' initial ', 'unchanged'],
  [1, '', 'unchanged'],
  [1, 'updated text', 'updated'],
  [1, null, 'unavailable'],
])('verifies a single working exercise (%s, %s)', async (count, after, expected) => {
  let clicked = false;
  const page = {
    locator: (selector: string) => ({
      count: async () => selector.startsWith('button') ? count : 1,
      isVisible: async () => true,
      innerText: async () => clicked ? after : 'initial',
      waitFor: async () => undefined,
      click: async () => { if (after === null) throw new Error('hidden'); clicked = true; },
    }),
  } as unknown as Page;
  expect(await probeLesson(page)).toBe(expected);
});

it('passes bounded measurements without copying page content to the reviewer', () => {
  const message = lessonReview([{
    viewport: 'mobile', width: 390, height: 844, documentWidth: 420,
    h1Count: 1, visibleHeadingCount: 1, visibleCtaCount: 1, visibleLandmarkCount: 1,
    lessonAction: 'unchanged', screenshotPath: 'private.png',
    issues: [{ issueCode: 'horizontal_overflow', viewport: 'mobile', severity: 'hard',
      ruleVersion: 'browser-hard-gate-v1', actual: { href: 'private' }, target: 'private' }],
  }]);
  expect(message).toContain('horizontal_overflow');
  expect(message).toContain('unchanged');
  expect(message).not.toContain('private');
});

it('only adds the solid surface rule for a new interactive lesson', () => {
  const page = { knowledgeFiles: [], editingExistingPage: false };
  const ordinary = buildPlatformRules(page);
  const lesson = buildPlatformRules({ ...page, interactiveLesson: true });
  expect(lesson.filter(rule => !ordinary.includes(rule))).toEqual([expect.stringContaining('background-color')]);
  expect(buildPlatformRules({ ...page, editingExistingPage: true, interactiveLesson: true }))
    .toEqual(buildPlatformRules({ ...page, editingExistingPage: true }));
});

it('groups contrast problems by viewport and gives an actionable repair without echoing private attributes', () => {
  const desktop = {
    viewport: 'desktop', width: 1440, height: 900, documentWidth: 1440,
    h1Count: 1, visibleHeadingCount: 3, visibleCtaCount: 2, visibleLandmarkCount: 1,
    screenshotPath: 'private.png', issues: [],
  } as const;
  const issue = {
    issueCode: 'key_text_contrast_low', viewport: 'desktop', severity: 'hard',
    ruleVersion: 'browser-hard-gate-v1', actual: { ratio: 1 }, target: 'private',
    element: { tag: 'button', id: 'private' },
  } as const;
  const feedback = lessonReview([{ ...desktop, issues: [
    ...Array.from({ length: 39 }, () => issue), { ...issue, element: { tag: 'private' } },
  ] }]);
  expect(feedback.match(/key_text_contrast_low/g)).toHaveLength(1);
  expect(feedback).toContain('"lowContrastCount":40');
  expect(feedback).toContain('"affectedTags":["button"]');
  expect(feedback).toContain('background-color');
  expect(feedback).not.toContain('private');
  expect(lessonReview([{ ...desktop, issues: [] }])).not.toContain('background-color');
});
