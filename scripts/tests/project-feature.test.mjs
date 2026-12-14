import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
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
  return { cwd, dir, receipt, edit, cli, commit, review: () => cli('review', dir, receipt), verify: () => cli('verify', dir, receipt),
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

test('OpenDesign 在全新的白名单副本改码，重复提交或越界时不输出补丁', async t => {
  const { cwd, dir, receipt } = project(t);
  const bin = join(cwd, 'prd-admin/node_modules/typescript/bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'tsc'), 'process.exit(0)');
  let folder, model, attempts = 0, initial;
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const data = text && JSON.parse(text);
    if (req.headers.authorization !== 'Bearer test-only') return res.writeHead(403).end();
    const send = value => res.end(JSON.stringify(value));
    if (req.url === '/api/import/folder') {
      folder = data.baseDir;
      initial = readFileSync(join(folder, page), 'utf8');
      return send({ project: { id: 'test' }, conversationId: 'conv' });
    }
    if (req.url === '/api/projects/test' && data.metadata.kind === 'other') return send({});
    if (req.url === '/api/runs') {
      attempts++;
      model = data.model;
      writeFileSync(join(folder, page), 'export const n = 3;\n');
      writeFileSync(join(folder, spec), 'export const ok = true;\n');
      if (attempts > 1) writeFileSync(join(folder, 'out.ts'), 'outside');
      return send({ runId: 'job' });
    }
    if (req.url === '/api/runs/job') return send({ status: 'succeeded' });
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const invoke = (source, key, url = 'http://127.0.0.1:' + server.address().port) =>
    promisify(execFile)(process.execPath, [script, 'opendesign', source, key], {
      cwd, env: { ...process.env, TMPDIR: cwd, OD_BASE_URL: url, OD_API_TOKEN: 'test-only' },
    });
  const projectPrepare = () => {
    const output = execFileSync(process.execPath, [script, 'prepare', '第二次修改', page, spec], { cwd, encoding: 'utf8' });
    t.after(() => rmSync(JSON.parse(output).dir, { recursive: true, force: true }));
    return output;
  };
  const result = await invoke(dir, receipt);
  assert.match(result.stdout, /\+export const n = 3/);
  assert.equal(model, 'gpt-6.3-astra');
  assert.match(initial, /n = 1/);
  assert.equal(readFileSync(join(cwd, page), 'utf8'), initial);
  await assert.rejects(invoke(dir, receipt), /EEXIST|已提交/);
  assert.equal(attempts, 1);
  const other = JSON.parse(projectPrepare());
  await assert.rejects(invoke(other.dir, other.receipt), err => !err.stdout && /范围外/.test(err.stderr));
  const invalid = JSON.parse(projectPrepare());
  await assert.rejects(invoke(invalid.dir, invalid.receipt, 'http://example.invalid'), /本机/);
  assert.equal(attempts, 2);
});
