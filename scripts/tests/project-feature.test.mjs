import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../project-feature.mjs', import.meta.url));
const page = 'prd-admin/src/Feature.tsx';
const spec = 'prd-admin/src/Feature.test.tsx';

function project(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'feature-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (program, args, input) => execFileSync(program, args, { cwd, input, stdio: 'pipe', encoding: 'utf8' });
  const git = (...args) => run('git', args);
  const cli = (...args) => run(process.execPath, [script, ...args]);
  git('init', '-q');
  mkdirSync(join(cwd, 'prd-admin/src'), { recursive: true });
  writeFileSync(join(cwd, page), 'export const n = 1;\n');
  writeFileSync(join(cwd, 'prd-admin/tsconfig.json'), '{}');
  writeFileSync(join(cwd, 'prd-admin/package.json'), '{}');
  writeFileSync(join(cwd, 'prd-admin/vite.config.ts'), 'export default {};');
  git('add', 'prd-admin');
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', '基线');
  commit();
  const { dir, receipt } = JSON.parse(cli('prepare', '新增筛选', page, spec));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const edit = path => join(dir, 'edit', path);
  writeFileSync(edit(page), 'export const n = 2;\n');
  writeFileSync(edit(spec), 'export const ok = true;\n');
  return { cwd, dir, edit, cli, commit, review: () => cli('review', dir, receipt), verify: () => cli('verify', dir, receipt),
    apply: (patch, ...args) => run('git', ['apply', ...args], patch) };
}

test('只输出补丁，修改和新增都可应用及撤销', t => {
  const { cwd, review, apply } = project(t);
  const patch = review();
  const read = () => readFileSync(join(cwd, page), 'utf8');
  assert.match(read(), /1;/);
  apply(patch);
  assert.match(read(), /2;/);
  assert.match(readFileSync(join(cwd, spec), 'utf8'), /true/);
  apply(patch, '-R');
  assert.match(read(), /1;/);
  assert.throws(() => readFileSync(join(cwd, spec)), { code: 'ENOENT' });
});

test('拒绝越界路径、额外文件和修改过的需求', t => {
  const { dir, edit, cli, review } = project(t);
  assert.throws(() => cli('prepare', '测试', 'prd-admin/src/../other.ts'), /仅支持/);
  writeFileSync(edit('extra.ts'), 'abc');
  assert.throws(review, /范围外/);
  writeFileSync(join(dir, 'request.json'), '{}');
  assert.throws(review, /范围已变化/);
});

test('拒绝链接和缺失文件', t => {
  const { edit, review } = project(t);
  rmSync(edit(spec));
  assert.throws(review, /补齐/);
  symlinkSync(edit(page), edit(spec));
  assert.throws(review, /范围外/);
});

test('保护工作区和基线', t => {
  const { cwd, review, commit } = project(t);
  writeFileSync(join(cwd, page), 'local');
  assert.throws(review, /已有改动/);
  commit();
  assert.throws(review, /版本已变化/);
});

test('在基线快照内校验新增和修改的文件，通过才输出相同补丁，失败不污染工作区', t => {
  const { cwd, edit, verify, review } = project(t);
  assert.throws(verify, /安装锁定的依赖/);
  const bin = join(cwd, 'prd-admin/node_modules/typescript/bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(cwd, 'prd-admin/tsconfig.json'), 'local');
  writeFileSync(join(bin, 'tsc'), `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    assert(process.argv.includes('--noEmit'));
    assert.equal(fs.readFileSync('tsconfig.json', 'utf8'), '{}');
    assert(fs.readFileSync('src/Feature.test.tsx', 'utf8').includes('true'));
    assert(fs.readFileSync('src/Feature.tsx', 'utf8').includes('2;'));
  `);
  assert.equal(verify(), review());
  writeFileSync(edit(page), 'invalid');
  assert.throws(verify, error => error.stdout === '' && /未通过类型检查/.test(error.stderr));
  assert.equal(readFileSync(join(cwd, page), 'utf8'), 'export const n = 1;\n');
  assert.equal(readFileSync(join(cwd, 'prd-admin/tsconfig.json'), 'utf8'), 'local');
  assert.throws(() => readFileSync(join(cwd, spec)), { code: 'ENOENT' });
});
