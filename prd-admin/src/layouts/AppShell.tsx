import { useShallow } from 'zustand/react/shallow';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  LayoutDashboard,
  Users,
  Cpu,
  LogOut,
  Users2,
  ScrollText,
  FlaskConical,
  MessagesSquare,
  Database,
  FileText,
  Wand2,
  Image,
  PenLine,
  Plug,
  UserCog,
  Settings,
  Bell,
  BellOff,
  Bug,
  Zap,
  Crown,
  Sparkles,
  Workflow,
  Swords,
  Menu,
  Globe,
  Smartphone,
  FolderOpen,
  FolderHeart,
  Library,
  Sparkle,
  Server,
  Store,
  Wrench,
  UserCircle,
  HardDrive,
  Home,
  BarChart3,
  Droplets,
  ExternalLink,
  GraduationCap,
  Megaphone,
  type LucideIcon,
} from 'lucide-react';
import * as LucideIcons from 'lucide-react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '@/lib/cn';
import { PA_SECRETARY_ICON, PaSecretary } from '@/lib/paSecretaryIconRegistry';
import { glassPanel, glassSidebar, glassMobileHeader } from '@/lib/glassStyles';
import { useAuthStore } from '@/stores/authStore';
import { useAgentSwitcherStore } from '@/stores/agentSwitcherStore';
import { useThemeStore } from '@/stores/themeStore';
import { useLayoutStore } from '@/stores/layoutStore';
import { useNavOrderStore, NAV_DIVIDER_KEY } from '@/stores/navOrderStore';
import { getLauncherCatalog } from '@/lib/launcherCatalog';
import { resolveMobileDrawerUtilities } from '@/lib/mobileDrawerUtilities';
import { getShortLabel } from '@/lib/shortLabel';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { SystemDialogHost } from '@/components/ui/SystemDialogHost';
import { PrivateSourceConfirmHost } from '@/components/web-hosting/PrivateSourceConfirmHost';
import { InlinePageLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { AvatarEditDialog } from '@/components/ui/AvatarEditDialog';
import { Dialog } from '@/components/ui/Dialog';
import { MobileDrawer } from '@/components/ui/MobileDrawer';
import { MobileTabBar } from '@/components/ui/MobileTabBar';
import { useMobileThemeStore, useResolvedThemeMode, type MobileThemeMode } from '@/stores/mobileThemeStore';
import { THEME_MODE_OPTIONS } from '@/lib/themeModeRegistry';
import { useReaderChromeStore } from '@/stores/readerChromeStore';
import { MobileSafeBoundary } from '@/components/MobileSafeBoundary';
import { MobileCompatGate } from '@/components/MobileCompatGate';
import { resolveAvatarUrl } from '@/lib/avatar';
import { isMenuKeyboardActivation, resolveAccountAvatarAction } from './accountAvatarAction';
import { UserAvatar } from '@/components/ui/UserAvatar';
import { AvatarProgressRing } from '@/components/daily-tips/AvatarProgressRing';
import { LearningCenterMenuHint } from '@/components/daily-tips/LearningCenterTeaser';
import {
  ACCOUNT_MENU_ROW_CLASS,
  ACCOUNT_MENU_ROW_TOUCH_CLASS,
  ACCOUNT_MENU_SEPARATOR_STYLE,
  AccountMenuCount,
  AccountMenuHint,
  AccountMenuRowBody,
  AccountMenuSectionLabel,
} from '@/components/nav/AccountMenuRow';
import { createLlmGatewaySsoTicket, getAdminNotifications, uploadMyAvatar } from '@/services';
import type { AdminNotificationItem } from '@/services/contracts/notifications';
import { SegmentPills } from '@/components/design/SegmentPills';
import { NotificationList } from '@/components/notifications/NotificationList';
import { NotificationToast } from '@/components/notifications/NotificationToast';
import { useNotificationActions } from '@/components/notifications/useNotificationActions';
import { finishEntryArrival, useEntryArrival } from '@/components/effects/entryArrival';
import { useNotificationToast } from '@/components/notifications/useNotificationToast';
import { needsAttention, notificationToastKey } from '@/lib/notificationPresentation';
import { isEscalationNotification } from '@/lib/notificationTypeRegistry';
import { GlobalDefectSubmitDialog, DefectSubmitButton } from '@/components/ui/GlobalDefectSubmitDialog';
import { useGlobalDefectStore } from '@/stores/globalDefectStore';
import { NotificationSubscriptionsPanel } from '@/components/notifications/NotificationSubscriptionsPanel';
import { ChangelogBell } from '@/components/changelog/ChangelogBell';
import { useChangelogStore, selectUnreadCount } from '@/stores/changelogStore';
import { getSidebarMenuItems, SIDEBAR_HIDDEN_APPKEYS } from '@/lib/adminMenuCatalog';
import { resolveLlmGatewaySso } from '@/lib/llmGatewaySso';
import { canOpenLlmGateway } from '@/lib/llmGatewayAccess';
import { resolveAdminIdentityLabel } from '@/lib/adminIdentityLabel';
import { toast } from '@/lib/toast';
import { MapBrandMark } from '@/components/ui/MapBrandMark';
import { applyDocumentThemeMode, transitionThemeMode } from '@/lib/themeTransition';

type NavItem = { key: string; appKey: string; label: string; shortLabel: string; icon: React.ReactNode; description?: string; group?: string | null };

/** 左侧导航的一行：图标在上、短名在下。首页和其余导航共用，选中只用一块浅底，不描边 */
function RailItem({ label, title, icon, active, onClick }: { label: string; title: string; icon: React.ReactNode; active: boolean; onClick: () => void }) {
  return (
    <button type="button" className="rail-item" onClick={onClick} title={title} aria-current={active ? 'page' : undefined}>
      <span className="rail-item-icon">{icon}</span>
      {label}
    </button>
  );
}

/** 侧边栏分组定义 */
const NAV_GROUPS: { key: string; label: string }[] = [
  { key: 'tools', label: '效率工具' },
  { key: 'personal', label: '个人空间' },
  { key: 'admin', label: '系统管理' },
];


// 图标映射：后端下发的图标名称 → Lucide 图标组件
const iconMap: Record<string, LucideIcon> = {
  LayoutDashboard,
  Users,
  Users2,
  Cpu,
  FileText,
  MessagesSquare,
  Wand2,
  PenLine,
  Image,
  ScrollText,
  Database,
  Plug,
  UserCog,
  FlaskConical,
  Zap,
  Bug,
  Crown,
  Sparkles,
  Workflow,
  Swords,
  Globe,
  Smartphone,
  FolderOpen,
  FolderHeart,
  Library,
  Sparkle,
  Server,
  Store,
  Settings,
  Wrench,
  UserCircle,
  HardDrive,
  Home,
  BarChart3,
  [PA_SECRETARY_ICON]: PaSecretary,
};

export default function AppShell() {
  const entryActive = useEntryArrival();
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    if (!['/', '/agent-launcher'].includes(location.pathname)) finishEntryArrival();
  }, [location.pathname]);
  const logout = useAuthStore((s) => s.logout);
  const user = useAuthStore((s) => s.user);
  const patchUser = useAuthStore((s) => s.patchUser);
  const menuCatalog = useAuthStore((s) => s.menuCatalog);
  const menuCatalogLoaded = useAuthStore((s) => s.menuCatalogLoaded);
  const permissions = useAuthStore((s) => s.permissions);
  const isRoot = useAuthStore((s) => s.isRoot);
  const hasLlmGatewayAccess = canOpenLlmGateway(permissions, isRoot);
  const canAiEditAvatar = isRoot || permissions.includes('super') || permissions.includes('visual-agent.use');
  const collapsed = useLayoutStore((s) => s.navCollapsed);
  const fullBleedMain = useLayoutStore((s) => s.fullBleedMain);
  const edgeToEdgeMain = useLayoutStore((s) => s.edgeToEdgeMain);
  const mobileDrawerOpen = useLayoutStore((s) => s.mobileDrawerOpen);
  const setMobileDrawerOpen = useLayoutStore((s) => s.setMobileDrawerOpen);
  const { isMobile } = useBreakpoint();
  const mobileThemeMode = useMobileThemeStore((st) => st.mode);
  const setThemeMode = useMobileThemeStore((st) => st.setMode);
  // 解析后的明暗（'system' 已展开）。订阅系统深浅变化这件事收在 hook 里，
  // 壳层不再自己写一份 matchMedia 监听 —— 两份实现迟早漂移。
  const resolvedThemeMode = useResolvedThemeMode();
  // 壳层是否"持有"过 data-theme:只有自己设过的才负责清,避免动到
  // 仍保留纸面身份的独立页面主题。
  const ownsThemeRef = useRef(false);

  // 全局明暗偏好（2026-07-17 升级：从移动端专属扩展到全站，桌面同样生效）:
  // 暗色默认、可切换（首页移动端右上角 / 设置 → 皮肤设置「外观」共用同一 store）,
  // 壳层统一落 <html data-theme>。deps 带 pathname:自管主题的页面卸载清属性后,
  // 导航到普通页由这里重申。自管主题路由(独立纸面身份,页面自己 set/remove data-theme)
  // 壳层不插手,否则父 effect 晚于子 effect 运行,会把页面刚设好的主题清掉。
  // resolvedThemeMode 必须在 deps 里：偏好是 'system' 时 mobileThemeMode 不变、
  // 只有它会跟着系统深浅翻面 —— 少了它，选「随系统」后系统切换不会重新落 DOM。
  useEffect(() => {
    if (!applyDocumentThemeMode(mobileThemeMode, location.pathname)) {
      // 属性所有权移交给页面:壳层卸载也不清理,避免误清页面自管的主题(Codex P2 二轮)。
      // 离开该路由回普通页时,下方 set/remove 会重新接管所有权。
      ownsThemeRef.current = false;
      return;
    }
    ownsThemeRef.current = true;
  }, [mobileThemeMode, resolvedThemeMode, location.pathname]);

  const handleThemeModeSelect = useCallback((next: MobileThemeMode, event: React.MouseEvent<HTMLElement>) => {
    if (next === mobileThemeMode) return;
    transitionThemeMode({
      mode: next,
      pathname: location.pathname,
      origin: event,
      commit: setThemeMode,
    });
  }, [location.pathname, mobileThemeMode, setThemeMode]);

  // 壳层卸载(登出回登录页):清掉自己设置的主题,不让移动浅色泄漏到登录页(Codex P2)
  useEffect(
    () => () => {
      if (ownsThemeRef.current) document.documentElement.removeAttribute('data-theme');
    },
    [],
  );
  const {
    navOrder,
    navHidden,
    defaultNavOrder,
    defaultNavHidden,
    loaded: navOrderLoaded,
    loadFromServer: loadNavOrder,
  } = useNavOrderStore(useShallow((s) => ({ navOrder: s.navOrder, navHidden: s.navHidden, defaultNavOrder: s.defaultNavOrder, defaultNavHidden: s.defaultNavHidden, loaded: s.loaded, loadFromServer: s.loadFromServer })));
  // 判断用户是否有自定义导航顺序（只看 navOrder，不看 navHidden）
  // 这样当用户只有隐藏项但没有自定义顺序时，仍然使用管理员默认顺序
  const hasCustomNavOrder = navOrder.length > 0;
  const effectiveNavOrder = hasCustomNavOrder ? navOrder : defaultNavOrder;
  // 合并用户隐藏和管理员默认隐藏，但排除用户显式添加到 navOrder 的项目
  // 这样用户可以通过显式添加来覆盖管理员的隐藏设置
  const effectiveNavHidden = useMemo(() => {
    const userNavSet = new Set(navOrder.filter((key) => key !== NAV_DIVIDER_KEY));
    const merged = new Set<string>();
    // 添加管理员默认隐藏项（除非用户显式添加到 navOrder）
    defaultNavHidden.forEach((key) => {
      if (!userNavSet.has(key)) merged.add(key);
    });
    // 添加用户自己隐藏的项
    navHidden.forEach((key) => merged.add(key));
    return Array.from(merged);
  }, [defaultNavHidden, navHidden, navOrder]);
  const [avatarOpen, setAvatarOpen] = useState(false);
  // 侧栏用户菜单：受控开关。头像同时承担「打开菜单」与「再点一次改头像」两种语义，
  // 不能交给 Radix Trigger 自己 toggle，否则第二次点击只会把菜单关掉。
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const userMenuOpenRef = useRef(false);
  // 从菜单直接跳进头像编辑弹窗时，别让菜单把焦点抢回头像，否则和 Dialog 的焦点陷阱打架。
  const skipUserMenuRefocusRef = useRef(false);
  const handleUserMenuOpenChange = useCallback((next: boolean) => {
    userMenuOpenRef.current = next;
    setUserMenuOpen(next);
  }, []);
  // 头像点击语义：第一次点开用户菜单，菜单开着时再点一次才进「修改我的头像」。
  // 判定必须落在 pointerdown —— Radix 的 Trigger 也挂在 pointerdown 上，
  // composeEventHandlers 见到 defaultPrevented 就会跳过它，菜单开合于是完全由这里决定。
  const handleAccountAvatarPointerDown = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    if (resolveAccountAvatarAction(userMenuOpenRef.current) === 'edit-avatar') {
      skipUserMenuRefocusRef.current = true;
      handleUserMenuOpenChange(false);
      setAvatarOpen(true);
      return;
    }
    handleUserMenuOpenChange(true);
  }, [handleUserMenuOpenChange]);
  // 展开态的用户名按钮：纯 toggle，不再是 Trigger（一个 Root 只能有一个锚点，锚点归头像）。
  const handleUserMenuTogglePointerDown = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    handleUserMenuOpenChange(!userMenuOpenRef.current);
  }, [handleUserMenuOpenChange]);
  // 不再是 Trigger 就没有它自带的键盘激活；Enter / Space 不发 pointerdown，
  // 必须自己补，否则这个按钮对键盘用户是死的。
  const handleUserMenuToggleKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!isMenuKeyboardActivation(event.key)) return;
    event.preventDefault();
    handleUserMenuOpenChange(!userMenuOpenRef.current);
  }, [handleUserMenuOpenChange]);
  const [notificationDialogOpen, setNotificationDialogOpen] = useState(false);
  const [notificationDialogTab, setNotificationDialogTab] = useState<'list' | 'subscriptions'>('list');
  const [notifications, setNotifications] = useState<AdminNotificationItem[]>([]);
  const [notificationsHaveMore, setNotificationsHaveMore] = useState(false);
  const [gatewayOpening, setGatewayOpening] = useState(false);
  const [notificationsLoading, setNotificationsLoading] = useState(false);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('panel') !== 'notifications') return;
    setNotificationDialogOpen(true);
    setNotificationDialogTab(params.get('tab') === 'subscriptions' ? 'subscriptions' : 'list');
  }, [location.search]);
  // 更新中心：未读数（用于桌面 dropdown 中的徽章）+ 拉取本周更新
  const changelogUnread = useChangelogStore(selectUnreadCount);
  const loadChangelogCurrentWeek = useChangelogStore((s) => s.loadCurrentWeek);
  useEffect(() => {
    void loadChangelogCurrentWeek({ daysLimit: 8 });
  }, [loadChangelogCurrentWeek]);
  // 本会话已关闭的 toast id 黑名单：持久化到 sessionStorage，避免 polling/刷新后重复弹出
  const [dismissedToastIds, setDismissedToastIds] = useState<Set<string>>(() => {
    try {
      const raw = sessionStorage.getItem('dismissedToastIds');
      return raw ? new Set<string>(JSON.parse(raw) as string[]) : new Set<string>();
    } catch {
      return new Set<string>();
    }
  });
  const [toastCollapsed, setToastCollapsed] = useState(false);
  const [toastHovering, setToastHovering] = useState(false);

  // ── 免打扰(Do-Not-Disturb)防打扰机制 ──────────────────────
  // 业界通行做法:用户主动「免打扰 N 小时」后,通知不再自动弹出打断,只保留一个安静的
  // 铃铛入口(BellOff);到期自动恢复。snoozeUntil 走 sessionStorage(no-localStorage 规则),
  // 关闭标签页即重置。点击安静铃铛可立即结束免打扰并查看。
  const [snoozeUntil, setSnoozeUntil] = useState<number>(() => {
    try { return Number(sessionStorage.getItem('notifSnoozeUntil') || 0) || 0; } catch { return 0; }
  });
  const [, setSnoozeTick] = useState(0);
  useEffect(() => {
    if (snoozeUntil <= Date.now()) return;
    const t = window.setTimeout(() => setSnoozeTick((x) => x + 1), Math.max(50, snoozeUntil - Date.now() + 50));
    return () => window.clearTimeout(t);
  }, [snoozeUntil]);
  const isSnoozed = snoozeUntil > Date.now();
  const snooze = useCallback((ms: number) => {
    const until = Date.now() + ms;
    setSnoozeUntil(until);
    try { sessionStorage.setItem('notifSnoozeUntil', String(until)); } catch { /* noop */ }
    // 不要在这里 setToastCollapsed(true):免打扰期间 isSnoozed 已经强制走安静铃铛分支;
    // 若再置 toastCollapsed,到期后 isSnoozed 转 false 但 toastCollapsed 仍为 true,
    // 卡片永远回不来,违背「到期自动恢复」的文案(Bugbot Medium)。
  }, []);
  const clearSnooze = useCallback(() => {
    setSnoozeUntil(0);
    try { sessionStorage.removeItem('notifSnoozeUntil'); } catch { /* noop */ }
  }, []);

  // 导航滚动状态：用于显示渐变阴影指示器
  const navRef = useRef<HTMLElement>(null);
  const [navScrollState, setNavScrollState] = useState<{ atTop: boolean; atBottom: boolean; canScroll: boolean }>({
    atTop: true,
    atBottom: true,
    canScroll: false,
  });

  const updateNavScrollState = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    const { scrollTop, scrollHeight, clientHeight } = nav;
    const canScroll = scrollHeight > clientHeight + 2; // 2px 容差
    const atTop = scrollTop <= 2;
    const atBottom = scrollTop + clientHeight >= scrollHeight - 2;
    setNavScrollState({ atTop, atBottom, canScroll });
  }, []);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    // 初始化检测
    updateNavScrollState();
    // 监听滚动
    nav.addEventListener('scroll', updateNavScrollState, { passive: true });
    // 监听窗口大小变化（可能影响可滚动性）
    window.addEventListener('resize', updateNavScrollState);
    return () => {
      nav.removeEventListener('scroll', updateNavScrollState);
      window.removeEventListener('resize', updateNavScrollState);
    };
  }, [updateNavScrollState]);


  // 加载用户导航顺序偏好
  useEffect(() => {
    if (!navOrderLoaded && user?.userId) {
      void loadNavOrder();
    }
  }, [navOrderLoaded, user?.userId, loadNavOrder]);

  // 加载 Agent Switcher 偏好（置顶 / 最近 / 常用）—— 换分支 / 浏览器也能恢复
  const loadAgentSwitcher = useAgentSwitcherStore((s) => s.loadFromServer);
  const agentSwitcherLoaded = useAgentSwitcherStore((s) => s.serverLoaded);
  useEffect(() => {
    if (!agentSwitcherLoaded && user?.userId) {
      void loadAgentSwitcher();
    }
  }, [agentSwitcherLoaded, user?.userId, loadAgentSwitcher]);

  // 从后端菜单目录生成导航项，按 group 分组
  // 只有带 group 字段的菜单项才在侧边栏显示
  const allCatalogItems: NavItem[] = useMemo(() => {
    if (!menuCatalogLoaded || !Array.isArray(menuCatalog) || menuCatalog.length === 0) {
      return [];
    }

    // getSidebarMenuItems 是唯一来源，与 NavLayoutEditor 的孤立条目检测共用同一函数
    return getSidebarMenuItems({ items: menuCatalog, permissions, isRoot })
      .map((m) => {
        const IconComp = iconMap[m.icon] ?? LayoutDashboard;
        return {
          key: m.path,
          appKey: m.appKey,
          label: m.label,
          shortLabel: getShortLabel(m.appKey, m.label),
          icon: <IconComp size={18} />,
          description: m.description ?? undefined,
          group: m.group,
        };
      });
  }, [isRoot, menuCatalog, menuCatalogLoaded, permissions]);

  // 过滤掉用户隐藏的项（隐藏 = 不在导航展示，但保留页面访问权）
  const visibleItems: NavItem[] = useMemo(() => {
    const hiddenSet = new Set(effectiveNavHidden);
    return allCatalogItems.filter((it) => !hiddenSet.has(it.appKey));
  }, [allCatalogItems, effectiveNavHidden]);

  // 首页独立项（不归属任何分组，始终可见，不参与用户自定义）
  const homeItem = useMemo(
    () => allCatalogItems.find((it) => it.group === 'home'),
    [allCatalogItems]
  );

  /**
   * 分组化的导航段（每段一块视觉区域，段之间渲染 1px 横杆）
   * - 有用户自定义 navOrder → 以其中的 "---" 分隔符切段，item 按数组顺序排列
   *   未在 navOrder 中出现的新 appKey 自动追加到末段（保证新功能上线不会"消失"）
   * - 无自定义 → 回退到后端 `group` 字段（effort/personal/admin）默认分段
   */
  const groupedNav = useMemo(() => {
    const NON_HOME = visibleItems.filter((it) => it.group !== 'home');

    // 用户自定义模式：按 navOrder 展开 + "---" 切段，不再显示分组标签（纯视觉横杆）
    if (effectiveNavOrder.length > 0) {
      const byAppKey = new Map(NON_HOME.map((it) => [it.appKey, it]));
      // 从 launcher catalog 回退解析：支持用户从候选池拖进来的 toolbox/agent/utility 项
      // 这些 token 形如 "agent:xxx" / "toolbox:xxx" / "utility:xxx"
      const launcherById = new Map(
        getLauncherCatalog({ permissions, isRoot })
          .filter((li) => !SIDEBAR_HIDDEN_APPKEYS.has(li.id))
          .map((li) => [li.id, li])
      );
      // launcher 分支也要受 navHidden 约束，避免 "既在 navOrder 又在 navHidden" 的 launcher 条目穿透
      const hiddenSet = new Set(effectiveNavHidden);
      const appeared = new Set<string>();
      const segments: { key: string; label?: string; items: NavItem[] }[] = [];
      let current: NavItem[] = [];
      let segIdx = 0;

      for (const token of effectiveNavOrder) {
        if (token === NAV_DIVIDER_KEY) {
          if (current.length > 0) {
            segments.push({ key: `custom-${segIdx++}`, items: current });
            current = [];
          }
          continue;
        }
        if (appeared.has(token)) continue;
        if (hiddenSet.has(token)) continue;
        const item = byAppKey.get(token);
        if (item) {
          current.push(item);
          appeared.add(token);
          continue;
        }
        // Fallback：来自 launcher 目录的条目（agent:/toolbox:/utility: 前缀）
        // launcher 的 icon 名是前端自定义枚举，静态 iconMap 覆盖不全（如 Library/Sparkle/Video/Palette/PenTool/FileBarChart）
        // 走动态 lucide-react 命名空间查找，与 SettingsPage 的 getIcon 保持一致
        const li = launcherById.get(token);
        if (li) {
          const IconComp =
            iconMap[li.icon] ??
            ((LucideIcons as unknown as Record<string, LucideIcon | undefined>)[li.icon]) ??
            Cpu;
          current.push({
            key: li.route,
            appKey: li.id,
            label: li.name,
            shortLabel: getShortLabel(li.agentKey ?? li.id, li.name),
            icon: <IconComp size={18} />,
            description: li.description,
            group: null,
          });
          appeared.add(token);
        }
      }
      // 追加未出现过的 menuCatalog item（新功能上线兜底）
      for (const it of NON_HOME) {
        if (!appeared.has(it.appKey)) {
          current.push(it);
          appeared.add(it.appKey);
        }
      }
      if (current.length > 0) {
        segments.push({ key: `custom-${segIdx++}`, items: current });
      }
      return segments.filter((s) => s.items.length > 0);
    }

    // 默认模式：按后端 `group` 字段分段，保留分组标签
    return NAV_GROUPS
      .map((g) => ({
        key: g.key,
        label: g.label,
        items: NON_HOME.filter((it) => it.group === g.key),
      }))
      .filter((g) => g.items.length > 0);
  }, [visibleItems, effectiveNavOrder, effectiveNavHidden, permissions, isRoot]);

  // 移动抽屉底部的实用工具入口：按 MOBILE_DRAWER_UTILITY_ROUTES 的顺序从目录里取，
  // 目录已按权限过滤，所以这里查不到就是「该用户看不见」，直接不渲染。
  // 再套一层导航偏好：用户隐藏的不露、已经画进主导航的不重复（与 groupedNav 同一份 effectiveNavHidden）。
  const mobileDrawerUtilities = useMemo(
    () =>
      resolveMobileDrawerUtilities(getLauncherCatalog({ permissions, isRoot }), {
        hiddenIds: effectiveNavHidden,
        alreadyShown: groupedNav.flatMap((g) => g.items.map((it) => ({ appKey: it.appKey, route: it.key }))),
      }).map(({ route, item }) => {
        const IconComp =
          iconMap[item.icon] ??
          ((LucideIcons as unknown as Record<string, LucideIcon | undefined>)[item.icon]) ??
          Cpu;
        return { route, label: item.name, icon: <IconComp size={18} /> };
      }),
    [permissions, isRoot, effectiveNavHidden, groupedNav],
  );

  // 首页为 Agent Launcher 沉浸页，不自动跳转，让用户自主选择 Agent
  const isHomePage = location.pathname === '/';

  const activeKey = location.pathname === '/' ? '/' : `/${location.pathname.split('/')[1]}`;
  const activeNavItem = visibleItems.find((it) => it.key === activeKey);
  // 不在导航里的页面也要写自己的名字：先查全部入口的目录，两个只有手机才有的页面单列
  const mobileAppName = useMemo(() => {
    if (isHomePage) return 'PRD Agent';
    const own: Record<string, string> = { '/notifications': '通知', '/profile': '我的' };
    return activeNavItem?.label ?? own[activeKey]
      ?? getLauncherCatalog({ permissions, isRoot }).find((it) => it.route.split(/[?#]/)[0] === activeKey)?.name ?? 'PRD Agent';
  }, [isHomePage, activeNavItem?.label, activeKey, permissions, isRoot]);
  // 移动端沉浸阅读：DocBrowser 阅读态接管顶栏（文档标题 + 返回），铃铛/汉堡随之隐藏，
  // 返回一步恢复（stores/readerChromeStore.ts）
  const readerOverride = useReaderChromeStore((s) => s.override);
  const suppressFloatingDock = location.pathname.startsWith('/cds-agent');

  // 液态玻璃一键开关（头像菜单内）：2026-07-17 起接到「界面材质」SSOT——
  // 与 设置 → 皮肤设置 的材质开关同一个 config.material，两处联动。
  // 旧实现切的是 performanceMode，材质系统上线后已断线（用户「切换没有任何区别」的根因）。
  const setThemeConfig = useThemeStore((s) => s.setConfig);
  const materialChoice = useThemeStore((s) => s.config.material ?? 'solid');
  const glassOn = materialChoice === 'glass';
  // 侧边栏玻璃恒开：sidebarGlass 已归一化为系统预设 always（素色材质下由 token 自动压平）。
  // 不再读存量 config.sidebarGlass——旧值 never/auto 的用户已无 UI 可改，读原始值会让
  // 侧栏永远丢玻璃处理（Codex P2）。
  const useSidebarGlass = true;

  const asideWidth = collapsed ? 68 : 176;
  // 专注模式（fullBleedMain）、移动端下隐藏侧栏，主区最大化
  const focusHideAside = fullBleedMain || isMobile;
  // 侧栏为全高贴边直边栏（flush rail），主区只需让出栏宽本身
  const mainPadLeft = focusHideAside ? 0 : asideWidth;
  // 桌面端（非专注模式）内容区渲染为全屏画布面板；移动端与 fullBleed 保持原结构
  const useCanvasPanel = !isMobile && !fullBleedMain;

  // 移动端底部 Tab 栏: 5 固定 Tab（首页/浏览/+/资产/我的），不再依赖后端菜单

  // 过滤活跃通知：仅显示状态为 open 的通知，按创建时间倒序（最新在前）
  const activeNotifications = useMemo(
    () =>
      notifications
        .filter((n) => n.status === 'open')
        // 用户要求：通知（含右下角浮窗）不再出现催办。兜底过滤已下线的催办/超时提醒残留。
        .filter((n) => !isEscalationNotification(n))
        .slice()
        .sort((a, b) => {
          const ta = new Date(a.createdAt).getTime() || 0;
          const tb = new Date(b.createdAt).getTime() || 0;
          return tb - ta;
        }),
    [notifications]
  );
  const notificationCount = activeNotifications.length;
  const resolveLlmGatewayHref = useCallback(async (returnTo?: string) => {
    if (gatewayOpening) return null;
    if (!hasLlmGatewayAccess) { toast.error('无权打开模型网关', '请联系管理员核对访问权限。'); return null; }
    setGatewayOpening(true);
    try {
      const result = await createLlmGatewaySsoTicket();
      if (result.success) {
        // 票据签发成功后仍可能没有可去的入口（例如预览分支名过长时，平台不会发布网关子域）。
        // 那与凭据无关，必须报出服务端给的真实原因，否则会把人引向「是不是被封号了」的错误方向。
        const resolution = resolveLlmGatewaySso(result.data.code, result.data.console, returnTo);
        if (resolution.ok) return resolution.href;
        toast.error('模型网关暂时无法打开', resolution.message);
        return null;
      }
      toast.error('模型网关暂时无法打开', result.error?.message);
      return null;
    } finally {
      setGatewayOpening(false);
    }
  }, [gatewayOpening, hasLlmGatewayAccess]);
  const openLlmGateway = useCallback(async (returnTo?: string) => {
    const href = await resolveLlmGatewayHref(returnTo);
    if (href) window.location.assign(href);
  }, [resolveLlmGatewayHref]);
  const dismissToastKey = useCallback((key: string) => {
    setDismissedToastIds(previous => {
      const next = new Set(previous).add(key);
      try { sessionStorage.setItem('dismissedToastIds', JSON.stringify(Array.from(next))); } catch { /* noop */ }
      return next;
    });
  }, []);
  const pendingToastNotification = useNotificationToast({ notifications: activeNotifications, dismissed: dismissedToastIds,
    paused: entryActive || toastHovering || notificationDialogOpen, snoozed: isSnoozed, collapsed: toastCollapsed,
    onDismiss: dismissToastKey, onCollapsedChange: setToastCollapsed });

  const loadNotifications = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setNotificationsLoading(true);
    try {
      const res = await getAdminNotifications();
      if (res.success) {
        setNotifications(res.data.items ?? []);
        setNotificationsHaveMore(Boolean(res.data.hasMore));
      } else if (!opts?.silent) toast.error('通知读取失败', res.error?.message ?? '请稍后刷新重试。');
    } catch {
      if (!opts?.silent) toast.error('通知读取失败', '请稍后刷新重试，已有列表已保留。');
    } finally {
      if (!opts?.silent) setNotificationsLoading(false);
    }
  }, []);

  const refreshNotifications = useCallback(() => loadNotifications(), [loadNotifications]);
  const closeNotificationAfterNavigation = useCallback(() => setNotificationDialogOpen(false), []);
  const { openNotification, confirmNotifications, handlingId, handlingAll } = useNotificationActions({
    refresh: refreshNotifications, resolveGatewayHref: resolveLlmGatewayHref, onNavigated: closeNotificationAfterNavigation,
  });
  const handleNotification = useCallback(async (id: string, actionUrl?: string | null) => {
    const item = activeNotifications.find(notification => notification.id === id);
    if (!item) return;
    if (actionUrl) await openNotification(item);
    else await confirmNotifications([item], false);
  }, [activeNotifications, confirmNotifications, openNotification]);
  const handleAllNotifications = useCallback(() => confirmNotifications(activeNotifications, true), [activeNotifications, confirmNotifications]);

  // 打开列表就取最新的，不用再放一颗刷新按钮
  useEffect(() => {
    if (notificationDialogOpen) void loadNotifications();
  }, [notificationDialogOpen, loadNotifications]);

  const notificationTabs = (
    <SegmentPills ariaLabel="通知分区"
      options={[{ value: 'list', label: '通知', badge: notificationCount || undefined }, { value: 'subscriptions', label: '推送订阅' }]}
      value={notificationDialogTab} onChange={setNotificationDialogTab} />
  );

  // 关掉弹出的那一张：只收起提醒，通知仍在列表里，故障状态不变
  const dismissToast = useCallback((item: AdminNotificationItem) => {
    setToastCollapsed(true);
    dismissToastKey(notificationToastKey(item));
  }, [dismissToastKey]);

  useEffect(() => {
    if (activeNotifications.length > 0) return;
    setToastCollapsed(false);
    setToastHovering(false);
  }, [activeNotifications.length]);

  useEffect(() => {
    if (!user?.userId) return;
    void loadNotifications();
    const timer = window.setInterval(() => {
      void loadNotifications({ silent: true });
    }, 60000);
    return () => window.clearInterval(timer);
  }, [loadNotifications, user?.userId]);

  return (
    <div
      className="w-full relative overflow-hidden app-aurora"
      style={{
        // 背景走 .app-aurora 类（中性白光 + var(--bg-base) 底），给液态玻璃可折射的深度
        // 移动端：用 dvh 跟随视口（修 iOS Safari 地址栏收缩导致的高度抖动 / 黑带）
        // 桌面端：保持 h:100% 依赖 #root，避免破坏现有侧栏/浮层布局
        minHeight: '100dvh',
        height: '100%',
      }}
    >
      <SystemDialogHost />
      {/* 网页托管发布 / 分享前的私有资料确认层（全局唯一宿主） */}
      <PrivateSourceConfirmHost />
      <GlobalDefectSubmitDialog />
      {/* TipsDrawer 已上移到 App 根挂载(全局唯一,跨路由不卸载),此处不再渲染 */}
      {/* 只弹需要动手的事，一次一张；其余只在左侧铃铛上计数。手机顶栏自带铃铛，不弹 */}
      {!entryActive && !suppressFloatingDock && !isMobile && !notificationDialogOpen && !isSnoozed && !toastCollapsed && pendingToastNotification && (
        <NotificationToast
          item={pendingToastNotification}
          others={notificationCount - 1}
          busy={handlingAll || Boolean(handlingId)}
          onOpen={() => { if (pendingToastNotification.actionUrl) void handleNotification(pendingToastNotification.id, pendingToastNotification.actionUrl); else setNotificationDialogOpen(true); }}
          onShowAll={() => setNotificationDialogOpen(true)}
          onDismiss={() => dismissToast(pendingToastNotification)}
          onHover={setToastHovering}
        />
      )}
      {/* ── 移动端: 全局顶部导航栏 ── */}
      {/* 沉浸阅读态（readerOverride 激活）：顶栏由 DocBrowser 自绘的单行阅读栏接管
          （返回 + 标题 + 字号/全屏/更多同一行），AppShell 不再渲染自己的顶栏。 */}
      {isMobile && !readerOverride && (
        <header
          className="entry-shell-chrome fixed top-0 left-0 right-0 z-100 grid items-center px-3"
          style={{
            ...glassMobileHeader,
            gridTemplateColumns: '44px minmax(0, 1fr) 92px',
            columnGap: 8,
            height: 'calc(var(--mobile-header-height, 48px) + env(safe-area-inset-top, 0px))',
            paddingTop: 'env(safe-area-inset-top, 0px)',
          }}
        >
          <button
            type="button"
            onClick={() => setMobileDrawerOpen(true)}
            className="h-11 w-11 shrink-0 inline-flex items-center justify-center rounded-xl"
            style={{ color: 'var(--text-primary)' }}
            aria-label="打开导航菜单"
          >
            <Menu size={20} />
          </button>
          <div className="min-w-0 flex items-center justify-center">
            <span
              className="block max-w-full truncate text-[16px] font-semibold leading-6"
              style={{ color: 'var(--text-primary)', letterSpacing: 0 }}
              title={mobileAppName}
            >
              {mobileAppName}
            </span>
          </div>
          <div className="flex items-center justify-end gap-1">
            <ChangelogBell size={18} compact />
            <button
              type="button"
              onClick={() => {
                setNotificationDialogOpen(true);
                void loadNotifications({ silent: true });
              }}
              className="relative h-11 w-11 shrink-0 inline-flex items-center justify-center rounded-xl"
              style={{ color: 'var(--text-secondary)' }}
              aria-label="通知"
            >
              <Bell size={18} />
              {notificationCount > 0 && (
                <span
                  className="absolute top-0.5 right-0.5 h-4 min-w-4 px-1 rounded-full flex items-center justify-center text-[9px] font-bold"
                  style={{ background: 'var(--accent-gold)', color: 'var(--accent-on-gold)' }}
                >
                  {notificationCount > 99 ? '99+' : notificationCount}
                </span>
              )}
            </button>
          </div>
        </header>
      )}

      {/* ── 移动端: 侧滑抽屉导航 ── */}
      {isMobile && (
        <MobileDrawer open={mobileDrawerOpen} onOpenChange={setMobileDrawerOpen}>
          {/* 用户信息 */}
          <div className="px-4 py-3 flex items-center gap-3">
            <button
              type="button"
              onClick={() => { setAvatarOpen(true); setMobileDrawerOpen(false); }}
              className="h-11 w-11 shrink-0 cursor-pointer overflow-hidden rounded-full ring-1 ring-white/10 transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
              aria-label="修改我的头像"
              title="修改我的头像"
            >
              <UserAvatar
                src={resolveAvatarUrl({
                  username: user?.username,
                  userType: user?.userType,
                  botKind: user?.botKind,
                  avatarFileName: user?.avatarFileName ?? null,
                  avatarUrl: user?.avatarUrl,
                })}
                alt="avatar"
                className="h-full w-full object-cover"
              />
            </button>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                {user?.displayName || 'Admin'}
              </div>
              <div className="text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>
                {resolveAdminIdentityLabel(user, isRoot)}
              </div>
            </div>
          </div>

          {/* 导航列表 — 按分组显示 */}
          <nav className="flex flex-col gap-0.5 px-2 mt-2">
            {groupedNav.map((group, gi) => (
              <div key={group.key}>
                {gi > 0 && (
                  <div className="h-px mx-3 my-3.5" style={{ background: 'var(--nested-block-bg)' }} />
                )}
                {group.label && (
                  <div
                    className="px-3 pt-1 pb-1 text-[10px] font-semibold tracking-[0.08em] uppercase select-none"
                    style={{ color: 'var(--text-muted, var(--text-muted))' }}
                  >
                    {group.label}
                  </div>
                )}
                {group.items.map((it) => {
                  const active = it.key === activeKey;
                  return (
                    <button
                      key={it.key}
                      type="button"
                      onClick={() => { navigate(it.key); setMobileDrawerOpen(false); }}
                      className={cn(
                        'flex items-center gap-3 px-3 py-2.5 rounded-xl transition-colors',
                        'min-h-[var(--mobile-min-touch,44px)]',
                      )}
                      style={{
                        background: active ? 'var(--nested-block-bg)' : 'transparent',
                        color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                      }}
                    >
                      <span style={{ color: active ? '#818cf8' : undefined }}>{it.icon}</span>
                      <span className="text-sm">{it.label}</span>
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>

          {/* 底部操作 */}
          <div className="mt-auto px-4 py-4 flex flex-col gap-2">
            {/* 实用工具直达（智能体接入台 / 授权健康中心）：桌面端这类入口在侧栏账号菜单或
                首页搜索里，而账号菜单在小屏是 display:none 的（focusHideAside）、手机首页也没有搜索。
                不在这里补，手机端就只剩「汉堡 → 百宝箱 → 在几十张卡片里找」这条三层路径。
                清单见 lib/mobileDrawerUtilities.ts，条目本身来自 NAV_REGISTRY（#1479）。 */}
            {mobileDrawerUtilities.map((it) => (
              <button
                key={it.route}
                type="button"
                data-mobile-drawer-utility={it.route}
                onClick={() => { navigate(it.route); setMobileDrawerOpen(false); }}
                className={ACCOUNT_MENU_ROW_TOUCH_CLASS}
                style={{ color: 'var(--text-primary)' }}
              >
                <span className="shrink-0" style={{ color: 'var(--text-secondary)' }}>{it.icon}</span>
                <span className="text-[13px]">{it.label}</span>
              </button>
            ))}
            {hasLlmGatewayAccess && (
              <button
                type="button"
                disabled={gatewayOpening}
                onClick={() => void openLlmGateway()}
                className={ACCOUNT_MENU_ROW_TOUCH_CLASS}
              >
                <AccountMenuRowBody
                  icon={Server}
                  label="模型网关"
                  trailing={gatewayOpening ? <MapSpinner size={14} /> : <ExternalLink size={13} style={{ color: 'var(--text-muted)' }} aria-hidden />}
                />
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                useAgentSwitcherStore.getState().resetServerSync();
                logout();
                setMobileDrawerOpen(false);
                navigate('/login', { replace: true });
              }}
              className={ACCOUNT_MENU_ROW_TOUCH_CLASS}
            >
              <AccountMenuRowBody icon={LogOut} label="退出登录" />
            </button>
          </div>
        </MobileDrawer>
      )}

      {/* ── 移动端: 底部 Tab 栏 (5 固定 Tab: 首页/浏览/+/资产/我的) ── */}
      {isMobile && <MobileTabBar className="entry-shell-chrome" />}

      {/* 主体容器（背景动画已临时移除以消除渲染卡顿） */}
      <div className="relative h-full w-full">
        {/* 侧边栏：全高贴边直边栏（移动端隐藏）。
            2026-07-08 由"12px 悬浮圆角浮岛"改为业界主流的 flush rail
            （Linear/Slack/Notion/Arc 均此做法）：首页画布全出血后，
            浮岛侧栏与贴边内容不成对，通到顶底的直边栏两种画布都协调。 */}
        <aside
          className={cn(
            'entry-shell-chrome absolute flex flex-col p-2 transition-[width] duration-220 ease-out',
            collapsed ? 'gap-1.5 items-center' : 'gap-1.5'
          )}
          style={{
            display: focusHideAside ? 'none' : undefined,
            left: 0,
            top: 0,
            bottom: 0,
            width: focusHideAside ? 0 : asideWidth,
            zIndex: 12,
            opacity: focusHideAside ? 0 : 1,
            // 根据主题配置决定是否使用液态玻璃效果
            // 强制创建持久的 GPU 合成层，避免状态变化时频繁创建/销毁合成层导致闪烁
            transform: 'translateZ(0)',
            willChange: 'transform',
            ...(useSidebarGlass ? glassSidebar : {
              backgroundColor: 'var(--bg-elevated, #1e1e24)',
              backgroundImage: 'linear-gradient(180deg, rgba(36,38,44,1) 0%, rgba(20,24,28,1) 100%)',
            }),
            // flush rail：无圆角、无边线，只靠底色深浅和正文分开（覆盖 glassSidebar 的四边 border/浮岛投影）
            borderRadius: 0,
            border: 'none',
            boxShadow: 'none',
            pointerEvents: focusHideAside ? 'none' : 'auto',
          }}
        >
          {/* ── 顶部 Logo 区域 ── */}
          <button
            type="button"
            onClick={() => navigate('/')}
            aria-label="返回首页"
            title="MAP 智能体平台"
            className={cn(
              'shrink-0 flex items-center transition-opacity hover:opacity-90',
              collapsed ? 'justify-center py-2' : 'px-3 py-2'
            )}
          >
            <MapBrandMark expanded={!collapsed} />
          </button>

          {/* 首页固定在最上面，和下面的导航同一种行、同一个间距，读起来是一列 */}
          {homeItem && (
            <div className="-mb-0.5 flex shrink-0 justify-center px-1">
              <RailItem label="首页" title={homeItem.label} icon={homeItem.icon} active={activeKey === '/'} onClick={() => navigate(homeItem.key)} />
            </div>
          )}

          {/* 导航区域容器：包含滚动指示器 */}
          <div className="relative flex-1 min-h-0">
            {/* 顶部渐变阴影：提示可向上滚动 */}
            <div
              className="pointer-events-none absolute top-0 left-0 right-0 z-10 transition-opacity duration-200"
              style={{
                height: 32,
                background: 'linear-gradient(to bottom, var(--bg-elevated, #1e1e24) 0%, transparent 100%)',
                opacity: !isHomePage && navScrollState.canScroll && !navScrollState.atTop ? 0.95 : 0,
              }}
            />

            <nav
              ref={navRef}
              className={cn(
                'h-full flex flex-col overflow-y-auto overflow-x-hidden nav-scroll-hidden',
                collapsed ? 'items-center' : ''
              )}
              style={{ paddingRight: collapsed ? 0 : 2, paddingBottom: 8 }}
            >
              {groupedNav.map((group, gi) => (
                <div key={group.key}>
                  {/* 分组：一小段细线加两侧等距留白，只比行距大一档，不把一列切成几块 */}
                  {gi > 0 && (
                    <div
                      className={cn('mx-auto', collapsed ? 'my-2.5' : 'my-3 mx-3')}
                      style={{
                        height: 1,
                        background: 'var(--border-faint)',
                        width: collapsed ? 20 : undefined,
                      }}
                    />
                  )}

                  {/* 分组标题（仅展开时显示；自定义导航模式下 group.label 为空，不渲染） */}
                  {!collapsed && group.label && (
                    <div
                      className="px-2.5 pt-1 pb-1 text-[10px] font-semibold tracking-[0.08em] uppercase select-none"
                      style={{ color: 'var(--text-muted, var(--text-muted))' }}
                    >
                      {group.label}
                    </div>
                  )}

                  {/* 分组内的导航项 */}
                  <div className="flex flex-col gap-1 items-center px-1">
                    {group.items.map((it) => {
                      return (
                        <RailItem key={it.key} label={it.shortLabel} title={it.description ? `${it.label} - ${it.description}` : it.label}
                          icon={it.icon} active={it.key === activeKey} onClick={() => navigate(it.key)} />
                      );
                    })}
                  </div>
                </div>
              ))}
            </nav>

            {/* 底部渐变阴影：提示可向下滚动 */}
            <div
              className="pointer-events-none absolute bottom-0 left-0 right-0 z-10 transition-opacity duration-200"
              style={{
                height: 40,
                background: 'linear-gradient(to top, var(--bg-elevated, #1e1e24) 0%, transparent 100%)',
                opacity: !isHomePage && navScrollState.canScroll && !navScrollState.atBottom ? 0.95 : 0,
              }}
            />
          </div>

          {/* ── 底部用户区域 ── */}
          <div
            data-app-sidebar-account
            className={cn(
              'shrink-0',
              collapsed ? 'flex flex-col items-center gap-1 py-1' : 'px-1 py-1'
            )}
          >
            <button type="button" className="rail-bell" onClick={() => setNotificationDialogOpen(true)}
              aria-label={notificationCount > 0 ? `通知，${notificationCount} 条未处理` : '通知'}
              title={isSnoozed ? '通知（已暂停弹出）' : '通知'}>
              {isSnoozed ? <BellOff size={18} /> : <Bell size={18} />}
              {notificationCount > 0 && <span className="rail-bell-count" data-urgent={activeNotifications.some(needsAttention) || undefined}>{notificationCount > 99 ? '99+' : notificationCount}</span>}
            </button>
            {/* 皮肤切换已挪进用户菜单（横排三选项），侧栏底部只留头像，让它真正贴底 */}
            <div
              className={cn(
                'group relative shrink-0 rounded-[10px]',
                collapsed ? 'w-[38px] flex justify-center' : 'px-2 py-1.5'
              )}
              style={{ background: 'transparent' }}
            >
              {/* 悬停背景效果 */}
              <div
                className="absolute inset-0 rounded-[10px] opacity-0 group-hover:opacity-100 transition-opacity duration-200"
                style={{ background: 'var(--nested-block-bg)' }}
              />

              <div className={cn('relative flex items-center', collapsed ? 'flex-col justify-center gap-1' : 'gap-3')}>
                {/* 头像是唯一的用户菜单入口：点一次开菜单，菜单开着时再点一次进「修改我的头像」。
                    原来的「···」按钮已移除，头像因此落到侧栏最底部。 */}
                <DropdownMenu.Root open={userMenuOpen} onOpenChange={handleUserMenuOpenChange} modal={false}>
                  <div className={cn('flex items-center', collapsed ? 'flex-col gap-1' : 'gap-3 flex-1 min-w-0')}>
                    <DropdownMenu.Trigger asChild>
                      <button
                        type="button"
                        onPointerDown={handleAccountAvatarPointerDown}
                        className="shrink-0 cursor-pointer rounded-full transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
                        aria-label={userMenuOpen ? '修改我的头像' : '打开用户菜单'}
                        title={userMenuOpen ? '修改我的头像' : '用户菜单（再点一次头像可修改头像）'}
                      >
                        {/* 头像外圈 = 教程掌握度进度环(诉求 12):已学会本页教程占比,满环加毕业角标 */}
                        <AvatarProgressRing size={30} stroke={2.5}>
                          <UserAvatar
                            src={resolveAvatarUrl({
                              username: user?.username,
                              userType: user?.userType,
                              botKind: user?.botKind,
                              avatarFileName: user?.avatarFileName ?? null,
                              avatarUrl: user?.avatarUrl,
                            })}
                            alt="avatar"
                            className="h-full w-full object-cover"
                          />
                        </AvatarProgressRing>
                      </button>
                    </DropdownMenu.Trigger>

                    {/* 用户信息（仅展开时显示，点击后打开用户菜单） */}
                    {!collapsed && (
                      <button
                        type="button"
                        onPointerDown={handleUserMenuTogglePointerDown}
                        onKeyDown={handleUserMenuToggleKeyDown}
                        className="min-w-0 flex-1 cursor-pointer rounded-[8px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
                        aria-haspopup="menu"
                        aria-expanded={userMenuOpen}
                        title="用户菜单"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-[12px] font-semibold truncate" style={{ color: 'var(--text-primary)', letterSpacing: '-0.01em' }}>
                            {user?.displayName || 'Admin'}
                          </div>
                        </div>
                      </button>
                    )}
                  </div>

            <DropdownMenu.Portal>
              <DropdownMenu.Content
                className="rounded-[14px] p-1.5 z-50"
                style={{ ...glassPanel, width: 280 }}
                sideOffset={8}
                side="top"
                align="start"
                onCloseAutoFocus={(event) => {
                  if (!skipUserMenuRefocusRef.current) return;
                  skipUserMenuRefocusRef.current = false;
                  event.preventDefault();
                }}
              >
                {/* 用户信息区。「点头像改头像」靠头像的悬停提示交代（title），不再单占一行说明 */}
                <div className="px-2.5 pb-2 pt-2">
                  <div className="flex items-center gap-3">
                    <DropdownMenu.Item
                      asChild
                      onSelect={() => setAvatarOpen(true)}
                    >
                      <button
                        type="button"
                        className="h-10 w-10 shrink-0 cursor-pointer overflow-hidden rounded-full outline-none transition-opacity hover:opacity-85 focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
                        style={{ background: 'var(--nested-block-bg)', border: '1px solid transparent' }}
                        aria-label="修改我的头像"
                        title="点头像即可修改头像"
                      >
                        <UserAvatar
                          src={resolveAvatarUrl({
                            username: user?.username,
                            userType: user?.userType,
                            botKind: user?.botKind,
                            avatarFileName: user?.avatarFileName ?? null,
                            avatarUrl: user?.avatarUrl,
                          })}
                          alt="avatar"
                          className="h-full w-full object-cover"
                        />
                      </button>
                    </DropdownMenu.Item>
                    <div className="min-w-0 flex-1">
                      <div className="text-[14px] font-bold truncate" style={{ color: 'var(--text-primary)' }}>
                        {user?.displayName || 'Admin'}
                      </div>
                      <div className="text-[12px] truncate mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                        {resolveAdminIdentityLabel(user, isRoot)}
                      </div>
                    </div>
                  </div>
                </div>

                {/* 外观：横排三选项（白天 / 黑夜 / 随系统）。
                    用 Radix 的 RadioGroup / RadioItem，不是 Item + 自己写 role="radio" ——
                    后者会把 Item 给的 role="menuitem" 覆盖掉，菜单里就多出几个裸 radio，
                    屏幕阅读器读到的结构和导航上下文都是坏的（Codex review 四轮 P2）。
                    RadioGroup 落 role="group"、RadioItem 落 role="menuitemradio" + aria-checked，
                    这两个才是 menu 的合法子角色，选中态也不用自己声明。
                    不传 onValueChange：提交只走 button 的 onClick 一条路（它需要鼠标事件当
                    换肤动画的原点），避免两条路各提交一次。
                    onSelect 里 preventDefault 让点完菜单不关，用户能当场看见整屏换肤。 */}
                <DropdownMenu.RadioGroup
                  value={mobileThemeMode}
                  aria-label="外观"
                  className="mx-1 mb-1 flex items-stretch gap-1 rounded-[10px] p-0.5"
                  style={{ background: 'var(--bg-input-hover)' }}
                >
                  {THEME_MODE_OPTIONS.map((option) => {
                    const Icon = option.icon;
                    const selected = option.value === mobileThemeMode;
                    return (
                      <DropdownMenu.RadioItem
                        key={option.value}
                        value={option.value}
                        asChild
                        onSelect={(event) => event.preventDefault()}
                      >
                        <button
                          type="button"
                          title={option.description}
                          onClick={(event) => handleThemeModeSelect(option.value, event)}
                          className="flex h-8 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-[8px] px-2 outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
                          // 分段控件的选中态：抬起的实心面 + 正文色（Apple segmented control 写法）
                          style={
                            selected
                              ? { background: 'var(--panel-solid)', color: 'var(--text-primary)', fontWeight: 600, boxShadow: '0 1px 2px rgba(0, 0, 0, 0.08)' }
                              : { background: 'transparent', color: 'var(--text-secondary)' }
                          }
                        >
                          <Icon size={13} aria-hidden />
                          <span className="text-[12px] leading-none">{option.label}</span>
                        </button>
                      </DropdownMenu.RadioItem>
                    );
                  })}
                </DropdownMenu.RadioGroup>

                {/* 液态玻璃：外观的一部分，紧跟在明暗之后；开关态用 switch 表达，点完不关菜单，当场看见整屏变化 */}
                {/* 用 Radix 的 CheckboxItem 落 menuitemcheckbox + aria-checked，不自己声明角色（同上面的外观单选） */}
                <DropdownMenu.CheckboxItem
                  className={ACCOUNT_MENU_ROW_CLASS}
                  checked={glassOn}
                  onSelect={(e) => e.preventDefault()}
                  onCheckedChange={() => {
                    // 开玻璃时顺手清隐藏的 performanceMode='performance' 存量值（与设置页同口径，Codex P2）
                    setThemeConfig(glassOn
                      ? { material: 'solid' }
                      : { material: 'glass', performanceMode: 'quality' });
                  }}
                >
                  <AccountMenuRowBody
                    icon={Droplets}
                    label="液态玻璃"
                    trailing={
                      <span
                        aria-hidden
                        className="relative inline-block h-[18px] w-8 rounded-full transition-colors"
                        style={{ background: glassOn ? 'var(--button-primary-bg)' : 'var(--border-default)' }}
                      >
                        <span
                          className="absolute top-[2px] h-[14px] w-[14px] rounded-full transition-all"
                          style={{ left: glassOn ? 16 : 2, background: 'var(--panel-solid)', boxShadow: '0 1px 2px rgba(0, 0, 0, 0.2)' }}
                        />
                      </span>
                    }
                  />
                </DropdownMenu.CheckboxItem>

                <DropdownMenu.Separator className="mx-2.5 my-1" style={ACCOUNT_MENU_SEPARATOR_STYLE} />

                {/* 消息：带未读角标，最常点，放在最上面（2026-09-24 用户确认） */}
                <DropdownMenu.Item
                  className={ACCOUNT_MENU_ROW_CLASS}
                  onSelect={() => {
                    setNotificationDialogTab('list');
                    setNotificationDialogOpen(true);
                    void loadNotifications({ silent: true });
                  }}
                >
                  <AccountMenuRowBody icon={Bell} label="用户通知" trailing={<AccountMenuCount value={notificationCount} />} />
                </DropdownMenu.Item>
                <DropdownMenu.Item className={ACCOUNT_MENU_ROW_CLASS} onSelect={() => navigate('/changelog')}>
                  <AccountMenuRowBody icon={Megaphone} label="更新中心" trailing={<AccountMenuCount value={changelogUnread} max={9} />} />
                </DropdownMenu.Item>

                <DropdownMenu.Separator className="mx-2.5 my-1" style={ACCOUNT_MENU_SEPARATOR_STYLE} />

                <DropdownMenu.Group>
                  <AccountMenuSectionLabel>我的</AccountMenuSectionLabel>
                  <DropdownMenu.Item className={ACCOUNT_MENU_ROW_CLASS} onSelect={() => navigate('/settings?tab=user-space')}>
                    <AccountMenuRowBody icon={Sparkles} label="我的空间" />
                  </DropdownMenu.Item>
                  {/* 教程中心：和别的行同一个形状，等级进度只占右侧一小段（原来的大进度环在菜单里很突兀） */}
                  <DropdownMenu.Item className={ACCOUNT_MENU_ROW_CLASS} onSelect={() => navigate('/learning-center')}>
                    <AccountMenuRowBody
                      icon={GraduationCap}
                      label="教程中心"
                      trailing={<AccountMenuHint><LearningCenterMenuHint /></AccountMenuHint>}
                    />
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className={ACCOUNT_MENU_ROW_CLASS}
                    disabled={!user?.username}
                    onSelect={() => {
                      if (!user?.username) return;
                      navigate(`/u/${encodeURIComponent(user.username)}`);
                    }}
                  >
                    <AccountMenuRowBody icon={Globe} label="个人主页" />
                  </DropdownMenu.Item>
                </DropdownMenu.Group>

                <DropdownMenu.Separator className="mx-2.5 my-1" style={ACCOUNT_MENU_SEPARATOR_STYLE} />

                {/* 工具：工具类导航（网页托管 / 知识库等）仍不进用户菜单，入口在首页、百宝箱与 Cmd/Ctrl+K；
                    这里只留和账号绑定的几项。 */}
                <DropdownMenu.Group>
                  <AccountMenuSectionLabel>工具</AccountMenuSectionLabel>
                  <DropdownMenu.Item className={ACCOUNT_MENU_ROW_CLASS} onSelect={() => navigate('/mcp-console')}>
                    <AccountMenuRowBody icon={Plug} label="智能体接入台" />
                  </DropdownMenu.Item>
                  {hasLlmGatewayAccess && (
                    <DropdownMenu.Item
                      className={ACCOUNT_MENU_ROW_CLASS}
                      disabled={gatewayOpening}
                      onSelect={(event) => {
                        event.preventDefault();
                        void openLlmGateway();
                      }}
                    >
                      <AccountMenuRowBody
                        icon={Server}
                        label="模型网关"
                        trailing={gatewayOpening
                          ? <MapSpinner size={14} />
                          : <ExternalLink size={13} style={{ color: 'var(--text-muted)' }} aria-hidden />}
                      />
                    </DropdownMenu.Item>
                  )}
                  <DropdownMenu.Item className={ACCOUNT_MENU_ROW_CLASS} onSelect={() => navigate('/data-transfers')}>
                    <AccountMenuRowBody icon={Database} label="数据分享" />
                  </DropdownMenu.Item>
                  <DropdownMenu.Item className={ACCOUNT_MENU_ROW_CLASS} onSelect={() => useGlobalDefectStore.getState().openDialog()}>
                    <AccountMenuRowBody
                      icon={Bug}
                      label="提交缺陷"
                      trailing={<AccountMenuHint>{navigator.platform.includes('Mac') ? '⌘B' : 'Ctrl+B'}</AccountMenuHint>}
                    />
                  </DropdownMenu.Item>
                </DropdownMenu.Group>

                <DropdownMenu.Separator className="mx-2.5 my-1" style={ACCOUNT_MENU_SEPARATOR_STYLE} />

                <DropdownMenu.Item className={ACCOUNT_MENU_ROW_CLASS} onSelect={() => navigate('/settings')}>
                  <AccountMenuRowBody icon={Settings} label="设置" />
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className={ACCOUNT_MENU_ROW_CLASS}
                  onSelect={() => {
                    useAgentSwitcherStore.getState().resetServerSync();
                    logout();
                    navigate('/login', { replace: true });
                  }}
                >
                  <AccountMenuRowBody icon={LogOut} label="退出登录" />
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
                </DropdownMenu.Root>

                {/* 提交缺陷按钮（仅展开时显示，在 DropdownMenu 外部） */}
                {!collapsed && (
                  <DefectSubmitButton collapsed={collapsed} />
                )}
              </div>
            </div>
          </div>

          {/* 头像已是侧栏最后一个控件，不再留额外底部间距，让它真正贴到底 */}

          <AvatarEditDialog
            open={avatarOpen}
            onOpenChange={setAvatarOpen}
            title="修改我的头像"
            description={user ? `${user.displayName} · ${user.userId}` : undefined}
            userId={user?.userId ?? null}
            username={user?.username}
            userType={user?.userType ?? null}
            avatarFileName={user?.avatarFileName ?? null}
            currentAvatarUrl={resolveAvatarUrl({
              username: user?.username,
              userType: user?.userType,
              botKind: user?.botKind,
              avatarFileName: user?.avatarFileName ?? null,
              avatarUrl: user?.avatarUrl,
            })}
            enableAiEdit={canAiEditAvatar}
            onUpload={async (file) => uploadMyAvatar({ file })}
            onPersisted={(avatar) => {
              patchUser({
                avatarFileName: avatar.avatarFileName ?? null,
                avatarUrl: avatar.avatarUrl ?? null,
              });
            }}
          />

          <Dialog
            open={notificationDialogOpen}
            onOpenChange={setNotificationDialogOpen}
            title="用户通知"
            description="站内通知、待处理事项与外部推送订阅"
            maxWidth={820}
            contentStyle={{ height: 'min(860px, calc(100vh - 48px))' }}
            content={
              <div className="flex h-full min-h-0 flex-col gap-3">
                {notificationDialogTab === 'subscriptions' ? <><div className="shrink-0">{notificationTabs}</div><NotificationSubscriptionsPanel /></> : (
                  <NotificationList
                    tabs={notificationTabs}
                    items={activeNotifications}
                    loading={notificationsLoading}
                    hasMore={notificationsHaveMore}
                    snoozed={isSnoozed}
                    onSnooze={ms => (ms > 0 ? snooze(ms) : clearSnooze())}
                    onConfirmAll={() => void handleAllNotifications()}
                    busyId={handlingId}
                    busyAll={handlingAll}
                    onOpen={item => void handleNotification(item.id, item.actionUrl)}
                    onConfirm={item => void handleNotification(item.id)}
                  />
                )}
              </div>
            }
          />
        </aside>

        <main
          className={cn(
            'relative h-full w-full flex flex-col transition-[padding-left] duration-220 ease-out',
            useCanvasPanel ? 'overflow-hidden' : 'overflow-auto'
          )}
          style={{
            // 透明 → 让外层 .app-aurora 的彩色光晕透到内容区(否则不透明 base 会盖住 aurora,
            // 半透卡片/玻璃只能折射到平底色)。aurora 自身以 var(--bg-base) 收底,floor 色不变。
            background: 'transparent',
            paddingLeft: mainPadLeft,
            // 移动端留出顶部 header 和底部 tab 栏空间
            paddingTop: isMobile ? 'calc(var(--mobile-header-height, 48px) + env(safe-area-inset-top, 0px))' : undefined,
            paddingBottom: isMobile ? 'calc(var(--mobile-tab-height, 60px) + env(safe-area-inset-bottom, 0px))' : undefined,
          }}
        >
          {/*
           * 桌面端全屏画布（治「页面半截子」，只保留几何不带外观）：
           * 常驻撑满视口的滚动容器——滚动发生在容器内部，页面内容再短，
           * 内容区也始终占满整屏（content-fills-canvas / full-height-layout）。
           * 演化记录：曾做过"圆角描边面板"版画布，但它叠在页面自带的
           * TabBar/卡片上多出一层框，用户反馈"整个页面浮肿"（2026-07-08）——
           * 直边侧栏落地后面板外观已无必要，去掉边距/描边/底色/圆角，
           * 页面直接坐在应用背景上（Linear 式平整）。
           * 移动端与专注模式（fullBleedMain）保持原结构。
           */}
          <div
            className={cn(
              'relative w-full flex-1 min-h-0 flex flex-col',
              useCanvasPanel && 'overflow-auto',
              isMobile
                // 沉浸阅读：主区零内边距，正文从顶栏下边缘直接开始、左右满铺
                //（2026-08-10 用户「还有这么多空间没有利用到」「主页面尽可能的大」）
                ? (readerOverride ? 'p-0' : 'px-[var(--mobile-padding,16px)] py-3')
                : fullBleedMain
                  ? 'p-0'
                  // 自带左右分栏、自己就是一整屏的工作区（知识库库内）
                  : edgeToEdgeMain ? 'p-0'
                  : isHomePage
                    ? 'p-0'
                    // 四边同宽：原来是 px-4 py-3（左右 16、上下 12），用户 2026-09-15
                    // 反馈「左窄上宽」。这层是页面外的唯一一层间距（面板外观早已去掉，
                    // 页面直接坐在应用背景上），所以它不该有方向差——同一个 16。
                    : 'p-4'
            )}
            style={useCanvasPanel ? { overscrollBehavior: 'contain' } : undefined}
          >
            <div className="flex-1 min-h-0 relative">
              {/* 移动端兼容门槛：根据路由显示 banner / 模态，非阻断式 */}
              {isMobile && <MobileCompatGate pathname={location.pathname} />}
              {/* ErrorBoundary：渲染异常时显示友好错误 + 重试，避免整棵树卸载成纯黑 */}
              <MobileSafeBoundary resetKey={location.pathname}>
                <Suspense fallback={<InlinePageLoader />}>
                  <Outlet />
                </Suspense>
              </MobileSafeBoundary>
              {/* SpotlightOverlay 已上移到 App 根挂载(全局唯一,跨任意路由不卸载),此处不再渲染 */}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
