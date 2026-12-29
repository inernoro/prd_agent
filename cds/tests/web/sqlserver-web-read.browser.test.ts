import path from 'node:path';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

const web = createRequire(path.resolve('web/package.json'));

it('目录选中共享 SQL Server，浏览器查表、结束、到期和切换实例', async () => {
  const bundle = await build({
    stdin: { resolveDir: path.resolve('web'), loader: 'tsx', contents: `
      import { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { DatabaseDirectoryDialog } from './src/components/branch/DatabaseDirectoryDialog';
      import { SqlServerWebReadPanel } from './src/components/branch/SqlServerWebReadPanel';
      import { buildBranchResources } from './src/lib/resources';
      const branchId = 'cac-feature', branchName = 'feature/goose-migrations';
      const resources = buildBranchResources({ branchId, branchName, services: {}, profiles: [],
        infraServices: ['pv-cac-sql', 'other'].map(id => ({ id, dockerImage: 'mcr.microsoft.com/mssql/server:2022-latest',
          status: 'running', containerPort: 1433 })) });
      function App() {
        const [selection, setSelection] = useState(null);
        if (!selection) return <DatabaseDirectoryDialog open onOpenChange={() => {}}
          loading={false} entries={resources.filter(r => r.kind === 'database').map(resource => ({ branchId, branchName, resource }))}
          onOpen={(entry, tab) => { if (tab === 'data') setSelection(entry.resource); }} />;
        return <main><button onClick={() => setSelection(resources.find(r => r.serviceName === 'other'))}>切换资源</button>
          <SqlServerWebReadPanel resource={selection} /></main>;
      }
      createRoot(document.getElementById('root')).render(<App />);
    ` },
    alias: { '@': path.resolve('web/src') }, jsx: 'automatic', format: 'esm', bundle: true, write: false,
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'empty', '.svg': 'dataurl', '.webp': 'dataurl' },
  });
  const { css } = await web('postcss')([web('tailwindcss')({
    ...web('tailwindcss/loadConfig')(path.resolve('web/tailwind.config.js')),
    content: ['web/src/components/branch/{DatabaseDirectoryDialog,SqlServerWebReadPanel}.tsx', 'web/src/components/ui/{dialog,button}.tsx'],
  })]).process(await readFile('web/src/index.css', 'utf8'), { from: path.resolve('web/src/index.css') });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    for (const [theme, width] of [['light', 390], ['dark', 1280]] as const) {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      page.setDefaultTimeout(5_000);
      const errors: string[] = [], closed: string[] = [];
      let opens = 0;
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body:
          `<!doctype html><html data-theme="${theme}"><head><meta charset="utf-8"><style>${css}</style></head>
          <body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>` });
        if (url.pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
        if (url.pathname.endsWith('/data/sqlserver-read')) {
          const args = request.postDataJSON();
          if (url.pathname.includes('infra%3Aother')) return route.fulfill({ status: 403, json: { error: '此分支没有读表授权。' } });
          expect(url.pathname).toMatch(/\/api\/branches\/cac-feature\/resources\/infra%3Apv-cac-sql\/data\/sqlserver-read$/);
          if (args.action === 'catalog') return route.fulfill({ json: { databases: ['first', 'fangwei_ym_db'] } });
          if (args.action === 'open') {
            expect(args.database).toBe('fangwei_ym_db');
            opens++;
            return route.fulfill({ json: { id: String(opens), database: args.database,
              expiresAt: Date.now() + (opens === 2 ? 1300 : 300000), tables: [{ id: 4, schema: 'dbo', name: 'Activity' }] } });
          }
          if (args.action === 'read') {
            expect(args.tableId).toBe(4);
            return route.fulfill({ json: { columns: ['活动名称', '备注'], rows: [['周末活动', null], ['新品体验', '报名中']] } });
          }
          if (args.action === 'close') {
            closed.push(args.id);
            return route.fulfill({ json: { ended: true } });
          }
        }
        return route.abort();
      });
      await page.goto('http://fixture.test/');
      await page.getByLabel('搜索数据库或分支').fill('pv-cac');
      await page.getByText(/项目共享/).waitFor();
      expect(await page.getByText('备份 / 克隆').count()).toBe(0);
      await page.getByRole('button', { name: '网页临时只读' }).click();
      const start = page.getByRole('button', { name: '开始只读访问' });
      await start.waitFor();
      expect(await start.isDisabled()).toBe(true);
      await page.getByRole('combobox', { name: '数据库' }).selectOption('fangwei_ym_db');
      await start.click();
      await page.getByRole('button', { name: '查询数据' }).click();
      await page.getByText('周末活动').waitFor();
      await page.getByLabel('筛选本次结果').fill('新品');
      await page.getByText('显示 1 / 2 行').waitFor();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.getByText('结束访问', { exact: true }).click();
      await page.getByText('已结束只读访问。').waitFor();
      expect(await page.getByText('新品体验').count()).toBe(0);
      await start.click();
      await page.getByText(/访问已到期/).waitFor();
      await start.click();
      await page.getByText('查询数据').waitFor();
      await page.getByText('切换资源').click();
      await page.getByRole('alert').waitFor();
      expect(await page.getByText('查询数据').count()).toBe(0);
      expect(closed).toEqual(['1', '3']);
      expect(errors).toEqual([]);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}, 60_000);
