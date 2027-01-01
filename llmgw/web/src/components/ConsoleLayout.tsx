import { useDismissableMenus } from '@/lib/useDismissableMenus';
import { readSidebarCollapsed, saveSidebarCollapsed } from '@/lib/sidebarPreference';
import { finishEntryArrival } from '@/components/entry/entryArrival';
import { GatewaySoundToggle } from '@/components/entry/GatewaySoundToggle';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  Activity, BookOpen, Bug, Building2, ChevronDown, CircleDollarSign, FileClock, Layers3,
  Check, ExternalLink, KeyRound, LayoutDashboard, LogOut, Menu, MessageSquare, Moon, Search, Server, Settings, SlidersHorizontal,
  ShieldCheck, Sun, Tags, UserRound, X, PanelLeftClose, PanelLeftOpen,
} from 'lucide-react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { buildLogRequestHref } from '@/lib/logNavigation';
import { OPEN_BUG_REPORT_EVENT } from '@/components/BugReportDialog';
import { shortcutHint } from '@/components/BugReportCore';
import { getAvailableTenants, setSession, switchTenant } from '@/lib/api';
import type { AvailableTenant } from '@/lib/types';
import { useAuth } from '@/lib/auth';
import { EntrySpend } from './CalendarSpend';
import { canAccessPage, canUseCapability, type ConsolePage } from '@/lib/access';
import { useThemePreference } from '@/lib/theme';
import { canOpenTutorials, resolveMapHomeHref, resolveTutorialHref, usePlatformMapHome } from '@/lib/mapNavigation';
import { MobileTabBar } from '@/components/a3/MobileTabBar';
import '@/components/a3/mobile-shell.css';

function resolveMobilePageTitle(pathname: string, search: string): string {
  if (pathname === '/') return '概览';
  if (pathname === '/quickstart') return new URLSearchParams(search).get('mode') === 'mcp' ? 'MCP 操作台' : '对话接入';
  if (pathname === '/logs/trace') return '调用链排查';
  if (pathname === '/logs' || pathname.startsWith('/logs/')) return '请求记录';
  if (/^\/app-callers\/[^/]+\/prompt-policy(?:\/|$)/.test(pathname)) return '提示词策略';
  if (pathname === '/app-callers' || pathname.startsWith('/app-callers/')) return '调用方';
  if (pathname === '/logical-models') return '公开模型';
  if (pathname === '/models' || pathname.startsWith('/models/')) return '上游模型';
  if (pathname === '/exchanges') return '转接上游';
  if (pathname === '/platforms' || pathname.startsWith('/platforms/')) {
    const view = new URLSearchParams(search).get('view');
    if (view === 'exchange') return '转接上游';
    if (view === 'catalog') return '模型名录';
    if (view === 'imagegen') return '生图契约';
    return '上游';
  }
  if (pathname === '/service-keys') return '接入密钥';
  if (pathname === '/learn') return '学习中心';
  if (pathname === '/organization') return '团队与成员';
  if (pathname === '/usage') return '预算与用量';
  if (pathname === '/audits') return '操作审计';
  if (pathname === '/governance') return '防中断检查';
  if (pathname === '/gateway-settings') return '服务网关设置';
  if (pathname === '/settings') return '提醒与费用校准';
  if (pathname === '/account') return '账号与安全';
  return 'LLM Gateway';
}

/** also：同属这一入口的其他路由（例如「上游」下的上游模型 /models、转接上游 /exchanges），在这些页面同样高亮该入口 */
type NavItem = { to: string; label: string; icon: ReactNode; page: ConsolePage; end?: boolean; also?: string[] };
type NavGroup = { label: string; items: NavItem[] };

const NAV_GROUPS: NavGroup[] = [
  { label: '工作区', items: [
    { to: '/quickstart', label: '对话', icon: <MessageSquare size={16} />, page: 'quickstart' },
    { to: '/', label: '概览', icon: <LayoutDashboard size={16} />, page: 'home', end: true },
    { to: '/logs', label: '请求记录', icon: <Activity size={16} />, page: 'logs' },
    { to: '/app-callers', label: '调用方', icon: <Tags size={16} />, page: 'appCallers' },
  ] },
  // 路由这一组曾经是五条平级入口（模型白名单 / 模型池 / Provider / 模型 / Exchange），
  // 而它们回答的其实只有两个问题：**调用方能点名什么**（模型）、**东西从哪来**（上游）。
  // 模型池与模型白名单同构，2026-09-15 断流后整个退场（页面与写入端点都已删除）；
  // 物理模型属于上游、在上游详情里展开看；Exchange 是上游的一种、收进上游页的第二段。
  // 旧地址仍然可达（/pools 重定向到 /logical-models），只是不再占导航。
  { label: '路由', items: [
    { to: '/logical-models', label: '公开模型', icon: <Layers3 size={16} />, page: 'routeConfig' },
    { to: '/platforms', label: '上游', icon: <Server size={16} />, page: 'routeConfig', also: ['/models', '/exchanges'] },
  ] },
  { label: '开发者', items: [
    { to: '/service-keys', label: '接入密钥', icon: <KeyRound size={16} />, page: 'serviceKeys' },
    { to: '/learn', label: '学习中心', icon: <BookOpen size={16} />, page: 'learn' },
  ] },
  { label: '组织', items: [
    { to: '/organization', label: '团队与成员', icon: <Building2 size={16} />, page: 'organization' },
  ] },
  { label: '治理', items: [
    { to: '/usage', label: '预算与用量', icon: <CircleDollarSign size={16} />, page: 'usage' },
    { to: '/audits', label: '审计', icon: <FileClock size={16} />, page: 'audits' },
    { to: '/governance', label: '防中断检查', icon: <ShieldCheck size={16} />, page: 'governance' },
  ] },
  { label: '设置', items: [
    // 服务网关设置排在提醒与费用校准之前：它管的是「网关自己怎么调模型」，
    // 比个人偏好更常被找（401 类问题的唯一自救入口就在这一页）。
    { to: '/gateway-settings', label: '服务网关设置', icon: <SlidersHorizontal size={16} />, page: 'gatewaySettings' },
    { to: '/settings', label: '提醒与费用校准', icon: <Settings size={16} />, page: 'settings' },
  ] },
];

export function ConsoleLayout() {
  const { user, tenant, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const menuRoot = useDismissableMenus(location.key);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readSidebarCollapsed);
  const isQuickstart = location.pathname === '/quickstart' && new URLSearchParams(location.search).get('mode') !== 'mcp';
  const toggleSidebar = () => setSidebarCollapsed(previous => { const next = !previous; saveSidebarCollapsed(next); return next; });
  useEffect(() => { if (!isQuickstart) finishEntryArrival(); }, [isQuickstart]);
  const headerRef = useRef<HTMLElement>(null);
  const previousLocation = useRef(location);
  useEffect(() => {
    if (previousLocation.current === location) return;
    previousLocation.current = location;
    const header = headerRef.current;
    const menus = [...(header?.querySelectorAll<HTMLDetailsElement>('details[open]') ?? [])];
    const ownedFocus = menus.some(menu => menu.contains(document.activeElement));
    menus.forEach(menu => { menu.open = false; });
    if (ownedFocus) {
      const shell = header?.parentElement;
      const target = shell?.querySelector<HTMLElement>('main h1') ?? shell?.querySelector<HTMLElement>('main');
      if (target) { if (!target.hasAttribute('tabindex')) target.tabIndex = -1; target.focus({ preventScroll: true }); }
    }
  }, [location]);
  const [narrow, setNarrow] = useState(() => window.matchMedia?.('(max-width: 860px)').matches ?? false);
  const sidebarRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const media = window.matchMedia?.('(max-width: 860px)');
    if (!media) return;
    const changed = () => { setNarrow(media.matches); if (!media.matches) setMobileOpen(false); };
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, []);
  useEffect(() => { if (sidebarRef.current) sidebarRef.current.inert = narrow && !mobileOpen; }, [narrow, mobileOpen]);
  useEffect(() => {
    if (!narrow || !mobileOpen) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const sidebar = sidebarRef.current;
    sidebar?.querySelector<HTMLElement>('button, a[href]')?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setMobileOpen(false); return; }
      if (event.key !== 'Tab' || !sidebar) return;
      const controls = [...sidebar.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex="0"]')].filter(item => item.getClientRects().length > 0);
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', keydown);
    return () => { document.removeEventListener('keydown', keydown); if (previous?.isConnected) previous.focus(); };
  }, [narrow, mobileOpen]);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [tenants, setTenants] = useState<AvailableTenant[]>([]);
  const [switching, setSwitching] = useState(false);
  const { resolved: theme, setPreference: setTheme } = useThemePreference();
  const who = user?.displayName || user?.username || '已登录';
  const navGroups = NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => canAccessPage(tenant, item.page)),
  })).filter((group) => group.items.length > 0);
  const canSearchRequests = canUseCapability(tenant?.role, 'logsRead');
  // 判定与拼接都收在 lib/mapNavigation —— 页面里的 TutorialLink 走同一份实现，
  // 不再各拼各的（否则改一处漏一处）。
  // 订阅平台下发的 MAP 主入口：healthz 通常在首屏之后才回来，不订阅就一直用兜底算出的 href。
  usePlatformMapHome();
  const canOpenMapTutorials = canOpenTutorials(user, tenant);
  const mapTutorialHref = resolveTutorialHref(location.pathname);
  const bugShortcutHint = shortcutHint(typeof navigator === 'undefined' ? undefined : navigator.userAgent);

  useEffect(() => {
    getAvailableTenants().then((res) => {
      if (res.success) setTenants(res.data ?? []);
    });
  }, []);

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    const query = search.trim();
    if (!query) return;
    navigate(buildLogRequestHref(query));
    setMobileOpen(false);
    setMobileSearchOpen(false);
  }

  async function changeTenant(tenantId: string) {
    if (!tenantId || tenantId === tenant?.id || switching) return;
    setSwitching(true);
    const res = await switchTenant(tenantId);
    if (res.success) {
      setSession(res.data);
      window.location.reload();
      return;
    }
    setSwitching(false);
  }

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
  }

  function renderTenantSwitcher(className: string) {
    return (
      <details className={`lg-tenant-switcher ${className}`}>
        <summary aria-label="切换组织" aria-busy={switching}>
          <Building2 size={14} />
          <span><small>组织</small><strong>{tenant?.name ?? tenants.find((item) => item.current)?.name ?? '当前组织'}</strong></span>
          <ChevronDown size={13} />
        </summary>
        <div className="lg-tenant-popover">
          <header><strong>组织</strong><span>隔离成员、密钥、路由、预算与日志</span></header>
          <div role="menu" aria-label="可用组织">
            {(tenants.length > 0 ? tenants : [{
              id: tenant?.id ?? '',
              name: tenant?.name ?? '当前组织',
              slug: '',
              role: tenant?.role ?? 'member',
              current: true,
            }]).map((item) => {
              const selected = item.id === tenant?.id || item.current;
              return (
                <button key={item.id || item.name} type="button" role="menuitemradio" aria-checked={selected} disabled={switching} onClick={() => void changeTenant(item.id)}>
                  <span><strong>{item.name}</strong><small>{item.role}</small></span>
                  {selected ? <Check size={15} /> : null}
                </button>
              );
            })}
          </div>
          <NavLink to="/organization" onClick={() => setMobileOpen(false)}><Building2 size={14} /><span>管理团队与成员</span></NavLink>
        </div>
      </details>
    );
  }

  return (
    <div ref={menuRoot} data-cds-portal-login="map.gateway.cds" className={`lg-console-shell${isQuickstart ? ' is-entry-workspace' : ''}${sidebarCollapsed ? ' has-collapsed-sidebar' : ''}`}>
      <header ref={headerRef} className="lg-console-header entry-shell-chrome">
        <div className="lg-console-brand">
          <button className="lg-mobile-menu-button" type="button" aria-label="打开导航" aria-expanded={mobileOpen} onClick={() => setMobileOpen(true)}><Menu size={18} /></button>
          <span className="lg-brand-mark"><Activity size={17} /></span>
          <span className={narrow ? 'lg-mobile-page-title' : 'lg-brand-text-desktop'}>
            {narrow ? resolveMobilePageTitle(location.pathname, location.search) : 'LLM Gateway'}
          </span>
        </div>

        {isQuickstart && canAccessPage(tenant, 'home') && (
          <EntrySpend key={JSON.stringify([tenant?.id, tenant?.role, user?.username])} />
        )}
        {!isQuickstart && renderTenantSwitcher('lg-desktop-tenant-switcher')}

        {!isQuickstart && (canSearchRequests ? <form className="lg-global-search" role="search" onSubmit={submitSearch}>
          <Search size={15} />
          <input aria-label="按 requestId 搜索" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="按 requestId 定位请求" />
          <kbd>Enter</kbd>
          <button type="submit" aria-label="搜索请求"><Search size={14} /></button>
        </form> : <div className="lg-global-search" aria-label="当前角色不提供请求搜索"><Search size={15} /><span style={{ color: 'var(--text-muted)', fontSize: 'var(--fs-caption)' }}>当前角色仅查看用量</span></div>)}

        <div className="lg-header-actions">
          {!isQuickstart && canSearchRequests ? (
            <button
              className="lg-mobile-search-button"
              type="button"
              aria-label={mobileSearchOpen ? '关闭请求搜索' : '搜索请求'}
              aria-expanded={mobileSearchOpen}
              onClick={() => setMobileSearchOpen((open) => !open)}
            >
              {mobileSearchOpen ? <X size={18} /> : <Search size={18} />}
            </button>
          ) : null}
          {!isQuickstart && canOpenMapTutorials ? <a className="lg-header-link" href={mapTutorialHref} title="相关教程" aria-label="相关教程"><BookOpen size={15} /><span>相关教程</span><ExternalLink size={12} /></a> : null}
          {!isQuickstart && <NavLink className="lg-header-link" to="/learn" title="文档" aria-label="文档"><BookOpen size={15} /><span>文档</span></NavLink>}
          {isQuickstart && <GatewaySoundToggle />}
          <details className="lg-user-menu">
            <summary aria-label="打开用户菜单"><span>{who.slice(0, 1).toUpperCase()}</span><strong>{who}</strong><ChevronDown size={13} /></summary>
            <div className="lg-user-popover">
              <div><strong>{who}</strong><small>{tenant?.name ?? '当前租户'} · {tenant?.role ?? 'member'}</small></div>
              {isQuickstart && <details className="gateway-account-organizations">
                <summary aria-label="切换组织" aria-busy={switching}>
                  <Building2 size={16} /><span>{tenant?.name ?? '当前组织'}</span><ChevronDown size={14} />
                </summary>
                <div className="gateway-account-organization-list" role="menu" aria-label="可用组织">
                  {(tenants.length ? tenants : [{ id: tenant?.id ?? '', name: tenant?.name ?? '当前组织', role: tenant?.role ?? 'member', current: true }]).map(item => (
                    <button key={item.id || item.name} type="button" role="menuitemradio" aria-checked={item.id === tenant?.id || item.current} disabled={switching} onClick={() => void changeTenant(item.id)}>
                      <span><strong>{item.name}</strong><small>{item.role}</small></span>
                      {item.id === tenant?.id || item.current ? <Check size={15} /> : null}
                    </button>
                  ))}
                  <NavLink to="/organization"><Building2 size={15} /><span>管理团队与成员</span></NavLink>
                </div>
              </details>}
              {canOpenMapTutorials ? (
                <a href={mapTutorialHref}>
                  <BookOpen size={15} />相关教程<ExternalLink className="lg-user-menu-end-icon" size={14} />
                </a>
              ) : null}
              {user?.identityProvider === 'map' ? (
                <button type="button" onClick={() => window.location.assign(resolveMapHomeHref())}>
                  <Activity size={15} />返回 MAP<ExternalLink className="lg-user-menu-end-icon" size={14} />
                </button>
              ) : null}
              {/* 断头修复：此前菜单里没有任何入口能设置网关口令，一键登录进来的人
                  既不知道自己的登录名，也无处改密。这一项对所有角色常驻。 */}
              <NavLink to="/account"><UserRound size={15} />账号与安全</NavLink>
              <button type="button" onClick={toggleTheme}>{theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}{theme === 'dark' ? '切换浅色' : '切换深色'}</button>
              <button type="button" onClick={logout}><LogOut size={15} />退出登录</button>
            </div>
          </details>
        </div>
        {canSearchRequests && mobileSearchOpen ? (
          <form className="lg-mobile-search-panel" role="search" onSubmit={submitSearch}>
            <Search size={17} />
            <input
              aria-label="按 requestId 搜索"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="输入 requestId 定位请求"
              autoFocus
            />
            <button type="submit">查找</button>
            <button
              type="button"
              className="lg-mobile-search-button"
              aria-label="关闭请求搜索"
              onClick={() => setMobileSearchOpen(false)}
            >
              <X size={18} />
            </button>
          </form>
        ) : null}
      </header>

      <div className="lg-console-body">
        {mobileOpen ? <button className="lg-sidebar-backdrop" type="button" aria-label="关闭导航" onClick={() => setMobileOpen(false)} /> : null}
        <aside className={`lg-console-sidebar entry-shell-chrome${mobileOpen ? ' is-open' : ''}`} ref={sidebarRef} aria-label="主导航" aria-hidden={narrow && !mobileOpen ? true : undefined}>
          <div className="lg-sidebar-desktop-heading">
            {!sidebarCollapsed && <span>工作空间</span>}
            <button type="button" aria-label={sidebarCollapsed ? '展开菜单' : '收起菜单'} title={sidebarCollapsed ? '展开菜单' : '收起菜单'} aria-expanded={!sidebarCollapsed} onClick={toggleSidebar}>
              {sidebarCollapsed ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}
            </button>
          </div>
          <div className="lg-sidebar-mobile-heading"><span>导航</span><button type="button" aria-label="关闭导航" onClick={() => setMobileOpen(false)}><X size={18} /></button></div>
          {renderTenantSwitcher('lg-mobile-tenant-switcher')}
          <nav>
            {navGroups.map((group) => (
              <div className="lg-nav-group" key={group.label}>
                <div className="lg-nav-group-label">{group.label}</div>
                {group.items.map((item) => (
                  <NavLink key={`${group.label}:${item.to}:${item.label}`} to={item.to} end={item.end} aria-label={item.label} title={sidebarCollapsed ? item.label : undefined} onClick={() => setMobileOpen(false)} className={({ isActive }) => isActive || item.also?.some((path) => location.pathname === path || location.pathname.startsWith(`${path}/`)) ? 'is-active' : undefined}>
                    {item.icon}<span>{item.label}</span>
                  </NavLink>
                ))}
              </div>
            ))}
          </nav>
          {/* 提交缺陷是全局动作，位置在导航壳里而不是浮在内容之上。
              此前它是右下角 position:fixed 的 FAB，会盖住页面底部那一行按钮，
              于是 .lg-console-content 被迫给它常留 72px 净空——「浮层」反而
              在每一页占掉一条横带。移进这里之后那条净空已删除。 */}
          <div className="lg-sidebar-footer">
            <button
              type="button"
              aria-label={`提交缺陷，快捷键 ${bugShortcutHint}`}
              onClick={() => {
                setMobileOpen(false);
                window.dispatchEvent(new Event(OPEN_BUG_REPORT_EVENT));
              }}
            >
              <Bug size={16} /><span>提交缺陷</span><kbd>{bugShortcutHint}</kbd>
            </button>
          </div>
        </aside>
        <main className={`lg-console-content${isQuickstart ? ' is-quickstart' : ''}`}><Outlet /></main>
      </div>
      <MobileTabBar
        tenant={tenant}
        tenants={tenants}
        switchingTenant={switching}
        theme={theme}
        onSwitchTenant={(tenantId) => void changeTenant(tenantId)}
        onToggleTheme={toggleTheme}
        onLogout={logout}
      />
    </div>
  );
}
