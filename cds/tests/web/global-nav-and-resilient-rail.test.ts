import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installVitePreloadRecovery,
  isDynamicImportFailure,
  shouldAutoReloadAfterChunkFailure,
} from '../../web/src/lib/chunkReload';
import {
  clearRailContour,
  readRailContour,
  rememberRailContour,
} from '../../web/src/lib/railContour';
import {
  GLOBAL_PROJECT_SCOPE_KEY,
  readGlobalProjectScope,
  resolveScopedProjectId,
  writeGlobalProjectScope,
} from '../../web/src/lib/globalProjectScope';
import { TopBarProjectSwitcher } from '../../web/src/components/layout/TopBarProjectSwitcher';
import { AppRail, ConsoleAuthContext, Crumb } from '../../web/src/components/layout/AppShell';

const { MemoryRouter } = createRequire(path.resolve('web/package.json'))('react-router-dom');
const readWeb = (relPath: string) => fs.readFileSync(path.resolve(process.cwd(), 'web/src', relPath), 'utf8');

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe('CSS 预加载与懒加载分块静默自愈（防页面异常与左轨塌缩）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('准确识别 Vite CSS 预加载失败与 JS 动态分块错误', () => {
    expect(isDynamicImportFailure(new Error('Unable to preload CSS for /assets/network-palette-B12L6MPm.css'))).toBe(true);
    expect(isDynamicImportFailure(new Error('Loading CSS chunk 42 failed'))).toBe(true);
    expect(isDynamicImportFailure(new Error('Failed to fetch dynamically imported module: /assets/PerceptionPage.js'))).toBe(true);
    expect(isDynamicImportFailure(new Error('ChunkLoadError: Loading chunk 12 failed'))).toBe(true);
    expect(isDynamicImportFailure(new Error('Cannot read properties of undefined'))).toBe(false);
  });

  it('5 秒冷却窗口内只允许自动重载一次，避免断网时刷新风暴', () => {
    const store = memoryStorage();
    expect(shouldAutoReloadAfterChunkFailure(store, 10_000)).toBe(true);
    expect(shouldAutoReloadAfterChunkFailure(store, 12_000)).toBe(false);
    expect(shouldAutoReloadAfterChunkFailure(store, 15_000)).toBe(true);
  });

  it('installVitePreloadRecovery 在 vite:preloadError 触发时阻止冒泡并静默重载一次', () => {
    const listeners = new Map<string, (event: Event) => void>();
    const reload = vi.fn();
    const sessionStore = memoryStorage();
    vi.stubGlobal('window', {
      sessionStorage: sessionStore,
      location: { reload },
      addEventListener: (type: string, fn: (event: Event) => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    });

    const cleanup = installVitePreloadRecovery();
    const handler = listeners.get('vite:preloadError');
    expect(handler).toBeTypeOf('function');

    const preventDefault1 = vi.fn();
    handler!({ preventDefault: preventDefault1 } as unknown as Event);
    expect(preventDefault1).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);

    const preventDefault2 = vi.fn();
    handler!({ preventDefault: preventDefault2 } as unknown as Event);
    expect(preventDefault2).toHaveBeenCalledTimes(0);
    expect(reload).toHaveBeenCalledTimes(1);

    cleanup();
    expect(listeners.has('vite:preloadError')).toBe(false);
  });

  it('ConsoleLayout 将 RouteContentErrorBoundary 放在持久化壳层内部并随路由重置', () => {
    const shell = readWeb('components/layout/AppShell.tsx');
    const boundary = readWeb('components/layout/RouteContentErrorBoundary.tsx');
    const main = readWeb('main.tsx');

    expect(main).toContain('installVitePreloadRecovery()');
    const layoutIdx = shell.indexOf('export function ConsoleLayout(');
    const chromeIdx = shell.indexOf('<ShellChrome', layoutIdx);
    const errIdx = shell.indexOf('<RouteContentErrorBoundary', layoutIdx);
    const outletIdx = shell.indexOf('<Outlet />', layoutIdx);
    expect(chromeIdx).toBeGreaterThan(-1);
    expect(errIdx).toBeGreaterThan(chromeIdx);
    expect(outletIdx).toBeGreaterThan(errIdx);
    expect(boundary).toContain('prevProps.resetKey !== this.props.resetKey');
    expect(boundary).toContain('reportDashboardRenderError');
    expect(boundary).toContain('isDynamicImportFailure');
    expect(boundary).toContain('triggerChunkAutoReload');
  });
});

function stubBrowserWindow(store: ReturnType<typeof memoryStorage>) {
  vi.stubGlobal('window', {
    localStorage: store,
    location: { href: 'https://cds.miduo.org/design', origin: 'https://cds.miduo.org' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  });
}

describe('左轨加载轮廓（防重载瞬时塌缩且不授予权限）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('认证等待期间沿用上次确认的左轨轮廓，认证返回普通成员或登出后立即收敛', () => {
    const store = memoryStorage();
    stubBrowserWindow(store);

    expect(readRailContour(store)).toBeNull();
    rememberRailContour({ enabled: true, user: { id: 'owner-1', isSystemOwner: true }, improvementAccess: true }, store);
    expect(readRailContour(store)).toEqual({ memberNav: true, adminNav: true, improvementNav: true });

    const pendingHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(
          ConsoleAuthContext.Provider,
          { value: { status: null, pending: true, retry() {} } },
          createElement(AppRail, {
            active: 'design',
            authPending: true,
            authLoading: true,
            canManageSettings: false,
            canLogout: false,
            logoutState: 'idle',
            onLogout() {},
            onAgentAccess() {},
            onBugReport() {},
          }),
        ),
      ),
    );
    expect(pendingHtml.match(/data-rail-placeholder=/g)).toHaveLength(9);
    expect(pendingHtml).not.toContain('href="/release-center"');
    expect(pendingHtml).not.toContain('href="/perception"');
    expect(pendingHtml).not.toContain('href="/cds-settings"');
    expect(pendingHtml).not.toContain('cds-agent-access-entry');
    expect(pendingHtml).not.toContain('cds-bug-report-entry');

    // /api/auth/status 请求失败或非 OK 返回后（authLoading=false, status=null）必须立刻收回轮廓（fail-closed）
    const failedAuthHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(
          ConsoleAuthContext.Provider,
          { value: { status: null, pending: false, retry() {} } },
          createElement(AppRail, {
            active: 'design',
            authPending: true,
            authLoading: false,
            canManageSettings: false,
            canLogout: false,
            logoutState: 'idle',
            onLogout() {},
            onAgentAccess() {},
            onBugReport() {},
          }),
        ),
      ),
    );
    expect(failedAuthHtml).not.toContain('href="/release-center"');
    expect(failedAuthHtml).not.toContain('href="/perception"');
    expect(failedAuthHtml).not.toContain('CDS 系统设置');
    expect(failedAuthHtml).not.toContain('cds-agent-access-entry');
    expect(failedAuthHtml).not.toContain('data-rail-placeholder');

    // 认证明确返回未登录或普通成员时绝不复用管理员轮廓
    const resolvedMemberHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(
          ConsoleAuthContext.Provider,
          { value: { status: { enabled: true, user: { id: 'm1', isSystemOwner: false } }, pending: false, retry() {} } },
          createElement(AppRail, {
            active: 'design',
            authPending: false,
            canManageSettings: false,
            canLogout: true,
            logoutState: 'idle',
            onLogout() {},
            onAgentAccess() {},
            onBugReport() {},
          }),
        ),
      ),
    );
    expect(resolvedMemberHtml).not.toContain('data-rail-placeholder');
    expect(resolvedMemberHtml).toContain('href="/release-center"');
    expect(resolvedMemberHtml).not.toContain('href="/perception"');
    expect(resolvedMemberHtml).not.toContain('CDS 系统设置');
    expect(resolvedMemberHtml.match(/aria-label="接入 Agent"/g)).toHaveLength(1);
    expect(resolvedMemberHtml).toContain('data-agent-action="connect"');
    expect(resolvedMemberHtml).not.toContain('cds-bug-report-entry');

    clearRailContour(store);
    expect(readRailContour(store)).toBeNull();
  });
});

describe('全局项目记忆源与全站统一顶栏项目胶囊', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('默认全部项目，主动选中项目后持久记忆，切回全部项目后清除', () => {
    const store = memoryStorage();
    expect(readGlobalProjectScope(store)).toBe('');
    expect(resolveScopedProjectId(null, readGlobalProjectScope(store))).toBe('');

    writeGlobalProjectScope('prd-agent', store);
    expect(store.map.get(GLOBAL_PROJECT_SCOPE_KEY)).toBe('prd-agent');
    expect(readGlobalProjectScope(store)).toBe('prd-agent');
    expect(resolveScopedProjectId(null, readGlobalProjectScope(store))).toBe('prd-agent');

    // URL 显式深链优先于记忆，?project=all 显式回到全部项目
    expect(resolveScopedProjectId('imp-core', readGlobalProjectScope(store))).toBe('imp-core');
    expect(resolveScopedProjectId('all', readGlobalProjectScope(store))).toBe('');

    writeGlobalProjectScope('', store);
    expect(readGlobalProjectScope(store)).toBe('');
    expect(store.map.has(GLOBAL_PROJECT_SCOPE_KEY)).toBe(false);
  });

  it('未锁定全局项目时，左轨不会因当前页面带 ?project= 而强制绑死其他模块', () => {
    const store = memoryStorage();
    stubBrowserWindow(store);

    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ['/design?project=prd-agent&board=BRD-123'] },
        createElement(
          ConsoleAuthContext.Provider,
          { value: { status: { enabled: true, user: { id: 'admin', isSystemOwner: true } }, pending: false, retry() {} } },
          createElement(AppRail, {
            active: 'design',
            canManageSettings: true,
            canLogout: true,
            logoutState: 'idle',
            onLogout() {},
            onAgentAccess() {},
            onBugReport() {},
          }),
        ),
      ),
    );
    expect(html).toContain('href="/release-center"');
    expect(html).toContain('href="/task-schedule"');
    expect(html).toContain('href="/reports"');
    expect(html).not.toContain('href="/task-schedule?project=prd-agent"');

    // 用户手动锁定项目后，左轨各模块自动保持该锁定状态
    writeGlobalProjectScope('prd-agent', store);
    const pinnedHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ['/design'] },
        createElement(
          ConsoleAuthContext.Provider,
          { value: { status: { enabled: true, user: { id: 'admin', isSystemOwner: true } }, pending: false, retry() {} } },
          createElement(AppRail, {
            active: 'design',
            canManageSettings: true,
            canLogout: true,
            logoutState: 'idle',
            onLogout() {},
            onAgentAccess() {},
            onBugReport() {},
          }),
        ),
      ),
    );
    expect(pinnedHtml).toContain('href="/release-center?project=prd-agent"');
    expect(pinnedHtml).toContain('href="/task-schedule?project=prd-agent"');
    expect(pinnedHtml).toContain('href="/engineering-planning?project=prd-agent"');
  });

  it('TopBarProjectSwitcher 嵌入现代 Crumb 渲染暖石无描边胶囊并支持全部项目', () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(Crumb, {
          items: [
            { label: 'CDS', href: '/project-list' },
            { label: '设计' },
            {
              label: '',
              dropdown: createElement(TopBarProjectSwitcher, {
                ariaLabel: '设计项目',
                value: '',
                projects: [
                  { id: 'prd-agent', name: 'MAP平台' },
                  { id: 'imp', name: 'IMP' },
                ],
                onChange() {},
              }),
            },
          ],
        }),
      ),
    );
    expect(html).toContain('cds-crumb');
    expect(html).toContain('cds-crumb-divider');
    expect(html).toContain('cds-topbar-project-pill');
    expect(html).toContain('data-pinned="false"');
    expect(html).toContain('全部项目');
    expect(html).toContain('MAP平台');
  });
});

describe('全站顶栏面包屑统一与设计左轨单行防折行契约', () => {
  it('设计页移除老式原始斜杠并采用现代 cds-crumb 与 TopBarProjectSwitcher', () => {
    const designPage = readWeb('pages/DesignWorkspacePage.tsx');
    expect(designPage).toContain('className="cds-crumb dw-crumb"');
    expect(designPage).toContain('className="cds-crumb-divider"');
    expect(designPage).toContain('<TopBarProjectSwitcher');
    expect(designPage).not.toContain('<span aria-hidden="true">/</span>');
  });

  it('所有按项目筛选的模块页面全部接入统一 TopBarProjectSwitcher 与现代 CDS 根面包屑，感知页诚实保持全局视图', () => {
    const scopedPages = [
      'pages/DesignWorkspacePage.tsx',
      'pages/ReleaseCenterPage.tsx',
      'pages/EngineeringPlanningPage.tsx',
      'pages/ReportsPage.tsx',
      'pages/TaskSchedulePage.tsx',
      'pages/StatusPage.tsx',
      'pages/ProjectStatusPage.tsx',
      'pages/PerfPage.tsx',
      'pages/CodeReviewsPage.tsx',
      'pages/DtsPage.tsx',
    ];
    for (const file of scopedPages) {
      const src = readWeb(file);
      expect(src, `${file} 必须接入 TopBarProjectSwitcher`).toContain('<TopBarProjectSwitcher');
      expect(
        src.includes("label: 'CDS'") || src.includes('>CDS</MotionLink>'),
        `${file} 必须包含 CDS 根路径`,
      ).toBe(true);
    }
    const perception = readWeb('pages/PerceptionPage.tsx');
    expect(perception).toContain("label: 'CDS'");
    expect(perception).not.toContain('<TopBarProjectSwitcher');

    // 回归守卫：全项目发布总览显式展示读取失败且不把故障伪报成空状态，并兼容后端 success 状态中文显示与窄屏防叠字
    const releaseAll = readWeb('pages/release-center/ReleaseAllProjectsView.tsx');
    expect(releaseAll).toContain('release-all-projects-partial-error');
    expect(releaseAll).toContain('重试读取');
    expect(releaseAll).toContain("status === 'success' || status === 'succeeded'");
    expect(releaseAll).toContain('releaseActorLabel');
    expect(releaseAll).toContain('flex-col gap-1.5');
    // 回归守卫：全项目工程规划遵守 R-15 注意力保护，将 0 条记录项目收敛为单行可展开折叠条
    const planningAll = readWeb('pages/engineering-planning/PlanningAllProjectsView.tsx');
    expect(planningAll).toContain('planning-empty-projects-fold');
    // 回归守卫：任务中心兼容 ?project=all，工程规划兼容无 project 的 ?item= 深链，监控中心切换视图保留 ?project=
    expect(readWeb('pages/TaskSchedulePage.tsx')).toContain("toLowerCase() === 'all'");
    expect(readWeb('pages/EngineeringPlanningPage.tsx')).toContain("itemId ? (options[0]?.id || '') : ''");
    expect(readWeb('pages/StatusPage.tsx')).toContain("const explicitProject = searchParams.get('project')");
    // 回归守卫：全项目设计库按 WeakMap 引用定位归属避免同名 ID 碰撞，且已读写入发往真实所属项目
    expect(readWeb('pages/design-workspace/useAllProjectsDesign.ts')).toContain('entryProjectByRef');
    expect(readWeb('pages/DesignWorkspacePage.tsx')).toContain('designPath(targetProject) + \'/viewed\'');
  });

  it('设计库左轨维度切换锁定为严格单行双列网格（禁止 flex-wrap 折行）', () => {
    const css = readWeb('pages/design-workspace/design-board.css');
    const ruleStart = css.indexOf('.db-rail-mode-segments {');
    const ruleEnd = css.indexOf('}', ruleStart);
    const block = css.slice(ruleStart, ruleEnd);
    expect(block).toContain('display: grid !important');
    expect(block).toContain('grid-template-columns');
    expect(block).not.toContain('flex-wrap: wrap');
  });
});
