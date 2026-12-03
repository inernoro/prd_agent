import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { TabBar } from '@/components/design/TabBar';
import type { TabBarItem } from '@/components/design/TabBar';
import { Button } from '@/components/design/Button';
import { TipsEntryButton } from '@/components/daily-tips/TipsEntryButton';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useEdgeToEdgeMain } from '@/hooks/useEdgeToEdgeMain';
import { ThemeSkinEditor } from '@/pages/settings/ThemeSkinEditor';
import AssetsManagePage from '@/pages/AssetsManagePage';
import AuthzPage from '@/pages/AuthzPage';
import DataManagePage from '@/pages/DataManagePage';
import { UpdateAccelerationSettings } from '@/pages/settings/UpdateAccelerationSettings';
import { UserSpaceSettings } from '@/pages/settings/UserSpaceSettings';
import { AccountSettings } from '@/pages/settings/AccountSettings';
import { NavLayoutEditor } from '@/pages/settings/NavLayoutEditor';
import { UserNavOverview } from '@/pages/settings/UserNavOverview';
import { ShortLinksAdminSettings } from '@/pages/settings/ShortLinksAdminSettings';
import { PeerNodesSettings } from '@/pages/settings/PeerNodesSettings';
import SystemImagerySettings from '@/pages/settings/SystemImagerySettings';
import { WebPagePreferencesSettings } from '@/pages/settings/WebPagePreferencesSettings';
import { InfraServicesPage } from '@/pages/infra-services';
import { useNavOrderStore } from '@/stores/navOrderStore';
import { useAuthStore } from '@/stores/authStore';
import { applyDefaultNavToAllUsers, updateDefaultNavLayout } from '@/services';
import { systemDialog } from '@/lib/systemDialog';
import { toast } from '@/lib/toast';
import { getMenuGroupedDefaultOrder } from '@/lib/unifiedNavCatalog';
import {
  Palette,
  Image,
  ImagePlus,
  UserCog,
  UserCircle2,
  Database,
  ListOrdered,
  Zap,
  Sparkles,
  Save,
  Users,
  Link2,
  Server,
  Globe,
  MessageCircleQuestion,
} from 'lucide-react';

function SkinSettings() {
  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <ThemeSkinEditor />
    </div>
  );
}

function NavOrderSettings() {
  const {
    navOrder,
    navHidden,
    defaultNavOrder,
    defaultNavHidden,
    loaded,
    saving,
    loadFromServer,
    setNavLayout,
    setDefaultNavLayoutLocal,
    restoreDefault,
  } = useNavOrderStore();
  const perms = useAuthStore((s) => s.permissions);
  const isRoot = useAuthStore((s) => s.isRoot);
  const menuCatalog = useAuthStore((s) => s.menuCatalog);
  const canManageDefaultNav = isRoot || perms.includes('super') || perms.includes('settings.write');
  const [activeScope, setActiveScope] = useState<'mine' | 'all' | 'users'>('mine');
  const [defaultSaving, setDefaultSaving] = useState(false);
  const [defaultDraftOrder, setDefaultDraftOrder] = useState<string[]>([]);
  const [defaultDraftHidden, setDefaultDraftHidden] = useState<string[]>([]);

  useEffect(() => {
    if (!loaded) void loadFromServer();
  }, [loaded, loadFromServer]);

  useEffect(() => {
    setDefaultDraftOrder(defaultNavOrder);
    setDefaultDraftHidden(defaultNavHidden);
  }, [defaultNavHidden, defaultNavOrder]);

  const scopeSwitcher = canManageDefaultNav ? (
    <div
      className="flex items-center"
      style={{
        gap: 2,
        padding: 2,
        borderRadius: 8,
        background: 'var(--nested-block-bg)',
        border: '1px solid var(--nested-block-border)',
      }}
    >
      {(['mine', 'all', 'users'] as const).map((key) => (
        <button
          key={key}
          type="button"
          onClick={() => setActiveScope(key)}
          style={{
            padding: '2px 10px',
            borderRadius: 6,
            fontSize: 11,
            fontWeight: 500,
            border: 'none',
            cursor: 'pointer',
            background: activeScope === key ? 'var(--nested-block-bg)' : 'transparent',
            color: activeScope === key ? 'var(--text-primary)' : 'var(--text-muted)',
            transition: 'background 120ms, color 120ms',
          }}
        >
          {key === 'mine' ? '我的' : key === 'all' ? '所有人的' : '全部用户'}
        </button>
      ))}
    </div>
  ) : null;

  const defaultCustomized = defaultDraftOrder.length > 0 || defaultDraftHidden.length > 0;
  const defaultDirty = useMemo(() => {
    return JSON.stringify(defaultDraftOrder) !== JSON.stringify(defaultNavOrder)
      || JSON.stringify(defaultDraftHidden) !== JSON.stringify(defaultNavHidden);
  }, [defaultDraftHidden, defaultDraftOrder, defaultNavHidden, defaultNavOrder]);

  const handleRestoreMine = useCallback(async () => {
    const ok = await systemDialog.confirm({
      title: '恢复默认导航',
      message: '将把你的导航重置为系统标准布局（与登录后看到的左侧默认导航完全一致）。当前自定义会被覆盖。确认继续吗？',
      confirmText: '确认重置',
      cancelText: '取消',
      tone: 'danger',
    });
    if (!ok) return;
    const standard = getMenuGroupedDefaultOrder({
      menuCatalog: Array.isArray(menuCatalog) ? menuCatalog : [],
      permissions: perms,
      isRoot,
    });
    setNavLayout({ navOrder: standard, navHidden: [] });
    toast.success('已恢复', '你的导航已重置为系统标准布局');
  }, [isRoot, menuCatalog, perms, setNavLayout]);

  const handleSaveDefault = useCallback(async () => {
    setDefaultSaving(true);
    try {
      const res = await updateDefaultNavLayout({
        navOrder: defaultDraftOrder,
        navHidden: defaultDraftHidden,
      });
      if (!res.success) {
        toast.error('保存失败', res.error?.message || '默认导航保存失败');
        return;
      }
      setDefaultNavLayoutLocal({
        navOrder: res.data.navOrder,
        navHidden: res.data.navHidden,
      });
      setDefaultDraftOrder(res.data.navOrder);
      setDefaultDraftHidden(res.data.navHidden);
      toast.success('已保存', '全局默认导航已更新');
    } catch (error) {
      toast.error('保存失败', error instanceof Error ? error.message : '默认导航保存失败');
    } finally {
      setDefaultSaving(false);
    }
  }, [defaultDraftHidden, defaultDraftOrder, setDefaultNavLayoutLocal]);

  const handleRestoreDefaultNav = useCallback(async () => {
    const ok = await systemDialog.confirm({
      title: '恢复系统默认导航',
      message: '将清空“所有人的默认导航”配置，未自定义导航的用户将回退到系统内置顺序。确认继续吗？',
      confirmText: '恢复系统默认',
      cancelText: '取消',
      tone: 'danger',
    });
    if (!ok) return;

    setDefaultSaving(true);
    try {
      const res = await updateDefaultNavLayout({ navOrder: [], navHidden: [] });
      if (!res.success) {
        toast.error('恢复失败', res.error?.message || '恢复系统默认失败');
        return;
      }
      setDefaultNavLayoutLocal({
        navOrder: res.data.navOrder,
        navHidden: res.data.navHidden,
      });
      setDefaultDraftOrder(res.data.navOrder);
      setDefaultDraftHidden(res.data.navHidden);
      toast.success('已恢复', '默认导航已回退到系统内置顺序');
    } catch (error) {
      toast.error('恢复失败', error instanceof Error ? error.message : '恢复系统默认失败');
    } finally {
      setDefaultSaving(false);
    }
  }, [setDefaultNavLayoutLocal]);

  const handleApplyToAllUsers = useCallback(async () => {
    const ok = await systemDialog.confirm({
      title: '恢复所有用户导航',
      message: '此操作会清空所有用户的个人导航配置，让他们统一回退到“所有人的默认导航”。确认继续吗？',
      confirmText: '恢复所有用户',
      cancelText: '取消',
      tone: 'danger',
    });
    if (!ok) return;

    setDefaultSaving(true);
    try {
      const res = await applyDefaultNavToAllUsers();
      if (!res.success) {
        toast.error('操作失败', res.error?.message || '恢复所有用户导航失败');
        return;
      }
      await restoreDefault();
      toast.success(
        '已恢复所有用户',
        `本次更新 ${res.data.modifiedCount} 条用户导航记录`
      );
    } catch (error) {
      toast.error('操作失败', error instanceof Error ? error.message : '恢复所有用户导航失败');
    } finally {
      setDefaultSaving(false);
    }
  }, [restoreDefault]);

  return (
    <div className="h-full min-h-0">
      {activeScope === 'mine' && (
        <NavLayoutEditor
          titleNode={scopeSwitcher}
          navOrder={navOrder}
          navHidden={navHidden}
          fallbackNavOrder={defaultNavOrder}
          fallbackNavHidden={defaultNavHidden}
          loaded={loaded}
          saving={saving}
          onChange={setNavLayout}
          onRestore={() => void handleRestoreMine()}
          restoreDisabled={saving}
          restoreLabel="恢复默认"
          restoreTitle="重置为系统标准布局（与登录后默认 sidebar 一致）"
        />
      )}

      {activeScope === 'all' && canManageDefaultNav && (
        <NavLayoutEditor
          titleNode={scopeSwitcher}
          navOrder={defaultDraftOrder}
          navHidden={defaultDraftHidden}
          loaded={loaded}
          saving={defaultSaving}
          saveLabel="处理中..."
          onChange={({ navOrder: nextOrder, navHidden: nextHidden }) => {
            setDefaultDraftOrder(nextOrder);
            setDefaultDraftHidden(nextHidden);
          }}
          onRestore={() => void handleRestoreDefaultNav()}
          restoreDisabled={defaultSaving || !defaultCustomized}
          restoreLabel="恢复系统默认"
          restoreTitle={defaultCustomized ? '清空全局默认导航配置' : '当前已是系统内置默认导航'}
          restoreVariant="danger"
          headerActions={
            <>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void handleApplyToAllUsers()}
                disabled={defaultSaving}
                title="清空所有用户的个人导航配置，统一回退到默认导航"
              >
                <Users size={14} />
                恢复所有用户
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => void handleSaveDefault()}
                disabled={defaultSaving || !defaultDirty}
                title={defaultDirty ? '保存当前默认导航配置' : '当前没有未保存修改'}
              >
                <Save size={14} />
                保存默认导航
              </Button>
            </>
          }
        />
      )}

      {activeScope === 'users' && canManageDefaultNav && (
        <UserNavOverview
          titleNode={scopeSwitcher}
          defaultNavOrder={defaultNavOrder}
          defaultNavHidden={defaultNavHidden}
          onDefaultNavChanged={setDefaultNavLayoutLocal}
        />
      )}
    </div>
  );
}

/**
 * 改过名的 tab 在这里留一条别名。
 *
 * 「首页预览图」并进「系统配图」之后，老书签与老文档里的 `?tab=landing-preview`
 * 会认不出来，被 visibleTab 那道兜底退回第一屏——人点开自己存的链接，落到一个不相干的屏，
 * 而且没有任何提示说它搬到哪去了。一行映射就能免掉这件事。
 *
 * 放在模块顶层而不是组件里：组件内的对象字面量每次渲染都是新的，进 useEffect 依赖
 * 就是一次无意义的重跑。
 */
const TAB_ALIASES: Record<string, string> = { 'landing-preview': 'system-imagery' };

/** 跟着个人账号走的分区；其余是平台级的，按权限出现 */
const PERSONAL_TABS = new Set(['user-space', 'account', 'skin', 'nav-order', 'web-pages']);

export default function SettingsPage() {
  const isMobile = useIsMobile();
  useEdgeToEdgeMain();
  const [searchParams, setSearchParams] = useSearchParams();
  const perms = useAuthStore((s) => s.permissions);
  const isRoot = useAuthStore((s) => s.isRoot);

  const tabs = useMemo(() => {
    const list: TabBarItem[] = [
      { key: 'user-space', label: '我的空间', icon: <Sparkles size={14} /> },
      { key: 'account', label: '账户管理', icon: <UserCircle2 size={14} /> },
      { key: 'skin', label: '皮肤设置', icon: <Palette size={14} /> },
      { key: 'nav-order', label: '导航顺序', icon: <ListOrdered size={14} /> },
      { key: 'web-pages', label: '网页托管', icon: <MessageCircleQuestion size={14} /> },
    ];

    const hasPerm = (perm: string) => isRoot || perms.includes(perm) || perms.includes('super');
    if (hasPerm('assets.read')) list.push({ key: 'assets', label: '资源管理', icon: <Image size={14} /> });
    // 这一屏要三样权限齐了才成立：读 slot 列表（assets.read）、写 slot（assets.write）、
    // 调生图（visual-agent.use，ImageGenController 就是这个门）。只给写权限的话，
    // 入口露出来了、列表拉不到、模型也拉不到，用户看到的是「没配模型」+ 一点就失败。
    if (hasPerm('assets.read') && hasPerm('assets.write') && hasPerm('visual-agent.use')) {
      list.push({ key: 'system-imagery', label: '系统配图', icon: <ImagePlus size={14} /> });
    }
    if (hasPerm('authz.manage')) list.push({ key: 'authz', label: '权限管理', icon: <UserCog size={14} /> });
    if (hasPerm('data.read')) list.push({ key: 'data', label: '数据管理', icon: <Database size={14} /> });
    list.push({ key: 'infra-services', label: '基础设施服务', icon: <Server size={14} /> });
    if (hasPerm('settings.write')) list.push({ key: 'update-accel', label: '更新加速', icon: <Zap size={14} /> });
    if (hasPerm('short-links.manage')) list.push({ key: 'short-links', label: '分享短链', icon: <Link2 size={14} /> });
    if (hasPerm('peer-sync.manage')) list.push({ key: 'peer-sync', label: '系统互联', icon: <Globe size={14} /> });
    return list;
  }, [isRoot, perms]);

  const rawTabFromUrl = searchParams.get('tab') || 'user-space';
  const tabFromUrl = TAB_ALIASES[rawTabFromUrl] ?? rawTabFromUrl;
  const [activeTab, setActiveTab] = useState(tabFromUrl);

  useEffect(() => {
    const raw = searchParams.get('tab');
    const currentTab = raw ? (TAB_ALIASES[raw] ?? raw) : raw;
    if (currentTab && currentTab !== activeTab) {
      setActiveTab(currentTab);
    }
  }, [activeTab, searchParams]);

  /*
   * 渲染的那一屏必须也在**这个人能看的清单**里。
   *
   * 上面按权限筛的是 tab 条，地址栏没经过这道筛：`?tab=system-imagery` 直接打开，
   * 组件照样挂。系统配图那一屏尤其亏——生图只要 visual-agent.use，
   * 于是没有 assets 权限的人也能按下「全部重新生成」，七次计费的生图跑起来，
   * 最后卡在挂槽位那一步全部失败。
   *
   * 兜底就落在这里：认不出的 / 没权限的 tab 一律退回第一屏。
   * 后端每个端点自己也有权限门，这一层是省掉「点了才发现不行」和那七次白花的钱。
   */
  const visibleTab = tabs.some((t) => t.key === activeTab) ? activeTab : tabs[0].key;

  const handleTabChange = (key: string) => {
    setActiveTab(key);
    // tab 切换用 replace：不往 history 堆条目，浏览器/手势返回直接离开本页回真正的上一页
    setSearchParams({ tab: key }, { replace: true });
  };

  return (
    <div className={isMobile ? 'h-full min-h-0 flex flex-col gap-5' : 'flex h-full min-h-0'}>
      {isMobile ? (
        <TabBar items={tabs} activeKey={visibleTab} onChange={handleTabChange} tabGroupLabel="设置分区" />
      ) : (
        /*
         * 桌面用左侧竖排：分区有十几个，横着排会把整条顶栏占满，每个只剩四五个字的宽度，
         * 找一项要从左读到右；再加一个分区就折行。竖排按「个人 / 平台」分两段，一眼扫完。
         */
        <nav
          className="flex w-[200px] shrink-0 flex-col overflow-y-auto px-2.5 pb-4"
          style={{ borderRight: '1px solid var(--border-subtle)', overscrollBehavior: 'contain' }}
          aria-label="设置"
        >
          <div className="flex h-12 shrink-0 items-center justify-between px-2.5">
            <h1 className="m-0 text-[14px] font-semibold text-token-primary">设置</h1>
            <TipsEntryButton compact />
          </div>
          <div role="group" aria-label="设置分区" className="flex flex-col">
            {tabs.map((tab, index) => {
              const active = tab.key === visibleTab;
              const platform = !PERSONAL_TABS.has(tab.key);
              const firstPlatform = platform && index > 0 && PERSONAL_TABS.has(tabs[index - 1].key);
              return (
                <button
                  key={tab.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handleTabChange(tab.key)}
                  className={`flex h-9 shrink-0 cursor-pointer items-center gap-2.5 rounded-[8px] px-2.5 text-left text-[13px] transition-colors ${active ? 'font-semibold' : 'hover-bg-soft'} ${firstPlatform ? 'mt-4' : ''}`}
                  style={active
                    ? { background: 'var(--selection-bg)', color: 'var(--selection-text)' }
                    : { color: 'var(--text-secondary)' }}
                >
                  <span className="flex shrink-0">{tab.icon}</span>
                  <span className="truncate">{tab.label}</span>
                </button>
              );
            })}
          </div>
        </nav>
      )}

      <div
        className={isMobile ? 'flex-1 min-h-0' : 'min-h-0 min-w-0 flex-1 overflow-y-auto p-4'}
        style={isMobile ? undefined : { overscrollBehavior: 'contain' }}
      >
        {visibleTab === 'user-space' && <UserSpaceSettings />}
        {visibleTab === 'account' && <AccountSettings />}
        {visibleTab === 'skin' && <SkinSettings />}
        {visibleTab === 'nav-order' && <NavOrderSettings />}
        {visibleTab === 'web-pages' && <WebPagePreferencesSettings />}
        {visibleTab === 'assets' && <AssetsManagePage />}
        {visibleTab === 'system-imagery' && <SystemImagerySettings />}
        {visibleTab === 'authz' && <AuthzPage />}
        {visibleTab === 'data' && <DataManagePage />}
        {visibleTab === 'infra-services' && <InfraServicesPage />}
        {visibleTab === 'update-accel' && <UpdateAccelerationSettings />}
        {visibleTab === 'short-links' && <ShortLinksAdminSettings />}
        {visibleTab === 'peer-sync' && <PeerNodesSettings />}
      </div>
    </div>
  );
}
