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
import { sameDeliveryTree } from './delivery-tree.mjs';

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

test('共享标签只忽略普通文件执行位，路径、内容、类型和文件数仍须相同', () => {
  const row = '100644 blob aaaa\t文档/100755 name\nfile\0';
  const compare = other => sameDeliveryTree(args => Buffer.from(args.at(-1) === 'left' ? row : other), 'left', 'right');
  assert.equal(compare(row.replace('100644', '100755')), true);
  for (const different of [row.replace('100644', '120000'), row.replace('aaaa', 'bbbb'), row.replace('100755', '100644'), row + row]) {
    assert.equal(compare(different), false);
  }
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
    const published = { 'design.json': manifest('2026-01-02'), '思路.md': text('对方改的开头', '结尾'), 'build.sh': '#!/bin/sh\nexit 0\n' };
    const stub = path.join(root, 'stub.py');
    writeFileSync(stub, `import json, sys, pathlib
args = sys.argv[1:]
files = json.loads(${JSON.stringify(JSON.stringify(published))})
if 'intake' in args:
    data = {'designs': [{'designId': 'DSN-0123ABCD', 'versionHistory': [{'version': 1, 'sourceCommit': '${v1}'}, {'version': 2, 'sourceCommit': '${v2}'}]}]}
    if pathlib.Path('advanced').exists():
        data['designs'][0]['versionHistory'].append({'version': 3, 'sourceCommit': 'c' * 40})
else:
    if pathlib.Path('advance-on-read').exists():
        pathlib.Path('advanced').touch()
    if pathlib.Path('edit-on-read').exists():
        pathlib.Path('draft/思路.md').write_text('刚收到的修改', encoding='utf-8')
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

    const preview = run('release.mjs', 'sync', '--dir', 'draft');
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout).combined, ['思路.md']);
    assert.equal(git('status', '--porcelain', '--', 'draft'), '', '先预览不应登记尚未合入的版本');
    const tag = 'design/DSN-0123ABCD/v2';
    assert.equal(git('tag', '-l', tag), '');
    const apply = (...args) => run('release.mjs', 'sync', '--merge', '--dir', ...args);
    writeFileSync(path.join(root, 'advance-on-read'), '');
    const stale = apply('draft');
    assert.equal(stale.status, 1); assert.match(stale.stderr, /版本已变化/);
    assert.equal(git('status', '--porcelain', '--', 'draft'), '');
    assert.equal(git('tag', '-l', tag), '');
    for (const flag of ['advance-on-read', 'advanced']) rmSync(path.join(root, flag));
    writeFileSync(path.join(root, 'edit-on-read'), '');
    const editing = apply('draft');
    assert.equal(editing.status, 1); assert.match(editing.stderr, /工作区被修改/);
    assert.equal(readFileSync(path.join(draft, '思路.md'), 'utf8'), '刚收到的修改');
    assert.equal(git('tag', '-l', tag), '');
    rmSync(path.join(root, 'edit-on-read'));
    git('restore', 'draft/思路.md');

    const sibling = path.join(root, 'other');
    git('worktree', 'add', '-q', '--detach', sibling, 'HEAD');
    const theirs = path.join(sibling, 'draft');
    writeFileSync(path.join(theirs, '思路.md'), text('另一人也改了开头', '结尾'));
    git('-C', sibling, 'commit', '-qam', '同一位置的修改');
    const conflict = apply(theirs);
    assert.equal(conflict.status, 1, conflict.stderr);
    assert.deepEqual(JSON.parse(conflict.stdout).conflicts.map(row => row.name), ['思路.md']);
    assert.equal(JSON.parse(conflict.stdout).merged, false);
    assert.equal(git('-C', sibling, 'status', '--porcelain'), '', '同一处冲突时保留整份本地稿与登记');
    assert.equal(git('tag', '-l', tag), '');
    git('tag', tag, v1);
    const mismatched = apply('draft');
    assert.equal(mismatched.status, 1); assert.match(mismatched.stderr, /已有标签/);
    assert.equal(git('rev-parse', tag), v1);
    assert.equal(git('status', '--porcelain', '--', 'draft'), '');
    const mismatchRegistration = run('version-diff.mjs', '--register', '2', '--dir', 'draft', '--commit', git('rev-parse', 'HEAD'));
    assert.equal(mismatchRegistration.status, 2); assert.match(mismatchRegistration.stderr, /已有标签/);
    assert.equal(git('rev-parse', tag), v1);
    assert.equal(git('status', '--porcelain', '--', 'draft'), '');
    git('tag', '-d', tag);

    // 发布者的标签保留可执行位，CDS 交付包只携带文件路径和内容。
    const publisher = path.join(root, 'publisher');
    git('worktree', 'add', '-q', '--detach', publisher, v1);
    for (const [file, data] of Object.entries(published)) writeFileSync(path.join(publisher, 'draft', file), data);
    git('-C', publisher, 'add', 'draft');
    git('-C', publisher, 'update-index', '--chmod=+x', 'draft/build.sh');
    git('-C', publisher, 'commit', '-qm', '可执行的构建脚本');
    const executable = git('-C', publisher, 'rev-parse', 'HEAD');
    git('tag', tag, executable);
    const receiver = path.join(root, 'receiver');
    git('worktree', 'add', '-q', '--detach', receiver, 'HEAD');
    const received = apply(path.join(receiver, 'draft'));
    assert.equal(received.status, 0, received.stderr);
    assert.equal(git('rev-parse', tag), executable);
    assert.equal(JSON.parse(readFileSync(path.join(receiver, 'draft', 'versions.json'), 'utf8')).versions[1].snapshot, executable);
    git('-C', publisher, 'update-index', '--chmod=-x', 'draft/build.sh');
    git('-C', publisher, 'commit', '-qm', '同样的内容，普通文件模式');
    const register = run('version-diff.mjs', '--register', '2', '--dir', path.join(publisher, 'draft'),
      '--design', 'DSN-0123ABCD', '--commit', git('-C', publisher, 'rev-parse', 'HEAD'));
    assert.equal(register.status, 0, register.stderr);
    assert.equal(git('rev-parse', tag), executable);
    git('tag', '-d', tag);

    const synced = run('release.mjs', 'sync', '--dir', 'draft', '--merge');
    assert.equal(synced.status, 0, synced.stderr);
    const report = JSON.parse(synced.stdout);
    assert.deepEqual([report.latest, report.take, report.combined, report.conflicts], [2, ['build.sh', 'design.json'], ['思路.md'], []]);
    assert.equal(readFileSync(path.join(draft, '思路.md'), 'utf8'), text('对方改的开头', '我改的结尾'));
    const row = JSON.parse(readFileSync(path.join(draft, 'versions.json'), 'utf8')).versions[1];
    assert.equal(row.commit, v2); assert.match(row.snapshot, /^[0-9a-f]{40}$/);
    // 第二个工作区也取回同一版，必须复用相同内容的共享标签。
    git('-C', sibling, 'restore', '--source=HEAD~1', 'draft');
    git('-C', sibling, 'commit', '-qam', '把冲突位置让给新稿');
    const second = apply(theirs);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(git('rev-parse', tag), row.snapshot);
    assert.equal(JSON.parse(readFileSync(path.join(theirs, 'versions.json'), 'utf8')).versions[1].snapshot, row.snapshot);
    assert.equal(readFileSync(path.join(theirs, '思路.md'), 'utf8'), text('对方改的开头', '我改的结尾'));
    assert.equal(JSON.parse(run('release.mjs', 'sync', '--dir', 'draft').stdout).sync, 'current');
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

test('Windows 检出不占用整页，跨位置合并仍用本地换行，同处冲突保留原稿和登记', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cds-sync-eol-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const draft = path.join(root, 'draft');
  const read = name => readFileSync(path.join(draft, name), 'utf8');
  const write = (name, text) => writeFileSync(path.join(draft, name), text);
  const page = (heading, footer) => [heading, '正文 1', '正文 2', '正文 3', footer, ''].join('\n');
  const crlf = text => text.replaceAll('\n', '\r\n');
  try {
    mkdirSync(draft);
    git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
    git('config', 'core.autocrlf', 'true');
    write('.gitattributes', crlf('*.md text eol=crlf\n*.bin -text\n*.raw -text\n'));
    write('design.json', crlf('{"title":"V1"}\n'));
    write('正文 page.tsx', crlf(page('旧标题', '原记录')));
    write('说明.md', crlf(page('旧标题', '原记录')));
    write('资源.bin', 'x\0\n');
    write('原始.raw', 'keep\r\n');
    write('混合.raw', 'a\r\nb\n');
    git('add', 'draft'); git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD'), next = 'e'.repeat(40);
    write('versions.json', JSON.stringify({ design: 'DSN-1234ABCD', path: 'draft', versions: [{ version: 1, commit: base }] }) + '\r\n');
    for (const name of ['正文 page.tsx', '说明.md']) write(name, crlf(page('旧标题', '我的记录')));
    git('add', 'draft'); git('commit', '-qm', 'local');
    const tag = 'design/DSN-1234ABCD/v2';
    const stub = path.join(root, 'cli.py');
    writeFileSync(stub, `import sys, json, pathlib, hashlib
args = sys.argv[1:]
if 'intake' in args:
    result = {'designs':[{'designId':'DSN-1234ABCD','versionHistory':[{'version':1,'sourceCommit':'${base}'},{'version':2,'sourceCommit':'${next}'}]}]}
else:
    out = pathlib.Path(args[args.index('--out')+1]); out.mkdir()
    items = []
    for key, text in json.loads(${JSON.stringify(JSON.stringify({
      '.gitattributes': '*.md text eol=crlf\n*.bin -text\n*.raw -text\n',
      '正文 page.tsx': page('同事的标题', '原记录'), '说明.md': page('同事的标题', '原记录'),
      'design.json': '{"title":"V2"}\n', '资源.bin': 'y\0\n', '原始.raw': 'new\n', '混合.raw': 'c\r\nd\n',
    }))}).items():
        raw = text.encode(); (out/key).write_bytes(raw)
        items.append({'path':key,'sha256':hashlib.sha256(raw).hexdigest()})
    result = {'sourceCommit':'${next}','files':items}
print(json.dumps({'ok':True,'data':result}))
`);
    const sync = (...args) => spawnSync(process.execPath, [path.join(here, 'release.mjs'), 'sync', '--dir', draft, ...args],
      { cwd: root, encoding: 'utf8', env: { ...process.env, CDS_DESIGN_CLI: stub } });
    assert.equal(git('status', '--porcelain', '--', 'draft'), '');
    const preview = sync();
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout).combined, ['正文 page.tsx', '说明.md']);
    assert.equal(read('说明.md'), crlf(page('旧标题', '我的记录')));
    assert.equal(git('tag', '-l', tag), '');
    write('说明.md', crlf(page('我的标题', '我的记录')));
    git('commit', '-qam', 'overlap');
    const conflict = sync('--merge');
    assert.equal(conflict.status, 1, conflict.stderr);
    assert.deepEqual(JSON.parse(conflict.stdout).conflicts.map(c => c.name), ['说明.md']);
    assert.equal(read('说明.md'), crlf(page('我的标题', '我的记录')));
    assert.equal(JSON.parse(read('versions.json')).versions.length, 1);
    assert.equal(git('tag', '-l', tag), '');
    write('说明.md', crlf(page('旧标题', '我的记录')));
    git('commit', '-qam', 'keep remote heading');
    const merged = sync('--merge');
    assert.equal(merged.status, 0, merged.stderr);
    for (const name of ['正文 page.tsx', '说明.md']) {
      assert.equal(read(name), crlf(page('同事的标题', '我的记录')));
      assert.equal(execFileSync('git', ['show', tag + ':draft/' + name], { cwd: root, encoding: 'utf8' }), page('同事的标题', '原记录'));
    }
    assert.equal(read('design.json'), crlf('{"title":"V2"}\n'));
    assert.equal(read('资源.bin'), 'y\0\n');
    assert.equal(read('原始.raw'), 'new\n');
    assert.equal(read('混合.raw'), 'c\r\nd\n');
    assert.ok(read('versions.json').endsWith('\r\n'));
    assert.equal(JSON.parse(read('versions.json')).versions[1].commit, next);
  } finally { rmSync(root, { force: true, recursive: true }); }
});

test('只拿到私有交付包时补齐登记过的历史，三方合并保留同页双方改动，单补旧版不倒写当前稿', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cds-sync-resume-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const draft = path.join(root, 'draft'), stub = path.join(root, 'cli.py');
    const put = (name, text) => writeFileSync(path.join(draft, name), text);
    const read = name => readFileSync(path.join(draft, name), 'utf8');
    const registry = () => JSON.parse(read('versions.json'));
    const design = 'DSN-87654321', history = [1, 2, 3].map(version => ({ version, sourceCommit: String(version).repeat(40) }));
    const page = (top, bottom) => [top, '正文1', '正文2', '正文3', bottom].join('\n');
    const files = ['初稿', '旧标题', '同事的新标题'].map(top => ({ 'design.json': '{"project":"test"}', '页面.md': page(top, '旧页脚') }));
    mkdirSync(draft);
    git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
    git('config', 'core.autocrlf', 'false');
    put('design.json', files[1]['design.json']); put('页面.md', page('旧标题', '我的页脚'));
    put('versions.json', JSON.stringify({ design, path: 'draft', versions: history.slice(0, 2).map(row =>
      ({ version: row.version, commit: row.sourceCommit, subject: '保留说明' })) }));
    git('add', 'draft'); git('commit', '-qm', '收到私有交付，无远端提交');
    writeFileSync(stub, `import hashlib,json,pathlib,sys
a=sys.argv
history=${JSON.stringify(history)}
if 'intake' in a:
    data={'projectId':'test','designs':[{'designId':'${design}','versionHistory':history}]}
else:
    n=int(a[a.index('--version')+1])
    data={**history[n-1],'designId':'${design}','projectId':'test','files':[]}
    out=pathlib.Path(a[a.index('--out')+1]);out.mkdir()
    for k,v in ${JSON.stringify(files)}[n-1].items():
        (out/k).write_bytes(v.encode())
        data['files'].append({'path':k,'sha256':hashlib.sha256(v.encode()).hexdigest()})
    if n==2 and 'invalid' in __import__('os').environ:
        data['files'][0]['sha256']='0'*64
print(json.dumps({'ok':True,'data':data}))
`);
    const sync = (args = [], env = {}) => spawnSync(process.execPath, [path.join(here, 'release.mjs'), 'sync', '--dir', 'draft', ...args],
      { cwd: root, encoding: 'utf8', env: { ...process.env, CDS_DESIGN_CLI: stub, ...env } });
    const broken = sync(['--merge'], { invalid: 'yes' });
    assert.equal(broken.status, 1); assert.match(broken.stderr, /校验值不符/);
    const preview = sync();
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout).restored, [1, 2]);
    assert.equal(git('status', '--porcelain', '--', 'draft'), ''); assert.equal(git('tag'), '');
    const done = sync(['--merge']);
    assert.equal(done.status, 0, done.stderr);
    assert.equal(read('页面.md'), page('同事的新标题', '我的页脚'));
    const data = registry();
    assert.deepEqual(data.versions.map(v => v.commit), history.map(row => row.sourceCommit));
    assert.equal(data.versions[0].subject, '保留说明');
    for (const v of data.versions) assert.equal(git('rev-parse', v.tag), v.snapshot);
    const original = data.versions[0].snapshot;
    data.versions[0].snapshot = 'a'.repeat(40);
    put('versions.json', JSON.stringify(data)); put('页面.md', '后续的工作');
    git('commit', '-qam', '仅旧快照在当前工作区不可用');
    const fixed = sync(['--merge']);
    assert.equal(fixed.status, 0, fixed.stderr);
    assert.deepEqual(JSON.parse(fixed.stdout).restored, [1]);
    assert.equal(JSON.parse(fixed.stdout).latest, 3);
    assert.equal(registry().versions[0].snapshot, original);
    assert.equal(read('页面.md'), '后续的工作');
    assert.equal(JSON.parse(sync().stdout).sync, 'current');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
