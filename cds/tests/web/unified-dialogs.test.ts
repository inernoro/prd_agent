import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const nativeCall = /(?:^|[^\w$.])(?:alert|confirm|prompt)\s*(?:\?\.)?\s*\(|\b(?:window|globalThis|self|top|parent)\s*(?:\??\.\s*(?:confirm|alert|prompt)\b|\[["'](?:alert|confirm|prompt)["']\])\s*(?:\?\.)?\s*\(/m;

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
        // Backend service methods named confirm are not browser prompts.
        const browserSource = file.startsWith('src/') && !file.startsWith('src/widget')
          ? source.replace(/^\s*(?:async\s+)?confirm\([^)\n]*\)\s*\{/gm, '{') : source;
        const match = nativeCall.exec(browserSource);
        if (match) violations.push(file + ' @ ' + browserSource.slice(0, match.index).split('\n').length);
      }
    }
    expect(violations).toEqual([]);
  });
  it('prevents bare, global and optional calls while allowing scoped decisions', () => {
    for (const call of ['con'+'firm(x)', 'window.'+'prompt?.(x)', 'self["alert"](x)', 'globalThis?.confirm(x)']) {
      expect(nativeCall.test(call)).toBe(true);
    }
    expect(nativeCall.test('await dialogs.confirm(options)')).toBe(false);
  });
});
