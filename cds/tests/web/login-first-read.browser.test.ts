import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

it('登录页并行取回公开配置，表单等会话与首启状态，每次导航重新校验', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import { BrowserRouter, Routes, Route } from 'react-router-dom';
        import { LoginPage } from './src/pages/LoginPage';
        createRoot(document.getElementById('root')).render(<BrowserRouter><Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/project-list" element={<main>test dashboard</main>} />
        </Routes></BrowserRouter>);
      `,
    },
    alias: { '@': path.resolve('web/src') },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' }, format: 'esm',
    loader: { '.css': 'empty', '.svg': 'dataurl', '.webp': 'dataurl' }, jsx: 'automatic', bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  const session = gate(), bootstrap = gate();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const reads: string[] = [], writes: string[] = [], errors: string[] = [];
    let authed = false, firstRun = false, external = false;
    page.on('pageerror', e => errors.push(e.name));
    await page.route('**/*', async route => {
      const req = route.request();
      const p = new URL(req.url()).pathname.replace(/^\/_cds\//, '/');
      if (req.resourceType() === 'document') return route.fulfill({
        contentType: 'text/html', body: '<div id="root"></div><script type="module" src="/ui.js"></script>',
      });
      if (p === '/ui.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
      if (req.method() !== 'GET') writes.push(p);
      reads.push(p);
      if (p === '/api/me') {
        await session.wait;
        return route.fulfill({ status: authed ? 200 : 401, json: {} });
      }
      if (p === '/api/auth/bootstrap-status') {
        await bootstrap.wait;
        return route.fulfill({ json: { needsBootstrap: firstRun } });
      }
      if (p === '/api/auth/public-status') return route.fulfill({ json: {
        mode: external ? 'sso' : 'basic', loginMethods: { local: !external, sso: external },
        sso: { enabled: external, label: 'Test SSO' },
      } });
      if (p === '/api/auth/sign-in-notice') return route.fulfill({ json: { notice: null } });
      return route.fulfill({ status: 404, json: {} });
    });
    const url = 'https://login.example.test/login';
    const pwd = page.locator('input[autocomplete="current-password"]');
    const heading = (name: string) => page.getByRole('heading', { name, exact: true }).waitFor();
    await page.goto(url);
    await expect.poll(() => reads.includes('/api/me')).toBe(true);
    await expect.poll(() => reads.includes('/api/auth/bootstrap-status')).toBe(true);
    expect(reads).toContain('/api/auth/public-status');
    expect(reads).not.toContain('/api/auth/sign-in-notice');
    expect(await pwd.count()).toBe(0);
    session.open();
    await page.locator('[data-auth-form-skeleton]').waitFor();
    expect(await pwd.count()).toBe(0);
    bootstrap.open();
    await heading('登录 CDS 控制台');
    await pwd.waitFor();
    await expect.poll(() => reads.includes('/api/auth/sign-in-notice')).toBe(true);
    for (const endpoint of ['/api/me', '/api/auth/public-status', '/api/auth/bootstrap-status']) {
      expect(reads.filter(r => r === endpoint)).toHaveLength(1);
    }
    reads.length = 0;
    authed = true;
    await page.reload();
    await page.getByText('test dashboard').waitFor();
    expect(reads).not.toContain('/api/auth/sign-in-notice');
    reads.length = 0;
    external = true;
    await page.goto(url + '?choose_account=1');
    await page.getByRole('link', { name: 'Test SSO' }).waitFor();
    expect(await pwd.count()).toBe(0);
    expect(reads).not.toContain('/api/me');
    firstRun = true;
    await page.reload();
    await heading('创建管理员账号');
    expect(await page.getByRole('link', { name: 'Test SSO' }).count()).toBe(0);
    reads.length = 0;
    await page.goto(url + '?recovery=1');
    await heading('申请身份恢复');
    expect(reads).not.toContain('/api/me');
    expect(reads).not.toContain('/api/auth/bootstrap-status');
    expect(errors).toEqual([]);
    expect(writes).toEqual([]);
  } finally {
    session.open();
    bootstrap.open();
    await browser.close();
  }
}, 30_000);
