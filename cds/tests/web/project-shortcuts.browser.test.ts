import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium, type Route } from 'playwright';
import { expect, it } from 'vitest';

const web = createRequire(path.resolve('web/package.json'));

async function browserFixture(contents: string, css = '') {
  const bundle = await build({
    stdin: { resolveDir: path.resolve('web'), loader: 'tsx', contents },
    alias: { '@': path.resolve('web/src') }, jsx: 'automatic', format: 'esm', bundle: true, write: false,
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'empty', '.svg': 'dataurl', '.webp': 'dataurl' },
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  const serve = (api: (route: Route, path: string) => Promise<void>) => (route: Route) => {
    const req = route.request(), url = new URL(req.url());
    if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html',
      body: '<!doctype html><meta charset="utf-8"><style>' + css + '</style><div id="root"></div><script type="module" src="/fixture.js"></script>' });
    if (url.pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
    return api(route, url.pathname.replace(/^\/_cds\//, '/'));
  };
  return { browser, serve };
}

it('卡片九宫格保留项目范围，邀请授权成功后才复制，重试不会重复建号', async () => {
  const { css } = await web('postcss')([web('tailwindcss')({
    ...web('tailwindcss/loadConfig')(path.resolve('web/tailwind.config.js')),
    content: ['web/src/{components/ui/*,pages/ProjectListPage,pages/cds-settings/tabs/UsersTab,pages/cds-settings/components/UserProjectAccessDialog}.tsx'],
  })]).process(await readFile('web/src/index.css', 'utf8'), { from: path.resolve('web/src/index.css') });
  const { browser, serve } = await browserFixture(`
      import { createRoot } from 'react-dom/client';
      import { MemoryRouter } from 'react-router-dom';
      import { UsersTab } from './src/pages/cds-settings/tabs/UsersTab';
      import { ProjectCard } from './src/pages/ProjectListPage';
      import { ConsoleAuthContext } from './src/lib/consoleAuthContext';
      const role = location.search.slice(1) || 'member';
      const owner = role === 'owner' || role === 'admin';
      const status = { enabled: true, user: { id: 'viewer', role, isSystemOwner: owner } };
      const project = { id: 'demo', name: '示例', slug: 'demo', branchCount: 0, runningServiceCount: 0 };
      const noop = () => {};
      createRoot(document.getElementById('root')).render(<MemoryRouter>
        <ConsoleAuthContext.Provider value={{status}}>
          <ProjectCard project={project} canManageProjects={owner} onTogglePin={noop} onCopyName={noop} />
          <UsersTab view="members" availableLogins={{}} durableUsers onToast={noop} changeView={noop} />
        </ConsoleAuthContext.Provider>
      </MemoryRouter>);
  `, css);
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(6_000);
    const writes: string[] = [], copies: string[] = [];
    let allowCopy = true;
    await page.exposeFunction('recordCopy', (text: string) => {
      if (!allowCopy) throw new Error('复制受限');
      copies.push(text);
    });
    await page.addInitScript(`
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: text => window.recordCopy(text) } });
      document.execCommand = () => false;
    `);
    const projects = [{ id: 'demo', name: '示例' }, { id: 'other', name: '其他' }];
    const pathToActivate = '/activate#invite=fixture';
    let attempts = 0;
    const createdRoles: string[] = [];
    await page.route('**/*', serve((route, api) => {
      const req = route.request();
      if (req.method() === 'GET') return route.fulfill({ json: { users: [], sessions: [], requests: [], projects } });
      writes.push(req.method() + ' ' + api);
      if (req.method() === 'POST' && api === '/api/auth/users') {
        createdRoles.push(req.postDataJSON().role);
        return route.fulfill({ json: { user: { id: 'new', username: 'example' },
          invitation: { path: pathToActivate, expiresAt: '2099-01-01T00:00:00Z' } } });
      }
      if (req.method() !== 'PUT' || api !== '/api/auth/users/new/projects') return route.fulfill({ status: 404 });
      if (++attempts === 1) return route.fulfill({ status: 409, json: { error: '暂时无法保存' } });
      return route.fulfill({ json: { ...req.postDataJSON(), projects } });
    }));
    for (const owner of [false, true]) {
      await page.goto('https://cds.example.test/' + (owner ? '?owner' : ''));
      await page.getByRole('button', { name: owner ? '示例 项目操作' : '示例 项目导航' }).click();
      const cells = page.getByRole('group', { name: '项目功能' }).getByRole('menuitem');
      await cells.first().waitFor();
      const positions = await cells.evaluateAll(items => items.map(el => {
        const { left, top } = el.getBoundingClientRect();
        return [left, top];
      }));
      expect(positions).toHaveLength(9);
      for (const axis of [0, 1]) expect(new Set(positions.map(p => p[axis])).size).toBe(3);
      expect(await cells.evaluateAll(items => items.map(el => el.getAttribute('href')))).toEqual([
        '/branches/demo', '/release-center?project=demo', '/task-schedule?project=demo', '/reports?project=demo',
        '/status/demo', '/perf?project=demo', '/code-reviews?project=demo', '/engineering-planning?project=demo', '/design?project=demo',
      ]);
      expect(await page.getByRole('menuitem', { name: '删除项目' }).count()).toBe(owner ? 1 : 0);
      await cells.first().focus();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowDown');
      expect(await cells.nth(4).evaluate(el => el === document.activeElement)).toBe(true);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: '邀请成员' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('用户名').fill('example');
      expect(await dialog.locator('select').count()).toBe(0);
      expect(await dialog.getByRole('radio', { name: '管理员' }).count()).toBe(owner ? 1 : 0);
      if (!owner) continue;
      await dialog.getByText('初始口令', { exact: true }).click();
      await dialog.getByLabel('设置初始口令').waitFor();
      await dialog.getByText('邀请链接', { exact: true }).click();
      await dialog.getByText('示例', { exact: true }).click();
      await dialog.getByText('自动授权未来所有项目').click();
      await dialog.getByRole('button', { name: '创建并复制邀请链接' }).click();
      const retry = dialog.getByRole('button', { name: '重试项目授权' });
      await retry.waitFor();
      expect(copies).toEqual([]);
      await retry.click();
      await dialog.getByText(/邀请链接已复制/).waitFor();
      expect(copies).toEqual(['https://cds.example.test' + pathToActivate]);
      expect(writes).toEqual(['POST /api/auth/users', 'PUT /api/auth/users/new/projects', 'PUT /api/auth/users/new/projects']);
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      allowCopy = false;
      await dialog.getByRole('button', { name: '再次复制' }).click();
      await dialog.getByText(/浏览器未允许自动复制/).waitFor();
      expect(await dialog.getByLabel('一次性激活链接').inputValue()).toBe(copies[0]);
      expect(writes).toHaveLength(3);
      expect(copies).toHaveLength(1);
    }

    // The role-switch must discard the stale member selection at submit time.
    allowCopy = true;
    await page.goto('https://cds.example.test/?admin');
    await page.getByRole('button', { name: '邀请成员' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('用户名').fill('next-admin');
    await dialog.getByText('示例', { exact: true }).click();
    await dialog.getByText('管理员', { exact: true }).click();
    await dialog.getByText(/管理员可管理全部现有及未来项目/).waitFor();
    expect(await dialog.getByText('自动授权未来所有项目').count()).toBe(0);
    await dialog.getByRole('button', { name: '创建并复制邀请链接' }).click();
    await dialog.getByText(/激活后可管理全部项目/).waitFor();
    expect(createdRoles).toEqual(['member', 'admin']);
    expect(writes.slice(3)).toEqual(['POST /api/auth/users']);
  } finally { await browser.close(); }
}, 30_000);

it('激活时密码被拒后原地重试，只有结果未知时才建议登录核对', async () => {
  const { browser, serve } = await browserFixture(`
      import { createRoot } from 'react-dom/client';
      import { MemoryRouter } from 'react-router-dom';
      import { AccountActivationPage } from './src/pages/AccountActivationPage';
      createRoot(document.getElementById('root')).render(
        <MemoryRouter initialEntries={['/activate#invite=fixture']}><AccountActivationPage /></MemoryRouter>
      );
  `);
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(6_000);
    const policy = '口令需为 8–512 位且不含换行';
    let attempts = 0;
    const createdRoles: string[] = [];
    await page.route('**/*', serve((route, pathname) => {
      if (pathname === '/api/auth/invitations/preview') return route.fulfill({ json: { username: 'example', providers: {} } });
      if (pathname !== '/api/auth/invitations/activate') return route.fulfill({ status: 404 });
      attempts++;
      if (attempts === 1) return route.fulfill({ status: 400, json: { code: 'password_too_short', error: policy } });
      if (attempts === 2) return route.fulfill({ status: 503, json: { code: 'invitation_unavailable' } });
      return route.fulfill({ json: { user: { username: 'example' } } });
    }));
    await page.goto('https://cds.example.test/activate');
    const submit = page.getByRole('button', { name: '设置密码并激活账号' });
    const password = page.getByLabel('设置新密码', { exact: true });
    await password.fill('fixture-first');
    await submit.click();
    const alert = page.getByRole('alert');
    expect(await alert.textContent()).toBe(policy);
    expect(await page.getByRole('link', { name: '前往登录' }).count()).toBe(0);
    await password.fill('fixture-second');
    await submit.click();
    await alert.getByRole('link', { name: '前往登录' }).waitFor();
    expect(await alert.textContent()).toContain('无法确认');
    await submit.click();
    await page.getByRole('heading', { name: '账号已激活' }).waitFor();
    expect(attempts).toBe(3);
  } finally { await browser.close(); }
}, 30_000);

const projectActivityFixture = () => browserFixture(`
    import { createRoot } from 'react-dom/client';
    import { MemoryRouter } from 'react-router-dom';
    import { ProjectActivityPage } from './src/pages/ProjectActivityPage';
    const area = location.pathname.slice(1);
    createRoot(document.getElementById('root')).render(
      <MemoryRouter initialEntries={[location.pathname + '?project=demo']}>
        <ProjectActivityPage area={area} />
      </MemoryRouter>
    );
  `);

it('成员从验收中心打开报告证据时保留阅读器隔离', async () => {
  const { browser, serve } = await projectActivityFixture();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(6_000);
    const evidence = 'https://evidence.example.test/shot';
    await page.context().route(evidence, route => route.fulfill({ contentType: 'text/plain; charset=utf-8', body: '验收截图' }));
    await page.route('**/*', serve((route, path) => {
      if (path === '/api/projects') return route.fulfill({ json: { projects: [{ id: 'demo', name: '示例' }] } });
      if (path.startsWith('/api/projects/demo/activity/')) return route.fulfill({ json: {
        projectId: 'demo', reports: [{ id: 'r1', title: '示例报告', format: 'html', verdict: 'fail', updatedAt: '2026-12-21' }],
      } });
      if (path === '/api/reports/r1/raw') return route.fulfill({ contentType: 'text/html',
        body: '<a href="' + evidence + '" target="_blank" rel="noopener noreferrer">查看证据</a>' });
      return route.fulfill({ json: {} });
    }));
    for (const area of ['reports']) {
      await page.goto('https://cds.example.test/' + area);
      await page.getByRole('button', { name: '查看报告' }).click();
      const frame = page.locator('iframe[title="示例报告"]');
      const permissions = (await frame.getAttribute('sandbox'))?.split(' ');
      expect(permissions).toContain('allow-popups');
      expect(permissions).not.toContain('allow-same-origin');
      const [popup] = await Promise.all([
        page.context().waitForEvent('page', { timeout: 6_000 }),
        frame.contentFrame().getByRole('link', { name: '查看证据' }).click(),
      ]);
      await popup.waitForURL(evidence, { waitUntil: 'domcontentloaded', timeout: 6_000 });
      expect(popup.url()).toBe(evidence);
      expect(await popup.locator('body').textContent()).toContain('验收截图');
      expect(await popup.evaluate(() => window.opener === null)).toBe(true);
      await popup.close();
    }
  } finally { await browser.close(); }
}, 30_000);

it('监控中心轮询短暂失败时保留报告并标记旧数据，恢复后移除提示，撤权后清空', async () => {
  const { browser, serve } = await projectActivityFixture();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(6_000);
    await page.clock.install();
    let response: number | 'offline' = 200;
    await page.route('**/*', serve((route, path) => {
      if (path === '/api/projects') return route.fulfill({ json: { projects: [{ id: 'demo', name: '示例' }] } });
      if (path === '/api/reports/r1/raw') return route.fulfill({ contentType: 'text/html', body: '<p>报告详情</p>' });
      if (path === '/api/projects/demo/activity/status') {
        if (response === 'offline') return route.abort('internetdisconnected');
        if (response !== 200) return route.fulfill({ status: response, json: { error: '读取失败' } });
        return route.fulfill({ json: {
          projectId: 'demo', reports: [{ id: 'r1', title: '示例报告', format: 'html', verdict: 'fail', updatedAt: '2026-12-21' }],
        } });
      }
      return route.fulfill({ json: {} });
    }));
    await page.goto('https://cds.example.test/status');
    await page.getByRole('button', { name: '查看报告' }).click();
    const frame = page.frameLocator('iframe[title="示例报告"]');
    await frame.getByText('报告详情').waitFor();
    const stale = page.getByText(/显示上次成功读取的记录/);
    for (const failure of ['offline', 503] as const) {
      response = failure;
      await page.clock.fastForward(30_000);
      await stale.waitFor();
      expect(await frame.getByText('报告详情').isVisible()).toBe(true);
      response = 200;
      await page.clock.fastForward(30_000);
      await stale.waitFor({ state: 'detached' });
      expect(await frame.getByText('报告详情').isVisible()).toBe(true);
    }
    response = 403;
    await page.clock.fastForward(30_000);
    await page.getByRole('alert').filter({ hasText: '核对项目权限' }).waitFor();
    expect(await page.locator('iframe').count()).toBe(0);
    expect(await page.getByText('示例报告').count()).toBe(0);
  } finally { await browser.close(); }
}, 30_000);
