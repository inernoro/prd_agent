import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('签发回执不确定时弹窗关闭仍展示核对入口，换页不能隐去风险或重复签发', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { MemoryRouter } from 'react-router-dom';
        import { ConsoleAuthContext } from './src/lib/consoleAuthContext';
        import { AccessKeysTab } from './src/pages/cds-settings/tabs/AccessKeysTab';
        const root = createRoot(document.getElementById('root'));
        const status = {enabled:true, user:{id:'owner-fixture'}};
        let n = 0;
        window.mountKeys = () => root.render(<MemoryRouter><ConsoleAuthContext.Provider value={{status}}>
          <AccessKeysTab key={++n} onToast={() => {}} />
        </ConsoleAuthContext.Provider></MemoryRouter>);
        window.mountKeys();
      `,
    },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    alias: { '@': path.resolve('web/src') }, jsx: 'automatic', loader: { '.css': 'empty', '.svg': 'dataurl' },
    bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage();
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
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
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
    const refresh = page.waitForResponse(r => r.url().endsWith('/global-agent-keys/catalog'));
    await page.evaluate(() => (window as any).mountKeys());
    await refresh;
    await button('我已核对并处理，重新准备签发').waitFor();
    expect(await pending.isVisible()).toBe(true);
    expect(await button('签发待核对').isDisabled()).toBe(true);
    expect(count).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 25_000);
