import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('系统日志只补读一次，所有请求共用总时限，换分支、手动刷新和停用均能取消', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import { useDrawerRead } from './src/components/useDrawerRead';
        import { readActivitySnapshot } from './src/lib/api';
        const timers = new Map(), set = window.setTimeout.bind(window), clear = window.clearTimeout.bind(window);
        let seq = 0, hidden = false;
        Object.defineProperty(document, 'hidden', { get: () => hidden });
        window.hide = value => { hidden = value; document.dispatchEvent(new Event('visibilitychange')) };
        const listeners = new Set();
        const add = document.addEventListener.bind(document), drop = document.removeEventListener.bind(document);
        document.addEventListener = (type, fn, ...args) => {
          if (type === 'visibilitychange') listeners.add(fn);
          add(type, fn, ...args);
        };
        document.removeEventListener = (type, fn, ...args) => {
          if (type === 'visibilitychange') listeners.delete(fn);
          drop(type, fn, ...args);
        };
        window.visibilityListeners = () => listeners.size;
        window.setTimeout = (fn, ms, ...args) => {
          if (![500,2500,15000].includes(ms)) return set(fn, ms, ...args);
          timers.set(--seq, {fn, ms});
          return seq;
        };
        window.clearTimeout = id => { timers.delete(id); clear(id) };
        window.fire = ms => {
          const found = [...timers].filter(([,x]) => x.ms === ms);
          for (const [id,x] of found) { timers.delete(id); x.fn() }
          return found.length;
        };
        const calls = window.calls = [];
        window.fetch = (url, init) => new Promise((resolve,reject) => {
          const row = { url, method:init.method, signal:init.signal };
          calls.push(row);
          init.signal.addEventListener('abort', () => reject(init.signal.reason), {once:true});
          row.respond = (status=200, value='visible', headers={}) => resolve(new Response(
            value === null ? '' : JSON.stringify({ value, message: status === 200 ? undefined : value }), {status, headers}));
          row.headers = () => resolve({ status:403, ok:false, headers:new Headers(),
            text:()=>new Promise(done=>{ row.finish = () => done('denied') }) });
        });
        window.last = () => calls.at(-1);
        const root = createRoot(document.getElementById('root'));
        function Logs({scope, id}) {
          const state = useDrawerRead(scope, id ? '/api/branches/'+id+'/activity-logs?limit=100' : null, readActivitySnapshot);
          window.refresh = state.refresh;
          return <output>{state.error ? 'error' : state.data?.value ?? (state.retrying ? 'retry' : state.pending ? 'pending' : 'idle')}</output>;
        }
        window.openLogs = id => flushSync(()=>root.render(<Logs scope={{}} id={id}/>));
        window.openLogs('a');
      `,
    },
    alias: { '@': path.resolve('web/src') },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    jsx: 'automatic', bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => new URL(route.request().url()).pathname === '/fixture.js'
      ? route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text })
      : route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script src="/fixture.js"></script>' }));
    await page.goto('http://127.0.0.1/');
    const run = (script: string) => page.evaluate(script);
    const count = () => run('calls.length');
    const state = () => page.locator('output').textContent();
    const change = (id: string) => run('openLogs(' + JSON.stringify(id) + ')');
    const fire = (ms: number) => run('fire(' + ms + ')');
    expect(await fire(2500)).toBe(1);
    await expect.poll(state).toBe('retry');
    expect(await run('calls[0].signal.aborted')).toBe(true);
    expect(await count()).toBe(2);
    expect(await fire(2500)).toBe(0);
    await run('last().respond()');
    await expect.poll(state).toBe('visible');
    expect(await fire(15000)).toBe(0);

    // A late forbidden body cannot consume the retry budget after headers arrive.
    await change('b');
    await run('last().headers()');
    expect(await fire(2500)).toBe(0);
    await run('last().finish()');
    await expect.poll(state).toBe('error');
    expect(await count()).toBe(3);
    for (const args of ['401,null', '403,null', '404,null', '429,null', '500,null',
      '503,"diagnosis"', '502,null,{"x-cds-request-id":"fixed"}', '503,null,{"Retry-After":"30"}']) {
      const previous = await count() as number;
      await change('b');
      await run('last().respond(' + args + ')');
      await expect.poll(state).toBe('error');
      expect(await fire(500)).toBe(0);
      expect(await count()).toBe(previous + 1);
    }
    await change('c');
    const original = await count() as number;
    await run('last().respond(503,null)');
    expect(await fire(500)).toBe(1);
    await expect.poll(count).toBe(original + 1);
    await run('last().respond(503,null)');
    await expect.poll(state).toBe('error');
    expect(await fire(500)).toBe(0);
    expect(await count()).toBe(original + 1);

    await change('slow');
    await run('hide(true)');
    expect(await fire(2500)).toBe(1);
    expect(await count()).toBe(original + 2);
    await run('hide(false);hide(false)');
    await expect.poll(count).toBe(original + 3);
    expect(await fire(15000)).toBe(1);
    await expect.poll(state).toBe('error');
    expect(await run('last().signal.aborted')).toBe(true);
    expect(await count()).toBe(original + 3);

    await change('d');
    await run('hide(true);fire(2500)');
    await change('e');
    await run('hide(false)');
    expect(await count()).toBe(original + 5);
    expect(await fire(2500)).toBe(1);
    await expect.poll(count).toBe(original + 6);
    await run('void refresh()');
    expect(await run('calls.at(-2).signal.aborted')).toBe(true);
    expect(await fire(2500)).toBe(0);
    await run('last().respond(503,null)');
    await expect.poll(state).toBe('error');
    expect(await fire(500)).toBe(0);
    expect(await count()).toBe(original + 7);
    await change('f');
    await change('');
    expect(await run('last().signal.aborted')).toBe(true);
    expect(await fire(2500)).toBe(0);
    expect(await fire(15000)).toBe(0);
    // Both the shared deadline and cleanup must settle without returning to the tab.
    const baseline = await run('visibilityListeners()') as number;
    const requests = await count() as number;
    for (const reason of ['timeout', 'cleanup']) {
      await change(reason);
      await run('hide(true);fire(2500)');
      await expect.poll(() => run('visibilityListeners()')).toBe(baseline + 1);
      if (reason === 'timeout') {
        expect(await fire(15000)).toBe(1);
        await expect.poll(state).toBe('error');
      }
      await change('');
      await expect.poll(() => run('visibilityListeners()')).toBe(baseline);
      await run('hide(false)');
    }
    expect(await count()).toBe(requests + 2);
    expect(await run("calls.every(x=>x.method==='GET' && x.url.endsWith('/activity-logs?limit=100'))")).toBe(true);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
}, 30_000);
