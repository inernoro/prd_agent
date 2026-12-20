// 原型构建样式路径契约：纯 CSS 正式前端（如 llmgw/web）不依赖 Tailwind 时直接按普通 CSS 构建；
// 声明了 Tailwind 依赖却缺少 tailwind.config.js 与 @tailwindcss/vite 时必须失败，防止静默丢样式。
// 跑法：node --test .claude/skills/cds/scripts/design/prototype-build.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const builder = fileURLToPath(new URL('prototype-build.mjs', import.meta.url));

function runFixture({ pkg, withStrayTailwindVite = false }) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cds-proto-build-'));
  try {
    const checkout = path.join(root, 'repo');
    const draft = path.join(root, 'draft');
    const write = (base, rel, body) => {
      const full = path.join(base, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, body, 'utf8');
    };

    write(checkout, 'web/package.json', JSON.stringify(pkg, null, 2));
    write(checkout, 'web/src/components/layout/AppShell.tsx', 'export function AppShell() { return null; }\n');
    execFileSync('git', ['init', '-q'], { cwd: checkout });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: checkout });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: checkout });
    execFileSync('git', ['add', '.'], { cwd: checkout });
    execFileSync('git', ['commit', '-q', '-m', 'baseline'], { cwd: checkout });
    const baseline = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim();

    // Minimal vite + @vitejs/plugin-react stubs in node_modules (git-untracked) so test has no external install requirement
    write(
      checkout,
      'web/node_modules/vite/dist/node/index.js',
      `export async function build(cfg) {
        const pluginNames = (cfg.plugins || []).flat().map(p => p && p.name).filter(Boolean);
        return {
          output: [
            { type: 'chunk', code: 'window.__plugins=' + JSON.stringify(pluginNames) + ';' },
            { type: 'asset', fileName: 'prototype.css', source: '.plain-token{color:#1e293b}' },
          ],
        };
      }\n`,
    );
    write(
      checkout,
      'web/node_modules/@vitejs/plugin-react/index.js',
      'module.exports = function react() { return { name: "vite:react-stub" }; };\n',
    );
    if (withStrayTailwindVite) {
      write(
        checkout,
        'web/node_modules/@tailwindcss/vite/dist/index.mjs',
        'export default function tw() { return { name: "tailwindcss:stray" }; }\n',
      );
    }

    write(
      draft,
      'prototype.json',
      JSON.stringify({
        web: 'web',
        baseline,
        entry: 'src/main.tsx',
        shellFile: 'src/components/layout/AppShell.tsx',
        title: '纯 CSS 原型测试',
      }),
    );
    write(draft, 'src/main.tsx', 'export {};\n');

    const res = spawnSync(process.execPath, [builder, '--dir', draft, '--checkout', checkout], { encoding: 'utf8' });
    const outHtml = path.join(draft, 'dist', 'index.html');
    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      html: existsSync(outHtml) ? readFileSync(outHtml, 'utf8') : null,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('纯 CSS 正式前端（无 tailwindcss 依赖）可直接生成单文件原型，且不误挂游离的 Tailwind 插件', () => {
  const res = runFixture({
    pkg: { name: 'llmgw-web-fixture', dependencies: { react: '^18.3.1' }, devDependencies: { vite: '^5.4.0' } },
    withStrayTailwindVite: true,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.html, '应生成 dist/index.html');
  assert.match(res.html, /<meta name="cds-prototype-build"/);
  assert.match(res.html, /\.plain-token\{color:#1e293b\}/);
  assert.doesNotMatch(res.html, /cds-design-tailwind-source/);
  assert.doesNotMatch(res.html, /tailwindcss:stray/);
});

test('正式前端声明了 tailwindcss 依赖却缺少 tailwind.config.js 与 @tailwindcss/vite 时报错阻断', () => {
  const res = runFixture({
    pkg: { name: 'tw-broken-fixture', devDependencies: { tailwindcss: '^4.0.0', vite: '^5.4.0' } },
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /依赖了 Tailwind，但既没有 tailwind\.config\.js，也没有装好 @tailwindcss\/vite/);
  assert.equal(res.html, null);
});
