import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import vm from 'node:vm';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const nativeCall = /(?<![\w$.])(?:alert|confirm|prompt)\s*(?:\?\.)?\s*\(|\b(?:window|globalThis|self|top|parent)\s*(?:\??\.\s*(?:confirm|alert|prompt)\b|\[["'](?:alert|confirm|prompt)["']\])\s*(?:\?\.)?\s*\(/gm;

// The backend also contains JS in template strings. Scan that source as well,
// excluding only the exact names of method declarations identified by the TS parser.
function hits(file: string, text: string) {
  const matches = Array.from(text.matchAll(nativeCall));
  if (!matches.length || file.endsWith('.html')) return matches;
  const declarations = new Set<number>();
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node) {
    if (ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) declarations.add(node.name.getStart(ast));
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return matches.filter(match => !declarations.has(match.index!));
}

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (['node_modules', 'dist', 'coverage', 'tests'].includes(entry.name)) continue;
    const file = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(file);
    else if (/\.(?:html|[cm]?[jt]sx?)$/.test(file) && !file.includes('.test.')) yield file;
  }
}

describe('CDS 全局弹窗', () => {
  it('控制台、浮窗、独立页面和旧入口都不能回退到阻塞弹窗', () => {
    const violations: string[] = [];
    for (const dir of ['web', 'web-legacy', 'src']) {
      for (const file of sourceFiles(dir)) {
        const source = readFileSync(join(root, file), 'utf8');
        for (const match of hits(file, source)) {
          violations.push(file + ' @ ' + source.slice(0, match.index).split('\n').length);
        }
      }
    }
    expect(violations).toEqual([]);
  });
  it('prevents bare, global and optional calls while allowing scoped decisions', () => {
    for (const call of ['confirm(x)', 'window.prompt?.(x)', 'self["alert"](x)', 'globalThis?.confirm(x)']) {
      expect(hits('test.ts', call)).toHaveLength(1);
    }
    const method = 'class Ops { async confirm(check: () => void): Promise<void> { check() } }';
    expect(hits('test.ts', method + '; await dialogs.confirm(options)')).toHaveLength(0);
    expect(hits('test.ts', method + '; const js = `window.prompt("x")`')).toHaveLength(1);
  });
});

describe('旧页面等待用户决定时仍保留浏览器手势和作用对象', () => {
  const app = readFileSync(join(root, 'web-legacy/app.js'), 'utf8');
  function snippet(start: string, end: string) {
    const i = app.indexOf(start);
    const j = app.indexOf(end, i + start.length);
    if (i < 0 || j < 0) throw new Error(start);
    return app.slice(i, j);
  }

  it('列表重绘后仍可在确认点击内打开原编辑器，取消不打开', () => {
    const opened: string[] = [];
    let respond!: (answer: string|null) => void;
    const link = { href: 'https://github.dev/example/sample' };
    const context = {
      window: { open: (href: string) => opened.push(href) }, location: { href: 'https://cds.example.test' }, URL,
      cdsDialogs: { open: (_: unknown, fn: typeof respond) => { respond = fn; } },
      event: { preventDefault() {}, currentTarget: link },
    };
    const code = snippet('function confirmOpenGithub(', 'function copyBranchName') + 'confirmOpenGithub(event)';
    vm.runInNewContext(code, context);
    respond(null);
    expect(opened).toEqual([]);
    vm.runInNewContext(code, context);
    link.href = 'https://github.dev/example/other';
    respond('');
    expect(opened).toEqual(['https://github.dev/example/sample']);
  });

  it('同步打开文件选择器，取消恢复时不上传', async () => {
    const calls: string[] = [];
    const picker = { files: [{ name: 'copy.gz' }], click: () => calls.push('picker'), onchange: async () => {} };
    const code = snippet('window.infraRestoreDialog =', 'async function infraShowLogs(');
    vm.runInNewContext(code + "window.infraRestoreDialog('sample')", {
      window: {}, document: { createElement: () => picker },
      cdsDialogs: { decide: async (_: unknown, spec: {detail: string}) => { calls.push(spec.detail); return false; } },
      fetch: () => calls.push('write'),
    });
    expect(calls).toEqual(['picker']);
    await picker.onchange();
    expect(calls).toEqual(['picker', 'copy.gz']);
  });

  it('退出按钮已卸载时旧确认不再发请求', async () => {
    const writes: string[] = [];
    const code = snippet('async function doLeaveCluster(', '\n}\n') + '\n}\ndoLeaveCluster({ isConnected: false })';
    await vm.runInNewContext(code, { cdsDialogs: { decide: async () => true }, fetch: () => writes.push('write') });
    expect(writes).toEqual([]);
  });
});
