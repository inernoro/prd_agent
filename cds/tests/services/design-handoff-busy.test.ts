import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { designBrowserPath } from '../../src/services/design-framework-browser.js';
import { runDesignHandoff } from '../../src/services/design-handoff-browser.js';
import type { DesignHandoffCase } from '../../src/shared/design-handoff.js';

const load = vi.hoisted(() => ({ value: 0 }));
vi.mock('node:os', async importOriginal => ({ ...await importOriginal<typeof import('node:os')>(), loadavg: () => [load.value, 0, 0], availableParallelism: () => 4 }));

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ executablePath: designBrowserPath(process.env.CDS_CHROMIUM_PATH) ?? chromium.executablePath() }); },
  120_000); // The first Chrome start on a fresh runner can take far longer than the default hook limit.
afterAll(() => browser?.close());

const screen = { id: 'main', name: '入口', route: '#/main', viewport: 'desktop' as const, themes: ['light' as const], entryReadySelector: 'main' };
const prototype = Buffer.from('<!doctype html><main><button id="open" onclick="result.textContent=\'仍待核对\'">核对</button><p id="result"></p></main>');
const test = (id: string, steps: DesignHandoffCase['steps']): DesignHandoffCase => ({ id, title: id, screenId: 'main', ruleIds: ['A-01'], theme: 'light', steps });
const cases = [
  test('wrong-result', [{ action: 'click', selector: '#open' }, { action: 'expect', selector: '#result', check: 'text', equals: '已核对' }]),
  test('missing-control', [{ action: 'click', selector: '#nothing' }]),
];

it('机器忙时点不到控件记为没查完；读到的结果不对，不管忙不忙都是稿件的问题', async () => {
  const run = async (value: number) => { load.value = value; return (await runDesignHandoff(browser, { prototype, screens: [screen], cases })).map(row => [row.caseId, row.status, row.code]); };
  expect(await run(9)).toEqual([['wrong-result', 'failed', 'expectation'], ['missing-control', 'unavailable', 'runtime']]);
  expect(await run(1)).toEqual([['wrong-result', 'failed', 'expectation'], ['missing-control', 'failed', 'control']]);
}, 60_000);
