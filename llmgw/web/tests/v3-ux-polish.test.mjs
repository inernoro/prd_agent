import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const SRC = path.resolve(import.meta.dirname, '..', 'src');

test('V3 细节微调契约：日志隐藏默认供应商列并右对齐状态、调用方支持列排序与无限滚动、全站去框套框', async () => {
  const { GENERATIONS_COLUMNS, defaultLogTablePreferences } = await import('../src/lib/logsHelpers.ts');

  const providerCol = GENERATIONS_COLUMNS.find((c) => c.key === 'provider');
  const statusCol = GENERATIONS_COLUMNS.find((c) => c.key === 'status');
  assert.ok(providerCol, '供应商列仍在注册表中以便按需恢复');
  assert.equal(providerCol.defaultVisible, false, '供应商列默认隐藏（已与模型图标融合）');
  assert.ok(statusCol, '状态列存在');
  assert.equal(statusCol.align, 'right', '状态列右对齐以消除右侧留白');

  const defaults = defaultLogTablePreferences(GENERATIONS_COLUMNS);
  assert.equal(defaults.visibleKeys.includes('provider'), false, '默认可见列不包含独立供应商列');

  const callersSrc = fs.readFileSync(path.join(SRC, 'pages', 'AppCallersPage.tsx'), 'utf8');
  assert.ok(callersSrc.includes('caller-sort-name'), '调用方支持按名称排序');
  assert.ok(callersSrc.includes('caller-sort-capability'), '调用方支持按能力排序');
  assert.ok(callersSrc.includes('caller-sort-model'), '调用方支持按默认模型排序');
  assert.ok(callersSrc.includes('caller-sort-calls'), '调用方支持按调用次数排序');
  assert.ok(callersSrc.includes('caller-sort-recent'), '调用方支持按最近活跃排序');
  assert.ok(callersSrc.includes('IntersectionObserver'), '调用方使用滑动自动加载替代翻页');
  assert.equal(callersSrc.includes('>上一页<'), false, '调用方不再渲染上一页翻页按钮');
  assert.equal(callersSrc.includes('>下一页<'), false, '调用方不再渲染下一页翻页按钮');

  const auditsSrc = fs.readFileSync(path.join(SRC, 'pages', 'AuditsPage.tsx'), 'utf8');
  assert.ok(auditsSrc.includes('IntersectionObserver'), '操作审计账本使用滑动自动加载');
  assert.equal(auditsSrc.includes('>上一页<'), false, '操作审计账本不再渲染上一页翻页按钮');

  const calCss = fs.readFileSync(path.join(SRC, 'components', 'CalendarSpend.css'), 'utf8');
  assert.match(calCss, /\.lg-calendar-spend\s*\{[^}]*border:\s*0;/, '消费概览去掉外层框套框边框');

  const mcpCss = fs.readFileSync(path.join(SRC, 'components', 'a3', 'McpWorkbenchPanel.css'), 'utf8');
  assert.equal(mcpCss.includes('.mcp-wb-kpis'), false, 'AI 操作台移除堆叠的大块 KPI 栏');

  const lmSrc = fs.readFileSync(path.join(SRC, 'pages', 'LogicalModelsPage.tsx'), 'utf8');
  assert.equal(lmSrc.includes('<Card className="lg-logical-model-list'), false, '公开模型列表移除外层 Card 框套框');
});

test('V3 七项空间与体验统一契约：去底栏去门槛、合并调用方能力列、拆分次数/最近活跃、统一行点击右侧滑出抽屉、CDS 骨架与局部刷新、接入密钥底栏与悬浮球修复', () => {
  const logsSrc = fs.readFileSync(path.join(SRC, 'components', 'LogsView.tsx'), 'utf8');
  assert.equal(logsSrc.includes('LogTableFooter'), false, '请求记录移除常驻底部横栏 LogTableFooter');
  assert.ok(logsSrc.includes('data-testid="logs-loaded-count"'), '请求记录已加载条目数已挪至顶部标题行');
  assert.ok(logsSrc.includes('presentation="drawer"'), '请求记录统一采用右侧滑出抽屉，不挤压列表');

  const themeCss = fs.readFileSync(path.join(SRC, 'theme.css'), 'utf8');
  assert.match(themeCss, /\.lg-console-content\s*\{[^}]*padding:\s*20px 24px 0;/, '内容区桌面端取消底部 22px 门槛留白');

  const callersSrc = fs.readFileSync(path.join(SRC, 'pages', 'AppCallersPage.tsx'), 'utf8');
  assert.equal(callersSrc.includes('lg-caller-col-cap'), false, '调用方页已将能力与协议合并进调用方列');
  assert.ok(callersSrc.includes('lg-caller-col-calls'), '调用方页已独立拆分调用次数列');
  assert.ok(callersSrc.includes('lg-caller-col-recent'), '调用方页已独立拆分最近活跃列');

  const collectionCss = fs.readFileSync(path.join(SRC, 'components', 'CollectionView.css'), 'utf8');
  assert.match(collectionCss, /\.lg-collection-pane\s*\{[^}]*position:\s*fixed;/, '公开模型详情采用固定右侧滑出抽屉，不收窄底层列表');
  const lmSrc = fs.readFileSync(path.join(SRC, 'pages', 'LogicalModelsPage.tsx'), 'utf8');
  assert.ok(lmSrc.includes('data-a3="logical-model-row"') && lmSrc.includes('onClick={openModelRow}'), '公开模型点击整行即可打开右侧详情抽屉');

  const orgSrc = fs.readFileSync(path.join(SRC, 'pages', 'OrganizationPage.tsx'), 'utf8');
  assert.ok(orgSrc.includes('openMemberEdit'), '组织成员页点击整行即可打开编辑抽屉');

  const kitSrc = fs.readFileSync(path.join(SRC, 'components', 'a3', 'kit.tsx'), 'utf8');
  assert.ok(kitSrc.includes('OverviewSkeleton') && kitSrc.includes('TableSkeleton'), 'LoadState 采用 CDS 风格骨架屏替代整页「正在读取…」');

  const auditsSrc = fs.readFileSync(path.join(SRC, 'pages', 'AuditsPage.tsx'), 'utf8');
  assert.equal(auditsSrc.includes('setData(null)'), false, '操作审计筛选切换不得清空现有列表造成整页闪烁');

  const skSrc = fs.readFileSync(path.join(SRC, 'pages', 'ServiceKeysPage.tsx'), 'utf8');
  assert.ok(skSrc.includes('data-testid="keys-loaded-count"'), '接入密钥数量挪至顶部工具栏');
  assert.equal(skSrc.includes('<DetailsBlock'), false, '接入密钥页移除底部 DetailsBlock 门槛');
  assert.ok(skSrc.includes('IntersectionObserver'), '接入密钥支持下滑自动加载');

  const a3Css = fs.readFileSync(path.join(SRC, 'components', 'a3', 'a3.css'), 'utf8');
  assert.match(a3Css, /\.a3-table\.a3-keys-table th:first-child,\s*\.a3-table\.a3-keys-table td:first-child\s*\{\s*padding-left:\s*44px;/, '接入密钥首列复选框避开左下角悬浮球避让热区');

  const widgetSrc = fs.readFileSync(path.resolve(SRC, '..', '..', '..', 'cds', 'src', 'widget-script.ts'), 'utf8');
  assert.ok(widgetSrc.includes('isLeftSidebarFoot'), 'CDS 悬浮球在左下侧栏底脚优先上移避让，不再横向弹入正文表格');
});
