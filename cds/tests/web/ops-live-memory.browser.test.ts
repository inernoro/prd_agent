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
        scheduler:{wired:true,enabled:true,hotCount:2,idleTTLSeconds:requests >= 2 ? 61 : 86400,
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
    expect(await dialog.getByText(/热池记录/).count()).toBe(1);
    expect(await dialog.getByText(/达到空闲门槛后，内存紧张才休眠/).count()).toBe(1);
    expect(requests).toBe(2);
    await dialog.getByRole('button', {name:'刷新',exact:true}).click();
    await dialog.getByText('正在等待内存容量读数').waitFor();
    expect(await dialog.getByText(/空闲回收.*61 秒/).count()).toBe(1);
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

it('手机展开休眠估算，区分已测占用和缺数，坏的读数只影响该区', async () => {
  const bundle = await build({
    stdin: { resolveDir: path.resolve('web'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { MemoryDetails } from './src/pages/perf/MemoryProgress';
      const root = createRoot(document.getElementById('root'));
      window.show = sleep => root.render(<MemoryDetails report={{timeline:null,current:{
        waiting:2, longestMs:4000, sampledAt:null, sleep,
      }}}/>);
    ` },
    alias: { '@': path.resolve('web/src') }, define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'css', '.svg': 'dataurl' }, jsx:'automatic', bundle:true, write:false, outdir:'out',
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport:{width:360,height:800}, offline:true });
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.setContent('<main id="root" class="sp-memory" style="padding:16px"></main>');
    await page.addStyleTag({content:bundle.outputFiles.find(x=>x.path.endsWith('.css'))!.text});
    await page.addScriptTag({content:bundle.outputFiles.find(x=>x.path.endsWith('.js'))!.text});
    const show = (value:unknown) => page.evaluate(v=>(window as any).show(v),value);
    await show({status:'enabled',tickSeconds:60,tiers:[
      {waitSeconds:0,idleSeconds:86400,candidates:1,measured:1,observedMiB:1400},
      {waitSeconds:120,idleSeconds:43200,candidates:5,measured:4,observedMiB:null},
    ]});
    const table = page.getByRole('table',{name:'当前休眠候选占用'});
    await table.waitFor({timeout:4000});
    expect(await table.innerText()).toMatch(/1\.4 GiB/);
    expect(await table.innerText()).toContain('已测 4/5');
    expect(await page.evaluate(()=>document.body.scrollWidth<=innerWidth)).toBe(true);
    await show({status:'enabled',tickSeconds:60,tiers:[null]});
    await page.getByText('休眠估算暂时不可用。').waitFor({timeout:3000});
    expect(await page.getByText('4 秒').count()).toBe(1);
    expect(await table.count()).toBe(0);
    await show(undefined);
    await page.getByText('休眠估算暂时不可用。').waitFor({state:'detached',timeout:3000});
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
}, 30_000);

it('实际休眠分来源呈现，移动端定位到有回执的时段且不把人工请求算入内存保护', async () => {
  const bundle = await build({
    stdin: { resolveDir: path.resolve('web'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { MemoryDetails } from './src/pages/perf/MemoryProgress';
      const root = createRoot(document.getElementById('root'));
      window.showTimeline = timeline => root.render(<section className="sp-memory"><MemoryDetails
        report={{timeline,current:{waiting:0, longestMs:0, sampledAt:null}}} /></section>);
    ` },
    alias: { '@': path.resolve('web/src') }, define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'css', '.svg': 'dataurl' }, jsx: 'automatic', bundle: true, write: false, outdir: 'out',
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 760 }, offline: true });
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.setContent('<meta name="viewport" content="width=device-width"><div id="root"></div>');
    for (const f of bundle.outputFiles.filter(f => f.path.endsWith('.css'))) await page.addStyleTag({ content: f.text });
    await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js'))!.text });
    const points = [0, 1, 2].map(i => ({ at: i * 60_000, samples: 1, waitingSamples: 0,
      freeMin: 9043, rssPeak: 128, peak: 0, cooled: i === 0 ? 1 : 0 }));
    const old = { from: 0, to: 180_000, bucketMs: 60_000, points, persistence: 'stored', limited: false,
      lastCooling: { at: 15_000, before: null, after: null } };
    const show = (value: unknown) => page.evaluate(v => (window as any).showTimeline(v), value);
    await show({ ...old, points: [points[0], { ...points[1], otherCooling: { manual: 1, api: 2 } }, points[2]],
      lastOtherCooling: { at: 70_000, cause: 'api', before: { at: 61_000, freeMiB: 10240, waiting: null },
        after: { at: 78_000, freeMiB: 11264, waiting: 0 } } });
    const jump = page.getByRole('button', { name: '定位最近一次休眠' });
    await jump.waitFor({ timeout: 4000 });
    await jump.click();
    const text = await page.locator('body').innerText();
    expect(text).toContain('内存保护 1 次');
    expect(text).toContain('手动 1 次');
    expect(text).toContain('接口 2 次');
    expect(text).toContain('最近一次休眠 · 接口');
    expect(text).toContain('10.0 GiB');
    expect(text).toContain('11.0 GiB');
    expect(await page.getByRole('slider').inputValue()).toBe('1');
    expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
    await show(old);
    await page.getByText(/最近一次内存休眠/).waitFor({ timeout: 3000 });
    await jump.click();
    expect(await page.getByRole('slider').inputValue()).toBe('0');
    expect(await page.locator('body').innerText()).not.toContain('接口 2 次');
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
}, 30_000);
