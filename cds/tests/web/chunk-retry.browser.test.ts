import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('真实构建产物仅在脚本返回 400 时重试一次，保留正常懒加载、样式与错误边界', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-import-'));
  const vite = path.join(path.dirname(createRequire(path.resolve('web/package.json')).resolve('vite/package.json')), 'bin/vite.js');
  try {
    fs.writeFileSync(path.join(root, 'index.html'), '<html><head><script type="module" src="/entry.js"></script></head><body></body></html>');
    fs.writeFileSync(path.join(root, 'entry.js'), 'window.openLogs = () => import("./Logs.js").then(m => m.status);');
    fs.writeFileSync(path.join(root, 'Logs.js'), 'import "./logs.css"; export const status = "opened";');
    fs.writeFileSync(path.join(root, 'logs.css'), 'body { color: rgb(11,22,33); }');
    const out = path.join(root, 'out');
    execFileSync(process.execPath, [vite, 'build', root, '--config', path.resolve('web/vite.config.ts'),
      '--outDir', out], { stdio: 'pipe', timeout: 20_000 });
    const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
      ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
    try {
      for (const scenario of ['ok', 'empty', 'permanent', 'denied', 'unauthorized', 'not-found', 'server', 'error-page', 'runtime']) {
        const page = await browser.newPage();
        const paths: string[] = [];
        await page.route('**/*', route => {
          const url = new URL(route.request().url());
          if (url.origin !== 'https://cds.test') return route.abort();
          if (/^\/assets\/Logs-.*\.js$/.test(url.pathname)) {
            paths.push(url.pathname + url.search);
            if (scenario === 'permanent' || (scenario === 'empty' && !url.search)) {
              return route.fulfill({ status: 400, body: '', headers: { 'Cache-Control': 'public, max-age=31536000, immutable' } });
            }
            if (scenario === 'unauthorized') return route.fulfill({ status: 401, body: '' });
            if (scenario === 'not-found') return route.fulfill({ status: 404, body: '' });
            if (scenario === 'server') return route.fulfill({ status: 500, body: '' });
            if (scenario === 'denied') return route.fulfill({ status: 403, body: '' });
            if (scenario === 'error-page') return route.fulfill({ status: 400, body: 'Bad request' });
            if (scenario === 'runtime') return route.fulfill({ contentType: 'text/javascript',
              body: 'throw new TypeError("Failed to fetch dynamically imported module: https://example.org/bad.js")' });
          }
          const file = path.join(out, url.pathname === '/' ? 'index.html' : url.pathname);
          return fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
        });
        await page.goto('https://cds.test');
        expect(paths).toEqual([]);
        const read = () => page.evaluate(() => (window as unknown as { openLogs(): Promise<string> }).openLogs().catch(() => 'failed'));
        const success = scenario === 'ok' || scenario === 'empty';
        expect(await read(), scenario).toBe(success ? 'opened' : 'failed');
        if (success) expect(await page.locator('body').evaluate(el => getComputedStyle(el).color)).toBe('rgb(11, 22, 33)');
        expect(paths[0]).toMatch(/^\/assets\/Logs-[\w-]{8}\.js$/);
        // Vite preloads CSS and the module. A failed preload can be followed by the native import.
        const extra = ['empty', 'permanent', 'error-page'].includes(scenario) ? [paths[0] + '?cds-retry=1'] : [];
        const native = paths.length - extra.length;
        expect([1, 2], scenario).toContain(native);
        expect(paths, scenario).toEqual([...Array(native).fill(paths[0]), ...extra]);
        await page.close();
      }
    } finally { await browser.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 45_000);

it('父页面从空 400 恢复后能打开共享状态的子页面，不再访问失败的地址', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-nested-import-'));
  const vite = path.join(path.dirname(createRequire(path.resolve('web/package.json')).resolve('vite/package.json')), 'bin/vite.js');
  try {
    fs.mkdirSync(path.join(root, 'src/pages'), { recursive: true });
    const write = (file: string, code: string) => fs.writeFileSync(path.join(root, file), code);
    write('index.html', '<html><head><script type="module" src="/entry.js"></script></head><body></body></html>');
    // A partial entry can see another lazy route in the graph but never use it.
    // Its CSS must not become a dangling dependency of a manual page chunk.
    write('entry.js', [
      'const unusedRoute = () => import("./src/pages/UnusedPage");',
      'window.loadList = () => import("./src/pages/BranchListPage");',
    ].join('\n'));
    write('src/pages/UnusedPage.tsx', 'import "./unused.css"; export const load = () => import("./UnusedPanel");');
    write('src/pages/UnusedPanel.js', 'import "./unused.css"; export const status = "hidden";');
    write('src/pages/unused.css', '.unused { color: red }');
    // A real stateful import used by both chunks. Rollup previously exported
    // it from the route, making the drawer depend on the failed original URL.
    write('src/store.js', 'export const state = { opened: 0 };');
    write('src/pages/BranchListPage.tsx', [
      'import { state } from "../store";',
      'export const open = async () => { state.opened++; return (await import("../Drawer")).read(); };',
    ].join('\n'));
    write('src/Drawer.js', 'import { state } from "./store"; export const read = () => state.opened;');
    const out = path.join(root, 'out');
    execFileSync(process.execPath, [vite, 'build', root, '--config', path.resolve('web/vite.config.ts'),
      '--outDir', out], { stdio: 'pipe', timeout: 20_000 });
    expect(fs.readdirSync(path.join(out, 'assets')).filter(name => /^Unused(Page|Panel)-/.test(name))).toEqual([]);
    const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
      ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
    try {
      const page = await browser.newPage();
      const scripts: string[] = [];
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== 'https://cds.test') return route.abort();
        if (url.pathname.endsWith('.js')) scripts.push(url.pathname + url.search);
        if (/^\/assets\/BranchListPage-.*\.js$/.test(url.pathname) && url.search !== '?cds-retry=1') {
          return route.fulfill({ status: 400, body: '' });
        }
        const file = path.join(out, url.pathname === '/' ? 'index.html' : url.pathname);
        return fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
      });
      await page.goto('https://cds.test');
      const list = await page.evaluateHandle(() => (window as unknown as {
        loadList(): Promise<{ open(): Promise<number> }>;
      }).loadList());
      expect(scripts.some(p => p.includes('Drawer-'))).toBe(false);
      expect(scripts.filter(p => p.endsWith('?cds-retry=1'))).toHaveLength(1);
      const count = scripts.length;
      expect(await list.evaluate(m => m.open())).toBe(1);
      expect(await list.evaluate(m => m.open())).toBe(2);
      expect(scripts.slice(count).filter(p => p.includes('/BranchListPage-'))).toEqual([]);
      expect(scripts.filter(p => p.includes('Drawer-'))).toHaveLength(1);
    } finally { await browser.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 45_000);
