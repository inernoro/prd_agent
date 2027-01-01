import path from 'node:path';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

const web = createRequire(path.resolve('web/package.json'));

it('MongoDB 工作台按需读实例内存，集合和已执行的 find 都能独立翻页', async () => {
  const bundle = await build({
    stdin: { resolveDir: path.resolve('web'), loader: 'tsx', contents: `
      import { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { MemoryRouter } from 'react-router-dom';
      import { DatabaseDirectoryDialog } from './src/components/branch/DatabaseDirectoryDialog';
      import { ResourceDataPanel } from './src/components/BranchDetailDrawer';
      import { buildBranchResources } from './src/lib/resources';
      const branchId = 'demo-branch', branchName = 'feature/memory';
      const resources = buildBranchResources({ branchId, branchName, services: {}, profiles: [],
        infraServices: [{id:'demo-mongo',dockerImage:'mongo:8',status:'running',containerPort:27017}] });
      function App() {
        const [resource, select] = useState(null);
        if (resource) return <ResourceDataPanel resource={resource} onWorkbenchDismiss={() => select(null)} />;
        return <DatabaseDirectoryDialog open onOpenChange={() => {}} loading={false}
          entries={resources.map(resource => ({branchId, branchName, resource}))}
          onOpen={(entry, tab) => { if (tab === 'data') select(entry.resource); }} />;
      }
      createRoot(document.getElementById('root')).render(<MemoryRouter><App /></MemoryRouter>);
    ` },
    alias: { '@': path.resolve('web/src') }, jsx: 'automatic', format: 'esm', bundle: true, write: false,
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'empty', '.svg': 'dataurl', '.webp': 'dataurl' },
  });
  const { css } = await web('postcss')([web('tailwindcss')({
    ...web('tailwindcss/loadConfig')(path.resolve('web/tailwind.config.js')),
    content: ['web/src/components/{BranchDetailDrawer,branch/DatabaseDirectoryDialog,branch/MongoMemory,ui/dialog,ui/button}.tsx'],
  })]).process(await readFile('web/src/index.css', 'utf8'), { from: path.resolve('web/src/index.css') });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    for (const [theme, width, height] of [['light', 375, 812], ['dark', 390, 844], ['light', 1440, 900], ['dark', 1440, 900]] as const) {
      const mobile = width < 1024;
      const page = await browser.newPage({ viewport: { width, height }, hasTouch: mobile });
      page.setDefaultTimeout(7000);
      const errors: string[] = [], queries: { command: string; offset: number }[] = [];
      let samples = 0;
      const exerciseReload = width === 1440 && theme === 'light';
      let written = false, lateCommit = false;
      let finishWrite!: () => void;
      const writeGate = new Promise<void>(resolve => { finishWrite = resolve; });
      let completeTree!: () => void;
      const treeGate = new Promise<void>(resolve => { completeTree = resolve; });
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body:
          `<!doctype html><html data-theme="${theme}"><head><meta charset="utf-8"><style>${css}</style></head>
          <body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>` });
        if (url.pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
        const action = url.pathname.split('/data/mongo/')[1];
        if (action === 'databases') return route.fulfill({ json: {
          databases: exerciseReload ? [{ name: 'demo' }, { name: 'archive' }] : [{ name: 'demo' }], currentDatabase: 'demo' } });
        if (action === 'collections') {
          if (url.searchParams.get('database') === 'archive') {
            await treeGate;
            return route.fulfill({ json: { collections: [{ name: 'history' }, { name: 'inventory' }] } });
          }
          const collections = [{ name: 'orders' }];
          if (written) collections.push({ name: 'new_items' });
          if (lateCommit) collections.push({ name: 'late_items' });
          return route.fulfill({ json: { collections } });
        }
        if (exerciseReload && action === 'write') {
          if (written) {
            await writeGate;
            lateCommit = true;
          }
          written = true;
          return route.fulfill({ json: { action: 'insertOne', result: { acknowledged: true } } });
        }
        if (action === 'memory') {
          samples++;
          if (samples > 1) return route.fulfill({ status: 403, json: { error: 'denied' } });
          return route.fulfill({ json: { scope: 'instance', sampledAt: new Date().toISOString(), rssMiB: 185,
            wiredTiger: { usedBytes: 67108864, maxBytes: 268435456, dirtyBytes: 0, pagesRead: 57, pagesWritten: 32 } } });
        }
        if (action === 'command' || action === 'documents') {
          if (action === 'command') queries.push(req.postDataJSON());
          if (action === 'command' && req.postDataJSON().database === 'archive') {
            return route.fulfill({ json: { collection: 'inventory', documents: [{ item: '查询结果已保留' }] } });
          }
          const offset = action === 'documents' ? Number(url.searchParams.get('offset')) : req.postDataJSON().offset;
          return route.fulfill({ json: { collection: 'orders', offset, limit: 50, nextOffset: offset ? null : 50,
            documents: Array.from({ length: offset ? 2 : 50 }, (_, i) => ({ order: '订单 ' + (offset + i + 1), channel: '预览' })) } });
        }
        if (req.method() !== 'GET') errors.push(req.method() + ' ' + url.pathname);
        return route.fulfill({ json: {} });
      });
      try {
        await page.goto('https://cds.example.test/branches');
        const button = (name: string) => page.getByRole('button', { name, exact: true });
        const activate = async (name: string) => {
          const control = button(name);
          if (!mobile) return control.click();
          const size = await control.evaluate(node => [node.offsetWidth, node.offsetHeight]);
          expect(Math.min(...size), name).toBeGreaterThanOrEqual(44);
          await control.tap();
        };
        const switchPane = async (name: RegExp) => {
          if (!mobile) return;
          const tab = page.getByRole('tab', { name });
          await tab.tap();
          expect(await tab.getAttribute('aria-selected')).toBe('true');
        };
        await activate('操作面板');
        await page.getByText('订单 1', { exact: true }).waitFor();
        await switchPane(/^库与集合/);
        expect(samples).toBe(0);
        await activate('查看实例内存 · RSS / WiredTiger');
        const panel = page.getByRole('region', { name: 'MongoDB 实例内存' });
        await panel.getByText('约 185 MiB').waitFor();
        expect(await panel.innerText()).toContain('64 MiB / 256 MiB');
        expect(await panel.innerText()).toContain('0 MiB');
        expect(await panel.innerText()).toContain('25%');
        const details = panel.locator('summary');
        await details.click();
        expect(await panel.innerText()).toContain('读入 57');
        await details.click();
        if (process.env.CDS_APPROVAL_EVIDENCE) await page.screenshot({ path: path.join(process.env.CDS_APPROVAL_EVIDENCE, (mobile ? 'mongo-' : 'mongo-wide-') + theme + '.png') });
        await switchPane(/^查询与结果/);
        await activate('下一页');
        await page.getByText('订单 51', { exact: true }).waitFor();
        expect(await button('下一页').isDisabled()).toBe(true);
        expect(await page.locator('tbody tr').first().locator('td').first().innerText()).toBe('51');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await activate('上一页');
        await page.getByText('订单 1', { exact: true }).waitFor();
        await activate('执行');
        await activate('下一页');
        await page.getByText('订单 51', { exact: true }).waitFor();
        expect(queries.map(q => q.offset)).toEqual([0, 50]);
        expect(queries[1].command).toBe(queries[0].command);
        await switchPane(/^库与集合/);
        await activate('刷新实例内存');
        await panel.getByRole('alert').waitFor();
        expect(await panel.innerText()).not.toContain('185 MiB');
        expect(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        if (exerciseReload) {
          const editor = page.locator('textarea').first();
          const draft = 'db.orders.find({paid: true}).limit(20)';
          await editor.fill(draft);
          const form = page.locator('details').filter({ hasText: '结构化写入（insertOne' });
          await form.locator('summary').click();
          await form.locator('select').selectOption('insertOne');
          await form.locator('textarea').fill('{"item":"fixture"}');
          await form.getByPlaceholder(/输入资源名确认/).fill('demo-mongo');
          await activate('执行写入');
          await button('new_items').waitFor();
          expect(await editor.inputValue()).toBe(draft);
          await form.locator('summary').click();

          // A new query may finish before the tree. Neither response should cancel the other.
          await page.getByRole('button', { name: /archive/ }).click();
          await page.getByText('读取 collection...', { exact: true }).waitFor();
          expect(await button('orders').count()).toBe(0);
          await editor.fill('db.inventory.find({}).limit(1)');
          await activate('执行');
          await page.getByText('查询结果已保留').waitFor();
          completeTree();
          await button('inventory').waitFor();
          expect(await page.getByText('查询结果已保留').isVisible()).toBe(true);
          expect(await editor.inputValue()).toBe('db.inventory.find({}).limit(1)');

          // Begin another write, leave and return before the commit. It must invalidate the new tree too.
          const demo = page.getByRole('button', { name: /demo/ });
          await demo.click();
          await page.getByText('订单 1', { exact: true }).waitFor();
          await form.locator('summary').click();
          await form.getByPlaceholder(/^collection/).fill('late_items');
          const sent = page.waitForRequest('**/data/mongo/write');
          await activate('执行写入');
          await sent;
          await page.getByRole('button', { name: /archive/ }).click();
          await button('history').waitFor();
          await demo.click();
          await button('new_items').waitFor();
          expect(await button('late_items').count()).toBe(0);
          const recent = 'db.orders.find({paid: false}).limit(50)';
          await editor.fill(recent);
          await activate('执行');
          await activate('下一页');
          await page.getByText('订单 51', { exact: true }).waitFor();
          finishWrite();
          await button('late_items').waitFor();
          expect(await editor.inputValue()).toBe(recent);
          expect(await page.getByText('订单 51', { exact: true }).isVisible()).toBe(true);
        }
        await activate('关闭工作台');
        await button('操作面板').waitFor();
        expect(errors).toEqual([]);
      } catch (error) {
        if (errors.length) throw new Error(errors.join(', '));
        throw error;
      } finally { completeTree(); finishWrite(); await page.close(); }
    }
  } finally { await browser.close(); }
}, 120_000);
