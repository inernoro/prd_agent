import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';

const origin = 'https://quick-creation-readiness-codex-prd-agent.miduo.org';
const commit = 'c98155f50ff73091665aef0f2dc12194db06329e';
assert.equal(process.env.E2E_BASE_URL, origin);
assert.equal(process.env.E2E_EXPECTED_COMMIT, commit);
assert.notEqual(process.env.E2E_QC_GENERATE, 'true');
assert.notEqual(process.env.E2E_QC_BRIEF, 'true');
const out = join(process.env.RUNNER_TEMP, 'dsn-1400e277-evidence');
await mkdir(out, { recursive: true });

const browser = await chromium.launch();
const rows = [];
try {
  for (const [device, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 375, height: 812 }]]) {
    const page = await browser.newPage({ viewport, hasTouch: device === 'phone', deviceScaleFactor: 1 });
    try {
      const version = await page.request.get(`${origin}/api/version`);
      assert.equal(version.status(), 200);
      const payload = await version.json();
      assert.equal((payload.data ?? payload).actualCommit, commit);
      await page.goto(origin);
      await page.getByRole('button', { name: '登录 / 注册', exact: true }).click();
      await page.locator('input[autocomplete="username"]').first().fill(process.env.E2E_USER);
      await page.locator('input[autocomplete="current-password"]').first().fill(process.env.E2E_PASSWORD);
      const [login] = await Promise.all([
        page.waitForResponse(response => response.url() === `${origin}/api/v1/auth/login` && response.request().method() === 'POST'),
        page.getByRole('button', { name: '开始身份确认', exact: true }).click(),
      ]);
      assert.equal(login.status(), 200, 'Approved cloud test account must be able to log in');
      if (device === 'phone') await page.getByRole('button', { name: '打开导航菜单', exact: true }).click();
      await page.locator('nav button[title^="百宝箱"]:visible')
        .or(page.getByRole('button', { name: /^(?:AI\s*)?百宝箱$/ }).filter({ visible: true })).first().click();
      if (device === 'phone') await page.getByPlaceholder('搜索智能体、工具').fill('快速创作');
      const card = device === 'phone' ? page.getByRole('button', { name: /^快速创作/ })
        : page.locator('.toolbox-tool-card').filter({ has: page.getByText('快速创作', { exact: true }) });
      await card.getByText('快速创作', { exact: true }).click();
      assert.equal(new URL(page.url()).pathname, '/quick-creation-agent');
      await expect(page.locator('[data-qc-ready=compose]')).toBeVisible();
      for (const theme of ['dark', 'light']) {
        // 固定同一套页面数据，只在截图前设置外壳使用的主题变量。
        await page.locator('html').evaluate((root, value) => { root.dataset.theme = value; }, theme);
        const heading = page.getByRole('heading', { name: '把一份文档，变成视频或网页' });
        const image = page.locator('img.qc-landing-background');
        await expect(heading).toBeInViewport();
        await expect(page.getByRole('textbox', { name: '发给快速创作' })).toBeInViewport();
        await expect.poll(() => image.evaluate(node => node.complete && node.naturalWidth > 0)).toBe(true);
        await expect(image).toHaveCSS('mix-blend-mode', theme === 'light' ? 'multiply' : 'screen');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
        const name = `compose-${device}-${theme}.png`;
        await page.screenshot({ path: join(out, name), animations: 'disabled' });
        rows.push({ device, theme, viewport, name, path: new URL(page.url()).pathname });
      }
    } finally { await page.close(); }
  }
} finally {
  await writeFile(join(out, 'result.json'), JSON.stringify({ commit, origin, rows }, null, 2));
  await browser.close();
}
