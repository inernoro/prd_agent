import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const harness = new URL('../../.claude/skills/create-visual-test-to-kb/scripts/harness.mjs', import.meta.url);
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
