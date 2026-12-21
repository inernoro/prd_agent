import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const SOURCE = readFileSync(fileURLToPath(new URL('../../web/src/components/layout/AppShell.tsx', import.meta.url)), 'utf8');

/** 去注释：块注释必须独占行首，否则源码里的 '/api/*' 会把扫描带偏。 */
const code = SOURCE
  .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '')
  .replace(/^[ \t]*\{\/\*[\s\S]*?\*\/\}/gm, '')
  .replace(/^\s*\/\/.*$/gm, '');

const topBar = code.slice(code.indexOf('export function TopBar'), code.indexOf('export interface CrumbItem'));
const trailing = topBar.slice(topBar.indexOf('<div className="cds-topbar-trailing'), topBar.indexOf('</header>'));

describe('公共顶栏右侧', () => {
  it('分支工具栏保留常用操作，更多菜单保留管理权限和二次确认', () => {
    const page = readFileSync(new URL('../../web/src/pages/BranchListPage.tsx', import.meta.url), 'utf8');
    const controls = readFileSync(new URL('../../web/src/components/branch/BranchLifecycleControls.tsx', import.meta.url), 'utf8');
    const menu = page.slice(page.indexOf('<BranchLifecycleControls '), page.indexOf('</BranchLifecycleControls>'));
    expect(menu).toContain('canManage={canManageConsole}');
    for (const label of ['数据同步', '代码审查', '项目列表']) expect(menu).toContain(label);
    expect(menu).toMatch(/canManageConsole \? <>[\s\S]*服务拓扑[\s\S]*项目设置[\s\S]*<\/> : null/);
    expect(controls).toMatch(/更多分支操作[\s\S]*props.children[\s\S]*props.canManage &&[\s\S]*清理所有普通分支/);
    expect(controls).toContain('确认停止并归档');
  });

  it('顶栏右侧保留页面操作，主备和信息中心移至侧栏底部', () => {
    const header = trailing.slice(0, trailing.indexOf('>'));
    expect(header).toMatch(/^<div className="cds-topbar-trailing [^"]*\bml-auto\b[^"]*"/);
    expect(header).toContain('shrink-0');
    expect(trailing).not.toContain('<InstanceSwitcher');
    expect(trailing).not.toContain('cds-information-center-host');
    const dock = code.slice(code.indexOf('<div className="cds-rail-footer">'), code.indexOf('<UserAccountMenu'));
    expect(dock).toContain('<InstanceSwitcher compact />');
    expect(dock).toContain('id="cds-information-center-host"');
    expect(code.match(/id="cds-information-center-host"/g)).toHaveLength(1);
  });

  it('页面动作留在同一右侧容器，紧凑顶栏通过更多操作进入', () => {
    expect(trailing).toMatch(/cds-topbar-actions [^"]*\bxl:flex\b/);
    expect(trailing).toMatch(/xl:hidden[\s\S]*aria-label="更多操作"/);
  });

  it('窗口变宽后关闭隐藏入口对应的操作菜单', () => {
    expect(topBar).toMatch(/kebabRef\.current\?\.getClientRects\(\)\.length === 0\) setActionsOpen\(false\)/);
    expect(topBar).toContain("window.addEventListener('resize', closeHiddenActions)");
  });

  it('标题较长时可以收缩，为固定入口保留空间', () => {
    expect(topBar).toMatch(/cds-topbar-lead [^"]*\bmin-w-0\b[^"]*\bmd:flex-initial\b/);
    expect(topBar).toMatch(/cds-topbar-center [^\x60]*\bmd:min-w-40\b/);
  });
});
