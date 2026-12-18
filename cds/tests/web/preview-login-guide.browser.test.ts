import { chromium, type Page } from 'playwright';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { previewSetupScript, projectSetupPrompt } from '../../src/widget-setup.js';
import { buildWidgetScript } from '../../src/widget-script.js';

const settings = 'https://cds.example.test/cds-settings?setupProject=example#auth';
const browserPath = process.env.CDS_CHROMIUM_PATH;
const open = () => chromium.launch({ headless: true, ...(browserPath ? { executablePath: browserPath } : {}) });
let browser: Awaited<ReturnType<typeof open>>;
beforeAll(async () => { browser = await open(); });
afterAll(async () => { await browser?.close(); });

async function show(page: Page, status: object, signedIn = true) {
  await page.route('https://app.example.test/**', route => route.fulfill({
    contentType: 'text/html', body: `<!doctype html><main data-cds-authenticated="${signedIn}"></main>
      <div class="cds"><div class="cds-foot"><span class="cds-chev"></span></div>
      <button class="cds-fold" onclick="this.parentNode.classList.add('open')">CDS</button></div>`,
  }));
  await page.goto('https://app.example.test/');
  await page.clock.install();
  await page.addScriptTag({ content: `
    const HOSTED_CDS=false, API='/_cds/api', projectId='example', consoleOrigin='https://cds.example.test';
    let statusData=${JSON.stringify(status)};
    async function readSiteSignInStatus(url,credentials){
      if(url!=='/_cds/api/hosted-sso/panel/status'||credentials!=='omit')throw Error('Unexpected request');
      return statusData;
    }
    function authEntry(){return '';}
    ${previewSetupScript}
    const guide=installPreviewSetup(document.querySelector('.cds'));
    guide.refresh(false);
  ` });
}

describe('预览浮窗的登录接入引导', () => {
  it('真实 V13 浮窗识别网关登录后的用户菜单，提示返回主入口，关闭后可从面板找回', async () => {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const sha = 'c'.repeat(40);
      const branch = { id: 'example-main', branch: 'main', projectId: 'example', status: 'running',
        githubCommitSha: sha, targetCommitSha: sha, runningCommitSha: sha };
      const requests: string[] = [];
      await page.route('**/*', route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><main data-cds-authenticated="false"></main>' });
        if (path === '/_cds/api/branches') return route.fulfill({ json: { consoleOrigin: 'https://cds.example.test', branches: [branch] } });
        if (path === '/_cds/api/build-profiles') return route.fulfill({ json: { profiles: [{ projectId: 'example', id: 'api', name: 'API' }] } });
        if (path === '/_cds/api/hosted-sso/panel/status') {
          requests.push(route.request().method());
          return route.fulfill({ json: { enabled: false, setup: { mode: 'portal', url: 'https://primary.example.test' } } });
        }
        return route.abort();
      });
      await page.goto('https://gateway.example.test/');
      await page.addScriptTag({ content: 'window.EventSource=class extends EventTarget { close(){} };' });
      await page.addScriptTag({ content: buildWidgetScript(branch.id, 'main', sha)
        .replace(/^\s*<script data-cds-widget>/, '').replace(/<\/script>\s*$/, '') });
      const widget = page.locator('#cds-v13-widget');
      const tip = widget.locator('.cds-setup-tip');
      await widget.locator('.cds-setup:not([hidden])').waitFor({ state: 'attached', timeout: 6000 });
      expect(await widget.locator('.cds-account-tip').count()).toBe(1);
      expect(await widget.locator('.cds-account-tip.cds-setup-tip').count()).toBe(0);
      expect(await tip.isVisible()).toBe(false);
      await page.evaluate(() => {
        document.querySelector('main')!.outerHTML = '<main class="lg-console-shell"><button aria-label="打开用户菜单">账号</button></main>';
      });
      await tip.waitFor({ state: 'visible', timeout: 6500 });
      expect(await tip.innerText()).toContain('模型网关');
      expect(await widget.locator('.cds-account-tip').isVisible()).toBe(false);
      expect(await tip.locator('a').getAttribute('href')).toBe('https://primary.example.test/');
      expect(await tip.getByText('复制接入提示词').isVisible()).toBe(false);
      await tip.locator('[data-later]').click();
      await widget.locator('.cds:not(.x) .cds-fold, .cds.x .cds-open').click({ timeout: 3000 });
      await widget.getByText('一键登录接入', { exact: true }).click({ timeout: 3000 });
      expect(await widget.locator('.cds-setup [data-copy]').isVisible()).toBe(true);
      expect(requests).toEqual(['GET']);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  }, 25000);

  it('登录后延时一次，复制只提供静态接入说明，配置完成后移除入口', async () => {
    const page = await browser.newPage();
    try {
      await show(page, { enabled: false, setup: { mode: 'project', url: settings } }, false);
      const tip = page.locator('.cds-setup-tip');
      await page.clock.runFor(3100);
      expect(await tip.isVisible()).toBe(false);
      await page.evaluate(() => {
        document.querySelector('main')!.setAttribute('data-cds-authenticated', 'true');
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (value: string) => { document.title = value; } } });
      });
      await page.evaluate('guide.schedule()');
      await page.clock.runFor(2100);
      expect(await tip.isVisible()).toBe(false);
      await page.clock.runFor(600);
      expect(await tip.isVisible()).toBe(true);
      await tip.locator('[data-copy]').click();
      expect(await page.title()).toBe(projectSetupPrompt.replace(/\s+/g, ' '));
      expect(await tip.locator('a').getAttribute('href')).toBe(settings);
      expect(page.url()).toBe('https://app.example.test/');
      await page.clock.fastForward(16000);
      await page.evaluate('guide.schedule()');
      await page.clock.runFor(3000);
      expect(await tip.isVisible()).toBe(false);
      expect(await page.locator('.cds-setup').isVisible()).toBe(true);
      await page.evaluate('statusData={enabled:true}; guide.refresh(true)');
      expect(await page.locator('.cds-setup').isVisible()).toBe(false);
    } finally { await page.close(); }
  });

  it('停机后不重弹旧提示，切换到主入口引导时独立计次', async () => {
    const page = await browser.newPage();
    try {
      await show(page, { enabled: false, setup: { mode: 'project', url: settings } });
      const tip = page.locator('.cds-setup-tip');
      await page.clock.runFor(2800);
      expect(await tip.isVisible()).toBe(true);
      await page.evaluate("document.querySelector('.cds').dataset.runtime='down'; guide.hide()");
      expect(await tip.isVisible()).toBe(false);
      await page.evaluate("delete document.querySelector('.cds').dataset.runtime; guide.refresh(false)");
      await page.clock.runFor(2800);
      expect(await tip.isVisible()).toBe(false);
      await page.evaluate("statusData.setup={mode:'portal',url:'https://primary.example.test'}; guide.refresh(true)");
      await page.clock.runFor(2800);
      expect(await tip.isVisible()).toBe(true);
      expect(await tip.locator('a').getAttribute('href')).toBe('https://primary.example.test/');
    } finally { await page.close(); }
  });

  it('已有主入口的子服务只提供本人返回主入口的链接，不能覆盖项目策略', async () => {
    const page = await browser.newPage();
    try {
      await show(page, { enabled: false, setup: { mode: 'portal', url: 'https://primary.example.test' } });
      await page.clock.runFor(2700);
      expect(await page.locator('.cds-setup-tip a').getAttribute('href')).toBe('https://primary.example.test/');
      expect(await page.locator('.cds-setup-tip [data-copy]').isVisible()).toBe(false);
      await page.locator('[data-later]').click();
      await page.clock.runFor(4000);
      expect(await page.locator('.cds-setup-tip').isVisible()).toBe(false);
      expect(await page.locator('a[href*="cds-settings"]').count()).toBe(0);
    } finally { await page.close(); }
  });

  it('没有明确回执、策略不匹配或已启用时均不弹出接入提示', async () => {
    const page = await browser.newPage();
    try {
      await show(page, { enabled: false, setup: { mode: 'project', url: settings.replace('example#', 'wrong#') } });
      for (const status of [{ enabled: false }, { enabled: true }, null]) {
        await page.clock.runFor(2800);
        expect(await page.locator('.cds-setup').isVisible()).toBe(false);
        await page.evaluate(`statusData=${JSON.stringify(status)}; guide.refresh(true)`);
      }
      expect(await page.locator('.cds-setup-tip').isVisible()).toBe(false);
    } finally { await page.close(); }
  });
});
