import { ConsoleAuthContext, type ShellAuthStatus, type ShellUser } from '@/lib/consoleAuthContext';
import { setHealingEndpoint } from '@/lib/healing-observations';
export { ConsoleAuthContext } from '@/lib/consoleAuthContext';
export type { ShellAuthStatus } from '@/lib/consoleAuthContext';
import { AnchoredPopover, useAnchoredPosition } from '@/components/ui/anchored-popover';
import { MotionLink as Link } from '@/components/layout/RouteMotion';
import { RouteMotion, RouteMotionCommit } from './RouteMotion';
import { projectDestination } from '@/lib/projectNavigation';
import { InstanceSwitcher } from '@/components/InstanceSwitcher';
import { loadingSceneForPath } from '@/components/skeletons/loadingScenes';
import { createContext, Suspense, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { Activity, ChartNoAxesCombined, Check, CircleAlert, Clock, Contrast, Database, Expand, FileText, Gauge, KeyRound, Layers, LayoutGrid,
  LogOut, Menu, Monitor, Moon, MoreVertical, Plus, Radar, RefreshCw, Rocket, Scaling, Search, SearchCode, Settings, ShieldCheck,
  ChartColumn, ClipboardList, Shrink, SlidersHorizontal, SquareTerminal, Sun, Target, Upload, UserRound, X } from 'lucide-react';
import { CommandPalette } from '@/components/CommandPalette';
import { BugReportDialog, OPEN_BUG_REPORT_EVENT } from '@/components/BugReportDialog';
import { OperatorApprovalModal } from '@/components/OperatorApprovalModal';
import { Button } from '@/components/ui/button';
import { SiteNoticeInbox } from '@/components/SiteNoticeInbox';
import { NavigationMark } from '@/components/brand/NavigationMark';
import { acknowledgeChange } from '@/lib/navigationReceipt';
import { pageSkeletonForPath } from '@/components/skeletons/PageSkeletons';
import { ListLoadingBoundary, ListLoadingFeedback } from '@/components/skeletons/ListLoadingBoundary';
import {
  requestAgentAccess,
  resolveAgentPageContext,
} from '@/lib/agent-onboarding';
import { apiRequest, apiUrl, fetchInstanceMode, formatMirrorCapturedAt, isChildPreviewCdsInstance, type PreviewMirrorSummary } from '@/lib/api';
import { applyThemeMode, runThemeTransition, useTheme } from '@/lib/theme';
import { UI_SCALE_PRESETS, useUiScale, readStoredUiScale } from '@/lib/uiScale';
import { cn } from '@/lib/utils';
import { readStatusLocation } from '@/lib/statusHome';
import { MonitorViewNav } from './MonitorViewNav';
import '@/pages/status/monitor-frame.css';
import { canReadApproval, type OperatorInbox } from '@/hooks/approvalPolling';
import { readProjectActionsContour, rememberProjectActionsContour } from '@/lib/projectActionsContour';
import { clearRailContour, readRailContour, rememberRailContour } from '@/lib/railContour';
import { useGlobalProjectScope } from '@/lib/globalProjectScope';
import { RouteContentErrorBoundary } from './RouteContentErrorBoundary';
import { registerPasskey, signInWithPasskey } from '@/lib/passkeys';

/*
 * AppShell — single source of layout truth.
 *
 * Two-tier architecture (2026-07-02 布局归一重构):
 *
 *   <ConsoleLayout />   pathless layout route (App.tsx). Owns the PERSISTENT
 *                       chrome — rail, mobile drawer, command palette, global
 *                       overlays, theme toggle, auth state — plus a Suspense
 *                       boundary around <Outlet />. Navigating between console
 *                       pages swaps only the outlet; the chrome never unmounts.
 *                       This removes the old "every route change tears down the
 *                       whole shell and flashes a full-screen loader" jank.
 *
 *   <AppShell />        page-level wrapper (unchanged public API). Inside the
 *                       frame it renders ONLY `{topbar}<main>…</main>`; outside
 *                       (standalone usage) it falls back to hosting the full
 *                       chrome itself, so legacy embedding keeps working.
 *
 * Visual contract:
 *   - Left sidebar: Railway-style icon rail; active item derived from the URL.
 *   - Topbar (optional): sticky, surface-base, breadcrumb left + actions right.
 *   - Main: surface-base, centered workspace (standard 1240px / wide 1440px /
 *     fluid — see the workspace scale in index.css).
 */

export type AppNavKey = 'projects' | 'cds-settings' | string;

/*
 * MobileNavContext — lets the TopBar's hamburger (rendered from the page's
 * `topbar` prop, which lives inside AppShell's tree) open the slide-in nav
 * drawer that AppShell owns. Desktop never uses it (rail is always visible).
 */
const MobileNavContext = createContext({ openNav: () => {}, closeNav: () => {} });

/*
 * useFocusTrap — keep keyboard focus inside an open overlay (mobile nav drawer /
 * ⋮ action sheet), so Tab can't reach the obscured workspace behind the backdrop
 * (Bugbot #741「Modal overlays lack focus trap」). On open it moves focus into
 * the panel; on close it restores focus to the previously-focused trigger.
 *
 * Boundary-wrap only (wrap at first/last; never yank focus that is already
 * OUTSIDE the container). This is deliberately portal-safe: the sheet may host a
 * nested Radix dropdown (project list「一键部署」) whose content portals to
 * <body> — an aggressive trap would fight it. Normal tabbing still wraps inside.
 */
const FOCUSABLE_SELECTOR =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export function useFocusTrap(active: boolean, ref: React.RefObject<HTMLElement>): void {
  useEffect(() => {
    if (!active) return undefined;
    const container = ref.current;
    if (!container) return undefined;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const focusables = (): HTMLElement[] =>
      Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => el.offsetParent !== null);
    const initial = window.setTimeout(() => focusables()[0]?.focus(), 0);
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) return;
      const active = document.activeElement as HTMLElement | null;
      if (!active || !container.contains(active)) return; // focus is elsewhere (e.g. nested portal) — leave it
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.clearTimeout(initial);
      document.removeEventListener('keydown', onKeyDown, true);
      const active = document.activeElement as HTMLElement | null;
      if (!active || active === document.body || !active.isConnected || container.contains(active)) previouslyFocused?.focus?.();
    };
  }, [active, ref]);
}

export interface AppShellProps {
  /** Which left-rail item is active. Ignored inside <ConsoleLayout /> — the
   *  frame derives it from the URL so the rail stays consistent by construction. */
  active?: AppNavKey;
  /** Topbar content (breadcrumb + actions). Pages should render `<TopBar>`. */
  topbar?: ReactNode;
  /** Page content. Wrap with `<Workspace>` for the standard centered column. */
  children: ReactNode;
  /** Use the wider workspace cap (1360px) for pages with a right operations rail. */
  wide?: boolean;
}

/** Unknown auth never exposes owner-only controls; disabled local mode stays compatible. */
export function canManageSystemSettings(status: ShellAuthStatus | null): boolean {
  return status !== null && (status.enabled === false || status.user?.isSystemOwner === true);
}

/** Loading contour only: verified ticket SSO manages projects without being a system owner. */
export function canShowProjectActions(status: ShellAuthStatus | null): boolean {
  return canManageSystemSettings(status) || status?.mode === 'sso';
}

export const MEMBER_PREVIEW_MODE_NOTICE = '当前预览模式暂不支持普通账号，请联系系统管理员切换为多域名预览。';

/** Simple/port previews require owner routing writes; members retain multi-domain previews. */
export function canUseConsolePreview(mode: 'simple' | 'port' | 'multi' | undefined, canManageConsole: boolean): boolean {
  return canManageConsole || mode === 'multi';
}

/** UI affordances use the same server-authenticated owner decision as route mounting. */
export function useCanManageConsole(): boolean {
  return canManageSystemSettings(useContext(ConsoleAuthContext).status);
}

/** Until authentication resolves, keep the contour this browser last confirmed so the placeholders do not jump. */
export function useCanShowProjectActions(): boolean {
  const { status, pending } = useContext(ConsoleAuthContext);
  return pending && !status ? readProjectActionsContour() : canShowProjectActions(status);
}

/** Resolve lazy pages inside the selected route so React doesn't retain a hidden auth skeleton. */
export function ConsolePageBoundary({ children }: { children: ReactNode }): JSX.Element {
  return <Suspense fallback={<ConsoleRouteFallback />}>{children}</Suspense>;
}

/** Never mount owner pages (and their effects) for members or unresolved authentication. */
export function OwnerConsoleRoute(): JSX.Element {
  const { status, pending, retry } = useContext(ConsoleAuthContext);
  if (canManageSystemSettings(status)) return <ConsolePageBoundary><Outlet /></ConsolePageBoundary>;
  if (pending) return <ConsoleRouteFallback />;
  return (
    <AppShell topbar={<TopBar left={<Crumb items={[{ label: 'CDS', href: '/project-list' }, { label: '访问范围' }]} />} />}>
      <Workspace>
        <section className="cds-surface-raised cds-hairline mt-6 space-y-4 rounded-lg p-6" role="alert"
          data-access-boundary={status ? 'system-admin' : 'session-unavailable'}>
          <h1 className="text-lg font-semibold">{status ? '此页面仅系统管理员可用' : '登录状态暂时无法确认'}</h1>
          <p className="text-sm text-muted-foreground">{status
            ? '项目设置、服务拓扑和系统运维由系统管理员管理。你仍可在获授权项目中操作分支、查看预览和部署历史。'
            : '未加载管理页面。请重新检查登录状态后再试。'}</p>
          <div className="flex flex-wrap gap-4 text-sm">
            <Link to="/project-list" className="text-primary underline">返回项目列表</Link>
            {!status ? <button type="button" onClick={retry} className="text-primary underline">重新检查登录状态</button> : null}
          </div>
        </section>
      </Workspace>
    </AppShell>
  );
}

const preloadProjectListPage = (): void => { void import('@/pages/ProjectListPage'); };
const preloadCdsSettingsPage = (): void => { void import('@/pages/CdsSettingsPage'); };
const preloadReleaseCenterPage = (): void => { void import('@/pages/ReleaseCenterPage'); };
const preloadReportsPage = (): void => { void import('@/pages/ReportsPage'); };
const preloadCodeReviewsPage = (): void => { void import('@/pages/CodeReviewsPage'); };
const preloadTaskSchedulePage = (): void => { void import('@/pages/TaskSchedulePage'); };
const preloadStatusPage = (): void => { void import('@/pages/StatusPage'); };
const preloadPerceptionPage = (): void => { void import('@/pages/PerceptionPage'); };

function shellLoginHref(mode?: string): string {
  const path = mode === 'github' ? '/api/auth/github/login' : '/login';
  if (window.location.port === '5173') {
    return `${window.location.protocol}//${window.location.hostname}:9900${path}`;
  }
  return path;
}

/*
 * ShellFrameContext — true when the persistent <ConsoleLayout /> already owns
 * the chrome. Page-level <AppShell> then renders only topbar + main, so route
 * changes swap content without unmounting the rail / palette / overlays.
 */
const ShellFrameContext = createContext(false);

/** Map a pathname to the rail item that should light up. */
function activeNavKeyFor(pathname: string): AppNavKey {
  if (pathname.startsWith('/cds-settings')) return 'cds-settings';
  if (pathname === '/personal-settings') return 'personal-settings';
  // 发布控制台与发布中心是同一件事的两个视图，共用一个导航高亮项。
  if (pathname.startsWith('/release-center') || pathname.startsWith('/release-console')) return 'release-center';
  if (pathname.startsWith('/task-schedule')) return 'task-schedule';
  if (pathname.startsWith('/reports')) return 'reports';
  if (/^\/perception\/?$/.test(pathname)) return 'perception';
  if (pathname === '/perf') return 'improvements';
  if (pathname.startsWith('/code-reviews')) return 'code-reviews';
  if (pathname.startsWith('/engineering-planning')) return 'engineering-planning';
  if (pathname.startsWith('/design')) return 'design';
  if (pathname.startsWith('/status')) return 'status';
  return 'projects';
}

/*
 * ConsoleLayout — pathless layout route (see App.tsx) hosting the persistent
 * chrome. The Suspense boundary lives INSIDE the frame, so a lazy page chunk
 * loads behind a workspace-shaped skeleton instead of blanking the screen;
 * combined with the router's v7_startTransition flag, in-console navigation
 * keeps the previous page visible until the next chunk is ready.
 */
export function ConsoleLayout(): JSX.Element {
  const { pathname, search } = useLocation();
  const listPage = pathname === '/project-list' || pathname === '/branch-list' || pathname.startsWith('/branches/');
  return (
    <ShellFrameContext.Provider value={true}>
      <ShellChrome active={activeNavKeyFor(pathname)}>
        <RouteMotion />
        <RouteContentErrorBoundary
          resetKey={`${pathname}${search}`}
          renderTopBar={() => <TopBar left={<Crumb items={[{ label: 'CDS', href: '/project-list' }, { label: '页面恢复' }]} />} />}
        >
          <ListLoadingBoundary key={pathname} enabled={listPage}>
            <Suspense fallback={<ConsoleRouteFallback />}>
              <Outlet />
            </Suspense>
          </ListLoadingBoundary>
        </RouteContentErrorBoundary>
      </ShellChrome>
    </ShellFrameContext.Provider>
  );
}

/*
 * ConsoleRouteFallback — workspace-shaped skeleton for in-frame chunk loads.
 * Mirrors the topbar + main geometry so nothing jumps when the page mounts
 * (artifact-is-experience: the wait state is the product's own silhouette).
 */
function ConsoleRouteFallback(): JSX.Element {
  const { pathname, search, hash } = useLocation();
  const scene = loadingSceneForPath(pathname);
  const monitoringHome = pathname === '/status' && readStatusLocation(new URLSearchParams(search)).view === 'home';
  // 验收清单贴边铺满；同一路由下的概况与巡检仍是普通页面。
  const reportLedger = scene?.route === '/reports' && (new URLSearchParams(search).has('report') || !['overview', 'templates', 'tasks', 'matrix'].includes(new URLSearchParams(search).get('view') || ''));
  const workspace = monitoringHome || reportLedger ? 'bleed' : scene?.workspace;
  const canManageProjects = useCanShowProjectActions();
  const canManageSettings = useCanManageConsole();
  const branchList = pathname.startsWith('/branches/') || pathname === '/branch-list';
  const ownerPageTopBar = scene?.route === '/release-center' || scene?.route === '/task-schedule' || scene?.route === '/reports' || scene?.route === '/status';
  return (
    <>
      {/* 顶栏始终保留可操作的导航；页面数据未到达不影响手机端打开侧栏。 */}
      {ownerPageTopBar ? <OwnerPageLoadingTopBar route={scene.route} search={search} canManageSettings={canManageSettings} />
        : pathname === '/project-list' ? <ProjectListTopBar canManageProjects={canManageProjects} /> : <TopBar
        left={<div className="cds-loading-skeleton-line h-4 w-44 max-w-[40vw]" aria-hidden />}
        center={branchList ? <div className="cds-loading-skeleton-line h-9 w-full" aria-hidden /> : undefined}
      />}
      <main className="cds-main">
        {/*
          骨架按路由形状选，且与页面自己等数据时画的是同一个组件（PageSkeletons）：
          chunk 到了、页面挂上、开始等数据——这三步之间轮廓不变，用户只看到一副骨架被填上。
          此前这里是固定的「标题 + 六块方块」，页面挂上后再换成卡片网格，就是被反馈的「两幅骨架」。
        */}
        <div className={cn('cds-workspace cds-workspace--fluid', scene?.kind === 'code-reviews' && 'cr-ui',
          scene?.kind === 'engineering-planning' && 'ep-workspace', scene?.kind === 'design' && 'ep-workspace dw-workspace',
          workspace === 'fill' && 'cds-workspace--fill', workspace === 'bleed' && 'cds-workspace--fill cds-workspace--bleed')} role="status" aria-label="页面加载中">
          {monitoringHome ? <div className="monitor-page-shell flex min-h-0 flex-1 flex-col">
            {pageSkeletonForPath(pathname, { canManageProjects, monitoringHome, search })}
          </div> : pageSkeletonForPath(pathname, { canManageProjects, canManageSettings, search, hash })}
          <ListLoadingFeedback />
        </div>
      </main>
    </>
  );
}

function OwnerPageLoadingTopBar({ route, search, canManageSettings }: { route: string; search: string; canManageSettings: boolean }): JSX.Element {
  const params = new URLSearchParams(search);
  const monitor = route === '/status';
  const monitorHome = monitor && readStatusLocation(params).view === 'home';
  const release = route === '/release-center';
  const reports = route === '/reports';
  const reportActions = reports && (params.has('report') || !['templates', 'tasks', 'matrix'].includes(params.get('view') || ''));
  const label = monitor ? '监控中心' : reports ? '验收中心' : '任务中心';
  const refresh = <Button disabled variant="outline" size="sm"><RefreshCw />刷新</Button>;
  return <TopBar
    left={release ? <Crumb items={[
      { label: 'CDS', href: '/project-list' },
      { label: '发布中心' },
      { label: '', dropdown: <span className="cds-loading-skeleton-panel cds-topbar-project-skeleton" aria-hidden="true" /> },
    ]} /> : <Crumb items={[{ label: 'CDS', href: '/project-list' }, { label }]} />}
    center={monitor ? <MonitorViewNav /> : undefined}
    actionsPending
    right={<>
      {monitorHome ? <span className="cds-loading-skeleton-panel h-8 w-40 rounded-md" aria-hidden="true" /> : null}
      <PaletteHint />
      {reportActions && !params.has('report') ? <>{params.get('view') === 'overview' ? null : <Button disabled variant="ghost" size="sm"><ChartColumn />验收概况</Button>}<Button disabled variant="ghost" size="sm"><ClipboardList />功能巡检</Button></> : null}
      {!reports || reportActions ? refresh : null}
      {monitorHome && canManageSettings ? <Button disabled variant="outline" size="sm">通知设置</Button> : null}
      {monitor ? <Button disabled size="sm"><Plus />{monitorHome ? '接入我的服务' : '添加监控'}</Button> : null}
      {reportActions ? <Button disabled size="sm"><Plus />新建报告</Button> : null}
      {!monitor && !reports && !release ? <Button disabled size="sm"><Plus />新建任务</Button> : null}
      {release ? <><Button disabled variant="outline" size="sm"><Plus />新建环境</Button><Button disabled variant="outline" size="sm"><Rocket />发布工作台</Button></> : null}
    </>}
  />;
}

/** The project page keeps the same breadcrumb and action slots across chunk and data loading. */
export function ProjectListTopBar({ canManageProjects, refreshWhileLoading, children }: {
  canManageProjects: boolean;
  refreshWhileLoading?: ReactNode;
  children?: ReactNode;
}): JSX.Element {
  const loading = children === undefined;
  const placeholder = 'cds-loading-skeleton-panel disabled:opacity-100';
  return <TopBar
    left={<Crumb items={[{ label: 'CDS', href: '/project-list' }, { label: '项目' }]} />}
    actionsPending={loading && !refreshWhileLoading}
    right={<>
      {children ?? <>
        {canManageProjects ? <>
          <Button disabled aria-hidden variant="ghost" size="sm" className={placeholder}><Gauge className="invisible" /><span className="invisible">运维</span></Button>
          <Button disabled aria-hidden variant="ghost" size="sm" className={placeholder}><Activity className="invisible" /><span className="invisible">资源占用</span></Button>
        </> : null}
        {refreshWhileLoading ?? <Button disabled aria-hidden variant="ghost" size="icon" className={placeholder}><RefreshCw className="invisible" /></Button>}
        {canManageProjects
          ? <Button disabled aria-hidden variant="outline" size="sm" className={placeholder}><Plus className="invisible" /><span className="invisible">项目工具</span></Button>
          : <Button disabled aria-hidden variant="outline" size="sm" className={placeholder}><Database className="invisible" /><span className="invisible">数据同步</span></Button>}
      </>}
    </>}
  />;
}

/*
 * AppShell — page-level wrapper. Public API unchanged so the nine console
 * pages did not need edits: inside the frame it contributes only its topbar
 * and <main>; standalone it hosts the full chrome (legacy behaviour).
 */
export function AppShell({ active = 'projects', topbar, children, wide = false }: AppShellProps): JSX.Element {
  const framed = useContext(ShellFrameContext);
  const body = (
    <>
      {topbar}
      <main className={cn('cds-main', wide ? 'cds-main--wide' : null)}>
        {children}
        <RouteMotionCommit />
      </main>
    </>
  );
  if (framed) return body;
  return <ShellChrome active={active}>{body}</ShellChrome>;
}

/*
 * ShellChrome — the singleton console chrome: rail + mobile drawer + command
 * palette + global overlays + theme toggle + auth/logout state. Hosted once
 * by <ConsoleLayout /> so it survives route changes (auth is fetched once per
 * session instead of once per navigation, as before).
 */
function ShellChrome({ active, children }: { active: AppNavKey; children: ReactNode }): JSX.Element {
  /*
   * Global Cmd/Ctrl+K → CommandPalette opens. Mounting it here means every
   * page gets the palette for free, regardless of which page added the rail.
   */
  const [paletteQuery, setPaletteQuery] = useState<string | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [authStatus, setAuthStatus] = useState<ShellAuthStatus | null>(null);
  const [authPending, setAuthPending] = useState(true);
  const [authAttempt, setAuthAttempt] = useState(0);
  const [authNeedsRecovery, setAuthNeedsRecovery] = useState(false);
  const authRetryCountRef = useRef(0);
  const canManageSettings = canManageSystemSettings(authStatus);
  const canPollOperatorApprovals = canReadApproval(authStatus?.approvalCapabilities, 'operator');
  const canReadAccessRequests = canReadApproval(authStatus?.approvalCapabilities, 'accessRequests');
  const [logoutState, setLogoutState] = useState<'idle' | 'running' | 'error'>('idle');
  const routerLocation = useLocation();
  const agentContext = resolveAgentPageContext(
    typeof window === 'undefined'
      ? routerLocation
      : {
          pathname: window.location.pathname,
          search: window.location.search,
          hash: window.location.hash,
        },
  );
  // 预览实例（CDS 托管 CDS）提示条。初值取服务端注入的 window 标记（预览域名下
  // 立即生效、无探针竞态），仍用 /api/instance-mode 探针确认；探针失败按「非预览
  // 实例」处理，不打扰生产。
  const [previewInstance, setPreviewInstance] = useState(isChildPreviewCdsInstance());
  const notificationIdentity = authStatus?.user?.id || authStatus?.user?.username || authStatus?.user?.githubLogin || undefined;
  const previewAccessIdentity = !previewInstance && authStatus?.previewAccessNotices ? notificationIdentity : undefined;
  const designReviewIdentity = !previewInstance && authStatus?.designReviewNotices ? notificationIdentity : undefined;
  const accountApprovalIdentity = !previewInstance && authStatus?.accountApprovalNotices ? notificationIdentity : undefined;
  const [mirrorSummary, setMirrorSummary] = useState<PreviewMirrorSummary | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchInstanceMode()
      .then((mode) => { if (!cancelled) { setPreviewInstance(Boolean(mode.previewInstance)); setMirrorSummary(mode.mirror ?? null); } })
      .catch(() => { /* 老后端无此端点 / 网络抖动 → 视为生产实例 */ });
    return () => { cancelled = true; };
  }, []);
  // 父实例经 forwarder 注入的徽章（#cds-widget）在托管态已经写着「CDS 托管 CDS · 部署 / docker
  // 已禁用」，再画一条自己的 pill 就是底部两条并排（用户 2026-09-16：「这两个可以结合一下」）。
  // 徽章脚本在 </body> 前注入、异步建节点，所以用 MutationObserver 盯 20 秒，出现即让位；
  // 直连端口、没有父徽章时保留自己的 pill 兜底。
  const [hostWidgetPresent, setHostWidgetPresent] = useState(false);
  useEffect(() => {
    if (!previewInstance || typeof document === 'undefined') return undefined;
    const check = () => Boolean(document.getElementById('cds-widget'));
    if (check()) { setHostWidgetPresent(true); return undefined; }
    if (typeof MutationObserver === 'undefined') return undefined;
    const mo = new MutationObserver(() => { if (check()) { setHostWidgetPresent(true); mo.disconnect(); } });
    mo.observe(document.body, { childList: true });
    const stop = window.setTimeout(() => mo.disconnect(), 20_000);
    return () => { mo.disconnect(); window.clearTimeout(stop); };
  }, [previewInstance]);
  useEffect(() => {
    if (!canManageSettings) return;
    const onKey = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && isPaletteShortcut(event)) {
        event.preventDefault();
        const source = event.target;
        const query = source instanceof HTMLInputElement && source.hasAttribute('data-palette-source') ? source.value : '';
        setPaletteQuery((current) => current === null ? query : null);
      }
    };
    const onCustom = (event: Event) => setPaletteQuery(event instanceof CustomEvent && typeof event.detail === 'string' ? event.detail : '');
    window.addEventListener('keydown', onKey);
    window.addEventListener('cds:open-palette' as keyof WindowEventMap, onCustom);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('cds:open-palette' as keyof WindowEventMap, onCustom);
    };
  }, [canManageSettings]);

  useEffect(() => {
    const ctrl = new AbortController();
    let cancelled = false;
    let retryTimer: number | undefined;
    const timer = window.setTimeout(() => ctrl.abort(), 15_000);
    setAuthPending(true);
    fetch(apiUrl('/api/auth/status'), {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: ctrl.signal,
    })
      .then(async (res) => {
        if (res.status === 401 || res.status === 403) {
          clearRailContour();
          return { kind: 'unauthorized' as const, data: null };
        }
        if (!res.ok) {
          return { kind: 'transient' as const, data: null };
        }
        const data = (await res.json()) as ShellAuthStatus;
        return { kind: 'ok' as const, data };
      })
      .then((result) => {
        if (cancelled) return;
        if (result.kind === 'ok' && result.data) {
          authRetryCountRef.current = 0;
          setAuthNeedsRecovery(false);
          if (result.data.user || result.data.enabled === false) {
            rememberProjectActionsContour(canShowProjectActions(result.data));
          }
          rememberRailContour(result.data);
          setHealingEndpoint(result.data.healingObservations ? apiUrl('/api/healing/observations') : null);
          setAuthStatus(result.data);
          setAuthPending(false);
          return;
        }
        setHealingEndpoint(null);
        setAuthStatus(null);
        setAuthPending(false);
        if (result.kind === 'transient') {
          setAuthNeedsRecovery(true);
          if (authRetryCountRef.current < 5) {
            const delayMs = Math.min(12_000, 1200 * Math.pow(2, authRetryCountRef.current));
            authRetryCountRef.current += 1;
            retryTimer = window.setTimeout(() => {
              if (!cancelled) setAuthAttempt(value => value + 1);
            }, delayMs);
          }
        } else {
          authRetryCountRef.current = 0;
          setAuthNeedsRecovery(false);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setHealingEndpoint(null);
        setAuthStatus(null);
        setAuthPending(false);
        setAuthNeedsRecovery(true);
        if (authRetryCountRef.current < 5) {
          const delayMs = Math.min(12_000, 1200 * Math.pow(2, authRetryCountRef.current));
          authRetryCountRef.current += 1;
          retryTimer = window.setTimeout(() => {
            if (!cancelled) setAuthAttempt(value => value + 1);
          }, delayMs);
        }
      })
      .finally(() => window.clearTimeout(timer));
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      ctrl.abort();
    };
  }, [authAttempt]);

  // 瞬态失败（如 CDS 自更新重启窗口或短暂断网）导致 authStatus 为空时，
  // 切回标签页、恢复联网或切换控制台路由时自动重试一次，避免左轨菜单永久失踪。
  useEffect(() => {
    if (!authNeedsRecovery || authStatus !== null) return undefined;
    const recover = () => {
      if (document.visibilityState === 'hidden') return;
      authRetryCountRef.current = 0;
      setAuthAttempt(value => value + 1);
    };
    window.addEventListener('online', recover);
    window.addEventListener('focus', recover);
    document.addEventListener('visibilitychange', recover);
    return () => {
      window.removeEventListener('online', recover);
      window.removeEventListener('focus', recover);
      document.removeEventListener('visibilitychange', recover);
    };
  }, [authNeedsRecovery, authStatus]);

  useEffect(() => {
    if (!authNeedsRecovery || authStatus !== null || authPending) return;
    authRetryCountRef.current = 0;
    setAuthAttempt(value => value + 1);
  }, [routerLocation.pathname, routerLocation.search]);

  // 抽屉打开时锁住页面滚动,否则触屏下背景工作区仍能滚动,与模态行为冲突
  // (Bugbot #741 Medium「Drawer open background scrolls」)。关闭时还原原值。
  useEffect(() => {
    if (!navOpen) return undefined;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, [navOpen]);

  const logout = async (): Promise<void> => {
    const endpoint = authStatus?.logoutEndpoint;
    if (!endpoint) return;
    setLogoutState('running');
    try {
      const res = await fetch(apiUrl(endpoint), {
        method: 'POST',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      clearRailContour();
      window.location.href = authStatus.postLogoutRedirect || shellLoginHref(authStatus.mode);
    } catch {
      setLogoutState('error');
      window.setTimeout(() => setLogoutState('idle'), 3000);
    }
  };

  return (
    <ConsoleAuthContext.Provider value={{ status: authStatus, pending: authPending, retry: () => setAuthAttempt(value => value + 1) }}>
    <MobileNavContext.Provider value={{ openNav: () => setNavOpen(true), closeNav: () => setNavOpen(false) }}>
    <div
      className="cds-app-shell"
      data-nav-open={navOpen ? 'true' : 'false'}
      data-agent-context={agentContext.id}
      data-agent-page={agentContext.pagePath}
    >
      {/* Desktop rail — always visible ≥768px, CSS-hidden on phones. */}
      <AppRail
        active={active}
        authPending={authPending || !authStatus}
        authLoading={authPending}
        canManageSettings={canManageSettings}
        canLogout={Boolean(authStatus?.logoutEndpoint)}
        authMode={authStatus?.mode}
        user={authStatus?.user}
        logoutState={logoutState}
        onLogout={() => { void logout(); }}
        onAgentAccess={() => requestAgentAccess()}
        onBugReport={() => window.dispatchEvent(new Event(OPEN_BUG_REPORT_EVENT))}
      />
      {/* Mobile slide-in drawer — replaces the rail on phones. */}
      <MobileNavDrawer
        open={navOpen}
        onClose={() => setNavOpen(false)}
        active={active}
        authPending={authPending || !authStatus}
        authLoading={authPending}
        canManageSettings={canManageSettings}
        canLogout={Boolean(authStatus?.logoutEndpoint)}
        authMode={authStatus?.mode}
        user={authStatus?.user}
        logoutState={logoutState}
        onLogout={() => { void logout(); }}
        onAgentAccess={() => requestAgentAccess()}
        onBugReport={() => window.dispatchEvent(new Event(OPEN_BUG_REPORT_EVENT))}
      />
      {/* display: contents —— 让页面渲染的 topbar / main 直接成为壳网格的 item,
          topbar 才能横贯全宽(2026-07-05「顶部导航贯穿」,见 index.css .cds-app-shell)。 */}
      <div className="cds-shell-body">
        {children}
      </div>
      {/* 预览实例提示条（CDS 托管 CDS，2026-07-15）:固定底部居中 pill，
          提醒这是分支预览出来的子 CDS，宿主/docker 操作已禁用。
          位置说明:顶部居中会遮住 TopBar 的快速部署输入框（真机截图实证），
          底部两侧有全局消息栈，底部居中保留给实例身份提示。
          遵守 mobile-layout-fallback:限宽 + truncate，不用 whitespace-nowrap 溢出。 */}
      {previewInstance && !hostWidgetPresent && (
        <div className="pointer-events-none fixed bottom-3 left-1/2 z-[120] w-max max-w-[calc(100vw-7rem)] -translate-x-1/2" data-testid="preview-instance-pill">
          <div className="flex min-w-0 items-center gap-2 rounded-full border border-ok/40 bg-ok-soft px-3 py-1 shadow-sm">
            <span className="h-2 w-2 shrink-0 rounded-full bg-ok" aria-hidden />
            <span className="truncate text-xs text-ok">
              CDS 托管 CDS · 预览实例，只用于验收 CDS 自身改动；部署 / docker 操作已禁用
              {mirrorSummary ? ` · 数据镜像自${mirrorSummary.label}，采集于 ${formatMirrorCapturedAt(mirrorSummary.capturedAt)}` : ''}
            </span>
          </div>
        </div>
      )}
      {canManageSettings && paletteQuery !== null ? <CommandPalette open initialQuery={paletteQuery} onClose={() => setPaletteQuery(null)} /> : null}
      {canManageSettings ? <BugReportDialog /> : null}
      <ApprovalCenter key={JSON.stringify([notificationIdentity, canPollOperatorApprovals, canReadAccessRequests, canManageSettings])}
        {...{ canPollOperatorApprovals, canReadAccessRequests, canManageSettings, notificationIdentity,
          previewAccessIdentity, designReviewIdentity, accountApprovalIdentity }} />
    </div>
    </MobileNavContext.Provider>
    </ConsoleAuthContext.Provider>
  );
}

/** Limit approval snapshots to the current identity and keep their updates out of the page tree. */
function ApprovalCenter({ canPollOperatorApprovals, canReadAccessRequests, canManageSettings, notificationIdentity,
  previewAccessIdentity, designReviewIdentity, accountApprovalIdentity }: {
  canPollOperatorApprovals: boolean; canReadAccessRequests: boolean; canManageSettings: boolean;
  notificationIdentity?: string; previewAccessIdentity?: string; designReviewIdentity?: string; accountApprovalIdentity?: string;
}) {
  const [operatorInbox, setOperatorInbox] = useState<OperatorInbox>();
  const { closeNav } = useContext(MobileNavContext);
  const [operatorOpenRequest, setOperatorOpenRequest] = useState<{ id: string }>();
  const operatorPendingCount = operatorInbox?.pending.length ?? 0;
  return <>
    {canPollOperatorApprovals ? <OperatorApprovalModal onInboxChange={setOperatorInbox} openRequest={operatorOpenRequest} /> : null}
    {canManageSettings || canReadAccessRequests || canPollOperatorApprovals || notificationIdentity || previewAccessIdentity || designReviewIdentity || accountApprovalIdentity ?
      <SiteNoticeInbox canReadAccessRequests={canReadAccessRequests} operatorPendingCount={operatorPendingCount}
        operatorInbox={operatorInbox} operatorIdentity={canPollOperatorApprovals ? notificationIdentity : undefined}
        onOpenOperatorRequests={id => { closeNav(); setOperatorOpenRequest({ id }); }}
        includeOperations={canManageSettings} previewAccessIdentity={previewAccessIdentity} designReviewIdentity={designReviewIdentity}
        accountApprovalIdentity={accountApprovalIdentity} /> : null}
  </>;
}

export function isPaletteShortcut(event: KeyboardEvent): boolean {
  return !event.isComposing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k';
}

export function openCommandPalette(query = ''): void {
  window.dispatchEvent(new CustomEvent('cds:open-palette', { detail: query }));
}

/** Pages with a search field can embed the global scope in that same field. */
export function PaletteHint({ inlineSearch }: { inlineSearch?: () => void } = {}): JSX.Element | null {
  if (!useCanManageConsole()) return null;
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
  return (
    <button
      type="button"
      onClick={inlineSearch ?? (() => openCommandPalette())}
      title="搜索项目 / 分支 / 操作（Cmd/Ctrl + K）"
      aria-label={inlineSearch ? '全局搜索项目、分支和操作' : '打开命令面板'}
      className={cn('cds-palette-hint items-center rounded-md text-xs text-muted-foreground transition-colors hover:text-foreground',
        inlineSearch ? 'inline-flex h-7 shrink-0 gap-1.5 px-1 hover:bg-background' : 'hidden h-8 gap-2 px-2.5 sm:inline-flex')}
    >
      {inlineSearch ? '全局' : <><Search className="h-3.5 w-3.5" />搜索</>}
      <kbd className="hidden rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-base))] px-1 font-mono text-[0.625rem] sm:inline">
        {isMac ? '⌘' : 'Ctrl'} K
      </kbd>
    </button>
  );
}

interface RailNavProps {
  active: AppNavKey;
  authPending?: boolean;
  /** 仅在 /api/auth/status 请求在途期间为 true；请求失败或返回未登录时立即为 false。 */
  authLoading?: boolean;
  canManageSettings: boolean;
  canLogout: boolean;
  authMode?: string;
  user?: ShellUser | null;
  logoutState: 'idle' | 'running' | 'error';
  onLogout: () => void;
  onAgentAccess: () => void;
  onBugReport: () => void;
}

/*
 * RailNav — the nav body shared by the desktop rail and the mobile drawer.
 * `onNavigate` lets the mobile drawer close itself when a link is tapped.
 */
function railProjectId(pathname: string, globalScope: string): string | null {
  if (globalScope) return globalScope;
  const part = pathname.match(/^\/(?:branches|status)\/([^/]+)$/)?.[1];
  if (!part) return null;
  try { return decodeURIComponent(part); } catch { return null; }
}

const railPhoneQuery = '(width < 48rem)';
function subscribeRailWidth(listener: () => void) {
  const media = window.matchMedia(railPhoneQuery);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}
const mobileWidth = () => window.matchMedia(railPhoneQuery).matches;
export function useShellPhone(): boolean {
  return useSyncExternalStore(subscribeRailWidth, mobileWidth, () => false);
}

/** 缓存只用于占位。确认身份前不挂载上一账号的链接、预加载或操作。 */
function railPlaceholders(count: number) {
  return Array.from({ length: count }, (_, i) => (
    <span key={i} className="cds-rail-item invisible" aria-hidden="true" data-rail-placeholder="" />
  ));
}

function RailNav({
  active,
  authPending = false,
  authLoading = false,
  canManageSettings,
  canLogout,
  authMode,
  user,
  logoutState,
  onLogout,
  onAgentAccess,
  onBugReport,
  onNavigate,
}: RailNavProps & { onNavigate?: () => void }): JSX.Element {
  const { status } = useContext(ConsoleAuthContext);
  const { pathname } = useLocation();
  const globalProjectScope = useGlobalProjectScope();
  const projectId = railProjectId(pathname, globalProjectScope);
  const railContour = authLoading && !status ? readRailContour() : null;
  const showMemberNav = canManageSettings || Boolean(status?.user?.id);
  const showAdminNav = canManageSettings;
  const showImprovementNav = Boolean(status?.user?.id || status?.improvementAccess);
  const mobile = useShellPhone();
  const showUtilities = mobile === Boolean(onNavigate);
  return (
    <>
      <div className="cds-rail-section">
        <Link
          to="/project-list"
          className="cds-rail-item"
          data-active={active === 'projects' ? 'true' : 'false'}
          aria-label="项目列表"
          title="项目列表"
          onClick={onNavigate}
          onMouseEnter={preloadProjectListPage}
          onFocus={preloadProjectListPage}
        >
          <LayoutGrid />
          <span className="cds-rail-full">项目列表</span>
          <span className="cds-rail-short">项目</span>
        </Link>
        {showMemberNav ? <>
        {/*
         * 发布中心先展示线上版本、责任与主干差异；执行发布从中心进入发布控制台。
         * 两页共用一个高亮项，见 activeNavKeyFor。
         */}
        <Link
          to={projectDestination('release-center', projectId)}
          className="cds-rail-item"
          data-active={active === 'release-center' ? 'true' : 'false'}
          aria-label="发布中心"
          title="发布中心（环境 / 发布记录 / 定时发布）"
          onClick={onNavigate}
          onMouseEnter={preloadReleaseCenterPage}
          onFocus={preloadReleaseCenterPage}
        >
          <Upload />
          <span className="cds-rail-full">发布中心</span>
          <span className="cds-rail-short">发布</span>
        </Link>
        <Link
          to={projectDestination('task-schedule', projectId)}
          className="cds-rail-item"
          data-active={active === 'task-schedule' ? 'true' : 'false'}
          aria-label="任务中心"
          title="任务中心（任务 / 运行记录 / 日程 / 平台任务）"
          onClick={onNavigate}
          onMouseEnter={preloadTaskSchedulePage}
          onFocus={preloadTaskSchedulePage}
        >
          <Clock />
          <span className="cds-rail-full">任务中心</span>
          <span className="cds-rail-short">任务</span>
        </Link>
        <Link
          to={projectDestination('reports', projectId)}
          className="cds-rail-item"
          data-active={active === 'reports' ? 'true' : 'false'}
          aria-label="验收中心"
          title="验收中心（验收报告 / 功能巡检）"
          onClick={onNavigate}
          onMouseEnter={preloadReportsPage}
          onFocus={preloadReportsPage}
        >
          <FileText />
          <span className="cds-rail-full">验收中心</span>
          <span className="cds-rail-short">报告</span>
        </Link>
        <Link
          to={projectDestination('status', projectId)}
          className="cds-rail-item"
          data-active={active === 'status' ? 'true' : 'false'}
          aria-label="监控中心"
          title="监控中心（存活探测 / 可用率与响应曲线 / 故障时间线 / 自定义监控）"
          onClick={onNavigate}
          onMouseEnter={preloadStatusPage}
          onFocus={preloadStatusPage}
        >
          <Activity />
          <span className="cds-rail-full">监控中心</span>
          <span className="cds-rail-short">监控</span>
        </Link>
        </> : railContour?.memberNav && railPlaceholders(4)}
        {showAdminNav ? <Link
          to="/perception"
          className="cds-rail-item"
          data-active={active === 'perception' ? 'true' : 'false'}
          aria-current={active === 'perception' ? 'page' : undefined}
          aria-label="感知"
          title="感知（查看部署信号与判定依据）"
          onClick={onNavigate}
          onMouseEnter={preloadPerceptionPage}
          onFocus={preloadPerceptionPage}
        >
          <Radar />
          <span className="cds-rail-full">感知</span>
          <span className="cds-rail-short">感知</span>
        </Link> : railContour?.adminNav && railPlaceholders(1)}
        {showImprovementNav ? <Link to={projectDestination('perf', projectId)} className="cds-rail-item" onClick={onNavigate}
          data-active={active === 'improvements' ? 'true' : 'false'} aria-label="持续优化" title="持续优化（哪些接口慢、怎么改、改了有没有变快）">
          <ChartNoAxesCombined />
          <span className="cds-rail-full">持续优化</span>
          <span className="cds-rail-short">优化</span>
        </Link> : railContour?.improvementNav && railPlaceholders(1)}
        <Link
          to={projectDestination('code-reviews', projectId)}
          className="cds-rail-item"
          data-active={active === 'code-reviews' ? 'true' : 'false'}
          aria-label="代码审查报告"
          title="代码审查报告（上传 ZIP / GitHub 仓库审查）"
          onClick={onNavigate}
          onMouseEnter={preloadCodeReviewsPage}
          onFocus={preloadCodeReviewsPage}
        >
          <SearchCode />
          <span className="cds-rail-full">代码审查报告</span>
          <span className="cds-rail-short">审查</span>
        </Link>
        <Link to={projectDestination('engineering-planning', projectId)} className="cds-rail-item" onClick={onNavigate}
          data-active={active === 'engineering-planning' ? 'true' : 'false'} aria-label="工程规划" title="工程规划">
          <Target />
          <span className="cds-rail-full">工程规划</span>
          <span className="cds-rail-short">规划</span>
        </Link>
        <Link to={projectDestination('design', projectId)} className="cds-rail-item" onClick={onNavigate}
          data-active={active === 'design' ? 'true' : 'false'} aria-label="设计" title="设计">
          <Layers />
          <span className="cds-rail-full">设计</span>
          <span className="cds-rail-short">设计</span>
        </Link>
      </div>
      {/*
       * 2026-09-08 用户拍板（方案 S1）：工具组（Agent / 缺陷 / 设置）沉回栏底、紧贴账号。
       * 它们是动作（弹窗 / 抽屉），不是页面；混在导航下面会被当成页面点。
       * 栏中间那段空白不是断裂，是「页面」与「动作」之间的边界。
       */}
      <div className="flex-1" />
      <div className="cds-rail-dock">
      <div className="cds-rail-tools">
        {showMemberNav && <button
          type="button"
          className="cds-rail-item cds-rail-action-entry cds-agent-access-entry"
          onClick={() => {
            onAgentAccess();
            onNavigate?.();
          }}
          aria-label="接入 Agent"
          title="接入 Agent：把当前页面任务交给 Agent"
          data-agent-action="connect"
        >
          <SquareTerminal />
          <span className="cds-rail-full">接入 Agent</span>
          <span className="cds-rail-short">Agent</span>
        </button>}
        {showAdminNav ? <>
        <button
          type="button"
          className="cds-rail-item cds-rail-action-entry cds-bug-report-entry"
          onClick={() => {
            onBugReport();
            onNavigate?.();
          }}
          aria-label="提交缺陷"
          title="提交缺陷（Command/Ctrl + B）"
          data-shell-action="bug-report"
        >
          <CircleAlert />
          <span className="cds-rail-full">提交缺陷</span>
          <span className="cds-rail-short">缺陷</span>
        </button>
        <Link
          to="/cds-settings"
          className="cds-rail-item"
          data-active={active === 'cds-settings' ? 'true' : 'false'}
          aria-label="CDS 系统设置"
          title="CDS 系统设置（更新 / 存储 / 集群 / 全局变量）"
          onClick={onNavigate}
          onMouseEnter={preloadCdsSettingsPage}
          onFocus={preloadCdsSettingsPage}
        >
          <SlidersHorizontal />
          <span className="cds-rail-full">系统设置</span>
          <span className="cds-rail-short">设置</span>
        </Link>
        </> : !authPending ? (
          <>
          <Link to="/cds-settings#activity" className="cds-rail-item"
            data-active={active === 'cds-settings' ? 'true' : 'false'}
            aria-label="个人操作痕迹" title="查看自己的操作记录" onClick={onNavigate}>
            <Activity />
            <span className="cds-rail-full">个人操作痕迹</span>
            <span className="cds-rail-short">痕迹</span>
          </Link>
          </>
        ) : railContour?.adminNav && railPlaceholders(3)}
      </div>
      <div className="cds-rail-footer">
        {showUtilities && <>
          <InstanceSwitcher compact />
          <div id="cds-information-center-host" className="relative shrink-0" />
        </>}
        <RailThemeToggle />
        <UserAccountMenu
          canManageSettings={canManageSettings}
          authMode={authMode}
          canLogout={canLogout}
          logoutState={logoutState}
          onLogout={onLogout}
          onNavigate={onNavigate}
          user={user}
        />
      </div>
      </div>
    </>
  );
}

/*
 * 主题切换是每天要点的动作，不该藏在头像浮层里两步才够得到（用户 2026-08-05 反馈）。
 * 这里出一个 rail 一级入口做 白天/黑天 快切，水波纹从按钮位置扩散。
 * 「自动（跟随系统）」是模式选择而不是日常开关，仍留在头像浮层的三档选择器里。
 */
function RailThemeToggle(): JSX.Element {
  const { theme, toggleWithRipple } = useTheme();
  const toLight = theme === 'dark';
  const Icon = Contrast;
  return (
    <button
      type="button"
      className="cds-rail-item cds-rail-action-entry cds-rail-theme-toggle"
      aria-label={toLight ? '切换到白天主题' : '切换到黑天主题'}
      title={toLight ? '切换到白天主题' : '切换到黑天主题'}
      data-shell-action="theme-toggle"
      onClick={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        toggleWithRipple({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
        // 刻意不调 onNavigate：切主题是设置不是导航，移动端不该顺手把抽屉关掉，
        // 用户多半想留在原地看效果（浮层里的三档选择器同样不关）。
      }}
    >
      <Icon />
      <span className="cds-rail-full">{toLight ? '白天' : '黑天'}</span>
      <span className="cds-rail-short">{toLight ? '白天' : '黑天'}</span>
    </button>
  );
}

function userDisplayName(user?: ShellUser | null): string {
  return user?.name || user?.username || user?.githubLogin || 'CDS 用户';
}

function userInitials(user?: ShellUser | null): string {
  const value = userDisplayName(user).trim();
  if (!value) return 'CDS';
  const words = value.split(/\s+/).filter(Boolean);
  if (words.length > 1) return words.slice(0, 2).map((word) => word[0]).join('').toUpperCase();
  return Array.from(value).slice(0, 2).join('').toUpperCase();
}

function UserAccountMenu({
  authMode,
  canManageSettings,
  canLogout,
  logoutState,
  onLogout,
  onNavigate,
  user,
}: Omit<RailNavProps, 'active' | 'onAgentAccess' | 'onBugReport'> & { onNavigate?: () => void }): JSX.Element {
  const { mode, setTheme } = useTheme();
  const { scale, setScale } = useUiScale();
  const [open, setOpen] = useState(false);
  const { status } = useContext(ConsoleAuthContext);
  const [passkeyAction, setPasskeyAction] = useState<'register' | 'verify' | 'logout-everywhere' | null>(null);
  const [passkeyResult, setPasskeyResult] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const displayName = userDisplayName(user);
  const accountLabel = user?.githubLogin || user?.username || (authMode === 'disabled' ? '本地模式' : '已登录');
  const themes = [
    { mode: 'light' as const, label: '白天', icon: Sun },
    { mode: 'dark' as const, label: '黑天', icon: Moon },
    { mode: 'system' as const, label: '自动', icon: Monitor },
  ];

  const toggle = (): void => setOpen(value => !value);

  async function managePasskey(action: 'register' | 'verify' | 'logout-everywhere') {
    setPasskeyAction(action);
    setPasskeyResult('');
    try {
      if (action === 'logout-everywhere') {
        await apiRequest('/api/auth/passkeys/logout-everywhere', { method: 'POST' });
        window.location.assign('/login');
        return;
      }
      if (action === 'register') await registerPasskey();
      else await signInWithPasskey(true);
      setPasskeyResult(action === 'register' ? '通行密钥已绑定。' : '身份已重新验证。');
    } catch {
      setPasskeyResult(action === 'register'
        ? '未能绑定通行密钥。请重新登录或验证已有密钥，再重试。'
        : action === 'verify' ? '未能验证身份。请选择当前账号的通行密钥重试。' : '未能退出所有站点，请稍后重试。');
    } finally {
      setPasskeyAction(null);
    }
  }

  const menu = <AnchoredPopover open={open} anchorRef={triggerRef} widthRem={17} side="right" onDismiss={() => setOpen(false)} autoFocus="first"
      className="cds-account-menu" role="menu" aria-label="用户设置">
      <div className="cds-account-menu-identity">
        <div className="cds-user-avatar cds-user-avatar--large">
          {user?.avatarUrl ? <img src={user.avatarUrl} alt="" /> : <span>{userInitials(user)}</span>}
        </div>
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold text-foreground">{displayName}</div>
          <div className="truncate text-xs text-muted-foreground">{accountLabel}</div>
        </div>
      </div>
      {user ? (
        <Link to="/personal-settings" className="cds-account-menu-item" role="menuitem" onClick={() => {
          setOpen(false);
          onNavigate?.();
        }}>
          <KeyRound />
          <span>个人设置</span>
        </Link>
      ) : null}
      <Link
        to={canManageSettings ? '/cds-settings#auth' : '/cds-settings#activity'}
        className="cds-account-menu-item"
        role="menuitem"
        onClick={() => {
          setOpen(false);
          onNavigate?.();
        }}
      >
        <Settings />
        <span>{canManageSettings ? '用户与认证' : '个人操作痕迹'}</span>
      </Link>
      {status?.canUsePasskeys && typeof window !== 'undefined' && window.PublicKeyCredential ? <>
        <button type="button" className="cds-account-menu-item" role="menuitem" disabled={passkeyAction !== null}
          onClick={() => { void managePasskey('register'); }}>
          <KeyRound />
          <span>{passkeyAction === 'register' ? '正在绑定' : '绑定通行密钥'}</span>
        </button>
        <button type="button" className="cds-account-menu-item" role="menuitem" disabled={passkeyAction !== null}
          onClick={() => { void managePasskey('verify'); }}>
          <ShieldCheck />
          <span>{passkeyAction === 'verify' ? '正在验证' : '用通行密钥重新验证'}</span>
        </button>
        <button type="button" className="cds-account-menu-item" role="menuitem" disabled={passkeyAction !== null}
          onClick={() => { void managePasskey('logout-everywhere'); }}>
          <LogOut />
          <span>{passkeyAction === 'logout-everywhere' ? '正在退出各站点' : '退出当前账号的所有站点'}</span>
        </button>
        {passkeyResult ? <p role="status" className="px-3 py-2 text-xs text-muted-foreground">{passkeyResult}</p> : null}
      </> : null}
      <div className="cds-account-theme" aria-label="主题">
        <div className="mb-2 text-xs font-medium text-muted-foreground">界面主题</div>
        <div className="grid grid-cols-3 gap-1">
          {themes.map((item) => {
            const Icon = item.icon;
            const active = mode === item.mode;
            return (
              <button
                key={item.mode}
                type="button"
                className="cds-account-theme-button"
                data-active={active ? 'true' : 'false'}
                onClick={(event) => {
                  // 两个入口用同一套水波纹，避免「rail 有动效、浮层里没有」的割裂。
                  // 「自动」落到哪个主题取决于系统偏好，同样从按钮位置扩散。
                  const rect = event.currentTarget.getBoundingClientRect();
                  runThemeTransition(
                    { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
                    () => {
                      applyThemeMode(item.mode);
                      setTheme(item.mode);
                    },
                  );
                }}
              >
                <Icon />
                <span>{item.label}</span>
                {active ? <Check className="cds-account-theme-check" /> : null}
              </button>
            );
          })}
        </div>
      </div>
      {/* 界面尺度（2026-09-08）：全站唯一的大小杠杆，三档对应根字号 80 / 85 / 100%。
          和主题并列放在这里：都是「我的浏览器偏好」，都存 localStorage、首帧前落地。 */}
      <div className="cds-account-theme cds-account-scale" aria-label="界面尺度">
        <div className="mb-2 text-xs font-medium text-muted-foreground">界面尺度</div>
        <div className="grid grid-cols-3 gap-1">
          {UI_SCALE_PRESETS.map((item) => {
            const Icon = item.value === '80' ? Shrink : item.value === '100' ? Expand : Scaling;
            const active = scale === item.value;
            return (
              <button
                key={item.value}
                type="button"
                className="cds-account-theme-button"
                data-active={active ? 'true' : 'false'}
                data-ui-scale-option={item.value}
                title={item.hint}
                onClick={() => {
                  if (active) return;
                  setScale(item.value);
                  if (readStoredUiScale() === item.value) acknowledgeChange();
                }}
              >
                <Icon />
                <span>{item.label}</span>
                {active ? <Check className="cds-account-theme-check" /> : null}
              </button>
            );
          })}
        </div>
      </div>
      {canLogout ? (
        <button
          type="button"
          className="cds-account-menu-item cds-account-menu-item--danger"
          role="menuitem"
          onClick={onLogout}
          disabled={logoutState === 'running'}
        >
          <LogOut />
          <span>{logoutState === 'running' ? '正在退出' : logoutState === 'error' ? '退出失败，请重试' : '退出登录'}</span>
        </button>
      ) : null}
    </AnchoredPopover>;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="cds-rail-item cds-account-trigger"
        onClick={toggle}
        aria-label={`用户设置：${displayName}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`用户设置：${displayName}`}
      >
        <div className="cds-user-avatar">
          {user?.avatarUrl ? <img src={user.avatarUrl} alt="" /> : canLogout ? <span>{userInitials(user)}</span> : <UserRound />}
        </div>
        <span className="cds-rail-full">{displayName}</span>
        <span className="cds-rail-short">账号</span>
      </button>
      {menu}
    </>
  );
}

export function AppRail(props: RailNavProps): JSX.Element {
  return (
    <nav className="cds-rail" aria-label="主导航">
      {/* 品牌宝石 2026-07-05 起移入横贯全宽的 topbar 左端(用户反馈"logo 放在
          左侧导航总感觉不对"):rail 从 header 之下开始,只承载导航图标。 */}
      <RailNav {...props} />
    </nav>
  );
}

/*
 * MobileNavDrawer — phone-only slide-in navigation (≤767px). Replaces the
 * persistent desktop rail so the workspace gets the full screen width.
 * Opens from the TopBar hamburger; closes on backdrop tap, ESC, or nav.
 */
function MobileNavDrawer({
  open,
  onClose,
  ...nav
}: RailNavProps & { open: boolean; onClose: () => void }): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // 打开时把键盘焦点困在抽屉内,Tab 不会跑到背后被遮挡的工作区
  // (Bugbot #741「Modal overlays lack focus trap」)。
  useFocusTrap(open, rootRef);

  // 关闭态:除了 aria-hidden + translateX 移出屏幕,还把整个抽屉设为 inert ——
  // 同步写在 JSX 上(不走 useEffect),避免「渲染后到 effect 执行之间」那一帧里
  // 关闭的抽屉链接/按钮仍在 Tab 序中(Bugbot #741 Medium「inert applied too late」)。
  // inert 同时移除交互 + 焦点 + a11y 树;React 18 类型无 inert 声明,用 spread 兼容。
  const inertProps = open ? {} : ({ inert: '' } as Record<string, string>);

  return (
    <div ref={rootRef} {...inertProps} className={cn('cds-mobile-drawer md:hidden', open ? 'is-open' : null)} aria-hidden={!open}>
      <div className="cds-mobile-drawer-backdrop" onClick={onClose} />
      <nav className="cds-mobile-drawer-panel" aria-label="主导航">
        <div className="cds-mobile-drawer-head">
          <div className="cds-rail-brand !pb-0">
            <div className="cds-rail-avatar" aria-label="CDS">
              <NavigationMark drawerOpen={open} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="cds-rail-brand-title truncate">Cloud Dev Suite</div>
            </div>
          </div>
          <button
            type="button"
            className="cds-icon-button"
            onClick={onClose}
            aria-label="关闭导航"
          >
            <X />
          </button>
        </div>
        <RailNav {...nav} onNavigate={onClose} />
      </nav>
    </div>
  );
}

export interface TopBarProps {
  /** Breadcrumb / page label area, left-aligned. */
  left: ReactNode;
  /** Optional inline form area (Git URL paste, branch search, etc.) that
   *  the page wants persistently visible in the topbar. Sits between left
   *  and right slots; flexes to fill available space. Set `centerWide` to
   *  let it grow more aggressively on wide screens. */
  center?: ReactNode;
  centerWide?: boolean;
  /** Action buttons or stats, right-aligned. */
  right?: ReactNode;
  /** Compact primary CTA kept directly visible on narrow/mobile viewports beside the ⋮ action menu. */
  mobilePrimary?: ReactNode;
  actionsPending?: boolean;
}

/*
 * TopBar — sticky 56px header. Three opinionated slots:
 *   left   = breadcrumb (always visible)
 *   center = page-level inline form (Git URL paste / branch search) so the
 *            user can act without the page rendering a separate "hero" card.
 *   right  = action buttons.
 */
export function TopBar({ left, center, right, mobilePrimary, centerWide = false, actionsPending = false }: TopBarProps): JSX.Element {
  const { openNav } = useContext(MobileNavContext);
  const [actionsOpen, setActionsOpen] = useState(false);
  const sheetRef = useRef<HTMLDivElement>(null);
  const kebabRef = useRef<HTMLButtonElement>(null);
  // sheet 通过 portal 挂到 <body>(见下),所以用固定坐标定位到 ⋮ 按钮下方。
  // 菜单放在 portal 中，避免顶栏的层叠上下文限制浮层。
  const sheetPosition = useAnchoredPosition({ open: actionsOpen, anchorRef: kebabRef, panelRef: sheetRef, widthRem: 18, align: 'end' });
  const toggleSheet = (): void => setActionsOpen(value => !value);
  // 菜单里的动作把页面切走（含同一路由换视图）后就收起，否则遮罩会盖住刚打开的内容。
  const { pathname, search } = useLocation();
  useEffect(() => setActionsOpen(false), [pathname, search]);
  // ⋮ 动作 sheet 打开:锁背景滚动(否则触屏下背景仍可滚)+ 焦点陷阱(下方 useFocusTrap)。
  useEffect(() => {
    if (!actionsOpen) return undefined;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    // 窗口变宽时更多按钮可能隐藏，随之收起操作面板和遮罩。
    const closeHiddenActions = (): void => {
      if (kebabRef.current?.getClientRects().length === 0) setActionsOpen(false);
    };
    window.addEventListener('resize', closeHiddenActions);
    return () => {
      window.removeEventListener('resize', closeHiddenActions);
      document.body.style.overflow = prev;
    };
  }, [actionsOpen]);
  useFocusTrap(actionsOpen, sheetRef);
  // ⋮ sheet 的键盘可关闭:焦点被困在 sheet 内时,必须能用 Esc 退出(与抽屉一致),
  // 否则键盘用户只能在菜单里打转(Bugbot #741 Medium「Sheet lacks keyboard dismiss」)。
  useEffect(() => {
    if (!actionsOpen) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setActionsOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actionsOpen]);
  return (
    <header className="cds-topbar">
      {/* 桌面标志与侧栏共轴，手机在抽屉中显示同一标志。 */}
      <Link
        to="/project-list"
        className="cds-topbar-brand"
        aria-label="CDS 项目列表"
        title="Cloud Dev Suite"
        onMouseEnter={preloadProjectListPage}
        onFocus={preloadProjectListPage}
      >
        <NavigationMark />
      </Link>
      {/* Hamburger — phone only. Opens the slide-in nav drawer. */}
      <button
        type="button"
        className="cds-topbar-burger cds-icon-button md:hidden"
        onClick={openNav}
        aria-label="打开导航菜单"
      >
        <Menu />
      </button>
      <div className="cds-topbar-lead flex min-w-0 flex-1 items-center gap-3 md:flex-initial">
        <div className="cds-topbar-left flex min-w-0 shrink items-center gap-3">{left}</div>
      </div>
      {/* center(分支搜索 / Git URL 快建)单实例 + 纯 CSS 重定位:桌面行内居中扩展,
          手机端 order 靠后 + w-full,配合 header flex-wrap 落到 app-bar 第二行整宽。
          单 DOM 节点跨断点不卸载重挂(Bugbot #741 Low「Resize remounts」),
          也不双份挂载(避免分支搜索 ref/dropdown 状态被破坏)。 */}
      {center ? (
        <div className={`cds-topbar-center order-1 w-full min-w-0 md:order-none md:w-auto md:min-w-40 md:flex-1 ${centerWide ? 'md:max-w-none' : 'md:max-w-[40rem]'}`}>
          {center}
        </div>
      ) : null}
      {/* 全局入口和页面动作共用右侧空间。没有页面动作的顶栏也保持靠右。 */}
      <div className="cds-topbar-trailing ml-auto flex shrink-0 items-center gap-2 md:gap-3">
        {right ? <div className="cds-topbar-actions hidden items-center gap-2 xl:flex">{right}</div> : null}
        {mobilePrimary ? <div className="cds-topbar-mobile-primary flex items-center xl:hidden">{mobilePrimary}</div> : null}
        {right ? (
          <div className="xl:hidden">
            <button
              ref={kebabRef}
              type="button"
              className="cds-icon-button"
              onClick={actionsPending ? undefined : toggleSheet}
              aria-label="更多操作"
              aria-expanded={actionsOpen}
              aria-disabled={actionsPending || undefined}
            >
              <MoreVertical />
            </button>
            {/* portal 避开顶栏的 backdrop-filter，允许遮罩盖住视口和面板打开二级菜单。 */}
            {actionsOpen
              ? createPortal(
                  <>
                    <div className="cds-topbar-sheet-backdrop" onClick={() => setActionsOpen(false)} />
                    <div
                      ref={sheetRef}
                      className="cds-topbar-sheet"
                      role="menu"
                      style={sheetPosition}
                    >
                      {right}
                    </div>
                  </>,
                  document.body,
                )
              : null}
          </div>
        ) : null}
      </div>
    </header>
  );
}

export interface CrumbItem {
  label: string;
  href?: string;
  /** 同一路由内的上级（如报告所在的文件夹）没有独立地址，点击由页面自己回到那一层。 */
  onSelect?: () => void;
  /** 层级深时手机放不下，中间几级让位给首尾两级。 */
  desktopOnly?: boolean;
  /**
   * Optional inline dropdown attached AFTER the label (Week 4.8 Round 4d).
   * Used for the "项目" segment so users can switch projects in 1 click
   * instead of having to go back to /project-list. Render is up to the
   * caller — Crumb just renders it next to the label.
   */
  dropdown?: ReactNode;
}

export interface CrumbProps {
  items: Array<CrumbItem>;
}

/*
 * Crumb — minimal breadcrumb for the topbar. Last item is highlighted as
 * active. No icons, no chips — keep it boring so primary actions stand out.
 * Items can attach a small dropdown via the `dropdown` slot for in-place
 * navigation (eg. project switcher).
 */
export function Crumb({ items }: CrumbProps): JSX.Element {
  return (
    <nav className="cds-crumb min-w-0" aria-label="面包屑">
      {items.map((item, idx) => {
        const isLast = idx === items.length - 1;
        const className = cn('truncate', isLast && !item.onSelect ? 'cds-crumb-active' : 'transition-colors hover:text-foreground');
        return (
          <span
            key={`${item.label}-${idx}`}
            data-root={(idx === 0 && item.label === 'CDS') || undefined}
            aria-current={isLast ? 'page' : undefined}
            className={cn('min-w-0 items-center', item.desktopOnly ? 'hidden md:inline-flex' : 'inline-flex')}
          >
            {item.label ? (
              item.onSelect ? (
                <button type="button" className={className} onClick={item.onSelect}>{item.label}</button>
              ) : item.href && !isLast ? (
                item.href.startsWith('/') && !item.href.startsWith('//') ? <Link to={item.href} className={className}>
                  {item.label}
                </Link> : <a href={item.href} className={className}>
                  {item.label}
                </a>
              ) : (
                <span className={className}>{item.label}</span>
              )
            ) : null}
            {item.dropdown ?? null}
            {isLast ? null : <span aria-hidden className="cds-crumb-divider" />}
          </span>
        );
      })}
    </nav>
  );
}

export interface WorkspaceProps {
  /** 1440px 上限：高密度运营台面。 */
  wide?: boolean;
  /**
   * 去掉上限，吃满整列宽度。**网格/台面类页面用这个**（项目列表、分支列表、
   * 发布中心、发布控制台）——卡片网格在宽屏被压在中间一条 1240 里，右侧留出
   * 两条死白，是用户反复指出的「又窄又有空白」。
   *
   * 阅读/表单类页面**不要**用：2500px 宽的一行表单读起来很痛苦，它们保持
   * standard/wide 的行宽上限。
   *
   * fluid 优先于 wide（两个都传时以 fluid 为准）。
   */
  fluid?: boolean;
  className?: string;
  children: ReactNode;
}

/*
 * Workspace — centered column inside <main>. Pages should render their content
 * inside this so that all pages share the same horizontal cap.
 *
 * **档位由这里的 props 决定，不许再用 className 在 CSS 里偷偷改写。**
 * 历史上 `.cds-workspace-project-list` 把页面声明的 wide 压回 1240、
 * `.cds-branch-list-workspace` 把 wide 放开成无上限——两个页面都写了 `wide`，
 * 两个都没拿到 wide，而 TSX 上看不出任何异常（predicate-and-wiring-discipline
 * 形状 6：判据读的值不是真正生效的那个值）。
 */
export function Workspace({ wide = false, fluid = false, className, children }: WorkspaceProps): JSX.Element {
  return (
    <div
      className={cn(
        'cds-workspace',
        fluid ? 'cds-workspace--fluid' : wide ? 'cds-workspace-wide' : null,
        className,
      )}
    >
      {children}
      <ListLoadingFeedback />
    </div>
  );
}
