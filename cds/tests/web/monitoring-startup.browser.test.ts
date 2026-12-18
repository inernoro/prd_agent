import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('运维模块延迟或加载失败时，列表仍可用，能关闭等待状态', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { useState } from 'react';
        import { MonitoringDialog } from './src/components/monitoring/DeferredMonitoringDialog';
        function List() {
          const [open, show] = useState(false);
          const [count, set] = useState(0);
          return <>
            <button onClick={() => set(count + 1)}>分支 {count}</button>
            <button onClick={() => show(true)}>运维</button>
            <MonitoringDialog open={open} onOpenChange={show} />
          </>;
        }
        createRoot(document.getElementById('root')).render(<List />);
      `,
    },
    alias: { '@': path.resolve('web/src') }, define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'empty', '.svg': 'dataurl', '.webp': 'dataurl' },
    format: 'esm', jsx: 'automatic', bundle: true, write: false, splitting: true, outdir: 'out',
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    let loads = 0;
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', async route => {
      const file = path.basename(new URL(route.request().url()).pathname);
      if (!file) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module" src="/stdin.js"></script>' });
      if (file.startsWith('MonitoringDialog-')) {
        loads++;
        await slow;
        return route.fulfill({ status: 503, body: '' });
      }
      const resource = bundle.outputFiles.find(item => path.basename(item.path) === file);
      if (!resource) return route.abort();
      await route.fulfill({ contentType: 'text/javascript', body: resource.text });
    });
    await page.goto('https://cds.example.test/');
    const ops = page.getByRole('button', { name: '运维', exact: true });
    await ops.waitFor();
    expect(loads).toBe(0);
    await ops.click();
    await page.getByText('正在加载运维面板').waitFor();
    await page.keyboard.press('Escape');
    await page.getByText('正在加载运维面板').waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '分支 0' }).click();
    await ops.click();
    release();
    await page.getByRole('alert').filter({ hasText: '运维面板加载失败' }).waitFor();
    await page.getByRole('button', { name: '关闭' }).click();
    await page.getByRole('button', { name: '分支 1' }).click();
    await page.getByText('分支 2').waitFor();
    expect(loads).toBe(1);
    expect(errors).toEqual([]);
  } finally { release(); await browser.close(); }
}, 40_000);
