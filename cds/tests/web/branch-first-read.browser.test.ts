import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import type { BrowserExperience } from '../../src/shared/experience-diagnostics.js';

it('首屏与事件流同时失败，首次读取有终态，原地重试单独记账', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import { MemoryRouter, Routes, Route } from 'react-router-dom';
        import { ConsoleAuthContext } from './src/lib/consoleAuthContext';
        import { BranchListPage } from './src/pages/BranchListPage';
        createRoot(document.getElementById('root')).render(
          <MemoryRouter initialEntries={['/branches/demo']}>
            <ConsoleAuthContext.Provider value={{status:{enabled:true,user:{isSystemOwner:false}},pending:false}}>
              <Routes><Route path="/branches/:projectId" element={<BranchListPage />} /></Routes>
            </ConsoleAuthContext.Provider>
          </MemoryRouter>);
      `,
    },
    alias: { '@': path.resolve('web/src') },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' }, format: 'esm',
    loader: { '.css': 'empty', '.svg': 'dataurl', '.webp': 'dataurl' }, jsx: 'automatic', bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', e => pageErrors.push(e.message));
    page.setDefaultTimeout(8_000);
    const events: BrowserExperience[] = [];
    const writes: string[] = [];
    let documents = 0, reads = 0, online = false, disconnected = false;
    await page.addInitScript(() => { Object.assign(window, { __CDS_EVIDENCE_BUILD__: 'a'.repeat(40) }); });
    await page.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      const api = url.pathname.replace(/^\/_cds\//, '/');
      if (req.resourceType() === 'document') {
        documents++;
        return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module" src="/ui.js"></script>' });
      }
      if (api === '/ui.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
      if (api === '/api/client-performance') {
        const batch = req.postDataJSON().events;
        for (const { sample } of batch) if (sample.kind === 'page' && sample.route === 'branches') events.push(sample);
        return route.fulfill({ json: { acknowledged: batch.map((e: { id: string }) => e.id), rejected: [] } });
      }
      if (req.method() !== 'GET') writes.push(req.method());
      if (api === '/api/branches/stream') {
        disconnected = true;
        return route.fulfill({ status: 503, body: '' });
      }
      if (api === '/api/projects/demo') return route.fulfill({ json: { id: 'demo', name: 'demo', branchPreview: { mode: 'multi', address: {} } } });
      if (api === '/api/branches' && url.searchParams.get('project') === 'demo') {
        reads++;
        if (!online) return route.fulfill({ status: 503, body: '' });
        return route.fulfill({ json: { branches: [{ id: 'latest', projectId: 'demo', branch: 'latest', status: 'stopped', services: {} }] } });
      }
      return route.fulfill({ json: {} });
    });
    await page.goto('https://cds.example.test/branches/demo');
    const retry = page.getByRole('button', { name: '重试加载分支' });
    await retry.waitFor();
    const message = await page.getByRole('alert').filter({ hasText: '分支列表读取失败' }).innerText();
    expect(message).toContain('请稍后重试');
    expect(message).not.toMatch(/HTTP|503|\/api/);
    await expect.poll(() => events.some(e => e.kind === 'page' && e.from === 'navigation' &&
      e.phase === 'error' && e.readFailure?.httpStatus === 503)).toBe(true);
    expect(disconnected).toBe(true);
    expect(reads).toBe(2);
    expect(await page.locator('[aria-label="加载项目与本地分支列表"]').count()).toBe(0);
    online = true;
    await retry.click();
    await page.locator('[data-branch-card-id="latest"]').waitFor();
    await expect.poll(() => events.some(e => e.kind === 'page' && e.from === 'action' && e.phase === 'ready')).toBe(true);
    expect(documents).toBe(1);
    expect(writes).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 40_000);
