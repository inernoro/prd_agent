import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('历史模块挂起或返回空 400 时，内存准入和告警仍能查看、刷新和跳转', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { ConsoleAuthContext } from './src/lib/consoleAuthContext';
        import { MonitoringDialog } from './src/components/monitoring/MonitoringDialog';
        import { setHealingEndpoint } from './src/lib/healing-observations';
        setHealingEndpoint('/api/healing/observations');
        const status = { enabled: true, user: { id:'owner', isSystemOwner:true }};
        createRoot(document.getElementById('root')).render(
          <ConsoleAuthContext.Provider value={{status, pending:false}}>
            <MonitoringDialog open projectId="demo" onOpenChange={()=>{}} />
          </ConsoleAuthContext.Provider>);
      `,
    },
    alias: { '@': path.resolve('web/src') }, define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'empty', '.svg': 'dataurl' },
    format: 'esm', jsx: 'automatic', bundle: true, write: false, splitting: true, outdir: 'out',
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  let release!: () => void;
  const stalled = new Promise<void>(done => { release = done; });
  try {
    const page = await browser.newPage({ viewport: {width:390, height:844} });
    page.setDefaultTimeout(5200);
    let requests = 0, history = 0;
    const errors: string[] = [];
    const observations: unknown[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url());
      if (req.resourceType() === 'document') return route.fulfill({
        contentType: 'text/html', body: '<div id="root"></div><script type="module" src="/stdin.js"></script>',
      });
      if (url.pathname === '/api/healing/observations' && req.method() === 'POST') {
        observations.push(req.postDataJSON());
        return route.fulfill({ status: 204 });
      }
      const filename = path.basename(url.pathname);
      if (filename.startsWith('OpsOverview-')) {
        history++;
        await stalled;
        return route.fulfill({ status: 400, body: '' });
      }
      const chunk = bundle.outputFiles.find(file => path.basename(file.path) === filename);
      if (chunk) return route.fulfill({ contentType:'text/javascript', body:chunk.text });
      if (url.pathname.endsWith('/perf-health')) return route.fulfill({ json:{
        host:{loadPercent:39,cores:2,loadAvg1:0.8,memPercent:60}, containers:{running:5}, build:[],
        generatedAt:new Date().toISOString(),
        scheduler:{wired:true,enabled:true,hotCount:2,idleTTLSeconds:86400,
          memoryCapacity: ++requests > 2 ? null : {usedMB:requests === 1 ? 2048 : 3072,limitMB:4096}},
        warnings:[{level:'warning', code:'build-throttled-by-load', message:'任务等待内存'}],
      } });
      return route.fulfill({ json:{} });
    });
    await page.goto('https://cds.example.test/');
    const dialog = page.getByRole('dialog', {name:'运维面板'});
    await dialog.locator('[data-ops-current]').waitFor();
    await expect.poll(() => history).toBe(1);
    await dialog.getByText(/按内存准入.*2\.0.*4\.0/).waitFor();
    await dialog.getByText('任务等待内存').waitFor();
    expect(observations).toEqual([]);
    release();
    await dialog.getByRole('alert').filter({hasText:'历史与操作'}).waitFor();
    await dialog.getByRole('button', {name:'刷新',exact:true}).click();
    await dialog.getByText(/按内存准入.*3\.0.*4\.0/).waitFor();
    expect(await dialog.getByText('预览调度',{exact:true}).count()).toBe(1);
    expect(await dialog.getByText(/空闲回收.*1440/).count()).toBe(1);
    expect(requests).toBe(2);
    await dialog.getByRole('button', {name:'刷新',exact:true}).click();
    await dialog.getByText('正在等待内存容量读数').waitFor();
    expect(await dialog.getByText(/按内存准入/).count()).toBe(0);
    expect(history).toBe(1);
    await expect.poll(() => observations).toEqual([{ area:'other', code:'render' }]);
    await dialog.getByRole('button', {name:/任务等待内存/}).click();
    await expect.poll(() => dialog.getByRole('tab',{name:'资源热点'}).getAttribute('aria-selected')).toBe('true');
    expect(errors).toEqual([]);
  } finally {
    release();
    await browser.close();
  }
}, 30_000);
