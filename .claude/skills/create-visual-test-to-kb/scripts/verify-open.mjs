// 验收 · 归档后「自查能否打开」(项目无关，存储无关)
// 用途：归档拿到可达链接后，headless 打开真页面断言报告确实渲染（标题 + 正文 + 截图），
//       并全量核对交互报告的内部链接目标，真实点击当前桌面路径可见链接验证章节滚动。
//       标准报告另逐张点击证据卡片，核对报告自身地址、正文图和返回证据列表。
//       空页或打不开时保留原回执与首次失败记录，排查后复验。
// 链接来源：
//   - 首选 CDS 归档回执或 cdscli report deeplink 的 JSON 文件。无需手工填写 URL。
//   - 单独授权的 CDS 匿名分享链接，须实开该分享入口。
//   - 旧 MAP 知识库分享链 /s/lib/<token>（mode=doc-store 向后兼容路径）。
// 用法：node verify-open.mjs --receipt archive.log "<标题或正文里必现的一段文字>" [最少图片数=1]
// 交付时原样输出最后一行 Markdown。只使用成功退出后生成的 VERIFIED_REPORT_JSON。
// 入口不可达时默认最多尝试 3 次。报告内交互或图片失败立即保留现场。VERIFY_OPEN_MAX_ATTEMPTS=1 仅首开。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifiedReportId } from './design-acceptance.mjs';
import { loadPlaywright } from './playwright-runtime.mjs';
import { interactiveLoginOrigin, isConfiguredCdsTargetHost, readLoadedEvidenceImage, readReportReceipt,
  reportDelivery, reportEntryState, waitForConsoleLogin } from './report-view.mjs';

const rawArgs = process.argv.slice(2);
function extractFlagValue(flag) {
  const idx = rawArgs.indexOf(flag);
  if (idx < 0) return '';
  const val = rawArgs[idx + 1];
  return val && !val.startsWith('--') ? val : '';
}
const taskId = extractFlagValue('--task-id');
const explicitReportId = extractFlagValue('--report-id');
const explicitCdsCli = extractFlagValue('--cds-cli');
const receiptPath = extractFlagValue('--receipt');
const interactive = rawArgs.includes('--interactive-login');
const positional = [];
let requireVideo = false;
for (let i = 0; i < rawArgs.length; i += 1) {
  const cur = rawArgs[i];
  if (cur === '--interactive-login') continue;
  if (cur === '--video') {
    requireVideo = true;
    continue;
  }
  if (cur === '--task-id' || cur === '--report-id' || cur === '--cds-cli' || cur === '--receipt') {
    if (rawArgs[i + 1] && !rawArgs[i + 1].startsWith('--')) i += 1;
    continue;
  }
  positional.push(cur);
}
let receipt;
if (rawArgs.includes('--receipt')) {
  try {
    if (!receiptPath || rawArgs.filter(arg => arg === '--receipt').length !== 1
        || /^(?:https?|file):/i.test(positional[0] || '')) throw new Error('请只提供一份回执，不要另外填写地址。');
    receipt = readReportReceipt(fs.readFileSync(receiptPath, 'utf8'));
    if (explicitReportId && explicitReportId !== receipt.cdsReportId) throw new Error('报告编号与回执不一致。');
    if (receipt.designBind?.status === 'deferred-until-verify-open'
        && (!taskId || taskId !== receipt.designBind.taskId || receipt.designBind.reportId !== receipt.cdsReportId)) {
      throw new Error('本次归档需要延后关联，请提供与回执一致的 --task-id。');
    }
  } catch (err) {
    console.error('无法读取报告回执：' + err.message);
    process.exit(64);
  }
  positional.unshift(receipt.deeplink);
}
let loginOrigin;
if (interactive) {
  try { loginOrigin = interactiveLoginOrigin(receipt, process.env.CDS_HOST); }
  catch (err) { console.error(err.message); process.exit(64); }
}
const rawUrlArg = positional[0];
const url = (rawUrlArg && !/^https?:\/\/|^file:\/\//i.test(rawUrlArg) && fs.existsSync(rawUrlArg))
  ? pathToFileURL(path.resolve(rawUrlArg)).href
  : rawUrlArg;
const secondIsMinImg = positional[1] && /^\d+$/.test(positional[1]);
const mustText = (!secondIsMinImg && positional[1]) || receipt?.title || '';
const minImg = parseInt((secondIsMinImg ? positional[1] : positional[2]) || '1', 10);
const extraStart = secondIsMinImg ? 2 : 3;
const requiredTexts = positional.slice(extraStart).map((value) => value.trim()).filter((value) => value && value !== '--video');
if (!url) { console.error('用法: node verify-open.mjs (--receipt archive.log | <原始地址>) "<必现文字>" [最少图片数] [--video] [--task-id <taskId>] [--report-id <reportId>]'); process.exit(64); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const maxAttempts = Math.max(1, parseInt(process.env.VERIFY_OPEN_MAX_ATTEMPTS || '3', 10) || 3);
const retryDelayMs = Math.max(0, parseInt(process.env.VERIFY_OPEN_RETRY_DELAY_MS || '10000', 10) || 10000);
const settleTimeoutMs = Math.max(5000, parseInt(process.env.VERIFY_OPEN_SETTLE_TIMEOUT_MS || '25000', 10) || 25000);

// 与 harness.launch 同一套 env 口子：镜像预装的 Chromium 版本常与 playwright 包要求的
// 对不上，受限沙箱里又跑不了 `npx playwright install`，没有这个口子整条自查就走不下去。
// ACC_BROWSER_PROXY 同理：出口代理环境下不配代理连不上 CDS。
const { chromium } = loadPlaywright();
const browserOptions = interactive ? { headless: false, chromiumSandbox: true } : {
  args: [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    ...(process.env.ACC_BROWSER_ARGS ? process.env.ACC_BROWSER_ARGS.split(/\s+/).filter(Boolean) : []),
  ],
};
const browser = await chromium.launch({
  ...browserOptions,
  ...(process.env.ACC_BROWSER_EXECUTABLE ? { executablePath: process.env.ACC_BROWSER_EXECUTABLE } : {}),
  ...(process.env.ACC_BROWSER_PROXY ? { proxy: { server: process.env.ACC_BROWSER_PROXY } } : {}),
});
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, ignoreHTTPSErrors: !interactive });
// CDS 登录态深链的安全回退：匿名分享不适合内部报告时，允许调用方仅通过环境变量
// 注入 CDS access key。密钥不写入 URL、日志或报告。
// 与 archive_report.py 的 _cds_auth_headers 一致：项目级 CDS_PROJECT_KEY 优先，
// 否则回退全局 AI_ACCESS_KEY，避免只配了项目级 key 的环境验证时漏带鉴权而 exit 2。
const cdsAccessKey = interactive ? '' : (process.env.CDS_PROJECT_KEY || process.env.AI_ACCESS_KEY || '').trim();
let targetHost = '';
try { targetHost = new URL(url).host; } catch {}
const trustedTargetHost = isConfiguredCdsTargetHost(targetHost, process.env.CDS_HOST || '');
// 关键：ctx.setExtraHTTPHeaders 会给 context 内「所有」请求带上 header，
// 报告页里的外链图片 / iframe / 三方子资源都会被附上密钥，造成密钥泄漏到非 CDS host。
// 逐请求判定：只有目标与已配置 CDS_HOST 精确同主机，且子请求仍为该主机才注入密钥头。
if (cdsAccessKey && trustedTargetHost) {
  await ctx.route('**/*', async (route) => {
    const req = route.request();
    let reqHost = '';
    try { reqHost = new URL(req.url()).host; } catch {}
    if (reqHost.toLowerCase() === targetHost.toLowerCase()) {
      const headers = { ...req.headers(), 'x-ai-access-key': cdsAccessKey };
      await route.continue({ headers });
    } else {
      await route.continue();
    }
  });
}
const page = await ctx.newPage();
const attempts = [];

async function inspectRenderedContent() {
  const texts = [];
  let imgCount = 0;
  for (const frame of page.frames()) {
    try {
      texts.push(await frame.locator('body').innerText());
      imgCount += await frame.locator('img').count();
    } catch {
      // 跨代切换或 iframe 导航期间 frame 可能瞬时销毁；下一轮轮询会重新读取。
    }
  }
  return { text: texts.join('\n'), imgCount };
}

async function waitForRenderedContent(text, minImages) {
  const deadline = Date.now() + settleTimeoutMs;
  let snapshot = { text: '', imgCount: 0 };
  while (Date.now() < deadline) {
    snapshot = await inspectRenderedContent();
    const hasText = text ? snapshot.text.includes(text) : snapshot.text.trim().length > 200;
    const hasRequiredTexts = requiredTexts.every((required) => snapshot.text.includes(required));
    if (hasText && hasRequiredTexts && snapshot.imgCount >= minImages) return snapshot;
    await sleep(500);
  }
  return snapshot;
}

async function waitForEvidenceAnchor(frame, id) {
  try {
    const position = await frame.waitForFunction((targetId) => {
      const target = document.getElementById(targetId)?.getBoundingClientRect();
      return decodeURIComponent(location.hash.slice(1)) === targetId
        && target && target.top >= -2 && target.top < innerHeight;
    }, id, { timeout: settleTimeoutMs });
    await position.dispose();
  } catch (error) {
    throw new Error(`报告地址锚点或可视位置未到达 #${id}`, { cause: error });
  }
}

async function readEvidenceImageSource(image, role) {
  return image.evaluate(readLoadedEvidenceImage, { timeoutMs: settleTimeoutMs, role }, { timeout: settleTimeoutMs });
}

// 嵌入阅读器中，靠视口边缘的指针事件可能落在外层框架。将目标滚到可交互区域再点击。
async function clickEvidenceLink(link) {
  await link.evaluate(element => element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }),
    undefined, { timeout: 5000 });
  await link.click({ timeout: 5000 });
}

async function auditEvidenceCards(frame) {
  const cards = frame.locator('#evidence-gallery a.evidence-card');
  const figureCount = await frame.locator('#reportBody .figure-anchor + figure.shot').count();
  const cardCount = await cards.count();
  let checked = 0;
  let label = '证据缩略图';
  try {
    if (cardCount !== figureCount) throw new Error(`卡片 ${cardCount} 张，正文图 ${figureCount} 张`);
    if (!cardCount) return { expected: 0, checked, errors: [] };
    const rawDossier = frame.locator('details[data-raw-dossier]');
    if (await rawDossier.count()) await rawDossier.evaluate((el) => { el.open = true; });
    const fullView = frame.locator('button[data-view-mode="full"]');
    if (await fullView.isVisible()) await fullView.click({ timeout: 5000 });
    const all = frame.locator('button[data-filter="all"]');
    if (await all.isVisible()) await all.click({ timeout: 5000 });
    const contents = frame.locator('button[data-side-tab="contents"]');
    if (await contents.isVisible()) await contents.click({ timeout: 5000 });

    const targets = new Set();
    for (const card of await cards.all()) {
      const href = await card.getAttribute('href', { timeout: 5000 });
      label = href || '证据缩略图';
      if (!href?.startsWith('#fig-')) throw new Error('缺少对应正文图号');
      const id = decodeURIComponent(href.slice(1));
      const figure = frame.locator(`#reportBody .figure-anchor[id=${JSON.stringify(id)}] + figure.shot`);
      if (targets.has(id) || await figure.count() !== 1) throw new Error('图卡和正文锚点无法唯一对应');
      targets.add(id);
      const thumbnailSource = await readEvidenceImageSource(card.locator('img'), '证据缩略图');
      await clickEvidenceLink(card);
      await waitForEvidenceAnchor(frame, id);
      const figureSource = await readEvidenceImageSource(figure.locator('.shot-frame img'), '正文图');
      if (figureSource !== thumbnailSource) throw new Error('正文图片与缩略图不一致');
      await clickEvidenceLink(figure.locator('a[data-return-evidence][href="#evidence-gallery"]'));
      await waitForEvidenceAnchor(frame, 'evidence-gallery');
      if (!await frame.locator('button[data-side-tab="evidence"][aria-selected="true"]').count()) {
        throw new Error('返回后未切回证据导航');
      }
      checked += 1;
    }
    return { expected: figureCount, checked, errors: [] };
  } catch (error) {
    return { expected: figureCount, checked, errors: [`${label}: ${String(error.message || error).split('\n')[0]}`] };
  }
}

/** 首屏大图：右侧每点一张，大图就换成同一张。旧报告没有大图，不检查。 */
async function auditStage(frame) {
  const links = frame.locator('.evidence-nav a[data-stage-link]');
  const count = await links.count();
  if (!count) return [];
  // 有视频桌面报告默认收起侧栏，核验前先临时展开侧栏并切至截图页签，完成后恢复折叠态
  let expandedForAudit = false;
  const railToggle = frame.locator('[data-rail-toggle]');
  if (!(await links.first().isVisible()) && await railToggle.count() && await railToggle.first().isVisible()) {
    await railToggle.first().click({ timeout: 5000 });
    await sleep(80);
    expandedForAudit = true;
    const evTab = frame.locator('button[data-side-tab="evidence"]');
    if (await evTab.count() && await evTab.first().isVisible()) {
      await evTab.first().click({ timeout: 5000 }).catch(() => {});
      await sleep(40);
    }
  }
  // 窄屏把这一列收在「展开导航」里；放大看时大图一样能换，只在这一列看得见时逐张点
  if (!(await links.first().isVisible())) {
    if (expandedForAudit) await railToggle.first().click({ timeout: 5000 }).catch(() => {});
    return [];
  }
  const image = frame.locator('[data-viewer] [data-vw-image]');
  const errors = [];
  try {
    for (let index = 0; index < count; index += 1) {
      const link = links.nth(index);
      const label = (await link.getAttribute('href')) || `第 ${index + 1} 张`;
      try {
        const expected = await readEvidenceImageSource(link.locator('img'), '导航缩略图');
        await clickEvidenceLink(link);
        if (await readEvidenceImageSource(image, '首屏大图') !== expected) throw new Error('首屏大图没有换成这一张');
      } catch (error) {
        errors.push(`${label}: ${String(error.message || error).split('\n')[0]}`);
      }
    }
  } finally {
    if (expandedForAudit) {
      await railToggle.first().click({ timeout: 5000 }).catch(() => {});
      await sleep(60);
    }
  }
  return errors;
}

async function auditVideo(frame) {
  const video = frame.locator('video[data-acceptance-video]');
  if (!await video.count()) return false;
  const videoModeBtn = frame.locator('[data-viewer] [data-vw-mode="video"]');
  if (await videoModeBtn.count() && await videoModeBtn.first().isVisible()) {
    await videoModeBtn.first().click({ timeout: 5000 });
  }
  await video.waitFor({ state: 'visible', timeout: settleTimeoutMs });
  await video.evaluate(async (element, timeout) => {
    element.muted = true;
    let timer;
    let poll;
    try {
      await Promise.race([
        new Promise((resolve, reject) => {
          // 媒体时间推进才算通过，能找到 video 标签或读取时长并不能证明可播放。
          poll = setInterval(() => {
            if (element.videoWidth > 0 && element.currentTime > 0.05) resolve();
          }, 50);
          element.play().catch(reject);
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('录屏未能播放')), timeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
      element.pause();
    }
  }, settleTimeoutMs);
  // v1.8.0 单轨播放与零遮挡门禁：检查无双进度条冲突、放大态保留分段条、播放键可切换、滚动吸顶不压账本页签
  const dualControlsConflict = await video.evaluate((v) => {
    const hasCustom = Boolean(document.querySelector('[data-vw-scrubber]'));
    return hasCustom && v.hasAttribute('controls');
  });
  if (dualControlsConflict) {
    throw new Error('播放器同时挂了原生 controls 与自定义进度条，存在双进度条遮挡冲突');
  }
  const playBtn = frame.locator('[data-vw-play-btn]');
  if (await playBtn.count() && await playBtn.first().isVisible()) {
    await video.evaluate((v) => {
      v.muted = true;
      v.pause();
      if (v.ended || (Number.isFinite(v.duration) && v.duration > 0.5 && v.currentTime > v.duration - 0.3)) {
        v.currentTime = 0;
      }
    });
    await playBtn.first().click({ timeout: 5000 });
    await frame.waitForFunction(() => {
      const v = document.querySelector('video[data-acceptance-video]');
      return Boolean(v && !v.paused);
    }, null, { timeout: 5000 }).catch(() => {
      throw new Error('点击自定义播放按钮后视频未进入播放状态');
    });
    await playBtn.first().click({ timeout: 5000 });
    await frame.waitForFunction(() => {
      const v = document.querySelector('video[data-acceptance-video]');
      return Boolean(v && v.paused);
    }, null, { timeout: 5000 }).catch(() => {
      throw new Error('再次点击自定义播放按钮后视频未恢复暂停状态');
    });
  }
  // 兼容历史归档。新模板必须可从播放器本身进入放大并原位返回，包括禁止浏览器全屏的嵌入页。
  const expand = frame.locator('[data-vw-expand]');
  if (await expand.count()) {
    const before = await video.evaluate(v => ({ time: v.currentTime, speed: v.playbackRate }));
    await expand.click({ timeout: 5000 });
    await frame.waitForFunction(() => {
      const shell = document.querySelector('[data-vw-video-shell].is-expanded');
      const box = shell?.getBoundingClientRect();
      return box && box.width >= innerWidth - 2 && box.height >= innerHeight - 2;
    }, null, { timeout: 5000 });
    const expandedBarOk = await frame.evaluate(() => {
      const bar = document.querySelector('[data-vw-video-shell].is-expanded .vw-scrubber-bar');
      if (!bar) return true;
      const r = bar.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom <= window.innerHeight + 2;
    });
    if (!expandedBarOk) {
      throw new Error('放大/全屏模式下底部进度条被隐藏或裁出视口');
    }
    const natural = frame.locator('[data-vw-natural]');
    await natural.click({ timeout: 5000 });
    if (!await video.evaluate(v => Math.abs(v.clientWidth - v.videoWidth) < 2 && Math.abs(v.clientHeight - v.videoHeight) < 2)) {
      throw new Error('播放器未能显示录制原尺寸');
    }
    await expand.click({ timeout: 5000 });
    await frame.locator('[data-vw-expand][aria-pressed="false"]').waitFor({ timeout: 5000 });
    if (!await video.evaluate((v, state) => v.paused && Math.abs(v.currentTime - state.time) < 0.1
      && v.playbackRate === state.speed && !v.closest('.is-expanded,.is-natural'), before)) {
      throw new Error('退出放大后播放进度、暂停或倍速发生变化');
    }
  }
  const railToggle = frame.locator('[data-rail-toggle]');
  if (await railToggle.count() && await railToggle.first().isVisible()) {
    await railToggle.first().click({ timeout: 5000 });
    await sleep(80);
    const overflowAfterOpen = await frame.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    await railToggle.first().click({ timeout: 5000 });
    if (overflowAfterOpen) {
      throw new Error('展开右侧截图与目录栏后出现横向溢出');
    }
  }
  const ledgerTabbar = frame.locator('#design-acceptance-ledger .dc-tabbar');
  if (await ledgerTabbar.count()) {
    await ledgerTabbar.first().scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
    await sleep(150);
    const pinOccludesTabs = await frame.evaluate(() => {
      const pinned = document.querySelector('[data-vw-video-shell].is-pinned');
      const tabs = document.querySelector('#design-acceptance-ledger .dc-tabbar');
      if (!pinned || !tabs) return false;
      const pr = pinned.getBoundingClientRect();
      const tr = tabs.getBoundingClientRect();
      return pr.height > 0 && tr.height > 0 && tr.top < pr.bottom - 3;
    });
    await frame.evaluate(() => window.scrollTo(0, 0));
    if (pinOccludesTabs) {
      throw new Error('向下滚动后常驻吸顶播放器遮挡了下方验收账本页签栏');
    }
    const pinnedStepsTrigger = frame.locator('[data-vw-steps-menu] > summary');
    if (await pinnedStepsTrigger.count()) {
      await ledgerTabbar.first().scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
      await sleep(150);
      if (await pinnedStepsTrigger.first().isVisible()) {
        await pinnedStepsTrigger.first().click({ timeout: 5000 });
        await sleep(80);
        const popOnScreen = await frame.evaluate(() => {
          const pop = document.querySelector('[data-vw-video-shell].is-pinned .vw-steps-pop');
          if (!pop) return true;
          const r = pop.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight + 2;
        });
        await pinnedStepsTrigger.first().click({ timeout: 5000 }).catch(() => {});
        await frame.evaluate(() => window.scrollTo(0, 0));
        if (!popOnScreen) {
          throw new Error('吸顶播放器的全部步骤菜单向顶部展开被视口裁切');
        }
      } else {
        await frame.evaluate(() => window.scrollTo(0, 0));
      }
    }
  }
  return true;
}

async function auditInteractiveReports() {
  const reports = [];
  for (const frame of page.frames()) {
    try {
      if (await frame.locator('#reportBody').count() === 0) continue;
      const staticAudit = await frame.evaluate(() => {
        const links = Array.from(document.querySelectorAll('a[href^="#"]'))
          .map((link) => ({
            href: link.getAttribute('href') || '',
            text: (link.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80),
          }))
          .filter((link) => link.href.length > 1);
        const broken = links.filter((link) => {
          let id = link.href.slice(1);
          try { id = decodeURIComponent(id); } catch { return true; }
          return document.querySelectorAll(`[id="${CSS.escape(id)}"]`).length !== 1;
        });
        return { linkCount: links.length, broken };
      });

      const clickErrors = [];
      const links = frame.locator('a[href^="#"]');
      const count = await links.count();
      let clicked = 0;
      const clickedTargets = new Set();
      for (let index = 0; index < count; index += 1) {
        const link = links.nth(index);
        const href = await link.getAttribute('href');
        if (!href || href.length <= 1 || !(await link.isVisible())) continue;
        // 这一列换的是首屏大图，由 auditStage 逐张核对
        if (await link.getAttribute('data-stage-link') !== null) continue;
        let targetId = href.slice(1);
        try { targetId = decodeURIComponent(targetId); } catch {
          clickErrors.push(`${href}: 锚点编码无效`);
          continue;
        }
        if (clickedTargets.has(targetId)) continue;
        clickedTargets.add(targetId);
        const targetCount = await frame.evaluate(
          (id) => document.querySelectorAll(`[id="${CSS.escape(id)}"]`).length,
          targetId,
        );
        if (targetCount !== 1) continue;
        const label = ((await link.innerText().catch(() => '')) || href).trim().replace(/\s+/g, ' ').slice(0, 80);
        try {
          await link.click({ timeout: 5000 });
          clicked += 1;
          await sleep(50);
          const targetVisible = await frame.evaluate((id) => {
            const target = document.getElementById(id);
            if (!target) return false;
            // 点正文里的图号是就地放大，不滚走：核对放大的是不是这张图，再关掉
            const lightbox = document.getElementById('evidence-lightbox');
            if (lightbox && !lightbox.hidden) {
              const same = lightbox.querySelector('[data-lb-image]')?.getAttribute('src') === target.nextElementSibling?.getAttribute('data-lb-src');
              lightbox.querySelector('.lb-bar [data-lb-close]')?.click();
              return same;
            }
            const rect = target.getBoundingClientRect();
            return rect.top >= -2 && rect.top < window.innerHeight;
          }, targetId);
          if (!targetVisible) clickErrors.push(`${label}: 点击后目标 #${targetId} 未进入可视区`);
        } catch (error) {
          clickErrors.push(`${label}: ${error && error.message ? error.message.split('\n')[0] : String(error)}`);
        }
      }
      const standard = await frame.locator('meta[name="map-acceptance-template"][content="interactive-html-v2"]').count();
      if (standard) clickErrors.push(...await auditStage(frame));
      const evidence = standard ? await auditEvidenceCards(frame) : undefined;
      const video = await auditVideo(frame).catch((error) => {
        clickErrors.push(`录屏验证失败：${String(error.message || error).split('\n')[0]}`);
        return false;
      });
      reports.push({ ...staticAudit, clicked, clickErrors: [...clickErrors, ...(evidence?.errors ?? [])], evidence, video });
    } catch (error) {
      reports.push({ linkCount: 0, clicked: 0, broken: [], clickErrors: [String(error)] });
    }
  }
  const broken = reports.flatMap((report) => report.broken || []);
  const clickErrors = reports.flatMap((report) => report.clickErrors || []);
  const videoChecked = reports.some((report) => report.video);
  if (requireVideo && !videoChecked) clickErrors.push('缺少可播放的操作录屏');
  const evidenceExpected = reports.reduce((sum, report) => sum + (report.evidence?.expected ?? 0), 0);
  if (reports.some(report => report.evidence) && evidenceExpected < minImg) {
    clickErrors.push(`标准报告正文证据图 ${evidenceExpected} 张，需至少 ${minImg} 张`);
  }
  return {
    reportCount: reports.length,
    linkCount: reports.reduce((sum, report) => sum + (report.linkCount || 0), 0),
    clicked: reports.reduce((sum, report) => sum + (report.clicked || 0), 0),
    evidenceExpected,
    evidenceChecked: reports.reduce((sum, report) => sum + (report.evidence?.checked || 0), 0),
    videoChecked,
    broken,
    clickErrors,
    ok: reports.length > 0 && broken.length === 0 && clickErrors.length === 0,
  };
}

async function runAttempt(attempt) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  const entry = new URL(url);
  const reportId = entry.pathname === '/reports' && entry.searchParams.get('report')?.trim();
  if (reportId && trustedTargetHost) {
    const state = await page.waitForFunction(reportEntryState, undefined, { timeout: settleTimeoutMs });
    const entryState = await state.jsonValue();
    await state.dispose();
    if (receipt && entryState !== 'report') {
      const reason = interactive ? '当前账号无法打开报告，请核对该账号的访问权限。'
        : '直达入口需要控制台权限，请用同一份回执加 --interactive-login 登录后核验。';
      throw Object.assign(new Error(reason), { code: 'REPORT_ACCESS_REQUIRED' });
    }
    // 控制台身份与项目读取权限分开判断。正文接口仍由 CDS 校验当前密钥的项目范围。
    if (entryState !== 'report' && cdsAccessKey && new URL(page.url()).origin === entry.origin) {
      console.log(`  控制台显示${entryState === 'login' ? '登录页' : '访问范围页'}，使用同站点的授权报告正文核验。`);
      await page.goto(`${entry.origin}/api/reports/${encodeURIComponent(reportId)}/raw`,
        { waitUntil: 'domcontentloaded', timeout: 45000 });
    } else if (entryState === 'report') {
      // 用阅读器自身的展开入口，让桌面核验覆盖完整的截图导航，保留原报告和沙箱。
      const expand = page.getByRole('button', { name: '全屏查看报告', exact: true });
      if (await expand.isVisible()) await expand.click({ timeout: 5000 });
    }
  }
  // 仅目录页需要点击标题。直达报告已选中目标，不能再次触发加载。
  if (mustText && !reportId) {
    await page.getByText(new RegExp(mustText)).first().click({ timeout: 8000 }).catch(() => {});
    await page.getByText(new RegExp(mustText)).first().waitFor({ state: 'visible', timeout: settleTimeoutMs }).catch(() => {});
  }
  const rendered = await waitForRenderedContent(mustText, minImg);
  // 折叠的正文图只有点击证据卡片后才会加载，在对应的文档里逐张验证。
  await page.waitForFunction(() => Array.from(document.images).every((img) => img.loading === 'lazy' || img.complete),
    null, { timeout: settleTimeoutMs }).catch(() => {});
  const finalRendered = await inspectRenderedContent();
  const txt = finalRendered.text || rendered.text;
  const imgCount = Math.max(finalRendered.imgCount, rendered.imgCount);
  const hasText = mustText ? txt.includes(mustText) : txt.length > 200;
  const hasRequiredTexts = requiredTexts.every((required) => txt.includes(required));
  const okImg = imgCount >= minImg;
  const interaction = await auditInteractiveReports();
  // 死页判定只在「内容没渲染出来」时才有意义：报告正文完全可能合法地包含
  // "不存在 / 已失效" 等词（如缺陷描述、整改记录），全文扫词会把正常报告误杀。
  // 故仅当 必现文字未命中 或 图片数不达标 时，才用关键词区分"死页"与"内容缺失"。
  const deadKeywordHit = ['暂无可预览', '未对外开放', '页面不存在', '链接已失效', '无权访问', '404'].some((k) => txt.includes(k));
  const dead = (!hasText || !hasRequiredTexts || !okImg) && deadKeywordHit;
  return { attempt, hasText, hasRequiredTexts, imgCount, minImg, dead, interaction, ok: !dead && hasText && hasRequiredTexts && okImg && interaction.ok };
}

let code = 2;
let delivery;
try {
  console.log('[verify-open] 正在核验报告入口和页面内容');
  let ready = true;
  if (interactive) {
    console.log('请在新窗口登录 ' + loginOrigin + '。进入项目列表后将自动核验原报告。');
    try {
      await waitForConsoleLogin(page, loginOrigin);
    } catch {
      console.error('未完成 CDS 登录，请确认能进入项目列表后再用原回执核验。');
      ready = false;
    }
  }
  for (let attempt = 1; ready && attempt <= maxAttempts; attempt += 1) {
    try {
      const result = await runAttempt(attempt);
      attempts.push(result);
      console.log(`  第${attempt}次：标题命中=${result.hasText}  当前运行标识命中=${result.hasRequiredTexts}  图片数=${result.imgCount}(需≥${result.minImg})  死页提示=${result.dead}`);
      console.log(`  第${attempt}次交互：报告=${result.interaction.reportCount}  内部链接=${result.interaction.linkCount}  已点击=${result.interaction.clicked}  断链=${result.interaction.broken.length}  点击失败=${result.interaction.clickErrors.length}`);
      console.log(`  第${attempt}次证据卡片及返回：${result.interaction.evidenceChecked}/${result.interaction.evidenceExpected}`);
      if (requireVideo || result.interaction.videoChecked) console.log(`  第${attempt}次操作录屏播放：${result.interaction.videoChecked}`);
      if (result.interaction.broken.length) {
        console.log(`  断链明细：${result.interaction.broken.map((item) => `${item.text || item.href} -> ${item.href}`).join(' | ')}`);
      }
      if (result.interaction.clickErrors.length) console.log(`  点击失败明细：${result.interaction.clickErrors.join(' | ')}`);
      if (result.ok) {
        code = 0;
        if (attempt > 1) {
          console.log(`  重试结果：前序尝试未通过，第${attempt}次通过；按偶发抖动记录，调用方需在报告中保留首试失败与重试通过。`);
        }
        break;
      }
      if (result.interaction.reportCount > 0) {
        console.log('  已读到报告，保留本次核验失败结果，不重新打开。');
        break;
      }
      if (attempt < maxAttempts) {
        console.log(`  第${attempt}次未通过，${Math.round(retryDelayMs / 1000)}秒后重试一次。`);
        await sleep(retryDelayMs);
      }
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      attempts.push({ attempt, error: message, ok: false });
      console.log(`  第${attempt}次：加载异常=${message}`);
      if (e?.code === 'REPORT_ACCESS_REQUIRED') break;
      if (attempt < maxAttempts) {
        console.log(`  第${attempt}次异常，${Math.round(retryDelayMs / 1000)}秒后重试一次。`);
        await sleep(retryDelayMs);
      }
    }
  }
  if (code === 0) {
    try {
      delivery = reportDelivery(url, page.url(), explicitReportId);
      if (receipt && !delivery) throw new Error('尚未在原入口打开报告。请用有访问权限的 CDS 会话核验同一份回执。');
    } catch (err) {
      console.error('  未生成交付链接：' + err.message);
      code = 2;
    }
    if (code === 0 && taskId) {
      try {
        const reportId = verifiedReportId(url, page.url(), explicitReportId);
        const bridge = fileURLToPath(new URL('./design_acceptance_bridge.py', import.meta.url));
        const pyBin = process.env.CDS_PYTHON || process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
        const output = execFileSync(pyBin, [
          bridge, '--task-id', taskId, '--report-id', reportId, '--cds-cli', explicitCdsCli,
        ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        const { leaseAction, taskStatus } = JSON.parse(output);
        console.log(`  设计验收绑定：task=${taskId} -> report=${reportId} (lease=${leaseAction}, status=${taskStatus})`);
      } catch (err) {
        console.error(`  [报告可打开，任务关联待核对] ${String(err?.stderr || err?.message || err).slice(0, 300)}`);
        code = 2;
      }
    }
    if (code === 0) console.log('  结论：报告可正常打开，正文、截图和内部链接交互齐全（exit 0）');
  } else {
    console.log('  结论：报告打开、内容或交互核验失败，验收未通过（exit 2）');
  }
} finally {
  await browser.close();
}
// 图片、交互、录屏及本次要求的任务关联均成功后，才向调用方提供可转发的原文。
if (code === 0 && delivery) {
  console.log('VERIFIED_REPORT_JSON: ' + JSON.stringify(delivery));
  console.log(delivery.markdown);
}
process.exit(code);
