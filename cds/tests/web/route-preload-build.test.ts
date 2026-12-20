import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

// Use the actual Vite HTML transform order and emitted filenames. A source
// assertion cannot catch a stylesheet inserted ahead of the inline script.
function build(withCss: boolean) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-preload-'));
  const requireWeb = createRequire(path.resolve('web/package.json'));
  const vite = path.join(path.dirname(requireWeb.resolve('vite/package.json')), 'bin/vite.js');
  const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
  try {
    fs.mkdirSync(path.join(root, 'src/pages'), { recursive: true });
    fs.copyFileSync('web/index.html', path.join(root, 'index.html'));
    write('src/entry.css', 'html { color: red }');
    write('src/main.tsx', (withCss ? 'import "./entry.css";' : '') + [
      'window.branches = () => import("./pages/BranchListPage");',
      'window.design = () => import("./pages/DesignWorkspacePage");',
      'window.login = () => import("./pages/LoginPage");',
    ].join('\n'));
    write('src/pages/BranchListPage.tsx', 'export const openDialog = () => import("./OptionalDialog");');
    write('src/pages/DesignWorkspacePage.tsx', 'import "./library.css"; export const openEditor = () => import("./OptionalDialog");');
    write('src/pages/OptionalDialog.tsx', 'import "./dialog.css"; export const value = "on-demand";');
    write('src/pages/library.css', '.library { display: grid }');
    write('src/pages/dialog.css', '.dialog { display: block }');
    write('src/pages/LoginPage.tsx', 'export const title = "Login";');
    execFileSync(process.execPath, [vite, 'build', root, '--config', path.resolve('web/vite.config.ts'),
      '--outDir', path.join(root, 'out')], { stdio: 'pipe', timeout: 20_000 });
    return fs.readFileSync(path.join(root, 'out/index.html'), 'utf8');
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}

function hintsFor(html: string, pathname: string, saveData = false) {
  const hints: { rel?: string; as?: string; href?: string; crossOrigin?: string }[] = [];
  const document = { head: { appendChild: (node: object) => hints.push(node) },
    createElement: () => ({}), querySelector: () => null };
  const script = html.match(/<script id="cds-route-preload">([\s\S]*?)<\/script>/)![1];
  vm.runInNewContext(script, { document, location: { pathname }, navigator: { connection: { saveData } } });
  return hints;
}

const links = (html: string, pathname: string) => hintsFor(html, pathname).map(h => h.href);

describe('构建产物中的路由提示', () => {
  it.each([true, false])('不等待主样式表，保留入口顺序和按需加载（带样式 %s）', css => {
    const html = build(css);
    const route = html.indexOf('<script id="cds-route-preload">');
    const style = html.indexOf('<link rel="stylesheet"');
    expect(html.match(/id="cds-route-preload"/g)).toHaveLength(1);
    expect(html.indexOf('<meta charset=')).toBeLessThan(1024);
    expect(route).toBeGreaterThan(html.indexOf('<script id="cds-shell-preload">'));
    expect(route).toBeGreaterThan(html.indexOf('<script type="module"'));
    expect(route).toBeLessThan(html.indexOf('</head>'));
    if (css) {
      expect(style).toBeGreaterThan(0);
      expect(route).toBeLessThan(style);
    } else expect(style).toBe(-1);
    expect(links(html, '/branches/012345abcdef')).toEqual([expect.stringMatching(/^\/assets\/BranchListPage-[^/]+\.js$/)]);
    expect(links(html, '/login')).toEqual([expect.stringMatching(/^\/assets\/LoginPage-[^/]+\.js$/)]);
    const designJs = { rel: 'modulepreload', crossOrigin: '', href: expect.stringMatching(/^\/assets\/DesignWorkspacePage-[^/]+\.js$/) };
    const designCss = { rel: 'preload', as: 'style', crossOrigin: '', href: expect.stringMatching(/^\/assets\/DesignWorkspacePage-[^/]+\.css$/) };
    // 仅下载，不在 Vite 完成路由切换前应用，也不抢先获取动态编辑器的样式。
    for (const path of ['/design', '/design/']) {
      expect(hintsFor(html, path)).toEqual([designJs, designCss]);
      expect(hintsFor(html, path, true)).toEqual([designJs]);
    }
    expect(links(html, '/design/other')).toEqual([]);
    expect(links(html, '/public-test')).toEqual([]);
  }, 30_000);
});
