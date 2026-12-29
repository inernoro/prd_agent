import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('P0 修复：/app-callers 手机端卡片必须声明 flex-shrink: 0 防止 50 行塌陷成空白灰线', () => {
  const css = read('src/theme.css');
  const match = /\.lg-app-caller-mobile-card\s*\{([^}]*)\}/.exec(css);
  assert.ok(match, 'theme.css 缺少 .lg-app-caller-mobile-card 定义');
  assert.match(match[1], /flex-shrink:\s*0/, '缺少 flex-shrink: 0 会导致窄屏卡片高度塌陷');
});

test('MAP 移动端外壳契约：48px 单行顶栏、原位搜索、五槽底栏与底部面板已接入', () => {
  const layout = read('src/components/ConsoleLayout.tsx');
  assert.match(layout, /resolveMobilePageTitle/, 'ConsoleLayout 应提供手机顶栏当前页标题');
  assert.match(layout, /<MobileTabBar\b/, 'ConsoleLayout 应挂载五槽底栏 MobileTabBar');

  const tabbar = read('src/components/a3/MobileTabBar.tsx');
  for (const slot of ['概览', '记录', '路由', '更多']) {
    assert.ok(tabbar.includes(slot), `五槽底栏缺少槽位：${slot}`);
  }
  assert.ok(tabbar.includes('mobile-create-trigger'), '五槽底栏缺少中央新建触发按钮');
  assert.ok(tabbar.includes('OPEN_BUG_REPORT_EVENT'), '快捷新建面板应包含提交缺陷入口');

  const sheet = read('src/components/a3/MobileBottomSheet.tsx');
  assert.ok(sheet.includes('createPortal'), 'MobileBottomSheet 必须通过 createPortal 挂载到 document.body');
  assert.ok(sheet.includes('setPointerCapture'), 'MobileBottomSheet 应支持手柄区下拉手势关闭');

  const mobileCss = read('src/components/a3/mobile-shell.css');
  assert.ok(mobileCss.includes('.lg-logs-title-line > h1'), '手机端应视觉隐藏请求记录页重复 H1');
  assert.ok(mobileCss.includes('.lg-app-caller-mobile-facts dd select'), '/app-callers 二列格内联下拉框应限制在格宽内防裁切');
});

test('P0 页面手机卡片化与文案方向去桌面化守卫', () => {
  const gov = read('src/components/a3/FailoverReadinessPanel.tsx');
  assert.ok(gov.includes('readiness-mobile-list'), '防中断检查缺少手机诊断卡片列表');
  assert.ok(!gov.includes('点右上角「测一下备用方案」'), '防中断检查不应保留桌面方位词「点右上角」');

  const price = read('src/components/a3/QuickPricingFillPanel.tsx');
  assert.ok(price.includes('pricing-mobile-list'), '补齐模型单价缺少手机单列填价卡列表');

  const bark = read('src/components/a3/BarkAlertCenterCard.tsx');
  assert.ok(!bark.includes('点右侧「添加接收手机」'), '手机提醒不应保留桌面方位词「点右侧」');

  const pocket = read('src/components/a3/PocketGroupDrawer.tsx');
  assert.ok(pocket.includes('pg-exhausted-notice'), '四口袋抽屉耗尽提示条应接入手机上下堆叠样式');

  const platforms = read('src/pages/PlatformsPage.tsx');
  assert.ok(platforms.includes('<MobileProvidersList'), '上游供应方页应挂载 MobileProvidersList');
  assert.ok(platforms.includes('<ProviderPocketSubrailRows'), '桌面端供应方页应采用横向全宽口袋接力子轨，避免左侧头重脚轻');
  assert.ok(!platforms.includes('<PocketGroupSummaryBar'), '供应方主行第一列不再堆叠多口袋胶囊塔');
  const subrail = read('src/components/a3/ProviderPocketSubrail.tsx');
  assert.ok(subrail.includes('pocket-group-subrail'), '全宽口袋子轨组件缺少标识');
  assert.ok(subrail.includes('resolvePrimaryPocketSummary'), '当前生效密钥列应优先展示当前顶班口袋密钥');
  const mobileProviders = read('src/components/a3/MobileProvidersList.tsx');
  assert.ok(mobileProviders.includes('providers-mobile-list'), '上游供应方手机列表缺少标识');
  assert.ok(mobileProviders.includes('lg-mpocket-row'), '上游供应方手机卡应按槽位独立全宽展示多口袋');

  const models = read('src/pages/ModelsPage.tsx');
  assert.ok(models.includes('models-mobile-list'), '上游模型页缺少手机卡片列表');

  const keys = read('src/pages/ServiceKeysPage.tsx');
  assert.ok(keys.includes('keys-mobile-list'), '接入密钥页缺少手机卡片列表');

  const legacyPanel = read('src/components/a3/ServiceKeyDrawers.tsx');
  assert.match(legacyPanel, /isNarrowDefault/, '旧共享密钥策略面板在手机端应默认折叠以释放首屏');

  const audits = read('src/pages/AuditsPage.tsx');
  assert.ok(audits.includes('audits-filter-sheet'), '操作审计页应把多下拉筛选收进 MobileBottomSheet');

  const genDetail = read('src/components/GenerationDetailsDrawer.tsx');
  assert.ok(genDetail.includes('className="lg-trace-link"'), '请求详情关联调用链应使用统一语义链接样式');
});

test('全站矢量等宽字体与成员/预算/审计三页 A3 升级契约', () => {
  const mainTsx = read('src/main.tsx');
  assert.ok(mainTsx.includes('@fontsource-variable/jetbrains-mono'), '应自托管引入 JetBrains Mono 消除 Windows 像素字');
  const themeCss = read('src/theme.css');
  assert.match(themeCss, /--font-mono:\s*'JetBrains Mono Variable'/, '--font-mono 首位必须使用 JetBrains Mono Variable，禁止把 ui-monospace 放首位');

  const orgPage = read('src/pages/OrganizationPage.tsx');
  assert.ok(orgPage.includes('org-kind-seg'), '成员页应支持真人成员与平台自动化账号分流');
  assert.ok(orgPage.includes('describeMemberAuthSource'), '成员页应展示清晰的登录授权方式');

  const usagePage = read('src/pages/UsagePage.tsx');
  assert.ok(usagePage.includes('data-a3="usage-kpis"'), '预算与用量页应采用 4 栏 A3 竖细线 KPI 带');

  const auditsPage = read('src/pages/AuditsPage.tsx');
  assert.ok(auditsPage.includes('audits-scope-seg'), '操作审计页应支持配置变更与系统巡检分流');
  assert.ok(auditsPage.includes('<AuditDetailDrawer'), '操作审计页应使用右侧 A3 详情抽屉替代行内原始 JSON');
  assert.ok(auditsPage.includes('lg-audit-cell-btn'), '操作审计页各字段应支持直接点击筛选');
});
