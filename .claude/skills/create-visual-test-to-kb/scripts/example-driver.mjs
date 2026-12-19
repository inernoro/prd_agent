// MAP 验收 · 取证 driver 示例骨架（复制本文件改成你本次验收的真人路径）
//
// 运行：
//   export PWPATH=$(npm root -g)/playwright
//   export MAP_AI_USER='<login-user>' MAP_ACCEPT_PASS='<login-password>'
//   node example-driver.mjs "https://<preview-host>"
//
// 产出：/tmp/acc_shots/*.png + /tmp/acc_shots/manifest.json（喂给 archive_report.py）
//
// 取证约定（见 reference/standard-v2.md §4）：
//   1. 登录后用 gotoByClick(可见文本) 点击导航进入 app 内页，禁止 page.goto 直达内页
//      （goto 只许用于登录页 + 外部分享/深链）。点不到入口 = 记一条 P1 缺陷。
//   2. 每个关键步骤 shot(...)，caption 写"这张证明了什么"。
//   3. L1/L2 新建浏览器触控模拟 context，重新登录并从首页点击入口；桌面缩窄不算移动端。
//   4. 跨用户前置（造数据/造分享链等）走 API，不在浏览器里硬凑。

import { fileURLToPath } from 'node:url';
import {
  loadConfig, launch, createMobileContext, login, gotoByClick, click, type, setTheme,
  shot, stepClick, stepShot, withActionCue, holdStatic, finalizeVideo, prepareDesignTask, writeManifest,
} from './harness.mjs';

const CFG_PATH = fileURLToPath(new URL('../acceptance.config.json', import.meta.url));
const cfg = loadConfig(CFG_PATH);
const BASE = process.argv[2];                 // 预览域名（必传）
const OUT = cfg.screenshot.outDir;            // 截图输出目录
if (!BASE) { console.error('用法: node example-driver.mjs <预览域名>'); process.exit(1); }

//   === 0. 可选：绑定 CDS 设计验收任务（传 DESIGN_ID=DSN-xxx 或 TASK_ID=atask_xxx）===
//   const designCtx = process.env.TASK_ID || process.env.DESIGN_ID
//     ? prepareDesignTask({ taskId: process.env.TASK_ID, designId: process.env.DESIGN_ID, runId: process.env.RUN_ID })
//     : null;
//
const { browser, ctx, page } = await launch(cfg, { outDir: OUT });
try {
  // === 1. 登录（表单，不注入 token）===
  await login(page, BASE, cfg);
  await shot(page, OUT, '01-after-login', '登录后落地首页', { overview: true });

  // === 2. 点击导航进入目标页（核心：模拟人类，非地址栏直达）===
  const nav = await gotoByClick(page, '知识库');     // 改成你的目标菜单文本
  if (!nav.found) {
    console.log('!! 缺陷 P1：从导航点不到目标入口（未进菜单?）—— 这是 goto 直达测不出的真问题');
  }
  await shot(page, OUT, '02-target-page', nav.found ? '经侧边栏进入知识库' : '侧边栏无法进入知识库', {
    overview: true,
    ...(!nav.found && { failureEvidence: true, failureSeverity: 'P1', failureReason: '用户无法从侧边栏进入知识库' }),
  });

  // === 3. 执行核心操作（按你的功能改；接入设计验收时可在 stepShot/shot 传入 caseId/actualText，box 自动生成 0..1 marks）===
  // const exportButton = page.getByRole('button', { name: '导出' });
  // const clicked = await stepClick(page, OUT, 1, exportButton, '03-click-export', '点导出按钮', {
  //   caseId: 'flow/export', expectText: '导出', actualText: 'flow-matched',
  // });
  // if (!clicked.ok) {
  //   await stepShot(page, OUT, 2, '04-blocked', clicked.error, exportButton, {
  //     color: '#ff3b30', failureEvidence: true, failureReason: clicked.error,
  //   });
  // } else {
  //   await page.getByRole('dialog').waitFor({ state: 'visible' });
  //   await withActionCue(page, '按 Escape 关闭导出窗口', () => page.keyboard.press('Escape'));
  //   await page.getByRole('dialog').waitFor({ state: 'hidden' });
  //   await stepShot(page, OUT, 2, '04-closed', '导出窗口已关闭，列表仍可见', page.getByRole('table'));
  // }
  // const r = await click(page, '某按钮');
  // await type(page, 'input[name=xxx]', '内容');
  // await shot(page, OUT, '03-after-action', '执行核心动作后：断言区（toast/卡片/页签激活态）清晰入镜');

  // === 4. 双主题（仅当目标页支持亮色主题；prd-admin 多数页暗色 only，见 config._dualThemeNote）===
  // await setTheme(page, 'light', cfg);
  // await shot(page, OUT, '04-light', '亮色主题核查');
  // await setTheme(page, 'dark', cfg);

  // === 5. 独立移动端路径（L1 至少 1 张；L2 至少 2 张：入口/操作 + 结果/状态）===
  // 先结束电脑场次，两个目录分别保存原片和时间轴，截图仍进同一个清单。
  await finalizeVideo(page, ctx, `${OUT}/desktop`, 'walkthrough', { transcode: false });
  const mobile = await createMobileContext(browser, cfg, {
    mobilePathId: 'mobile-primary', recordVideoDir: `${OUT}/mobile`,
  });
  try {
    await login(mobile.page, BASE, cfg);
    await shot(mobile.page, OUT, '03-mobile-home', '浏览器触控模拟登录后首页，验证导航入口可见且无横向溢出', {
      overview: true,
      mobileStage: 'entry',
    });
    const mobileNav = await gotoByClick(mobile.page, '知识库');
    if (!mobileNav.found) {
      console.log('!! 缺陷 P1：移动端从导航点不到目标入口');
    }
    // 真实验收必须在此执行本功能核心触控动作，再截结果态；不能用两个静态视图凑 L2。
    await shot(mobile.page, OUT, '04-mobile-result', mobileNav.found ? '触控模拟从首页进入知识库' : '触控模拟无法进入知识库', {
      ...(!mobileNav.found && { failureEvidence: true, failureSeverity: 'P1', failureReason: '用户无法从手机导航进入知识库' }),
      overview: true,
      mobileStage: 'result',
    });
  } finally {
    await finalizeVideo(mobile.page, mobile.ctx, `${OUT}/mobile`, 'walkthrough', { transcode: false });
  }

  // === 6. 按 standard-v2.md §5.5 核对原片，避开登录信息，用 prepare_walkthrough.py 制作成片 ===
  writeManifest(OUT);
  console.log('取证完成 ->', OUT);
} finally {
  await browser.close();
}
