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
  assert.ok(auditsPage.includes('audits-desktop-filter'), '操作审计页桌面端也必须保留完整筛选入口，避免只能点击当前页已有值');
  assert.ok(auditsPage.includes('<AuditDetailDrawer'), '操作审计页应使用右侧 A3 详情抽屉替代行内原始 JSON');
  assert.equal(auditsPage.includes('lg-audit-cell-btn'), false, '操作审计页单元格不得再嵌入按钮劫持整行点击');
  assert.ok(
    auditsPage.includes('data-a3="audit-row"') && auditsPage.includes('onClick={openRow}'),
    '操作审计页应支持整行点击打开 AuditDetailDrawer',
  );
  const auditDrawer = read('src/components/a3/AuditDetailDrawer.tsx');
  assert.ok(
    auditDrawer.includes('onFilterActor')
      && auditDrawer.includes('onFilterAction')
      && auditDrawer.includes('onFilterTargetType')
      && auditDrawer.includes('仅看此用户')
      && auditDrawer.includes('仅看此操作')
      && auditDrawer.includes('仅看此资源'),
    'AuditDetailDrawer 内应提供按用户/操作/资源的快捷筛选按钮',
  );
});

test('评审修复回归守卫：移动端快捷新建参数、全耗尽/停用口袋、系统审计文案、多币种账单与金额列精简', async () => {
  const tabbar = read('src/components/a3/MobileTabBar.tsx');
  assert.ok(tabbar.includes('/platforms?open=create'), '移动端新建供应方必须使用 open=create 与 PlatformsPage 对齐');
  assert.ok(!tabbar.includes('/platforms?open=add'), '不应残留无效的 open=add 查询参数');

  const usagePage = read('src/pages/UsagePage.tsx');
  assert.ok(usagePage.includes('secondaryBills'), '预算页供应商实付账单必须展示除主币种外的其余币种汇总');

  const mobileProvidersSrc = read('src/components/a3/MobileProvidersList.tsx');
  assert.ok(mobileProvidersSrc.includes('mobile-provider-toggle'), '手机端供应方卡片必须保留启用/停用操作入口');
  assert.ok(mobileProvidersSrc.includes('mobile-provider-more'), '手机端供应方卡片必须接入完整行操作菜单（含删除/编辑/导入等）');
  const subrailSrc = read('src/components/a3/ProviderPocketSubrail.tsx');
  assert.ok(!subrailSrc.includes('activeSlot?.keyFingerprint || keyFingerprint'), '生效口袋缺指纹时不得回落展示平台单密钥指纹');
  const auditsSrc = read('src/pages/AuditsPage.tsx');
  assert.ok(auditsSrc.includes('labelCounts.get(text)'), '审计筛选下拉遇到同名别名编码时应追加原始编码区分');
  assert.ok(auditsSrc.includes('mergedOptions = value && !options.includes(value)'), '审计筛选下拉应保留不在元数据中的当前激活值');
  assert.ok(auditsSrc.includes('当前筛选条件下暂无匹配的操作审计记录'), '带筛选条件无结果时应区分空态并提供清除筛选');
  const modelsSrc = read('src/pages/ModelsPage.tsx');
  assert.ok(modelsSrc.includes('data-a3="model-mobile-card"') && modelsSrc.includes('onChange={() => togglePick(m.id)}') && modelsSrc.includes('mobile-model-more'), '手机端模型卡片应保留复选框与更多操作菜单');
  const keysSrc = read('src/pages/ServiceKeysPage.tsx');
  const mobileKeysChunk = keysSrc.slice(keysSrc.indexOf('data-a3="key-mobile-card"'));
  assert.ok(mobileKeysChunk.includes('type="checkbox"') && mobileKeysChunk.includes('setPicked') && mobileKeysChunk.includes('mobile-key-more'), '手机端接入密钥卡片应保留复选框与更多操作菜单');

  const { createServer } = await import('vite');
  const router = await import('react-router-dom');
  globalThis.__mobileSpecRouter = { ...router.default, ...router };
  const server = await createServer({
    root: ROOT,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true },
    ssr: { noExternal: ['react-router-dom'] },
    plugins: [{
      name: 'mobile-spec-router',
      enforce: 'pre',
      resolveId(id) { if (id === 'react-router-dom') return '\0mobile-spec-router'; },
      load(id) {
        if (id === '\0mobile-spec-router') {
          return Object.keys(globalThis.__mobileSpecRouter)
            .filter((n) => n !== 'default')
            .map((n) => `export const ${n}=globalThis.__mobileSpecRouter.${n};`)
            .join('\n');
        }
      },
    }],
  });
  try {
    const logsHelpers = await server.ssrLoadModule('/src/lib/logsHelpers.ts');
    const costCol = logsHelpers.GENERATIONS_COLUMNS.find((c) => c.key === 'cost');
    assert.equal(costCol?.tipIcon, '?', '金额列表头必须挂 ? 帮助图标说明计价口径');
    assert.ok(costCol?.tip && costCol.tip.includes('公开价估算'), '金额列表头提示应解释默认按公开价估算');
    const logsView = read('src/components/LogsView.tsx');
    assert.ok(logsView.includes('const showSubLabel = amount == null'), '已计价请求行不应每行重复输出公开价估算');

    const subrail = await server.ssrLoadModule('/src/components/a3/ProviderPocketSubrail.tsx');
    const activeSummary = subrail.resolvePrimaryPocketSummary([{
      id: 'g1',
      platformId: 'p1',
      name: '默认组',
      isDefault: true,
      enabled: true,
      allExhausted: false,
      pockets: [
        { slot: 1, label: '主卡', keyFingerprint: 'sk-1…aaaa', state: 'exhausted', isActiveCurrent: false, refillScheduleText: '每月 18 日' },
        { slot: 2, label: '备用卡', keyFingerprint: 'sk-2…bbbb', state: 'ready', isActiveCurrent: true, refillScheduleText: '每月 8 日' },
      ],
    }]);
    assert.equal(activeSummary?.activeSlot?.slot, 2, '1号耗尽2号顶班时应返回2号槽');

    const exhaustedSummary = subrail.resolvePrimaryPocketSummary([{
      id: 'g2',
      platformId: 'p1',
      name: '全耗尽组',
      isDefault: true,
      enabled: true,
      allExhausted: true,
      pockets: [
        { slot: 1, label: '主卡', keyFingerprint: 'sk-1…aaaa', state: 'exhausted', isActiveCurrent: false, refillScheduleText: '每月 18 日' },
        { slot: 2, label: '备用卡', keyFingerprint: 'sk-2…bbbb', state: 'exhausted', isActiveCurrent: false, refillScheduleText: '每月 8 日' },
      ],
    }]);
    assert.equal(exhaustedSummary?.activeSlot, null, '全耗尽口袋组不得把失效槽标成当前在用');
    assert.equal(exhaustedSummary?.allExhausted, true);

    const disabledSummary = subrail.resolvePrimaryPocketSummary([{
      id: 'g3',
      platformId: 'p1',
      name: '全停用组',
      isDefault: true,
      enabled: true,
      allExhausted: false,
      pockets: [
        { slot: 1, label: '主卡', keyFingerprint: 'sk-1…aaaa', state: 'disabled', isActiveCurrent: true, refillScheduleText: '' },
      ],
    }]);
    assert.equal(disabledSummary?.activeSlot, null, '全停用口袋组不得把停用槽标成当前在用');
    assert.equal(disabledSummary?.allDisabled, true);

    const groupDisabledSummary = subrail.resolvePrimaryPocketSummary([{
      id: 'g4',
      platformId: 'p1',
      name: '组级停用但槽就绪',
      isDefault: true,
      enabled: false,
      allExhausted: false,
      pockets: [
        { slot: 1, label: '主卡', keyFingerprint: 'sk-1…aaaa', state: 'ready', isActiveCurrent: false, refillScheduleText: '' },
      ],
    }]);
    assert.equal(groupDisabledSummary?.activeSlot, null, '组级 enabled=false 时不得把 ready 槽误标为当前在用');
    assert.equal(groupDisabledSummary?.groupDisabled, true);

    const refillDueSummary = subrail.resolvePrimaryPocketSummary([{
      id: 'g5',
      platformId: 'p1',
      name: '到点待试探组',
      isDefault: true,
      enabled: true,
      allExhausted: false,
      pockets: [
        { slot: 1, label: '主卡', keyFingerprint: 'sk-1…aaaa', state: 'exhausted', isActiveCurrent: true, refillScheduleText: '每月 18 日' },
      ],
    }]);
    assert.equal(refillDueSummary?.activeSlot?.slot, 1, '已到充值时间且后端判定 isActiveCurrent=true 的槽位应被沿用');

    const mobileCss = read('src/components/a3/mobile-shell.css');
    assert.ok(mobileCss.includes('.a3-bulk') && mobileCss.includes('74px + env(safe-area-inset-bottom'), '手机端批量条应抬升到五槽底栏之上避免遮挡');
    assert.ok(!mobileCss.includes('flex-wrap: nowrap !important;'), '手机端操作审计工具栏允许换行，避免分段控件把筛选按钮挤出视口');

    const drawer = await server.ssrLoadModule('/src/components/a3/AuditDetailDrawer.tsx');
    assert.match(
      drawer.summarizeAuditItem({ id: 'a1', action: 'map.preview-session-check', success: true, reason: 'active' }),
      /MAP 单点会话状态/,
    );
    const upgradeSummary = drawer.summarizeAuditItem({
      id: 'a2',
      action: 'model-upgrade.check',
      targetName: 'gpt-4o',
      success: true,
    });
    assert.doesNotMatch(upgradeSummary, /单点会话/, '模型升级巡检不得误报为单点会话核对');
    assert.match(upgradeSummary, /模型升级版本巡检/);
  } finally {
    await server.close();
    delete globalThis.__mobileSpecRouter;
  }
});
