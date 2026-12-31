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
