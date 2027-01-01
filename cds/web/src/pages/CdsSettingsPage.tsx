import { consoleAccountIdentity } from '@/lib/consoleIdentity';
import { SettingsDirectory } from '@/pages/cds-settings/SettingsDirectory';
import { useSettingsTabVisibility } from '@/pages/cds-settings/useSettingsTabVisibility';
import { lazy, Suspense, useContext, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { SettingsLoadingContext, SettingsPageSkeleton, SystemSettingsContentSkeleton } from '@/components/skeletons/SettingsSkeleton';
import { Activity, BellRing, Boxes, Database, Github, History, KeyRound, Monitor, Network, Plug, Save, ServerCog, Settings, ShieldAlert, ShieldCheck, TerminalSquare, Timer, Users, Wrench } from 'lucide-react';

import { AppShell, ConsoleAuthContext, Crumb, TopBar, Workspace, canManageSystemSettings, useShellPhone, type ShellAuthStatus } from '@/components/layout/AppShell';
import { DisclosurePanel } from '@/components/ui/disclosure-panel';
import './cds-settings/agent-keys-mobile.css';
import { ButtonSizeProvider } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { fetchAuthPublicStatus, type CdsAuthPublicStatus } from '@/lib/api';
import type { SettingsGroupLabel } from '@/lib/settingsTaxonomy';
import { bottomRightToastStyle } from '@/lib/overlayOffsets';
import { MotionLink, useSurfaceNavigate } from '@/components/layout/RouteMotion';
import { accountViews, availableAccountLogins, readAccountView, type AccountView } from './cds-settings/accountAccess';
import { LoginMethodsTab, MyAccountTab } from './cds-settings/tabs/MyAccountTab';
import './status/monitor-frame.css';
import './cds-settings/account-settings.css';

const AccessKeysTab = lazy(() => import('@/pages/cds-settings/tabs/AccessKeysTab').then((m) => ({ default: m.AccessKeysTab })));
const IdentityTab = lazy(() => import('@/pages/cds-settings/tabs/IdentityTab').then((m) => ({ default: m.IdentityTab })));
const AuthTab = lazy(() => import('@/pages/cds-settings/tabs/AuthTab').then((m) => ({ default: m.AuthTab })));
const UsersTab = lazy(() => import('@/pages/cds-settings/tabs/UsersTab').then((m) => ({ default: m.UsersTab })));
const ActivityTab = lazy(() => import('@/pages/cds-settings/tabs/ActivityTab').then((m) => ({ default: m.ActivityTab })));
const ClusterTab = lazy(() => import('@/pages/cds-settings/tabs/ClusterTab').then((m) => ({ default: m.ClusterTab })));
const ConnectionsTab = lazy(() => import('@/pages/cds-settings/tabs/ConnectionsTab').then((m) => ({ default: m.ConnectionsTab })));
const AlarmNotifyTab = lazy(() => import('@/pages/cds-settings/tabs/AlarmNotifyTab').then((m) => ({ default: m.AlarmNotifyTab })));
const ConfigSnapshotsTab = lazy(() => import('@/pages/cds-settings/tabs/ConfigSnapshotsTab').then((m) => ({ default: m.ConfigSnapshotsTab })));
const GitHubAppTab = lazy(() => import('@/pages/cds-settings/tabs/GitHubAppTab').then((m) => ({ default: m.GitHubAppTab })));
const GitHubAppWhitelistTab = lazy(() => import('@/pages/cds-settings/tabs/GitHubAppWhitelistTab').then((m) => ({ default: m.GitHubAppWhitelistTab })));
const GitHubWebhookLogTab = lazy(() => import('@/pages/cds-settings/tabs/GitHubWebhookLogTab').then((m) => ({ default: m.GitHubWebhookLogTab })));
const GlobalVarsTab = lazy(() => import('@/pages/cds-settings/tabs/GlobalVarsTab').then((m) => ({ default: m.GlobalVarsTab })));
const LoadingPagesTab = lazy(() => import('@/pages/cds-settings/tabs/LoadingPagesTab').then((m) => ({ default: m.LoadingPagesTab })));
const MaintenanceTab = lazy(() => import('@/pages/cds-settings/tabs/MaintenanceTab').then((m) => ({ default: m.MaintenanceTab })));
const SelfUpdateHistoryTab = lazy(() => import('@/pages/cds-settings/tabs/MaintenanceTab').then((m) => ({ default: m.SelfUpdateHistoryTab })));
const DockerNetworkTab = lazy(() => import('@/pages/cds-settings/tabs/MaintenanceTab').then((m) => ({ default: m.DockerNetworkTab })));
const DangerOperationsTab = lazy(() => import('@/pages/cds-settings/tabs/MaintenanceTab').then((m) => ({ default: m.DangerOperationsTab })));
const MirrorTab = lazy(() => import('@/pages/cds-settings/tabs/MirrorTab').then((m) => ({ default: m.MirrorTab })));
const OverviewTab = lazy(() => import('@/pages/cds-settings/tabs/OverviewTab').then((m) => ({ default: m.OverviewTab })));
const RemoteHostsTab = lazy(() => import('@/pages/cds-settings/tabs/RemoteHostsTab').then((m) => ({ default: m.RemoteHostsTab })));
const SchedulerTab = lazy(() => import('@/pages/cds-settings/tabs/SchedulerTab').then((m) => ({ default: m.SchedulerTab })));
const StorageTab = lazy(() => import('@/pages/cds-settings/tabs/StorageTab').then((m) => ({ default: m.StorageTab })));

/*
 * CDS system settings — flattened into 3 semantic groups (接入 / 运行时 /
 * 维护) so the user can find a setting in 3 seconds without scanning seven
 * sibling tabs. The TabsList renders section headers as plain divs between
 * TabsTrigger groups; Radix preserves keyboard nav across triggers.
 */
type TabValue =
  | 'overview'
  | 'auth'
  | 'users'
  | 'my-account'
  | 'activity'
  | 'access-keys'
  | 'identity'
  | 'github'
  | 'github-whitelist'
  | 'webhook-log'
  | 'storage'
  | 'scheduler'
  | 'cluster'
  | 'remote-hosts'
  | 'connections'
  | 'alarm-notify'
  | 'global-vars'
  | 'loading-pages'
  | 'snapshots'
  | 'maintenance'
  | 'update-history'
  | 'docker-network'
  | 'danger';

interface TabItem {
  value: TabValue;
  label: string;
  icon: typeof Settings;
}

interface TabGroup {
  /** 只能用 settingsTaxonomy 词表里的组名；写别的编译不过。 */
  label: SettingsGroupLabel;
  items: TabItem[];
}

// 2026-05-04 用户反馈调整 tab 顺序:
// 「更新与重启」是日常最常用的运维入口(尤其 self-update),提到第一位。
// 「概览」次之,认证 / GitHub 集成 等"接入类"放后面 — 用户进设置页 90%
// 是为了升级 CDS,不该让他们扫到第 7 个 tab 才看到。
const tabGroups: TabGroup[] = [
  {
    label: '常用',
    items: [
      { value: 'maintenance', label: 'CDS 更新', icon: Wrench },
      { value: 'update-history', label: '自更新历史', icon: History },
      { value: 'overview', label: '概览', icon: Settings },
    ],
  },
  {
    // 这是谁、从哪来、谁能进：账号、密钥、权限、GitHub、外部系统
    label: '接入',
    items: [
      { value: 'my-account', label: '个人账号', icon: ShieldCheck },
      { value: 'auth', label: '登录方式', icon: KeyRound },
      { value: 'users', label: '账号与登录', icon: Users },
      // 2026-05-28 删:运维控制台 Tab 与弹窗审批流(OperatorApprovalModal)100%
      // 功能重叠,且暴露面更大。AI 发起请求 → 右下角弹窗 → 一键允许的流程
      // 已覆盖所有 op,Tab 上点击执行的入口反而有误操作风险。后端注册表保留。
      { value: 'access-keys', label: 'Agent Key', icon: KeyRound },
      { value: 'identity', label: '权限总览', icon: Users },
      { value: 'github', label: 'GitHub 集成', icon: Github },
      { value: 'github-whitelist', label: 'GitHub 白名单', icon: ShieldCheck },
      { value: 'connections', label: '外部接入', icon: Plug },
      { value: 'alarm-notify', label: '通知通道', icon: BellRing },
    ],
  },
  {
    // 它怎么跑起来：调度、集群、主机、全局变量、加载页
    label: '运行',
    items: [
      { value: 'scheduler', label: '调度器', icon: Timer },
      { value: 'cluster', label: '集群', icon: Boxes },
      { value: 'remote-hosts', label: '远程主机', icon: ServerCog },
      { value: 'global-vars', label: 'CDS 全局变量', icon: TerminalSquare },
      { value: 'loading-pages', label: '加载页预览', icon: Monitor },
    ],
  },
  {
    // 它的数据放哪：状态存储后端、配置快照
    label: '数据',
    items: [
      { value: 'storage', label: '存储后端', icon: Database },
      { value: 'snapshots', label: '配置快照', icon: Save },
    ],
  },
  {
    // 它跑得怎么样：痕迹、投递日志、容量
    label: '观测',
    items: [
      { value: 'activity', label: '账号审计', icon: Activity },
      { value: 'webhook-log', label: 'Webhook 日志', icon: Activity },
      { value: 'docker-network', label: 'Docker 网络容量', icon: Network },
    ],
  },
  {
    label: '危险区',
    items: [{ value: 'danger', label: '危险操作', icon: ShieldAlert }],
  },
];

const tabs: TabItem[] = tabGroups.flatMap((group) => group.items);

const AUTH_MODE_LABELS: Record<string, string> = {
  github: 'GitHub OAuth',
  basic: '账号密码',
  sso: 'SSO',
  disabled: '未启用',
};

/**
 * 用户管理 / 用户痕迹两个 tab 由 auth-local 路由支撑。是否可用由后端
 * capabilities 明确声明，前端不得再从认证模式名称推断。
 *
 * 2026-08-25 改法修正:此前是「非 github 模式整条 tab 从导航里消失」。用户在
 * basic 部署上看到的现象是「用户管理不见了」,分不清是被砍了、坏了还是被藏了
 * (expectation-management:功能不许无声消失)。现在 tab 永远在,
 * 只是把会 404 的子组件换成这块说明:当前是什么模式、为什么用不了、怎么开。
 */
export function AuthModeGatedNotice({
  feature,
  mode,
  onGoToAuth,
  probeError,
  onRetryProbe,
}: {
  feature: string;
  mode: CdsAuthPublicStatus['mode'] | 'probe-failed' | null;
  onGoToAuth: () => void;
  probeError?: string;
  onRetryProbe?: () => void;
}): JSX.Element {
  if (!mode) return <SettingsTabFallback />;
  if (mode === 'probe-failed') {
    return (
      <div className="space-y-4">
        <div>
          <h3 className="text-base font-semibold">{feature}</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            没能读到这台 CDS 的当前认证模式，所以现在<strong className="text-foreground">无法判断</strong>
            {feature}是否可用——这是探测失败，不是「认证未启用」。请稍后重试；持续失败通常说明 CDS 正在重启，或前面有网关在拦。
          </p>
        </div>
        {/* 原始报错里带着方法、内部端点、状态码、requestId 和服务端返回体——那是排障
            要用的东西，但不该是运维打开这一屏第一眼看到的内容。收进折叠区，并截断，
            上面那句固定文案才是给人看的结论。 */}
        {probeError ? (
          <details className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-3 text-xs">
            <summary className="cursor-pointer text-muted-foreground">诊断详情（排障用）</summary>
            <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all text-muted-foreground">
              {probeError.slice(0, 400)}
            </pre>
          </details>
        ) : null}
        <div className="flex gap-2">
          {onRetryProbe ? (
            <button
              type="button"
              onClick={onRetryProbe}
              className="rounded-md border border-[hsl(var(--hairline))] px-3 py-2 text-sm font-medium hover:border-[hsl(var(--hairline-strong))]"
            >
              重新探测
            </button>
          ) : null}
          <button
            type="button"
            onClick={onGoToAuth}
            className="rounded-md border border-[hsl(var(--hairline))] px-3 py-2 text-sm font-medium hover:border-[hsl(var(--hairline-strong))]"
          >
            去「登录与认证」查看当前状态
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-base font-semibold">{feature}</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          当前认证模式是 <strong className="text-foreground">{AUTH_MODE_LABELS[mode] || mode}</strong>，
          {feature}未启用——不是被隐藏，是这台实例没有开放对应的本地用户能力。
        </p>
      </div>
      {/* SSO 部署的账号在上游身份源里，让他们「改成 github 模式」等于劝人关掉 SSO —— 分开说。 */}
      {mode === 'sso' ? (
        <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-4 text-sm">
          <div className="font-medium">这台 CDS 的账号在上游身份源里管理</div>
          <p className="mt-2 text-muted-foreground">
            用户的新增、停用与密码都归发起 SSO 的那套系统管，CDS 侧不再维护第二份账号表，所以本页没有可管理的对象。
            如需 CDS 自己管理本地账号，应另行启用账号密码能力，而不是替换现有 SSO 身份源。
          </p>
        </div>
      ) : (
        <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-4 text-sm">
          <div className="font-medium">要启用多用户</div>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-muted-foreground">
            <li>
              配置 <code className="text-foreground">CDS_USERNAME</code> /{' '}
              <code className="text-foreground">CDS_PASSWORD</code> 启用账号密码模式；GitHub OAuth 只是可选登录方式
            </li>
            <li>生产环境使用持久化认证存储；原始账号登录后即为系统管理员</li>
            <li>回到本页即可创建账号、禁用账号、重置密码，并查看用户痕迹</li>
          </ol>
        </div>
      )}
      <button
        type="button"
        onClick={onGoToAuth}
        className="rounded-md border border-[hsl(var(--hairline))] px-3 py-2 text-sm font-medium hover:border-[hsl(var(--hairline-strong))]"
      >
        去「登录与认证」查看当前状态
      </button>
    </div>
  );
}

function getInitialTab(): TabValue {
  const hash = window.location.hash.replace(/^#/, '');
  // 2026-05-04:默认从 'overview' 改 'maintenance' — 用户进设置页 90%
  // 是为了 self-update,不让他多点一次。仍尊重 #hash 直链。
  if (tabs.some((tab) => tab.value === hash)) return hash as TabValue;
  // 2026-07-09 兼容 ?tab= 深链:曾有引导链接写成 ?tab=remote-hosts,本页只认
  // #hash 导致新用户落到默认 tab、引导断头。规范写法仍是 #hash,query 作 fallback。
  const queryTab = new URLSearchParams(window.location.search).get('tab') || '';
  if (tabs.some((tab) => tab.value === queryTab)) return queryTab as TabValue;
  return 'maintenance';
}

function SettingsTabFallback({ tab = 'auth', accountView }: { tab?: TabValue; accountView?: AccountView }): JSX.Element {
  return <SystemSettingsContentSkeleton tab={tab} accountView={accountView} />;
}

export function settingsTitleForViewer(status: ShellAuthStatus | null): string {
  return status?.user && !canManageSystemSettings(status) ? '个人痕迹' : '系统设置';
}

export function settingsTabForViewer(requested: TabValue, canManageSettings: boolean): TabValue {
  if (canManageSettings || requested === 'my-account' || requested === 'activity') return requested;
  return 'activity';
}

export function CdsSettingsPage(): JSX.Element {
  const [requestedTab, setActiveTab] = useState<TabValue>(() => getInitialTab());
  const [searchParams] = useSearchParams();
  const navigate = useSurfaceNavigate();
  const accountView = readAccountView(searchParams);
  const searchForView = (view: AccountView, selectedId?: string): URLSearchParams => {
    const next = new URLSearchParams(searchParams);
    next.set('accountView', view);
    next.delete('accountSelection');
    if (selectedId) next.set('accountSelection', selectedId);
    return next;
  };
  const selectAccountView = (view: AccountView, selectedId?: string): void => {
    navigate({ search: `?${searchForView(view, selectedId)}`, hash: '#users' });
  };
  const { status: viewerStatus, pending: viewerPending, retry: retryViewer } = useContext(ConsoleAuthContext);
  const canManageSettings = canManageSystemSettings(viewerStatus);
  const activeTab = settingsTabForViewer(requestedTab, canManageSettings);
  const phoneKeys = useShellPhone() && activeTab === 'access-keys';
  const [keyActions, setKeyActions] = useState<HTMLDivElement | null>(null);
  const tabsListRef = useSettingsTabVisibility(activeTab);
  const [toast, setToast] = useState('');
  // null = 探测中;'probe-failed' = 没问出来。**探测失败不等于「认证未启用」**:
  // 把失败当成 disabled，会让一台其实跑在 GitHub 模式的实例被告知「认证没开、去改
  // CDS_AUTH_MODE 再重启」——拿推断出来的模式当权威结论，正是 expectation-management
  // 要治的那种失控。所以失败单列一态，给可重试的诊断而不是编一个模式。
  const [authMode, setAuthMode] = useState<CdsAuthPublicStatus['mode'] | 'probe-failed' | null>(null);
  const [authStatus, setAuthStatus] = useState<CdsAuthPublicStatus | null>(null);
  const [authProbeError, setAuthProbeError] = useState('');
  const [authProbeSeq, setAuthProbeSeq] = useState(0);
  const authCapabilities = authStatus?.capabilities;
  const usersVisible = authCapabilities?.userManagement === true;
  const activityVisible = authCapabilities?.userActivity === true;
  const loginMethods = authStatus ? <LoginMethodsTab loginMethods={authStatus.loginMethods}
    accountProviders={authStatus.accountProviders} canListAccounts={usersVisible} /> : null;

  useEffect(() => {
    let alive = true;
    // /api/auth/public-status 在所有认证模式下都挂载(server.ts:1802,早于 github-only 块),
    // 是判定当前模式的权威且安全入口。
    setAuthMode(null);
    setAuthStatus(null);
    fetchAuthPublicStatus()
      .then((status) => {
        if (alive) {
          setAuthMode(status.mode);
          setAuthStatus(status);
          setAuthProbeError('');
        }
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setAuthMode('probe-failed');
        setAuthProbeError(err instanceof Error ? err.message : String(err));
      });
    return () => { alive = false; };
  }, [authProbeSeq]);

  const visibleTabGroups = canManageSettings ? tabGroups : [
    { label: '接入', items: tabs.filter(tab => tab.value === 'my-account') },
    { label: '观测', items: tabs.filter(tab => tab.value === 'activity') },
  ] satisfies TabGroup[];
  const directory = <SettingsDirectory groups={visibleTabGroups} value={activeTab} label="CDS 系统设置目录"
    compact={phoneKeys} minHeight={['users', 'auth', 'my-account', 'activity'].includes(activeTab) ? 52 : undefined}
    onChange={value => setActiveTab(value as TabValue)} />;

  useEffect(() => {
    if (!viewerStatus) return;
    window.history.replaceState(window.history.state, '', `#${activeTab}`);
  }, [activeTab, viewerStatus]);

  useEffect(() => {
    const syncFromHash = () => setActiveTab(getInitialTab());
    window.addEventListener('hashchange', syncFromHash);
    return () => window.removeEventListener('hashchange', syncFromHash);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(''), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  return (
    <AppShell
      active="cds-settings"
      topbar={
        <TopBar
          mobilePrimary={phoneKeys ? <div className="ak-actions" ref={setKeyActions} /> : undefined}
          left={phoneKeys ? directory :
            <Crumb
              items={[
                { label: 'CDS', href: '/project-list' },
                { label: settingsTitleForViewer(viewerStatus) },
                ...(activeTab === 'users' ? [{ label: '账号与登录' }] : []),
              ]}
            />
          }
          center={activeTab === 'users' && canManageSettings ? (
            <nav aria-label="账号与登录视图" className="monitor-view-nav account-access-view-nav">
              {accountViews.map(([view, label]) => (
                <MotionLink key={view} aria-current={accountView === view ? 'page' : undefined}
                  to={{ search: `?${searchForView(view)}`, hash: '#users' }}>{label}</MotionLink>
              ))}
            </nav>
          ) : undefined}
        />
      }
    >
      {/* 与项目设置页同一套满铺外壳：两个设置页此前一个 1440 居中、一个 1240 居中，
          宽度本来就不一致；项目设置改成满铺后若只搬一半，反而更割裂。 */}
      <Workspace fluid className="cds-workspace--fill cds-workspace--bleed">
        {authMode === 'probe-failed' ? (
          <AuthModeGatedNotice feature="设置页面" mode="probe-failed" probeError={authProbeError}
            onRetryProbe={() => setAuthProbeSeq(n => n + 1)} onGoToAuth={() => setActiveTab('auth')} />
        ) : !viewerPending && !viewerStatus ? (
          <section role="alert" className="space-y-3 p-6 text-sm">
            <p>登录状态暂时无法确认，请重试。</p>
            <button type="button" className="text-primary underline" onClick={retryViewer}>重新检查登录状态</button>
          </section>
        ) : viewerPending || !viewerStatus || !authCapabilities ? <SettingsPageSkeleton personal={!!viewerStatus && !canManageSettings} systemTab={activeTab} accountView={accountView} /> : (
        <Tabs
          value={activeTab}
          onValueChange={(value) => setActiveTab(value as TabValue)}
          className="cds-settings-shell"
        >
          <div className={phoneKeys ? 'cds-settings-layout ak-phone-layout' : 'cds-settings-layout'}>
            {phoneKeys ? null : directory}
              <div className="cds-settings-desktop-directory">
              <TabsList ref={tabsListRef} aria-label="CDS 系统设置分区" className="cds-settings-nav cds-settings-rail">
              <div className="cds-settings-rail-head">
                <div className="text-sm font-semibold">{canManageSettings ? 'CDS 系统设置' : '个人设置'}</div>
                <div className="truncate font-mono text-[0.6875rem] text-muted-foreground">{canManageSettings ? 'system' : 'account'}</div>
              </div>
              {visibleTabGroups.map((group, groupIdx) => (
                <div key={group.label} className={`cds-settings-nav-group ${groupIdx === 0 ? '' : 'mt-3'}`}>
                  <div className="cds-settings-nav-group-label px-2 pb-1.5 pt-1 text-[0.6875rem] font-semibold uppercase tracking-wider text-muted-foreground/80">
                    {group.label}
                  </div>
                  {group.items.map((tab) => {
                    const Icon = tab.icon;
                    return (
                      <TabsTrigger key={tab.value} value={tab.value} className="cds-settings-nav-trigger">
                        <Icon className="h-4 w-4 shrink-0" />
                        <span className="truncate">{tab.label}</span>
                      </TabsTrigger>
                    );
                  })}
                </div>
              ))}
            </TabsList>
              </div>

            <div className="cds-settings-content min-w-0">
              <ButtonSizeProvider value="sm">
              <div className="cds-settings-section-body">
              <SettingsLoadingContext.Provider value={true}>
              <Suspense fallback={<SettingsTabFallback tab={activeTab} accountView={accountView} />}>
                <TabsContent value="overview">
                  {activeTab === 'overview' ? <OverviewTab /> : null}
                </TabsContent>
                <TabsContent value="auth">
                  {activeTab === 'auth' && authStatus
                    ? canManageSettings ? <AuthTab>{loginMethods}</AuthTab> : loginMethods
                    : null}
                </TabsContent>
                <TabsContent value="my-account">
                  {activeTab === 'my-account' && authStatus ? (
                    <MyAccountTab key={consoleAccountIdentity(viewerStatus) || 'unconfirmed'}
                      loginMethods={authStatus.loginMethods} accountProviders={authStatus.accountProviders} />
                  ) : null}
                </TabsContent>
                <TabsContent value="users">
                  {activeTab !== 'users' ? null : usersVisible && authStatus ? (
                    <UsersTab
                      onToast={setToast}
                      durableUsers={authCapabilities?.durableUsers === true}
                      availableLogins={availableAccountLogins(authStatus.loginMethods, authStatus.accountProviders)}
                      view={accountView}
                      changeView={selectAccountView}
                      selectionId={searchParams.get('accountSelection') ?? undefined}
                    />
                  ) : (
                    <AuthModeGatedNotice
                      feature="用户管理"
                      mode={authMode}
                      probeError={authProbeError}
                      onRetryProbe={() => setAuthProbeSeq((n) => n + 1)}
                      onGoToAuth={() => setActiveTab('auth')}
                    />
                  )}
                </TabsContent>
                <TabsContent value="activity">
                  {activeTab !== 'activity' ? null : activityVisible ? (
                    <ActivityTab key={consoleAccountIdentity(viewerStatus) || 'unconfirmed'} canViewAll={canManageSettings}
                      canFilterAccounts={canManageSettings && viewerStatus?.user?.authProvider !== 'sso'} />
                  ) : !canManageSettings ? (
                    <p className="text-sm text-muted-foreground">当前认证方式不提供个人操作记录，请联系系统管理员。</p>
                  ) : (
                    <AuthModeGatedNotice
                      feature="用户痕迹"
                      mode={authMode}
                      probeError={authProbeError}
                      onRetryProbe={() => setAuthProbeSeq((n) => n + 1)}
                      onGoToAuth={() => setActiveTab('auth')}
                    />
                  )}
                </TabsContent>
                <TabsContent value="access-keys">
                  {activeTab === 'access-keys' ? <AccessKeysTab onToast={setToast} mobileActions={phoneKeys ? keyActions : null} /> : null}
                </TabsContent>
                <TabsContent value="identity">
                  {activeTab === 'identity' ? <IdentityTab onToast={setToast} /> : null}
                </TabsContent>
                <TabsContent value="github">
                  {activeTab === 'github' ? <GitHubAppTab onToast={setToast} /> : null}
                </TabsContent>
                <TabsContent value="github-whitelist">
                  {activeTab === 'github-whitelist' ? <GitHubAppWhitelistTab onToast={setToast} /> : null}
                </TabsContent>
                <TabsContent value="webhook-log">
                  {activeTab === 'webhook-log' ? <GitHubWebhookLogTab onToast={setToast} /> : null}
                </TabsContent>
                <TabsContent value="storage">
                  {activeTab === 'storage' ? <StorageTab /> : null}
                </TabsContent>
                <TabsContent value="scheduler">
                  {activeTab === 'scheduler' ? <SchedulerTab onToast={setToast} /> : null}
                </TabsContent>
                <TabsContent value="cluster">
                  {activeTab === 'cluster' ? <ClusterTab /> : null}
                </TabsContent>
                <TabsContent value="remote-hosts">
                  {activeTab === 'remote-hosts' ? <RemoteHostsTab onToast={setToast} /> : null}
                </TabsContent>
                <TabsContent value="connections">
                  {activeTab === 'connections' ? <ConnectionsTab onToast={setToast} /> : null}
                </TabsContent>
                <TabsContent value="alarm-notify">
                  {activeTab === 'alarm-notify' ? <AlarmNotifyTab /> : null}
                </TabsContent>
                <TabsContent value="global-vars">
                  {activeTab === 'global-vars' ? <GlobalVarsTab onToast={setToast} /> : null}
                </TabsContent>
                <TabsContent value="loading-pages">
                  {activeTab === 'loading-pages' ? <LoadingPagesTab /> : null}
                </TabsContent>
                <TabsContent value="snapshots">
                  {activeTab === 'snapshots' ? <ConfigSnapshotsTab onToast={setToast} /> : null}
                </TabsContent>
                <TabsContent value="maintenance">
                  {activeTab === 'maintenance' ? (
                    <div className="space-y-3">
                      <MaintenanceTab onToast={setToast} onOpenHistory={() => setActiveTab('update-history')} />
                      <DisclosurePanel variant="borderless" title="镜像与外观" subtitle="镜像加速和浏览器标签设置">
                        <MirrorTab />
                      </DisclosurePanel>
                    </div>
                  ) : null}
                </TabsContent>
                <TabsContent value="update-history">
                  {activeTab === 'update-history' ? <SelfUpdateHistoryTab /> : null}
                </TabsContent>
                <TabsContent value="docker-network">
                  {activeTab === 'docker-network' ? <DockerNetworkTab /> : null}
                </TabsContent>
                <TabsContent value="danger">
                  {activeTab === 'danger' ? <DangerOperationsTab onToast={setToast} /> : null}
                </TabsContent>
              </Suspense>
              </SettingsLoadingContext.Provider>
              </div>
              </ButtonSizeProvider>
            </div>
          </div>
        </Tabs>
        )}

        {toast ? (
          <div
            className="fixed z-50 max-w-sm rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-4 py-3 text-sm shadow-lg"
            style={bottomRightToastStyle}
            role="status"
          >
            {toast}
          </div>
        ) : null}
      </Workspace>
    </AppShell>
  );
}
