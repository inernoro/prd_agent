import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('详情让出 HTTP/1.1 后台连接，保留显式刷新，前台按源补读且慢指标不重叠', async () => {
  // Chromium 执行真实抽屉。手动触发轮询和可见性，控制慢响应在取消后返回。
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import { MemoryRouter } from 'react-router-dom';
        import { ConsoleAuthContext } from './src/lib/consoleAuthContext';
        import { BranchDetailDrawer } from './src/components/BranchDetailDrawer';
        import { startDrawerRead, useDrawerRead } from './src/components/useDrawerRead';
        window.startDrawerRead = startDrawerRead;
        let hidden = true;
        Object.defineProperty(document, 'hidden', { get: () => hidden });
        const perf = performance.getEntriesByType.bind(performance);
        performance.getEntriesByType = type => type === 'navigation'
          ? [{ nextHopProtocol: location.search ? 'h2' : 'http/1.1' }] : perf(type);
        const polls = new Map();
        const set = window.setInterval.bind(window), clear = window.clearInterval.bind(window);
        let id = -1;
        window.setInterval = (fn, ms) => {
          if (![2000,5000].includes(ms)) return set(fn,ms);
          polls.set(--id, fn); return id;
        };
        window.clearInterval = i => { polls.delete(i); clear(i) };
        window.tick = () => [...polls.values()].forEach(fn => fn());
        window.hide = v => { hidden=v; document.dispatchEvent(new Event('visibilitychange')) };
        const calls = window.calls = [];
        const now = new Date().toISOString();
        window.fetch = async (url, init) => {
          const path = new URL(url, location.href).pathname.replace('/_cds/', '/');
          const row = { path, signal: init.signal };
          calls.push(row);
          const result = (json, status=200) => new Response(JSON.stringify(json), {
            status, headers: { 'Content-Type': 'application/json', 'x-request-id': 'local' },
          });
          if (path === '/api/probe' || path.includes('/metrics')) return await new Promise(resolve => {
            row.end = (value,status) => resolve(result({ value, error:'forbidden', services:[] },status));
          });
          if (path === '/api/branches') return result({branches:[{ id:'a',branch:'main',projectId:'p',status:'running',services:{},createdAt:now }]});
          if (path.endsWith('/profile-overrides')) return result({ profiles:[{ profileId:'web', baseline:{}, effective:{} }] });
          if (path.endsWith('/extra-services')) return result({extraProfiles:[]});
          if (path.endsWith('/index-apply-audits')) return result({audits:[]});
          return result({graph:{nodes:[],edges:[]},runs:[],versions:[],logs:[],services:[],entries:[]});
        };
        const scope = {};
        function Probe() {
          const result = useDrawerRead(scope, '/api/probe', 2000);
          window.probeRefresh = result.refresh;
          return <output id="value">{result.data?.value ?? (result.error ? 'error' : 'empty')}</output>;
        }
        createRoot(document.getElementById('root')).render(
          <MemoryRouter>
            <ConsoleAuthContext.Provider value={{status:{enabled:true,user:{isSystemOwner:true}},pending:false}}>
              <Probe/>
              <BranchDetailDrawer open projectId="p" branchId="a" previewMode="multi" onClose={()=>{}}
                initialTab={location.search === '?settings' ? 'config' : undefined} initialConfigSection="settings" />
            </ConsoleAuthContext.Provider>
          </MemoryRouter>
        );
      `,
    },
    alias: { '@': path.resolve('web/src') },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'empty', '.svg': 'dataurl' }, jsx: 'automatic', bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(7000);
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => new URL(route.request().url()).pathname === '/fixture.js'
      ? route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: bundle.outputFiles[0].text })
      : route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<div id="root"></div><script src="/fixture.js"></script>' }));
    const run = (js: string) => page.evaluate(js);
    const count = (path: string) => run('calls.filter(c => c.path.endsWith("' + path + '")).length');
    const value = () => page.locator('#value').textContent();
    const paths = ['/metrics', '/metrics/series', '/api/probe', '/api/branches', '/logs'];
    const counts = () => Promise.all(paths.map(count));
    await page.goto('http://127.0.0.1/');
    expect(errors).toEqual([]);
    await page.locator('#value').waitFor();
    await run('tick()');
    expect(await counts()).toEqual([0, 0, 0, 0, 0]);
    await run('hide(false); hide(false)');
    await expect.poll(counts).toEqual([1, 1, 1, 1, 1]);
    await run('tick(); tick()');
    expect((await counts()).slice(0, 3)).toEqual([1, 1, 1]);
    await run('hide(true); tick()');
    expect(await run('calls.filter(c => c.end).every(c => c.signal.aborted)')).toBe(true);
    const paused = await counts();
    await run('tick()');
    expect(await counts()).toEqual(paused);
    expect(errors).toEqual([]);
    await run('window.manual=probeRefresh(); void 0');
    await run('hide(false); hide(true)');
    expect(await count('/api/probe')).toBe(2);
    await run("calls.filter(c => c.path==='/api/probe').at(-1).end('fresh'); manual");
    await expect.poll(value).toBe('fresh');
    await run("calls.find(c => c.path==='/api/probe').end('stale')");
    expect(await value()).toBe('fresh');
    await run('hide(false)');
    await expect.poll(() => count('/api/probe')).toBe(3);
    await run("calls.filter(c => c.path==='/api/probe').at(-1).end('denied',403)");
    await expect.poll(value).toBe('error');
    await page.locator('.cds-branch-detail-tabs').getByRole('button', { name: '部署与版本', exact: true }).click();
    await expect.poll(() => count('/deployment-runs')).toBe(1);
    expect(await run("calls.filter(c => c.path.includes('/metrics')).every(c => c.signal.aborted)")).toBe(true);
    await run('hide(true); tick()');
    expect(await count('/deployment-runs')).toBe(1);
    await run('hide(false); hide(false)');
    expect(await count('/deployment-runs')).toBe(2);
    await page.goto('http://127.0.0.1/?h2');
    await expect.poll(counts).toEqual([1, 1, 1, 1, 1]);
    await run('hide(false); hide(true); tick()');
    expect((await counts()).slice(0, 3)).toEqual([1, 1, 1]);
    expect(await run('calls.filter(c => c.end).every(c => !c.signal.aborted)')).toBe(true);
    // An early read belongs to one click, one exact URL, one consumer and
    // one polling window. Cancellation ownership passes to the drawer.
    expect(await run(`(async () => {
      const start = (ms = 2000) => {
        const request = startDrawerRead('/api/probe?branch=a', ms);
        const row = calls.at(-1);
        const close = new AbortController();
        return { row, close, take: (path = '/api/probe?branch=a') => request.take(path, close.signal), discard: request.discard };
      };
      const a = start();
      const rejected = a.take('/api/probe?branch=b') === undefined && a.row.signal.aborted && !a.take();
      const b = start();
      b.discard();
      const discarded = b.row.signal.aborted && !b.take();
      const c = start();
      const response = c.take();
      c.discard();
      const once = !!response && !c.take() && !c.row.signal.aborted;
      c.close.abort();
      const closed = c.row.signal.aborted;
      for (const {row} of [a,b,c]) row.end('old');
      await response.catch(() => {});
      const d = start(1);
      await new Promise(resolve => setTimeout(resolve, 25));
      const expired = d.row.signal.aborted && !d.take();
      d.row.end('late');
      const e = start();
      e.row.end('denied', 403);
      await new Promise(resolve => setTimeout(resolve, 0));
      const status = await e.take().catch(error => error.status);
      return { rejected, discarded, once, closed, expired, status };
    })()`)).toEqual({ rejected: true, discarded: true, once: true, closed: true, expired: true, status: 403 });
    await page.goto('http://127.0.0.1/?settings');
    const extras = page.locator('summary').filter({ hasText: '临时额外服务' });
    const db = page.locator('summary').filter({ hasText: '数据库连通实测' });
    await db.waitFor();
    const background = () => Promise.all(['/extra-services', '/index-apply-audits', '/index-plan'].map(count));
    expect(await background()).toEqual([0, 0, 0]);
    await extras.click();
    await expect.poll(background).toEqual([1, 0, 0]);
    await db.click();
    await expect.poll(background).toEqual([1, 1, 0]);
    for (const section of [extras, db]) {
      await section.click();
      await section.click();
    }
    expect(await background()).toEqual([1, 1, 0]);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 30_000);
