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

async function mountWidget(page: Page, requests: string[] = [],
  status: object = { enabled: false, setup: { mode: 'portal', url: 'https://primary.example.test' } },
  failDiscovery = false) {
  const sha = 'c'.repeat(40);
  const branch = { id: 'example-main', branch: 'main', projectId: 'example', status: 'running',
    githubCommitSha: sha, targetCommitSha: sha, runningCommitSha: sha };
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/' || path === '/login') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><main data-cds-authenticated="false"></main>' });
    if (path === '/_cds/api/branches') return route.fulfill({ json: { consoleOrigin: 'https://cds.example.test', branches: [branch] } });
    if (path === '/_cds/api/build-profiles') return route.fulfill({ json: { profiles: [{ projectId: 'example', id: 'api', name: 'API' }] } });
    if (path === '/_cds/api/hosted-sso/panel/status') {
      requests.push(route.request().method());
      if (failDiscovery && requests.length === 1) return route.fulfill({ status: 503 });
      return route.fulfill({ json: status });
    }
    return route.abort();
  });
  await page.goto(failDiscovery ? 'https://gateway.example.test/login' : 'https://gateway.example.test/');
  await page.addScriptTag({ content: 'window.EventSource=class extends EventTarget { close(){} };' });
  await page.addScriptTag({ content: buildWidgetScript(branch.id, 'main', sha)
    .replace(/^\s*<script data-cds-widget>/, '').replace(/<\/script>\s*$/, '') });
  const widget = page.locator('#cds-v13-widget');
  await widget.locator('.cds-setup:not([hidden])').waitFor({ state: 'attached', timeout: 6000 });
  return widget;
}

describe('预览浮窗的登录接入引导', () => {
  it('分支拒绝、失联、缺少版本和恢复只挂载一个 V13，拒绝时不开放登录和部署', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 700 } });
    const errors: string[] = [], writes: string[] = [];
    const sha = 'a'.repeat(40);
    const branch = { id: 'example-main', projectId: 'example', branch: 'main', status: 'running' };
    let status = 403;
    try {
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        const req = route.request();
        const path = new URL(req.url()).pathname;
        if (req.method() !== 'GET') writes.push(path);
        if (path === '/login') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><main></main>' });
        if (path === '/_cds/api/branches') {
          if (status >= 400) return route.fulfill({ status });
          const version = status === 200 ? { runningCommitSha: sha, githubCommitSha: sha, targetCommitSha: sha } : {};
          return route.fulfill({ json: { branches: [{ ...branch, ...version }] } });
        }
        if (path === '/_cds/api/build-profiles') return route.fulfill({ json: { profiles: [] } });
        return route.fulfill({ json: { enabled: false } });
      });
      await page.goto('https://gateway.example.test/login');
      await page.addScriptTag({ content: `
        window.EventSource=class extends EventTarget { close(){} };
        HTMLCanvasElement.prototype.getContext=()=>null;
      ` });
      const script = buildWidgetScript(branch.id, 'main', sha)
        .replace(/^\s*<script data-cds-widget>/, '').replace(/<\/script>\s*$/, '');
      await page.addScriptTag({ content: script });
      const widget = page.locator('#cds-v13-widget');
      const fold = widget.locator('.cds-fold');
      const loaded = await widget.elementHandle();
      await page.locator('[data-cds-connection="forbidden"] .cds-fold').waitFor();
      expect(await fold.getAttribute('aria-label')).toContain('无权读取状态');
      expect(await fold.evaluate(el => getComputedStyle(el).backgroundImage.startsWith('url('))).toBe(true);
      await fold.click();
      expect(await widget.locator('.cds-head').textContent()).toBe('无权读取状态');
      expect(await widget.locator('.cds-login').isVisible()).toBe(false);
      expect(await widget.locator('[data-act="redeploy"]').isDisabled()).toBe(true);
      expect(await widget.locator('.cds-foot').isVisible()).toBe(false);
      status = 503;
      const retry = widget.getByRole('button', { name: '重新读取状态' });
      await retry.click();
      await page.locator('[data-cds-connection="unavailable"] .cds-fold').waitFor();
      status = 202;
      await retry.click();
      await page.locator('[data-cds-connection="connected"] .cds-fold').waitFor();
      expect(await widget.locator('.cds-head').textContent()).toBe('运行中');
      expect(await widget.locator('.cds-rail').isVisible()).toBe(false);
      status = 200;
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.locator('[data-cds-stage="deployed"] .cds-fold').waitFor();
      expect(await widget.locator('.cds-head').textContent()).toBe('部署完成');
      await page.addScriptTag({ content: script });
      expect(await widget.count()).toBe(1);
      expect(await loaded?.evaluate(node => node.isConnected)).toBe(true);
      expect(await page.locator('.cds-badge-main,.cds-login-button,.cds-ring-button').count()).toBe(0);
      expect(writes).toEqual([]);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  }, 15000);

  it('登录页预读暂时失败后，当前接入引导仍按原策略读取，不等下一轮刷新', async () => {
    const page = await browser.newPage();
    try {
      const requests: string[] = [];
      const widget = await mountWidget(page, requests, undefined, true);
      expect(requests).toEqual(['GET', 'GET']);
      expect(await widget.locator('.cds-login').isVisible()).toBe(false);
      expect(await widget.locator('.cds-setup-tip').isVisible()).toBe(false);
    } finally { await page.close(); }
  }, 10000);

  it.each([true, false])('登录不等分支，公开查询只发一次，验证后才可用，分支延迟 %s', async slowBranch => {
    const page = await browser.newPage({ viewport: { width: slowBranch ? 360 : 1280, height: 760 } });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const history: string[] = [];
    const sha = 'b'.repeat(40);
    const branch = { id: 'example-main', branch: 'main', projectId: 'example', status: 'running',
      githubCommitSha: sha, targetCommitSha: sha, runningCommitSha: sha };
    let showBranch!: () => void, finishBinding!: () => void;
    const branchDelay = new Promise<void>(resolve => { showBranch = resolve; });
    const bindingDelay = new Promise<void>(resolve => { finishBinding = resolve; });
    let linked = true;
    try {
      await page.route('**/*', async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/login') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><main>登录</main>' });
        if (path === '/_cds/api/branches') {
          if (slowBranch) await branchDelay;
          return route.fulfill({ json: { branches: [branch], consoleOrigin: 'https://cds.example.test' } });
        }
        if (path === '/_cds/api/build-profiles') return route.fulfill({ json: { profiles: [] } });
        if (path === '/_cds/api/hosted-sso/panel/status') {
          history.push('public');
          return route.fulfill({ json: { enabled: true, panelBinding: true,
            sessionCheckUrl: 'https://cds.example.test/api/hosted-sso/panel/session' } });
        }
        if (path === '/api/hosted-sso/panel/session') {
          history.push('session');
          return route.fulfill({ json: { ready: true, ticket: 't'.repeat(43) },
            headers: { 'Access-Control-Allow-Origin': 'https://app.example.test', 'Access-Control-Allow-Credentials': 'true' } });
        }
        if (path === '/binding') {
          history.push('binding');
          await bindingDelay;
          return route.fulfill({ json: { state: linked ? 'linked' : 'unbound' } });
        }
        return route.abort();
      });
      await page.goto('https://app.example.test/login');
      await page.addScriptTag({ content: 'window.EventSource=class extends EventTarget { close(){} };' });
      await page.addScriptTag({ content: buildWidgetScript(branch.id, 'main', sha)
        .replace(/^\s*<script data-cds-widget>/, '').replace(/<\/script>\s*$/, '') });
      const checking = page.getByRole('button', { name: '检测登录中' });
      const login = page.getByRole('button', { name: '一键登录', exact: true });
      const badge = page.locator('#cds-v13-widget .cds-entry');
      await checking.waitFor({ timeout: 4000 });
      expect(await checking.isDisabled()).toBe(true);
      const connection = page.locator('head link[rel="preconnect"][crossorigin="use-credentials"]');
      if (!slowBranch) {
        await connection.waitFor({ state: 'attached', timeout: 3000 });
        expect(await connection.getAttribute('href')).toBe('https://cds.example.test');
      } else expect(await connection.count()).toBe(0);
      expect(history).toEqual(['public']);
      const request = page.waitForRequest('https://app.example.test/binding', { timeout: 3000 });
      await page.locator('main').evaluate(el => {
        el.innerHTML = '<a hidden data-cds-login-entry href="/start" data-cds-binding-check="/binding"></a>';
      });
      await request;
      expect(await connection.count()).toBe(0);
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow')));
      expect(await login.isVisible()).toBe(false);
      finishBinding();
      await login.waitFor({ timeout: 3000 });
      expect(await login.isEnabled()).toBe(true);
      expect(await badge.isVisible()).toBe(true);
      expect(history).toEqual(['public', 'session', 'binding']);
      showBranch();
      await badge.waitFor({ timeout: 3000 });
      expect(await login.isVisible()).toBe(true);
      expect(await checking.isVisible()).toBe(false);
      linked = false;
      await page.evaluate(() => {
        const done = new Promise<void>(resolve => document.addEventListener('cds:binding-status', () => resolve(), { once: true }));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        return done;
      });
      expect(history).toEqual(['public', 'session', 'binding', 'public', 'session', 'binding']);
      expect(await login.isVisible()).toBe(false);
      expect(errors).toEqual([]);
    } finally { showBranch(); finishBinding(); await page.close(); }
  }, 15000);

  it('新版确认框在窄屏展示完整账号，Escape 只取消一次且不提交', async () => {
    const page = await browser.newPage({ viewport: { width: 320, height: 540 } });
    try {
      await mountWidget(page);
      const account = '<b>test</b>' + 'x'.repeat(70);
      await page.evaluate(account => {
        const events: string[] = [];
        for (const action of ['cancel', 'confirm']) {
          document.addEventListener('cds:account-link-' + action, () => {
            events.push(action);
            document.body.dataset.events = events.join(',');
          });
        }
        document.dispatchEvent(new CustomEvent('cds:account-link-state', {
          detail: { state: 'confirm', account, cdsAccount: 'owner', linked: false },
        }));
      }, account);
      const dialog = page.getByRole('dialog', { name: '确认账号绑定' });
      await dialog.waitFor({ timeout: 3000 });
      expect(await dialog.locator('bdi').allTextContents()).toEqual([account, 'owner']);
      expect(await dialog.evaluate(el => el.clientWidth >= el.scrollWidth)).toBe(true);
      expect(await dialog.locator(':focus').textContent()).toBe('取消');
      await page.keyboard.press('Escape');
      expect(await dialog.count()).toBe(0);
      expect(await page.locator('body').getAttribute('data-events')).toBe('cancel');
    } finally { await page.close(); }
  }, 20000);

  it('已安装绑定适配器但尚未授权时保留项目提示词，服务端启用后立即收起', async () => {
    const page = await browser.newPage();
    try {
      const status = { enabled: false, setup: { mode: 'project', url: settings } };
      const widget = await mountWidget(page, [], status);
      await page.evaluate(() => {
        document.querySelector('main')!.setAttribute('data-cds-authenticated', 'true');
        document.dispatchEvent(new CustomEvent('cds:account-link-state', { detail: { state: 'ready', account: 'editor' } }));
      });
      const button = widget.locator('.cds-setup-tip [data-copy]');
      await button.waitFor({ state: 'visible', timeout: 6000 });
      status.enabled = true;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await button.waitFor({ state: 'hidden', timeout: 3000 });
      expect(await widget.locator('.cds-setup').getAttribute('hidden')).not.toBeNull();
    } finally { await page.close(); }
  }, 16000);

  it('直接运行接入提示词的示例，保存不依赖文案，拒绝重绑后旧绑定仍有效', async () => {
    const page = await browser.newPage();
    try {
      const widget = await mountWidget(page);
      const example = projectSetupPrompt.split('\n').find(line => line.startsWith('async function onCdsConfirm('));
      expect(example).toBeDefined();
      await page.addScriptTag({ content: `
        const attempts = [true, false, new Error('lost')];
        function savePendingBindingOnce() {
          const result = attempts.shift();
          if (result instanceof Error) throw result;
          return result;
        }
        function snapshot(state, notice) {
          document.dispatchEvent(new CustomEvent('cds:account-link-state', {detail:{
            state, account:'editor', cdsAccount:'owner', linked:state==='linked', notice
          }}));
        }
        function refreshAccountState() { snapshot('linked', attempts.length===2 ? undefined : 'CDS 账号已绑定'); }
        ${example}
        document.addEventListener('cds:account-link-confirm', onCdsConfirm);
      ` });
      const feedback = widget.locator('.cds-feedback');
      for (const result of ['saved', 'failed', 'unknown']) {
        await page.evaluate("snapshot('confirm')");
        await page.getByRole('button', { name: '确认绑定' }).click();
        await feedback.waitFor();
        expect(await feedback.getAttribute('data-result')).toBe(result);
      }
    } finally { await page.close(); }
  }, 20000);

  it('忽略旧项目文案、过期回执、重复回执和切换账号后的回执，超时不重试', async () => {
    const page = await browser.newPage();
    try {
      await page.clock.install();
      const widget = await mountWidget(page);
      const feedback = widget.locator('.cds-feedback');
      await page.addScriptTag({ content: `
        const receipts = [];
        document.addEventListener('cds:account-link-confirm', e => receipts.push(e.detail.complete));
        function sendState(state, account='editor') {
          document.dispatchEvent(new CustomEvent('cds:account-link-state', {detail:{
            state, account, cdsAccount:'owner', notice:'CDS 账号已绑定', linked:state==='linked'
          }}));
        }
      ` });
      const confirm = async () => {
        await page.evaluate("sendState('confirm')");
        await page.getByRole('button', { name: '确认绑定' }).click();
      };
      await confirm();
      await page.evaluate("sendState('hidden'); sendState('linked')");
      expect(await feedback.isVisible()).toBe(false);
      await confirm();
      await page.evaluate('receipts[0]({saved:true})');
      expect(await page.getByRole('button', { name: '正在保存…' }).isVisible()).toBe(true);
      await page.clock.fastForward(15100);
      expect(await feedback.getAttribute('data-result')).toBe('unknown');
      expect(await page.evaluate('receipts.length')).toBe(2);
      await confirm();
      await page.evaluate('receipts[1]({saved:true}); receipts[2]({saved:false}); receipts[2]({saved:true})');
      expect(await feedback.getAttribute('data-result')).toBe('failed');
      await confirm();
      await page.evaluate("sendState('ready','other'); receipts[3]({saved:true})");
      expect(await feedback.isVisible()).toBe(false);
    } finally { await page.close(); }
  }, 20000);

  it('网关直登只用 V13 黑洞右侧操作，提交一次原页路径，登录后不再引导绕道主入口', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
    const posts: string[] = [];
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const widget = await mountWidget(page);
      const portal = 'https://primary.example.test/api/v1/auth/cds/gateway';
      await page.route(portal + '/status', route => route.fulfill({
        contentType: 'text/html',
        body: `<script>parent.postMessage({type:'map.gateway.cds',status:'linked'},'https://gateway.example.test')</script>`,
      }));
      await page.route(portal + '/start', route => {
        posts.push(route.request().method() + ' ' + route.request().postData());
        return route.fulfill({ status: 204 });
      });
      await page.evaluate(action => {
        history.replaceState(null, '', '/login');
        document.querySelector('main')!.outerHTML = `<main><button>开始身份确认</button></main>
          <form hidden data-cds-portal-login="map.gateway.cds" method="post" target="_self" action="${action}">
            <input type="hidden" name="returnTo" value="/usage?range=day" />
          </form>`;
      }, portal + '/start');
      const login = widget.locator('.cds-bar .cds-login');
      await login.waitFor({ timeout: 4000 });
      expect(await page.getByRole('button', { name: '一键登录', exact: true }).count()).toBe(1);
      const badge = await widget.locator('.cds-entry').boundingBox();
      expect((await login.boundingBox())!.x).toBeGreaterThanOrEqual(badge!.x + badge!.width - 1);
      expect(posts).toEqual([]);
      await login.click();
      await expect.poll(() => posts.length).toBe(1);
      expect(await login.getAttribute('aria-busy')).toBe('true');
      expect(posts).toEqual(['POST returnTo=%2Fusage%3Frange%3Dday']);
      await page.evaluate(() => {
        history.replaceState(null, '', '/usage?range=day');
        document.querySelector('form[data-cds-portal-login]')!.remove();
        document.querySelector('main')!.outerHTML = '<main class="lg-console-shell" data-cds-portal-login="map.gateway.cds"><button aria-label="打开用户菜单">账号</button></main>';
      });
      await login.waitFor({ state: 'hidden', timeout: 2000 });
      expect(await widget.locator('.cds-setup').getAttribute('hidden')).not.toBeNull();
      expect(await widget.locator('.cds-setup-tip').isVisible()).toBe(false);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  }, 15000);

  it('首次收到主入口配置时，已接入的网关在下一帧前也不显示旧引导', async () => {
    const page = await browser.newPage();
    try {
      await show(page, { enabled: true });
      // Read both states in one browser task so a later animation frame cannot mask a flash.
      const hidden = await page.evaluate(`(() => {
        const main = document.querySelector('main');
        main.className = 'lg-console-shell';
        main.dataset.cdsPortalLogin = 'map.gateway.cds';
        const status = { enabled: false, setup: { mode: 'portal', url: 'https://primary.example.test' } };
        const section = document.querySelector('.cds-setup');
        guide.acceptStatus(status);
        const integrated = section.hidden;
        delete main.dataset.cdsPortalLogin;
        guide.acceptStatus(status);
        return [integrated, section.hidden];
      })()`);
      expect(hidden).toEqual([true, false]);
    } finally { await page.close(); }
  });

  it('旧版网关仍可从 V13 面板找回主入口提示', async () => {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const requests: string[] = [];
      const widget = await mountWidget(page, requests);
      const tip = widget.locator('.cds-setup-tip');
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
