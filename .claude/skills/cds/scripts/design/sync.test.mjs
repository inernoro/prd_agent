// node --test .claude/skills/cds/scripts/design/sync.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareHistory, generated, planMerge } from './sync.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const files = rows => new Map(Object.entries(rows).map(([name, text]) => [name, Buffer.isBuffer(text) ? text : Buffer.from(text)]));
const names = rows => rows.map(row => row.name);

test('只有一边改了就用那一边；生成的文件不合并', () => {
  const plan = planMerge({
    base: files({ 'a.md': '1', 'b.md': '1', 'gone.md': '1', 'dist/index.html': '1' }),
    theirs: files({ 'a.md': '2', 'b.md': '1', 'new.md': 'n', 'dist/index.html': '2' }),
    ours: files({ 'a.md': '1', 'b.md': '3', 'gone.md': '1', 'mine.md': 'm', 'dist/index.html': '3' }),
    mergeText: () => assert.fail('没有两边都改的文件'),
  });
  assert.deepEqual([names(plan.take), names(plan.remove), names(plan.keep), names(plan.merged), names(plan.conflicts)],
    [['a.md', 'new.md'], ['gone.md'], ['b.md', 'mine.md'], [], []]);
  assert.ok(generated('changes/index.json') && generated('versions.json') && !generated('design.json') && !generated('src/dist.ts'));
});

test('两边都改：能按行合并就合并，删改相撞和二进制留给人定', () => {
  const plan = planMerge({
    base: files({ 'x.md': 'b', 'y.md': 'b', 'z.png': Buffer.from([0, 1]), 'w.md': 'b' }),
    theirs: files({ 'x.md': 't', 'y.md': 't', 'z.png': Buffer.from([0, 2]) }),
    ours: files({ 'x.md': 'o', 'y.md': 'o', 'z.png': Buffer.from([0, 3]), 'w.md': 'o' }),
    mergeText: (b, t, o) => ({ text: Buffer.concat([t, o]), conflicts: 0 }),
  });
  assert.deepEqual(names(plan.merged), ['x.md', 'y.md']);
  assert.deepEqual(plan.conflicts.map(row => [row.name, row.why]), [['w.md', '对方删了，你改了'], ['z.png', '两边都改了，不是文字，没法按行合并']]);
});

test('本地登记和 CDS 对不上就停下，不猜', () => {
  const remote = [{ version: 1, sourceCommit: 'a' }, { version: 2, sourceCommit: 'b' }];
  assert.deepEqual(compareHistory([{ version: 1, commit: 'a' }], remote).missing, [remote[1]]);
  assert.match(compareHistory([{ version: 1, commit: 'x' }], remote).error, /V1 对不上/);
  assert.match(compareHistory([{ version: 1, commit: 'a' }, { version: 2, commit: 'b' }, { version: 3, commit: 'c' }], remote).error, /CDS 上没有/);
});

test('别人发了 V2：发布检查先拦下，同步后能合并并生成到 V3 的差异', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cds-sync-test-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const draft = path.join(root, 'draft'), remote = path.join(root, '..', path.basename(root) + '-v2');
    const manifest = date => JSON.stringify({ project: 'p', date, screens: [], acceptance: [] }) + '\n';
    const text = (head, tail) => `# 思路\n\n${head}\n\n中间一段\n\n中间二段\n\n${tail}\n`;
    mkdirSync(draft); mkdirSync(remote);
    git('init', '-q'); git('config', 'core.autocrlf', 'false'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
    writeFileSync(path.join(draft, 'design.json'), manifest('2026-01-01')); writeFileSync(path.join(draft, '思路.md'), text('开头', '结尾'));
    git('add', 'draft'); git('commit', '-qm', 'v1');
    const v1 = git('rev-parse', 'HEAD'), v2 = 'b'.repeat(40);
    writeFileSync(path.join(draft, 'versions.json'), JSON.stringify({ design: 'DSN-0123ABCD', path: 'draft', versions: [{ version: 1, commit: v1 }] }));
    writeFileSync(path.join(draft, '思路.md'), text('开头', '我改的结尾')); git('add', 'draft'); git('commit', '-qm', 'mine');
    const published = { 'design.json': manifest('2026-01-02'), '思路.md': text('对方改的开头', '结尾') };
    const stub = path.join(root, 'stub.py');
    writeFileSync(stub, `import json, sys, pathlib
args = sys.argv[1:]
files = json.loads(${JSON.stringify(JSON.stringify(published))})
if 'intake' in args:
    data = {'designs': [{'designId': 'DSN-0123ABCD', 'versionHistory': [{'version': 1, 'sourceCommit': '${v1}'}, {'version': 2, 'sourceCommit': '${v2}'}]}]}
else:
    out = pathlib.Path(args[args.index('--out') + 1]); out.mkdir(parents=True)
    import hashlib
    rows = []
    for name, body in files.items():
        raw = body.encode(); (out / name).write_bytes(raw); rows.append({'path': name, 'sha256': hashlib.sha256(raw).hexdigest()})
    data = {'sourceCommit': '${v2}', 'files': rows, 'publisher': {'label': '实现智能体', 'kind': 'impl-agent'}, 'note': '改开头', 'createdAt': '2026-01-02T00:00:00Z'}
print(json.dumps({'ok': True, 'data': data}))
`);
    const env = { ...process.env, CDS_DESIGN_CLI: stub, CDSCLI_PYTHON: process.env.CDSCLI_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3') };
    const run = (script, ...args) => spawnSync(process.execPath, [path.join(here, script), ...args], { cwd: root, env, encoding: 'utf8' });

    const blocked = run('release.mjs', 'check', '--workspace-credential', '--dir', 'draft');
    assert.equal(blocked.status, 1); assert.match(blocked.stderr, /已经有 V2，是别人发的/);

    const synced = run('release.mjs', 'sync', '--dir', 'draft', '--merge');
    assert.equal(synced.status, 0, synced.stderr);
    const report = JSON.parse(synced.stdout);
    assert.deepEqual([report.latest, report.take, report.combined, report.conflicts], [2, ['design.json'], ['思路.md'], []]);
    assert.equal(readFileSync(path.join(draft, '思路.md'), 'utf8'), text('对方改的开头', '我改的结尾'));
    const row = JSON.parse(readFileSync(path.join(draft, 'versions.json'), 'utf8')).versions[1];
    assert.equal(row.commit, v2); assert.match(row.snapshot, /^[0-9a-f]{40}$/);
    assert.equal(createHash('sha256').update(execFileSync('git', ['show', `${row.tag}:draft/design.json`], { cwd: root })).digest('hex'),
      createHash('sha256').update(published['design.json']).digest('hex'));

    const changes = run('changes-index.mjs', '--dir', 'draft', '--to', '3');
    assert.equal(changes.status, 0, changes.stderr);
    assert.deepEqual(JSON.parse(readFileSync(path.join(draft, 'changes', 'index.json'), 'utf8')).from.map(item => [item.version, item.commit]), [[1, v1], [2, v2]]);
    /* 差异用本地快照算，但摘要里写 CDS 记录的发布提交：G-07 按它核对，写成快照号发布会被退回 */
    const summary = JSON.parse(readFileSync(path.join(draft, 'changes', 'v2-v3', 'summary.json'), 'utf8'));
    assert.equal(summary.from.commit, v2); assert.notEqual(summary.from.commit, row.snapshot);
    rmSync(remote, { recursive: true, force: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
