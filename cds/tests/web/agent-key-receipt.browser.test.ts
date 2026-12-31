import path from 'node:path';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { MOBILE_AESTHETIC_FN } from '../../../.claude/skills/cds/scripts/design/states-core.mjs';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AGENT_APPROVAL_POLICY, agentApprovalPrompt } from '../../src/shared/agent-approval-policy.js';

let browser: Browser;
let script: string;
let styles: string;

// 只编译、启动一次。每个场景都在全新的浏览器上下文里操作。
beforeAll(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { MemoryRouter } from 'react-router-dom';
        import { ConsoleAuthContext } from './src/lib/consoleAuthContext';
        import { AccessKeysTab } from './src/pages/cds-settings/tabs/AccessKeysTab';
        import { MyDeviceConnections } from './src/pages/cds-settings/tabs/AgentKeyDevices';
        const root = createRoot(document.getElementById('root'));
        const status = {enabled:true, user:{id:'owner-fixture'}};
        let n = 0;
        window.mountKeys = () => root.render(<MemoryRouter initialEntries={[location.pathname + location.search + location.hash]}><ConsoleAuthContext.Provider value={{status}}>
          <AccessKeysTab key={++n} onToast={() => {}} mobileActions={document.querySelector('.ak-actions')} />
        </ConsoleAuthContext.Provider></MemoryRouter>);
        if (location.pathname === '/personal-settings') {
          window.mountPersonal = id => root.render(<ConsoleAuthContext.Provider value={{status:{enabled:true, user:{id,role:'member'}}}}>
            <MyDeviceConnections key={id} accountId={id} mobile={window.innerWidth < 768} />
          </ConsoleAuthContext.Provider>);
          window.mountPersonal('u1');
        } else window.mountKeys();
      `,
    },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    alias: { '@': path.resolve('web/src') }, jsx: 'automatic', loader: { '.css': 'empty', '.svg': 'dataurl' },
    bundle: true, write: false,
  });
  script = bundle.outputFiles[0].text;
  const web = createRequire(path.resolve('web/package.json'));
  const { css } = await web('postcss')([web('tailwindcss')({
    ...web('tailwindcss/loadConfig')(path.resolve('web/tailwind.config.js')),
    content: ['web/src/pages/cds-settings/tabs/{AccessKeysTab,AgentKeyDevices}.tsx', 'web/src/components/ui/{dialog,button,confirm-action}.tsx',
      'web/src/pages/{PersonalSettingsPage,cds-settings/components}.tsx'],
  })]).process(await readFile('web/src/index.css', 'utf8'), { from: path.resolve('web/src/index.css') });
  styles = css + await readFile('src/shared/cds-dialog.css', 'utf8') + await readFile('web/src/styles/cds-borderless-surface.css', 'utf8')
    + await readFile('web/src/pages/cds-settings/agent-keys-mobile.css', 'utf8');
  browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
}, 30_000);

afterAll(async () => { await browser?.close(); });

it('签发回执不确定时弹窗关闭仍展示核对入口，换页不能隐去风险或重复签发', async () => {
  const page = await browser.newPage();
  try {
    page.setDefaultTimeout(6_000);
    const errors: string[] = [];
    let count = 0;
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== 'https://cds.example.test') return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<main id="root"></main>' });
      if (req.method() === 'GET') {
        if (url.pathname.endsWith('/projects')) return route.fulfill({ json: { projects: [] } });
        if (url.pathname.endsWith('/global-agent-keys/catalog')) return route.fulfill({ json: { keys: [] } });
      }
      if (url.pathname.endsWith('/global-agent-keys') && req.method() === 'POST') {
        count++;
        return route.fulfill({ status: count === 1 ? 422 : 500, json: { error: '合成回执' } });
      }
      return route.abort();
    });
    await page.goto('https://cds.example.test/');
    await page.addScriptTag({ content: script });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const pending = page.getByRole('alert').filter({ hasText: '签发结果未确认' });
    await button('签发新 Key').click();
    await page.getByRole('combobox', { name: '能访问' }).selectOption({ label: '只能创建新项目' });
    await button('签发').click();
    await page.getByRole('dialog').getByText(/签发被拒绝/).waitFor();
    expect(await pending.count()).toBe(0);
    await button('签发').click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await pending.waitFor();
    expect(await button('签发待核对').isDisabled()).toBe(true);
    await button('审批方式').click();
    const guide = page.getByRole('dialog', { name: '审批方式' });
    await guide.getByRole('button', { name: '关闭', exact: true }).click();
    await guide.waitFor({ state: 'detached' });
    expect(await pending.isVisible()).toBe(true);
    expect(await button('签发待核对').isDisabled()).toBe(true);
    const refresh = page.waitForResponse(r => r.url().endsWith('/global-agent-keys/catalog'));
    await page.evaluate(() => (window as any).mountKeys());
    await refresh;
    await button('我已核对并处理，重新准备签发').waitFor();
    expect(await pending.isVisible()).toBe(true);
    expect(await button('签发待核对').isDisabled()).toBe(true);
    expect(count).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 25_000);

it.each([1366, 320])('%ipx 页头展示同源审批方式，复制不带项目或凭据，不触发申请', async width => {
  const origin = 'https://cds.example.test';
  const compact = width === 320;
  const height = compact ? 568 : 768;
  const page = await browser.newPage({ viewport: { width, height } });
  try {
    page.setDefaultTimeout(5_000);
    const writes: string[] = [];
    await page.route('**/*', route => {
      const req = route.request(), { pathname } = new URL(req.url());
      if (req.method() !== 'GET') writes.push(req.method());
      if (pathname === '/cds-settings') return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><meta charset="utf-8"><style>' + styles + '</style>'
        + (compact ? '<header class="cds-topbar" style="display:flex;align-items:center"><div class="ak-actions" style="margin-left:auto"></div></header>' : '')
        + '<main id="root"></main>' });
      if (pathname.endsWith('/projects')) return route.fulfill({ json: { projects: [{ id: 'private-project', name: '超长项目名称'.repeat(20) }] } });
      if (pathname.endsWith('/global-agent-keys/catalog')) return route.fulfill({ json: compact ? {} : { keys: [] } });
      return route.abort();
    });
    await page.goto(origin + '/cds-settings' + (compact ? '?project=private-project' : '') + '#access-keys');
    await page.evaluate(fail => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => {
        if (fail) throw new Error('禁止复制');
        (window as any).copied = text;
      } } });
    }, compact);
    await page.addScriptTag({ content: script });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    if (compact) await page.getByText(/Key 列表格式无法识别/).first().waitFor();
    const trigger = button('审批方式');
    const rect = (await trigger.boundingBox())!;
    expect(rect.x).toBeGreaterThan(width / 2);
    expect(rect.x + rect.width).toBeLessThanOrEqual(width + 1);
    expect(rect.y).toBeLessThan(64);
    if (compact) {
      expect(rect.height).toBeLessThanOrEqual(36);
      expect(await trigger.evaluate(el => {
        const r = el.getBoundingClientRect();
        return [-21, 21].every(dy => document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2 + dy)?.closest('button') === el);
      })).toBe(true);
    }
    // 固定桌面入场首帧，避免快慢不同的浏览器恰好错过弹窗偏离视口的时刻。
    const pause = compact ? null : await page.addStyleTag({
      content: '[role="dialog"][data-state="open"] { animation-play-state: paused !important; }',
    });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: '审批方式' });
    const body = dialog.getByRole('region');
    await body.waitFor();
    if (pause) {
      const panel = (await dialog.boundingBox())!;
      expect(panel.x + panel.width / 2).toBeCloseTo(width / 2, 0);
      expect(panel.y + panel.height / 2).toBeCloseTo(height / 2, 0);
      await pause.evaluate(el => el.remove());
    }
    if (compact) {
      const sheet = (await dialog.boundingBox())!;
      expect(sheet.width).toEqual(width);
      expect(sheet.y + sheet.height).toBeCloseTo(height);
      expect((await page.evaluate(MOBILE_AESTHETIC_FN, '[role="dialog"]')).issues).toEqual([]);
    }
    expect(await dialog.getByRole('listitem').allTextContents())
      .toEqual(AGENT_APPROVAL_POLICY.rules.map((rule, i) => `${i + 1}${rule.label}${rule.when}${rule.action}`));
    expect(await dialog.innerText()).toContain(AGENT_APPROVAL_POLICY.grouping);
    expect(await body.evaluate(e => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
    await body.evaluate(e => e.scrollTo(0, e.scrollHeight));
    const copy = button('复制给 Agent');
    const footer = (await copy.boundingBox())!;
    expect(footer.y + footer.height).toBeLessThanOrEqual(height);
    await copy.click();
    const prompt = compact ? await dialog.getByRole('textbox').inputValue() : await page.evaluate(() => (window as any).copied);
    expect(prompt).toBe(agentApprovalPrompt(origin));
    expect(prompt).not.toContain('private-project');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.textContent === '审批方式');
    if (!compact) {
      await button('签发新 Key').click();
      await button('让 Agent 申请').click();
      await page.getByRole('combobox', { name: '能访问' }).selectOption({ label: '只能创建新项目' });
      await button('复制').click();
      const ask = await page.evaluate(() => (window as any).copied);
      expect(ask).toContain(prompt);
      expect(ask).toContain('--new-project');
    }
    expect(writes).toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);

it.each([320, 375])('%ipx 列表只有一排工具，能一起筛选项目和来源，吊销须进详情再确认', async width => {
  const page = await browser.newPage({ viewport: { width, height: 812 }, hasTouch: true });
  const writes: string[] = [];
  const name = '项目名很长'.repeat(15);
  const keys = Array.from({ length: 7 }, (_, i) => ({
    id: 'sample' + i, kind: 'project', label: '协作' + i, projectId: 'sample', expiry: 'never',
    createdAt: '2026-01-10T00:00:00Z', status: { code: 'active', usable: true },
    source: i === 0 ? { type: 'user', via: 'console', actor: '成员' } : { type: 'agent', via: 'access-request', agentName: '助手' },
    access: { scope: 'project', projects: [{ id: 'sample', name }], canCreateProjects: false, grants: { projectAccess: 'rw' } },
  }));
  try {
    page.setDefaultTimeout(6_000);
    await page.route('**/*', route => {
      const req = route.request(), { pathname } = new URL(req.url());
      if (req.method() !== 'GET') writes.push(req.method());
      if (pathname === '/cds-settings') return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><meta charset="utf-8"><style>' + styles + '</style>'
        + '<header class="cds-topbar" style="display:flex;align-items:center"><div class="ak-actions" style="margin-left:auto"></div></header>'
        + '<main class="ak-phone-layout"><div class="cds-settings-content"><div id="root" class="cds-settings-section-body"></div></div></main>' });
      if (pathname.endsWith('/projects')) return route.fulfill({ json: { projects: [{ id: 'sample', name }] } });
      if (pathname.endsWith('/global-agent-keys/catalog')) return route.fulfill({ json: { keys } });
      if (pathname.endsWith('/activity')) return route.fulfill({ json: { items: [] } });
      return route.abort();
    });
    await page.goto('https://cds.example.test/cds-settings#access-keys');
    await page.addScriptTag({ content: script });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const first = page.locator('[data-agent-key-id]').first();
    await first.waitFor();
    const rect = (await first.boundingBox())!;
    expect(rect.y).toBeLessThanOrEqual(112);
    expect(rect.x).toBeCloseTo(12, 0);
    expect(rect.height).toBeLessThan(80);
    expect(await button('吊销此 Key').count()).toBe(0);
    expect((await page.evaluate(MOBILE_AESTHETIC_FN, 'body')).issues).toEqual([]);
    await button('搜索 Key').tap();
    await page.getByRole('textbox', { name: '搜索 Key' }).fill('协作6');
    await button('协作0').waitFor({ state: 'hidden' });
    expect(await first.innerText()).toContain('协作6');
    await button('清空并退出搜索').tap();
    await button('可用 7').waitFor();
    await button('筛选').tap();
    await page.getByLabel('按项目筛选').selectOption('sample');
    await page.getByLabel('按签发来源筛选').selectOption('user');
    const catalog = page.waitForResponse(r => r.url().endsWith('/catalog?project=sample'));
    await button('应用筛选').tap();
    await catalog;
    await button('可用 1').waitFor();
    expect(await page.locator('[data-agent-key-id]').count()).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await first.tap({ position: { x: 130, y: 44 } });
    await button('吊销此 Key').tap();
    await button('确认吊销').waitFor();
    expect(await button('取消').evaluate(b => b === document.activeElement)).toBe(true);
    await button('取消').tap();
    expect(writes).toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);

it.each([
  [320, 'dark'], [375, 'light'], [375, 'dark'], [1440, 'light'], [1440, 'dark'],
] as const)('%ipx %s 同名连接按编号区分，筛选项目也不能缩小断开确认范围', async (width, theme) => {
  const mobile = width < 768;
  const page = await browser.newPage({ viewport: { width, height: mobile ? 812 : 900 }, hasTouch: mobile });
  const writes: Array<{ path: string; body: unknown }> = [];
  const devices = ['uc_sample_a12345', 'uc_sample_b56789'];
  const keys = devices.map((credentialId, i) => ({
    id: i ? 'keylocal' : 'keycloud', kind: 'project', label: i ? '本地预览' : '云端预览', projectId: 'p1',
    expiry: 'never', createdAt: '2026-01-10T00:00:00Z', status: { code: 'active', usable: true },
    lastUsedAt: i ? new Date(Date.now() - 38 * 86400000).toISOString() : new Date().toISOString(),
    source: { type: 'agent', via: 'device-recovery', agentName: '助手', credentialId },
    access: { scope: 'project', projects: [{ id: 'p1', name: '活动中心' }], canCreateProjects: false, grants: { projectAccess: 'rw' } },
  }));
  const projectKey = { ...keys[1], id: 'original', label: '早期脚本', source: { type: 'unknown' }, lastUsedAt: undefined };
  const target = { projectId: 'p2', keyId: 'keycloud', projectName: '发布中心' };
  const connections = devices.map((id, i) => ({
    id, kind: 'user', label: '工作电脑', projectIds: ['p1'], createdAt: keys[i].createdAt, status: 'active',
    downstream: [{ projectId: 'p1', keyId: keys[i].id, projectName: '活动中心' }, ...(!i ? [target] : [])],
  }));
  let changed = false;
  let bound = false;
  let lost = false;
  let rejectOverview = false;
  const get = (name: string) => page.getByRole('button', { name, exact: true });
  const first = page.locator('[data-connection]').filter({ hasText: 'a12345' });
  const screenshot = async (name: string) => {
    if (process.env.CDS_DEVICE_SCREENSHOTS) await page.screenshot({ path: `${process.env.CDS_DEVICE_SCREENSHOTS}/${width}-${theme}-${name}.png` });
  };
  try {
    page.setDefaultTimeout(12_000);
    await page.route('**/*', route => {
      const req = route.request(), { pathname } = new URL(req.url());
      if (pathname === '/cds-settings') return route.fulfill({ contentType: 'text/html', body:
        `<!doctype html><html data-theme="${theme}"><meta charset="utf-8"><style>${styles}</style>`
        + (mobile ? '<header class="cds-topbar" style="display:flex;align-items:center"><span>Agent Key</span><div class="ak-actions" style="margin-left:auto"></div></header>' : '')
        + '<main class="ak-phone-layout"><div class="cds-settings-content"><div id="root" class="cds-settings-section-body"></div></div></main></html>' });
      if (req.method() !== 'GET') writes.push({ path: pathname, body: req.postDataJSON() });
      if (pathname.endsWith('/projects')) return route.fulfill({ json: { projects: [{ id: 'p1', name: '活动中心' }] } });
      if (pathname.endsWith('/global-agent-keys/catalog')) return route.fulfill({ json: {
        canIssueRestrictedPermissions: true, keys: [...keys, projectKey],
      } });
      if (pathname.endsWith('/activity')) return route.fulfill({ json: { items: [] } });
      if (pathname.endsWith('/identity/overview')) return rejectOverview
        ? route.fulfill({ status: 403, json: { error: 'internal_detail' } })
        : route.fulfill({ json: {
          rows: [{ principal: { id: 'human:u1', name: '小林' }, grants: [{ projectId: 'p1', projectName: '活动中心' }],
            activeCredentials: [
              ...connections.map((c, i) => changed && i === 0 ? { ...c, downstream: undefined } : c),
              ...keys.map(k => ({ ...k, issuedByCredentialId: k.source.credentialId })), ...(bound ? [projectKey] : []),
            ], retiredCredentials: [] }],
          unclaimed: bound ? [] : [{ ...projectKey, status: 'active' }],
        } });
      if (pathname.endsWith('/identity/connections')) return route.fulfill({ json: {
        unclaimed: [projectKey],
        users: [{ id: 'u1', name: '小林', status: 'active', projectIds: ['p1'] },
          { id: 'u2', name: '小林', status: 'active', projectIds: ['p2'] }],
      } });
      if (pathname.endsWith('/claim')) {
        bound = true;
        return route.fulfill({ json: { claimed: true, keyId: 'original', projectId: 'p1', userId: 'u1' } });
      }
      if (pathname.endsWith('/revoke')) {
        if (lost) return route.fulfill({ status: 502, json: { error: 'internal_detail' } });
        changed = true;
        return route.fulfill({ status: 409, json: { error: 'impact_changed' } });
      }
      return route.abort();
    });
    await page.goto('https://cds.example.test/cds-settings?project=p1#access-keys');
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard',
      { value: { writeText: (v: string) => { (window as any).copied = v; } } }));
    await page.addScriptTag({ content: script });
    await page.getByText(/工作电脑/).first().waitFor();
    const check = async () => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      if (mobile) expect((await page.evaluate(MOBILE_AESTHETIC_FN, 'body')).issues).toEqual([]);
    };
    await check();
    await screenshot('首页');
    if (mobile) await page.getByRole('button', { name: /^筛选/ }).click();
    await page.getByLabel('按使用情况筛选').selectOption('idle');
    if (mobile) await get('应用筛选').click();
    expect(await page.locator('[data-agent-key-id]').evaluateAll(rows => rows.map(r => r.getAttribute('data-agent-key-id')))).toEqual(['keylocal']);
    await page.locator('[data-agent-key-id] [aria-controls]').first().click();
    await page.getByText(/仅凭使用记录/).waitFor();
    if (mobile) await page.getByRole('button', { name: /^筛选/ }).click();
    await page.getByLabel('按使用情况筛选').selectOption('unclaimed');
    if (mobile) await get('应用筛选').click();
    await get('早期脚本').click();
    await get('核对归属').click();
    await page.getByLabel('选择原账号').selectOption('u1');
    expect(await page.getByLabel('选择原账号').locator('option').count()).toBe(2);
    await get('绑定原账号').click();
    await page.getByRole('dialog').getByText(/早期脚本.*original.*小林/).waitFor();
    await get('确认绑定').click();
    await page.getByText(/已将 Key original/).waitFor();
    await get('关闭').click();
    await get(mobile ? '设备' : '设备连接').click();
    await first.waitFor();
    await check();
    await screenshot('设备列表');
    await get('查看未记录设备的 Key · 1').click();
    await get('早期脚本').waitFor();
    expect(await page.locator('[data-agent-key-id]').count()).toBe(1);
    await get(mobile ? '设备' : '设备连接').click();
    await get('让 Agent 核对').click();
    expect(await page.evaluate(() => (window as any).copied)).toContain('cdscli auth devices --host https://cds.example.test');
    await get('换设备接入').click();
    const prompt = await page.evaluate(() => (window as any).copied);
    expect(prompt).toContain('cdscli connect --host https://cds.example.test --project p1 --device-code');
    expect(prompt).not.toContain('uc_sample');
    const row = first.locator('.ak-device-row');
    expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await row.click({ position: { x: 122, y: 41 } });
    await check();
    await screenshot('关联项目');
    await get('断开此连接').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText(/发布中心/).waitFor();
    expect(await dialog.innerText()).toContain('p1');
    expect(await dialog.innerText()).not.toContain('keylocal');
    expect(await get('取消').evaluate(el => document.activeElement === el)).toBe(true);
    if (mobile) expect((await page.evaluate(MOBILE_AESTHETIC_FN, '[role=dialog]')).issues).toEqual([]);
    await screenshot('断开确认');
    if (mobile) {
      const point = await page.locator('.ak-tools').evaluate(el => {
        const box = el.getBoundingClientRect();
        const x = box.x + box.width - 20, y = box.y + box.height / 2;
        return { x, y, onToolbar: Boolean(document.elementFromPoint(x, y)?.closest('.ak-tools')) };
      });
      expect(point.onToolbar).toBe(false);
      await page.touchscreen.tap(point.x, point.y);
      await dialog.waitFor({ state: 'hidden' });
    } else await get('取消').click();
    expect(writes).toEqual([{ path: '/_cds/api/identity/legacy-credentials/p1/original/claim', body: { userId: 'u1' } }]);
    await get('断开此连接').click();
    await get('确认断开').click();
    await page.getByText(/影响范围或归属已变化/).waitFor();
    await first.getByText(/没有返回完整影响范围/).waitFor();
    expect(writes[1]).toEqual({ path: '/_cds/api/identity/user-credentials/' + devices[0] + '/revoke',
      body: { expectedTargets: [{ projectId: 'p1', keyId: 'keycloud' }, { projectId: 'p2', keyId: 'keycloud' }] } });
    expect(await first.getByRole('button', { name: '断开此连接' }).count()).toBe(0);
    lost = true;
    await page.locator('[data-connection]').filter({ hasText: 'b56789' }).locator('button').first().click();
    await get('断开此连接').click();
    await get('确认断开').click();
    await page.getByText(/断开结果未确认/).waitFor();
    await get('已核对结果').waitFor();
    expect(await get('断开此连接').isDisabled()).toBe(true);
    expect(writes.length).toBe(3);
    rejectOverview = true;
    await get('重新读取列表').click();
    await page.getByText(/读取设备连接失败/).waitFor();
    expect(await page.locator('body').innerText()).not.toContain('internal_detail');
    expect(await page.locator('[data-connection]').count()).toBe(0);
  } finally {
    await page.close();
  }
}, 60_000);

it('320px 多工作区的大列表保持一排工具，未命名旧连接可找回，失效连接仍列出未吊销的项目 Key', async () => {
  const page = await browser.newPage({ viewport: { width: 320, height: 640 }, hasTouch: true });
  const keys = Array.from({ length: 240 }, (_, i) => ({
    id: 'k' + i, kind: 'project', projectId: 'p1', label: '工作区 ' + i,
    createdAt: '2026-01-10T00:00:00Z', status: i < 110 ? { code: 'active', usable: true } : { code: 'expired', usable: false },
    source: { type: 'agent', via: 'device-recovery', credentialId: 'uc_historical' }, expiry: 'never',
    access: { scope: 'project', projects: [{ id: 'p1', name: '活动中心' }], canCreateProjects: false, grants: { projectAccess: 'rw' } },
  }));
  const writes: string[] = [];
  try {
    page.setDefaultTimeout(10_000);
    await page.route('**/*', route => {
      const req = route.request(), { pathname } = new URL(req.url());
      if (req.method() !== 'GET') writes.push(pathname);
      if (pathname === '/cds-settings') return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><html data-theme="light"><meta charset="utf-8"><style>' + styles + '</style>'
        + '<header class="cds-topbar" style="display:flex;align-items:center"><div class="ak-actions" style="margin-left:auto"></div></header>'
        + '<main class="ak-phone-layout"><div class="cds-settings-content"><div id="root" class="cds-settings-section-body"></div></div></main></html>' });
      if (pathname.endsWith('/projects')) return route.fulfill({ json: { projects: [{ id: 'p1', name: '活动中心' }] } });
      if (pathname.endsWith('/global-agent-keys/catalog')) return route.fulfill({ json: { canIssueRestrictedPermissions: true, keys } });
      if (pathname.endsWith('/identity/overview')) return route.fulfill({ json: {
        rows: [{ principal: { id: 'human:u1', name: '小林' }, grants: [], activeCredentials: [],
          retiredCredentials: [{ id: 'uc_historical', kind: 'user', createdAt: keys[0].createdAt, status: 'expired',
            downstream: keys.map(k => ({ projectId: 'p1', keyId: k.id, projectName: '活动中心' })) }],
        }], unclaimed: [],
      } });
      return route.abort();
    });
    await page.goto('https://cds.example.test/cds-settings#access-keys');
    await page.addScriptTag({ content: script });
    const device = page.getByRole('button', { name: '设备', exact: true });
    await device.waitFor();
    for (const scale of ['80', '85', '100']) {
      await page.evaluate(value => { document.documentElement.dataset.uiScale = value; }, scale);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
      expect(await page.locator('.ak-tools').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    }
    await device.tap();
    await page.getByRole('button', { name: /未命名连接/ }).tap();
    await page.getByText(/关联的项目 Key 可能仍可用/).waitFor();
    await page.getByRole('button', { name: '断开此连接' }).tap();
    expect(await page.getByRole('dialog').innerText()).toContain('240 把 Key');
    await page.getByRole('button', { name: '取消' }).tap();
    await page.getByRole('button', { name: '查看关联 Key' }).tap();
    await page.getByText(/再显示 50 把，共 110 把/).waitFor();
    expect(writes).toEqual([]);
  } finally {
    await page.close();
  }
}, 45_000);

it('重名项目在按项目筛选和签发范围都带项目编号，单一名称保持精简', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const projects = [
    { id: 'p1', name: '活动中心' }, { id: 'p2', aliasName: '活动中心', name: 'activity' },
    { id: 'p3', name: '发布中心' },
  ];
  try {
    page.setDefaultTimeout(10_000);
    await page.route('**/*', route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<meta charset="utf-8"><main id="root"></main>' });
      if (pathname.endsWith('/projects')) return route.fulfill({ json: { projects } });
      if (pathname.endsWith('/global-agent-keys/catalog')) return route.fulfill({ json: { keys: [] } });
      return route.abort();
    });
    await page.goto('https://cds.example.test/');
    await page.addScriptTag({ content: script });
    for (const label of ['按项目筛选', '能访问']) {
      if (label === '能访问') await page.getByRole('button', { name: '签发新 Key' }).click();
      const select = page.getByRole('combobox', { name: label });
      await select.locator('option[value="p1"]').waitFor({ state: 'attached' });
      expect(await select.locator('option[value^="p"]').allTextContents()).toEqual(['活动中心 · p1', '活动中心 · p2', '发布中心']);
      await select.selectOption({ label: '活动中心 · p2' });
      expect(await select.inputValue()).toBe('p2');
    }
    await page.getByRole('dialog').getByText(/能部署和修改 活动中心 · p2/).waitFor();
  } finally { await page.close(); }
}, 45_000);

it.each([320, 1440])('%ipx 成员仅能查询和断开本人设备，切换账号不沿用原列表', async width => {
  const mobile = width < 768;
  const page = await browser.newPage({ viewport: { width, height: mobile ? 700 : 900 }, hasTouch: mobile });
  const deviceId = 'uc_sample_abc123';
  const path = '/api/me/devices';
  const target = { projectId: 'p1', keyId: 'sample', projectName: '活动中心' };
  const endpoint = path + '/' + deviceId + '/revoke';
  const writes: unknown[] = [], unexpected: string[] = [];
  let disconnected = false;
  const get = (name: string) => page.getByRole('button', { name, exact: true });
  try {
    page.setDefaultTimeout(10_000);
    await page.route('**/*', route => {
      const req = route.request(), { pathname } = new URL(req.url());
      if (pathname === '/personal-settings') return route.fulfill({ contentType: 'text/html', body:
        '<!doctype html><html data-theme="light"><meta charset="utf-8"><style>' + styles + '</style>'
        + '<main id="root" class="max-w-xl px-3 py-5"></main></html>' });
      if (req.method() === 'GET' && pathname === path) {
        const connection = { id: deviceId, kind: 'user', status: disconnected ? 'revoked' : 'active',
          label: '外出设备 · abc123', createdAt: '2026-01-01T00:00:00Z', projectIds: ['p1'],
          downstream: disconnected ? [] : [target] };
        return route.fulfill({ json: { rows: [{
          principal: { id: 'human:u1', name: '小林' }, grants: [{ projectId: 'p1', projectName: '活动中心' }],
          activeCredentials: disconnected ? [] : [connection], retiredCredentials: disconnected ? [connection] : [],
        }], unclaimed: [] } });
      }
      if (req.method() === 'POST' && pathname === endpoint) {
        writes.push(req.postDataJSON());
        disconnected = true;
        return route.fulfill({ json: { ok: true, revoked: deviceId, cascadedCount: 1 } });
      }
      if (pathname.includes('/api/')) unexpected.push(pathname);
      return route.abort();
    });
    await page.goto('https://cds.example.test/personal-settings');
    await page.addScriptTag({ content: script });
    const row = page.getByRole('button', { name: /外出设备/ });
    await row.click();
    await get('断开此连接').waitFor();
    expect(await page.locator('body').innerText()).not.toMatch(/签发新 Key|查看关联 Key|查看未记录设备|核对归属|全站/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (process.env.CDS_DEVICE_SCREENSHOTS) await page.screenshot({ path: process.env.CDS_DEVICE_SCREENSHOTS + '/' + width + '-light-我的设备.png' });
    await get('断开此连接').click();
    await page.getByRole('dialog').getByText(/活动中心.*p1.*sample/).waitFor();
    await get('取消').click();
    expect(writes).toEqual([]);
    await get('断开此连接').click();
    await get('确认断开').click();
    await page.getByText(/已断开连接/).waitFor();
    await get('查看已失效的连接 · 1').click();
    await row.waitFor();
    expect(writes).toEqual([{ expectedTargets: [{ projectId: 'p1', keyId: 'sample' }] }]);
    await page.evaluate(() => (window as any).mountPersonal('u2'));
    await page.getByText(/读取设备连接失败/).waitFor();
    expect(await page.locator('body').innerText()).not.toMatch(/外出设备|小林|sample|abc123/);
    expect(unexpected).toEqual([]);
  } finally { await page.close(); }
}, 60_000);
