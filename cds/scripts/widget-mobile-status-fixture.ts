/** deterministic-fixture：生产 widget IIFE + Chromium CSS；不访问真实业务或登录态。 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Page } from 'playwright';
import { buildWidgetScript } from '../src/widget-script.js';

const require = createRequire(import.meta.url);
function loadPlaywright(): typeof import('playwright') {
  const failures: string[] = [];
  for (const candidate of [process.env.PWPATH, 'playwright'].filter(Boolean) as string[]) {
    try { return require(candidate); }
    catch (error) { failures.push(`${candidate}: ${(error as Error).message}`); }
  }
  throw new Error(`Unable to load Playwright. Tried ${failures.join('; ')}`);
}
const { chromium } = loadPlaywright();

declare global {
  interface Window {
    completeBinding?: (result: { saved: boolean }) => void;
    widgetFixture: { calls: string[]; unknown: string[]; status: string; accountEnabled?: boolean; cdsSessionReady?: boolean; switchAccount?: boolean; copied?: string; runningSha: string; delivery: Record<string, unknown>; updateDelivery: (patch: Record<string, unknown>) => void; emit: (status: string) => void; showOwnedPanel?: (kind: 'handshake' | 'navigate') => void; detachedReads?: number };
  }
}

const output = process.env.CDS_WIDGET_FIXTURE_OUTPUT || mkdtempSync(path.join(tmpdir(), 'cds-widget-mobile-'));
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'], executablePath: process.env.CDS_CHROMIUM_PATH || undefined });
const results: { name: string; status: string; detail?: string; geometry?: Record<string, unknown> }[] = [];
const externalRequests: string[] = [];
const pageErrors: string[] = [];
const script = buildWidgetScript('fixture-branch', 'fixture/mobile', 'a'.repeat(40))
  .replace(/^\s*<script data-cds-widget>/, '').replace(/<\/script>\s*$/, '');
const scriptSha256 = createHash('sha256').update(script).digest('hex');

const fixtureLoginUrl = 'https://preview.example.test/login';

async function fixture(hosted = false, width = 390, tags: string[] = [], profileCount = 0, firstLogin = false, sibling?: Page) {
  const context = sibling?.context() ?? await browser.newContext({ viewport: { width, height: 664 } });
  const page = await context.newPage();
  page.on('pageerror', error => { pageErrors.push(error.message); });
  await page.route('**/*', route => { externalRequests.push(route.request().url()); return route.abort(); });
  const pageHtml = '<html><head><meta charset="utf-8"><title>deterministic-fixture</title></head><body style="margin:0;min-height:1200px;background:#faf9f6"><h1 style="margin:16px;font:20px sans-serif">业务主任务</h1>';
  if (firstLogin) {
    await page.route(fixtureLoginUrl, route => route.fulfill({ contentType: 'text/html', body:
      pageHtml + '<a hidden href="/api/v1/auth/cds/start?returnUrl=%2Fsettings" data-cds-login-entry data-cds-project-account-selector></a></body></html>' }));
    await page.goto(fixtureLoginUrl);
    // Older WebKit has AbortController, but no AbortSignal.timeout. Exercise both reads.
    await page.evaluate(() => Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true }));
  } else {
    // Serve the fixture on a real origin so Web Storage behaves like a preview.
    const home = new URL('/', fixtureLoginUrl).href;
    await page.route(home, route => route.fulfill({ contentType: 'text/html', body: pageHtml + '</body></html>' }));
    await page.goto(home);
  }
  await page.evaluate(({ tags, profileCount, firstLogin }) => {
    const streams: EventTarget[] = [];
    window.EventSource = class extends EventTarget {
      constructor(public url: string) {
        super(); streams.push(this);
        if (!['/_cds/api/branches/stream?branch=fixture-branch', '/_cds/api/activity-stream'].includes(url)) window.widgetFixture.unknown.push(url);
      }
      close() {}
    } as unknown as typeof EventSource;
    window.widgetFixture = {
      calls: [], unknown: [], status: 'running',
      accountEnabled: firstLogin, cdsSessionReady: firstLogin,
      runningSha: 'a'.repeat(40), delivery: {},
      updateDelivery(patch) {
        this.delivery = { ...this.delivery, ...patch };
        const branch = { ...this.delivery, id: 'fixture-branch', status: this.status, runningCommitSha: this.runningSha };
        for (const stream of streams) stream.dispatchEvent(new MessageEvent('branch.updated', {
          data: JSON.stringify({ branchId: 'fixture-branch', patch, branch }),
        }));
      },
      emit(status) {
        const previousStatus = this.status;
        this.status = status;
        for (const stream of streams) stream.dispatchEvent(new MessageEvent('branch.status', {
          data: JSON.stringify({ branchId: 'fixture-branch', status, previousStatus }),
        }));
      },
    };
    window.fetch = async (input, init) => {
      const url = String(input);
      window.widgetFixture.calls.push(url);
      let body;
      if (url === '/_cds/api/branches?branch=fixture-branch') body = { consoleOrigin: 'https://cds.example.test', tabTitleEnabled: false, branches: [{ id: 'fixture-branch', projectId: 'fixture-project', branch: 'fixture/mobile', status: window.widgetFixture.status, runningCommitSha: window.widgetFixture.runningSha, tags, ...window.widgetFixture.delivery,
        previewEntries: profileCount ? [
          { name: 'MAP 工作台', url: 'https://preview.example.test/workspace' },
          { name: '模型网关', url: 'https://gateway.example.test/' },
          { name: '联系邮箱', url: 'mailto:team@example.test' },
        ] : [],
      }] };
      else if (url === '/_cds/api/build-profiles?project=fixture-project') body = { profiles: Array.from({ length: profileCount }, (_, index) => ({ id: `service-${index}`, name: `合成服务 ${index}`, projectId: 'fixture-project' })) };
      else if (url === '/_cds/api/hosted-sso/panel/status') {
        if (firstLogin && window.widgetFixture.calls.filter(call => call === url).length === 1)
          return new Response('', { status: 503 });
        if (firstLogin && window.widgetFixture.calls.filter(call => call === url).length === 2) {
          // A stalled probe must abort even without the native timeout helper.
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              document.body.dataset.probeAborted = 'yes';
              reject(new DOMException('aborted', 'AbortError'));
            }, { once: true });
          });
        }
        body = { enabled: Boolean(window.widgetFixture.accountEnabled), sessionCheckUrl: 'https://cds.example.test/api/hosted-sso/panel/session' };
      } else if (url === 'https://cds.example.test/api/hosted-sso/panel/session') {
        if (firstLogin && window.widgetFixture.calls.filter(call => call === url).length === 1)
          return new Response('', { status: 502 });
        body = { ready: Boolean(window.widgetFixture.cdsSessionReady), switchAccount: window.widgetFixture.switchAccount };
      }
      else if (url === '/_cds/api/branches/fixture-branch/container-logs') {
        const profileId = JSON.parse(typeof init?.body === 'string' ? init.body : '{}').profileId;
        body = { logs: profileId === 'service-1' ? '第二个容器的日志' : '服务 ready\n当前路由 <root>' };
      } else if (url === '/_cds/api/deployment-runs/fixture-run') {
        body = { run: { id: 'fixture-run', branchId: 'fixture-branch', events: [{ at: new Date().toISOString(), message: '部署记录回执' }] } };
      } else { window.widgetFixture.unknown.push(url); throw new Error(`未登记的夹具请求：${url}`); }
      return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    };
  }, { tags, profileCount, firstLogin });
  const content = hosted ? buildWidgetScript('fixture-branch', 'fixture/mobile', 'a'.repeat(40), '', true).replace(/^\s*<script data-cds-widget>/, '').replace(/<\/script>\s*$/, '') : script;
  const close = content.lastIndexOf('\n})();'); assert.ok(close > 0);
  // 仅暴露实际渲染闭包与固定合成请求；不启用Bridge、不点击授权或发送请求。
  const hooks = '\nwindow.widgetFixture.showOwnedPanel=function(kind){if(kind==="handshake"){bridgeHandshakeRequest={id:"synthetic-handshake",agentName:"fixture"};renderHandshakeRequest();}else{bridgeNavRequest={id:"synthetic-navigate",url:"about:blank"};renderNavRequest();}};';
  // Before the first fetch can settle, even a focus/SSE render must leave the legacy root empty.
  const bootCheck = 'render();document.body.dataset.legacyFlash=String(!!document.querySelector("#cds-widget .cds-badge"));';
  await page.addScriptTag({ content: content.slice(0, close) + hooks + bootCheck + content.slice(close) });
  assert.equal(await page.locator('body').getAttribute('data-legacy-flash'), 'false');
  await page.locator('#cds-widget[data-cds-connection="connected"] .cds-badge').waitFor({ timeout: 3000 });
  return page;
}

async function settle(page: Page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function addFloat(page: Page, semantic: string, position = 'fixed') {
  await page.evaluate(({ semantic, position }) => {
    const box = document.createElement('section');
    box.id = 'fixture-status';
    box.style.cssText = `position:${position};left:8px;bottom:80px;top:${position === 'sticky' ? '532px' : 'auto'};width:calc(100vw - 16px);height:64px;background:#fff;border:1px solid #222;z-index:70`;
    const label = document.createElement('span');
    if (semantic === 'live') label.setAttribute('aria-live', 'polite');
    else label.setAttribute('role', semantic);
    label.textContent = '正在处理文件：状态、正文和进度都不能被徽标挡住';
    box.append(label);
    document.body.append(box);
  }, { semantic, position });
  await settle(page);
}

async function geometry(page: Page) {
  return page.evaluate(() => {
    const root = document.querySelector<HTMLElement>('#cds-widget')!;
    const rect = root.getBoundingClientRect();
    const hits = [...document.querySelectorAll('#fixture-status, #fixture-cta, #fixture-header, h1')].filter(el => {
      const other = el.getBoundingClientRect(); return rect.left < other.right && rect.right > other.left && rect.top < other.bottom && rect.bottom > other.top;
    }).map(el => `${el.tagName.toLowerCase()}#${el.id}`);
    const button = root.querySelector('button')!.getBoundingClientRect();
    const hit = document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2);
    const targets = [...root.querySelectorAll('button:not(.cds-collapse-ghost *)')].map(el => el.getBoundingClientRect()).filter(r => r.width > 0 && r.height > 0);
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, overlap: hits.length > 0, hits, placement: root.dataset.cdsPlacement,
      inside: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
      safe: rect.left >= 12 && rect.top >= 12 && rect.right <= innerWidth - 12 && rect.bottom <= innerHeight - 12,
      touch: targets.length > 0 && targets.every(r => r.width >= 44 && r.height >= 44),
      visible: getComputedStyle(root).display !== 'none' && getComputedStyle(root).visibility === 'visible' && Number(getComputedStyle(root).opacity) > 0 && rect.width > 0 && root.contains(hit) };
  });
}

async function check(name: string, run: (page: Page) => Promise<void>, hosted = false, width = 390, tags: string[] = [], profileCount = 0, finish?: (page: Page) => Promise<void>, firstLogin = false) {
  const page = await fixture(hosted, width, tags, profileCount, firstLogin);
  try {
    await run(page);
    assert.deepEqual(await page.evaluate(() => window.widgetFixture.unknown), []);
    assert.equal(await page.locator('button[data-action="site-sign-in"], button[data-action="site-switch"]').count(), 0);
    // In this scenario V13 owns the hit targets and hides the legacy badge.
    if (firstLogin) {
      results.push({ name, status: 'PASS' });
    } else {
      const measured = await geometry(page);
      if (await page.evaluate(() => innerWidth <= 640)) assert.equal(measured.touch, true, '手机保留 44px 触控目标');
      assert.equal(measured.visible, true, '保留可见、可命中的徽标入口');
      if (measured.placement === 'clear') assert.equal(measured.safe, true, '避让成功必须以落位后的真实安全区为准');
      if (finish) await finish(page);
      results.push({ name, status: 'PASS', geometry: measured });
    }
  } catch (error) {
    results.push({ name, status: 'FAIL', detail: String(error), geometry: await geometry(page).catch(() => ({ detached: true })) });
  } finally {
    await page.screenshot({ path: path.join(output, `${name}.png`), animations: 'disabled' });
    await page.context().close();
  }
}

try {
  for (const width of [390, 1440]) await check(`preview-panel-summary-${width}`, async page => {
    await page.evaluate("Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText(value) { window.widgetFixture.copied = value; return Promise.resolve(); } } });");
    const badge = page.locator('.cds-badge');
    const badgeHeight = (await badge.boundingBox())!.height;
    assert.equal(badgeHeight, 44);
    assert.equal(await badge.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(41, 41, 41)');
    await page.locator('button[data-action="toggle"]').click();
    const panel = page.getByRole('region', { name: 'CDS 操纵面板' });
    await page.waitForFunction(() => {
      const pane = document.getElementById('cds-widget-panel');
      return pane?.isConnected && getComputedStyle(pane).backgroundColor === 'rgb(28, 28, 28)';
    });
    assert.equal(await panel.getByText('运行中', { exact: true }).isVisible(), true);
    const shortcuts = panel.getByRole('navigation', { name: '项目快捷入口' });
    assert.equal(await shortcuts.getByRole('link', { name: '监控', exact: true }).getAttribute('href'),
      'https://cds.example.test/status/fixture-project?branchId=fixture-branch&branch=fixture%2Fmobile');
    assert.equal(await shortcuts.getByRole('link', { name: '验收报告', exact: true }).getAttribute('href'),
      'https://cds.example.test/reports?project=fixture-project&branchId=fixture-branch&branch=fixture%2Fmobile');
    assert.equal(await panel.getByRole('link', { name: /MAP 工作台/ }).isVisible(), false);
    await panel.getByText('预览入口', { exact: true }).click();
    const entry = panel.getByRole('link', { name: /MAP 工作台/ });
    assert.equal(await entry.getAttribute('href'), 'https://preview.example.test/workspace');
    assert.equal(await entry.getAttribute('target'), '_blank');
    assert.equal(await panel.getByRole('link', { name: /联系邮箱/ }).count(), 0);
    assert.equal(await panel.getByRole('button', { name: '全量更新' }).isVisible(), false);
    await panel.getByRole('button', { name: '复制 MAP 工作台 的地址' }).click();
    assert.equal(await page.evaluate(() => window.widgetFixture.copied), 'https://preview.example.test/workspace');
    await panel.getByRole('button', { name: '复制运行版本' }).click();
    assert.equal(await page.evaluate(() => window.widgetFixture.copied), 'a'.repeat(40));
    await panel.getByText('服务日志', { exact: true }).click();
    await panel.getByRole('button', { name: '查看 合成服务 0 日志' }).click();
    await panel.getByText('当前路由 <root>', { exact: false }).waitFor();
    assert.equal(await panel.getByRole('button', { name: '全量更新' }).isVisible(), false);
    await panel.getByText('部署操作', { exact: true }).click();
    assert.equal(await panel.getByRole('button', { name: '全量更新' }).isVisible(), true);
    await panel.getByRole('button', { name: '关闭 CDS 操纵面板' }).click();
    assert.equal((await page.locator('.cds-ring-button').boundingBox())!.height, badgeHeight);
  }, false, width, [], 4);
  await check('v13-first-login-recovers-without-reload', async page => {
    await page.evaluate(() => {
      const target = 'a'.repeat(40);
      window.widgetFixture.updateDelivery({ githubCommitSha: target, targetCommitSha: target });
    });
    const widget = page.locator('#cds-v13-widget');
    const login = widget.getByRole('button', { name: '一键登录', exact: true });
    await login.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await page.locator('body').getAttribute('data-probe-aborted'), 'yes');
    const badge = widget.getByRole('button', { name: /CDS.*点击打开/ });
    assert.ok((await login.boundingBox())!.x > (await badge.boundingBox())!.x, '入口在徽标右侧');
    assert.equal(await login.evaluate(button => {
      const bounds = button.getBoundingClientRect();
      const root = button.getRootNode() as ShadowRoot;
      return button.contains(root.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
    }), true, 'V13 的一键登录按钮可以点击');
    assert.equal(page.url(), fixtureLoginUrl);
    assert.equal(await widget.locator('.cds-bar button.cds-cta:visible').count(), 1);
    await page.screenshot({ path: path.join(output, 'project-account-login.png'), animations: 'disabled' });
    await badge.click();
    await widget.locator('.cds-account summary').click();
    await widget.getByRole('button', { name: '切换项目账号' }).waitFor();
    await widget.locator('.cds-fold').click();
    const calls = await page.evaluate(() => window.widgetFixture.calls);
    assert.equal(calls.filter(url => url === '/_cds/api/hosted-sso/panel/status').length, 3);
    assert.equal(calls.filter(url => url === 'https://cds.example.test/api/hosted-sso/panel/session').length, 2);
    await page.setViewportSize({ width: 375, height: 664 });
    await page.evaluate(() => {
      const submit = document.createElement('button');
      submit.type = 'submit';
      submit.style.cssText = 'position:fixed;left:8px;right:8px;bottom:12px;height:50px';
      document.body.append(submit);
    });
    await page.waitForFunction(() => {
      const bar = document.querySelector('#cds-v13-widget')?.shadowRoot?.querySelector('.cds-bar');
      return !!bar && bar.getBoundingClientRect().bottom < document.querySelector('button[type="submit"]')!.getBoundingClientRect().top;
    });
    // A 204 keeps the original document visible after assign(). Never contact an SSO service.
    const requests: URL[] = [];
    const start = 'https://preview.example.test/api/v1/auth/cds/start?**';
    await page.route(start, async route => {
      requests.push(new URL(route.request().url()));
      await route.fulfill({ status: 204 });
    });
    const action = widget.locator('.cds-login');
    await page.waitForFunction(() => {
      const entry = document.querySelector('#cds-v13-widget')?.shadowRoot?.querySelector('.cds-entry');
      return entry?.getAnimations({ subtree: true }).every(animation =>
        animation.playState !== 'running' || animation.effect?.getTiming().iterations === Infinity);
    }, undefined, { timeout: 3000 });
    const original = (await action.boundingBox())!;
    await login.click();
    await settle(page);
    assert.equal(await action.textContent(), '正在登录');
    assert.equal(await action.getAttribute('aria-busy'), 'true');
    assert.equal(await action.isDisabled(), true);
    assert.equal(await action.evaluate(el => getComputedStyle(el, '::after').animationName), 'cds-login-sweep');
    assert.equal(await widget.locator('[data-cds-project-account="choose"]').isDisabled(), true);
    await page.screenshot({ path: path.join(output, 'login-pending.png') });
    await action.evaluate(el => (el as HTMLButtonElement).click());
    await page.evaluate(() => window.widgetFixture.updateDelivery({ ciImageStatus: 'ready' }));
    await widget.getByRole('button', { name: /正在登录，已等待 [2-9] 秒/ }).waitFor({ timeout: 4000 });
    const waiting = (await action.boundingBox())!;
    for (const key of ['x', 'y', 'width', 'height'] as const)
      assert.ok(Math.abs(waiting[key] - original[key]) < 0.5, '登录时按钮位置和尺寸保持稳定 ' + key);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].searchParams.get('returnUrl'), '/settings');
    assert.equal(requests[0].searchParams.get('useCurrentAccount'), 'true');
    await page.screenshot({ path: path.join(output, 'login-waiting.png') });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await action.evaluate(el => getComputedStyle(el, '::after').animationName), 'none');
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await login.waitFor({ timeout: 2000 });
    assert.equal(await login.isEnabled(), true);
    assert.equal(await login.getAttribute('aria-busy'), null);
    assert.equal(await widget.locator('[data-cds-project-account="choose"]').isEnabled(), true);
    await page.evaluate(() => {
      window.widgetFixture.cdsSessionReady = false;
      window.widgetFixture.switchAccount = true;
      window.dispatchEvent(new Event('focus'));
    });
    await widget.getByRole('button', { name: '切换个人账号', exact: true }).waitFor();
    assert.equal(await login.isVisible(), false);
  }, false, 1440, [], 0, undefined, true);
  await check('v13-account-action-clears-fixed-bottom-navigation', async page => {
    await page.evaluate(() => {
      window.widgetFixture.accountEnabled = true;
      window.widgetFixture.cdsSessionReady = true;
      const target = 'a'.repeat(40);
      window.widgetFixture.updateDelivery({ githubCommitSha: target, targetCommitSha: target });
      document.dispatchEvent(new CustomEvent('cds:account-link-state', { detail: { state: 'ready', account: 'local-editor' } }));
    });
    const widget = page.locator('#cds-v13-widget');
    await widget.getByRole('button', { name: '暂不绑定' }).click();
    const initial = (await widget.locator('.cds-bar').boundingBox())!;
    await page.evaluate(() => {
      const nav = document.createElement('nav');
      nav.id = 'fixture-bottom-nav';
      nav.style.cssText = 'position:fixed;bottom:0;left:0;right:0;height:56px';
      document.body.append(nav);
    });
    await page.waitForFunction(() => {
      const nav = document.querySelector('#fixture-bottom-nav')!;
      const widget = document.querySelector('#cds-v13-widget')?.shadowRoot?.querySelector('.cds');
      return !!widget && widget.getBoundingClientRect().bottom <= nav.getBoundingClientRect().top - 8;
    });
    await page.locator('#fixture-bottom-nav').evaluate(nav => { (nav as HTMLElement).style.height = '74px'; });
    await page.waitForFunction(() => {
      const nav = document.querySelector('#fixture-bottom-nav')!;
      const bar = document.querySelector('#cds-v13-widget')?.shadowRoot?.querySelector('.cds-bar');
      return !!bar && bar.getBoundingClientRect().bottom <= nav.getBoundingClientRect().top - 8;
    });
    await page.locator('#fixture-bottom-nav').evaluate(nav => nav.remove());
    await page.waitForFunction(y => {
      const bar = document.querySelector('#cds-v13-widget')?.shadowRoot?.querySelector('.cds-bar');
      return !!bar && Math.abs(bar.getBoundingClientRect().y - y) < 1;
    }, initial.y);
    await page.evaluate(() => {
      document.dispatchEvent(new CustomEvent('cds:account-link-state', { detail: { state: 'hidden' } }));
      window.widgetFixture.updateDelivery({ githubCommitSha: null, targetCommitSha: null });
    });
    await widget.waitFor({ state: 'detached' });
  });
  await check('v13-project-account-link-requires-project-and-cds-session', async page => {
    await page.evaluate(() => {
      const target = 'a'.repeat(40);
      window.widgetFixture.updateDelivery({ githubCommitSha: target, targetCommitSha: target });
      document.addEventListener('cds:account-link-start', () => {
        document.body.dataset.bindingStarted = 'yes';
        document.dispatchEvent(new CustomEvent('cds:account-link-state', {
          detail: { state: 'confirm', account: 'local-editor', cdsAccount: 'cds-reviewer' },
        }));
      });
      document.addEventListener('cds:account-link-confirm', event => {
        window.completeBinding = (event as CustomEvent).detail.complete;
        document.body.dataset.bindingConfirmed = 'yes';
        document.body.dataset.saveCount = String(Number(document.body.dataset.saveCount || 0) + 1);
      });
      document.dispatchEvent(new CustomEvent('cds:account-link-state', {
        detail: { state: 'ready', account: 'local-editor' },
      }));
    });
    const widget = page.locator('#cds-v13-widget');
    await widget.waitFor({ state: 'attached' });
    const bind = widget.getByRole('button', { name: '绑定当前账号' });
    assert.equal(await bind.isVisible(), false);
    await page.evaluate(() => {
      window.widgetFixture.accountEnabled = true;
      window.dispatchEvent(new Event('focus'));
    });
    await page.waitForFunction(() => window.widgetFixture.calls.includes('https://cds.example.test/api/hosted-sso/panel/session'));
    assert.equal(await bind.isVisible(), false);
    const fold = widget.locator('.cds-fold');
    const account = widget.locator('.cds-account');
    const openAccount = async () => {
      // Confirming in the document closes the panel but leaves the branch name expanded.
      if (await widget.locator('.cds.x:not(.open)').count()) await widget.locator('.cds-open').click();
      else if (!await widget.locator('.cds.open').count()) await fold.click();
      if (!await account.evaluate(el => (el as HTMLDetailsElement).open)) await account.locator('summary').click({ timeout: 4000 });
    };
    const quiet = async () => {
      assert.equal(await widget.locator('.cds-bar .cds-cta:visible').count(), 0);
      assert.equal(await widget.locator('.cds-account-tip').isVisible(), false);
    };
    await quiet();
    await openAccount();
    await widget.getByRole('button', { name: '登录 CDS 后绑定' }).waitFor();
    await page.evaluate(() => {
      window.widgetFixture.switchAccount = true;
      window.dispatchEvent(new Event('focus'));
    });
    await widget.getByRole('button', { name: '切换个人账号绑定' }).waitFor();
    await widget.getByRole('button', { name: '申请项目访问' }).waitFor();
    assert.equal(await bind.isVisible(), false);
    await page.evaluate(() => {
      window.widgetFixture.switchAccount = false;
      window.widgetFixture.cdsSessionReady = true;
      window.dispatchEvent(new Event('focus'));
    });
    // The session can become ready while the panel is already open.
    await bind.waitFor();
    await quiet();
    await fold.click();
    assert.equal(await bind.isVisible(), false);
    const offer = widget.getByRole('button', { name: '暂不绑定' });
    await offer.waitFor({ timeout: 3000 });
    assert.equal(await page.locator('body').getAttribute('data-binding-started'), null);
    await offer.click();
    await page.evaluate(() => {
      for (const state of ['hidden', 'ready']) document.dispatchEvent(new CustomEvent('cds:account-link-state', {
        detail: { state, account: 'local-editor' },
      }));
    });
    await settle(page);
    await quiet();
    const markers = await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('cds:binding-offered:')));
    assert.equal(markers.length, 1);
    assert.match(markers[0], /^cds:binding-offered:[a-f0-9]{64}$/);
    const other = await fixture(false, 660, [], 0, false, page);
    await other.evaluate(() => {
      window.widgetFixture.accountEnabled = window.widgetFixture.cdsSessionReady = true;
      const target = 'a'.repeat(40);
      window.widgetFixture.updateDelivery({ githubCommitSha: target, targetCommitSha: target });
      document.dispatchEvent(new CustomEvent('cds:account-link-state', { detail: { state: 'ready', account: 'local-editor' } }));
    });
    const otherWidget = other.locator('#cds-v13-widget');
    await otherWidget.locator('.cds-account:not([hidden])').waitFor({ state: 'attached' });
    await settle(other);
    assert.equal(await otherWidget.locator('.cds-account-tip').isVisible(), false);
    await other.evaluate(() => document.dispatchEvent(new CustomEvent('cds:account-link-state', {
      detail: { state: 'ready', account: 'second-editor' },
    })));
    await otherWidget.getByRole('button', { name: '暂不绑定' }).waitFor({ timeout: 3000 });
    await otherWidget.locator('.cds-account-tip').waitFor({ state: 'hidden', timeout: 15000 });
    await other.close();
    await openAccount();
    await bind.waitFor();
    assert.equal(await account.locator('p').innerText(), 'local-editor');
    await bind.click();
    assert.equal(await page.locator('body').getAttribute('data-binding-started'), 'yes');
    assert.equal(await page.locator('body').getAttribute('data-binding-confirmed'), null);
    const consent = page.getByRole('dialog', { name: '确认账号绑定' });
    await consent.getByText('项目账号 local-editor', { exact: true }).waitFor();
    await consent.getByText('CDS 账号 cds-reviewer', { exact: true }).waitFor();
    await consent.getByRole('button', { name: '确认绑定' }).click();
    await consent.getByRole('button', { name: '正在保存…', disabled: true }).waitFor();
    const feedback = widget.locator('.cds-feedback');
    assert.equal(await feedback.isVisible(), false);
    await page.keyboard.press('Escape');
    assert.equal(await consent.isVisible(), true);
    await page.evaluate(() => {
      for (const state of ['ready', 'linked', 'confirm']) {
        document.dispatchEvent(new CustomEvent('cds:account-link-state', {
          detail: { state, account: 'local-editor', cdsAccount: 'cds-reviewer' },
        }));
      }
    });
    await consent.getByRole('button', { name: '正在保存…', disabled: true }).waitFor({ timeout: 2000 });
    assert.equal(await page.locator('body').getAttribute('data-save-count'), '1');
    await page.evaluate(() => window.completeBinding!({ saved: true }));
    await consent.waitFor({ state: 'hidden' });
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('cds:account-link-state', {
      detail: { state: 'linked', account: 'local-editor', notice: '已保存快捷登录' },
    })));
    await feedback.getByText('已保存，下次可一键登录').waitFor({ timeout: 2000 });
    await page.waitForTimeout(3000);
    assert.equal(await feedback.isVisible(), true);
    await feedback.waitFor({ state: 'hidden', timeout: 2000 });
    assert.equal(await page.locator('body').getAttribute('data-binding-confirmed'), 'yes');
    await quiet();
    await openAccount();
    assert.equal(await account.locator('summary').innerText(), '快捷登录');
    assert.equal(await account.locator('p').innerText(), 'local-editor · 已保存快捷登录');
    assert.doesNotMatch(await widget.locator('.cds-msg').innerText(), /绑定/);
    await account.getByRole('button', { name: '切换 CDS 账号' }).waitFor();
    await account.getByRole('button', { name: '重新绑定', exact: true }).waitFor();
    assert.equal(await consent.isVisible(), false);
    await page.screenshot({ path: path.join(output, 'project-account-link.png'), animations: 'disabled' });
    await widget.getByRole('button', { name: '重新绑定', exact: true }).click();
    await consent.getByRole('button', { name: '确认绑定' }).click();
    await page.evaluate(() => {
      window.completeBinding!({ saved: false });
      document.dispatchEvent(new CustomEvent('cds:account-link-state', {
        detail: { state: 'linked', linked: true, account: 'local-editor', notice: 'CDS 账号已绑定' },
      }));
    });
    await widget.locator('.cds-feedback[data-result="failed"]').waitFor({ timeout: 2000 });
    assert.doesNotMatch(await feedback.innerText(), /已保存/);
    await openAccount();
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('cds:account-link-state', {
      detail: { state: 'ineligible' },
    })));
    await quiet();
    assert.equal(await bind.isVisible(), false);
    await widget.getByText(/此项目账号不支持绑定/).waitFor();
    assert.equal(await consent.isVisible(), false);
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('cds:account-link-state', {
      detail: { state: 'hidden' },
    })));
    await bind.waitFor({ state: 'hidden' });
    await page.evaluate(() => window.widgetFixture.updateDelivery({ githubCommitSha: null, targetCommitSha: null }));
    await widget.waitFor({ state: 'detached' });
  }, false, 660, [], 4);

  await check('v13-linked-account-keeps-menu-accessible', async page => {
    await page.evaluate(() => {
      const avatar = document.createElement('button');
      avatar.setAttribute('aria-haspopup', 'menu');
      avatar.textContent = 'QA';
      avatar.style.cssText = 'position:fixed;left:19px;bottom:12px;width:30px;height:30px';
      document.body.append(avatar);
      window.widgetFixture.accountEnabled = window.widgetFixture.cdsSessionReady = true;
      const target = 'a'.repeat(40);
      window.widgetFixture.updateDelivery({ githubCommitSha: target, targetCommitSha: target });
    });
    const widget = page.locator('#cds-v13-widget');
    const avatar = page.getByRole('button', { name: 'QA' });
    await widget.locator('.cds-fold').waitFor();
    await settle(page);
    // MAP exposes its menu before the account probe finishes and while a binding is refreshed.
    await avatar.click({ timeout: 2000 });
    await page.evaluate(() => {
      document.dispatchEvent(new CustomEvent('cds:account-link-state', {
        detail: { state: 'reauth', linked: true, account: 'linked-editor' },
      }));
    });
    await widget.locator('.cds-account:not([hidden])').waitFor({ state: 'attached' });
    await settle(page);
    await avatar.click({ timeout: 2000 });
    await page.screenshot({ path: path.join(output, 'project-account-quiet.png'), animations: 'disabled' });
    assert.equal(await widget.locator('.cds-bar .cds-cta:visible,.cds-account-tip:visible').count(), 0);
    await widget.locator('.cds-fold').click();
    await widget.locator('.cds-account summary').click();
    assert.equal(await widget.locator('.cds-account p').innerText(), 'linked-editor · 已绑定');
    await widget.getByRole('button', { name: '验证后重新绑定' }).waitFor();
    await page.setViewportSize({ width: 390, height: 664 });
    await settle(page);
    const bounds = (await widget.locator('.cds-panel').boundingBox())!;
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390, '避让头像后面板不得超出屏幕');
    await widget.locator('.cds-fold').click();
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new CustomEvent('cds:account-link-state', { detail: { state: 'hidden' } }));
      window.widgetFixture.updateDelivery({ githubCommitSha: null, targetCommitSha: null });
    });
    await widget.waitFor({ state: 'detached' });
  }, false, 1280);
  await check('v13-delivery-with-previous-running-version', async page => {
    const target = 'b'.repeat(40);
    const update = (patch: Record<string, unknown>) => page.evaluate(patch => window.widgetFixture.updateDelivery(patch), patch);
    const runUrl = 'https://github.com/example/project/actions/runs/123';
    await update({ githubCommitSha: target, targetCommitSha: target, ciTargetSha: target, ciImageStatus: 'failed', ciWorkflowConclusion: 'failure', ciWorkflowRunUrl: runUrl,
      ciRunTiming: { targetSha: target, receivedAt: '2026-01-01T00:00:00Z' },
      previewDeployment: { id: 'fixture-run', commitSha: target, status: 'failed', phases: [] } });
    const widget = page.locator('#cds-v13-widget');
    await page.locator('#cds-v13-widget[data-cds-stage="build_failed"]').waitFor({ state: 'attached' });
    await widget.locator('.cds-open').click();
    const panel = widget.getByRole('dialog', { name: 'CDS 操纵面板' });
    assert.equal(await panel.locator('.cds-head').innerText(), '构建失败');
    assert.equal(await panel.locator('.cds-from').innerText(), 'aaaaaaa');
    assert.equal(await panel.locator('.cds-to').innerText(), 'bbbbbbb');
    assert.equal(await panel.getByRole('link', { name: '查看 GitHub 构建记录' }).getAttribute('href'), runUrl);
    assert.equal(await panel.getByRole('link', { name: '监控' }).getAttribute('href'),
      'https://cds.example.test/status/fixture-project?branchId=fixture-branch&branch=fixture%2Fmobile');
    await panel.getByRole('button', { name: '全部', exact: true }).click();
    assert.equal(await panel.getByRole('link', { name: '监控' }).getAttribute('href'), 'https://cds.example.test/status/fixture-project');
    await panel.getByText('服务日志', { exact: true }).click();
    await panel.getByText('部署记录回执', { exact: false }).waitFor();
    const logSource = panel.getByRole('combobox', { name: '日志来源' });
    await logSource.selectOption('service:service-1');
    await panel.getByText('第二个容器的日志', { exact: false }).waitFor();
    assert.equal(await panel.getByText('部署记录回执', { exact: false }).count(), 0);
    await page.screenshot({ path: path.join(output, 'ci-failure-running-previous-version.png') });
    await page.setViewportSize({ width: 680, height: 260 });
    for (const anchor of ['bottom', 'top']) {
      await widget.locator('.cds').evaluate((root: HTMLElement, side) => {
        root.dataset.v = side;
        root.style.top = side === 'top' ? '18px' : 'auto';
        root.style.bottom = side === 'bottom' ? '18px' : 'auto';
      }, anchor);
      await settle(page);
      const box = (await panel.boundingBox())!;
      assert.ok(box.y >= 0 && box.y + box.height <= 260, `面板应完整显示在 ${anchor} 锚点的视口内`);
      assert.ok(await panel.evaluate(el => el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === 'auto'));
    }
    const retry = { id: 'fixture-run', commitSha: target, status: 'starting', phases: [{ status: 'starting', at: '2026-01-01T00:01:00Z' }] };
    await update({ previewDeployment: retry });
    await page.locator('#cds-v13-widget[data-cds-stage="deploying"]').waitFor({ state: 'attached' });
    await page.evaluate(({ target, retry }) => {
      window.widgetFixture.runningSha = target;
      window.widgetFixture.updateDelivery({ previewDeployment: { ...retry, status: 'running' } });
    }, { target, retry });
    await page.locator('#cds-v13-widget[data-cds-stage="deployed"]').waitFor({ state: 'attached' });
    assert.equal(await panel.locator('.cds-from').innerText(), 'bbbbbbb');
    await update({ githubCommitSha: null, targetCommitSha: null, ciTargetSha: null, ciImageStatus: null, ciRunTiming: null, previewDeployment: null });
    await widget.waitFor({ state: 'detached' });
  }, false, 390, [], 4);
  await check('v13-missed-deployment-completion', async page => {
    const target = 'b'.repeat(40);
    await page.evaluate(target => {
      window.widgetFixture.runningSha = '';
      window.widgetFixture.updateDelivery({ githubCommitSha: target, targetCommitSha: target,
        ciTargetSha: target, ciImageStatus: 'ready',
        previewDeployment: { id: 'fixture-run', commitSha: target, status: 'verifying' } });
    }, target);
    const badge = page.locator('#cds-v13-widget .cds-status');
    await badge.filter({ hasText: '部署中' }).waitFor({ state: 'attached', timeout: 5000 });
    // The final event is missing. Only the branch GET can prove the reused images.
    await page.evaluate(commitSha => {
      window.widgetFixture.delivery.previewDeployment = {
        id: 'fixture-run', commitSha, status: 'running', servingVersionVerified: true,
      };
    }, target);
    await page.locator('#cds-v13-widget[data-cds-stage="deployed"]').waitFor({ state: 'attached', timeout: 18000 });
    assert.equal(await badge.textContent(), '新版本已上线');
    assert.equal(await page.locator('#cds-v13-widget .cds-from').textContent(), 'bbbbbbb');
    await page.evaluate(() => window.widgetFixture.updateDelivery({ githubCommitSha: null, targetCommitSha: null,
      ciTargetSha: null, ciImageStatus: null, previewDeployment: null }));
    await page.locator('#cds-v13-widget').waitFor({ state: 'detached' });
  });
  for (const width of [390, 1440]) await check(`hollow-ring-collapse-${width}`, async page => {
    await page.locator('button[data-action="toggle"]').click();
    const panel = page.getByRole('region', { name: 'CDS 操纵面板' });
    assert.equal(await panel.isVisible(), true);
    const action = width === 390 ? 'close-panel' : 'toggle';
    const motion = await page.evaluate((action) => {
      document.querySelector<HTMLButtonElement>(`#cds-widget button[data-action="${action}"]`)!.click();
      const ghost = document.querySelector<HTMLElement>('.cds-collapse-ghost');
      const target = document.querySelector('.cds-ring-outline');
      return {
        inert: ghost?.inert,
        shrinkFrames: (ghost?.getAnimations()[0]?.effect as KeyframeEffect | undefined)?.getKeyframes().length,
        ringAnimations: target?.getAnimations().length,
      };
    }, action);
    assert.deepEqual(motion, { inert: true, shrinkFrames: 2, ringAnimations: 1 });
    await page.locator('.cds-collapse-ghost').waitFor({ state: 'detached' });
    assert.equal(await panel.count(), 0);
    const ring = page.getByRole('button', { name: '展开 CDS 操纵面板' });
    const appearance = await ring.evaluate(button => {
      const rect = button.getBoundingClientRect();
      const outline = button.querySelector('.cds-ring-outline')!;
      return {
        width: rect.width, height: rect.height,
        outlineWidth: outline.getBoundingClientRect().width,
        fill: getComputedStyle(button).backgroundColor,
        outerFill: getComputedStyle(button.parentElement!).backgroundColor,
        outlineMask: getComputedStyle(outline, '::before').maskImage,
      };
    });
    assert.equal(appearance.width, 44);
    assert.equal(appearance.height, 44);
    assert.equal(appearance.outlineWidth, 28);
    assert.equal(appearance.fill, 'rgba(0, 0, 0, 0)');
    assert.equal(appearance.outerFill, 'rgba(0, 0, 0, 0)');
    assert.match(appearance.outlineMask, /radial-gradient.*(?:transparent|rgba\(0, 0, 0, 0\))/);
    await page.screenshot({ path: path.join(output, `hollow-ring-${width}.png`) });
    await ring.press('Enter');
    assert.equal(await panel.isVisible(), true);
  }, false, width, [], 4);
  await check('reduced-motion-ring', async page => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.locator('button[data-action="toggle"]').click();
    await page.locator('button[data-action="close-panel"]').click();
    const ring = page.getByRole('button', { name: '展开 CDS 操纵面板' });
    assert.equal(await page.locator('.cds-collapse-ghost').count(), 0);
    assert.equal(await ring.evaluate(button => button.getAnimations({ subtree: true }).length), 0);
    await ring.click();
    assert.equal(await page.getByRole('region', { name: 'CDS 操纵面板' }).isVisible(), true);
  });
  for (const semantic of ['status', 'alert', 'live']) await check(`dynamic-${semantic}`, async page => {
    await addFloat(page, semantic);
    const placed = await geometry(page);
    assert.equal(placed.overlap, false, '避让整张语义浮层后，也不能新遮挡页面主标题');
    assert.equal(placed.inside, true);
    assert.equal(placed.placement, 'clear');
    await page.screenshot({ path: path.join(output, `dynamic-${semantic}-present.png`) });
    await page.locator('#fixture-status').evaluate(el => el.remove());
    await settle(page);
    const removed = await geometry(page);
    assert.deepEqual([removed.x, removed.y], [placed.x, placed.y], '浮层消失不应无意义跳回');
  });
  await check('sticky-and-cta-resize', async page => {
    await page.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'fixture-cta'; button.textContent = '主操作';
      button.style.cssText = 'position:fixed;left:12px;top:12px;width:100px;height:44px';
      document.body.append(button);
    });
    await addFloat(page, 'status', 'sticky');
    assert.equal((await geometry(page)).overlap, false, '不能从浮层移到现存主按钮上');
    await page.setViewportSize({ width: 360, height: 600 });
    await settle(page);
    const resized = await geometry(page);
    assert.equal(resized.inside, true);
    assert.equal(resized.overlap, false);
    assert.equal(await page.locator('#fixture-cta').evaluate(el => {
      const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }), true, '主按钮仍能命中');
  });
  await check('sync-error-readable', async page => {
    for (const status of ['building', 'error', 'starting', 'running']) {
      await page.evaluate(status => window.widgetFixture.emit(status), status);
      await settle(page);
      const visible = await page.locator('.cds-sync-chip').evaluate(el => {
        const r = el.getBoundingClientRect(); return getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0;
      });
      assert.equal(visible, true, `${status} 的进度/失败文字不能被手机 CSS 裁掉`);
      assert.match(await page.locator('.cds-sync-chip').innerText(), status === 'error' ? /失败/ : status === 'running' ? /完成/ : /刷新/);
      assert.equal((await geometry(page)).inside, true, '状态条变化后仍留在可视区');
      await page.screenshot({ path: path.join(output, `sync-${status}.png`) });
    }
  });
  await check('status-cta-sync-safe-area', async page => {
    // 独立组合页的标题位于工具行下；前面的标题16px场景仍保持，不拿此布局替代它。
    await page.locator('h1').evaluate(el => { (el as HTMLElement).style.marginTop = '80px'; });
    await page.evaluate(() => {
      const button = document.createElement('button'); button.id = 'fixture-cta'; button.textContent = '主操作';
      button.style.cssText = 'position:fixed;left:12px;top:12px;width:100px;height:44px'; document.body.append(button);
    });
    await addFloat(page, 'status');
    await page.evaluate(() => window.widgetFixture.emit('building'));
    await settle(page);
    const measured = await geometry(page);
    assert.equal(measured.safe, true, '写入候选后真实 BCR 必须仍在12px安全区内');
    assert.equal(measured.overlap, false);
  });
  await check('rejected-real-position-restores-origin', async page => {
    await settle(page);
    await page.locator('#cds-widget').evaluate(el => { (el as HTMLElement).style.transform = 'translateX(100px)'; });
    const before = await geometry(page);
    assert.equal(before.safe, true);
    await page.evaluate(() => {
      const box = document.createElement('section'); box.id = 'fixture-status'; box.setAttribute('role', 'status');
      box.style.cssText = 'position:fixed;left:100px;right:0;top:0;bottom:0;z-index:70;background:#fff';
      box.textContent = '所有真实落位均不可用'; document.body.append(box);
    });
    await settle(page);
    const after = await geometry(page);
    assert.equal(after.placement, 'blocked');
    assert.deepEqual([after.x, after.y], [before.x, before.y], '真实落位拒绝不能留下被拒绝的候选位置');
  });
  for (const host of ['shell', 'body']) await check(`fixed-${host}-semantic-region`, async page => {
    await page.evaluate(host => {
      const shell = host === 'body' ? document.body : document.createElement('main');
      shell.style.cssText = 'position:fixed;inset:0';
      if (host !== 'body') document.body.append(shell);
      const box = document.createElement('section'); box.id = 'fixture-status'; box.setAttribute('role', 'status');
      box.style.cssText = 'position:absolute;left:8px;right:8px;bottom:80px;height:64px;background:#fff;z-index:70';
      box.textContent = '固定应用容器内的真实状态内容'; shell.append(box);
    }, host);
    await settle(page);
    assert.equal((await geometry(page)).placement, 'clear', '固定应用外壳不能冒充整屏语义浮层');
    assert.equal((await geometry(page)).overlap, false);
  });
  for (const width of [360, 390]) await check(`hosted-sync-controls-${width}`, async page => {
    for (const status of ['building', 'error', 'starting', 'running']) {
      await page.evaluate(status => window.widgetFixture.emit(status), status); await settle(page);
      const controls = await page.locator('.cds-badge-main').evaluate(row => [...row.querySelectorAll('button')].map(button => {
        const r = button.getBoundingClientRect(), badge = row.parentElement!.getBoundingClientRect();
        return { action: button.dataset.action, visible: r.width >= 44 && r.height >= 44 && r.left >= badge.left && r.right <= badge.right
          && r.top >= badge.top && r.bottom <= badge.bottom && button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) };
      }));
      assert.deepEqual(controls.map(control => control.action), ['toggle', 'dismiss']);
      assert.ok(controls.every(control => control.visible), `${status} 的真实托管徽标两按钮都必须可点击`);
      assert.equal(await page.locator('.cds-sync-chip').isVisible(), true);
      await page.screenshot({ path: path.join(output, `hosted-${width}-${status}.png`) });
    }
    await page.locator('button[data-action="toggle"]').click(); await settle(page);
    assert.equal(await page.locator('.cds-hosted-panel-note').isVisible(), true, '托管限制说明仍可经真实按钮打开查看');
  }, true, width);
  for (const hosted of [false, true]) for (const width of [360, 390]) await check(`tagged-${hosted ? 'hosted' : 'normal'}-sync-controls-${width}`, async page => {
    for (const status of ['building', 'error', 'starting', 'running']) {
      await page.evaluate(status => window.widgetFixture.emit(status), status); await settle(page);
      assert.equal(await page.locator('.cds-tag').count(), 8, '沿用真实 branches.tags 渲染，不删标签数据');
      const controls = await page.locator('.cds-badge-main').evaluate(row => [...row.querySelectorAll('button')].map(button => {
        const r = button.getBoundingClientRect(), badge = row.parentElement!.getBoundingClientRect();
        return { action: button.dataset.action, visible: r.width >= 44 && r.height >= 44 && r.left >= badge.left && r.right <= badge.right
          && r.top >= badge.top && r.bottom <= badge.bottom && button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) };
      }));
      assert.deepEqual(controls.map(control => control.action), ['toggle', 'dismiss']);
      assert.ok(controls.every(control => control.visible), `${status} 的带标签徽标仍须可展开、可关闭`);
      assert.equal(await page.locator('.cds-sync-chip').isVisible(), true);
    }
    await page.locator('button[data-action="toggle"]').click(); await settle(page);
    if (hosted) assert.equal(await page.locator('.cds-hosted-panel-note').isVisible(), true);
  }, hosted, width, ['开发', '测试', '验收', '手机', '构建', '回归', '待合并', '功能修复']);
  await check('native-nonzero-safe-area', async page => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 40, left: 20, right: 30, bottom: 34 } });
    await addFloat(page, 'status');
    assert.equal(await page.locator('#cds-widget').evaluate(el => parseFloat(getComputedStyle(el).getPropertyValue('--cds-safe-bottom'))), 34, '原生env在当前Chromium计算后须为真实像素');
    const bounds = await page.locator('#cds-widget').evaluate(el => {
      const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    });
    assert.ok(bounds.left >= 32 && bounds.top >= 52 && bounds.right <= 348 && bounds.bottom <= 618,
      `非零原生env安全区必须真的生效：${JSON.stringify(bounds)}`);
    assert.equal((await geometry(page)).placement, 'clear');
  });
  for (const hosted of [false, true]) await check(`top-relocated-panel-safe-area-${hosted}`, async page => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 40, bottom: 34 } });
    await addFloat(page, 'status');
    await page.locator('#fixture-status').evaluate(el => { (el as HTMLElement).style.cssText = 'position:fixed;left:0;right:0;top:160px;bottom:0;background:#fff;z-index:70'; });
    await settle(page);
    assert.equal((await geometry(page)).placement, 'clear');
    assert.ok((await geometry(page)).y >= 52 && (await geometry(page)).y < 160, '真实底部浮层应先把徽标移到顶部安全槽');
    await page.locator('button[data-action="toggle"]').click(); await settle(page);
    const bounds = await page.locator('#cds-widget').evaluate(el => {
      const root = el.getBoundingClientRect(), close = el.querySelector('button[data-action="close-panel"]')!.getBoundingClientRect();
      return { top: root.top, bottom: root.bottom, closeTop: close.top, closeBottom: close.bottom };
    });
    assert.ok(bounds.top >= 52 && bounds.bottom <= 618 && bounds.closeTop >= 52 && bounds.closeBottom <= 618,
      `由顶部槽展开后，面板和关闭按钮仍须在实际上下安全区内：${JSON.stringify(bounds)}`);
    await page.locator('button[data-action="close-panel"]').click(); await settle(page);
  }, hosted);
  for (const hosted of [false, true]) for (const resize of [false, true, 'native'] as const) await check(`filled-panel-safe-band-${hosted}-${resize}`, async page => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 40, bottom: 34 } });
    if (hosted && resize === 'native') {
      await page.evaluate(() => window.widgetFixture.emit('building')); await settle(page);
      const beforeDrag = await geometry(page), badge = (await page.locator('.cds-badge').boundingBox())!;
      await page.mouse.move(badge.x + 8, badge.y + badge.height - 4); await page.mouse.down();
      await page.mouse.move(badge.x + 8, badge.y + badge.height - 28, { steps: 3 }); await page.mouse.up(); await settle(page);
      assert.ok((await geometry(page)).y < beforeDrag.y, '先实际拖动徽标，不能拿默认位置冒手动位置');
    }
    const collapsed = await geometry(page);
    // native用真实视觉视口；另四场景只替换高度合同输入，不冒真实键盘。
    if (!resize) await page.evaluate(() => Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 400 }));
    await page.locator('button[data-action="toggle"]').click(); await settle(page);
    await page.locator('details[data-panel-fold="'+(hosted?'logs':'deployment')+'"]>summary').click();
    if (resize === true) await page.evaluate(() => {
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 400 });
      window.visualViewport!.dispatchEvent(new Event('resize'));
    });
    await settle(page);
    const bounds = await page.locator('#cds-widget').evaluate((el, native) => {
      const root = el.getBoundingClientRect(), close = el.querySelector('button[data-action="close-panel"]')!.getBoundingClientRect();
      const panel = el.querySelector<HTMLElement>('.cds-panel')!, hit = document.elementFromPoint(close.x + close.width / 2, close.y + close.height / 2);
      return { top: root.top, bottom: root.bottom, closeTop: close.top, closeBottom: close.bottom,
        closeHit: !!hit && el.querySelector('button[data-action="close-panel"]')!.contains(hit), scrollable: panel.scrollHeight > panel.clientHeight,
        layoutHeight: innerHeight, visualHeight: visualViewport!.height, syntheticVisualBand: !native };
    }, resize === 'native');
    writeFileSync(path.join(output, `filled-panel-${hosted}-${resize}.json`), JSON.stringify(bounds, null, 2));
    await page.screenshot({ path: path.join(output, `filled-panel-${hosted}-${resize}-expanded.png`) });
    const bottom = resize === 'native' ? 618 : 354;
    assert.ok(bounds.top >= 52 && bounds.bottom <= bottom && bounds.closeTop >= 52 && bounds.closeBottom <= bottom && bounds.closeHit,
      `填满服务的面板须留在视觉安全区，关闭入口可命中：${JSON.stringify(bounds)}`);
    assert.equal(bounds.scrollable, true, '缩小面板后实际内容仍可滚动，不删服务内容');
    await page.locator(hosted && resize === 'native' ? 'button[data-action="toggle"]' : 'button[data-action="close-panel"]').click(); await settle(page);
    if (resize === 'native') { const closed = await geometry(page); assert.deepEqual([closed.x, closed.y], [collapsed.x, collapsed.y], '原生视口下收起后须恢复原徽标落位'); }
  }, hosted, 390, [], 8);
  for (const hosted of [false, true]) await check(`rotate-expanded-origin-${hosted}`, async page => {
    await page.locator('button[data-action="toggle"]').click(); await page.setViewportSize({ width: 844, height: 390 }); await settle(page);
    await page.locator('button[data-action="close-panel"]').click(); await settle(page);
    assert.deepEqual(await page.locator('#cds-widget').evaluate(el => ({ left: (el as HTMLElement).style.left, bottom: (el as HTMLElement).style.bottom })), { left: '352px', bottom: '12px' }, '屏幕旋转后收起须保留当前桌面默认落位');
  }, hosted);
  await check('dismiss-removes-expanded-viewport-listeners', async page => {
    await page.locator('button[data-action="toggle"]').click(); await settle(page);
  }, false, 390, [], 8, async page => {
    await page.evaluate(() => {
      const root = document.querySelector('#cds-widget')!, original = window.getComputedStyle;
      window.widgetFixture.detachedReads = 0;
      window.getComputedStyle = (el, pseudo) => { if (el === root && !root.isConnected) window.widgetFixture.detachedReads!++; return original.call(window, el, pseudo); };
    });
    await page.screenshot({ path: path.join(output, 'before-dismiss-expanded.png') });
    await page.locator('button[data-action="dismiss"]').click();
    await page.evaluate(() => { visualViewport!.dispatchEvent(new Event('resize')); visualViewport!.dispatchEvent(new Event('scroll')); }); await settle(page);
    assert.equal(await page.locator('#cds-widget').count(), 0);
    assert.equal(await page.evaluate(() => window.widgetFixture.detachedReads), 0, '实际移除后视觉视口事件不得再访问旧根节点');
  });
  for (const kind of ['handshake', 'navigate'] as const) for (const status of ['running', 'building', 'error']) await check(`owned-${kind}-${status}-panel-stays-with-badge`, async page => {
    if (status !== 'running') await page.evaluate(status => window.widgetFixture.emit(status), status);
    await settle(page); const before = await geometry(page);
    await page.evaluate(kind => window.widgetFixture.showOwnedPanel!(kind), kind); await settle(page);
    const panel = page.locator(kind === 'handshake' ? '#cds-handshake-request' : '#cds-nav-request');
    assert.equal(await panel.isVisible(), true); assert.equal(await panel.locator('button').count(), 2);
    const after = await geometry(page);
    writeFileSync(path.join(output, `owned-${kind}-${status}.json`), JSON.stringify({ before, after }, null, 2));
    await page.screenshot({ path: path.join(output, `owned-${kind}-${status}.png`) });
    assert.deepEqual([after.x, after.y], [before.x, before.y], '不能把自己的实际确认面板按钮当成业务障碍而移动徽标');
    await panel.evaluate(el => el.remove()); await settle(page);
  });
  await check('no-safe-slot', async page => {
    await addFloat(page, 'alert');
    await page.locator('#fixture-status').evaluate(el => { (el as HTMLElement).style.cssText = 'position:fixed;inset:0;background:#fff;z-index:70'; });
    await settle(page);
    const blocked = await geometry(page);
    assert.equal(blocked.placement, 'blocked', '所有候选被占时不能宣称已避让');
    assert.equal(blocked.visible, true, '不能删除或隐藏入口');
  });
  await check('no-unneeded-move', async page => {
    const before = await geometry(page);
    await page.evaluate(() => {
      const content = document.createElement('div');
      content.innerHTML = '<span role="status">正常流内容</span><span role="alert" style="display:none;position:fixed;inset:0">隐藏状态</span><button style="position:fixed;right:12px;top:12px;width:80px;height:44px">另一主操作</button>';
      document.body.append(content);
    });
    await settle(page);
    const after = await geometry(page);
    assert.deepEqual([after.x, after.y], [before.x, before.y]);
    assert.equal(after.visible, true);
  });
  await check('fixed-header-title-rail-recovery', async page => {
    await page.evaluate(() => {
      document.querySelector('h1')!.setAttribute('hidden', '');
      const root = document.querySelector<HTMLElement>('#cds-widget')!;
      root.style.left = '173px';
      root.style.bottom = '608px';
      const header = document.createElement('header');
      header.id = 'fixture-header';
      header.style.cssText = 'position:fixed;left:0;right:0;top:0;height:48px;background:#fff;z-index:70';
      header.innerHTML = '<button style="position:absolute;left:12px;top:2px;width:44px;height:44px">菜单</button><div style="text-align:center;font:20px sans-serif;line-height:48px">业务标题</div><button style="position:absolute;right:12px;top:2px;width:44px;height:44px">通知</button>';
      document.body.append(header);
    });
    await settle(page);
    const measured = await geometry(page);
    assert.equal(measured.overlap, false, '固定页头中的非 h1 标题不能被徽标覆盖');
    assert.equal(measured.placement, 'clear');
    assert.notEqual(measured.y, 12, '顶部正中受阻后必须继续搜索两侧安全轨');
  });
} finally {
  await browser.close();
  writeFileSync(path.join(output, 'report.json'), JSON.stringify({ provenance: 'deterministic-fixture', scriptSha256, externalRequests, pageErrors, results }, null, 2));
}
console.log(JSON.stringify({ provenance: 'deterministic-fixture', output, scriptSha256, externalRequests: externalRequests.length, pageErrors, results }, null, 2));
assert.deepEqual(externalRequests, [], '禁止任何外部业务请求');
assert.deepEqual(pageErrors, [], '生产 IIFE 不得抛页面异常');
assert.equal(results.filter(result => result.status === 'FAIL').length, 0, '徽标布局回归失败');
