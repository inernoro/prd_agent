import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repositoryRoot = fileURLToPath(new URL('../../../../', import.meta.url));

// 桌面 Chrome 的无头模式可能仍预留浏览器工具栏高度。Playwright 设置的
// window bounds 包含这段高度，导致页面能画到视口底部，跨进程 iframe 却收不到点击。
// 让 Chrome 按内容区反算外窗，在导航前完成，不改页面视口、坐标或沙箱。
async function sizeContentToViewport(page) {
  const viewport = page.viewportSize();
  if (!viewport) return;
  const session = await page.context().newCDPSession(page);
  try {
    const { windowId } = await session.send('Browser.getWindowForTarget');
    await session.send('Browser.setContentsSize', { windowId, ...viewport });
  } finally {
    await session.detach();
  }
}

// 只适配技能显式启动的桌面 Chrome。保留原始 Page/Context 身份供录屏和事件监听使用，
// 不改共享 Playwright 模块、交互式登录窗口、移动设备模拟或默认的 headless shell。
function withDesktopWindowSizing(runtime) {
  const chromium = Object.create(runtime.chromium);
  chromium.launch = async (options) => {
    const browser = await runtime.chromium.launch(options);
    if (!options?.executablePath || options.headless === false || /headless[-_]shell/i.test(options.executablePath)) {
      return browser;
    }
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (settings) => {
      const context = await newContext(settings);
      if (settings?.isMobile || settings?.viewport === null) return context;
      const newPage = context.newPage.bind(context);
      context.newPage = async () => {
        const page = await newPage();
        try {
          await sizeContentToViewport(page);
          return page;
        } catch (cause) {
          await page.close().catch(() => {});
          throw new Error('无法校准 Chrome 内容区，请使用支持窗口尺寸设置的 Chrome 或默认 Playwright 浏览器。', { cause });
        }
      };
      return context;
    };
    return browser;
  };
  return Object.create(runtime, { chromium: { value: chromium } });
}

export function loadPlaywright({ env = process.env, root = repositoryRoot, load = require } = {}) {
  const explicit = env.PWPATH?.trim();
  const candidates = explicit ? [explicit] : [
    'playwright',
    resolve(root, 'e2e/node_modules/@playwright/test'),
    resolve(root, 'cds/node_modules/playwright'),
    '/opt/node22/lib/node_modules/playwright',
  ];
  for (const candidate of candidates) {
    try {
      const runtime = load(candidate);
      if (runtime.chromium?.launch) return env.ACC_BROWSER_EXECUTABLE ? withDesktopWindowSizing(runtime) : runtime;
    } catch {
      // 缺失的候选运行时只继续发现，不输出机器路径或异常堆栈。
    }
  }
  throw new Error(explicit
    ? '配置的 Playwright 运行时不可用，请修复 PWPATH 后重试。'
    : '未找到 Playwright，请在项目 e2e 或 CDS 模块安装锁定依赖后重试。');
}
