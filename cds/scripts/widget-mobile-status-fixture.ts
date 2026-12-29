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
    widgetFixture: { calls: string[]; unknown: string[]; status: string; accountEnabled?: boolean; cdsSessionReady?: boolean; switchAccount?: boolean; runningSha: string; delivery: Record<string, unknown>; updateDelivery: (patch: Record<string, unknown>) => void; emit: (status: string) => void; showOwnedPanel?: (kind: 'handshake' | 'navigate') => void; };
  }
}

const output = process.env.CDS_WIDGET_FIXTURE_OUTPUT || mkdtempSync(path.join(tmpdir(), 'cds-widget-mobile-'));
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'], executablePath: process.env.CDS_CHROMIUM_PATH || undefined });
const results: { name: string; status: string; detail?: string; geometry?: Record<string, unknown> }[] = [];
const externalRequests: string[] = [];
const speedSamples: unknown[] = [];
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
  // V13 在页面隐藏或打开 8 秒后上报。只在夹具内接收这个精确的同源端点，绝不转发到网络。
  await page.route(new URL('/_cds/speed', fixtureLoginUrl).href, route => {
    const request = route.request();
    const body = request.postDataBuffer();
    if (request.method() !== 'POST' || !body || body.length > 2048) return route.fallback();
    try {
      const sample = JSON.parse(body.toString());
      assert.deepEqual(Object.keys(sample).sort(), ['kb', 'ms', 'path', 'reqs', 'ttfb']);
      assert.equal(sample.path, firstLogin ? '/login' : '/');
      for (const field of ['kb', 'ms', 'reqs', 'ttfb']) {
        assert(Number.isSafeInteger(sample[field]) && sample[field] >= 0);
      }
      assert(sample.reqs >= 1);
      speedSamples.push(sample);
    } catch {
      return route.fallback();
    }
    return route.fulfill({ status: 204 });
  });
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
  // The very first paint is already V13, including on a slow branch read.
  const bootCheck = 'render();document.body.dataset.firstV13=String(!!document.querySelector("#cds-v13-widget")?.shadowRoot?.querySelector(".cds-fold"));';
  await page.addScriptTag({ content: content.slice(0, close) + hooks + bootCheck + content.slice(close) });
  assert.equal(await page.locator('body').getAttribute('data-first-v13'), 'true');
  await page.locator('#cds-v13-widget[data-cds-connection="connected"] .cds-fold').waitFor({ timeout: 3000 });
  return page;
}

async function settle(page: Page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function settleEntry(page: Page) {
  // V13 keeps its shape transitions under reduced motion. Two frames can
  // still catch the keycap mid-transition, especially during a resize.
  await settle(page);
  await page.locator('#cds-v13-widget .cds-entry').evaluate(async entry => {
    await Promise.allSettled(entry.getAnimations({ subtree: true })
      .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
      .map(animation => animation.finished));
  });
  await settle(page);
}

async function addFloat(page: Page, semantic: string, position = 'fixed') {
  await page.evaluate(({ semantic, position }) => {
    const box = document.createElement('section');
    box.id = 'fixture-status';
    box.style.cssText = `position:${position};left:8px;bottom:0;top:${position === 'sticky' ? '532px' : 'auto'};width:calc(100vw - 16px);height:64px;background:#fff;border:1px solid #222;z-index:70`;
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
    const host = document.querySelector('#cds-v13-widget')!;
    const shadow = host.shadowRoot!;
    const button = shadow.querySelector('.cds-fold')!;
    const rect = button.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    // The callback is serialized into Chromium. A named local arrow would
    // capture tsx's module-scoped __name helper, which the page cannot use.
    const [visible, ...edges] = [[x, y], [x - 21, y], [x + 21, y], [x, y - 21], [x, y + 21]]
      .map(([px, py]) => document.elementFromPoint(px, py) === host && button.contains(shadow.elementFromPoint(px, py)));
    const overlap = [...document.querySelectorAll('#fixture-status, #fixture-cta, #fixture-header, h1')].some(el => {
      const other = el.getBoundingClientRect();
      return rect.left < other.right && rect.right > other.left && rect.top < other.bottom && rect.bottom > other.top;
    });
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, overlap,
      inside: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
      touch: edges.every(Boolean), visible };
  });
}

async function expectStatusOnly(page: Page) {
  const widget = page.locator('#cds-v13-widget[data-cds-stage="status"][data-cds-connection="connected"]');
  await widget.locator('.cds-fold').waitFor({ state: 'visible', timeout: 4000 });
  assert.equal(await widget.locator('.cds-head').textContent(), '运行中');
  assert.equal(await widget.locator('.cds-account-tip').isVisible(), false);
}

async function check(name: string, run: (page: Page) => Promise<void>, hosted = false, width = 390, tags: string[] = [], profileCount = 0, finish?: (page: Page) => Promise<void>, firstLogin = false) {
  const page = await fixture(hosted, width, tags, profileCount, firstLogin);
  try {
    await run(page);
    assert.deepEqual(await page.evaluate(() => window.widgetFixture.unknown), []);
    assert.equal(await page.locator('button[data-action="site-sign-in"], button[data-action="site-switch"]').count(), 0);
    assert.equal(await page.locator('#cds-v13-widget').count(), 1);
    assert.equal(await page.locator('.cds-badge-main,.cds-login-button,.cds-ring-button').count(), 0);
    if (firstLogin) {
      results.push({ name, status: 'PASS' });
    } else {
      const measured = await geometry(page);
      assert.equal(measured.inside, true, 'V13 入口保持在可视区内');
      assert.equal(measured.visible, true, '保留可见、可命中的徽标入口');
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
  for (const width of [375, 1280]) await check('v13-zero-layout-' + width, async page => {
    // A display:contents outer wrapper alone still leaks the shadow host into a flex/grid layout.
    const body = page.locator('body');
    await body.evaluate(el => {
      el.style.cssText = 'margin:0;display:grid;height:100dvh;grid-auto-rows:1fr;gap:24px';
      el.querySelector('h1')!.style.margin = '0';
    });
    const surface = page.locator('h1');
    assert.equal((await surface.boundingBox())!.height, 664, '挂件不能占用宿主网格的一行');
    const anchor = await geometry(page);
    await body.evaluate(el => {
      const dock = document.createElement('div');
      dock.id = 'composer';
      dock.style.cssText = 'position:fixed;bottom:0;left:0;right:0;padding:10px;display:grid;gap:6px';
      dock.innerHTML = '<div><button>插入</button></div><textarea style="box-sizing:border-box;height:48px"></textarea><small>输入提示</small>';
      el.append(dock);
    });
    const composer = page.locator('#composer');
    const input = composer.locator('textarea');
    const checkDock = async () => {
      await settle(page);
      const badge = await geometry(page);
      const box = (await input.boundingBox())!;
      assert.deepEqual([box.x, box.width], [10, width - 20]);
      assert.ok(badge.y + badge.height + 6 <= (await composer.boundingBox())!.y, '连同工具、提示一起避让');
    };
    await checkDock();
    await composer.getByRole('button').click();
    await input.fill('草稿');
    await input.evaluate(el => { el.style.height = '94px'; });
    await checkDock();
    await composer.evaluate(el => { el.hidden = true; el.style.display = 'none'; });
    const bar = page.locator('#cds-v13-widget .cds-bar');
    await settle(page);
    await bar.evaluate(async el => { await Promise.allSettled(el.getAnimations().map(a => a.finished)); });
    const back = await geometry(page);
    assert.deepEqual([back.x, back.y], [anchor.x, anchor.y], '收起后回到原位');
    await composer.evaluate(el => { el.hidden = false; el.style.display = 'grid'; });
    await checkDock();
    assert.equal(await input.inputValue(), '草稿');
    assert.equal(await page.evaluate(() => localStorage.getItem('cds-pos')), null);
  }, false, width);
  await check('v13-pager-above-bottom-nav', async page => {
    await page.evaluate(() => {
      const pane = document.createElement('main');
      pane.style.cssText = 'position:fixed;inset:0 8px 82px;display:flex;flex-direction:column;justify-content:flex-end';
      pane.innerHTML = '<div style="height:45px;display:flex;align-items:center;justify-content:space-between"><span>第 1 页</span><button>下一页</button></div>';
      const nav = document.createElement('nav');
      nav.style.cssText = 'position:fixed;inset:auto 0 0;height:65px';
      document.body.append(pane, nav);
    });
    await settle(page);
    const badge = await geometry(page);
    const pager = (await page.locator('main > div').boundingBox())!;
    assert.ok(badge.y + badge.height + 6 <= pager.y, '星球避开底部导航后也不能挡住分页文字');
    await page.getByRole('button', { name: '下一页' }).click();
    await page.locator('main').evaluate(el => {
      const list = document.createElement('div');
      list.style.cssText = 'position:absolute;inset:0 0 45px;overflow:auto';
      list.innerHTML = '<button style="display:block;width:100%;height:96px">记录</button>'.repeat(8);
      el.prepend(list);
      const header = document.createElement('header');
      header.style.cssText = 'position:fixed;inset:0 0 auto;height:48px';
      header.innerHTML = '<button>返回</button>';
      document.body.append(header);
    });
    await settle(page);
    const full = await geometry(page);
    assert.ok(full.y >= 48 && full.y + full.height + 6 <= pager.y, '整屏是卡片时也要保留导航与分页');
    await page.getByRole('button', { name: '记录' }).nth(4).click();
    await page.getByRole('button', { name: '下一页' }).click();
  });
  await check('v13-stacked-docks-and-reduced-motion', async page => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const anchor = await geometry(page);
    await page.evaluate(() => {
      for (const offset of [0, 160, 320]) {
        const dock = document.createElement('footer');
        dock.style.cssText = 'position:fixed;bottom:' + offset + 'px;left:0;right:0;height:160px';
        dock.innerHTML = '<button>操作</button>';
        document.body.append(dock);
      }
    });
    await settle(page);
    const clear = await geometry(page);
    assert.ok(clear.y + clear.height <= 178, '多个操作区相邻时，避让后不能再压住第二个操作区');
    const widget = page.locator('#cds-v13-widget');
    await widget.locator('.cds-fold').press('Enter');
    await widget.locator('.cds.open').waitFor({ state: 'attached' });
    await settleEntry(page);
    const panel = (await widget.locator('.cds-panel').boundingBox())!;
    assert.ok(panel.height > 200 && panel.y + panel.height <= 664, '让到上方后面板仍有展开空间');
    await widget.locator('.cds-fold').press('Enter');
    await settleEntry(page);
    await page.locator('footer').evaluateAll(nodes => nodes.forEach(node => node.remove()));
    await settle(page);
    assert.equal(await widget.locator('.cds-bar').evaluate(el => el.getAnimations().length), 0);
    const back = await geometry(page);
    assert.deepEqual([back.x, back.y, back.width, back.height], [anchor.x, anchor.y, anchor.width, anchor.height]);
  });
  await check('v13-dragged-anchor-avoids-toolbar', async page => {
    const start = await geometry(page);
    await page.mouse.move(start.x + 16, start.y + 16);
    await page.mouse.down();
    await page.mouse.move(350, 604, { steps: 8 });
    await page.mouse.up();
    await settle(page);
    const anchor = await geometry(page);
    assert.ok(anchor.x > 300);
    const saved = await page.evaluate(() => localStorage.getItem('cds-pos'));
    await page.evaluate(() => {
      const row = document.createElement('div');
      row.setAttribute('role', 'toolbar');
      row.style.cssText = 'position:fixed;bottom:0;left:0;right:0;height:100px;';
      row.innerHTML = '<button>下一页</button>';
      document.body.append(row);
    });
    await settle(page);
    const clear = await geometry(page);
    assert.ok(clear.y + clear.height <= 558);
    await page.getByRole('toolbar').evaluate(el => el.remove());
    await settle(page);
    await page.locator('#cds-v13-widget .cds-bar').evaluate(async el => { await Promise.allSettled(el.getAnimations().map(a => a.finished)); });
    const back = await geometry(page);
    assert.deepEqual([back.x, back.y], [anchor.x, anchor.y]);
    assert.equal(await page.evaluate(() => localStorage.getItem('cds-pos')), saved);
  });
  for (const width of [390, 1440]) await check(`preview-panel-summary-${width}`, async page => {
    const widget = page.locator('#cds-v13-widget');
    const fold = widget.locator('.cds-fold');
    if (width <= 640) assert.ok((await geometry(page)).touch, '手机收起状态保留 44px 触控区域');
    await fold.click();
    const panel = widget.getByRole('dialog', { name: 'CDS 操纵面板' });
    assert.equal(await panel.locator('.cds-head').innerText(), '运行中');
    assert.equal(await panel.locator('.cds-rail').isVisible(), false);
    assert.equal(await panel.locator('.cds-monitor').getAttribute('href'),
      'https://cds.example.test/status/fixture-project?branchId=fixture-branch&branch=fixture%2Fmobile');
    assert.equal(await panel.locator('.cds-report').getAttribute('href'),
      'https://cds.example.test/reports?project=fixture-project&branchId=fixture-branch&branch=fixture%2Fmobile');
    await panel.getByText('服务日志', { exact: true }).click();
    await panel.getByText('当前路由 <root>', { exact: false }).waitFor();
    await panel.getByText('手动部署', { exact: true }).click();
    assert.equal(await panel.locator('[data-act="redeploy"]').isVisible(), true);
    await fold.click();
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
    await expectStatusOnly(page);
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
    await expectStatusOnly(page);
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
    await expectStatusOnly(page);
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
    await expectStatusOnly(page);
  }, false, 390, [], 4);
  await check('v13-maintenance-queue-resumes', async page => {
    const target = 'b'.repeat(40);
    const widget = page.locator('#cds-v13-widget');
    const badge = widget.locator('.cds-status');
    await page.evaluate(commitSha => window.widgetFixture.updateDelivery({
      githubCommitSha: commitSha, targetCommitSha: commitSha, ciTargetSha: commitSha, ciImageStatus: 'ready',
      lastDeployDispatchCommitSha: commitSha, lastDeployDispatchStatus: 'queued',
    }), target);
    await badge.filter({ hasText: '部署排队中' }).waitFor({ state: 'attached', timeout: 5000 });
    await widget.locator('.cds-open').click();
    await widget.locator('.cds-sub').filter({ hasText: 'CDS 自更新中' }).waitFor();
    await widget.locator('.cds-seg [data-all="1"]').click();
    assert.match(await widget.locator('.cds-sub').innerText(), /自动继续/);
    assert.equal(await widget.locator('[data-act="redeploy"]').isDisabled(), true);
    await widget.locator('.cds-seg [data-all=""]').click();
    assert.match(await widget.locator('.cds-msg').innerText(), /无需重复部署/);
    assert.equal(await widget.getByText('部署失败', { exact: true }).count(), 0);
    await settleEntry(page);
    await page.screenshot({ path: path.join(output, 'queue.png') });
    await page.evaluate(commitSha => window.widgetFixture.updateDelivery({ lastDeployDispatchStatus: 'accepted',
      previewDeployment: { id: 'fixture-run', commitSha, status: 'starting' } }), target);
    await badge.filter({ hasText: '部署中' }).waitFor({ state: 'attached', timeout: 5000 });
    await page.evaluate(commitSha => {
      window.widgetFixture.runningSha = commitSha;
      window.widgetFixture.updateDelivery({ previewDeployment: { id: 'fixture-run', commitSha, status: 'running' } });
    }, target);
    await widget.locator('.cds-status').filter({ hasText: '新版本已上线' }).waitFor({ state: 'attached', timeout: 5000 });
    assert.equal(await widget.locator('[data-act="redeploy"]').isEnabled(), true);
    assert.equal(await page.evaluate(() => window.widgetFixture.calls.some(url => url.endsWith('/deploy'))), false);
  }, false, 390);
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
    await page.locator('#cds-v13-widget[data-cds-stage="status"]').waitFor({ state: 'attached' });
    assert.equal(await badge.textContent(), '运行中');
  });
  for (const width of [360, 390, 1440]) for (const hosted of [false, true]) {
    await check(`v13-fold-${hosted}-${width}`, async page => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const widget = page.locator('#cds-v13-widget');
      await settleEntry(page);
      const before = await geometry(page);
      if (width <= 640) assert.equal(before.touch, true);
      const fold = widget.locator('.cds-fold');
      await fold.press('Enter');
      const panel = widget.locator('.cds-panel');
      await widget.locator('.cds.open').waitFor({ state: 'attached' });
      assert.equal(await panel.getByText('手动部署').isVisible(), !hosted);
      assert.equal(await panel.getByText('服务日志').isVisible(), true);
      if (hosted) assert.equal(await panel.getByText(/部署 .*已禁用/).isVisible(), true);
      await page.setViewportSize({ width, height: 360 });
      await settleEntry(page);
      const bounds = (await panel.boundingBox())!;
      assert.ok(bounds.y >= 0 && bounds.x >= 0 && bounds.x + bounds.width <= width + 1,
        '展开面板应在视口内 ' + JSON.stringify(bounds));
      await page.setViewportSize({ width, height: 664 });
      await fold.press('Enter');
      await page.waitForFunction(() => !document.querySelector('#cds-v13-widget')?.shadowRoot?.querySelector('.cds.x'));
      await settleEntry(page);
      assert.equal(await fold.evaluate(el => getComputedStyle(el).animationName), 'none');
      const after = await geometry(page);
      assert.ok(Math.abs(before.x - after.x) < 1 && Math.abs(before.y - after.y) < 1,
        '收起后应回到原位 ' + JSON.stringify({ before, after }));
    }, hosted, width, ['开发', '构建', '回归'], 4);
  }

  for (const semantic of ['status', 'alert', 'live']) for (const position of ['fixed', 'sticky']) {
    await check(`v13-${position}-${semantic}`, async page => {
      await addFloat(page, semantic, position);
      assert.equal((await geometry(page)).overlap, false);
      await page.locator('#fixture-status').evaluate(el => el.remove());
      await settle(page);
      assert.equal((await geometry(page)).inside, true);
    });
  }
  for (const tag of ['main', 'div', 'body']) await check('v13-fixed-' + tag + '-status', async page => {
    await page.evaluate(tag => {
      const shell = tag === 'body' ? document.body : document.body.appendChild(document.createElement(tag));
      shell.style.cssText = 'position:fixed;inset:0;margin:0;';
      const notice = document.createElement('section');
      notice.id = 'fixture-status';
      notice.setAttribute('role', 'status');
      notice.style.cssText = 'position:absolute;left:8px;right:8px;bottom:0;height:72px;';
      notice.textContent = '业务状态';
      shell.append(notice);
    }, tag);
    await settle(page);
    const measured = await geometry(page);
    assert.equal(measured.overlap, false);
    assert.equal(measured.inside, true);
  });
  for (const role of ['main', 'application']) await check('v13-partial-' + role + '-status', async page => {
    await page.evaluate(role => {
      const panel = document.createElement('div');
      panel.setAttribute('role', role);
      panel.id = 'fixture-status';
      panel.style.cssText = 'position:fixed;bottom:0;left:0;right:0;height:96px;';
      panel.innerHTML = '<span role="status" style="float:right">等待确认</span>';
      document.body.append(panel);
    }, role);
    await settle(page);
    assert.equal((await geometry(page)).overlap, false);
  });
  await check('v13-native-safe-area', async page => {
    const session = await page.context().newCDPSession(page);
    await session.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 34 } });
    await settle(page);
    const measured = await geometry(page);
    assert.ok(measured.y + measured.height <= 664 - 34);
  });
  await check('v13-untracked-status', async page => {
    for (const [state, label] of [['building', '构建中'], ['starting', '启动中'], ['error', '运行异常'], ['running', '运行中']]) {
      await page.evaluate(value => window.widgetFixture.emit(value), state);
      await page.locator('#cds-v13-widget .cds-head').filter({ hasText: label }).waitFor({ state: 'attached', timeout: 2500 });
      assert.equal(await page.locator('#cds-v13-widget .cds-fold').isVisible(), true);
    }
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
  await check('v13-obstructed-viewport', async page => {
    await addFloat(page, 'alert');
    await page.locator('#fixture-status').evaluate(el => { el.style.height = '100vh'; });
    await settle(page);
    assert.equal((await geometry(page)).inside, true);
  });
} finally {
  await browser.close();
  writeFileSync(path.join(output, 'report.json'), JSON.stringify({ provenance: 'deterministic-fixture', scriptSha256, speedSamples, externalRequests, pageErrors, results }, null, 2));
}
console.log(JSON.stringify({ provenance: 'deterministic-fixture', output, scriptSha256, externalRequests: externalRequests.length, pageErrors, results }, null, 2));
assert.deepEqual(externalRequests, [], '禁止任何外部业务请求');
assert.deepEqual(pageErrors, [], '生产 IIFE 不得抛页面异常');
assert.equal(results.filter(result => result.status === 'FAIL').length, 0, '徽标布局回归失败');
