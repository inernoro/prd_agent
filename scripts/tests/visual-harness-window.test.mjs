import assert from 'node:assert/strict';
import test from 'node:test';
import { loadPlaywright } from '../../.claude/skills/create-visual-test-to-kb/scripts/playwright-runtime.mjs';

const executablePath = process.env.ACC_BROWSER_EXECUTABLE;

function fakeChrome(fail = false) {
  const events = [];
  const session = {
    async send(cmd, data) {
      events.push([cmd, data]);
      if (cmd === 'Browser.getWindowForTarget') return { windowId: 17 };
      if (fail) throw new Error('unsupported');
    },
    async detach() { events.push('detach'); },
  };
  async function newContext({ viewport }) {
    return {
      async newCDPSession() { return session; },
      async newPage() {
        return {
          viewportSize: () => viewport,
          context: () => this,
          async close() { events.push('close'); },
        };
      },
    };
  }
  const runtime = { chromium: { launch: async () => ({ newContext }) } };
  const { chromium } = loadPlaywright({ env: { ACC_BROWSER_EXECUTABLE: 'chrome' }, load: () => runtime });
  return { runtime, chromium, events };
}

test('按浏览器实际视口一次校准内容区，保留上下文身份，不修改全局启动器', async () => {
  const { runtime, chromium, events } = fakeChrome();
  const viewport = { width: 1187, height: 735 };
  const opts = { executablePath: 'chrome' };
  const browser = await chromium.launch(opts);
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  const page = await context.newPage();
  assert.equal(page.context(), context);
  const original = await runtime.chromium.launch(opts);
  const untouched = await original.newContext({ viewport });
  await untouched.newPage();
  assert.deepEqual(events, [
    ['Browser.getWindowForTarget', undefined],
    ['Browser.setContentsSize', { windowId: 17, width: 1187, height: 735 }],
    'detach',
  ]);
});

test('交互登录、默认浏览器、无固定视口和手机模拟不调整外窗', async () => {
  const { chromium, events } = fakeChrome();
  const viewport = { width: 1440, height: 1000 };
  for (const [launch, settings] of [
    [{ headless: false, executablePath: 'chrome' }, { viewport }],
    [{}, { viewport }],
    [{ executablePath: 'chrome-headless-shell' }, { viewport }],
    [{ executablePath: 'chrome' }, { viewport: null }],
    [{ executablePath: 'chrome' }, { viewport, isMobile: true }],
  ]) {
    const browser = await chromium.launch(launch);
    const context = await browser.newContext(settings);
    await context.newPage();
  }
  assert.deepEqual(events, []);
});

test('校准失败释放调试连接并终止页面，不忽略异常或重新打开', async () => {
  const { chromium, events } = fakeChrome(true);
  const browser = await chromium.launch({ executablePath: 'chrome' });
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  await assert.rejects(context.newPage(), /校准 Chrome 内容区/);
  assert.deepEqual(events.map(e => Array.isArray(e) ? e[0] : e),
    ['Browser.getWindowForTarget', 'Browser.setContentsSize', 'detach', 'close']);
});

// 通过与 verify-open 相同的启动入口和默认点击验证，不能用 frame 内的脚本触发事件。
test('沙箱报告滚到最后一格后，原位单击中心能切图，视口与事件坐标不变', {
  skip: executablePath ? false : '需要设置 ACC_BROWSER_EXECUTABLE 进行真实浏览器回归',
}, async (t) => {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  for (const height of [840, 1000, 1200]) {
    const viewport = { width: 1440, height };
    const ctx = await browser.newContext({ viewport });
    const page = await ctx.newPage();
    const buttons = Array.from({ length: 20 }, (_, i) => `<button>${i + 1}</button>`).join('');
    const doc = `<!doctype html><style>
      body { margin: 0 } nav { height: 100vh; overflow: auto; float: right; width: 260px }
      button { display: block; width: 100%; height: 74px }
      </style><output>0</output><nav>${buttons}</nav>
      <script>document.querySelector('nav').onclick = e => {
        document.querySelector('output').textContent = [e.target.textContent, e.clientX, e.clientY, e.isTrusted].join(':');
      };</script>`;
    const html = `<!doctype html><style>iframe{position:fixed;inset:56px 0 0;width:100%;height:calc(100% - 56px);border:0}</style>
      <iframe sandbox="allow-scripts" srcdoc="${doc}"></iframe>`;
    await page.goto('data:text/html,' + encodeURIComponent(html));
    const frame = page.frameLocator('iframe');
    const last = frame.getByRole('button', { name: '20', exact: true });
    await last.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
    await last.click({ timeout: 5000 });
    assert.deepEqual(await page.evaluate(() => ({ width: innerWidth, height: innerHeight })), viewport);
    assert.equal(await frame.locator('output').textContent(), [20, viewport.width - 130, height - 56 - 37, true].join(':'));
    await ctx.close();
  }
});
