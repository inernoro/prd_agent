import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('框架工具菜单在裁切容器和窄屏内仍可使用，焦点、关闭和命令开关保持可用', async () => {
  const bundle = await build({
    stdin: { resolveDir: path.resolve('web'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { MemoryRouter } from 'react-router-dom';
      import { DesignFrameworkView } from './src/pages/design-workspace/DesignFramework';
      const latest = { version: 2, title: '测试框架', at: '2026-01-10T10:00:00.000Z', sourceCommit: 'a'.repeat(40),
        by: '测试', material: {}, adoption: null };
      const framework = { id: 'FW-CDS-UI', projectId: 'fixture', versions: [{ ...latest, version: 1 }, latest] };
      createRoot(document.getElementById('root')).render(<MemoryRouter>
        <DesignFrameworkView framework={framework} tab="history" designs={[]} onTab={() => {}} />
      </MemoryRouter>);
    ` },
    alias: { '@': path.resolve('web/src') }, define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'css', '.svg': 'dataurl' }, jsx: 'automatic', bundle: true, write: false,
    format: 'esm', minify: true, outdir: 'fixture', entryNames: 'app',
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 375, height: 400 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.name));
    await page.route('**/*', route => {
      const file = bundle.outputFiles.find(f => '/' + path.basename(f.path) === new URL(route.request().url()).pathname);
      if (file) return route.fulfill({ contentType: file.path.endsWith('.css') ? 'text/css' : 'text/javascript', body: Buffer.from(file.contents) });
      if (route.request().resourceType() !== 'document') return route.abort();
      return route.fulfill({ contentType: 'text/html', body: `
        <!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/app.css">
        <style>*{box-sizing:border-box}html{font-size:16px}#root .fw2-more-menu{position:fixed;right:8px;bottom:8px;overflow:hidden}
        #outside{position:fixed;left:0;top:0;z-index:90}</style>
        <div id="root"></div><button id="outside">外部</button><script type="module" src="/app.js"></script>` });
    });
    await page.goto('http://fixture.test/', { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(errors).toEqual([]);
    const button = page.getByRole('button', { name: '更多工具' });
    const menu = page.getByRole('menu');
    const first = page.getByTestId('detail-open-custom-board');
    const cli = page.getByRole('menuitem', { name: /脚手架/ });
    const fits = () => menu.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0
        && r.bottom <= innerHeight + 1 && el.scrollWidth <= el.clientWidth + 1
        && el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    });
    await button.click();
    await menu.waitFor();
    await expect.poll(fits).toBe(true);
    expect(await button.getAttribute('aria-expanded')).toBe('true');
    await expect.poll(() => first.evaluate(el => el === document.activeElement)).toBe(true);
    await page.keyboard.press('ArrowDown');
    expect(await cli.evaluate(el => el === document.activeElement)).toBe(true);
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    expect(await button.evaluate(el => el === document.activeElement)).toBe(true);
    await page.keyboard.press('ArrowUp');
    await expect.poll(() => cli.evaluate(el => el === document.activeElement)).toBe(true);
    await page.setViewportSize({ width: 240, height: 240 });
    await expect.poll(fits).toBe(true);
    await cli.click();
    await menu.waitFor({ state: 'detached' });
    await page.locator('.fw2-cli-banner').waitFor();
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.evaluate(() => { document.documentElement.classList.add('dark'); });
    await page.addStyleTag({ content: `
      #root .fw2-more-menu { height: 6rem; padding-top: 2rem; overflow: auto; }
      #root .fw2-more-menu::after { content: ''; display: block; height: 6rem; }
    ` });
    await button.click();
    await expect.poll(fits).toBe(true);
    const top = () => menu.evaluate(el => el.getBoundingClientRect().top);
    const y = await top();
    await page.locator('.fw2-more-menu').evaluate(el => { el.scrollTop += 16; });
    await expect.poll(async () => Math.abs(y - await top() - 16)).toBeLessThanOrEqual(1);
    await expect.poll(fits).toBe(true);
    await page.locator('#outside').click();
    await menu.waitFor({ state: 'detached' });
    expect(await button.getAttribute('aria-expanded')).toBe('false');
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 40_000);
