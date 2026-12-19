import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('纯列表不下载编辑器，慢分片未加载不报就绪，返回再开复用模块', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import { DesignBoardCreateDialog, useDesignPanelStatus } from './src/pages/design-workspace/DesignPanels';
        import { Suspense } from 'react';
        import { deferredPanel } from './src/components/DeferredPanel';
        const Tool = deferredPanel('副本管理', () => Promise.reject(new TypeError('unavailable')), module => module.Tool);
        function Page({ query }) {
          const params = new URLSearchParams(query);
          const { ready, failed } = useDesignPanelStatus(params, params.get('view') === 'library');
          return <>
            <output id="ready" data-failed={String(failed)}>{String(ready)}</output>
            <input aria-label="unsaved" />
            {params.has('tool') && <Suspense fallback="读取中"><Tool /></Suspense>}
            {params.has('panel') && <DesignBoardCreateDialog projectId="test" systems={[]}
              onClose={() => render('')} onCreated={() => {}} />}
          </>;
        }
        const root = createRoot(document.getElementById('root'));
        const render = window.show = query => root.render(<Page query={query}/>);
        render('view=library&framework=filter');
      `,
    },
    alias: { '@': path.resolve('web/src') },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'empty', '.svg': 'dataurl' }, jsx: 'automatic', bundle: true, write: false,
    format: 'esm', splitting: true, outdir: 'fixture', entryNames: 'app', chunkNames: '[name]-[hash]',
  });
  const scripts = new Map(bundle.outputFiles.map(file => ['/' + path.basename(file.path), file.contents]));
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(7000);
    const requests: string[] = [];
    const errors: string[] = [];
    let disconnect = false;
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', async route => {
      const key = new URL(route.request().url()).pathname;
      const script = scripts.get(key);
      if (!script) return route.fulfill({ contentType: 'text/html',
        body: '<div id="root"></div><script type="module" src="/app.js"></script>' });
      const match = key.match(/^\/(DesignBoardCanvas|DesignDraftPanels|DesignFramework)-/);
      if (match) {
        requests.push(match[1]);
        if (disconnect && match[1] === 'DesignBoardCanvas') return route.abort('internetdisconnected');
        if (match[1] === 'DesignBoardCanvas') await hold;
      }
      await route.fulfill({ contentType: 'text/javascript', body: Buffer.from(script) });
    });
    await page.goto('http://127.0.0.1/');
    const ready = () => page.locator('#ready').textContent();
    const show = (query: string) => page.evaluate('show(' + JSON.stringify(query) + ')');
    const dialog = page.getByTestId('new-board-dialog');
    await expect.poll(ready).toBe('true');
    expect(requests).toEqual([]);
    await show('panel=new-board');
    await expect.poll(() => requests).toEqual(['DesignBoardCanvas']);
    expect(await ready()).toBe('false');
    expect(await dialog.count()).toBe(0);
    await show('');
    await expect.poll(ready).toBe('true');
    release();
    await show('panel=new-board');
    await dialog.waitFor();
    expect(await ready()).toBe('true');
    expect(requests).toEqual(['DesignBoardCanvas']);
    await show('design=doc&tab=log');
    await expect.poll(() => requests).toContain('DesignDraftPanels');
    await expect.poll(ready).toBe('true');
    await show('view=frameworks');
    await expect.poll(() => requests).toContain('DesignFramework');
    await expect.poll(ready).toBe('true');
    expect(errors).toEqual([]);
    // A failed dynamic import is cached by the browser for this document.
    // A second throw must not remount or blank the entire application.
    disconnect = true;
    await page.reload();
    await expect.poll(ready).toBe('true');
    const input = page.getByLabel('unsaved');
    await input.fill('still editing');
    await show('panel=new-board');
    await expect.poll(() => requests.filter(k => k === 'DesignBoardCanvas').length).toBe(2);
    await page.waitForFunction(() => !!document.querySelector('[role=alert]') || !document.querySelector('#ready'));
    expect(await page.locator('#ready').count()).toBe(1);
    expect(await ready()).toBe('false');
    expect(await page.locator('#ready').getAttribute('data-failed')).toBe('true');
    expect(await input.inputValue()).toBe('still editing');
    await page.getByRole('alert').getByText('刷新页面', { exact: true }).waitFor();
    await show('tool=1');
    await page.getByRole('alert').getByText(/副本管理加载失败/).waitFor();
    expect(await input.inputValue()).toBe('still editing');
    expect(await page.locator('#ready').getAttribute('data-failed')).toBe('false');
    await show('');
    await expect.poll(ready).toBe('true');
    expect(await page.getByRole('alert').count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    release();
    await browser.close();
  }
}, 30_000);
