import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('全局令牌 SSOT：theme.css :root 声明 --a3-line、--radius-md 与 --z-popover', () => {
  const themeCss = read('src/theme.css');
  const rootMatch = /:root\s*\{([\s\S]*?)\n\}/.exec(themeCss);
  assert.ok(rootMatch, 'theme.css 必须包含 :root 令牌声明块');
  const rootBlock = rootMatch[1];
  assert.match(rootBlock, /--a3-line\s*:/, ':root 必须统一声明 --a3-line');
  assert.match(rootBlock, /--radius-md\s*:/, ':root 必须统一声明 --radius-md');
  assert.match(rootBlock, /--z-popover\s*:/, ':root 必须统一声明 --z-popover');
});

test('样式引入级联顺序：main.tsx 必须严格按 theme.css < a3.css < mobile-shell.css 顺序引入', () => {
  const mainTsx = read('src/main.tsx');
  const themeIdx = mainTsx.indexOf("'./theme.css'");
  const a3Idx = mainTsx.indexOf("'./components/a3/a3.css'");
  const mobileIdx = mainTsx.indexOf("'./components/a3/mobile-shell.css'");
  assert.ok(themeIdx >= 0, 'main.tsx 必须引入 ./theme.css');
  assert.ok(a3Idx >= 0, 'main.tsx 必须引入 ./components/a3/a3.css');
  assert.ok(mobileIdx >= 0, 'main.tsx 必须引入 ./components/a3/mobile-shell.css');
  assert.ok(themeIdx < a3Idx && a3Idx < mobileIdx, '样式引入顺序必须保持 theme.css < a3.css < mobile-shell.css');
});

test('布局回归守卫：CollectionView.css 取消 :has 侧栏缩宽 188px 与旧共享密钥 220px 裁切，LogTracePage.css 保留纵向滚动', () => {
  const collectionCss = read('src/components/CollectionView.css');
  assert.equal(/:has\([^)]*\)[^\{]*\{[^}]*188px/.test(collectionCss), false, 'CollectionView.css 不得再通过 :has(...) 把侧栏缩窄至 188px');
  assert.equal(collectionCss.includes('188px'), false, 'CollectionView.css 不得残留 188px 侧栏缩宽覆盖');
  const legacyBlock = /\.lg-collection-key-legacy\s*\{([^}]*)\}/.exec(collectionCss);
  assert.ok(legacyBlock, 'CollectionView.css 保留 .lg-collection-key-legacy 定义');
  assert.equal(/max-height\s*:\s*220px/.test(legacyBlock[1]), false, '.lg-collection-key-legacy 不得再写死 max-height: 220px 裁切面板');

  const logTraceCss = read('src/pages/LogTracePage.css');
  assert.match(logTraceCss, /overflow-y\s*:\s*auto/, 'LogTracePage.css 必须包含 overflow-y: auto 保障调用链长页可滚动');
});

test('导航、审计、消费缓存与接入密钥深链一致守卫', () => {
  const layout = read('src/components/ConsoleLayout.tsx');
  assert.match(layout, /prompt-policy[\s\S]{0,80}提示词策略/, 'ConsoleLayout 必须将 prompt-policy 路由映射为「提示词策略」');
  assert.match(layout, /\/settings['"`][\s\S]{0,80}提醒与费用校准/, 'ConsoleLayout 必须将 /settings 映射为「提醒与费用校准」');

  const audits = read('src/pages/AuditsPage.tsx');
  assert.equal(audits.includes('lg-audit-cell-btn'), false, 'AuditsPage 不得再存在 lg-audit-cell-btn 劫持行点击');
  assert.ok(audits.includes('audits-chain:'), 'AuditsPage 必须使用 audits-chain: 缓存键复用哈希链查验结果');

  const calendarSpend = read('src/components/CalendarSpend.tsx');
  assert.ok(calendarSpend.includes('readViewCache'), 'CalendarSpend 必须接入 readViewCache 秒开缓存');
  assert.ok(calendarSpend.includes('writeViewCache'), 'CalendarSpend 必须接入 writeViewCache 写入缓存');

  const serviceKeys = read('src/pages/ServiceKeysPage.tsx');
  assert.match(serviceKeys, /q\.get\(\s*['"]search['"]\s*\)/, 'ServiceKeysPage 必须支持 search URL 查询参数');
  assert.match(serviceKeys, /q\.get\(\s*['"]open['"]\s*\)/, 'ServiceKeysPage 必须支持 open URL 查询参数');
});

test('Wave 2D 细节收口守卫：概览中文时间段、MCP 去重令牌、抽屉对比度与字形字重纪律', () => {
  const homeTsx = read('src/pages/HomePage.tsx');
  assert.ok(homeTsx.includes("'近 24 小时'") && homeTsx.includes("'近 7 天'") && homeTsx.includes("'近 30 天'"), '概览时间范围分段器必须展示中文「近 24 小时 / 近 7 天 / 近 30 天」');

  const mcpCss = read('src/components/a3/McpWorkbenchPanel.css');
  assert.equal(/--a3-[a-z0-9-]+\s*:/.test(mcpCss), false, 'McpWorkbenchPanel.css 不得重复声明 --a3-* 局部变量');
  assert.equal(/height\s*:\s*(30|38)px/.test(mcpCss), false, 'McpWorkbenchPanel.css 按钮与输入框高度须对齐 32px / 36px 令牌');

  const pricingDrawer = read('src/components/ModelPricingDrawer.tsx');
  assert.equal(pricingDrawer.includes('color="var(--warn)"'), false, 'ModelPricingDrawer 不得再使用低对比 var(--warn) 前景字');
  assert.ok(pricingDrawer.includes('color="var(--warn-text)"'), 'ModelPricingDrawer 告警前景字必须使用 var(--warn-text)');

  const providerDrawers = read('src/components/a3/ProviderExtraDrawers.tsx');
  const modelsDrawers = read('src/components/a3/ModelsDrawers.tsx');
  const keyDrawers = read('src/components/a3/ServiceKeyDrawers.tsx');
  assert.ok(providerDrawers.includes('<dd className="a3-code">{fingerprintText}</dd>'), 'ProviderExtraDrawers 密钥指纹必须使用等宽 a3-code');
  assert.ok(modelsDrawers.includes('a3-code a3-t2">{row.keyFingerprint}'), 'ModelsDrawers 密钥指纹必须使用等宽 a3-code');
  assert.ok(keyDrawers.includes('<span className="a3-code">{k.keyPrefix}</span>'), 'ServiceKeyDrawers 密钥前缀必须使用等宽 a3-code');

  const checkedFiles = [
    'src/pages/HomePage.tsx',
    'src/pages/HomePage.css',
    'src/pages/AppCallersPage.tsx',
    'src/components/AppCallerDetailsDrawer.tsx',
    'src/components/a3/McpWorkbenchPanel.tsx',
    'src/components/a3/McpWorkbenchPanel.css',
    'src/components/a3/ProviderExtraDrawers.tsx',
    'src/components/a3/ModelsDrawers.tsx',
    'src/components/a3/ServiceKeyDrawers.tsx',
    'src/components/ModelPricingDrawer.tsx',
  ];
  const strayWeightRe = /(?:font-weight\s*:\s*|fontWeight\s*:\s*['"]?)(450|560|620|650|700|750)\b/;
  for (const rel of checkedFiles) {
    assert.equal(strayWeightRe.test(read(rel)), false, `${rel} 不得存在 450/560/620/650/700/750 散乱字重`);
  }
});

test('消灭右侧隐形空列守卫：公开模型/转接上游/A3/调用方不得在表末留大块 opacity:0 空白带', () => {
  const lmCss = read('src/pages/LogicalModelsPage.css');
  assert.equal(lmCss.includes('244px'), false, 'LogicalModelsPage.css 不得再预留 244px 宽隐形操作列');
  assert.equal(/\.lg-logical-model-actions\s*\{[^}]*opacity:\s*0\s*;/.test(lmCss), false, 'LogicalModelsPage 行操作列不得写死 opacity: 0');

  const a3Css = read('src/components/a3/a3.css');
  assert.equal(/\.a3-acts\s*>\s*span\s*\{[^}]*opacity:\s*0\s*;/.test(a3Css), false, 'a3.css .a3-acts > span 不得写死 opacity: 0 造成列表右侧空白带');

  const themeCss = read('src/theme.css');
  assert.equal(/\.lg-caller-row-hover-act\s*\{[^}]*opacity:\s*0\s*;/.test(themeCss), false, 'theme.css .lg-caller-row-hover-act 不得写死 opacity: 0');
});
