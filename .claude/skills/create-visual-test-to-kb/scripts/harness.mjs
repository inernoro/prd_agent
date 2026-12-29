// MAP 验收 · 模拟人类浏览器取证 harness（项目无关）
// 核心约束（见 reference/standard-v2.md §4）：
//   - 禁止 page.goto 直达业务页；登录后用 gotoByClick 点击导航进入
//   - 按可见文本/role 定位，不按写死 index
//   - 截图带 caption，1440x900 @2x，支持双主题
//
// 用法：写一个 driver.mjs，import 这些 helper 拼出本次验收的"真人路径"。
// 运行：PWPATH=$(npm root -g)/playwright node driver.mjs

import { createRequire } from 'module';
import { loadPlaywright } from './playwright-runtime.mjs';
import { clickWithPointer, hoverWithPointer, installRecordingPointer, movePointerTo } from './recording-pointer.mjs';
import {
  normalizeMarkBox,
  normalizeMarks,
  prepareDesignTask,
  commitsMatch,
  classifyDesignCases,
} from './design-acceptance.mjs';
export {
  clickWithPointer,
  hoverWithPointer,
  movePointerTo,
  normalizeMarkBox,
  normalizeMarks,
  prepareDesignTask,
  commitsMatch,
  classifyDesignCases,
};
const require = createRequire(import.meta.url);
let playwrightRuntime;
function getPlaywrightRuntime() {
  playwrightRuntime ||= loadPlaywright();
  return playwrightRuntime;
}
const pageEnvironments = new WeakMap();
const pageBoxes = new WeakMap();
const contextVideoMeta = new WeakMap();
let lastLaunchVideoDegradedReason = '';

function isOutsideRepoSafe(targetPath) {
  if (!targetPath) return false;
  if (process.env.ALLOW_REPO_ACCEPTANCE_ARTIFACTS === '1') return true;
  const pathMod = require('path');
  const root = repoRoot();
  if (!root) return true;
  const abs = pathMod.resolve(targetPath);
  const rel = pathMod.relative(pathMod.resolve(root), abs);
  return !(rel === '' || (!rel.startsWith('..') && !pathMod.isAbsolute(rel)));
}

async function briskSettle(page, ms = 360) {
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  })).catch(() => {});
  if (ms > 0) await page.waitForTimeout(ms);
}

// 显式保留需要静止画面的区间（如验证倒计时、自动消失 Toast、长轮询等待）：
// 记录进 video-timeline.json，prepare_video.py 去静止裁切时自动豁免该时间窗。
export async function holdStatic(page, ms, reason = '场景静止观察') {
  const meta = contextVideoMeta.get(page.context());
  const startSec = meta ? Math.max(0, (Date.now() - meta.startedAt) / 1000) : 0;
  await page.waitForTimeout(ms);
  if (meta) {
    const endSec = Math.max(startSec, (Date.now() - meta.startedAt) / 1000);
    meta.preserveRanges.push({
      startSec: Number(startSec.toFixed(3)),
      endSec: Number(endSec.toFixed(3)),
      reason: String(reason || '场景静止观察'),
    });
  }
}

function inferSceneFromUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = u.host.toLowerCase();
    const seg = (u.pathname.split('/').filter(Boolean)[0] || 'home').toLowerCase();
    let system = host;
    if (host.startsWith('cds.') || u.pathname.startsWith('/_cds')) system = 'CDS 控制台';
    else if (host.includes('llmgw') || host.includes('gateway')) system = '模型网关';
    else if (host.includes('github.com')) system = 'GitHub';
    else if (host.endsWith('.miduo.org')) system = 'MAP 平台';
    const routeNames = {
      design: '设计工作区',
      reports: '验收中心',
      branches: '分支预览',
      projects: '项目总览',
      planning: '工程规划',
      reviews: '代码审查',
      'code-reviews': '代码审查',
      library: '知识库',
      defects: '缺陷管理',
      login: '登录页',
      home: '首页',
    };
    return {
      origin: u.origin,
      topRoute: seg,
      system,
      pageTitle: routeNames[seg] || `/${seg}`,
      url: urlStr,
    };
  } catch {
    return null;
  }
}

// 显式登记一次场景或跨系统切换（视频播放到该时刻会在画面顶部弹出约 500ms 的轻量悬浮提示）。
export async function sceneSwitch(page, pageTitle, { system = '', crossSystem, url = '' } = {}) {
  const meta = contextVideoMeta.get(page.context());
  if (!meta) return;
  const currentUrl = url || (page && page.url ? page.url() : '');
  const inferred = inferSceneFromUrl(currentUrl);
  const resolvedSystem = String(system || (inferred && inferred.system) || '').trim();
  const resolvedTitle = String(pageTitle || (inferred && inferred.pageTitle) || '').trim();
  if (!resolvedTitle) return;
  const rawTimeSec = Math.max(0, (Date.now() - meta.startedAt) / 1000);
  const isCross = crossSystem !== undefined
    ? Boolean(crossSystem)
    : Boolean(meta.lastScene && inferred && meta.lastScene.origin !== inferred.origin);
  meta.sceneSwitches.push({
    rawTimeSec: Number(rawTimeSec.toFixed(2)),
    system: resolvedSystem,
    pageTitle: resolvedTitle,
    url: currentUrl,
    crossSystem: isCross,
    manual: true,
  });
  if (inferred) meta.lastScene = inferred;
}

// 自带录屏的桌面与移动会话共用时钟。只记录操作时刻，不收集按键、输入内容或页面数据。
async function startRecordingTimeline(ctx, touch) {
  await installRecordingPointer(ctx, { touch });
  const meta = {
    device: touch ? 'mobile' : 'desktop',
    chapters: [], preserveRanges: [], sceneSwitches: [], subtitles: [], actionTimes: [],
    activeIntent: null, lastScene: null,
  };
  await ctx.exposeBinding('__acceptanceActionTime', (_, atMs) => {
    if (Number.isSafeInteger(atMs) && atMs >= meta.startedAt) {
      meta.actionTimes.push((atMs - meta.startedAt) / 1000);
    }
  });
  await ctx.addInitScript(() => {
    const record = event => {
      if (event.isTrusted && (event.type === 'pointerdown' || event.key === 'Escape' || event.key === 'Enter')) {
        // 使用事件发生时间。跨进程回调到达时，驱动可能已开始展示下一条字幕。
        const atMs = Math.floor(performance.timeOrigin + event.timeStamp);
        void window.__acceptanceActionTime(atMs).catch(() => {});
      }
    };
    window.addEventListener('pointerdown', record, { capture: true, passive: true });
    window.addEventListener('keydown', record, { capture: true, passive: true });
  });
  meta.startedAt = Date.now();
  contextVideoMeta.set(ctx, meta);
}

function attachSceneTracker(page, meta) {
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    const info = inferSceneFromUrl(frame.url());
    if (!info) return;
    const prev = meta.lastScene;
    meta.lastScene = info;
    if (!prev) return;
    const crossOrigin = prev.origin !== info.origin;
    const crossModule = prev.topRoute !== info.topRoute;
    if (!crossOrigin && !crossModule) return;
    const nowSec = Math.max(0, (Date.now() - meta.startedAt) / 1000);
    const recentManual = meta.sceneSwitches.at(-1);
    if (recentManual && Math.abs(nowSec - recentManual.rawTimeSec) < 1.4) return;
    meta.sceneSwitches.push({
      rawTimeSec: Number(nowSec.toFixed(2)),
      system: info.system,
      pageTitle: info.pageTitle,
      url: info.url,
      crossSystem: crossOrigin,
    });
  });
}

export function loadConfig(path) {
  return JSON.parse(require('fs').readFileSync(path, 'utf8'));
}

export async function launch(cfg, opts = {}) {
  // 每次新会话清空模块级累积：同一 Node 进程内多次 launch（批量验收 / 自测）若不清空，会把上一轮的
  // shots / autoFindings 串进本轮 → result.json 混入历史 P0/P1、stale blocker 误折叠进新 manifest，
  // 造成误拒收或机读输出失真（Bugbot #4，2026-06-04）。launch 是文档化入口，在此重置最稳妥。
  shots.length = 0;
  autoFindings.length = 0;
  const session = _bumpCaptureSession(); // 令旧会话残留监听器失效（Bugbot #6）
  const sc = cfg.screenshot || {};
  // 代理环境（云端/CI 出口代理）：仅当显式设置 ACC_BROWSER_PROXY 时给 Chromium 配代理，
  // 不影响本地直连运行。TLS 由出口代理重签，浏览器需信任其 CA（云端镜像已注入 NSS 信任）。
  const launchOpts = {
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      ...(Array.isArray(opts.launchArgs) ? opts.launchArgs : []),
    ],
  };
  if (process.env.ACC_BROWSER_PROXY) launchOpts.proxy = { server: process.env.ACC_BROWSER_PROXY };
  // 镜像预装的 Chromium 与 playwright 包自带的版本号常常对不上（包要 chromium-1217，
  // 镜像只有 chromium-1194），此时 launch 会让人去跑 `npx playwright install` —— 在受限
  // 沙箱里那条路走不通，验收会卡在第一步。给一个与 ACC_BROWSER_PROXY 同构的 env 口子，
  // 显式指到镜像里那个可执行文件即可，不设则维持原行为。
  if (process.env.ACC_BROWSER_EXECUTABLE) launchOpts.executablePath = process.env.ACC_BROWSER_EXECUTABLE;
  const { chromium } = getPlaywrightRuntime();
  const browser = await chromium.launch(launchOpts);
  // opts.viewport 允许调用方覆盖视口（手机端验收时传 {width:390,height:844}）。
  const vp = opts.viewport || { width: sc.width || 1440, height: sc.height || 900 };
  const ctxOpts = {
    viewport: vp,
    deviceScaleFactor: sc.deviceScaleFactor || 2,
    ignoreHTTPSErrors: true, // 出口代理证书
    ...(opts.storageState ? { storageState: opts.storageState } : {}),
    ...(opts.isMobile ? { isMobile: true, hasTouch: true } : {}),
  };
  // 统一视觉验收：默认启用实走录屏与极光渐变指针轨迹，不支持时优雅降级并记下原因。
  lastLaunchVideoDegradedReason = '';
  const disableVideo = opts.recordVideo === false || sc.recordVideo === false || process.env.ACC_DISABLE_VIDEO === '1';
  const candidateVideoDir = opts.recordVideoDir || sc.recordVideoDir || opts.outDir || sc.outDir || '';
  let activeVideoDir = '';
  if (disableVideo) {
    lastLaunchVideoDegradedReason = '当前运行显式关闭了视频录制，已降级为关键帧截图视图';
  } else if (candidateVideoDir && isOutsideRepoSafe(candidateVideoDir)) {
    activeVideoDir = opts.recordVideoDir || sc.recordVideoDir || `${candidateVideoDir}/.raw-video`;
  }
  if (activeVideoDir) {
    try {
      require('fs').mkdirSync(activeVideoDir, { recursive: true });
      ctxOpts.recordVideo = { dir: activeVideoDir, size: { width: vp.width, height: vp.height } };
      // 关键防闪烁：Playwright Page.startScreencast 与 page.screenshot 在 deviceScaleFactor=2 下混跑时，
      // 每次截图都会触发 1~2 帧 200% 物理缓冲区缩放脉冲（页面字体与布局忽然变大一倍又弹回）。
      // 录屏开启时固定 1:1 像素比，彻底根除截图瞬间画面缩放闪烁。
      ctxOpts.deviceScaleFactor = opts.videoDeviceScaleFactor || 1;
    } catch (err) {
      activeVideoDir = '';
      lastLaunchVideoDegradedReason = `当前环境无法创建录屏目录（${err.message}），已自动降级为关键帧截图视图`;
    }
  }
  let ctx;
  try {
    ctx = await browser.newContext(ctxOpts);
  } catch (err) {
    if (ctxOpts.recordVideo) {
      delete ctxOpts.recordVideo;
      activeVideoDir = '';
      lastLaunchVideoDegradedReason = `当前浏览器环境不支持视频录制（${err.message}），已自动降级为关键帧截图视图`;
      ctx = await browser.newContext(ctxOpts);
    } else {
      throw err;
    }
  }
  if (activeVideoDir) await startRecordingTimeline(ctx, Boolean(opts.isMobile));
  const page = await ctx.newPage();
  if (activeVideoDir && contextVideoMeta.has(ctx)) {
    attachSceneTracker(page, contextVideoMeta.get(ctx));
  }
  pageEnvironments.set(page, {
    configuredMobile: Boolean(opts.isMobile),
    deviceName: opts.isMobile ? (opts.deviceName || 'custom-mobile') : 'desktop',
    mobilePathId: opts.mobilePathId || null,
    targetEnvironment: opts.environment || null,
  });
  // v1.0（issue #605 二.2 / 楼上一致共识）：默认挂上 console/network/pageerror 自动捕获——
  // 这是"人眼扫静态图永远漏的维度"，最该让机器补。driver 无需手动开，launch 即装。
  attachAutoCapture(page, { ...(opts.autoCapture || {}), _session: session });
  return { browser, ctx, page };
}

// 创建独立真实移动端 context。不能用桌面 page.setViewportSize() 代替：后者没有触控能力，
// 也不会提供移动设备 UA / deviceScaleFactor / isMobile 语义。调用方应在本 context 内重新登录，
// 从首页点击导航进入目标功能，形成独立移动端用户路径。
export async function createMobileContext(browser, cfg, opts = {}) {
  const session = _captureSession;
  const deviceName = opts.deviceName || 'iPhone 13';
  const { devices } = getPlaywrightRuntime();
  const profile = devices[deviceName];
  if (!profile) throw new Error(`未知 Playwright 移动设备：${deviceName}`);
  const viewport = opts.viewport || profile.viewport || { width: 390, height: 844 };
  const ctxOpts = {
    ...profile,
    viewport,
    isMobile: true,
    hasTouch: true,
    ignoreHTTPSErrors: true,
    ...(opts.storageState ? { storageState: opts.storageState } : {}),
  };
  const videoDir = opts.recordVideoDir;
  if (videoDir) {
    assertOutsideRepo(videoDir, '移动端录屏输出目录');
    ctxOpts.deviceScaleFactor = 1; // 与桌面录屏保持一致，防止截图瞬间切换物理像素比例。
    require('fs').mkdirSync(videoDir, { recursive: true });
    ctxOpts.recordVideo = { dir: videoDir, size: { width: viewport.width, height: viewport.height } };
  }
  const ctx = await browser.newContext(ctxOpts);
  if (videoDir) await startRecordingTimeline(ctx, true);
  const page = await ctx.newPage();
  pageEnvironments.set(page, {
    configuredMobile: true,
    deviceName,
    mobilePathId: opts.mobilePathId || 'mobile-primary',
    targetEnvironment: opts.environment || null,
  });
  attachAutoCapture(page, { ...(opts.autoCapture || {}), _session: session });
  return { ctx, page };
}

// 登录（走表单，不注入 token）。返回登录后 URL。
export async function login(page, baseUrl, cfg) {
  const b = cfg.auth.browser;
  const user = process.env[b.userEnv];
  const pass = process.env[b.passEnv];
  if (!user || !pass) throw new Error(`缺少登录凭据：请设置 env ${b.userEnv} 和 ${b.passEnv}`);
  // 归一化 baseUrl：cdscli --human preview-url 带结尾 '/'，baseUrl + '/login' 会变成 '//login'
  // 命中 SPA 兜底，登录框永不出现（实测坑：登录 20s 超时 + API 拿到 HTML）。统一去掉结尾斜杠。
  baseUrl = String(baseUrl).replace(/\/+$/, '');
  const navigation = await page.goto(baseUrl + b.loginPath, { waitUntil: 'domcontentloaded', timeout: 45000 });
  // goto 收到网关错误页也会正常返回，继续等表单会把真实的 HTTP 故障误报为登录超时。
  if (navigation && navigation.status() >= 400) {
    const code = navigation.headers()['x-cds-preview-wait-code'];
    const reason = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENOTFOUND'].includes(code)
      ? ' · ' + code : '';
    throw new Error(`登录页加载失败（HTTP ${navigation.status()}${reason}），尚未提交登录信息。`);
  }
  await page.waitForSelector(b.userSelector, { timeout: 20000 });
  if (!contextVideoMeta.has(page.context())) await page.waitForTimeout(1000);
  await withActionCue(page, '填写账号信息并登录', async () => {
    await page.fill(b.userSelector, user);
    await page.fill(b.passSelector, pass);
    await page.click(b.submitSelector);
  });
  await page.waitForFunction(() => !location.pathname.startsWith('/login'), { timeout: 25000 }).catch(() => {});
  await page.waitForTimeout(2000);
  return page.url();
}

// 录屏时先让人看见操作提示。预留区间不能被静止帧压缩裁掉。
export async function announceIntent(page, text, { stepNo = null, badge = '', leadInMs = 1000 } = {}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) return null;
  const meta = page && page.context ? contextVideoMeta.get(page.context()) : null;
  if (!meta) return null;
  const nowSec = Math.max(0, (Date.now() - meta.startedAt) / 1000);
  if (meta.activeIntent && meta.activeIntent.rawEndSec == null) {
    meta.activeIntent.rawEndSec = Number(nowSec.toFixed(3));
  }
  const cue = {
    phase: 'intent',
    stepNo: stepNo != null ? stepNo : undefined,
    badge: String(badge || (stepNo != null ? `步骤 ${stepNo} · 即将操作` : '即将操作')),
    text: cleanText,
    rawStartSec: Number(nowSec.toFixed(3)),
    rawEndSec: null,
  };
  meta.subtitles.push(cue);
  meta.activeIntent = cue;
  await holdStatic(page, Math.max(1000, Number(leadInMs) || 0), '操作前阅读提示');
  cue.rawActionSec = Number(((Date.now() - meta.startedAt) / 1000).toFixed(3));
  return cue;
}

// 覆盖原生点击、按键、触控和输入。回调执行前再记时，结果仍由断言后的 stepShot 提供。
export async function withActionCue(page, text, action, options = {}) {
  if (typeof action !== 'function' || !String(text || '').trim()) throw new Error('请同时填写操作提示和待执行的操作。');
  const cue = await announceIntent(page, text, options);
  try {
    return await action();
  } finally {
    if (cue) closeActiveIntent(page);
  }
}

function closeActiveIntent(page) {
  const meta = page && page.context ? contextVideoMeta.get(page.context()) : null;
  if (!meta || !meta.activeIntent) return;
  if (meta.activeIntent.rawEndSec == null) {
    const nowSec = Math.max(0, (Date.now() - meta.startedAt) / 1000);
    meta.activeIntent.rawEndSec = Number(Math.max(meta.activeIntent.rawStartSec + 0.15, nowSec).toFixed(3));
  }
  meta.activeIntent = null;
}

// 记录圈注和取证锚点。交付视频的字幕阅读时间由 prepare_walkthrough.py 校验。
export async function announceVerify(page, text, {
  stepNo = null,
  badge = '',
  shotName = '',
  status = 'pass',
  marks = [],
  holdMs = 1500,
} = {}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) return null;
  const meta = page && page.context ? contextVideoMeta.get(page.context()) : null;
  if (!meta) return null;
  closeActiveIntent(page);
  const startSec = Math.max(0, (Date.now() - meta.startedAt) / 1000);
  if (holdMs > 0) {
    await holdStatic(page, holdMs, `重点核验阅读锚点: ${shotName || cleanText.slice(0, 24)}`);
  }
  const endSec = Math.max(startSec + 0.25, (Date.now() - meta.startedAt) / 1000);
  const cue = {
    phase: 'verify',
    stepNo: stepNo != null ? stepNo : undefined,
    badge: String(badge || (stepNo != null ? `重点核验 #${stepNo}` : '重点核验')),
    text: cleanText,
    ...(shotName ? { shotName: String(shotName) } : {}),
    status: String(status || 'pass'),
    ...(Array.isArray(marks) && marks.length ? { marks } : {}),
    rawStartSec: Number(startSec.toFixed(3)),
    rawEndSec: Number(endSec.toFixed(3)),
  };
  meta.subtitles.push(cue);
  return cue;
}

// 模拟人类导航：点击可见文本进入目标页。禁止 goto 直达。
// 找不到入口本身就是一条缺陷（P1）——返回 {found:false} 让 driver 记录。
export async function gotoByClick(page, navText, { timeout = 8000, settleMs = 380, holdMs = 0, allowStatic = false, intentText } = {}) {
  const sel = `a:has-text("${navText}"), button:has-text("${navText}"), [role=link]:has-text("${navText}"), [role=button]:has-text("${navText}"), [role=tab]:has-text("${navText}"), nav :text("${navText}")`;
  const loc = page.locator(sel).first();
  const meta = page && page.context ? contextVideoMeta.get(page.context()) : null;
  const shouldAutoIntent = intentText !== false && (!meta?.activeIntent || ((Date.now() - meta.startedAt) / 1000 - meta.activeIntent.rawStartSec) > 1.2);
  try {
    await loc.waitFor({ state: 'visible', timeout });
    if (shouldAutoIntent) await announceIntent(page, intentText || `点击导航「${navText}」进入目标页面`);
    await clickWithPointer(page, loc, { timeout });
    if (allowStatic && holdMs > 0) await holdStatic(page, holdMs, `导航等待 ${navText}`);
    else await briskSettle(page, settleMs);
    if (shouldAutoIntent) closeActiveIntent(page);
    return { found: true, navText };
  } catch {
    if (shouldAutoIntent) closeActiveIntent(page);
    for (const opt of [{ exact: true }, { exact: false }]) {
      try {
        const byText = page.getByText(navText, opt).first();
        await byText.waitFor({ state: 'visible', timeout: Math.min(timeout, 4000) });
        if (shouldAutoIntent) await announceIntent(page, intentText || `点击导航「${navText}」进入目标页面`);
        await clickWithPointer(page, byText, { timeout });
        if (allowStatic && holdMs > 0) await holdStatic(page, holdMs, `导航等待 ${navText}`);
        else await briskSettle(page, settleMs);
        if (shouldAutoIntent) closeActiveIntent(page);
        return { found: true, navText, via: `getByText(${opt.exact ? 'exact' : 'loose'})` };
      } catch { if (shouldAutoIntent) closeActiveIntent(page); }
    }
    return { found: false, navText };
  }
}

export async function click(page, text, { timeout = 8000, settleMs = 340, holdMs = 0, allowStatic = false, intentText } = {}) {
  const loc = page.locator(`button:has-text("${text}"), a:has-text("${text}"), [role=button]:has-text("${text}"), [role=tab]:has-text("${text}")`).first();
  const meta = page && page.context ? contextVideoMeta.get(page.context()) : null;
  const shouldAutoIntent = intentText !== false && (!meta?.activeIntent || ((Date.now() - meta.startedAt) / 1000 - meta.activeIntent.rawStartSec) > 1.2);
  try {
    await loc.waitFor({ state: 'visible', timeout });
    if (shouldAutoIntent) await announceIntent(page, intentText || `点击「${text}」`);
    await clickWithPointer(page, loc, { timeout });
    if (allowStatic && holdMs > 0) await holdStatic(page, holdMs, `点击等待 ${text}`);
    else await briskSettle(page, settleMs);
    if (shouldAutoIntent) closeActiveIntent(page);
    return { ok: true, text };
  } catch (e) {
    if (shouldAutoIntent) closeActiveIntent(page);
    return { ok: false, text, error: e.message };
  }
}

export async function type(page, selector, text, { clear = true, intentText = '填写输入框' } = {}) {
  // 不把输入值或选择器写入字幕。
  const fill = async () => {
    if (clear) await page.fill(selector, '');
    await page.fill(selector, text);
  };
  if (contextVideoMeta.get(page.context())?.activeIntent || intentText === false) return fill();
  return withActionCue(page, intentText, fill);
}

// 切主题（best-effort）：设 data-theme 属性。应用不支持亮色时调用方截单张并注明。
export async function setTheme(page, mode, cfg) {
  const attr = (cfg.screenshot && cfg.screenshot.themeAttr) || 'data-theme';
  await withActionCue(page, mode === 'light' ? '切换到浅色主题' : '切换到深色主题', async () => {
    await page.evaluate(([a, m]) => document.documentElement.setAttribute(a, m), [attr, mode]);
    await page.waitForTimeout(800);
  });
}

export async function assertText(page, text) {
  return (await page.locator(`text=${JSON.stringify(text)}`).count()) > 0;
}

// 截图 + caption。返回 {name, caption, path} 供归档脚本消费。
// v2.2: 自动 waitForReady() 等页面真就绪，截后再 validate；不达标 retry 1 次后仍记录但打 warning。
const shots = [];

function repoRoot() {
  try {
    return require('child_process').execSync('git rev-parse --show-toplevel', {
      cwd: process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function assertOutsideRepo(targetPath, label) {
  if (process.env.ALLOW_REPO_ACCEPTANCE_ARTIFACTS === '1') return;
  const pathMod = require('path');
  const root = repoRoot();
  if (!root) return;
  const abs = pathMod.resolve(targetPath);
  const rel = pathMod.relative(pathMod.resolve(root), abs);
  if (rel === '' || (!rel.startsWith('..') && !pathMod.isAbsolute(rel))) {
    throw new Error(`${label} 位于 git 仓库内：${abs}。验收截图、manifest、录屏必须写到 /tmp 或对象存储，避免污染代码库。`);
  }
}

// ── v1.0：console / network / pageerror 自动捕获（issue #605 二.2，机器最该补的维度）──
// 每条 finding: { kind, severity, message, url?, status?, ts, shotIndexAtCapture }
// 自动判级（保守，避免误杀）：
//   - pageerror（未捕获 JS 异常）          → P0（页面真崩了）
//   - 5xx 响应（同源 app 自己的接口）       → P0（后端炸了）
//   - console.error                        → P1（前端报错，多半 bug，但可能第三方噪声）
//   - 4xx 响应（同源，排除 401/403/404 探测）→ P1
// blockSeverity（默认 'P0'）：≥ 此级别的 finding 会自动 attach 成"截图 warning"，
//   从而被 archive_report.py 准入校验拒收（把"机器抓到的严重错误"变成硬门禁）。
//   P1/P2 仍记进 result.json 供报告引用，但不硬阻断（避免一条第三方 console 噪声卡死整轮）。
const autoFindings = [];
let _autoCaptureCfg = { blockSeverity: 'P0', ignore: [], appHostHint: null };
// 会话令牌（Bugbot #6）：launch() 每次自增。旧 page 的监听器闭包记下它注册时的 session，
// 一旦发生新 launch（session 变了），旧监听器 push 全部失效——无需 detach/关旧浏览器即可
// 杜绝"上一轮还开着的页面把事件灌进本轮 autoFindings"的串扰。
let _captureSession = 0;
export function _bumpCaptureSession() { return ++_captureSession; }

const SEV_RANK = { P0: 0, P1: 1, P2: 2, P3: 3 };
function _sevGte(a, b) { return SEV_RANK[a] <= SEV_RANK[b]; } // P0 ≥ P1 ⇒ rank 更小

// 解析"本源 host"：appHostHint 优先，否则取当前 page host。解析不出返回 null（调用方据此保守跳过）。
function _resolveAppHost(page) {
  if (_autoCaptureCfg.appHostHint) return _autoCaptureCfg.appHostHint;
  try { const h = new URL(page.url()).host; return h || null; } catch { return null; }
}

export function attachAutoCapture(page, opts = {}) {
  _autoCaptureCfg = {
    blockSeverity: opts.blockSeverity || 'P0',
    ignore: (opts.ignore || []).map((p) => (p instanceof RegExp ? p : new RegExp(p))),
    appHostHint: opts.appHostHint || null,
  };
  const mySession = opts._session != null ? opts._session : _captureSession;
  const ignored = (s) => _autoCaptureCfg.ignore.some((re) => re.test(s || ''));

  const push = (f) => {
    if (mySession !== _captureSession) return; // 旧会话的残留监听器失效（Bugbot #6）
    if (ignored(f.message) || ignored(f.url || '')) return;
    autoFindings.push({ ...f, ts: Date.now(), shotIndexAtCapture: shots.length });
  };

  // 1) 未捕获 JS 异常 → P0
  page.on('pageerror', (err) => {
    push({ kind: 'pageerror', severity: 'P0', message: String(err && err.message || err).slice(0, 300) });
  });

  // 2) console.error → P1（只收 error，不收 warning，减少噪声）
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    // 浏览器对 4xx/5xx 自带的 "Failed to load resource" 噪声留给 response 处理器统一判级
    if (/Failed to load resource/i.test(text)) return;
    push({ kind: 'console.error', severity: 'P1', message: text.slice(0, 300) });
  });

  // 3) 网络 4xx/5xx（仅同源 app 自己的接口；第三方/静态 CDN 不计）
  page.on('response', (resp) => {
    const status = resp.status();
    if (status < 400) return;
    const url = resp.url();
    let host = '';
    try { host = new URL(url).host; } catch { return; }
    const appHost = _resolveAppHost(page);
    // 无法确定本源（about:blank / 无效 URL / 还没导航）→ 保守不记网络类 finding，
    // 否则会把第三方/CDN 的 4xx-5xx 当成本源错误，制造假 P0/P1 blocker（Bugbot #5）。
    if (!appHost) return;
    if (host !== appHost) return; // 跨域第三方资源不计
    // 401/403/404 常是探测/鉴权预检，降噪：4xx 里只有这三类不直接判级（除非 5xx）
    let severity;
    if (status >= 500) severity = 'P0';
    else if ([401, 403, 404].includes(status)) return; // 高噪声，跳过
    else severity = 'P1';
    push({ kind: 'network', severity, status, url: url.slice(0, 200), message: `HTTP ${status} ${url.slice(0, 160)}` });
  });

  // 4) 请求彻底失败（DNS / 连接 reset 等）→ P1
  page.on('requestfailed', (req) => {
    const url = req.url();
    let host = '';
    try { host = new URL(url).host; } catch { return; }
    const appHost = _resolveAppHost(page);
    if (!appHost) return;        // 无法确定本源 → 保守不记（Bugbot #5）
    if (host !== appHost) return;
    // 忽略主动 abort（SPA 取消的 fetch 很常见）
    const failure = req.failure();
    if (failure && /aborted|ERR_ABORTED/i.test(failure.errorText || '')) return;
    push({ kind: 'requestfailed', severity: 'P1', url: url.slice(0, 200), message: `请求失败 ${failure && failure.errorText} ${url.slice(0, 140)}` });
  });
}

// 取出"自某次截图后新产生的 findings"，并按 blockSeverity 折叠成截图 warning 文案。
function drainFindingsForShot(shotIndex) {
  const blockers = autoFindings.filter(
    (f) => f.shotIndexAtCapture === shotIndex && _sevGte(f.severity, _autoCaptureCfg.blockSeverity) && !f._attached,
  );
  blockers.forEach((f) => { f._attached = true; });
  return blockers.map((f) => `自动捕获(${f.severity},${f.kind}): ${f.message}`);
}

export function findings() { return autoFindings; }

// ── v1.0：主题能力探测（issue #605 二.2 楼上：dark-only 页"双主题强制"是伪命令）──
// 设 light 后采样 body 背景亮度；若与 dark 几乎无差，则该页 light-only/dark-only，
// driver 据此单图取证 + 注明，不被逼交两张一模一样的图、也不计 fail。
export async function detectThemeSupport(page, cfg) {
  const attr = (cfg && cfg.screenshot && cfg.screenshot.themeAttr) || 'data-theme';
  // 记录探测前的主题；探测结束必须恢复，否则页面被遗留在 light（最后一次 setAttribute）——
  // driver 探测后若未显式 setTheme 就截图会截到错主题，违反 §5.4（Bugbot #2，2026-06-04）。
  const original = await page.evaluate(([a]) => document.documentElement.getAttribute(a), [attr]);
  const lum = async () => page.evaluate(() => {
    const bg = getComputedStyle(document.body).backgroundColor || 'rgb(0,0,0)';
    const m = bg.match(/\d+/g) || [0, 0, 0];
    const [r, g, b] = m.map(Number);
    return 0.299 * r + 0.587 * g + 0.114 * b; // 0(黑)~255(白)
  });
  await page.evaluate(([a]) => document.documentElement.setAttribute(a, 'dark'), [attr]);
  await page.waitForTimeout(400);
  const darkLum = await lum();
  await page.evaluate(([a]) => document.documentElement.setAttribute(a, 'light'), [attr]);
  await page.waitForTimeout(400);
  const lightLum = await lum();
  const delta = Math.abs(lightLum - darkLum);
  // 亮度差 < 24 视为"切了主题但没变"——该页不真支持双主题
  const supportsLight = delta >= 24;
  // 忠实恢复探测前状态：原本就没有该属性的页面（如 report-agent 把"无属性"当 dark，prd-admin 同理）
  // 必须 removeAttribute 还原，而非写死 'dark'——写 'dark' 会给"无属性=dark"的页面凭空加上属性，
  // 让后续截图主题与真实默认态偏离（Bugbot #3，2026-06-04）。
  await page.evaluate(([a, m]) => {
    if (m === null) document.documentElement.removeAttribute(a);
    else document.documentElement.setAttribute(a, m);
  }, [attr, original]);
  await page.waitForTimeout(200);
  return { supportsLight, darkLum: Math.round(darkLum), lightLum: Math.round(lightLum), delta: Math.round(delta), restoredTheme: original === null ? '(removed)' : original };
}

// ── v1.0：导航 timing（issue #605 二.5，呼应 CLAUDE §6 禁止空白等待）──
export async function captureTiming(page) {
  try {
    return await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      if (!nav) return null;
      return {
        domContentLoaded: Math.round(nav.domContentLoadedEventEnd),
        load: Math.round(nav.loadEventEnd),
        firstByte: Math.round(nav.responseStart),
      };
    });
  } catch { return null; }
}

/**
 * 截图前主动等"页面真就绪"，截图后做内容校验。
 * 调用方仍可手动 waitForTimeout 强化等待；本函数是兜底，让"忘了等"也不至于截一张半成品。
 *
 * 就绪判定（三层 AND）：
 *  1. networkidle:500ms 内无网络请求（最多等 8s，超时不阻塞）
 *  2. 已知 loader 元素消失（[aria-busy="true"], .skeleton, .skeleton-loader, .map-spinner,
 *     .animate-pulse, [data-loading="true"], `text=加载中`, `text=Loading`）
 *  3. body 可见文本 ≥ 100 字（防"白屏 / 仅有空容器"）
 *
 * 截图后校验：
 *  - 文件大小 < 8KB 视为空白图（黑屏 / 1px 大小）—— 警告
 *  - body text 含明显失败词（"Cannot GET" / "Application Error" / "500 Internal"）—— 警告
 *  - 满足 expectText 选项时断言文本命中（精确锁住"这张图证明了什么"）
 */
export async function waitForReady(page, { timeout = 12000, minTextLen = 100, customLoaderSelectors = [] } = {}) {
  const t0 = Date.now();
  // 1) networkidle（最多等 8s；超时不抛错，继续走下游）
  try {
    await page.waitForLoadState('networkidle', { timeout: Math.min(8000, timeout) });
  } catch { /* 慢站/长轮询页面允许超时 */ }

  // 2) loader 消失（已知模式 + 调用方追加）
  const loaderSelectors = [
    '[aria-busy="true"]',
    '.skeleton',
    '.skeleton-loader',
    '.map-spinner',
    '.animate-pulse',
    '[data-loading="true"]',
    ...customLoaderSelectors,
  ];
  const loaderRe = /^(加载中|Loading|Loading\.+|正在加载|载入中|请稍候)/;
  const remaining = timeout - (Date.now() - t0);
  try {
    await page.waitForFunction(
      ({ selectors, reSource }) => {
        const re = new RegExp(reSource);
        // 任一 loader selector 还可见 → false
        for (const s of selectors) {
          const el = document.querySelector(s);
          if (el && el.offsetParent !== null) return false;
        }
        // 任一可见元素的 textContent 命中 loader 文案 → false
        const all = document.querySelectorAll('div, span, p, button');
        for (const el of all) {
          if (el.offsetParent === null) continue;
          const t = (el.textContent || '').trim();
          if (t && t.length < 30 && re.test(t)) return false;
        }
        return true;
      },
      { selectors: loaderSelectors, reSource: loaderRe.source },
      { timeout: Math.max(1000, remaining), polling: 200 },
    );
  } catch { /* 部分应用 loader 长期残留（如 keepalive 心跳），不阻塞 */ }

  // 3) 内容下限（防白屏）
  try {
    await page.waitForFunction(
      (min) => {
        const t = (document.body && document.body.innerText) || '';
        return t.trim().length >= min;
      },
      minTextLen,
      { timeout: Math.max(800, timeout - (Date.now() - t0)), polling: 150 },
    );
  } catch { /* 失败也不抛错，下游 validate 会把这种识别为问题 */ }

  // 微稳定窗：让 CSS transition / 渐入动画落幕（截到不正在变化的帧）
  await page.waitForTimeout(400);
}

// 网页托管的外层只有工具栏，读者看到的正文在 iframe 里。只检查调用者明确指定的
// 那一处，要求原句唯一且在截图范围内能命中。找不到时不回退到外层或其它子页面。
async function visibleFrameText(page, selector, expected) {
  if (typeof selector !== 'string' || !selector.trim() || typeof expected !== 'string' || !expected.trim()) return '';
  const frame = page.locator(selector);
  if (await frame.count() !== 1) return '';
  const target = page.frameLocator(selector).getByText(expected, { exact: true });
  if (await target.count() !== 1) return '';
  const point = await target.boundingBox({ timeout: 1000 });
  if (!point) return '';
  const shown = await frame.evaluate((el, box) => {
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return el instanceof HTMLIFrameElement && hit === el
      && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  }, point, { timeout: 1000 });
  if (!shown) return '';
  return target.evaluate(el => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return el.contains(hit) && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      ? document.body.innerText : '';
  }, null, { timeout: 1000 });
}

/**
 * 截图后内容校验。命中失败词 / 太空 / 文件过小都记录 warning 到返回值。
 * expectText: 字符串或正则，断言截图时页面 body 文本中应包含此内容。
 */
async function validateShot(page, path, expectText, allowBlockingOverlay, frameSelector) {
  const warnings = [];
  const fs = require('fs');
  try {
    const size = fs.statSync(path).size;
    if (size < 8 * 1024) warnings.push(`文件过小 ${size}B（疑似白屏/黑屏）`);
  } catch { warnings.push('截图文件读取失败'); }

  let outerText = '';
  try { outerText = await page.locator('body').innerText(); } catch {}
  let bodyText = outerText;
  if (frameSelector !== undefined) {
    bodyText = await visibleFrameText(page, frameSelector, expectText).catch(() => '');
    if (!bodyText) warnings.push('未能在指定的可见 iframe 中唯一命中预期原文');
  }
  if (!bodyText || bodyText.trim().length < 60) warnings.push('页面文本过少（< 60 字，疑似未渲染）');

  const failureKeywords = ['Cannot GET', 'Application Error', 'Internal Server Error', 'NS_ERROR', 'ChunkLoadError', 'preview is not ready', '502 Bad Gateway', '503 Service Unavailable'];
  for (const k of failureKeywords) {
    if (outerText.includes(k) || bodyText.includes(k)) warnings.push(`页面含失败关键字: ${k}`);
  }

  if (expectText) {
    const ok = expectText instanceof RegExp ? expectText.test(bodyText) : bodyText.includes(expectText);
    if (!ok) warnings.push(`expectText 未命中: ${expectText}`);
  }

  if (!allowBlockingOverlay) {
    try {
      const blocker = await page.evaluate(() => {
        const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
        const candidates = [...document.querySelectorAll('div')].filter((element) => {
          if (!(element instanceof HTMLElement) || element.classList.contains('__acc_box')) return false;
          const style = getComputedStyle(element);
          if (style.position !== 'fixed' || style.pointerEvents === 'none' || Number(style.zIndex || 0) < 9000) return false;
          const rect = element.getBoundingClientRect();
          const visibleWidth = Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0));
          const visibleHeight = Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
          return visibleWidth * visibleHeight / viewportArea >= 0.45;
        });
        const top = candidates.at(-1);
        if (!(top instanceof HTMLElement)) return null;
        return (top.getAttribute('aria-label') || top.getAttribute('title') || top.innerText || '未命名遮罩').trim().slice(0, 80);
      });
      if (blocker) warnings.push(`存在覆盖主要内容的高层弹窗/遮罩：${blocker}；若本图就是验收该弹窗，需显式 allowBlockingOverlay=true`);
    } catch { /* 遮罩检测失败不阻断其他校验 */ }
  }

  // 版式健康自动护栏（2026-06-02 反哺）：检测开启的 modal/弹窗是否「撑破」视口。
  // 根因：一次 CDS「一键部署项目」弹窗内容飞出视口顶部、主操作按钮够不到，验收却被判 PASS——
  // 因为旧 validateShot 只查"功能在不在"，不查"版式正不正"。frontend-modal.md / issues-system §5.2
  // 明确 Modal 撑破 = P0。这里把它变成每张图都跑的自动检查，杜绝靠人眼漏判。
  try {
    const layout = await page.evaluate(() => {
      const vh = window.innerHeight;
      const sels = ['[role="dialog"]', '[aria-modal="true"]', '.modal', '.cds-modal', '.ReactModal__Content'];
      const seen = new Set();
      for (const s of sels) {
        for (const el of Array.from(document.querySelectorAll(s))) {
          if (seen.has(el)) continue; seen.add(el);
          const r = el.getBoundingClientRect();
          if (r.width < 60 || r.height < 60) continue;     // 跳过隐藏/极小
          if (r.bottom <= 0 || r.top >= vh) continue;      // 跳过完全位于当前视口外的普通流式内容
          // 该容器或其子层是否提供了内部滚动？(cap 高度 + overflow 滚动 = 正确做法)
          const st = getComputedStyle(el);
          const selfScroll = /(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 4;
          const innerScroll = !!el.querySelector(
            '[style*="overflow"], .overflow-auto, .overflow-y-auto, [class*="overflow-y-auto"]'
          );
          const cutTop = r.top < -8;                         // 顶部被切（"天上去了"）
          const cutBottom = r.bottom > vh + 8;               // 底部超出视口（主操作够不到）
          if ((cutTop || cutBottom) && !selfScroll && !innerScroll) {
            return {
              kind: 'overflow',
              detail: `modal 高 ${Math.round(r.height)}px 超出视口 ${vh}px（top=${Math.round(r.top)} bottom=${Math.round(r.bottom)}），且无内部滚动 → 疑似撑破/内容飞出，主操作可能够不到`,
            };
          }
          // 桌面端多列弹窗横向挤压检测（2026-12-17 反哺）：防止 DialogContent 默认 max-w-lg (32rem) 未覆盖，
          // 把承载多列正文/列表的双栏教程或配置面板挤压成 < 600px 的窄条。
          const vw = window.innerWidth;
          if (vw >= 1024 && r.width < 600 && r.height >= 340) {
            for (const g of Array.from(el.querySelectorAll('div, section'))) {
              const gst = getComputedStyle(g);
              if (gst.display !== 'grid') continue;
              const tracks = (gst.gridTemplateColumns || '')
                .trim()
                .split(/\s+/)
                .map((v) => parseFloat(v))
                .filter((n) => Number.isFinite(n) && n >= 80);
              if (tracks.length >= 2 && g.querySelectorAll('h3, h4, p, ul, ol, pre').length >= 2) {
                const minCol = Math.min(...tracks);
                if (minCol < 250) {
                  return {
                    kind: 'squeeze',
                    detail: `modal 宽 ${Math.round(r.width)}px 在 ${vw}px 桌面视口下承载 ${tracks.length} 列正文网格（最窄列仅 ${Math.round(minCol)}px），疑似未覆盖默认 max-w-lg 导致横向挤压`,
                  };
                }
              }
            }
          }
        }
      }
      return null;
    });
    if (layout) {
      const prefix = layout.kind === 'squeeze' ? '版式挤压(P1,frontend-modal.md)' : '版式撑破(P0,frontend-modal.md)';
      warnings.push(`${prefix}: ${layout.detail}`);
    }
  } catch { /* 评估失败不阻塞 */ }

  return warnings;
}

/**
 * shot(): 截图主入口。
 * v2.2 起：自动 waitForReady() + validateShot() + 失败重试 1 次。
 *
 * @param {object} opts
 *   - fullPage: 整页截图
 *   - expectText: 断言页面含此文本（强烈推荐：让 caption 不只是描述、更是断言）
 *   - frameSelector: 指定唯一的正文 iframe，此时 expectText 必须是该帧内可见的完整原句
 *   - skipReady: 跳过就绪等待（仅极少数确知场景，如登录页输入框未就绪）
 *   - customLoaderSelectors: 项目特有的 loader 选择器
 *   - module: 全面视觉验收时的主业务模块名称，供模块预算门禁计数
 *   - slotId: 全面视觉验收计划中的唯一验收位，供门禁防重复占位和漏测
 *   - caseId / caseIds: 指定本图对应的检查项，共用截图时逐项列出。assertionId 限定单条断言。
 *   - evidenceState: 当前截图证明的状态，例如入口、输入、加载、结果或失败恢复
 *   - primaryState: 当前截图唯一负责证明的标准状态；全面视觉门禁按它逐项核销
 *   - coverageStates: 当前截图证明的标准状态数组，供全面视觉覆盖门禁逐项核对
 *   - testType: 冒烟、功能、视觉或回归
 *   - status: 通过、不通过、部分通过、未执行或需干预
 *   - automatedStatus: 自动检查结论；不传时由截图 warning 推导
 *   - manualStatus: 人工视觉结论；不传时沿用调用方声明的 status
 *   - theme: light 或 dark；不传时从页面主题自动识别
 *   - methodAnchor: 报告内关联测试方法锚点
 *   - breadcrumb: 从入口到当前状态的真实页面操作路径
 *   - environment: cds 或 production；不传时继承 launch/createMobileContext 的同名选项
 *   - runId: 本轮稳定冒烟运行标识；不传时读取 STABLE_SMOKE_RUN_ID
 *   - commit: 本轮待验收提交；不传时读取 STABLE_SMOKE_COMMIT
 *   - failureEvidence: 当前图是否专门证明一个意外失败。按预期拒绝的负向用例用通过证据
 *   - failureReason: failureEvidence=true 时必须说明失败事实，归档门禁会核对
 *   - failureSeverity: 失败分级。只有明确为 P2/P3 的非核心风险可用 conditional
 *   - allowBlockingOverlay: 当前截图本来就在验收全屏弹窗或教程遮罩；默认 false
 */
export async function shot(page, outDir, name, caption, opts = {}) {
  const {
    fullPage = false,
    expectText,
    frameSelector,
    skipReady = false,
    customLoaderSelectors = [],
    overview = false,
    mobilePathId,
    mobileStage,
    module,
    slotId,
    evidenceState,
    primaryState,
    coverageStates,
    testType,
    status,
    automatedStatus,
    manualStatus,
    theme,
    methodAnchor,
    breadcrumb,
    environment: targetEnvironment,
    runId,
    commit,
    failureEvidence = false,
    failureReason,
    failureSeverity,
    allowBlockingOverlay = false,
    boxes: optBoxes,
    caseId,
    caseIds,
    assertionId,
    evidenceKind,
    actualText,
    actualValue,
  } = opts;
  if (caseIds != null && (!Array.isArray(caseIds) || !caseIds.every(id => typeof id === 'string' && id.trim()))) {
    throw new Error('caseIds 应为检查项编号数组');
  }
  assertOutsideRepo(outDir, '截图输出目录');
  require('fs').mkdirSync(outDir, { recursive: true });
  const path = `${outDir}/${name}.png`;
  const captureCleanScreenshot = async () => {
    await page.evaluate((h) => window.__setRecordingPointerHidden?.(h), true).catch(() => {});
    try {
      await page.screenshot({ path, fullPage });
    } finally {
      await page.evaluate((h) => window.__setRecordingPointerHidden?.(h), false).catch(() => {});
    }
  };

  // 1) 等就绪
  if (!skipReady) await waitForReady(page, { customLoaderSelectors });

  // 2) 第一次截图（通过 opacity 瞬时隐去录屏指针画布，避免注入临时 <style> 触发整页重排或缩放闪烁）
  await captureCleanScreenshot();

  // 3) 校验
  let warnings = await validateShot(page, path, expectText, allowBlockingOverlay, frameSelector);

  // 4) 有 warning 时再等 2s 重试一次（覆盖"刚好慢一拍"的情况）
  if (warnings.length > 0) {
    console.log(`  ! ${name} 首次截图有问题：${warnings.join(' | ')} —— 等 2.5s 后重试`);
    await page.waitForTimeout(2500);
    if (!skipReady) await waitForReady(page, { timeout: 8000, customLoaderSelectors });
    await captureCleanScreenshot();
    warnings = await validateShot(page, path, expectText, allowBlockingOverlay, frameSelector);
  }

  // 5) v1.0：把"截这张图之前自动捕获到的 ≥blockSeverity 错误"折叠进本图 warnings。
  //    这样一条 P0 console/network 错误会让该截图带 warning → archive_report.py 准入直接拒收，
  //    把"机器抓到的严重运行时错误"变成硬门禁（issue #605 二.2 / 楼上一致诉求）。
  const autoWarns = drainFindingsForShot(shots.length);
  if (autoWarns.length) warnings = warnings.concat(autoWarns);

  // 6) §B2 标注硬门禁（2026-06-05）：截图瞬间页面上有没有标记(box/circle = .__acc_box)?
  //    指向具体元素/差异的证据图没标记 → 读者"看到一个单独页面就懵逼"。这里自动探测并落进 manifest，
  //    archive_report.py 准入据此拒收，把"必须画框/圈"从 §B2 的纸面规则变成跑不过的硬门禁。
  //    整体观感/全局布局图无单一重点 → 调用方显式传 opts.overview=true 豁免。
  const annotated = await page.evaluate(() => document.querySelectorAll('.__acc_box').length > 0).catch(() => false);
  if (!annotated && !overview) {
    console.log(`  [警告] ${name} 未画框/圈：指向性证据必须标注(stepClick/stepShot(highlight)/box)，整体图请传 {overview:true}`);
  }

  const viewport = page.viewportSize();
  let boxViewport = viewport;
  const rawPixelBoxes = Array.isArray(optBoxes)
    ? optBoxes
    : (annotated ? (pageBoxes.get(page) || []) : []);
  let adjustedBoxes = rawPixelBoxes;
  if (fullPage && rawPixelBoxes.length) {
    const scrollInfo = await page.evaluate(() => ({
      scrollX: window.scrollX || 0,
      scrollY: window.scrollY || 0,
      width: Math.max(document.documentElement.scrollWidth || 0, window.innerWidth || 0),
      height: Math.max(document.documentElement.scrollHeight || 0, window.innerHeight || 0),
    })).catch(() => null);
    if (scrollInfo && scrollInfo.width > 0 && scrollInfo.height > 0) {
      boxViewport = { width: scrollInfo.width, height: scrollInfo.height };
      adjustedBoxes = rawPixelBoxes.map((b) => ({
        ...b,
        x: Number(b.x ?? b.left ?? b.px ?? 0) + scrollInfo.scrollX,
        y: Number(b.y ?? b.top ?? b.py ?? 0) + scrollInfo.scrollY,
      }));
    }
  }
  const pixelBoxes = adjustedBoxes
    .map((b) => ({
      x: Number(b.x ?? b.left ?? b.px),
      y: Number(b.y ?? b.top ?? b.py),
      w: Number(b.w ?? b.width ?? b.pw),
      h: Number(b.h ?? b.height ?? b.ph),
    }))
    .filter((b) => [b.x, b.y, b.w, b.h].every(Number.isFinite) && b.w > 0 && b.h > 0);
  const marks = normalizeMarks(pixelBoxes, boxViewport);
  const touchPoints = await page.evaluate(() => Number(navigator.maxTouchPoints || 0)).catch(() => 0);
  const pageEnvironment = pageEnvironments.get(page) || {};
  const isMobile = Boolean(
    pageEnvironment.configuredMobile
    && viewport
    && viewport.width <= 480
    && touchPoints >= 1,
  );
  // 实测，不取脚本意图：这个字段曾经把 20 张暗色图全记成 light（调用方传什么就记什么），
  // 于是「浅色其实没切成功」在账面上看不出来 —— predicate-and-wiring-discipline 形状 6。
  // 现在无论调用方传没传 theme，都以页面当时真实渲染出来的为准。
  const resolvedTheme = await page.evaluate((mark) => {
    const root = document.documentElement;
    // 标记只当**线索**，不当结论。切主题时 data-theme / class 先翻，对应的 CSS 没生效
    // （变量没加载、样式表 404、选择器写错）是完全可能的 —— 而那恰恰是双主题验收要抓的
    // 那一种失败：标记说 light、屏幕上是暗的，证据却按 light 记账，覆盖检查还判通过。
    // 所以先量真实底色；量得出来就以量到的为准，量不出来才退回标记。
    const marker = (() => {
      const declared = root.getAttribute('data-theme') || document.body?.getAttribute('data-theme');
      if (declared === 'light' || declared === 'dark') return declared;
      if (root.classList.contains('dark') || document.body?.classList.contains('dark')) return 'dark';
      if (root.classList.contains('light') || document.body?.classList.contains('light')) return 'light';
      return null;
    })();
    // 兜底量真实底色，而不是问 prefers-color-scheme —— 无头浏览器默认答 light，
    // 于是一整套暗色截图会被记成 light（这正是那次 20 张全记错的成因）。
    //
    // 必须看 alpha：body 的背景常常是 rgba(0,0,0,0)（完全透明，看得见的底色其实来自 html
    // 或更外层）。只取 rgb 三个分量的话，那三个 0 会被当成纯黑 —— 浅色页反而被记成 dark，
    // 双主题证据比不量还错。所以只认**不透明**的背景，半透明/全透明一律往外层找；
    // 都不透明不了就退回媒体查询。
    const opaqueTheme = (el) => {
      if (!el) return null;
      const value = getComputedStyle(el).backgroundColor || '';
      const rgb = value.match(/^rgba?\(([^)]+)\)$/);
      // color-mix(in srgb, ...) 在 Chromium 中返回 0 到 1 的 sRGB 通道。
      const srgb = value.match(/^color\(srgb\s+([^)]+)\)$/);
      if (!rgb && !srgb) return null;
      const parts = rgb ? rgb[1].split(',').map(Number)
        : srgb[1].trim().split(/\s*\/\s*|\s+/).map((v, i) => Number(v) * (i < 3 ? 255 : 1));
      const [r, g, b] = parts;
      const a = parts.length > 3 ? parts[3] : 1;
      if (![r, g, b, a].every((v) => Number.isFinite(v))) return null;
      if (a < 1) return null;
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 128 ? 'dark' : 'light';
    };
    // 应用壳可能一直是深色，前景阅读页或抽屉才是真正看见的主题。
    // 从实际标注的视口坐标往上找；跳过小控件、半透明遮罩和验收标签。
    const cx = Number(mark?.x) + Number(mark?.w) / 2;
    const cy = Number(mark?.y) + Number(mark?.h) / 2;
    const x = cx >= 0 && cx < innerWidth ? cx : innerWidth / 2;
    const y = cy >= 0 && cy < innerHeight ? cy : innerHeight / 2;
    let node = document.elementFromPoint(x, y);
    while (node && node !== document.body && node !== root) {
      const rect = node.getBoundingClientRect();
      const panel = rect.width >= Math.min(innerWidth * 0.6, 320) && rect.height >= innerHeight * 0.55;
      // 悬浮菜单可以由 portal 直接挂到 body。只认面板自身，不将菜单项、提示气泡当作主题。
      const popup = rect.width >= 180 && rect.height >= 96 && getComputedStyle(node).position === 'fixed';
      if (panel || popup) {
        const surface = opaqueTheme(node);
        if (surface) return surface;
      }
      node = node.parentElement;
    }
    const measured = opaqueTheme(document.body) || opaqueTheme(root);
    if (measured) return measured;
    if (marker) return marker;
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }, rawPixelBoxes[0] || null).catch(() => null);
  const actualPageUrl = page.url();
  let pageOrigin;
  let pagePath;
  try {
    const parsedPageUrl = new URL(actualPageUrl);
    pageOrigin = parsedPageUrl.origin;
    pagePath = parsedPageUrl.pathname;
  } catch {
    pageOrigin = undefined;
    pagePath = undefined;
  }
  const rec = {
    name,
    caption,
    path,
    runId: runId || process.env.STABLE_SMOKE_RUN_ID || undefined,
    commit: commit || process.env.STABLE_SMOKE_COMMIT || undefined,
    capturedAt: new Date().toISOString(),
    pageOrigin,
    pagePath,
    annotated,
    overview,
    viewport,
    touchPoints,
    isMobile,
    deviceName: pageEnvironment.deviceName || null,
    mobilePathId: mobilePathId || pageEnvironment.mobilePathId || null,
    mobileStage: mobileStage || null,
    module: module || null,
    slotId: slotId || null,
    evidenceState: evidenceState || null,
    primaryState: primaryState || null,
    coverageStates: Array.isArray(coverageStates) ? coverageStates : undefined,
    testType: testType || undefined,
    status: status || undefined,
    automatedStatus: warnings.length > 0 ? '不通过' : automatedStatus || '通过',
    manualStatus: manualStatus || status || undefined,
    theme: resolvedTheme || undefined,
    viewportClass: isMobile ? 'mobile' : 'desktop',
    methodAnchor: methodAnchor || undefined,
    breadcrumb: breadcrumb || undefined,
    environment: targetEnvironment || pageEnvironment.targetEnvironment || undefined,
    failureEvidence: Boolean(failureEvidence),
    failureReason: failureReason || null,
    failureSeverity: failureSeverity || undefined,
    allowBlockingOverlay: Boolean(allowBlockingOverlay),
    warnings: warnings.length ? warnings : undefined,
    ...(pixelBoxes.length ? { pixelBoxes } : {}),
    ...(marks.length ? { marks } : {}),
    ...(caseId ? { caseId } : {}),
    ...(caseIds?.length ? { caseIds: [...new Set(caseIds)] } : {}),
    ...(assertionId ? { assertionId } : {}),
    ...(evidenceKind ? { evidenceKind } : {}),
    ...(frameSelector !== undefined ? { frameTextChecked: warnings.length === 0 } : {}),
    ...(actualText !== undefined ? { actualText } : {}),
    ...(actualValue !== undefined && Number.isFinite(Number(actualValue)) ? { actualValue: Number(actualValue) } : {}),
  };
  shots.push(rec);
  const vMeta = contextVideoMeta.get(page.context());
  if (vMeta) {
    const rawTimeSec = Math.max(0, (Date.now() - vMeta.startedAt) / 1000);
    const cleanKey = String(name || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    vMeta.chapters.push({
      name,
      label: caption,
      rawTimeSec: Number(rawTimeSec.toFixed(2)),
      anchor: cleanKey ? `#fig-${cleanKey}` : '',
    });
    if (!opts._suppressAutoSubtitle && opts.verifyText !== false) {
      await announceVerify(page, opts.verifyText || caption, {
        stepNo: opts.stepNo ?? null,
        badge: opts.verifyBadge || (annotated ? '重点核验' : '画面核验'),
        shotName: name,
        status: failureEvidence ? 'fail' : 'pass',
        marks,
        holdMs: opts.verifyHoldMs ?? 1500,
      });
    }
  }
  if (warnings.length > 0) {
    console.log(`  [警告] 截图 ${name} | ${caption} | 仍有警告: ${warnings.join(' | ')}`);
  } else {
    console.log(`  截图 ${name} | ${caption}${annotated ? '' : overview ? ' (overview 豁免标注)' : ' (未标注!)'}`);
  }
  return rec;
}

export function manifest() { return shots; }
// 把截图清单写出，供 archive_report.py 读取（name/caption/path/warnings）。
// v1.0：同时写一份机读 result.json（issue #605 二.3），供下游 Agent（issues-visual-run / autofix）
//   直接消费，不必解析 markdown。manifest.json 契约不变（仍是 shots 数组，向后兼容 archive_report.py）。
// extra 可带 { verdict, target, themeSupport, timing, branch, commit }。
export function writeManifest(outDir, extra = {}) {
  const fs = require('fs');
  assertOutsideRepo(outDir, 'manifest 输出目录');
  // 闭合"晚到 P0"漏洞（Bugbot #1，2026-06-04）：drainFindingsForShot 只把 finding 折叠进"之后某次
  // shot() 调用"的 warnings。最后一张截图之后才抛的 ≥blockSeverity finding（典型：收尾时的未捕获
  // 异常 / 5xx）没有后续 shot 来 drain，会只躺在 result.json 里、不进 manifest.json，而 archive_report.py
  // 只按 manifest warnings 拒收 → 这轮可能照样 archive 成 pass。收尾时把这些"孤儿 blocker"挂到最后一张
  // 截图的 warnings 上，确保它进 manifest → 准入照样拒收。零截图的情况由档位截图下限(L0≥1)兜底拒收。
  const orphanBlockers = autoFindings.filter(
    (f) => !f._attached && _sevGte(f.severity, _autoCaptureCfg.blockSeverity),
  );
  if (orphanBlockers.length && shots.length) {
    const last = shots[shots.length - 1];
    last.warnings = (last.warnings || []).concat(
      orphanBlockers.map((f) => `自动捕获(${f.severity},${f.kind},末次截图后/未挂载): ${f.message}`),
    );
    // 稳定冒烟视觉门禁按结构化状态裁决，不读取 warnings 文案。晚到 blocker 除了留下诊断证据，
    // 还必须把最后一条证据的自动结论降为不通过，否则归档会拒收、前置门禁却可能误放行。
    last.automatedStatus = '不通过';
    orphanBlockers.forEach((f) => { f._attached = true; });
  }
  fs.writeFileSync(`${outDir}/manifest.json`, JSON.stringify(shots, null, 2));
  const p0 = autoFindings.filter((f) => f.severity === 'P0').length;
  const p1 = autoFindings.filter((f) => f.severity === 'P1').length;
  const unattachedBlockers = autoFindings.filter((f) => !f._attached && _sevGte(f.severity, _autoCaptureCfg.blockSeverity)).length;
  const result = {
    generatedAt: new Date().toISOString(),
    verdict: extra.verdict || null,
    target: extra.target || null,
    branch: extra.branch || null,
    commit: extra.commit || null,
    taskId: extra.taskId || null,
    designId: extra.designId || null,
    runId: extra.runId || null,
    themeSupport: extra.themeSupport || null,
    timing: extra.timing || null,
    shots: shots.map((s) => ({ name: s.name, caption: s.caption, warnings: s.warnings || [] })),
    autoFindings: autoFindings.map(({ _attached, ...f }) => f),
    autoFindingsSummary: { P0: p0, P1: p1, total: autoFindings.length, unattachedBlockers },
  };
  fs.writeFileSync(`${outDir}/result.json`, JSON.stringify(result, null, 2));
  const statusFile = `${outDir}/video-status.json`;
  if (lastLaunchVideoDegradedReason && !fs.existsSync(statusFile)) {
    fs.writeFileSync(statusFile, JSON.stringify({
      status: 'degraded',
      reason: lastLaunchVideoDegradedReason,
    }, null, 2));
  }
  if (p0 || p1) {
    console.log(`  [自动捕获] P0=${p0} P1=${p1}（详见 result.json autoFindings；P0 已折叠进截图 warnings → 准入会拒收）`);
  }
  return `${outDir}/manifest.json`;
}

// 统一视觉验收：收尾保存过程视频并自动调用 prepare_video.py 去静止转码（>0.85s 静止帧自动裁切）。
// 若当前机器无 ffmpeg/libx264，则记录优雅降级状态至 video-status.json，绝不抛错中断验收。
export async function finalizeVideo(page, ctx, outDir, name = 'walkthrough', opts = {}) {
  const fs = require('fs');
  const pathMod = require('path');
  const { spawnSync } = require('child_process');
  const { fileURLToPath } = require('url');
  assertOutsideRepo(outDir, '录屏输出目录');
  fs.mkdirSync(outDir, { recursive: true });
  const statusPath = `${outDir}/video-status.json`;
  const vMeta = contextVideoMeta.get(ctx) || { chapters: [], preserveRanges: [], sceneSwitches: [], subtitles: [] };
  if (vMeta.activeIntent && vMeta.activeIntent.rawEndSec == null) {
    const endSec = Math.max(vMeta.activeIntent.rawStartSec + 0.2, (Date.now() - (vMeta.startedAt || Date.now())) / 1000);
    vMeta.activeIntent.rawEndSec = Number(endSec.toFixed(3));
    vMeta.activeIntent = null;
  }
  const timelinePath = `${outDir}/video-timeline.json`;
  const writeTimeline = () => fs.writeFileSync(timelinePath, JSON.stringify({
    device: vMeta.device,
    recordedAt: vMeta.startedAt ? new Date(vMeta.startedAt).toISOString() : undefined,
    chapters: vMeta.chapters,
    preserveRanges: vMeta.preserveRanges,
    sceneSwitches: vMeta.sceneSwitches || [],
    subtitles: vMeta.subtitles || [],
    actionTimes: (vMeta.actionTimes || []).slice().sort((a, b) => a - b),
  }, null, 2));

  const video = page && page.video && page.video();
  if (!video) {
    writeTimeline();
    const reason = lastLaunchVideoDegradedReason || '当前会话未启用浏览器视频录制，已自动降级为关键帧截图视图';
    fs.writeFileSync(statusPath, JSON.stringify({ status: 'degraded', reason }, null, 2));
    return null;
  }
  try {
    // 关闭期间仍可能收到最后一次按键的回调。录屏收尾异常时也保留已采集的时间轴。
    try { await ctx.close(); } finally { writeTimeline(); }
    const raw = await video.path();
    const ext = raw.split('.').pop();
    const rawDest = `${outDir}/${name}.${ext}`;
    if (raw !== rawDest) {
      try { fs.renameSync(raw, rawDest); } catch { fs.copyFileSync(raw, rawDest); }
    }
    console.log(`  原始过程录屏已保存: ${rawDest}`);
    if (opts.transcode === false) {
      fs.writeFileSync(statusPath, JSON.stringify({ status: 'raw', rawPath: rawDest }, null, 2));
      return rawDest;
    }

    const prepareScript = pathMod.join(pathMod.dirname(fileURLToPath(import.meta.url)), 'prepare_video.py');
    const mp4Dest = `${outDir}/${name}.mp4`;
    const pyCandidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
    let lastReason = '当前运行环境未找到 Python 或 ffmpeg 转码组件，已自动降级为关键帧截图视图';
    for (const pyBin of pyCandidates) {
      const args = [
        prepareScript,
        '--input', rawDest,
        '--output', mp4Dest,
        '--timeline', timelinePath,
        '--max-static', String(opts.maxStaticSec ?? 0.85),
        '--keep-static', String(opts.keepStaticSec ?? 0.42),
        '--overwrite',
      ];
      if (opts.autoCompact === false) args.push('--no-auto-compact');
      const run = spawnSync(pyBin, args, { encoding: 'utf8' });
      if (run.error) {
        if (run.error.code === 'ENOENT') continue;
        lastReason = `无法调用转码器（${run.error.message}），已自动降级为关键帧截图视图`;
        break;
      }
      if (run.status === 0 && fs.existsSync(mp4Dest)) {
        let meta = null;
        const metaPath = `${outDir}/${name}.meta.json`;
        if (fs.existsSync(metaPath)) {
          try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch {}
        }
        fs.writeFileSync(statusPath, JSON.stringify({
          status: 'ready',
          videoPath: mp4Dest,
          rawPath: rawDest,
          meta,
        }, null, 2));
        console.log(`  快节奏视觉验收视频已就绪: ${mp4Dest}${meta ? ` (${meta.rawDurationSec}s -> ${meta.compactDurationSec}s, maxStatic=${meta.maxStaticRunSec}s)` : ''}`);
        return mp4Dest;
      }
      const stderrText = String(run.stderr || run.stdout || '').trim().split('\n').pop() || '';
      if (run.status === 3) {
        fs.writeFileSync(statusPath, JSON.stringify({ status: 'invalid-timing', rawPath: rawDest, reason: stderrText }, null, 2));
        throw Object.assign(new Error(stderrText), { code: 'INVALID_CUE_TIMING' });
      }
      if (stderrText) lastReason = stderrText.replace(/^环境不支持视频转码（可降级）：/, '');
      break;
    }

    fs.writeFileSync(statusPath, JSON.stringify({
      status: 'degraded',
      rawPath: rawDest,
      reason: lastReason,
    }, null, 2));
    console.log(`  [录屏优雅降级] ${lastReason}`);
    return rawDest;
  } catch (e) {
    if (e.code === 'INVALID_CUE_TIMING') throw e;
    const reason = `录屏收尾异常（${e.message}），已自动降级为关键帧截图视图`;
    fs.writeFileSync(statusPath, JSON.stringify({ status: 'degraded', reason }, null, 2));
    console.log('  finalizeVideo 降级:', reason);
    return null;
  }
}

// ── ZZ 照做：画框 + 步骤序号（核心：让"点哪到哪"一目了然）──
// 在目标元素上注入通过态绿框 + 序号角标，截图前调用；截完用 clearBoxes 清掉。
// 失败证据必须由调用方显式传入红色，避免通过报告里出现红框误导读者。
// opts.shape: 'box'(默认方框,框一片区域/差异) | 'circle'(圈圈,友好地指向单个按钮/输入框/图标)
// opts.color: 十六进制色,默认通过绿 #22c55e；失败时显式传 #ff3b30
export async function box(page, locator, label, { shape = 'box', color = '#22c55e' } = {}) {
  const el = await locator.first().elementHandle().catch(() => null);
  if (!el) return false;
  const rect = await el.boundingBox().catch(() => null);
  if (!rect) return false;
  const recorded = pageBoxes.get(page) || [];
  recorded.push({
    x: rect.x,
    y: rect.y,
    w: rect.width,
    h: rect.height,
    label: String(label ?? ''),
    shape,
    color,
  });
  pageBoxes.set(page, recorded);
  await page.evaluate(({ r, label, shape, color }) => {
    const isCircle = shape === 'circle' || shape === 'ellipse';
    const pad = isCircle ? 13 : 4;
    const mk = (style) => {
      const d = document.createElement('div');
      d.className = '__acc_box';
      Object.assign(d.style, { position: 'fixed', zIndex: 2147483647, pointerEvents: 'none' }, style);
      document.body.appendChild(d);
      return d;
    };
    mk({ left: (r.x - pad) + 'px', top: (r.y - pad) + 'px', width: (r.width + pad * 2) + 'px', height: (r.height + pad * 2) + 'px',
         border: `${isCircle ? 4 : 3}px solid ${color}`, borderRadius: isCircle ? '50%' : '8px', boxShadow: `0 0 0 3px ${color}40` });
    if (label) {
      const b = mk({ left: (r.x - 13) + 'px', top: (r.y - 13 - (isCircle ? pad : 0)) + 'px', minWidth: '22px', height: '22px',
        background: color, color: '#fff', borderRadius: '11px', textAlign: 'center', padding: '0 5px',
        font: '700 13px/22px -apple-system,BlinkMacSystemFont,sans-serif' });
      b.textContent = label;
    }
  }, { r: rect, label: String(label ?? ''), shape, color });
  return true;
}

export async function clearBoxes(page) {
  pageBoxes.delete(page);
  await page.evaluate(() => document.querySelectorAll('.__acc_box').forEach((e) => e.remove())).catch(() => {});
}

// 一步「点击导航/按钮」：框住目标 + 标序号 → 截「点这里」图 → 清框 → 真点击。
// locator 由调用方构造（getByRole/getByText/...），caption 写"点这里去哪"。
// v2.2: 支持 opts.expectText 透传给 shot()，让"点这里"图也能断言页面已就绪
// opts.shape='circle' 让"点这里"标记画成圈圈（指向单个按钮更友好）
export async function stepClick(page, outDir, stepNo, locator, name, caption, { timeout = 10000, expectText, shape = 'circle', color = '#22c55e', settleMs = 380, holdMs = 0, allowStatic = false, intentText, intentBadge, ...shotOpts } = {}) {
  await locator.first().waitFor({ state: 'visible', timeout }).catch(() => {});
  if (!shotOpts.skipReady) await waitForReady(page, { customLoaderSelectors: shotOpts.customLoaderSelectors });
  const cue = await announceIntent(page, intentText || caption, {
    stepNo,
    badge: intentBadge || `步骤 ${stepNo} · 即将操作`,
  });
  await box(page, locator, stepNo, { shape, color });
  const rec = await shot(page, outDir, name, `步骤 ${stepNo} · ${caption}`, {
    expectText,
    ...shotOpts,
    skipReady: true,
    _suppressAutoSubtitle: true,
  });
  // 让目标圈选在点击前稳定呈现约 0.36s（消除 1 帧闪现），随后清框并执行极光指针移动与点击波纹
  await holdStatic(page, 360, `目标定位: ${name}`);
  await clearBoxes(page);
  if (cue) cue.rawActionSec = Number(((Date.now() - contextVideoMeta.get(page.context()).startedAt) / 1000).toFixed(3));
  try {
    await clickWithPointer(page, locator.first(), { timeout });
  } catch (err) {
    // 保留原驱动继续取证的能力。即使调用方忽略返回值，归档也不能把本次点击计作成功。
    const error = err?.name === 'TimeoutError' ? '点击超时，请检查目标是否被遮挡。' : '点击未完成，请检查页面上的目标。';
    // 记录操作结果，保留点击前截图自身的警告和证据属性。失败现场由驱动另拍。
    rec.automatedStatus = '不通过';
    rec.failedAction = 'click';
    rec.failureReason = [rec.failureReason, error].filter(Boolean).join(' ');
    rec.caption += '（点击前）';
    console.log('  stepClick 点击失败', name, error);
    closeActiveIntent(page);
    return { ok: false, error };
  }
  try {
    if (allowStatic && holdMs > 0) await holdStatic(page, holdMs, caption);
    else await briskSettle(page, settleMs);
    return { ok: true };
  } finally {
    closeActiveIntent(page);
  }
}

export async function stepHover(page, outDir, stepNo, locator, name, caption, { timeout = 10000, expectText, shape = 'circle', color = '#22c55e', settleMs = 380, holdMs = 0, allowStatic = false, intentText, intentBadge, verifyText, verifyBadge, verifyHoldMs = 1500, ...shotOpts } = {}) {
  await locator.first().waitFor({ state: 'visible', timeout }).catch(() => {});
  if (!shotOpts.skipReady) await waitForReady(page, { customLoaderSelectors: shotOpts.customLoaderSelectors });
  const cue = await announceIntent(page, intentText || caption, {
    stepNo,
    badge: intentBadge || `步骤 ${stepNo} · 即将悬停`,
  });
  if (cue) cue.rawActionSec = Number(((Date.now() - contextVideoMeta.get(page.context()).startedAt) / 1000).toFixed(3));
  try {
    await hoverWithPointer(page, locator.first(), { timeout });
    if (allowStatic && holdMs > 0) await holdStatic(page, holdMs, caption);
    else await briskSettle(page, settleMs);
    await box(page, locator, stepNo, { shape, color });
    closeActiveIntent(page);
    const rec = await shot(page, outDir, name, `步骤 ${stepNo} · ${caption}`, {
      expectText,
      ...shotOpts,
      skipReady: true,
      _suppressAutoSubtitle: true,
    });
    if (verifyText !== false) {
      await announceVerify(page, verifyText || caption, {
        stepNo,
        badge: verifyBadge || `重点核验 #${stepNo}`,
        shotName: name,
        status: shotOpts.failureEvidence ? 'fail' : 'pass',
        marks: rec.marks || [],
        holdMs: verifyHoldMs,
      });
    }
    await clearBoxes(page);
    return { ok: true, rec };
  } catch (err) {
    await clearBoxes(page).catch(() => {});
    closeActiveIntent(page);
    return { ok: false, error: err?.message || String(err) };
  }
}

// 结果/验证截图：可选框住"变化处"(toast/卡片/激活态)，序号入 caption。
// v2.2: 支持 expectText 锁定结果断言（强烈推荐：结果图就是要证明 X 文本出现了）
// opts.shape: 默认方框框住一片变化区域；指向单个元素时传 'circle'
export async function stepShot(page, outDir, stepNo, name, caption, highlight, { expectText, shape = 'box', color = '#22c55e', holdMs = 0, allowStatic = false, verifyText, verifyBadge, verifyHoldMs = 1500, ...shotOpts } = {}) {
  if (!shotOpts.skipReady) await waitForReady(page, { customLoaderSelectors: shotOpts.customLoaderSelectors });
  closeActiveIntent(page);
  if (highlight) await box(page, highlight, stepNo, { shape, color });
  const rec = await shot(page, outDir, name, `步骤 ${stepNo} · ${caption}`, {
    expectText,
    ...shotOpts,
    skipReady: true,
    _suppressAutoSubtitle: true,
  });
  if (verifyText !== false) {
    await announceVerify(page, verifyText || caption, {
      stepNo,
      badge: verifyBadge || `重点核验 #${stepNo}`,
      shotName: name,
      status: shotOpts.failureEvidence ? 'fail' : 'pass',
      marks: rec.marks || [],
      holdMs: verifyHoldMs,
    });
  }
  if (highlight) await clearBoxes(page);
  if (allowStatic && holdMs > 0) await holdStatic(page, holdMs, caption);
  return rec;
}
