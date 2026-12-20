import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('运维代码在加载时首读负载，请求榜只在选中时加载，离开取消，重试能恢复', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { MemoryRouter, Routes, Route } from 'react-router-dom';
        import { ConsoleAuthContext } from './src/lib/consoleAuthContext';
        import { BranchListPage } from './src/pages/BranchListPage';
        import { useState } from 'react';
        function Harness() {
          const [id, change] = useState('admin');
          window.changeAccount = change;
          const status = {enabled: true, user: {id, isSystemOwner: true}};
          return <MemoryRouter initialEntries={['/branches/demo']}>
            <ConsoleAuthContext.Provider value={{status, pending:false}}>
              <Routes><Route path="/branches/:projectId" element={<BranchListPage />} /></Routes>
            </ConsoleAuthContext.Provider>
          </MemoryRouter>;
        }
        createRoot(document.getElementById('root')).render(<Harness />);
      `,
    },
    alias: { '@': path.resolve('web/src') }, define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'empty', '.svg': 'dataurl', '.webp': 'dataurl' },
    format: 'esm', jsx: 'automatic', bundle: true, write: false, splitting: true, outdir: 'out',
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  let release!: () => void;
  const panel = new Promise<void>(resolve => { release = resolve; });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(7500);
    const errors: string[] = [];
    let live = 0, panels = 0, chunks = 0;
    page.on('pageerror', e => errors.push(e.message));
    await page.clock.install();
    await page.addInitScript(() => {
      const original = window.fetch;
      const stats = { reads: 0, aborted: 0 };
      Object.assign(window, { requestOverview: stats });
      window.fetch = (input, init) => {
        if (!String(input).includes('/api/perf/overview')) return original(input, init);
        stats.reads++;
        if (stats.reads === 1) return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            stats.aborted++;
            reject(new DOMException('cancelled', 'AbortError'));
          }, { once: true });
        });
        return original(input, init);
      };
    });
    const stats = () => page.evaluate(() => (window as any).requestOverview);
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url());
      const api = url.pathname.replace(/^\/_cds\//, '/');
      if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module" src="/stdin.js"></script>' });
      const file = path.basename(api);
      if (file.startsWith('MonitoringDialog-')) { panels++; await panel; }
      if (file.startsWith('RequestOverview-')) chunks++;
      const resource = bundle.outputFiles.find(item => path.basename(item.path) === file);
      if (resource) return route.fulfill({ contentType: 'text/javascript', body: resource.text });
      if (api === '/api/auth/status') return route.fulfill({ json: {
        enabled: true, user: { id: live > 1 ? 'other' : 'admin', isSystemOwner: true },
      } });
      if (api === '/api/projects/demo') return route.fulfill({ json: { id: 'demo', name: 'demo', branchPreview: { mode: 'multi', address: {} } } });
      if (api === '/api/branches') return route.fulfill({ json: { branches: [{ id: 'latest', projectId: 'demo', branch: 'latest', status: 'stopped', services: {} }] } });
      if (api === '/api/cds-system/perf-health') {
        live++;
        return route.fulfill({ json: {
          host: { loadPercent: 30 + live, cores: 4, loadAvg1: 1, memPercent: 43 },
          containers: { running: 2 }, scheduler: {}, warnings: [], build: [], generatedAt: new Date().toISOString(),
        } });
      }
      if (api.endsWith('/diagnostics/operation-hotspots')) {
        const at = new Date().toISOString();
        const frame = { startedAt: at, durationMs: 2000, rows: [] };
        const row = { count: 2, totalMs: 44, maxMs: 32, errors: 0, documents: 10, maxDocuments: 6 };
        return route.fulfill({ json: {
          generatedAt: at, builds: null, services: null,
          requests: { current:frame, previous:null, active:[] },
          thread: { current:frame, previous:null, streams:0, eventLoop:{samples:0, p99Ms:0} },
          database: {
            current: {...frame, rows:[{...row, name:'分支状态'}, {...row, name:'部署记录', totalMs:35, documents:410, maxDocuments:300}]},
            previous: null, active: [],
            startup: {...frame, rows:[{...row, name:'设计稿修订', errors:1}]},
          },
        } });
      }
      if (api.includes('/diagnostics/ops-')) return route.fulfill({ status: 503, json: {} });
      if (api === '/api/perf/overview') return route.fulfill({ json: { sampleSize: 601, durationSampleSize: 571 } });
      return route.fulfill({ json: {} });
    });
    await page.goto('https://cds.example.test/branches/demo');
    await page.locator('[data-branch-card-id="latest"]').waitFor();
    await expect.poll(() => live).toBe(1);
    await page.clock.fastForward(5200);
    const ops = page.getByRole('button', { name: '运维', exact: true }).first();
    await ops.hover();
    await expect.poll(() => panels).toBe(1);
    expect(live).toBe(1);
    await ops.click();
    await expect.poll(() => live).toBe(2);
    expect(await stats()).toEqual({ reads: 0, aborted: 0 });
    release();
    const current = page.locator('[data-ops-current]');
    await current.getByText('32%', { exact: true }).waitFor();
    expect(live).toBe(2);
    expect(chunks).toBe(0);
    expect(await stats()).toEqual({ reads: 0, aborted: 0 });
    await page.evaluate(() => (window as any).changeAccount('other'));
    // Changing identities discards the old route, including the open dialog.
    await page.getByRole('dialog', { name: '运维面板' }).waitFor({ state: 'detached' });
    await expect.poll(() => live).toBe(3);
    await ops.click();
    await current.getByText('33%', { exact: true }).waitFor();
    expect(live).toBe(3);
    const tab = page.getByRole('tab', { name: '请求观测', exact: true });
    await tab.click();
    await expect.poll(stats).toEqual({ reads: 1, aborted: 0 });
    expect(chunks).toBe(1);
    await page.getByRole('tab', { name: '性能', exact: true }).click();
    await current.waitFor();
    await expect.poll(stats).toEqual({ reads: 1, aborted: 1 });
    await tab.click();
    await page.getByText('601', { exact: true }).first().waitFor();
    await page.getByTitle('刷新请求观测').click();
    await expect.poll(stats).toEqual({ reads: 3, aborted: 1 });
    await page.getByRole('tab', { name: '资源热点', exact: true }).click();
    const database = page.getByRole('region', { name: 'MongoDB 批量读取' });
    await database.getByText('分支状态', { exact: true }).waitFor();
    expect(await database.getByRole('listitem').first().textContent()).toContain('分支状态');
    await database.getByRole('button', { name: '读取行数' }).click();
    expect(await database.getByRole('listitem').first().textContent()).toContain('部署记录');
    await database.getByRole('button', { name: '启动后 2 分钟' }).click();
    await database.getByText('设计稿修订', { exact: true }).waitFor();
    expect(await database.textContent()).toContain('失败 1 次');
    await page.getByRole('button', { name: '上一窗口', exact:true }).click();
    await database.getByText('尚未形成上一窗口', { exact:true }).waitFor();
    await page.keyboard.press('Escape');
    await tab.waitFor({ state: 'hidden' });
    await page.clock.fastForward(31_000);
    expect(await stats()).toEqual({ reads: 3, aborted: 1 });
    expect(errors).toEqual([]);
  } finally { release(); await browser.close(); }
}, 40_000);
