import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { designLayoutIssues, measureDesignPage, observeDesignRules } from '../../src/services/design-acceptance-observations.js';
import type { DesignRule } from '../../src/shared/design-workspace.js';

const rule: DesignRule = {
  id: 'A-64', screenId: 'dsn-accept', rule: '显示验收结果和交接步骤',
  how: 'measure', priority: 'high', slots: ['desktop-light'],
};

it('新版总览可以有不同结构，通用的横向布局缺陷仍能被程序查出', async () => {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.CDS_CHROMIUM_PATH ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' }),
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
    await page.setContent('<main><h1>验收总览</h1><p>发题、答题、判题、收错题</p></main>');
    const reference = await measureDesignPage(page);
    expect(observeDesignRules([rule], reference)[rule.id].status).toBe('unverified');
    expect(designLayoutIssues(reference, reference)).toEqual([]);
    await page.addStyleTag({ content: 'main { width: 1400px }' });
    const actual = await measureDesignPage(page);
    expect(observeDesignRules([rule], actual)[rule.id].status).toBe('unverified');
    expect(designLayoutIssues(actual, reference)).toEqual([expect.stringContaining('页面横向溢出')]);
  } finally {
    await browser.close();
  }
});
