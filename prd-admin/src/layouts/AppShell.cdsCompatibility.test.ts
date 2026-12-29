import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { stripComments } from '@/test-utils/sourceScan';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const layoutSource = readFileSync(path.resolve(testDirectory, 'AppShell.tsx'), 'utf8');
const globalsSource = readFileSync(path.resolve(testDirectory, '../styles/globals.css'), 'utf8');
// 跨模块读 CDS 注入脚本：V13 浮窗模板默认定在左下角（left:16px; bottom:16px），
// 侧栏底部账户区之所以不必再预留 52px 空位，靠的是 fitV13Panel 按 [data-app-sidebar-account] 实时水平避让。
// 去注释再扫：判据要回答「这行代码在不在」，注释掉的调用不算在。
const widgetSource = stripComments(
  readFileSync(path.resolve(testDirectory, '../../../cds/src/widget-script.ts'), 'utf8'),
);

describe('AppShell CDS preview compatibility', () => {
  it('侧栏账户区仍是 CDS 徽章避让的锚点（挂钩属性不能被改名）', () => {
    expect(layoutSource).toContain('data-app-sidebar-account');
  });

  it('CDS V13 浮窗把侧栏账户区纳入水平避让障碍物，所以账户区不再为它留底部空位', () => {
    const avoidStart = widgetSource.indexOf('function avoidAccountControls(bounds,top,bottom){');
    const fitStart = widgetSource.indexOf('function fit(){', avoidStart);
    expect(avoidStart).toBeGreaterThan(-1);
    expect(fitStart).toBeGreaterThan(avoidStart);

    const avoidBody = widgetSource.slice(avoidStart, fitStart);
    expect(avoidBody).toContain('[data-app-sidebar-account]');
    expect(avoidBody).toContain('positions.push([r.right+12,point[1]])');
    expect(avoidBody).toContain('localObstacle(point[0],point[1],w,h,seen,cache)');
    expect(avoidBody).toContain("root.style.translate=dx||dy?dx+'px '+dy+'px':''");
    expect(globalsSource).not.toContain('[data-cds-widget-root]) [data-app-sidebar-account]');
  });

  it('预览浮窗不改变问答、录音、视觉创作和分页的布局', () => {
    for (const file of ['styles/globals.css', 'components/context-ask/AskViewport.tsx',
      'components/context-ask/contextAsk.css', 'pages/document-store/recording-deck.css',
      'pages/visual-agent/MobileVisualAgentEditor.tsx']) {
      const source = readFileSync(path.resolve(testDirectory, '..', file), 'utf8');
      expect(source, file).not.toMatch(/cds-v13-widget|data-cds-widget-root|--ask-preview-/);
    }
  });

  it('首屏挂载与状态刷新均触发 fitV13Panel 避让接线，CSS 默认的左下角不会压住侧栏账户区', () => {
    const fitPanelStart = widgetSource.indexOf('function fitV13Panel(root){');
    const fitPanelEnd = widgetSource.indexOf('function v13PhaseTiming(', fitPanelStart);
    expect(fitPanelStart).toBeGreaterThan(-1);
    expect(fitPanelEnd).toBeGreaterThan(fitPanelStart);

    const fitPanelBody = widgetSource.slice(fitPanelStart, fitPanelEnd);
    expect(fitPanelBody).toContain('bounds=avoidAccountControls(bounds,top,bottom);');
    expect(fitPanelBody).toContain('\n    fit();\n');

    expect(widgetSource).toContain('v13Layout=fitV13Panel(v13Root);');
    expect(widgetSource).toContain('scheduleWidgetAvoidance();');
    expect(widgetSource).toContain('v13Layout?.fit();');

    const topLevelCalls = widgetSource
      .split('\n')
      .filter((line) => /^ {2}render\(\);\s*$/.test(line));
    expect(topLevelCalls).toHaveLength(1);
  });
});

describe('知识库手机新增入口与预览浮条', () => {
  it('底部导航和 CDS 浮条同时存在时给新增菜单留出独立空间', () => {
    const fab = readFileSync(path.resolve(testDirectory, '../components/doc-browser/CreatePaletteFab.tsx'), 'utf8');
    const css = stripComments(readFileSync(path.resolve(testDirectory, '../styles/surface.css'), 'utf8'));
    expect(widgetSource).toContain("v13Host.id='cds-v13-widget'");
    expect(fab).toContain('aria-haspopup="menu"');
    expect(fab).toMatch(/isMobile\s*\?\s*'calc\(env\(safe-area-inset-bottom, 0px\) \+ var\(--mobile-tab-height, 56px\) \+ 16px \+ var\(--create-fab-preview-gap, 0px\)\)'/);
    const rule = css.match(/body:has\(> #cds-v13-widget\) \.create-fab\s*\{[^}]*--create-fab-preview-gap:\s*(\d+)px/);
    expect(rule).toBeTruthy();
    // 双行浮条和阴影、弹出菜单的安全间距。
    expect(Number(rule![1])).toBeGreaterThanOrEqual(88);
    expect(Number(rule![1])).toBeLessThanOrEqual(112);
  });
});
