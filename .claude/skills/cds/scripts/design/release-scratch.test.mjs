// node --test .claude/skills/cds/scripts/design/release-scratch.test.mjs
// release.mjs scratch：非正式版本不跑自检和门禁、不碰 versions.json，只把原型交给 cdscli design scratch。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

test('没跑自检、没有 checks/result.json 也能发进临时区，正式登记原样不动', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'release-scratch-'));
  try {
    const dir = path.join(root, 'draft');
    mkdirSync(path.join(dir, 'dist'), { recursive: true });
    writeFileSync(path.join(dir, 'design.json'), JSON.stringify({ title: '首页方向', prototype: 'dist/index.html' }));
    writeFileSync(path.join(dir, 'dist/index.html'), '<!doctype html><main>A</main>');
    const log = path.join(root, 'calls.jsonl');
    const fake = path.join(root, 'fake-cli.py');
    writeFileSync(fake, [
      'import json, sys',
      `open(${JSON.stringify(log)}, "a").write(json.dumps(sys.argv[1:]) + "\\n")`,
      'op = sys.argv[sys.argv.index("scratch") + 1]',
      'print(json.dumps({"data": {"result": {"itemId": "TMP-0000AAAA", "number": 1}}}))',
    ].join('\n'));
    const run = spawnSync(process.execPath, [path.join(here, 'release.mjs'), 'scratch', '--dir', dir, '--label', 'A'],
      { encoding: 'utf8', env: { ...process.env, CDS_DESIGN_CLI: fake } });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /TMP-0000AAAA 第 1 稿（非正式，不算交付）/);
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(calls.map(args => args[args.indexOf('scratch') + 1]), ['create', 'upload']);
    assert.ok(calls[1].includes(path.join(dir, 'dist/index.html')) && calls[1].includes('A'));
    assert.equal(existsSync(path.join(dir, 'versions.json')), false, '非正式版本不写正式版本登记');
    assert.equal(existsSync(path.join(dir, 'changes')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
