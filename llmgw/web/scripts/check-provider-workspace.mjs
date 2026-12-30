// Local controlled browser regression for A3 Providers workspace; never connects to a real gateway or starts model inference.
// Run with PLAYWRIGHT_MODULE pointing to an installed Playwright module when it is not a workspace dependency.
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import fs from 'node:fs';
import crypto from 'node:crypto';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = process.env.CHECK_ROOT || fileURLToPath(new URL('../', import.meta.url));
const out = process.env.CHECK_OUT || path.join(tmpdir(), `llmgw-provider-workspace-${Date.now()}`);
fs.mkdirSync(out, { recursive: true });
process.env.LLMGW_WEB_BASE = '/';
const port = Number(process.env.CHECK_PORT || 8294);
const origin = `http://127.0.0.1:${port}`;
let mode = 'few';
const calls = [];
const tenant = { id: 'fixture', name: '审核团队', role: 'owner', isInternal: true, teamIds: [] };
const provider = {
  id: 'p0',
  name: 'preview-readability-20261115-alpha',
  platformType: 'openai',
  enabled: true,
  hasKey: true,
  keyStatus: 'ok',
  keyFingerprint: 'sk-proj-…7Q2f',
  authority: 'llm_gateway',
  apiUrl: 'http://controlled.invalid/v1',
};
const base = {
  id: 'm0',
  platformId: 'p0',
  name: 'preview-readability-alpha',
  modelName: 'preview-readability-alpha',
  enabled: true,
  hasKey: false,
  authority: 'llm_gateway',
  capabilities: [{ type: 'chat', source: 'catalog', value: true }],
  priceCurrency: 'USD',
};
const models = () =>
  mode === 'many'
    ? Array.from({ length: 30 }, (_, i) => ({ ...base, id: 'm' + i, modelName: 'fixture-model-' + String(i).padStart(3, '0') }))
    : mode === 'empty'
      ? []
      : [base];

const schedule = { enabled: true, intervalMinutes: 30, notifyAfterFailures: 2, notify: 'Owner 与 Admin' };

function keyLoopFixture() {
  if (mode === 'empty') return { items: [], revealFingerprint: true, generatedAt: '2026-11-15T10:00:00Z' };
  if (mode === 'attention') {
    return {
      revealFingerprint: true,
      generatedAt: '2026-11-15T10:00:00Z',
      items: [
        {
          platformId: 'p0',
          keyStatus: 'unreadable',
          keyFingerprint: null,
          keyRecordedAt: '2026-11-01T08:00:00Z',
          keyRecordedBy: 'owner',
          verification: {
            state: 'unreadable',
            text: '密文无法解密',
            failureKind: 'crypto',
            httpStatus: null,
            at: '2026-11-01T10:00:00Z',
            elapsedMs: null,
            consecutiveFailures: 2,
            trigger: 'schedule',
          },
          modelCount: 1,
          enabledModelCount: 1,
          inheritModelCount: 1,
          ownKeyModelCount: 0,
          calls24h: 14,
          failed24h: 14,
          successRate24h: 0,
          lastCallAt: '2026-11-01T10:00:00Z',
          keyHistory: [],
          verificationSchedule: schedule,
        },
        {
          platformId: 'p1',
          keyStatus: 'missing',
          keyFingerprint: null,
          keyRecordedAt: null,
          keyRecordedBy: null,
          verification: {
            state: 'missing',
            text: '未配置密钥',
            failureKind: null,
            httpStatus: null,
            at: null,
            elapsedMs: null,
            consecutiveFailures: 0,
            trigger: null,
          },
          modelCount: 0,
          enabledModelCount: 0,
          inheritModelCount: 0,
          ownKeyModelCount: 0,
          calls24h: 0,
          failed24h: 0,
          successRate24h: null,
          lastCallAt: null,
          keyHistory: [],
          verificationSchedule: schedule,
        },
      ],
    };
  }
  const mCount = models().length;
  return {
    revealFingerprint: true,
    generatedAt: '2026-11-15T10:00:00Z',
    items: [
      {
        platformId: 'p0',
        keyStatus: 'ok',
        keyFingerprint: 'sk-proj-…7Q2f',
        keyRecordedAt: '2026-11-01T08:00:00Z',
        keyRecordedBy: 'owner',
        verification: {
          state: 'ok',
          text: '验证通过',
          failureKind: null,
          httpStatus: 200,
          at: '2026-11-15T09:50:00Z',
          elapsedMs: 142,
          consecutiveFailures: 0,
          trigger: 'schedule',
        },
        modelCount: mCount,
        enabledModelCount: mCount,
        inheritModelCount: mCount,
        ownKeyModelCount: 0,
        calls24h: 1280,
        failed24h: 2,
        successRate24h: 99.8,
        lastCallAt: '2026-11-15T09:55:00Z',
        keyHistory: [
          {
            action: 'rotate',
            fingerprint: 'sk-proj-…7Q2f',
            previousFingerprint: 'sk-proj-…001a',
            at: '2026-11-01T08:00:00Z',
            actor: 'owner',
            rotationTestId: null,
            testSummary: '测试 1 个型号，1 个通过',
          },
        ],
        verificationSchedule: schedule,
      },
      {
        platformId: 'p1',
        keyStatus: 'ok',
        keyFingerprint: 'sk-proj-…99b1',
        keyRecordedAt: '2026-10-20T08:00:00Z',
        keyRecordedBy: 'owner',
        verification: {
          state: 'ok',
          text: '验证通过',
          failureKind: null,
          httpStatus: 200,
          at: '2026-11-15T09:50:00Z',
          elapsedMs: 188,
          consecutiveFailures: 0,
          trigger: 'schedule',
        },
        modelCount: 0,
        enabledModelCount: 0,
        inheritModelCount: 0,
        ownKeyModelCount: 0,
        calls24h: 0,
        failed24h: 0,
        successRate24h: null,
        lastCallAt: null,
        keyHistory: [],
        verificationSchedule: schedule,
      },
    ],
  };
}

async function mock(route) {
  const request = route.request();
  const endpoint = new URL(request.url()).pathname.replace(/^\/gw/, '');
  calls.push({ method: request.method(), path: endpoint });
  if (request.method() !== 'GET' && endpoint !== '/auth/login') throw Error('business write forbidden');
  let data = { items: [], total: 0 };
  if (endpoint === '/auth/login') {
    data = { token: 'local-fixture-only', expiresAt: '2099-01-01T00:00:00Z', username: 'owner', displayName: '审核', tenant, mustChangePassword: false };
  } else if (endpoint === '/organization') {
    data = { tenant: { id: tenant.id, name: tenant.name }, teams: [], members: [] };
  } else if (endpoint === '/healthz') {
    data = { status: 'ok', mapHomeUrl: 'https://example.invalid' };
  } else if (endpoint === '/upstream-proxy') {
    data = { mode: 'inherit', address: null, hasPassword: false };
  } else if (endpoint === '/provider-presets') {
    data = { items: [] };
  } else if (endpoint === '/key-loop/providers') {
    data = keyLoopFixture();
  } else if (endpoint === '/platforms') {
    data = {
      items:
        mode === 'empty'
          ? []
          : mode === 'attention'
            ? [
                { ...provider, keyStatus: 'unreadable', keyFingerprint: null, apiUrl: '', authority: 'map', recentCallStatus: 'quota_exhausted', recentCallAt: '2026-11-01T10:00:00Z', updatedAt: '2026-11-02T10:00:00Z' },
                { ...provider, id: 'p1', name: 'preview-readability-20261115-beta', enabled: false, hasKey: false, keyStatus: 'missing', keyFingerprint: null },
              ]
            : [provider, { ...provider, id: 'p1', name: 'preview-readability-20261115-beta', enabled: false }],
    };
  } else if (endpoint === '/models') {
    data = { items: models() };
  } else if (endpoint === '/logical-models') {
    data = { items: mode === 'attention' ? [] : [{ id: 'l0', publicId: 'preview-public-alpha', offerings: [{ targetKind: 'model', targetId: 'm0' }] }] };
  } else if (endpoint === '/overview') {
    data = { totalRequests: 0, recentRequests: [], serviceKeys: { total: 0 }, estimatedCosts: [], topUsers: [], topAppCallers: [], topModels: [] };
  }
  return route.fulfill({ json: { success: true, data, error: null } });
}

const server = await createServer({
  root,
  cacheDir: path.join(out, '.vite-cache'),
  server: { host: '127.0.0.1', port, strictPort: true, fs: { allow: [root, fs.realpathSync(root + '/node_modules')] } },
  logLevel: 'error',
});
await server.listen();
const browser = await chromium.launch({
  ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
  args: ['--no-sandbox'],
});
const results = [];
const failures = [];
const check = (value, message) => {
  results.push({ check: message, passed: !!value });
  if (!value) failures.push(message);
};
const source = {};
for (const f of [
  'src/pages/PlatformsPage.tsx',
  'src/pages/PlatformsPage.css',
  'src/components/a3/ProviderExtraDrawers.tsx',
  'src/components/a3/MobileProvidersList.tsx',
  'src/components/a3/mobile-shell.css',
  'src/components/a3/KeyFlow.tsx',
  'src/components/a3/kit.tsx',
  'src/components/a3/a3.css',
  'src/components/ProviderModelsPanel.tsx',
]) {
  source[f] = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, f))).digest('hex');
}

try {
  for (const [width, theme] of process.env.CHECK_REPRESENTATIVE ? [[1440, 'light']] : [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
    mode = 'few';
    const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, reducedMotion: 'reduce' });
    await context.route('**/gw/**', mock);
    const p = await context.newPage();
    const errors = [];
    p.setDefaultTimeout(10000);
    p.setDefaultNavigationTimeout(30000);
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(origin + '/login', { waitUntil: 'domcontentloaded' });
    await p.locator('#llmgw-username').fill('owner');
    await p.locator('#llmgw-password').fill('local-fixture');
    await p.locator('form button[type=submit]').click();
    await p.waitForURL(origin + '/quickstart');

    const mobile = width === 390;
    const providers = p.locator(mobile ? '[data-a3="provider-mobile-card"]' : '[data-a3="provider-row"]');
    const firstProvider = providers.first();
    const openDetail = () => firstProvider.locator(mobile ? '.lg-mcard-title' : '.a3-main').click();
    const ready = async () => {
      await p.goto(origin + '/platforms', { waitUntil: 'domcontentloaded' });
      await firstProvider.waitFor();
      await p.evaluate((t) => {
        document.documentElement.dataset.theme = t;
        localStorage.setItem('llmgw-theme', t);
      }, theme);
      await p.evaluate(() => document.fonts.ready);
    };
    await ready();

    const measure = async (name) => {
      await p.waitForTimeout(100);
      await p.screenshot({ path: `${out}/${name}-${width}-${theme}.png` });
      const m = await p.evaluate(() => {
        const rect = (s) => {
          const e = document.querySelector(s);
          if (!e) return null;
          const r = e.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height, bottom: r.bottom };
        };
        return {
          firstRow: rect('[data-a3="provider-row"]'),
          tableWrap: rect('.a3-table-wrap'),
          cardTitle: rect('[data-a3="provider-mobile-card"] .lg-mcard-head'),
          cardMeta: rect('[data-a3="provider-mobile-card"] .lg-mcard-meta'),
          cards: rect('[data-a3="providers-mobile-list"]'),
          drawer: rect('[data-a3="provider-drawer"]'),
          models: rect('.lg-collection-owned-table tbody tr'),
          extras: rect('.lg-provider-maintenance-actions'),
          overflow: document.documentElement.scrollWidth > innerWidth,
        };
      });
      results.push({ width, theme, name, ...m });
      check(!m.overflow, `${width}/${theme}/${name}: no document overflow`);
      return m;
    };

    const listGeometry = await measure('list');
    // 手机把操作另放在信息下方。实际显示的供应方信息区与桌面行共用 90px 上限。
    const summaryHeight = mobile ? listGeometry.cardMeta.bottom - listGeometry.cardTitle.y : listGeometry.firstRow.height;
    check(summaryHeight > 0 && summaryHeight <= 90, `${width}/${theme}/few suppliers use compact A3 rows`);
    check(await p.locator('.a3-head .a3-btn.is-primary').count() === 1, `${width}/${theme}/single primary button in page head`);
    const fingerprint = firstProvider.locator(mobile ? '.lg-mcard-meta .a3-mono' : '[data-a3="fingerprint"]');
    check(await fingerprint.isVisible() && await fingerprint.innerText() === 'sk-proj-…7Q2f', `${width}/${theme}/fingerprint visible in provider row`);
    const testKey = firstProvider.getByRole('button', { name: '测试', exact: true });
    const replaceKey = firstProvider.getByRole('button', { name: '替换密钥', exact: true });
    check(await testKey.count() === 1 && await testKey.isVisible(), `${width}/${theme}/row test button present`);
    check(await replaceKey.isVisible() && await replaceKey.innerText() === '替换密钥', `${width}/${theme}/row replace key action present`);
    check(listGeometry.extras.y > (mobile ? listGeometry.cards : listGeometry.tableWrap).y, `${width}/${theme}/global maintenance follows provider data`);

    if (width === 1440) {
      await p.setViewportSize({ width: 1024, height: 900 });
      const layout1024 = await p.evaluate(() => {
        const h1 = document.querySelector('.a3-head h1').getBoundingClientRect();
        const acts = document.querySelector('.a3-head .a3-actions').getBoundingClientRect();
        const segBtns = [...document.querySelectorAll('.a3-seg button')].map((b) => b.getBoundingClientRect());
        return {
          headSingleRow: Math.abs(h1.top - acts.top) < 20 && acts.right <= innerWidth,
          segHorizontal: segBtns.every((b) => b.width > b.height && Math.abs(b.top - segBtns[0].top) <= 2),
          overflow: document.documentElement.scrollWidth > innerWidth,
        };
      });
      check(layout1024.headSingleRow && layout1024.segHorizontal && !layout1024.overflow, `1024/${theme}/page head and toolbar stay on one clean row without wrapping`);
      await p.setViewportSize({ width, height: 900 });
    }

    if (width === 390) {
      await p.setViewportSize({ width: 375, height: 844 });
      const narrowOverflow = await p.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      const cardsFit = await providers.evaluateAll(cards => cards.length > 0 && cards.every(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth));
      check(!narrowOverflow && cardsFit, `375/${theme}/provider cards fit without horizontal scrolling`);
      await replaceKey.click({ trial: true });
      check(await replaceKey.isVisible(), `375/${theme}/replace key action reachable on narrow screen`);
      await p.setViewportSize({ width, height: 844 });
    }

    // Open provider detail drawer -> key tab (default)
    await openDetail();
    const drawer = p.locator('[data-a3="provider-drawer"]');
    await drawer.waitFor();
    await measure('detail-key');
    const keyText = await drawer.innerText();
    check(keyText.includes('sk-proj-…7Q2f') && keyText.includes('每 30 分钟') && keyText.includes('不做额外回滚'), `${width}/${theme}/detail key tab shows fingerprint, schedule and no-rollback note`);

    // Switch to models tab
    await drawer.locator('[data-tab="mdl"]').click();
    await drawer.locator('.lg-collection-owned-table').waitFor();
    await measure('detail-models');
    check(await drawer.getByText('preview-readability-alpha', { exact: true }).isVisible(), `${width}/${theme}/model full name visible in drawer`);
    check(await drawer.getByRole('button', { name: '导入模型', exact: true }).isVisible(), `${width}/${theme}/import models action visible in models tab`);
    const publicLink = drawer.getByRole('link', { name: '查看公开模型', exact: true });
    check(await publicLink.count() === 1, `${width}/${theme}/single public association skips unnecessary selection`);
    if (await publicLink.count()) {
      const publicUrl = new URL(await publicLink.getAttribute('href'), origin);
      check(
        publicUrl.searchParams.get('model') === 'preview-public-alpha' && publicUrl.searchParams.get('ownedFocus') === 'm0' && !publicUrl.searchParams.has('ownedSelected'),
        `${width}/${theme}/single public direct link preserves original model context`,
      );
    }

    // Switch to connection tab & test inline edit
    await drawer.locator('[data-tab="conn"]').click();
    await measure('detail-connection');
    check(await drawer.getByRole('button', { name: '导入模型', exact: true }).count() === 0, `${width}/${theme}/connection tab does not expose model import`);
    check(await drawer.getByText(provider.apiUrl, { exact: true }).isVisible(), `${width}/${theme}/full endpoint available in connection tab`);
    await drawer.getByRole('button', { name: '编辑连接', exact: true }).click();
    await measure('detail-connection-edit');
    const nameField = drawer.getByRole('textbox', { name: '平台名称', exact: true });
    check(await nameField.evaluate((e) => e === document.activeElement), `${width}/${theme}/edit focuses first field`);
    await drawer.getByRole('button', { name: '取消', exact: true }).click();
    check(await drawer.getByRole('button', { name: '编辑连接', exact: true }).evaluate((e) => e === document.activeElement), `${width}/${theme}/cancel restores edit trigger focus`);
    await drawer.locator('[data-a3="drawer-close"]').click();

    // Attention state
    mode = 'attention';
    await ready();
    await measure('attention');
    check(await p.locator('[data-a3="notice-key"]').isVisible(), `${width}/${theme}/top anomaly notice visible`);
    check(await p.locator('[data-a3="notice-key"]').getByRole('link', { name: '查看失败请求', exact: true }).isVisible(), `${width}/${theme}/failed logs link visible in anomaly notice`);
    check(await firstProvider.getByText('无法解密', { exact: true }).isVisible(), `${width}/${theme}/unreadable key tagged`);
    check(await firstProvider.getByText('待认领', { exact: true }).isVisible(), `${width}/${theme}/legacy MAP authority tagged`);
    check(await providers.nth(1).getByText('未配置', { exact: true }).isVisible(), `${width}/${theme}/missing key tagged`);

    // Many models state
    mode = 'many';
    await ready();
    await openDetail();
    await drawer.waitFor();
    await drawer.locator('[data-tab="mdl"]').click();
    await drawer.locator('.lg-collection-owned-table').waitFor();
    await measure('many');
    const next = drawer.getByRole('button', { name: '下一页', exact: true });
    check(await next.isEnabled(), `${width}/${theme}/many models paginate`);
    await next.click();
    check(await drawer.getByRole('link', { name: 'fixture-model-011', exact: true }).count() === 1, `${width}/${theme}/next model page accessible`);
    await next.click();
    check(await drawer.getByRole('link', { name: 'fixture-model-029', exact: true }).count() === 1, `${width}/${theme}/last model page accessible`);
    await p.screenshot({ path: `${out}/many-last-${width}-${theme}.png` });
    await drawer.locator('[data-a3="drawer-close"]').click();

    // Empty state
    mode = 'empty';
    await p.goto(origin + '/platforms', { waitUntil: 'domcontentloaded' });
    await p.locator('[data-a3="providers-empty"]').waitFor();
    await measure('empty');
    check(errors.length === 0, `${width}/${theme}/pageerrors 0`);
    await context.close();
  }
} catch (error) {
  failures.push(error.message.split('\n')[0]);
  throw error;
} finally {
  await browser.close();
  await server.close();
  const businessWrites = calls.filter((c) => c.method !== 'GET' && c.path !== '/auth/login');
  check(businessWrites.length === 0, 'no business write requests issued');
  fs.writeFileSync(
    out + '/result.json',
    JSON.stringify({ provenance: 'production components with deterministic controlled API; not live acceptance', source, results, failures }, null, 2),
  );
  console.log(JSON.stringify({ out, failures }));
  if (failures.length) process.exitCode = 1;
}
