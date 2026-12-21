import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const harness = new URL('../../.claude/skills/create-visual-test-to-kb/scripts/harness.mjs', import.meta.url);
test('录屏按键先保留阅读时间再执行，未录屏不等待，输入值不写进字幕', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'action-cue-'));
  const prev = process.env.PWPATH;
  t.after(() => {
    if (prev === undefined) delete process.env.PWPATH;
    else process.env.PWPATH = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.PWPATH = join(dir, 'runtime.cjs');
  writeFileSync(process.env.PWPATH, "module.exports={chromium:{launch(){}},devices:{'iPhone 13':{}}}");
  const h = await import(harness);
  let ms = 0;
  let record, init;
  t.mock.method(Date, 'now', () => 1700000000000 + ms);
  const listeners = {}, pending = [];
  const page = { on() {}, context: () => ctx, waitForTimeout: async delay => { ms += delay; }, fill() {},
    video: () => ({ path: async () => join(dir, 'walkthrough.webm') }) };
  const ctx = {
    addInitScript(fn) { init = fn; }, exposeBinding(name, fn) { record = fn; }, newPage: () => page,
    async close() { for (const args of pending) await record({}, ...args); },
  };
  assert.equal(await h.withActionCue(page, '关闭弹窗', () => ms), 0);
  await h.createMobileContext({ newContext: () => ctx }, {}, { recordVideoDir: dir });
  // 模拟回调到收尾才送达。动作时间仍须取自浏览器事件，不能混入下一条字幕。
  runInNewContext(`(${init})()`, { performance: { timeOrigin: Date.now() }, window: {
    addEventListener(kind, fn) { listeners[kind] = fn; },
    async __acceptanceActionTime(...args) { pending.push(args); },
  } });
  const pressed = await h.withActionCue(page, '按 Escape 取消', () => {
    listeners.keydown({ isTrusted: true, key: 'Escape', timeStamp: ms });
    listeners.keydown({ isTrusted: true, key: 'x', timeStamp: ms });
    listeners.pointerdown({ isTrusted: false, type: 'pointerdown', timeStamp: ms });
    return ms;
  }, { leadInMs: 0 });
  assert.equal(pressed, 1000);
  await h.announceVerify(page, '弹窗已关闭');
  await h.type(page, '#name', 'PRIVATE_INPUT');
  await assert.rejects(h.withActionCue(page, '', () => {}), /操作提示/);
  assert.deepEqual(pending, [[1700000001000]]);
  await h.finalizeVideo(page, ctx, dir, 'walkthrough', { transcode: false });
  const raw = readFileSync(join(dir, 'video-timeline.json'), 'utf8');
  assert.doesNotMatch(raw, /PRIVATE_INPUT/);
  const { subtitles, preserveRanges, actionTimes } = JSON.parse(raw);
  assert.deepEqual(actionTimes, [1]);
  assert.deepEqual(subtitles.map(c => c.phase), ['intent', 'verify', 'intent']);
  assert.equal(subtitles[0].rawActionSec, pressed / 1000);
  assert.equal(preserveRanges[0].endSec, pressed / 1000);
  assert.equal(subtitles[1].rawStartSec, subtitles[0].rawEndSec);
});

test('点击超时保留失败标记，驱动可以继续拍摄失败现场', async t => {
  const h = await import(harness);
  const dir = mkdtempSync(join(tmpdir(), 'blocked-action-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = {};
  const page = {
    context: () => ctx, viewportSize: () => ({ width: 990, height: 740 }),
    url: () => 'https://example.test/read', evaluate: async () => null,
    locator: () => ({ innerText: async () => '操作区仍被遮挡。'.repeat(12) }),
    waitForTimeout: async () => {}, screenshot: async ({ path }) => writeFileSync(path, Buffer.alloc(9000)),
  };
  const target = {
    first: () => target, waitFor: async () => {}, elementHandle: async () => null,
    click: async () => { throw Object.assign(new Error('PRIVATE_LOCATOR'), { name: 'TimeoutError' }); },
  };
  const opts = { skipReady: true, overview: true };
  const result = await h.stepClick(page, dir, 1, target, 'blocked', '点击提交', opts);
  assert.equal(result.ok, false);
  assert.match(result.error, /超时/);
  const rec = h.manifest().at(-1);
  assert.equal(rec.automatedStatus, '不通过');
  assert.equal(rec.failedAction, 'click');
  assert.equal(rec.failureEvidence, false);
  assert.match(rec.caption, /点击前/);
  assert.equal(rec.failureReason, result.error);
  assert.equal(rec.warnings, undefined);
  assert.doesNotMatch(JSON.stringify([result, rec]), /PRIVATE_LOCATOR/);
  const scene = await h.stepShot(page, dir, 2, 'blocked-scene', '操作区仍被遮挡', null,
    { ...opts, failureEvidence: true, failureReason: '操作区仍被遮挡，无法提交' });
  assert.equal(scene.failureEvidence, true);
  assert.ok(readFileSync(scene.path).length);
  const warned = await h.stepClick(page, dir, 3, target, 'warned', '点击提交',
    { ...opts, expectText: '尚未加载的内容' });
  const prior = h.manifest().at(-1);
  assert.ok(prior.warnings?.some(s => s.includes('expectText')));
  assert.equal(prior.failureEvidence, false);
  assert.equal(prior.failedAction, 'click');
  assert.equal(prior.failureReason, warned.error);
  assert.doesNotMatch(JSON.stringify(prior), /PRIVATE_LOCATOR/);
  const gate = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', [
    'import json, sys, archive_report, scaffold_report_md',
    'before, scene, warned = shots = json.load(sys.stdin)',
    'scaffold_report_md.build_scaffold_markdown(manifest=shots, target="提交", url="https://example.test")',
    'assert [s["failureEvidence"] for s in shots] == [False, True, False]',
    'assert archive_report._warning_evidence_errors("fail", warned)',
    'for shot in [before, scene]:',
    '    assert not archive_report._warning_evidence_errors("fail", shot)',
    '    assert archive_report._warning_evidence_errors("pass", shot)',
    '    assert archive_report._warning_evidence_errors("conditional", shot)',
  ].join('\n')], { cwd: new URL('.', harness), input: JSON.stringify([rec, scene, prior]), encoding: 'utf8' });
  assert.equal(gate.status, 0, gate.stderr || gate.error?.message);
});

test('实际验收harness导入不依赖固定机器的Playwright绝对目录，也不启动浏览器', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const h = await import(${JSON.stringify(harness.href)}); if (typeof h.loadConfig !== 'function') process.exit(2);`],
    { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(result.status, 0, result.stderr);
});

test('运行时优先使用明确路径，配置失效不隐式换到其它安装', async () => {
  const { loadPlaywright } = await import('../../.claude/skills/create-visual-test-to-kb/scripts/playwright-runtime.mjs');
  const seen = [];
  assert.throws(() => loadPlaywright({ env: { PWPATH: '/synthetic/explicit' }, root: '/synthetic/repo',
    load(candidate) { seen.push(candidate); throw Error('missing'); } }), /PWPATH/);
  assert.deepEqual(seen, ['/synthetic/explicit']);
});
test('缺失全局安装时发现项目原锁定运行时，不安装软件或启动浏览器', async () => {
  const { loadPlaywright } = await import('../../.claude/skills/create-visual-test-to-kb/scripts/playwright-runtime.mjs');
  let launches = 0; const expected = { chromium: { launch() { launches++; } } };
  const seen = [];
  const runtime = loadPlaywright({ env: {}, root: '/synthetic/repo', load(candidate) {
    seen.push(candidate); if (candidate.endsWith('e2e/node_modules/@playwright/test')) return expected;
    throw Error('missing');
  } });
  assert.equal(runtime, expected); assert.equal(launches, 0);
  assert.deepEqual(seen, ['playwright', '/synthetic/repo/e2e/node_modules/@playwright/test']);
});

test('验收表单支持现有和旧版提交按钮，停在登录页不能记作成功', async () => {
  const { loadConfig, login } = await import(harness.href);
  const cfg = loadConfig(new URL('../acceptance.config.json', harness));
  const form = cfg.auth.browser;
  const submit = form.submitSelector;
  assert.match(submit, /开始身份确认/);
  assert.match(submit, /进入控制台/);
  form.userEnv = form.passEnv = 'PATH'; // 只在模拟页面检查调用顺序，不发送表单。
  const calls = [];
  let blocked = true;
  const page = {
    context: () => ({}),
    goto: async () => ({ status: () => 200 }),
    waitForSelector: async () => {},
    waitForTimeout: async () => {},
    fill: async sel => { calls.push(sel); },
    click: async sel => { calls.push(sel); },
    async waitForURL(matches, options) {
      assert.equal(options.timeout, 25000);
      assert.equal(matches(new URL('https://example.test/login?back=/')), false);
      assert.equal(matches(new URL('https://example.test/')), true);
      if (blocked) throw Object.assign(new Error('PRIVATE_LOGIN_TRACE'), { name: 'TimeoutError' });
    },
    url: () => 'https://example.test/',
  };
  await assert.rejects(login(page, 'https://example.test/', cfg), err => {
    assert.match(err.message, /仍在登录页/);
    assert.doesNotMatch(err.message, /PRIVATE_LOGIN_TRACE/);
    return true;
  });
  assert.deepEqual(calls, [form.userSelector, form.passSelector, submit]);
  blocked = false;
  assert.equal(await login(page, 'https://example.test/', cfg), 'https://example.test/');
});

test('登录页返回 502 时保留网络原因，不等待表单或提交凭据', async () => {
  const { login } = await import(harness.href);
  const cfg = { auth: { browser: { userEnv: 'PATH', passEnv: 'PATH', loginPath: '/login' } } };
  for (const code of ['ECONNRESET', 'untrusted-detail']) {
    const calls = [];
    const page = {
      async goto(url) {
        calls.push(url);
        return { status: () => 502, headers: () => ({ 'x-cds-preview-wait-code': code }) };
      },
      async waitForSelector() { assert.fail('不应等待输入框'); },
    };
    await assert.rejects(login(page, 'https://example.test/', cfg), err => {
      assert.match(err.message, /登录页.*HTTP 502/);
      if (code === 'ECONNRESET') assert.match(err.message, /ECONNRESET/);
      assert.doesNotMatch(err.message, /untrusted-detail/);
      return true;
    });
    assert.deepEqual(calls, ['https://example.test/login']);
  }
});

test('网页托管证据限定到可见正文，保留字数、遮挡和内外层错误检查', async t => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { shot } = await import(harness.href);
  const dir = mkdtempSync(join(tmpdir(), 'frame-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const expected = '第二批开放 55 个名额。';
  const content = '活动安排和集合地点。'.repeat(8) + expected;
  const selector = 'iframe.reader';
  const ctx = {};
  async function capture(name, { parent = '工具栏', text = content, count = 1, visible = true, framed = true } = {}) {
    const page = {
      context: () => ctx, viewportSize: () => ({ width: 990, height: 740 }),
      url: () => 'https://example.test/read', evaluate: async () => null,
      waitForTimeout: async () => {}, screenshot: async ({ path }) => writeFileSync(path, Buffer.alloc(9000)),
      locator: s => s === 'body' ? { innerText: async () => parent } : {
        count: async () => s === selector ? count : 0, evaluate: async () => visible,
      },
      frameLocator: s => ({ getByText: (query, opts) => ({
        count: async () => s === selector && query === expected && opts.exact ? 1 : 0,
        boundingBox: async () => ({ x: 16, y: 10, width: 80, height: 30 }), evaluate: async () => text,
      }) }),
    };
    return shot(page, dir, name, name, { skipReady: true, overview: true, expectText: expected,
      ...(framed ? { frameSelector: selector } : {}) });
  }
  assert.equal((await capture('visible')).frameTextChecked, true);
  assert.match((await capture('ordinary', { framed: false })).warnings.join(), /文本过少/);
  assert.match((await capture('ambiguous', { count: 2, parent: content })).warnings.join(), /iframe/);
  assert.match((await capture('covered', { visible: false, parent: content })).warnings.join(), /iframe/);
  assert.match((await capture('short', { text: expected, parent: content })).warnings.join(), /文本过少/);
  assert.match((await capture('outer', { parent: '502 Bad Gateway' })).warnings.join(), /502/);
  assert.match((await capture('inner', { text: content + '502 Bad Gateway' })).warnings.join(), /502/);
});
