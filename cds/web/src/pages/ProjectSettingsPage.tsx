import { useCdsDialog } from '@/components/ui/cds-dialog';
import { ConfirmAction } from '@/components/ui/confirm-action';
import { SettingsDirectory } from '@/pages/cds-settings/SettingsDirectory';
import { useSettingsTabVisibility } from '@/pages/cds-settings/useSettingsTabVisibility';
import { MotionLink as Link } from '@/components/layout/RouteMotion';
import { ProjectSettingsRefreshContext, useProjectSettingsRefresh, useSettingsReadRequest, type SettingsRead, mergeCleanSettings } from '@/components/project/ProjectSettingsRefresh';
import { SettingsPageSkeleton } from '@/components/skeletons/SettingsSkeleton';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  BarChart3,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  DatabaseZap,
  Download,
  Eye,
  FileText,
  GitBranch,
  Github,
  HardDrive,
  Link2,
  Loader2,
  Plug,
  RefreshCw,
  Rocket,
  Save,
  Send,
  Server,
  Plus,
  ShieldCheck,
  Settings,
  TerminalSquare,
  Trash2,
  Unlink,
  Upload,
  Wrench,
} from 'lucide-react';

import { AppShell, Crumb, TopBar, Workspace } from '@/components/layout/AppShell';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { apiRequest, apiUrl, ApiError } from '@/lib/api';
import { EnvEditor } from '@/pages/cds-settings/EnvEditor';
import { CodePill, ErrorBlock, LoadingBlock, MetricTile, Section } from '@/pages/cds-settings/components';
import { EnvSetupDialog } from '@/components/env/EnvSetupDialog';
import { CommentTemplateTab } from '@/pages/project-settings/CommentTemplateTab';
import { BackupTab } from '@/pages/project-settings/BackupTab';
import { DbIsolationTab } from '@/pages/project-settings/DbIsolationTab';
import { RegistryCredentialsSection } from '@/pages/project-settings/RegistryCredentialsSection';
import type { SettingsGroupLabel } from '@/lib/settingsTaxonomy';
import { resolveProjectSettingsTab } from '@/lib/settingsSearchIndex';
import { bottomRightToastStyle } from '@/lib/overlayOffsets';
import { RepoSharingBanner, RepoSharingConfirmBody, type RepoSharing } from '@/components/project/RepoSharing';
import { ProjectIdentityHistory } from '@/components/project/ProjectIdentityHistory';
import { BuildScopeDialog } from '@/components/project/BuildScopeDialog';

interface ProjectSummary {
  id: string;
  slug: string;
  name: string;
  aliasName?: string;
  identityVersion?: string;
  /** 项目声明的 Agent 角色（GET /api/projects 带出）；未声明时缺省。 */
  agentProfile?: { role: string; experience: string; cardTitle?: string };
  resourceChipDisplay?: ResourceChipDisplay;
  description?: string;
  kind?: string;
  gitRepoUrl?: string;
  dockerNetwork?: string;
  legacyFlag?: boolean;
  createdAt?: string;
  updatedAt?: string;
  autoSmokeEnabled?: boolean;
  agentPrebuiltOnly?: boolean;
  githubExpressLocked?: boolean;
  inheritGlobalEnv?: boolean;
  branchCount?: number;
  runningBranchCount?: number;
  runningServiceCount?: number;
  lastDeployedAt?: string | null;
  deployCount?: number;
  pullCount?: number;
  stopCount?: number;
  aiOpCount?: number;
  debugCount?: number;
  lastDeployAt?: string | null;
  lastAiOccupantAt?: string | null;
  githubRepoFullName?: string;
  githubInstallationId?: number;
  githubAutoDeploy?: boolean;
  githubLinkedAt?: string;
  githubBotPushFilterEnabled?: boolean;
  /** 发布首启就绪探测下限（秒，0 = 用系统默认 1200）。仅部署路径生效。 */
  deployReadinessFloorSeconds?: number;
  githubEventPolicy?: GithubEventPolicy;
  defaultDeployModes?: Record<string, string>;
  /** 2026-05-14: 部署成 running 后 N 分钟自动切到发布版（0=关）。 */
  autoPublishAfterMinutes?: number;
  /** Deprecated: 项目级自动停止已收敛到系统调度器，保存生命周期时会清零。 */
  autoStopAfterMinutes?: number;
  /** 2026-09-02：这个仓库还喂着哪些别的项目（同仓 < 2 个时后端给 null）。 */
  repoSharing?: RepoSharing | null;
}

type ResourceChipDisplay = {
  icon?: boolean;
  name?: boolean;
  port?: boolean;
};

const DEFAULT_RESOURCE_CHIP_DISPLAY: Required<ResourceChipDisplay> = {
  icon: true,
  name: false,
  port: true,
};

function normalizeResourceChipDisplay(display?: ResourceChipDisplay): Required<ResourceChipDisplay> {
  const next = {
    icon: display?.icon !== false,
    name: display?.name === true,
    port: display?.port !== false,
  };
  return next.icon || next.name || next.port ? next : DEFAULT_RESOURCE_CHIP_DISPLAY;
}

interface BuildProfileSummary {
  githubExpressLocked?: boolean;
  id: string;
  name: string;
  /** 构建配置自己的基线模式：新分支默认里「跟随构建配置」用的就是它 */
  activeDeployMode?: string;
  deployModes?: Record<string, { label?: string; prebuilt?: boolean }>;
}

/**
 * 新分支默认运行模式下拉里的「跟随构建配置」（2026-10-08）。
 *
 * defaultDeployModes 里「键不存在」与「键为空串」是两回事：缺键 = 新分支沿用构建配置的基线模式；
 * 空串会被原样拷进分支覆盖 = 强制源码，哪怕基线是极速版。这一页以前保存时给**每个**服务都写，
 * 没选过的写成空串、下拉里还叫「源码默认」——mdimp 六个基线是极速版的服务就这样在每条新分支里
 * 被悄悄改成了源码编译。现在没选过的服务一律不写，下拉里明示基线是什么。
 */
const FOLLOW_PROFILE_BASELINE = '__follow_profile_baseline__';

function defaultModeSelection(saved: Record<string, string>, profileId: string): string {
  return Object.prototype.hasOwnProperty.call(saved, profileId) ? saved[profileId] : FOLLOW_PROFILE_BASELINE;
}

function profileModeLabel(profile: BuildProfileSummary, modeId: string | undefined): string {
  if (!modeId) return '热加载 / 源码';
  return profile.deployModes?.[modeId]?.label || modeId;
}

function isPrebuiltModeOf(profile: BuildProfileSummary, modeId: string | undefined): boolean {
  return Boolean(modeId && profile.deployModes?.[modeId]?.prebuilt);
}

interface BuildProfilesResponse {
  profiles: BuildProfileSummary[];
}

interface ProjectSaveResponse {
  project: ProjectSummary;
}

interface BranchSummary {
  id?: string;
  branch?: string;
  deployCount?: number;
  pullCount?: number;
  stopCount?: number;
  aiOpCount?: number;
  debugCount?: number;
  lastDeployAt?: string | null;
}

interface BranchesResponse {
  branches: BranchSummary[];
}

interface ActivityLogEntry {
  /** 自增 id(<projectId>:<seq>),前端 dedupe key */
  id?: string;
  at: string;
  type: string;
  actor?: string;
  branchName?: string;
  branchId?: string;
  note?: string;
}

interface ActivityLogsResponse {
  logs: ActivityLogEntry[];
  total: number;
}

interface GithubEventPolicy {
  push?: boolean;
  delete?: boolean;
  prOpen?: boolean;
  prClose?: boolean;
  slashCommand?: boolean;
}

interface GithubAppStatus {
  configured: boolean;
  appId?: string | number;
  appSlug?: string | null;
  installUrl?: string | null;
  publicBaseUrl?: string | null;
  webhookUrl?: string | null;
}

interface GithubInstallation {
  id: number;
  account: {
    login: string;
    type?: string;
    avatarUrl?: string;
  };
  repositorySelection?: string;
}

interface GithubRepo {
  fullName: string;
  private?: boolean;
  defaultBranch?: string;
}

interface GithubInstallationsResponse {
  installations: GithubInstallation[];
}

interface GithubReposResponse {
  repos: GithubRepo[];
}

interface GithubLinkResponse {
  project: ProjectSummary;
}

interface CacheDirInfo {
  name: string;
  hostPath: string;
  containerPath: string;
  exists: boolean;
  sizeBytes: number | null;
  fileCount: number | null;
  lastModified: string | null;
  usedByProfiles: string[];
}

interface CacheStatusResponse {
  cacheBase: string;
  projectSlug: string;
  caches: CacheDirInfo[];
  orphans: CacheDirInfo[];
  totalBytes: number;
  totalBytesHuman: string;
  warnings: string[];
}

interface CacheRepairResponse {
  repaired: boolean;
  actionsCount: number;
  message: string;
}

interface CacheImportResponse {
  imported: boolean;
  path: string;
  sizeBytes: number | null;
  sizeBytesHuman: string | null;
  fileCount: number | null;
  message: string;
}

type ProjectState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; project: ProjectSummary };

/*
 * Project settings — flattened into 3 semantic groups (接入 / 运行时 / 危险区)
 * matching the CDS system settings page. The TabsList renders section headers
 * between TabsTrigger groups so users can find a setting in 3 seconds.
 */
type TabValue =
  | 'general'
  | 'github'
  | 'comment-template'
  | 'env'
  | 'runtime-defaults'
  | 'delivery'
  | 'compose'
  | 'db-isolation'
  | 'infra'
  | 'storage'
  | 'backup'
  | 'migration'
  | 'cache'
  | 'stats'
  | 'activity'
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

/*
 * 分组按「用户来这里要回答的问题」切，组名与顺序来自 settingsTaxonomy（与系统设置共用）。
 * 2026-09-02 之前 11 个页签全塞在「运行时」里，环境变量、备份、统计混在一起；现在
 * 运行 = 它怎么跑起来，数据 = 它的数据放哪 / 分不分 / 备不备 / 搬不搬，观测 = 它跑得怎么样。
 * 新增页签先回答它属于哪个问题，再落组（见 web/src/lib/settingsTaxonomy.ts）。
 */
const tabGroups: TabGroup[] = [
  {
    label: '接入',
    items: [
      { value: 'general', label: '基础信息', icon: Settings },
      { value: 'github', label: 'GitHub', icon: Github },
      { value: 'comment-template', label: '评论模板', icon: FileText },
    ],
  },
  {
    label: '运行',
    items: [
      { value: 'compose', label: '项目配置', icon: FileText },
      { value: 'env', label: '项目环境变量', icon: TerminalSquare },
      { value: 'runtime-defaults', label: '新分支默认', icon: Rocket },
      { value: 'delivery', label: '交付模式', icon: Server },
    ],
  },
  {
    label: '数据',
    items: [
      { value: 'db-isolation', label: '数据库隔离', icon: DatabaseZap },
      { value: 'infra', label: '基础设施', icon: Plug },
      { value: 'storage', label: '存储', icon: Database },
      { value: 'backup', label: '周期备份', icon: ShieldCheck },
      { value: 'migration', label: '迁移', icon: Send },
      { value: 'cache', label: '缓存诊断', icon: HardDrive },
    ],
  },
  {
    label: '观测',
    items: [
      { value: 'stats', label: '统计', icon: BarChart3 },
      { value: 'activity', label: '活动日志', icon: Activity },
    ],
  },
  {
    label: '危险区',
    items: [{ value: 'danger', label: '删除项目', icon: Trash2 }],
  },
];

const inputClass =
  'h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none ring-offset-background focus-visible:ring-2 focus-visible:ring-ring';
const monoInputClass = `${inputClass} font-mono`;
const textareaClass =
  'min-h-24 w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm outline-none ring-offset-background focus-visible:ring-2 focus-visible:ring-ring';

/** 角色 id 转中文名。项目未声明角色时右列不显示这一行，不猜。 */
const AGENT_ROLE_LABELS: Record<string, string> = {
  pm: '产品经理',
  owner: '业务专家 / 需求专家',
  'domain-expert': '领域专家',
  dev: '开发',
  qa: '测试与验收',
};

function agentRoleLabel(role: string): string {
  return AGENT_ROLE_LABELS[role] || role;
}

function displayName(project: ProjectSummary): string {
  return project.aliasName || project.name || project.slug || project.id;
}

function getInitialTab(): TabValue {
  return resolveProjectSettingsTab(window.location.search, window.location.hash) as TabValue;
}

function formatDate(value?: string | null): string {
  if (!value) return '暂无';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '暂无';
  return date.toLocaleString();
}

function formatBytes(value?: number | null): string {
  if (value == null) return '暂无';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function numberValue(value?: number): number {
  return Number.isFinite(value) ? Number(value) : 0;
}

function messageFromError(err: unknown): string {
  return err instanceof ApiError ? err.message : String(err);
}

/**
 * 保存接口回的项目对象没有 `repoSharing`（那是 GET 才做的富化），直接拿它替换页面
 * 状态会让同仓横幅在保存之后凭空消失。这里只做一件事：新对象没带这段富化时，把上
 * 一次的值原样留着，别让它掉。权威值由调用方随后静默重取。
 *
 * 单独抽出来是为了能直接断言这个行为——它藏在 useState 的更新函数里就只能靠源码扫描
 * 证明「写在那儿」，证明不了「算得对」。
 */
export function preserveRepoSharing(
  prev: ProjectSummary | null,
  next: ProjectSummary,
): ProjectSummary {
  if (!prev || prev.id !== next.id) return next;
  // 新对象自己带了（哪怕是 undefined 以外的空值）就以它为准，不要拿旧的盖新的
  if (next.repoSharing !== undefined) return next;
  if (prev.repoSharing === undefined) return next;
  return { ...next, repoSharing: prev.repoSharing };
}

function useProject(projectId: string | undefined): {
  state: ProjectState;
  refresh: () => Promise<void>;
  setProject: (project: ProjectSummary) => void;
  refreshing: boolean;
  refreshError: string;
} {
  const [state, setState] = useState<ProjectState>({ status: 'loading' });
  const request = useRef<AbortController | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');

  const refresh = useCallback(async () => {
    if (!projectId) {
      setState({ status: 'error', message: '缺少项目 ID' });
      return;
    }
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setRefreshing(true);
    setRefreshError('');
    setState(prev => prev.status === 'ok' && prev.project.id === projectId ? prev : { status: 'loading' });
    try {
      const project = await apiRequest<ProjectSummary>(`/api/projects/${encodeURIComponent(projectId)}`, { signal: controller.signal });
      if (!controller.signal.aborted) setState({ status: 'ok', project });
    } catch (err) {
      if (!controller.signal.aborted) {
        const message = messageFromError(err);
        setRefreshError(message);
        setState(prev => prev.status === 'ok' && prev.project.id === projectId ? prev : { status: 'error', message });
      }
    } finally {
      if (!controller.signal.aborted) setRefreshing(false);
    }
  }, [projectId]);

  /**
   * 静默重取「只有 GET 才带」的富化字段（`repoSharing`）。
   *
   * 各个保存接口回的是裸 Project / toSummary，没有这一段——直接拿它整体替换页面状态，
   * 同仓横幅就会在保存之后凭空消失，直到用户手动刷新（2026-09-02 Codex P2）。绑仓库
   * 那条更糟：正是「这一刻该出现横幅」的操作，把横幅弄没了。
   *
   * 不走 `refresh()`：那会把状态打回 loading，整页闪一下（expectation-management
   * 里的「变化必须可感知」反面：凭空消失再凭空出现）。这里只补差，不动 status。
   */
  const reloadSharing = useCallback(async () => {
    if (!projectId) return;
    try {
      const fresh = await apiRequest<ProjectSummary>(`/api/projects/${encodeURIComponent(projectId)}`);
      setState((prev) => (prev.status === 'ok' && prev.project.id === fresh.id
        ? { status: 'ok', project: { ...prev.project, repoSharing: fresh.repoSharing } }
        : prev));
    } catch {
      // 富化字段取不到就维持现状，不要因此打断刚刚成功的那次保存
    }
  }, [projectId]);

  useEffect(() => {
    void refresh();
    return () => request.current?.abort();
  }, [refresh]);

  return {
    state: state.status === 'ok' && state.project.id !== projectId ? { status: 'loading' } : state,
    refresh,
    refreshing,
    refreshError,
    /*
     * 收在这一处，而不是让每个保存回调各自记得补 —— 保存路径有十来条，
     * 「同一份处理抄十遍、改一处忘九处」在这个 PR 里已经栽过好几次。
     * 先带着旧值落地（不闪），再静默取权威值（绑/解绑之后事实变了也能跟上）。
     */
    setProject: (project) => {
      // 保存结果比保存前发出的 GET 更新；不允许旧快照覆盖刚接受的写入。
      request.current?.abort();
      setRefreshing(false);
      setRefreshError('');
      setState((prev) => ({
        status: 'ok',
        project: preserveRepoSharing(prev.status === 'ok' ? prev.project : null, project),
      }));
      void reloadSharing();
    },
  };
}

export function ProjectSettingsPage(): JSX.Element {
  const { projectId } = useParams<{ projectId: string }>();
  const fromBranch = new URLSearchParams(window.location.search).get('fromBranch');
  const returnToBranch = `/branches/${encodeURIComponent(projectId || '')}${fromBranch ? `?branch=${encodeURIComponent(fromBranch)}&branchTab=config&configSection=settings` : ''}`;
  const { state, refresh: refreshProject, setProject, refreshing: refreshingProject, refreshError } = useProject(projectId);
  const reads = useRef(new Set<SettingsRead>());
  const registerRead = useCallback((read: SettingsRead) => {
    reads.current.add(read);
    return () => { reads.current.delete(read); };
  }, []);
  const [refreshingTabs, setRefreshingTabs] = useState(false);
  const [tabRefreshError, setTabRefreshError] = useState('');
  const refreshSequence = useRef(0);
  useEffect(() => {
    setRefreshingTabs(false); setTabRefreshError('');
    return () => { refreshSequence.current++; };
  }, [projectId]);
  const refresh = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    setRefreshingTabs(true);
    setTabRefreshError('');
    try {
      const results = await Promise.allSettled([refreshProject(), ...Array.from(reads.current, read => read())]);
      if (sequence !== refreshSequence.current) return;
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) setTabRefreshError(messageFromError(failed.reason));
    } finally {
      if (sequence === refreshSequence.current) setRefreshingTabs(false);
    }
  }, [refreshProject]);
  const refreshing = refreshingProject || refreshingTabs;
  const [activeTab, setActiveTab] = useState<TabValue>(() => getInitialTab());
  const tabsListRef = useSettingsTabVisibility(activeTab);
  const [toast, setToast] = useState('');
  const [scopeDialogOpen, setScopeDialogOpen] = useState(false);
  const [applyingScope, setApplyingScope] = useState(false);

  /**
   * 一键采纳系统给的范围建议。系统看得出本项目待在哪个目录，也说得出凭什么，
   * 所以这里只要一次确认，不必让用户去对话框里再挑一遍。
   */
  async function applyScopeSuggestion(): Promise<void> {
    if (!projectId) return;
    setApplyingScope(true);
    try {
      const res = await apiRequest<{ applied: Array<{ profileId: string }>; scope: string[] }>(
        `/api/projects/${encodeURIComponent(projectId)}/scope-options/apply`,
        { method: 'POST' },
      );
      setToast(`已固定为 ${res.scope.join('、')}；下次推送生效`);
      await refresh();
    } catch (err) {
      setToast(messageFromError(err));
    } finally {
      setApplyingScope(false);
    }
  }

  useEffect(() => {
    window.history.replaceState(window.history.state, '', `#${activeTab}`);
  }, [activeTab]);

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

  const project = state.status === 'ok' ? state.project : null;
  const title = project ? displayName(project) : projectId || '项目';

  /*
   * Render — Week 4.6 visual rebuild. AppShell + TopBar + Tabs.
   * Tab list and content surfaces upgrade to surface-raised tokens.
   */
  return (
    <ProjectSettingsRefreshContext.Provider value={registerRead}>
    <AppShell
      active="projects"
      topbar={
        <TopBar
          left={
            <>
              <Crumb
                items={[
                  { label: 'CDS', href: '/project-list' },
                  { label: '项目', href: '/project-list' },
                  { label: title },
                ]}
              />
              {project ? (
                <div className="hidden items-center gap-4 border-l border-[hsl(var(--hairline))] pl-4 md:flex">
                  <span className="cds-stat">
                    <span className="cds-stat-value">{numberValue(project.branchCount)}</span>
                    <span className="cds-stat-label">分支</span>
                  </span>
                  <span className="cds-stat">
                    <span className="cds-stat-value">{numberValue(project.runningServiceCount)}</span>
                    <span className="cds-stat-label">运行</span>
                  </span>
                </div>
              ) : null}
            </>
          }
          right={
            <>
              <Button asChild variant="ghost" size="sm" title="项目列表">
                <Link to="/project-list">
                  <ArrowLeft />
                  项目
                </Link>
              </Button>
              <Button asChild variant="ghost" size="sm" title={fromBranch ? "返回分支设置" : "分支控制台"}>
                <Link to={returnToBranch}>
                  <GitBranch />
                  <span className={fromBranch ? undefined : "md:hidden"}>{fromBranch ? '返回分支' : '分支控制台'}</span>
                </Link>
              </Button>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => void refresh()}
                disabled={refreshing}
                aria-label={refreshing ? '正在刷新项目设置' : '刷新项目设置'}
                title="刷新"
              >
                <RefreshCw />
                <span className="md:hidden">刷新</span>
              </Button>
            </>
          }
        />
      }
    >
      <Workspace fluid className="cds-workspace--fill cds-workspace--bleed">
        {(refreshError || tabRefreshError) && state.status === 'ok' ? <p role="alert" className="px-6 py-3 text-sm text-destructive">刷新失败：{refreshError || tabRefreshError}；当前显示上次读取的内容。</p> : null}
        {state.status === 'loading' ? (
          <SettingsPageSkeleton label="加载项目设置" project projectTab={activeTab} />
        ) : null}
        {state.status === 'error' ? (
          <div className="space-y-4 p-6">
            <ErrorBlock message={state.message} />
            <Button asChild variant="outline">
              <Link to="/project-list">
                <ArrowLeft />
                返回项目列表
              </Link>
            </Button>
          </div>
        ) : null}

        {project ? (
          <Tabs
            value={activeTab}
            onValueChange={(value) => setActiveTab(value as TabValue)}
            className="cds-settings-shell"
          >
            {/*
             * 方向 A：设置页属于全屏外壳，而不是浮在页面中间的两张白卡。
             * 导航贴左边成为固定栏（只留一条 hairline，从顶通到底），内容区
             * 铺满剩余宽度；可读宽度由内容区自己的表单列负责，不再靠
             * workspace 的 1240 上限把整页缩到中间。
             */}
            <div className="cds-settings-layout">
              <SettingsDirectory groups={tabGroups} value={activeTab} label="项目设置目录" onChange={value => setActiveTab(value as TabValue)} />
              <div className="cds-settings-desktop-directory">
              <TabsList ref={tabsListRef} aria-label="项目设置分区" className="cds-settings-nav cds-settings-rail">
                <div className="cds-settings-rail-head">
                  <div className="text-sm font-semibold">项目设置</div>
                  <div className="truncate font-mono text-[0.6875rem] text-muted-foreground">{project.slug || project.id}</div>
                </div>
                {tabGroups.map((group, groupIdx) => (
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
                <div className="cds-settings-section-body">
                {/*
                 * 同仓关系放在所有分区之上、每个分区都看得见：用户是在这个项目里
                 * 干活时才需要知道「改这里会连累谁」，切到哪个 tab 都成立。
                 */}
                {project.repoSharing ? (
                  <div className="mb-4">
                    <RepoSharingBanner
                      sharing={project.repoSharing}
                      selfId={project.id}
                      onDeclareScope={() => setScopeDialogOpen(true)}
                      onApplySuggestion={() => void applyScopeSuggestion()}
                      applying={applyingScope}
                    />
                  </div>
                ) : null}
                <TabsContent value="general">
                  <GeneralTab project={project} projectId={project.id} onSaved={setProject} onToast={setToast} />
                </TabsContent>
                <TabsContent value="github">
                  <GithubProjectTab project={project} onSaved={setProject} onToast={setToast} />
                </TabsContent>
                <TabsContent value="env">
                  <ProjectEnvTab project={project} onSaved={setProject} onToast={setToast} />
                </TabsContent>
                <TabsContent value="runtime-defaults">
                  <RuntimeDefaultsTab project={project} projectId={project.id} onSaved={setProject} onToast={setToast} />
                </TabsContent>
                <TabsContent value="delivery">
                  <ProjectDeliveryTab key={project.id} projectId={project.id} onToast={setToast} />
                  <RegistryCredentialsSection projectId={project.id} />
                </TabsContent>
                <TabsContent value="compose">
                  <ProjectComposeTab projectId={project.id} onToast={setToast} />
                </TabsContent>
                <TabsContent value="db-isolation">
                  <DbIsolationTab projectId={project.id} onToast={setToast} />
                </TabsContent>
                <TabsContent value="infra">
                  <ProjectInfraTab projectId={project.id} onToast={setToast} />
                </TabsContent>
                <TabsContent value="storage">
                  <ProjectStorageTab projectId={project.id} onToast={setToast} />
                </TabsContent>
                <TabsContent value="backup">
                  <BackupTab projectId={project.id} />
                </TabsContent>
                <TabsContent value="migration">
                  <ProjectMigrationTab projectId={project.id} onToast={setToast} />
                </TabsContent>
                <TabsContent value="comment-template">
                  <CommentTemplateTab key={project.id} projectId={project.id} onToast={setToast} />
                </TabsContent>
                <TabsContent value="cache">
                  <CacheDiagnosticTab onToast={setToast} />
                </TabsContent>
                <TabsContent value="stats">
                  <StatsTab project={project} projectId={project.id} />
                </TabsContent>
                <TabsContent value="activity">
                  <ActivityTab projectId={project.id} />
                </TabsContent>
                <TabsContent value="danger">
                  <DangerZoneTab project={project} onToast={setToast} />
                </TabsContent>
                </div>
              </div>
            </div>
          </Tabs>
        ) : null}

        {project ? (
          <BuildScopeDialog
            open={scopeDialogOpen}
            onOpenChange={setScopeDialogOpen}
            projectId={project.id}
            onSaved={(message) => { setToast(message); void refresh(); }}
          />
        ) : null}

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
    </ProjectSettingsRefreshContext.Provider>
  );
}

function ProjectEnvTab({
  project,
  onSaved,
  onToast,
}: {
  project: ProjectSummary;
  onSaved: (project: ProjectSummary) => void;
  onToast: (message: string) => void;
}): JSX.Element {
  const name = displayName(project);
  // Phase 9.3 — 重新打开 EnvSetupDialog 入口(必填项分类弹窗,比平铺 EnvEditor 友好)
  const [wizardOpen, setWizardOpen] = useState(false);
  const [savingInheritance, setSavingInheritance] = useState(false);

  async function toggleGlobalInheritance(): Promise<void> {
    setSavingInheritance(true);
    try {
      const result = await apiRequest<ProjectSaveResponse>(`/api/projects/${encodeURIComponent(project.id)}`, {
        method: 'PUT',
        body: { inheritGlobalEnv: project.inheritGlobalEnv !== true },
      });
      onSaved(result.project);
      onToast(result.project.inheritGlobalEnv
        ? '已允许当前项目继承 CDS 全局变量。重新部署后生效。'
        : '已停止当前项目继承 CDS 全局变量。重新部署后生效。');
    } catch (err) {
      onToast(`保存 CDS 全局变量继承开关失败：${messageFromError(err)}`);
    } finally {
      setSavingInheritance(false);
    }
  }

  return (
    <div className="space-y-4">
      <EnvEditor
        scope={project.id}
        title="项目环境变量"
        description={
          <>
            只注入 <CodePill>{name}</CodePill> 的分支容器，保存后重新部署生效。全局继承目前{project.inheritGlobalEnv ? '已开启' : '已关闭'}，同名项目变量优先。CDS 系统级配置请放到{' '}
            <Link className="text-primary underline-offset-4 hover:underline" to="/cds-settings#global-vars">
              CDS 全局变量
            </Link>
            。
          </>
        }
        emptyDescription="当前项目没有独有环境变量。添加后重新部署分支即可生效。"
        onToast={onToast}
      />
      <div className="flex flex-col gap-3 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-1 text-sm">
          <div className="font-semibold text-foreground">继承 CDS 全局变量</div>
          <div className="text-xs text-muted-foreground">
            默认关闭，避免其他项目的凭据进入当前项目。仅在明确需要共享配置时启用；同名项目环境变量优先。
          </div>
          <div className="text-xs font-medium text-foreground">
            当前状态：{project.inheritGlobalEnv ? '已启用' : '已关闭'}
          </div>
        </div>
        <Button
          type="button"
          variant={project.inheritGlobalEnv ? 'destructive' : 'outline'}
          size="sm"
          className="shrink-0"
          disabled={savingInheritance}
          onClick={() => void toggleGlobalInheritance()}
        >
          {savingInheritance ? <Loader2 className="animate-spin" /> : null}
          {project.inheritGlobalEnv ? '停止继承' : '允许继承'}
        </Button>
      </div>
      <div className="flex items-start justify-between gap-3 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] p-4">
        <div className="space-y-1 text-sm">
          <div className="font-semibold text-foreground">配置向导</div>
          <div className="text-xs text-muted-foreground">
            检查缺失的必填变量，按提示补齐项目配置。
          </div>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => setWizardOpen(true)}>
          打开向导
        </Button>
      </div>

      <EnvSetupDialog
        projectId={wizardOpen ? project.id : null}
        projectName={name}
        onOpenChange={(open) => !open && setWizardOpen(false)}
        onCompleted={({ autoDeploy }) => {
          onToast(
            autoDeploy
              ? '环境变量已保存。前往分支页可以触发部署。'
              : '环境变量已保存。',
          );
        }}
      />
    </div>
  );
}

function RuntimeDefaultsTab({
  project,
  projectId,
  onSaved,
  onToast,
}: {
  project: ProjectSummary;
  projectId: string;
  onSaved: (project: ProjectSummary) => void;
  onToast: (message: string) => void;
}): JSX.Element {
  const [profiles, setProfiles] = useState<BuildProfileSummary[]>([]);
  const [modes, setModes] = useState<Record<string, string>>(project.defaultDeployModes || {});
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [aligning, setAligning] = useState(false);
  const [error, setError] = useState('');

  const previousModes = useRef(project.defaultDeployModes || {});
  useEffect(() => {
    const previous = previousModes.current;
    const next = project.defaultDeployModes || {};
    setModes(current => mergeCleanSettings(current, previous, next));
    previousModes.current = next;
  }, [project.defaultDeployModes]);

  // 当前下拉选择是否与「已保存」的项目默认有出入。align-deploy-modes 后端按
  // **已保存**的 project.defaultDeployModes 对齐(请求不带 modes),所以一旦有未保存
  // 改动就不能直接对齐 —— 否则会拿旧默认覆盖所有分支,而 toast/确认却让用户以为
  // 应用的是屏上的新选择（Codex P2: prevent aligning unsaved default selections）。
  const savedModes = project.defaultDeployModes || {};
  const locked = project.githubExpressLocked || profiles.some(p => p.githubExpressLocked);
  const dirty = (() => {
    const keys = new Set<string>([
      ...profiles.map((p) => p.id),
      ...Object.keys(savedModes),
      ...Object.keys(modes),
    ]);
    for (const k of keys) if (defaultModeSelection(modes, k) !== defaultModeSelection(savedModes, k)) return true;
    return false;
  })();

  // 2026-06-23 强制把当前「默认运行模式」对齐到所有已有分支（只写配置,不批量重部署,
  // 避免同时拉镜像/重启容器压垮宿主;各分支下次部署生效）。
  const dialogs = useCdsDialog(projectId);
  async function alignAllBranches(): Promise<void> {
    if (!await dialogs.confirm({
      title: '同步所有已有分支的运行模式？', detail: projectId, accept: '同步配置',
      description: '将使用项目已保存的默认运行模式。各分支下次部署生效，不会立即重启或重新部署。',
    })) return;
    setAligning(true);
    setError('');
    try {
      const result = await apiRequest<{ aligned: number; note?: string }>(
        `/api/projects/${encodeURIComponent(projectId)}/align-deploy-modes`,
        { method: 'POST' },
      );
      onToast(`已对齐 ${result.aligned} 个分支的运行模式；各分支下次部署生效（未批量重启，避免压宿主）`);
    } catch (err) {
      setError(messageFromError(err));
    } finally {
      setAligning(false);
    }
  }

  const beginRead = useSettingsReadRequest();
  const loadProfiles = useCallback(async (preserve = false) => {
    const signal = beginRead();
    if (!preserve) setLoading(true);
    setError('');
    try {
      const res = await apiRequest<BuildProfilesResponse>(`/api/build-profiles?project=${encodeURIComponent(projectId)}`, { signal });
      if (!signal.aborted) setProfiles(res.profiles || []);
    } catch (err) { if (!signal.aborted) setError(messageFromError(err)); }
    finally { if (!signal.aborted) setLoading(false); }
  }, [projectId, beginRead]);
  useEffect(() => { void loadProfiles(); }, [loadProfiles]);
  useProjectSettingsRefresh(() => loadProfiles(true));

  async function saveDefaults(): Promise<void> {
    setSaving(true);
    setError('');
    try {
      // 只写用户显式选过的服务；「跟随构建配置」的不写键，新分支直接用构建配置基线。
      const cleaned: Record<string, string> = {};
      for (const profile of profiles) {
        if (Object.prototype.hasOwnProperty.call(modes, profile.id)) cleaned[profile.id] = modes[profile.id];
      }
      const result = await apiRequest<ProjectSaveResponse>(`/api/projects/${encodeURIComponent(projectId)}`, {
        method: 'PUT',
        body: { defaultDeployModes: cleaned },
      });
      onSaved(result.project);
      onToast('新分支默认运行模式已保存；只影响之后创建的分支');
    } catch (err) {
      setError(messageFromError(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <Section
        title="新分支默认运行模式"
        description={locked ? "已锁定 GitHub 极速版，所有分支使用预构建镜像。缺少镜像时等待 CI，不回退到宿主编译。" : "这里只是项目模板。保存后不会改任何已有分支；新分支创建时会复制成该分支自己的容器覆盖。「跟随构建配置」的服务不复制，新分支直接用构建配置里的模式。"}
      >
        {loading ? <LoadingBlock label="加载构建配置" /> : null}
        {error ? <ErrorBlock message={error} /> : null}
        {!loading && profiles.length === 0 ? (
          <div className="rounded-md border border-dashed border-[hsl(var(--hairline))] px-4 py-6 text-sm text-muted-foreground">
            当前项目还没有 BuildProfile，先导入或创建构建配置后再设置默认模式。
          </div>
        ) : null}
        <div className="space-y-3">
          {profiles.map((profile) => {
            const entries = Object.entries(profile.deployModes || {});
            const selection = defaultModeSelection(modes, profile.id);
            const baselineLabel = profileModeLabel(profile, profile.activeDeployMode);
            // 构建配置基线是极速版，这里却显式选了非极速版：新分支会改走宿主编译，必须让人看见
            const overridesPrebuiltBaseline = selection !== FOLLOW_PROFILE_BASELINE
              && isPrebuiltModeOf(profile, profile.activeDeployMode)
              && !isPrebuiltModeOf(profile, selection || undefined);
            return (
              <div key={profile.id} className="flex flex-wrap items-center gap-3 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-3 py-3">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{profile.name || profile.id}</div>
                  <div className="mt-1 font-mono text-xs text-muted-foreground">{profile.id}</div>
                  {overridesPrebuiltBaseline ? (
                    <div className="mt-1 text-xs text-warn">
                      构建配置基线是{baselineLabel}，这里选了{profileModeLabel(profile, selection || undefined)}：新分支会改在 CDS 宿主上编译
                    </div>
                  ) : null}
                </div>
                <select
                  className="h-9 min-w-[11.25rem] rounded-md border border-input bg-background px-3 text-sm"
                  value={locked ? 'express' : selection}
                  onChange={(event) => {
                    const value = event.target.value;
                    setModes((current) => {
                      const next = { ...current };
                      if (value === FOLLOW_PROFILE_BASELINE) delete next[profile.id];
                      else next[profile.id] = value;
                      return next;
                    });
                  }}
                  disabled={locked || entries.length === 0}
                  title={locked ? '项目锁定 GitHub 极速版' : '只作为新分支模板，不影响已有分支'}
                >
                  <option value={FOLLOW_PROFILE_BASELINE}>跟随构建配置（{baselineLabel}）</option>
                  <option value="">热加载 / 源码</option>
                  {entries.map(([modeId, mode]) => (
                    <option key={modeId} value={modeId}>
                      {mode.label || modeId}
                    </option>
                  ))}
                </select>
              </div>
            );
          })}
        </div>
        {!locked && <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button type="button" onClick={() => void saveDefaults()} disabled={saving || loading}>
            {saving ? <Loader2 className="animate-spin" /> : <Save />}
            保存默认模式
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => void alignAllBranches()}
            disabled={aligning || saving || loading || profiles.length === 0 || dirty}
            title={
              dirty
                ? '有未保存的默认模式改动，请先点「保存默认模式」再对齐（对齐按已保存的默认执行）'
                : '把当前默认模式写入所有已有分支配置；不批量重部署（避免压宿主），各分支下次部署生效'
            }
          >
            {aligning ? <Loader2 className="animate-spin" /> : <RefreshCw />}
            强制所有分支对齐
          </Button>
          <span className="text-xs text-muted-foreground">
            {dirty
              ? '有未保存改动：请先「保存默认模式」，再「强制对齐」（对齐按已保存的默认执行，不是屏上未保存的选择）。'
              : '「保存默认模式」只影响新分支；「强制对齐」把当前默认写入所有已有分支（下次部署生效，不立即重启）。'}
          </span>
        </div>}
      </Section>

      <AutoLifecycleSection
        project={project}
        projectId={projectId}
        onSaved={onSaved}
        onToast={onToast}
      />

      <ReadinessFloorSection
        project={project}
        projectId={projectId}
        onSaved={onSaved}
        onToast={onToast}
      />
    </div>
  );
}

/**
 * 项目级「发布探活下限」：发布(部署)首启可能很慢（构建/迁移/JVM 暖机），给足探测时间避免被
 * 探活超时误杀。0 = 用系统默认（1200s）。仅部署路径生效，运行期重启/唤醒保持各 profile 短超时。
 */
function ReadinessFloorSection({
  project,
  projectId,
  onSaved,
  onToast,
}: {
  project: ProjectSummary;
  projectId: string;
  onSaved: (project: ProjectSummary) => void;
  onToast: (message: string) => void;
}): JSX.Element {
  const initial = Number(project.deployReadinessFloorSeconds) || 0;
  const [seconds, setSeconds] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const previousSeconds = useRef(initial);
  useEffect(() => {
    const previous = previousSeconds.current;
    const next = Number(project.deployReadinessFloorSeconds) || 0;
    setSeconds(current => current === previous ? next : current);
    previousSeconds.current = next;
  }, [project.deployReadinessFloorSeconds]);

  async function save(): Promise<void> {
    if (seconds < 0 || seconds > 3600) {
      setError('发布探活下限必须是 0~3600 秒（0 = 用系统默认）');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const result = await apiRequest<ProjectSaveResponse>(
        `/api/projects/${encodeURIComponent(projectId)}`,
        { method: 'PUT', body: { deployReadinessFloorSeconds: Math.floor(seconds) } },
      );
      onSaved(result.project);
      onToast('发布探活下限已保存；下次部署生效');
    } catch (err) {
      setError(messageFromError(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section
      title="发布探活下限"
      description="发布（部署）首启很慢时（构建 / 迁移 / JVM 暖机），给就绪探测足够时间避免被超时误杀。实际就绪超时取 max(该 profile 探活超时, 本下限)。仅部署路径生效；运行期重启 / 空闲唤醒保持各 profile 自己的短超时。"
    >
      <div className="space-y-3">
        <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-4 py-3">
          <label className="flex flex-wrap items-center gap-3 text-sm">
            <span className="font-medium">首启就绪探测下限</span>
            <input
              type="number"
              min={0}
              max={3600}
              value={seconds}
              onChange={(e) => setSeconds(Number(e.target.value) || 0)}
              className="h-8 w-24 rounded-md border border-input bg-background px-2 text-sm"
            />
            <span className="font-medium">秒</span>
          </label>
          <div className="mt-1.5 text-xs leading-5 text-muted-foreground">
            0 = 用系统默认（1200 秒）。范围 0~3600。该项目下所有分支的部署首启都按这个下限兜底。
          </div>
        </div>

        {error ? <ErrorBlock message={error} /> : null}

        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" onClick={() => void save()} disabled={saving}>
            {saving ? <Loader2 className="animate-spin" /> : <Save />}
            保存
          </Button>
          <span className="text-xs text-muted-foreground">
            本设置是<strong>项目级</strong>，下次部署生效。需全实例统一默认时改 CDS 系统级默认。
          </span>
        </div>
      </div>
    </Section>
  );
}

/**
 * 项目级自动生命周期策略：
 * 启动满 N 分钟自动切到发布版（用于"调试结束后就该切到 publish"场景）。
 *
 * 计时锚点 = BranchEntry.lastReadyAt（容器进入 running 时打戳）。
 * HTTP 流量不参与计时，避免长连接 / 健康检查永远刷新。
 */
function AutoLifecycleSection({
  project,
  projectId,
  onSaved,
  onToast,
}: {
  project: ProjectSummary;
  projectId: string;
  onSaved: (project: ProjectSummary) => void;
  onToast: (message: string) => void;
}): JSX.Element {
  const initialPublish = Number(project.autoPublishAfterMinutes) || 0;
  const [publishEnabled, setPublishEnabled] = useState(initialPublish > 0);
  const [publishMinutes, setPublishMinutes] = useState(initialPublish > 0 ? initialPublish : 3);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const previousPublish = useRef(initialPublish);
  useEffect(() => {
    const previous = previousPublish.current;
    const next = Number(project.autoPublishAfterMinutes) || 0;
    setPublishEnabled(current => current === (previous > 0) ? next > 0 : current);
    setPublishMinutes(current => current === (previous > 0 ? previous : 3) ? (next > 0 ? next : 3) : current);
    previousPublish.current = next;
  }, [project.autoPublishAfterMinutes]);

  async function save(): Promise<void> {
    setSaving(true);
    setError('');
    try {
      const body: Record<string, number> = {
        autoPublishAfterMinutes: publishEnabled ? Math.max(1, Math.floor(publishMinutes)) : 0,
        // 旧版曾暴露第二个"自动停止"分钟值，和系统调度器职责重叠。
        // 现在项目生命周期只保留一个用户心智：运行 X 分钟后切发布版。
        autoStopAfterMinutes: 0,
      };
      const result = await apiRequest<ProjectSaveResponse>(
        `/api/projects/${encodeURIComponent(projectId)}`,
        // 后端只注册 PUT /api/projects/:id（无 PATCH 路由）；与本页其他
        // 保存（默认模式 / GitHub policy / 常规）保持一致用 PUT。
        { method: 'PUT', body },
      );
      onSaved(result.project);
      onToast('自动切发布版策略已保存；下一次容器进入运行状态时开始计时');
    } catch (err) {
      setError(messageFromError(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section
      title="自动切发布版"
      description="按「部署成功（容器进入 running）后的存活时间」计时。到点后自动把分支切到发布版并重新部署；HTTP 流量不参与计时。"
    >
      <div className="space-y-3">
        <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-4 py-3">
          <label className="flex flex-wrap items-center gap-3 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={publishEnabled}
              onChange={(e) => setPublishEnabled(e.target.checked)}
            />
            <span className="font-medium">运行满</span>
            <input
              type="number"
              min={1}
              max={1440}
              value={publishMinutes}
              disabled={!publishEnabled}
              onChange={(e) => setPublishMinutes(Number(e.target.value) || 1)}
              className="h-8 w-20 rounded-md border border-input bg-background px-2 text-sm"
            />
            <span className="font-medium">分钟后自动切到发布版</span>
          </label>
          <div className="mt-1.5 ml-7 text-xs leading-5 text-muted-foreground">
            把所有 profile 的 activeDeployMode 翻到 deployModes 里第一个匹配「发布/生产/release/publish」
            的模式，并立即重新部署为发布版。默认建议 3 分钟。
          </div>
        </div>

        {error ? <ErrorBlock message={error} /> : null}

        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" onClick={() => void save()} disabled={saving}>
            {saving ? <Loader2 className="animate-spin" /> : <Save />}
            保存
          </Button>
          <span className="text-xs text-muted-foreground">
            本策略是<strong>项目级</strong>，对该项目下所有分支生效。需要空闲自动停止时，请使用 CDS 系统级「调度器」。
          </span>
        </div>
      </div>
    </Section>
  );
}

export function GeneralTab({
  project,
  projectId,
  onSaved,
  onToast,
}: {
  project: ProjectSummary;
  projectId: string;
  onSaved: (project: ProjectSummary) => void;
  onToast: (message: string) => void;
}): JSX.Element {
  const [name, setName] = useState(project.name || '');
  const [aliasName, setAliasName] = useState(project.aliasName || '');
  const savedSlug = project.slug;
  const [slug, setSlug] = useState(savedSlug);
  const [description, setDescription] = useState(project.description || '');
  const [gitRepoUrl, setGitRepoUrl] = useState(project.gitRepoUrl || '');
  const [autoSmokeEnabled, setAutoSmokeEnabled] = useState(Boolean(project.autoSmokeEnabled));
  const [agentPrebuiltOnly, setAgentPrebuiltOnly] = useState(Boolean(project.agentPrebuiltOnly));
  const [resourceChipDisplay, setResourceChipDisplay] = useState<Required<ResourceChipDisplay>>(
    normalizeResourceChipDisplay(project.resourceChipDisplay),
  );
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [autoDeploySaving, setAutoDeploySaving] = useState(false);

  // Inline quick toggle for auto-deploy. The full event policy lives in the
  // GitHub tab — this is the "shortcut" surface so users can flip it without
  // tab-hopping after they hit the "did GitHub auto-deploy something I didn't
  // expect?" panic moment.
  const autoDeployEnabled = resolveGithubEvent(project, 'push');
  const selectedChipDisplayCount = Number(resourceChipDisplay.icon) + Number(resourceChipDisplay.name) + Number(resourceChipDisplay.port);
  async function toggleAutoDeployFromGeneral(): Promise<void> {
    setAutoDeploySaving(true);
    try {
      const next = !autoDeployEnabled;
      const result = await apiRequest<ProjectSaveResponse>(
        `/api/projects/${encodeURIComponent(projectId)}`,
        { method: 'PUT', body: { githubEventPolicy: { push: next } } },
      );
      onSaved(result.project);
      onToast(next ? '自动部署已开启' : '自动部署已关闭');
    } catch (err) {
      onToast(messageFromError(err));
    } finally {
      setAutoDeploySaving(false);
    }
  }

  const previousProject = useRef(project);
  const acceptSavedDraft = useRef(false);
  useEffect(() => {
    const previous = previousProject.current;
    const changedProject = previous.id !== project.id || acceptSavedDraft.current;
    acceptSavedDraft.current = false;
    // 刷新同步远端变化，同时保留用户尚未保存的字段；骨架和后台刷新都不能抹掉输入。
    setName(value => changedProject || value === (previous.name || '') ? project.name || '' : value);
    setAliasName(value => changedProject || value === (previous.aliasName || '') ? project.aliasName || '' : value);
    setSlug(value => changedProject || value === previous.slug ? project.slug : value);
    setDescription(value => changedProject || value === (previous.description || '') ? project.description || '' : value);
    setGitRepoUrl(value => changedProject || value === (previous.gitRepoUrl || '') ? project.gitRepoUrl || '' : value);
    setAutoSmokeEnabled(value => changedProject || value === Boolean(previous.autoSmokeEnabled) ? Boolean(project.autoSmokeEnabled) : value);
    setAgentPrebuiltOnly(value => changedProject || value === Boolean(previous.agentPrebuiltOnly) ? Boolean(project.agentPrebuiltOnly) : value);
    setResourceChipDisplay(value => {
      const old = normalizeResourceChipDisplay(previous.resourceChipDisplay);
      return changedProject || value.icon === old.icon && value.name === old.name && value.port === old.port ? normalizeResourceChipDisplay(project.resourceChipDisplay) : value;
    });
    previousProject.current = project;
  }, [project]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError('');
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('项目名称不能为空');
      return;
    }
    if (!resourceChipDisplay.icon && !resourceChipDisplay.name && !resourceChipDisplay.port) {
      setError('资源标签至少要显示图标、名称、端口中的一项');
      return;
    }
    setSaving(true);
    try {
      const result = await apiRequest<ProjectSaveResponse>(`/api/projects/${encodeURIComponent(projectId)}`, {
        method: 'PUT',
        body: {
          name: trimmedName,
          aliasName: aliasName.trim(),
          slug: slug.trim(),
          expectedIdentityVersion: project.identityVersion,
          description: description.trim(),
          gitRepoUrl: gitRepoUrl.trim(),
          autoSmokeEnabled,
          ...(project.githubExpressLocked ? {} : {agentPrebuiltOnly}),
          resourceChipDisplay,
        },
      });
      acceptSavedDraft.current = true;
      onSaved(result.project);
      onToast('项目设置已保存');
    } catch (err) {
      setError(messageFromError(err));
    } finally {
      setSaving(false);
    }
  }

  async function copyProjectId(): Promise<void> {
    try {
      await navigator.clipboard.writeText(project.id);
      onToast('项目 ID 已复制');
    } catch {
      onToast(project.id);
    }
  }

  return (
    <div className="space-y-8">
      <Section
        title="项目基础信息"
        description="修改展示名称、项目 slug 和仓库来源；保存前可核对变化，保存后可查看记录。"
      >
        {/*
         * 方向 A：表单列锁可读宽度（620px），右列放这一组设置的「当前生效 /
         * 改动影响」。宽屏下富余的横向空间变成信息，而不是留白；窄屏与中屏
         * 自动退回单列（.cds-settings-columns 的 1280px 断点）。
         */}
        <div className="cds-settings-columns">
        <form className="cds-settings-form-col space-y-4" onSubmit={(event) => void handleSubmit(event)}>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">项目名称</span>
            <input className={inputClass} value={name} onChange={(event) => setName(event.target.value)} maxLength={60} />
          </label>
          <div className="rounded-lg border border-border bg-muted/20 p-4 space-y-3">
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">项目 slug</span>
              <input className={monoInputClass} value={slug}
                onChange={(event) => setSlug(event.target.value.toLowerCase())}
                maxLength={Math.max(50, project.slug.length)} required aria-describedby="project-slug-help" />
            </label>
            <p id="project-slug-help" className="text-xs text-muted-foreground break-all">
              当前使用：<span className="font-mono text-foreground">{savedSlug}</span>。
              用于各分支预览地址的项目部分，修改项目名称或仓库不会自动改变它。
            </p>
            {slug.trim() !== savedSlug ? (
              <p className="text-xs text-warn break-all" role="status">
                保存后使用：{slug.trim() || '请填写标识'}。将影响该项目已有和未来分支的预览地址；已分享的链接可能受影响。
              </p>
            ) : null}
          </div>
          <details className="rounded-lg border border-border p-3 text-xs text-muted-foreground">
            <summary className="cursor-pointer">高级显示设置</summary>
            <div className="mt-3 space-y-3">
              <label className="block space-y-1.5">
                <span>显示名称覆盖（可选）</span>
                <input className={inputClass} value={aliasName} onChange={(event) => setAliasName(event.target.value)}
                  maxLength={60} placeholder={name || '使用项目名称'} />
              </label>
            </div>
          </details>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">描述</span>
            <textarea
              className={textareaClass}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              maxLength={240}
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">Git 仓库地址</span>
            <input
              className={monoInputClass}
              value={gitRepoUrl}
              onChange={(event) => setGitRepoUrl(event.target.value)}
              placeholder="https://github.com/your-org/repo.git"
            />
          </label>
          <label className="flex max-w-3xl items-start gap-3 cds-surface-raised cds-hairline px-3 py-3">
            <input
              className="mt-1 h-4 w-4"
              type="checkbox"
              checked={autoSmokeEnabled}
              onChange={(event) => setAutoSmokeEnabled(event.target.checked)}
            />
            <span className="text-sm leading-6">
              <span className="font-medium">部署成功后自动冒烟测试</span>
              <span className="block text-muted-foreground">需要项目可访问 AI access key 后才会执行。</span>
            </span>
          </label>
          <label className="flex max-w-3xl items-start gap-3 cds-surface-raised cds-hairline px-3 py-3">
            <input
              className="mt-1 h-4 w-4"
              type="checkbox"
              checked={project.githubExpressLocked || agentPrebuiltOnly}
              disabled={project.githubExpressLocked}
              onChange={(event) => setAgentPrebuiltOnly(event.target.checked)}
            />
            <span className="text-sm leading-6">
              <span className="font-medium">{project.githubExpressLocked ? '项目锁定 GitHub 极速版' : 'Agent 只允许极速版（CI 预构建）部署'}</span>
              <span className="block text-muted-foreground">
                {project.githubExpressLocked ? '所有人、Agent 和自动部署都使用 GitHub 预构建镜像，无法在此关闭。'
                  : '开启后，Agent 只能部署预构建镜像，不能把分支或项目默认切成 dev / static。真人操作不受此开关限制。'}
              </span>
            </span>
          </label>
          <div className="max-w-3xl space-y-3 cds-surface-raised cds-hairline px-3 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-sm font-medium">分支资源标签</div>
              <span className="inline-flex h-7 items-center gap-1.5 rounded-md border border-ok/30 bg-ok-soft px-2 text-xs text-ok">
                <span className="h-1.5 w-1.5 rounded-full bg-ok" aria-hidden />
                {resourceChipDisplay.icon ? <Plug className="h-3.5 w-3.5" aria-hidden /> : null}
                {resourceChipDisplay.name ? <span className="font-semibold">Node.js</span> : null}
                {resourceChipDisplay.port ? <span className="font-mono text-muted-foreground">:3000</span> : null}
              </span>
            </div>
            <div className="grid gap-2 text-sm sm:grid-cols-3">
              {([
                ['icon', '图标'],
                ['name', '名称'],
                ['port', '端口'],
              ] as const).map(([key, label]) => (
                <label key={key} className="flex items-center gap-2 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-2">
                  <input
                    className="h-4 w-4"
                    type="checkbox"
                    checked={resourceChipDisplay[key]}
                    disabled={resourceChipDisplay[key] && selectedChipDisplayCount <= 1}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setResourceChipDisplay((current) => ({ ...current, [key]: checked }));
                    }}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </div>
          {error ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </div>
          ) : null}
          <Button type="submit" disabled={saving}>
            {saving ? <Loader2 className="animate-spin" /> : <Save />}
            保存修改
          </Button>
        </form>

          <aside className="cds-settings-aside-col">
            <div className="cds-surface-raised cds-hairline rounded-lg p-4">
              <div className="pb-3 text-[0.6875rem] font-semibold uppercase tracking-wider text-muted-foreground">
                当前生效
              </div>
              <dl className="grid gap-2.5 text-xs">
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-muted-foreground">项目 ID</dt>
                  <dd className="truncate font-mono">{project.id}</dd>
                </div>
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-muted-foreground">项目 slug</dt>
                  <dd className="break-all font-mono">{savedSlug}</dd>
                </div>
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-muted-foreground">Docker 网络</dt>
                  <dd className="truncate font-mono">{project.dockerNetwork}</dd>
                </div>
                {project.agentProfile ? (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-muted-foreground">Agent 角色</dt>
                    <dd className="truncate">{agentRoleLabel(project.agentProfile.role)}</dd>
                  </div>
                ) : null}
              </dl>
            </div>

            <div className="rounded-lg border border-warn/35 bg-warn-soft p-4">
              <div className="flex items-center gap-1.5 pb-1.5 text-xs font-semibold text-warn">
                <AlertTriangle className="h-3.5 w-3.5" />
                改动影响
              </div>
              <p className="text-xs leading-relaxed">
                修改项目名称只影响展示；修改项目 slug 会改变预览入口。项目 ID 与 Docker 网络保持稳定。
              </p>
            </div>
          </aside>
        </div>
      </Section>

      <ProjectIdentityHistory projectId={projectId} version={project.identityVersion} />

      <details className="rounded-lg border border-border p-4">
        <summary className="cursor-pointer text-sm text-muted-foreground">技术信息</summary>
      <Section title="内部项目标识">
        <div className="grid max-w-4xl gap-3 md:grid-cols-2">
          <InfoRow label="项目 ID" value={project.id} action={<CopyButton onClick={() => void copyProjectId()} />} />
          <InfoRow label="Docker 网络" value={project.dockerNetwork || '暂无'} />
          <InfoRow label="项目类型" value={project.kind || 'git'} />
          <InfoRow label="创建时间" value={formatDate(project.createdAt)} />
          <InfoRow label="最近更新" value={formatDate(project.updatedAt)} />
        </div>
      </Section>

      </details>

      <Section title="GitHub 关联">
        <div className="max-w-3xl cds-surface-raised cds-hairline px-4 py-4">
          <div className="flex items-start gap-3">
            <Github className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1 space-y-2 text-sm">
              <div className="font-medium">{project.githubRepoFullName ? '已关联仓库' : '尚未关联仓库'}</div>
              {project.githubRepoFullName ? (
                <>
                  <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                    <CodePill>{project.githubRepoFullName}</CodePill>
                    {project.githubInstallationId ? (
                      <CodePill>installation {project.githubInstallationId}</CodePill>
                    ) : null}
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs ${
                        autoDeployEnabled
                          ? 'border-ok/30 bg-ok-soft text-ok'
                          : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${autoDeployEnabled ? 'bg-ok' : 'bg-muted-foreground'}`}
                        aria-hidden
                      />
                      {autoDeployEnabled ? '自动部署开启' : '自动部署关闭'}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant={autoDeployEnabled ? 'outline' : 'default'}
                      className="h-7"
                      onClick={() => void toggleAutoDeployFromGeneral()}
                      disabled={autoDeploySaving}
                    >
                      {autoDeploySaving ? <Loader2 className="animate-spin" /> : null}
                      {autoDeployEnabled ? '关闭自动部署' : '开启自动部署'}
                    </Button>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    push 时自动建分支 + 构建。更细的事件策略(PR / 删分支 / 评论命令)在「GitHub」tab。
                  </div>
                  <RecentAutoDeploys projectId={project.id} />
                </>
              ) : (
                <div className="text-muted-foreground">
                  GitHub App 和 OAuth 属于 CDS 系统设置；仓库选择器会在后续小任务迁入 React。
                </div>
              )}
            </div>
          </div>
        </div>
      </Section>
    </div>
  );
}

function CopyButton({ onClick }: { onClick: () => void }): JSX.Element {
  return (
    <Button type="button" size="icon" variant="ghost" onClick={onClick} aria-label="复制">
      <Copy />
    </Button>
  );
}

/**
 * RecentAutoDeploys — GitHub 关联卡片下面内联的最近 5 次自动部署 mini-list。
 * 用户痛点(2026-05-04 UX 验证):"已关联 / 自动部署开启" 两个 chip 没有
 * "它真的在工作"的证据。这里证明 webhook 在工作 + 哪次 push 触发了哪次部署。
 */
function RecentAutoDeploys({ projectId }: { projectId: string }): JSX.Element | null {
  type Item = {
    branchId: string;
    branch: string;
    status: string;
    lastDeployAt: string;
    installationId?: number;
  };
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState('');

  const beginRead = useSettingsReadRequest();
  const load = useCallback(async () => {
    const signal = beginRead(); setError('');
    try {
      const r = await apiRequest<{ items: Item[] }>(`/api/projects/${encodeURIComponent(projectId)}/recent-auto-deploys?limit=5`, { signal });
      if (!signal.aborted) setItems(Array.isArray(r?.items) ? r.items : []);
    } catch (err) {
      if (!signal.aborted) setError(err instanceof ApiError ? err.message : String(err));
    }
  }, [projectId, beginRead]);
  useEffect(() => { void load(); }, [load]);
  useProjectSettingsRefresh(load);

  if (error && !items) return null; // 旧 CDS 没这个端点,静默不显示
  if (!items) {
    return <ContentLoading label="读取自动部署历史" />;
  }
  if (items.length === 0) {
    return (
      <div className="rounded-md border border-dashed border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-2 text-xs text-muted-foreground">
        暂无自动部署记录 — push 后这里会出现 webhook 触发的分支(用作"自动部署是否在工作"的实际证据)。
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      <div className="text-xs font-medium text-muted-foreground">最近自动部署</div>
      <ul className="divide-y divide-[hsl(var(--hairline))] rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]">
        {items.map((it) => (
          <li key={it.branchId} className="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
            <div className="min-w-0 flex-1">
              <a
                href={`/branches/${encodeURIComponent(projectId)}#${encodeURIComponent(it.branchId)}`}
                className="block truncate font-mono text-foreground hover:underline"
                title={it.branch}
              >
                {it.branch}
              </a>
            </div>
            <span
              className={`rounded border px-1.5 py-0.5 text-[0.625rem] ${
                it.status === 'running' ? 'border-ok/40 bg-ok-soft text-ok'
                : it.status === 'error' ? 'border-destructive/40 bg-destructive/10 text-destructive'
                : 'border-[hsl(var(--hairline))] text-muted-foreground'
              }`}
            >
              {it.status}
            </span>
            <span className="shrink-0 text-muted-foreground tabular-nums">
              {formatRelativeTime(it.lastDeployAt)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function formatRelativeTime(iso: string): string {
  if (!iso) return '';
  const ms = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(ms) || ms < 0) return '';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s 前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m 前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h 前`;
  const d = Math.floor(hr / 24);
  if (d < 30) return `${d}d 前`;
  return new Date(iso).toLocaleDateString();
}

function InfoRow({
  label,
  value,
  action,
}: {
  label: string;
  value: string;
  action?: JSX.Element;
}): JSX.Element {
  return (
    <div className="flex min-h-14 items-center justify-between gap-3 cds-surface-raised cds-hairline px-3 py-2">
      <div className="min-w-0">
        <div className="text-xs text-muted-foreground">{label}</div>
        <div className="mt-1 truncate font-mono text-sm">{value}</div>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

const githubEventDefs: Array<{
  key: keyof GithubEventPolicy;
  label: string;
  description: string;
}> = [
  { key: 'push', label: '推送代码', description: 'push 事件自动建分支并部署。' },
  { key: 'delete', label: '删除分支', description: 'delete 事件自动停止容器并清理。' },
  { key: 'prOpen', label: 'PR 打开或重开', description: 'pull_request opened/reopened 自动建分支并部署。' },
  { key: 'prClose', label: 'PR 关闭或合并', description: 'pull_request closed 自动停止容器。' },
  { key: 'slashCommand', label: 'PR 评论命令', description: '处理 PR 评论里的 /cds 斜杠命令。' },
];

function resolveGithubEvent(project: ProjectSummary, key: keyof GithubEventPolicy): boolean {
  const value = project.githubEventPolicy?.[key];
  if (value === true || value === false) return value;
  if (key === 'push') return project.githubAutoDeploy !== false;
  return true;
}

function GithubProjectTab({
  project,
  onSaved,
  onToast,
}: {
  project: ProjectSummary;
  onSaved: (project: ProjectSummary) => void;
  onToast: (message: string) => void;
}): JSX.Element {
  const [appState, setAppState] = useState<
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'ok'; app: GithubAppStatus }
  >({ status: 'loading' });
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);
  const [unlinkOpen, setUnlinkOpen] = useState(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [autoDeploySaving, setAutoDeploySaving] = useState(false);
  const [botPushFilterSaving, setBotPushFilterSaving] = useState(false);
  const [unlinking, setUnlinking] = useState(false);

  const beginRead = useSettingsReadRequest();
  const loadApp = useCallback(async (preserve = false) => {
    const signal = beginRead();
    if (!preserve) setAppState({ status: 'loading' });
    try {
      const app = await apiRequest<GithubAppStatus>('/api/github/app', { signal });
      if (signal.aborted) return;
      setAppState({ status: 'ok', app });
    } catch (err) {
      if (signal.aborted) return;
      const message = messageFromError(err);
      setAppState(previous => preserve && previous.status === 'ok' ? previous : { status: 'error', message });
      if (preserve) throw err;
    }
  }, [beginRead]);
  useProjectSettingsRefresh(() => loadApp(true));

  useEffect(() => {
    void loadApp();
  }, [loadApp]);

  async function setEventPolicy(key: keyof GithubEventPolicy, enabled: boolean): Promise<void> {
    setSavingKey(key);
    try {
      const result = await apiRequest<ProjectSaveResponse>(`/api/projects/${encodeURIComponent(project.id)}`, {
        method: 'PUT',
        body: { githubEventPolicy: { [key]: enabled } },
      });
      onSaved(result.project);
      onToast(enabled ? 'GitHub 事件已开启' : 'GitHub 事件已关闭');
    } catch (err) {
      onToast(messageFromError(err));
    } finally {
      setSavingKey(null);
    }
  }

  async function toggleAutoDeploy(enabled: boolean): Promise<void> {
    setAutoDeploySaving(true);
    try {
      const result = await apiRequest<ProjectSaveResponse>(`/api/projects/${encodeURIComponent(project.id)}`, {
        method: 'PUT',
        body: { githubEventPolicy: { push: enabled } },
      });
      onSaved(result.project);
      onToast(enabled ? '自动部署已开启' : '自动部署已关闭');
    } catch (err) {
      onToast(messageFromError(err));
    } finally {
      setAutoDeploySaving(false);
    }
  }

  async function toggleBotPushFilter(enabled: boolean): Promise<void> {
    setBotPushFilterSaving(true);
    try {
      const result = await apiRequest<ProjectSaveResponse>(`/api/projects/${encodeURIComponent(project.id)}`, {
        method: 'PUT',
        body: { githubBotPushFilterEnabled: enabled },
      });
      onSaved(result.project);
      onToast(enabled ? '机器人提交过滤已开启' : '机器人提交过滤已关闭');
    } catch (err) {
      onToast(messageFromError(err));
    } finally {
      setBotPushFilterSaving(false);
    }
  }

  async function unlinkRepo(): Promise<void> {
    setUnlinking(true);
    try {
      const result = await apiRequest<GithubLinkResponse>(`/api/projects/${encodeURIComponent(project.id)}/github/link`, { method: 'DELETE' });
      onSaved(result.project);
      setUnlinkOpen(false);
      onToast('GitHub 仓库绑定已解除');
    } catch (err) {
      onToast(messageFromError(err));
    } finally {
      setUnlinking(false);
    }
  }

  const linked = Boolean(project.githubRepoFullName);
  const appConfigured = appState.status === 'ok' && appState.app.configured;

  return (
    <div className="space-y-8">
      {appState.status === 'loading' ? <ContentLoading label="读取 GitHub 接入状态" variant="inline" /> : appState.status === 'error' ? <div className="space-y-2"><ErrorBlock message={`GitHub 接入状态未确认：${appState.message}`} /><Button type="button" variant="outline" className="min-h-[3.25rem] text-base lg:min-h-0 lg:text-xs" onClick={()=>void loadApp()}>重试读取 GitHub 接入状态</Button></div> : !appState.app.configured ? <p role="alert" className="rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-warn">GitHub App 尚未配置，暂不能绑定新仓库；已有绑定与策略显示如下，配置步骤见本页下方。</p> : null}

      <Section
        title="项目仓库绑定"
        description="绑定后，GitHub webhook 会把该仓库的事件路由到当前项目。"
      >
        {linked ? (
          <div className="max-w-3xl cds-surface-raised cds-hairline px-4 py-4">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
              <div className="min-w-0 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <CodePill>{project.githubRepoFullName}</CodePill>
                  {project.githubInstallationId ? (
                    <CodePill>installation {project.githubInstallationId}</CodePill>
                  ) : (
                    <CodePill>installation 自动补齐</CodePill>
                  )}
                </div>
                <div className="text-sm text-muted-foreground">
                  {project.githubLinkedAt ? `绑定时间：${formatDate(project.githubLinkedAt)}` : '已绑定到当前项目。'}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button asChild variant="outline" className="min-h-[3.25rem] text-base lg:min-h-0 lg:text-xs">
                  <a href={`https://github.com/${project.githubRepoFullName}`} target="_blank" rel="noreferrer">
                    <Github />
                    打开仓库
                  </a>
                </Button>
                <Button className="min-h-[3.25rem] text-base lg:min-h-0 lg:text-xs" variant="outline" onClick={() => setRepoPickerOpen(true)} disabled={!appConfigured}>
                  <Link2 />
                  重新绑定
                </Button>
                <Button className="min-h-[3.25rem] text-base lg:min-h-0 lg:text-xs" variant="outline" onClick={() => setUnlinkOpen(true)}>
                  <Unlink />
                  解除绑定
                </Button>
              </div>
            </div>
            <label className="mt-4 flex items-start gap-3 cds-surface-sunken cds-hairline px-3 py-3">
              <input
                className="mt-1 h-4 w-4"
                type="checkbox"
                checked={resolveGithubEvent(project, 'push')}
                disabled={autoDeploySaving}
                onChange={(event) => void toggleAutoDeploy(event.target.checked)}
              />
              <span className="text-sm leading-6">
                <span className="font-medium">自动部署</span>
                <span className="block text-muted-foreground">push 到该仓库时自动在 CDS 构建部署。</span>
              </span>
            </label>
          </div>
        ) : (
          <div className="max-w-3xl rounded-md border border-dashed border-border bg-card px-4 py-6">
            <div className="mb-4 flex items-start gap-3">
              <Plug className="mt-0.5 h-5 w-5 text-muted-foreground" />
              <div>
                <div className="font-medium">尚未绑定仓库</div>
                <div className="mt-1 text-sm leading-6 text-muted-foreground">
                  绑定仓库后，push、PR 和评论事件会按下方策略进入当前项目。
                </div>
              </div>
            </div>
            <Button className="min-h-[3.25rem] text-base lg:min-h-0 lg:text-xs" onClick={() => setRepoPickerOpen(true)} disabled={!appConfigured}>
              <Link2 />
              绑定 GitHub 仓库
            </Button>
          </div>
        )}
      </Section>

      <Section title="GitHub 事件策略" description="这些开关只影响当前项目。未设置时，push 兼容旧自动部署字段，其它事件默认开启。">
        <div className="grid max-w-3xl gap-2">
          <label className="flex items-start gap-3 cds-surface-raised cds-hairline px-3 py-3">
            <input
              className="mt-1 h-4 w-4"
              type="checkbox"
              checked={project.githubBotPushFilterEnabled !== false}
              disabled={botPushFilterSaving}
              onChange={(event) => void toggleBotPushFilter(event.target.checked)}
            />
            <span className="min-w-0 text-sm leading-6">
              <span className="font-medium">过滤机器人提交的版本</span>
              <span className="block text-muted-foreground">
                dependabot[bot]、github-actions[bot] 等机器人账号的 push 不创建 CDS 版本，也不触发构建部署。默认开启。
              </span>
            </span>
            <span className="ml-auto shrink-0 text-xs text-muted-foreground">
              {project.githubBotPushFilterEnabled !== false ? '开启' : '关闭'}
            </span>
          </label>
          {githubEventDefs.map((def) => {
            const enabled = resolveGithubEvent(project, def.key);
            return (
              <label key={def.key} className="flex items-start gap-3 cds-surface-raised cds-hairline px-3 py-3">
                <input
                  className="mt-1 h-4 w-4"
                  type="checkbox"
                  checked={enabled}
                  disabled={savingKey === def.key}
                  onChange={(event) => void setEventPolicy(def.key, event.target.checked)}
                />
                <span className="min-w-0 text-sm leading-6">
                  <span className="font-medium">{def.label}</span>
                  <span className="block text-muted-foreground">{def.description}</span>
                </span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{enabled ? '开启' : '关闭'}</span>
              </label>
            );
          })}
        </div>
      </Section>

      {appState.status === 'ok' ? <Section title="GitHub App" description="CDS 用 GitHub App 接收 webhook、写入 Check Run，并把仓库绑定到项目。"><GithubAppCard app={appState.app} /></Section> : null}

      <GithubRepoPickerDialog
        open={repoPickerOpen}
        onOpenChange={setRepoPickerOpen}
        projectId={project.id}
        onLinked={(updated) => {
          onSaved(updated);
          onToast('GitHub 仓库已绑定');
        }}
      />
      <Dialog open={unlinkOpen} onOpenChange={setUnlinkOpen}>
        <DialogContent className="border-border [&>button:last-child]:min-h-[3.25rem] [&>button:last-child]:min-w-[3.25rem]">
          <DialogHeader className="pr-10">
            <DialogTitle>解除 GitHub 仓库绑定</DialogTitle>
            <DialogDescription>
              解除后，GitHub webhook 不再把该仓库事件路由到此项目。已有分支和 Check Run 不会被删除。
            </DialogDescription>
          </DialogHeader>
          {/*
           * 共用同一个仓库时，用户最容易担心的是「我解绑会不会把别人也断了」。
           * 答案是不会 —— 但这句话必须写出来，让人敢按下去。
           */}
          {project.repoSharing && project.repoSharing.siblings.length > 1 ? (
            <p className="text-sm text-muted-foreground">
              这个仓库还绑着
              {' '}
              {project.repoSharing.siblings.filter((s) => s.id !== project.id).map((s) => s.name).join('、')}
              。解绑只影响本项目，它们照常收 push。
            </p>
          ) : null}
          <DialogFooter>
            <Button className="min-h-[3.25rem] text-base lg:min-h-0 lg:text-xs" type="button" variant="outline" onClick={() => setUnlinkOpen(false)}>
              取消
            </Button>
            <Button className="min-h-[3.25rem] text-base lg:min-h-0 lg:text-xs" type="button" variant="destructive" onClick={() => void unlinkRepo()} disabled={unlinking}>
              {unlinking ? <Loader2 className="animate-spin" /> : <Unlink />}
              解除绑定
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function GithubAppCard({ app }: { app: GithubAppStatus }): JSX.Element {
  if (!app.configured) {
    return (
      <div className="max-w-3xl rounded-md border border-warn/40 bg-warn-soft px-4 py-4">
        <div className="font-medium">GitHub App 尚未配置</div>
        <div className="mt-2 text-sm leading-6 text-muted-foreground">
          需要在 CDS 启动环境里配置 GitHub App ID、Private Key、Webhook Secret 和公开访问地址。
        </div>
        <pre className="mt-4 overflow-x-auto cds-surface-raised cds-hairline p-3 font-mono text-xs leading-5">
{`export CDS_GITHUB_APP_ID="<numeric-app-id>"
export CDS_GITHUB_APP_PRIVATE_KEY="$(cat private-key.pem)"
export CDS_GITHUB_WEBHOOK_SECRET="<random-string>"
export CDS_GITHUB_APP_SLUG="<lowercase-app-slug>"
export CDS_PUBLIC_BASE_URL="https://cds.your-domain.com"`}
        </pre>
      </div>
    );
  }

  return (
    <div className="grid max-w-4xl gap-3 md:grid-cols-2">
      <InfoRow label="App ID" value={String(app.appId || '暂无')} />
      <InfoRow label="App slug" value={app.appSlug || '暂无'} />
      <InfoRow label="Public Base URL" value={app.publicBaseUrl || '暂无'} />
      <InfoRow label="Webhook URL" value={app.webhookUrl || '暂无'} />
      {app.installUrl ? (
        <Button asChild variant="outline" className="min-h-[3.25rem] text-base lg:min-h-0 lg:text-xs">
          <a href={app.installUrl} target="_blank" rel="noreferrer">
            <Github />
            在 GitHub 管理安装
          </a>
        </Button>
      ) : null}
    </div>
  );
}

function GithubRepoPickerDialog({
  open,
  onOpenChange,
  projectId,
  onLinked,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  onLinked: (project: ProjectSummary) => void;
}): JSX.Element {
  const [installationsState, setInstallationsState] = useState<
    | { status: 'idle' }
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'ok'; installations: GithubInstallation[] }
  >({ status: 'idle' });
  const [repoState, setRepoState] = useState<
    | { status: 'idle' }
    | { status: 'loading'; installation: GithubInstallation }
    | { status: 'error'; installation: GithubInstallation; message: string }
    | { status: 'ok'; installation: GithubInstallation; repos: GithubRepo[] }
  >({ status: 'idle' });
  const [selectedRepo, setSelectedRepo] = useState<GithubRepo | null>(null);
  const [autoDeploy, setAutoDeploy] = useState(true);
  const [linking, setLinking] = useState(false);
  const [linkError, setLinkError] = useState('');
  /**
   * 仓库已被别的项目绑走：非空时弹窗切到「确认共用」那一屏。
   *
   * 必须把**被确认的那个目标**整个存下来（仓库 + 安装），不能等按下去再回头读当前
   * 选择：用户完全可以在看到警告之后又去点另一个仓库，那时按钮上的「知道了」说的是
   * 前一个仓库，绑上的却是新选的那个，而且绕过了它自己那道 409（Codex P2）。
   */
  const [sharedConfirm, setSharedConfirm] = useState<
    {
      repoFullName: string;
      installationId: number;
      siblings: Array<{ id: string; name: string; scoped?: boolean }>;
    } | null
  >(null);

  const loadInstallations = useCallback(async () => {
    setInstallationsState({ status: 'loading' });
    setRepoState({ status: 'idle' });
    setSelectedRepo(null);
    try {
      const result = await apiRequest<GithubInstallationsResponse>('/api/github/installations');
      setInstallationsState({ status: 'ok', installations: result.installations || [] });
    } catch (err) {
      setInstallationsState({ status: 'error', message: messageFromError(err) });
    }
  }, []);

  useEffect(() => {
    if (open) void loadInstallations();
  }, [open, loadInstallations]);

  /*
   * 选择一变就清掉确认态 —— 收在这一处，而不是散在「点仓库」「换安装」「重载列表」
   * 三个调用点上：同一个判断抄三份，改一处忘两处是迟早的事。
   */
  useEffect(() => {
    setSharedConfirm(null);
    setLinkError('');
  }, [selectedRepo]);

  async function loadRepos(installation: GithubInstallation): Promise<void> {
    setRepoState({ status: 'loading', installation });
    setSelectedRepo(null);
    try {
      const result = await apiRequest<GithubReposResponse>(`/api/github/installations/${installation.id}/repos`);
      setRepoState({ status: 'ok', installation, repos: result.repos || [] });
    } catch (err) {
      setRepoState({ status: 'error', installation, message: messageFromError(err) });
    }
  }

  /**
   * 绑仓库。仓库已被别的项目绑走时后端回 409 —— 那不是错误，是一个必须由人当场
   * 回答的问题（「你是要共用，还是填错了仓库」）。所以这里把 409 转成弹窗里的
   * 一次确认，而不是一句红字报错。
   */
  async function linkRepo(
    /** 显式目标：确认共用时传的是**被确认的那一个**，不是当前选择 */
    target?: { repoFullName: string; installationId: number },
  ): Promise<void> {
    const effective = target
      || (selectedRepo && repoState.status === 'ok'
        ? { repoFullName: selectedRepo.fullName, installationId: repoState.installation.id }
        : null);
    if (!effective) return;
    setLinking(true);
    setLinkError('');
    try {
      const result = await apiRequest<GithubLinkResponse>(`/api/projects/${encodeURIComponent(projectId)}/github/link`, {
        method: 'POST',
        body: {
          installationId: effective.installationId,
          repoFullName: effective.repoFullName,
          autoDeploy,
          ...(target ? { allowShared: true } : {}),
        },
      });
      onLinked(result.project);
      setSharedConfirm(null);
      onOpenChange(false);
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as { error?: string; siblings?: Array<{ id: string; name: string; scoped?: boolean }> } | null) : null;
      if (body?.error === 'already_linked') {
        setSharedConfirm({ ...effective, siblings: body.siblings || [] });
      } else {
        setLinkError(messageFromError(err));
      }
    } finally {
      setLinking(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // Esc / 点遮罩关闭也要清确认态，否则下次打开还端着上一个仓库的警告
        if (!next) { setSharedConfirm(null); setLinkError(''); }
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-2xl">
        <DialogHeader className="pr-10">
          <DialogTitle>绑定 GitHub 仓库</DialogTitle>
          <DialogDescription>先选择 GitHub App 安装，再选择仓库并确认绑定到当前项目。</DialogDescription>
        </DialogHeader>

        <div className="grid gap-5 md:grid-cols-[15rem_minmax(0,1fr)]">
          <div className="space-y-2">
            <div className="text-sm font-medium">安装</div>
            {installationsState.status === 'loading' ? <LoadingBlock label="加载安装" /> : null}
            {installationsState.status === 'error' ? <ErrorBlock message={installationsState.message} /> : null}
            {installationsState.status === 'ok' && installationsState.installations.length === 0 ? (
              <div className="rounded-md border border-dashed border-border px-3 py-4 text-sm text-muted-foreground">
                还没有账号或组织安装此 GitHub App。
              </div>
            ) : null}
            {installationsState.status === 'ok'
              ? installationsState.installations.map((installation) => (
                  <button
                    key={installation.id}
                    type="button"
                    className="w-full cds-surface-raised cds-hairline px-3 py-2 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground"
                    onClick={() => void loadRepos(installation)}
                  >
                    <div className="font-medium">{installation.account.login}</div>
                    <div className="text-xs text-muted-foreground">
                      {installation.account.type || 'GitHub'} · {installation.repositorySelection || 'selected'}
                    </div>
                  </button>
                ))
              : null}
          </div>

          <div className="space-y-2">
            <div className="text-sm font-medium">仓库</div>
            {repoState.status === 'idle' ? (
              <div className="rounded-md border border-dashed border-border px-3 py-4 text-sm text-muted-foreground">
                先从左侧选择一个安装。
              </div>
            ) : null}
            {repoState.status === 'loading' ? <LoadingBlock label="加载仓库" /> : null}
            {repoState.status === 'error' ? <ErrorBlock message={repoState.message} /> : null}
            {repoState.status === 'ok' && repoState.repos.length === 0 ? (
              <div className="rounded-md border border-dashed border-border px-3 py-4 text-sm text-muted-foreground">
                此安装没有授予 CDS 可访问的仓库。
              </div>
            ) : null}
            {repoState.status === 'ok'
              ? repoState.repos.map((repo) => (
                  <button
                    key={repo.fullName}
                    type="button"
                    className={
                      selectedRepo?.fullName === repo.fullName
                        ? 'w-full rounded-md border border-primary bg-primary/10 px-3 py-2 text-left text-sm'
                        : 'w-full cds-surface-raised cds-hairline px-3 py-2 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground'
                    }
                    onClick={() => setSelectedRepo(repo)}
                  >
                    <div className="font-medium">{repo.fullName}</div>
                    <div className="text-xs text-muted-foreground">
                      {repo.private ? 'Private' : 'Public'}{repo.defaultBranch ? ` · 默认分支 ${repo.defaultBranch}` : ''}
                    </div>
                  </button>
                ))
              : null}
          </div>
        </div>

        <label className="flex items-start gap-3 cds-surface-sunken cds-hairline px-3 py-3">
          <input
            className="mt-1 h-4 w-4"
            type="checkbox"
            checked={autoDeploy}
            onChange={(event) => setAutoDeploy(event.target.checked)}
          />
          <span className="text-sm leading-6">
            <span className="font-medium">开启自动部署</span>
            <span className="block text-muted-foreground">绑定后 push 事件默认触发 CDS 部署。</span>
          </span>
        </label>

        {linkError ? <ErrorBlock message={linkError} /> : null}

        {/*
         * 打断这一档只留给「正要把仓库绑给第二个项目」这一刻：从这里往后，一次
         * 推送会变成两个项目各构建一遍，用户有权在按下去之前知道。
         */}
        {sharedConfirm ? (
          <div className="rounded-lg border border-warn/40 bg-warn-soft px-4 py-3">
            <div className="mb-2 text-sm font-semibold text-warn">这个仓库已经绑给别的项目了</div>
            <RepoSharingConfirmBody
              repoFullName={sharedConfirm.repoFullName}
              siblings={sharedConfirm.siblings}
            />
          </div>
        ) : null}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => { setSharedConfirm(null); onOpenChange(false); }}>
            取消
          </Button>
          {sharedConfirm ? (
            <Button type="button" onClick={() => void linkRepo(sharedConfirm)} disabled={linking}>
              {linking ? <Loader2 className="animate-spin" /> : <Link2 />}
              知道了，共用这个仓库
            </Button>
          ) : (
            <Button type="button" onClick={() => void linkRepo()} disabled={!selectedRepo || linking}>
              {linking ? <Loader2 className="animate-spin" /> : <Link2 />}
              确认绑定
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type DisplayCacheDir = CacheDirInfo & { orphan: boolean };

function CacheDiagnosticTab({ onToast }: { onToast: (message: string) => void }): JSX.Element {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'ok'; data: CacheStatusResponse }
  >({ status: 'loading' });
  const [repairing, setRepairing] = useState(false);
  const [importName, setImportName] = useState('');
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importInputKey, setImportInputKey] = useState(0);
  const [importing, setImporting] = useState(false);
  const [purgeTarget, setPurgeTarget] = useState<DisplayCacheDir | null>(null);
  const [purging, setPurging] = useState(false);

  const beginRead = useSettingsReadRequest();
  const load = useCallback(async (preserve = false) => {
    const signal = beginRead();
    if (!preserve) setState({ status: 'loading' });
    try {
      const data = await apiRequest<CacheStatusResponse>('/api/cache/status', { signal });
      if (signal.aborted) return;
      setState({ status: 'ok', data });
    } catch (err) {
      if (signal.aborted) return;
      const message = messageFromError(err);
      setState(previous => preserve && previous.status === 'ok' ? previous : { status: 'error', message });
      if (preserve) throw err;
    }
  }, [beginRead]);
  useProjectSettingsRefresh(() => load(true));

  useEffect(() => {
    void load();
  }, [load]);

  async function repair(): Promise<void> {
    setRepairing(true);
    try {
      const result = await apiRequest<CacheRepairResponse>('/api/cache/repair', { method: 'POST' });
      onToast(result.message || '缓存挂载已检查');
      await load();
    } catch (err) {
      onToast(messageFromError(err));
    } finally {
      setRepairing(false);
    }
  }

  async function importCache(): Promise<void> {
    const name = importName.trim();
    if (!name) {
      onToast('请填写缓存名称');
      return;
    }
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(name)) {
      onToast('缓存名称只允许字母、数字和连字符');
      return;
    }
    if (!importFile) {
      onToast('请选择 tar.gz 文件');
      return;
    }

    setImporting(true);
    try {
      const res = await fetch(`/api/cache/import?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        credentials: 'include',
        headers: { Accept: 'application/json', 'Content-Type': 'application/gzip' },
        body: importFile,
      });
      const text = await res.text();
      let parsed: unknown = {};
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }
      if (!res.ok) {
        const message =
          typeof parsed === 'object' && parsed !== null && 'error' in parsed
            ? String((parsed as { error: unknown }).error)
            : `POST /api/cache/import → ${res.status}`;
        throw new Error(message);
      }
      const result = parsed as CacheImportResponse;
      onToast(result.message || '缓存已导入');
      setImportName('');
      setImportFile(null);
      setImportInputKey((current) => current + 1);
      await load();
    } catch (err) {
      onToast(messageFromError(err));
    } finally {
      setImporting(false);
    }
  }

  async function purgeCache(): Promise<void> {
    if (!purgeTarget) return;
    setPurging(true);
    try {
      await apiRequest(`/api/cache/purge?name=${encodeURIComponent(purgeTarget.name)}`, { method: 'POST' });
      onToast(`已清空缓存 ${purgeTarget.name}`);
      setPurgeTarget(null);
      await load();
    } catch (err) {
      onToast(messageFromError(err));
    } finally {
      setPurging(false);
    }
  }

  if (state.status === 'loading') return <LoadingBlock label="加载缓存诊断" />;
  if (state.status === 'error') return <div className="space-y-3"><ErrorBlock message={`实例共享缓存读取失败：${state.message}`} /><Button type="button" variant="outline" className="min-h-[3.25rem] text-base lg:min-h-0 lg:text-xs" onClick={()=>void load()}>重新读取实例共享缓存</Button></div>;

  const data = state.data;
  const rows: DisplayCacheDir[] = [
    ...(data.caches || []).map((cache) => ({ ...cache, orphan: false })),
    ...(data.orphans || []).map((cache) => ({ ...cache, orphan: true })),
  ];

  return (
    <div className="space-y-8">
      <Section
        title="实例共享缓存诊断"
        description="这里管理整个 CDS 实例的共享构建缓存，不按当前项目筛选。清空会影响所有引用该目录的服务；不会主动停止容器，后续 restore 或 install 需要重新下载依赖。"
      >
        <div className="space-y-5">
          <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm"><div><dt className="inline text-muted-foreground">实例共享缓存根目录：</dt><dd className="inline break-all font-mono">{data.cacheBase || '未提供'}</dd></div><div><dt className="inline text-muted-foreground">总占用：</dt><dd className="inline">{data.totalBytesHuman || formatBytes(data.totalBytes)}</dd></div><div><dt className="inline text-muted-foreground">配置标记（非项目筛选）：</dt><dd className="inline break-all font-mono">{data.projectSlug || '未提供'}</dd></div></dl>

          {data.warnings?.length ? (
            <div className="rounded-md border border-warn/40 bg-warn-soft px-4 py-3">
              <div className="mb-2 flex items-center gap-2 text-sm font-medium text-warn">
                <AlertTriangle className="h-4 w-4" />
                发现 {data.warnings.length} 条告警
              </div>
              <ul className="space-y-1 pl-5 text-sm leading-6 text-muted-foreground">
                {data.warnings.map((warning) => (
                  <li key={warning} className="list-disc">
                    {warning}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="flex flex-wrap gap-2">
            <ConfirmAction scopeKey={JSON.stringify([data.cacheBase,rows.map(row=>[row.name,row.usedByProfiles])])} title="更新实例共享缓存挂载配置？" description="这会核对本 CDS 实例全部项目的构建配置，按当前构建方式退役自动生成的旧宿主缓存挂载声明。原宿主目录和数据不移动、不删除；不会立即重建容器。" confirmLabel="更新共享挂载配置" disabled={repairing} onConfirm={repair} trigger={<Button type="button" className="min-h-[3.25rem] text-base lg:min-h-0 lg:text-xs" disabled={repairing}>{repairing ? <Loader2 className="animate-spin" /> : <Wrench />}核对共享挂载配置</Button>} />
            <Button type="button" className="min-h-[3.25rem] text-base lg:min-h-0 lg:text-xs" variant="outline" onClick={() => void load()}>
              <RefreshCw />
              刷新
            </Button>
          </div>

          <CacheTable rows={rows} onExport={exportCache} onPurge={setPurgeTarget} />
        </div>
      </Section>

      <details className="group/cache-import"><summary className="flex min-h-[3.25rem] cursor-pointer items-center gap-2 text-sm font-medium"><ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 transition-transform group-open/cache-import:rotate-90" />导入实例共享缓存包</summary><p className="mt-2 text-sm text-muted-foreground">迁移服务器时，可把旧 CDS 导出的 tar.gz 缓存包导入本 CDS 实例的共享缓存根目录。同名路径可能被覆盖，所有引用者都能读取导入内容。</p>
        <div className="mt-3 max-w-3xl">
          <div className="grid gap-3 md:grid-cols-[11.25rem_minmax(0,1fr)_auto] md:items-end">
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">缓存名称</span>
              <input
                className={monoInputClass}
                value={importName}
                onChange={(event) => setImportName(event.target.value)}
                placeholder="nuget 或 pnpm"
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">tar.gz 文件</span>
              <input
                key={importInputKey}
                className="block w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                type="file"
                accept=".tar.gz,.tgz,application/gzip"
                onChange={(event) => setImportFile(event.currentTarget.files?.[0] || null)}
              />
            </label>
            <Button type="button" onClick={() => void importCache()} disabled={importing}>
              {importing ? <Loader2 className="animate-spin" /> : <Upload />}
              导入
            </Button>
          </div>
          <div className="mt-3 text-xs text-muted-foreground">
            {importFile ? `${importFile.name}，${formatBytes(importFile.size)}` : '尚未选择文件。'}
          </div>
        </div>
      </details>

      <Dialog open={Boolean(purgeTarget)} onOpenChange={(open) => !open && setPurgeTarget(null)}>
        <DialogContent className="border-border [&>button:last-child]:min-h-[3.25rem] [&>button:last-child]:min-w-[3.25rem]">
          <DialogHeader className="pr-10">
            <DialogTitle>清空缓存目录</DialogTitle>
            <DialogDescription>
              这会清空本 CDS 实例的共享缓存 {purgeTarget?.name ? `“${purgeTarget.name}”` : ''}，影响全部引用服务；下次 restore 或 install 会重新下载依赖。
            </DialogDescription>
          </DialogHeader>
          {purgeTarget ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 font-mono text-xs text-destructive">
              <p className="break-all">{purgeTarget.hostPath}</p><p className="mt-2 break-all">引用服务：{purgeTarget.usedByProfiles.length ? purgeTarget.usedByProfiles.join('、') : '当前没有已声明的引用服务'}</p>
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" className="min-h-[3.25rem] text-base lg:min-h-0 lg:text-xs" variant="outline" onClick={() => setPurgeTarget(null)}>
              取消
            </Button>
            <Button type="button" className="min-h-[3.25rem] text-base lg:min-h-0 lg:text-xs" variant="destructive" onClick={() => void purgeCache()} disabled={purging}>
              {purging ? <Loader2 className="animate-spin" /> : <Trash2 />}
              清空缓存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function exportCache(name: string): void {
  window.location.href = `/api/cache/export?name=${encodeURIComponent(name)}`;
}

function CacheTable({
  rows,
  onExport,
  onPurge,
}: {
  rows: DisplayCacheDir[];
  onExport: (name: string) => void;
  onPurge: (cache: DisplayCacheDir) => void;
}): JSX.Element {
  if (rows.length === 0) {
    return (
      <div className="rounded-md border border-dashed border-border bg-card px-4 py-8 text-center text-sm text-muted-foreground">
        暂无缓存挂载。
      </div>
    );
  }

  return (
    <><div className="hidden overflow-x-auto rounded-md border border-border xl:block">
      <table className="w-full min-w-[57.5rem] border-collapse text-sm">
        <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
          <tr>
            <th className="px-3 py-2 font-medium">名称</th>
            <th className="px-3 py-2 font-medium">宿主机路径</th>
            <th className="px-3 py-2 font-medium">容器内路径</th>
            <th className="px-3 py-2 text-right font-medium">大小</th>
            <th className="px-3 py-2 text-right font-medium">文件数</th>
            <th className="px-3 py-2 font-medium">最近写入</th>
            <th className="px-3 py-2 font-medium">使用者</th>
            <th className="px-3 py-2 text-right font-medium">操作</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((cache) => (
            <CacheRow key={`${cache.hostPath}-${cache.containerPath}`} cache={cache} onExport={onExport} onPurge={onPurge} />
          ))}
        </tbody>
      </table>
    </div><div className="divide-y divide-border xl:hidden">{rows.map(cache=><article key={cache.hostPath+cache.containerPath} data-cache-name={cache.name} className="space-y-2 py-3"><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-medium">{cache.name}</h3><span className={`text-xs ${getCacheStatus(cache).className}`}>{getCacheStatus(cache).label}</span></div><p className="text-sm text-muted-foreground">{formatBytes(cache.sizeBytes)} · {cache.fileCount ?? '未确认'} 个文件 · {formatDate(cache.lastModified)}</p><dl className="space-y-1 text-sm"><div><dt className="text-muted-foreground">实例共享宿主路径</dt><dd className="break-all font-mono">{cache.hostPath}</dd></div><div><dt className="text-muted-foreground">容器路径</dt><dd className="break-all font-mono">{cache.containerPath}</dd></div><div><dt className="text-muted-foreground">全部引用服务</dt><dd className="break-all">{cache.usedByProfiles.length?cache.usedByProfiles.join('、'):'当前没有已声明的引用服务'}</dd></div></dl><div className="flex flex-wrap gap-2"><Button type="button" variant="outline" className="min-h-[3.25rem] text-base" onClick={()=>onExport(cache.name)} disabled={!cache.exists}><Download/>导出</Button><Button type="button" variant="outline" className="min-h-[3.25rem] text-base" onClick={()=>onPurge(cache)} disabled={!cache.exists}><Trash2/>清空</Button></div></article>)}</div></>
  );
}

function CacheRow({
  cache,
  onExport,
  onPurge,
}: {
  cache: DisplayCacheDir;
  onExport: (name: string) => void;
  onPurge: (cache: DisplayCacheDir) => void;
}): JSX.Element {
  const status = getCacheStatus(cache);
  return (
    <tr className={cache.orphan ? 'border-t border-border opacity-75' : 'border-t border-border'}>
      <td className="px-3 py-2">
        <div className="flex items-center gap-2">
          <span className={`h-2.5 w-2.5 rounded-full ${status.className}`} title={status.label} />
          <span className="font-medium">{cache.name}</span>
          {cache.orphan ? <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">孤儿</span> : null}
        </div>
      </td>
      <td className="max-w-[16.25rem] truncate px-3 py-2 font-mono text-xs" title={cache.hostPath}>
        {cache.hostPath}
      </td>
      <td className="max-w-[11.25rem] truncate px-3 py-2 font-mono text-xs" title={cache.containerPath}>
        {cache.containerPath}
      </td>
      <td className="px-3 py-2 text-right">{formatBytes(cache.sizeBytes)}</td>
      <td className="px-3 py-2 text-right">{cache.fileCount == null ? '暂无' : cache.fileCount.toLocaleString()}</td>
      <td className="px-3 py-2 text-muted-foreground">{formatDate(cache.lastModified)}</td>
      <td className="max-w-[11.25rem] truncate px-3 py-2 text-muted-foreground" title={cache.usedByProfiles.join(', ')}>
        {cache.usedByProfiles.length ? cache.usedByProfiles.join(', ') : '暂无'}
      </td>
      <td className="px-3 py-2">
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => onExport(cache.name)} disabled={!cache.exists}>
            <Download />
            导出
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => onPurge(cache)} disabled={!cache.exists}>
            <Trash2 />
            清空
          </Button>
        </div>
      </td>
    </tr>
  );
}

function getCacheStatus(cache: CacheDirInfo): { label: string; className: string } {
  if (!cache.exists) return { label: '目录不存在', className: 'bg-destructive' };
  if ((cache.sizeBytes || 0) === 0 && (cache.fileCount || 0) === 0) {
    return { label: '目录为空', className: 'bg-warn' };
  }
  return { label: '已有缓存', className: 'bg-ok' };
}

function StatsTab({ project, projectId }: { project: ProjectSummary; projectId: string }): JSX.Element {
  return (
    <div className="space-y-8">
      <Section title="项目运营汇总" description="计数来自项目和分支状态，随 MongoDB split store 持久化。">
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          <MetricTile
            label="分支数"
            value={numberValue(project.branchCount)}
            className="min-w-0 bg-card p-4"
            valueClassName="whitespace-normal overflow-visible text-clip break-all text-xl font-semibold"
          />
          <MetricTile
            label="运行分支"
            value={numberValue(project.runningBranchCount)}
            className="min-w-0 bg-card p-4"
            valueClassName="whitespace-normal overflow-visible text-clip break-all text-xl font-semibold"
          />
          <MetricTile
            label="运行服务"
            value={numberValue(project.runningServiceCount)}
            className="min-w-0 bg-card p-4"
            valueClassName="whitespace-normal overflow-visible text-clip break-all text-xl font-semibold"
          />
          <MetricTile
            label="最近部署"
            value={formatDate(project.lastDeployedAt)}
            className="min-w-0 bg-card p-4"
            valueClassName="whitespace-normal overflow-visible text-clip break-all text-xl font-semibold"
          />
          <MetricTile
            label="累计部署"
            value={numberValue(project.deployCount)}
            className="min-w-0 bg-card p-4"
            valueClassName="whitespace-normal overflow-visible text-clip break-all text-xl font-semibold"
          />
          <MetricTile
            label="累计拉取"
            value={numberValue(project.pullCount)}
            className="min-w-0 bg-card p-4"
            valueClassName="whitespace-normal overflow-visible text-clip break-all text-xl font-semibold"
          />
          <MetricTile
            label="停止容器"
            value={numberValue(project.stopCount)}
            className="min-w-0 bg-card p-4"
            valueClassName="whitespace-normal overflow-visible text-clip break-all text-xl font-semibold"
          />
          <MetricTile
            label="AI 占用"
            value={numberValue(project.aiOpCount)}
            className="min-w-0 bg-card p-4"
            valueClassName="whitespace-normal overflow-visible text-clip break-all text-xl font-semibold"
          />
        </div>
      </Section>
      <BranchStats projectId={projectId} />
    </div>
  );
}

function BranchStats({ projectId }: { projectId: string }): JSX.Element {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'ok'; branches: BranchSummary[] }
  >({ status: 'loading' });

  const beginRead = useSettingsReadRequest();
  const load = useCallback(async (preserve = false) => {
    const signal = beginRead();
    if (!preserve) setState({ status: 'loading' });
    try {
      const data = await apiRequest<BranchesResponse>(`/api/branches?project=${encodeURIComponent(projectId)}&live=false`);
      if (signal.aborted) return;
      setState({ status: 'ok', branches: data.branches || [] });
    } catch (err) {
      if (signal.aborted) return;
      const message = messageFromError(err);
      setState(previous => preserve && previous.status === 'ok' ? previous : { status: 'error', message });
      if (preserve) throw err;
    }
  }, [projectId, beginRead]);
  useProjectSettingsRefresh(() => load(true));

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <Section title="分支详细计数">
      {state.status === 'loading' ? <LoadingBlock label="加载分支统计" /> : null}
      {state.status === 'error' ? <ErrorBlock message={state.message} /> : null}
      {state.status === 'ok' && state.branches.length === 0 ? (
        <div className="rounded-md border border-dashed border-border bg-card px-4 py-6 text-sm text-muted-foreground">
          当前项目还没有分支。
        </div>
      ) : null}
      {state.status === 'ok' && state.branches.length > 0 ? (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full min-w-[45rem] border-collapse text-sm">
            <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">分支</th>
                <th className="px-3 py-2 font-medium">部署</th>
                <th className="px-3 py-2 font-medium">拉取</th>
                <th className="px-3 py-2 font-medium">停止</th>
                <th className="px-3 py-2 font-medium">AI 占用</th>
                <th className="px-3 py-2 font-medium">调试切换</th>
                <th className="px-3 py-2 font-medium">最近部署</th>
              </tr>
            </thead>
            <tbody>
              {state.branches.map((branch) => (
                <tr key={branch.id || branch.branch} className="border-t border-border">
                  <td className="px-3 py-2 font-medium">{branch.branch || branch.id || '未命名分支'}</td>
                  <td className="px-3 py-2">{numberValue(branch.deployCount)}</td>
                  <td className="px-3 py-2">{numberValue(branch.pullCount)}</td>
                  <td className="px-3 py-2">{numberValue(branch.stopCount)}</td>
                  <td className="px-3 py-2">{numberValue(branch.aiOpCount)}</td>
                  <td className="px-3 py-2">{numberValue(branch.debugCount)}</td>
                  <td className="px-3 py-2 text-muted-foreground">{formatDate(branch.lastDeployAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </Section>
  );
}

function ActivityTab({ projectId }: { projectId: string }): JSX.Element {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'ok'; logs: ActivityLogEntry[] }
  >({ status: 'loading' });

  const beginRead = useSettingsReadRequest();
  const load = useCallback(async (preserve = false) => {
    const signal = beginRead();
    if (!preserve) setState({ status: 'loading' });
    try {
      const data = await apiRequest<ActivityLogsResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/activity-logs?limit=50`,
      );
      if (signal.aborted) return;
      setState({ status: 'ok', logs: data.logs || [] });
    } catch (err) {
      if (signal.aborted) return;
      const message = messageFromError(err);
      setState(previous => preserve && previous.status === 'ok' ? previous : { status: 'error', message });
      if (preserve) throw err;
    }
  }, [projectId, beginRead]);
  useProjectSettingsRefresh(() => load(true));

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <Section
      title="最近活动日志"
      description="按时间倒序展示最近 50 条项目活动。"
    >
      <div className="mb-4">
        <Button variant="outline" size="sm" onClick={() => void load()}>
          <RefreshCw />
          刷新
        </Button>
      </div>
      {state.status === 'loading' ? <LoadingBlock label="加载活动日志" /> : null}
      {state.status === 'error' ? <ErrorBlock message={state.message} /> : null}
      {state.status === 'ok' && state.logs.length === 0 ? (
        <div className="rounded-md border border-dashed border-border bg-card px-4 py-6 text-sm text-muted-foreground">
          暂无活动记录。
        </div>
      ) : null}
      {state.status === 'ok' && state.logs.length > 0 ? (
        <div className="space-y-2">
          {state.logs.map((entry, index) => (
            <ActivityItem key={`${entry.at}-${entry.type}-${index}`} entry={entry} />
          ))}
        </div>
      ) : null}
    </Section>
  );
}

/**
 * 把 actor 字符串归类成显示标签 + chip 颜色 — 用户反馈 2026-05-07
 * "项目活动日志一律显示 user,看不出是 user 还是自动部署"。
 *
 * 来源(actor-resolver.ts 优先级):
 *   - 'system:webhook'        → GitHub webhook 自动触发(蓝色)
 *   - 'system:slash-command'  → PR 评论里 /cds 指令(蓝色)
 *   - 'system:<其他>'         → 其他内部系统调用(灰色)
 *   - 'ai:<name>' / 'ai'      → AI agent (紫色)
 *   - 'user'                  → 浏览器登录用户(默认色)
 *   - undefined               → '系统'(更早期数据)
 */
function classifyActor(raw: string | undefined): { label: string; tone: string } {
  if (!raw) return { label: '系统', tone: 'border-muted bg-muted/20 text-muted-foreground' };
  if (raw === 'system:webhook') {
    return { label: 'GitHub Webhook', tone: 'border-info/40 bg-info-soft text-info' };
  }
  if (raw === 'system:slash-command') {
    return { label: 'PR 指令', tone: 'border-info/40 bg-info-soft text-info' };
  }
  if (raw.startsWith('system:')) {
    return { label: raw.slice('system:'.length) || '系统', tone: 'border-muted bg-muted/30 text-muted-foreground' };
  }
  if (raw.startsWith('ai:')) {
    return { label: `AI · ${raw.slice('ai:'.length)}`, tone: 'border-purple-500/40 bg-purple-500/10 text-purple-700 dark:text-purple-300' };
  }
  if (raw === 'ai') {
    return { label: 'AI', tone: 'border-purple-500/40 bg-purple-500/10 text-purple-700 dark:text-purple-300' };
  }
  if (raw === 'user') {
    return { label: '用户', tone: 'border-ok/40 bg-ok-soft text-ok' };
  }
  // 兜底:可能是真实用户名
  return { label: raw, tone: 'border-ok/40 bg-ok-soft text-ok' };
}

function ActivityItem({ entry }: { entry: ActivityLogEntry }): JSX.Element {
  const typeLabel = activityTypeLabels[entry.type] || entry.type || '活动';
  const branch = entry.branchName || entry.branchId || '无分支';
  const actor = classifyActor(entry.actor);
  const [expanded, setExpanded] = useState(false);
  // 2026-05-07 wave 1.2:错误事件用 destructive 边框 + 浅红底高亮,
  // 让用户从一屏 50 条里一眼看出哪条失败 / 哪条中止。
  const isError = entry.type.includes('failed') || entry.type.includes('error');
  const isAborted = entry.type.includes('aborted');
  const rowTone = isError
    ? 'border border-destructive/40 bg-destructive/5'
    : isAborted
      ? 'border border-warn/40 bg-warn-soft'
      : 'cds-surface-raised cds-hairline';

  return (
    <div className={`${rowTone}`}>
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="grid w-full gap-2 px-3 py-3 text-left text-sm md:grid-cols-[1.25rem_10rem_7.5rem_minmax(0,1fr)_8.75rem] md:items-center hover:bg-muted/10"
        aria-expanded={expanded}
      >
        {expanded ? <ChevronDown className="h-4 w-4 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
        <div className="font-mono text-xs text-muted-foreground">{formatDate(entry.at)}</div>
        <div className={`font-medium ${isError ? 'text-destructive' : isAborted ? 'text-warn' : ''}`}>
          {typeLabel}
        </div>
        <div className="min-w-0 truncate text-muted-foreground">
          <GitBranch className="mr-1 inline h-4 w-4 align-[-3px]" />
          {branch}
          {entry.note ? <span className="ml-2">{entry.note}</span> : null}
        </div>
        <div className="flex justify-end">
          <span
            className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[0.6875rem] ${actor.tone}`}
            title={entry.actor || '系统'}
          >
            {actor.label}
          </span>
        </div>
      </button>
      {expanded ? (
        <div className="border-t border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-3 text-xs space-y-1">
          <DetailRow label="完整时间" value={entry.at} mono />
          <DetailRow label="事件类型" value={entry.type} mono />
          {entry.id ? <DetailRow label="事件 ID" value={entry.id} mono /> : null}
          {entry.branchId ? <DetailRow label="分支 ID" value={entry.branchId} mono /> : null}
          {entry.branchName ? <DetailRow label="分支名" value={entry.branchName} /> : null}
          <DetailRow label="actor 原值" value={entry.actor || '(空)'} mono />
          {entry.note ? <DetailRow label="备注" value={entry.note} /> : null}
        </div>
      ) : null}
    </div>
  );
}

function DetailRow({ label, value, mono }: { label: string; value: string; mono?: boolean }): JSX.Element {
  return (
    <div className="flex flex-wrap gap-x-3">
      <span className="text-muted-foreground">{label}:</span>
      <span className={mono ? 'font-mono break-all' : 'break-all'}>{value}</span>
    </div>
  );
}

function DangerZoneTab({
  project,
  onToast,
}: {
  project: ProjectSummary;
  onToast: (message: string) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const canDelete = !project.legacyFlag;
  const name = displayName(project);

  async function deleteProject(): Promise<void> {
    setDeleting(true);
    setError('');
    try {
      await apiRequest(`/api/projects/${encodeURIComponent(project.id)}`, { method: 'DELETE' });
      onToast('项目已删除，正在返回项目列表');
      window.setTimeout(() => {
        window.location.href = '/project-list';
      }, 600);
    } catch (err) {
      setError(messageFromError(err));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="space-y-8">
      <Section
        title="危险区"
        description="这些操作不可撤销。删除项目前请确认不再需要项目内分支、构建配置、基础设施和路由状态。"
        tone="danger"
      >
        <div className="max-w-3xl rounded-md border border-destructive/30 bg-destructive/10 px-4 py-4">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
            <div className="min-w-0 space-y-2">
              <div className="font-medium text-destructive">删除项目</div>
              {canDelete ? (
                <div className="text-sm leading-6 text-muted-foreground">
                  将删除 <CodePill>{name}</CodePill> 的项目状态，并尝试移除 Docker 网络{' '}
                  <CodePill>{project.dockerNetwork || '暂无'}</CodePill>。
                </div>
              ) : (
                <div className="text-sm leading-6 text-muted-foreground">
                  legacy 默认项目受保护，必须先迁移到真实项目名后才能删除。
                </div>
              )}
            </div>
            <Button type="button" variant="destructive" onClick={() => setOpen(true)} disabled={!canDelete}>
              <Trash2 />
              删除此项目
            </Button>
          </div>
        </div>
      </Section>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>删除项目</DialogTitle>
            <DialogDescription>
              将永久删除项目 “{name}” 及其项目内状态。此操作不可撤销。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 cds-surface-raised cds-hairline px-3 py-3 text-sm">
            <InfoRow label="项目 ID" value={project.id} />
            <InfoRow label="Docker 网络" value={project.dockerNetwork || '暂无'} />
          </div>
          {error ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button type="button" variant="destructive" onClick={() => void deleteProject()} disabled={deleting}>
              {deleting ? <Loader2 className="animate-spin" /> : <Trash2 />}
              删除项目
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

const activityTypeLabels: Record<string, string> = {
  deploy: '部署完成',
  'deploy-failed': '部署失败',
  pull: '拉取代码',
  stop: '停止容器',
  'colormark-on': '标记调试中',
  'colormark-off': '取消调试中',
  'ai-occupy': 'AI 占用开始',
  'ai-release': 'AI 占用结束',
  'branch-deleted': '删除分支',
  'branch-created': '创建分支',
  'branch-archived': '归档分支',
  'branch-restored': '恢复归档',
};

interface ProjectDeliveryResponse {
  revision: string;
  projectRevision: string;
  planBranches: Array<{ id: string; branch: string }>;
  generationSource: { branchId: string; branch: string; commitSha: string | null } | null;
  projectId: string;
  mode: 'managed' | 'compose';
  managedSpec: {
    apps: Array<Record<string, unknown>>;
    capabilities: Array<Record<string, unknown>>;
  };
  effectiveProfiles: Array<{
    id: string;
    name: string;
    workDir: string;
    containerPort: number;
    dependsOn?: string[];
    readinessProbe?: { path?: string; noHttp?: boolean };
    managedBuild?: {
      stack: string;
      installCommand?: string;
      buildCommand?: string;
      startCommand: string;
      artifactImage: string;
    };
  }>;
  planUpdatedAt?: string;
}

function ProjectDeliveryTab({ projectId, onToast }: { projectId: string; onToast: (message: string) => void }): JSX.Element {
  const [state, setState] = useState<{ status: 'loading' | 'ok' | 'error'; data?: ProjectDeliveryResponse; message?: string }>({ status: 'loading' });
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [specText, setSpecText] = useState('');
  const [draftMode, setDraftMode] = useState<'managed' | 'compose'>('compose');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [resultUnknown, setResultUnknown] = useState(false);
  const [readError, setReadError] = useState('');
  const [sourceNotice, setSourceNotice] = useState('');
  const selectedBranch = useRef(new URLSearchParams(window.location.search).get('fromBranch') || '');
  const [branchId, setBranchId] = useState(selectedBranch.current);
  const savedSpec = useRef('');
  const savedMode = useRef<'managed' | 'compose'>('compose');
  const beginRead = useSettingsReadRequest();
  const load = useCallback(async (preserve = false, sourceId = selectedBranch.current) => {
    const signal = beginRead();
    if (!preserve) setState({ status: 'loading' });
    setReadError('');
    try {
      const endpoint = `/api/projects/${encodeURIComponent(projectId)}/delivery`;
      let data = await apiRequest<ProjectDeliveryResponse>(`${endpoint}${sourceId ? `?branchId=${encodeURIComponent(sourceId)}` : ''}`, { signal });
      const branches = data.planBranches || [];
      const sourceUnavailable = Boolean(sourceId && !branches.some(branch => branch.id === sourceId));
      if (sourceUnavailable) sourceId = '';
      let notice = sourceUnavailable ? '原分支已不可用，请重新选择生成依据。' : '';
      if (!sourceId && branches.length === 1) {
        sourceId = branches[0].id;
        if (sourceUnavailable) notice = `原分支已不可用，已改用唯一可用分支 ${branches[0].branch}，保存前请核对。`;
        data = await apiRequest<ProjectDeliveryResponse>(`${endpoint}?branchId=${encodeURIComponent(sourceId)}`, { signal });
      }
      if (!signal.aborted) setSourceNotice(notice);
      if (signal.aborted) return;
      selectedBranch.current = sourceId;
      setBranchId(sourceId);
      const previousSpec = savedSpec.current, previousMode = savedMode.current;
      const next = JSON.stringify(data.managedSpec || { apps: [], capabilities: [] }, null, 2);
      savedSpec.current = next; savedMode.current = data.mode;
      setSpecText(current => preserve && current !== previousSpec ? current : next);
      setDraftMode(current => preserve && current !== previousMode ? current : data.mode);
      setState({ status: 'ok', data }); setSaveError(''); setResultUnknown(false);
    } catch (err) {
      if (signal.aborted) return;
      const message = messageFromError(err); setReadError(message);
      setState(previous => preserve && previous.status === 'ok' ? previous : { status: 'error', message });
      if (preserve) throw err;
    }
  }, [projectId, beginRead]);
  useProjectSettingsRefresh(() => load(true));
  useEffect(() => { void load(); }, [load]);

  async function save(): Promise<void> {
    if (state.status !== 'ok' || !state.data || saving || resultUnknown || !state.data.revision || !state.data.projectRevision) return;
    let managedSpec: ProjectDeliveryResponse['managedSpec'] | undefined;
    if (draftMode === 'managed') {
      try { managedSpec = JSON.parse(specText) as ProjectDeliveryResponse['managedSpec']; }
      catch { setSaveError('应用声明不是有效 JSON，请修正后保存。'); return; }
    }
    setSaving(true); setSaveError('');
    try {
      const result = await apiRequest<{ mode: 'managed' | 'compose'; managedSpec: ProjectDeliveryResponse['managedSpec']; plan: { profiles: ProjectDeliveryResponse['effectiveProfiles']; generatedAt: string } | null }>(`/api/projects/${encodeURIComponent(projectId)}/delivery`, {
        method: 'PUT', body: { mode: draftMode, managedSpec, generatePlan: true, branchId: draftMode === 'managed' ? branchId : undefined, expectedRevision: draftMode === 'managed' ? state.data.revision : state.data.projectRevision },
      });
      if (!alive.current) return;
      beginRead.cancel();
      savedMode.current = result.mode; savedSpec.current = specText;
      setState(current => current.data ? { status: 'ok', data: { ...current.data, mode: result.mode, managedSpec: result.managedSpec, effectiveProfiles: result.plan?.profiles || [], planUpdatedAt: result.plan?.generatedAt } } : current);
      onToast(result.mode === 'managed' ? '交付模式与生成配置已保存，重新部署分支后使用。' : 'Compose 交付模式已保存，现有项目配置继续使用。');
      try { await load(true); } catch { setReadError('保存已确认，重新读取失败。当前显示已保存结果，请稍后刷新核对。'); }
    } catch (err) {
      if (!alive.current) return;
      const knownRejection = err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408;
      setResultUnknown(!knownRejection || (err instanceof ApiError && [409, 428].includes(err.status)));
      const body = err instanceof ApiError && err.body && typeof err.body === 'object' ? err.body as {error?:string;message?:string} : null;
      setSaveError(`${knownRejection ? '未保存，原配置保持不变' : '保存结果未确认，请先重新读取核对，勿重复提交'}：${body?.message || body?.error || messageFromError(err)}`);
    } finally { if (alive.current) setSaving(false); }
  }
  if (state.status === 'loading') return <LoadingBlock label="加载交付模式" />;
  if (state.status === 'error' || !state.data) return <div className="space-y-3"><ErrorBlock message={state.message || '交付模式加载失败'} /><Button onClick={() => void load()}>重试</Button></div>;
  const data = state.data;
  const atomicContractAvailable = typeof data.revision === 'string' && Boolean(data.revision) && typeof data.projectRevision === 'string' && Boolean(data.projectRevision);
  const dirty = draftMode !== savedMode.current || (draftMode === 'managed' && specText !== savedSpec.current);
  const sourceReady = data.generationSource?.branchId === branchId && Boolean(data.generationSource.commitSha);
  return <div className="space-y-5">
    <Section title="交付模式" description="设置影响当前项目。保存托管模式会生成并替换项目配置；不会自动部署，分支重新部署后使用。">
      <p role="status" className="mb-3 text-sm text-muted-foreground">上次读取的已保存模式：{data.mode === 'managed' ? '托管' : 'Compose'}{dirty ? ' · 有未保存修改' : ''}</p>
      <fieldset className="grid gap-3 md:grid-cols-2" disabled={saving}><legend className="sr-only">选择交付模式（点击不会保存）</legend>
        {(['managed', 'compose'] as const).map(mode => <label key={mode} className={`flex cursor-pointer items-start gap-3 rounded-md border p-4 ${draftMode === mode ? 'border-primary bg-primary/5' : 'border-border'}`}><input type="radio" name="delivery-mode" className="mt-1 h-4 w-4 accent-primary" checked={draftMode === mode} onChange={() => setDraftMode(mode)} /><span><span className="font-semibold">{mode === 'managed' ? '托管模式' : 'Compose 模式'}</span><span className="mt-1 block text-sm leading-6 text-muted-foreground">{mode === 'managed' ? 'CDS 根据分支代码生成构建与启动配置，适合常规 Web、API 和 Worker。' : '自行维护 cds-compose.yml，适合特殊网络、多服务和自定义镜像。'}</span></span></label>)}
      </fieldset>
    </Section>
    {draftMode === 'managed' ? <Section title="托管应用声明" description="apps 留空时扫描所选分支；capabilities 仅写逻辑资源引用和变量名，不填密钥值。">
      <div className="mb-3 space-y-2 text-sm">
        {sourceNotice ? <p role="status" className="text-warn">{sourceNotice}</p> : null}
        {data.planBranches?.length === 1 ? <p>生成依据：<strong>{data.planBranches[0].branch}</strong></p> : <label className="grid gap-2">生成依据分支<select aria-label="生成依据分支" className={inputClass} value={branchId} disabled={saving} onChange={event => { const id = event.target.value; selectedBranch.current = id; setBranchId(id); void load(true, id).catch(() => undefined); }}><option value="">请选择分支</option>{data.planBranches?.map(branch => <option key={branch.id} value={branch.id}>{branch.branch}</option>)}</select></label>}
        {sourceReady ? <p className="text-muted-foreground">代码版本 <code>{data.generationSource?.commitSha?.slice(0, 12)}</code></p> : <p className="text-warn">{!data.planBranches?.length ? '项目还没有分支。先创建并同步分支，再生成托管配置。' : branchId ? '分支版本未确认或有未提交文件。请同步并提交或还原变更后重新读取。' : '选择分支后读取代码版本，保存时以该版本生成配置。'}</p>}
      </div>
      <textarea aria-label="托管应用声明" className={`${textareaClass} min-h-56 font-mono text-sm leading-5`} value={specText} onChange={event => setSpecText(event.target.value)} disabled={saving} spellCheck={false} />
      <Button className="mt-2" variant="ghost" onClick={() => setSpecText(JSON.stringify({ apps: [], capabilities: [] }, null, 2))} disabled={saving}>改用自动识别（待保存）</Button>
    </Section> : null}
    {!atomicContractAvailable ? <p role="alert" className="text-sm text-warn">当前服务版本未确认，暂不能保存交付设置。请重新读取；若持续出现，请联系系统管理员确认更新完成。</p> : null}
    {saveError ? <p role="alert" className="text-sm text-destructive">{saveError}。声明草稿已保留。</p> : null}
    {readError ? <p role="alert" className="text-sm text-destructive">{readError}</p> : null}
    <div className="flex flex-wrap gap-2"><Button onClick={() => void save()} disabled={saving || !atomicContractAvailable || resultUnknown || (!dirty && draftMode === 'compose') || (draftMode === 'managed' && !sourceReady)}>{saving ? <Loader2 className="animate-spin" /> : <Save />}{draftMode === 'managed' ? dirty ? '保存并生成项目配置' : '重新生成项目配置' : '保存交付模式'}</Button><Button variant="outline" disabled={saving} onClick={() => void load(true).catch(() => undefined)}>重新读取并核对</Button></div>
    {data.mode === 'managed' ? <Section title="已保存的托管配置" description={data.planUpdatedAt ? `生成于 ${new Date(data.planUpdatedAt).toLocaleString()}；修改上方草稿不会改变这些配置。` : '尚未生成项目配置。'}>
            {data.effectiveProfiles.length === 0 ? (
              <div className="rounded-md border border-dashed border-[hsl(var(--hairline))] px-4 py-8 text-center text-sm text-muted-foreground">
                暂无生效配置。项目至少需要一条已克隆分支，或在 apps 中显式声明应用目录。
              </div>
            ) : (
              <div className="space-y-3">
                {data.effectiveProfiles.map((profile) => (
                  <div key={profile.id} className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">{profile.name}</span>
                      <CodePill>{profile.managedBuild?.stack || 'managed'}</CodePill>
                      <CodePill>{profile.workDir}</CodePill>
                      <span className="text-xs text-muted-foreground">端口 {profile.containerPort}</span>
                    </div>
                    <dl className="mt-3 grid gap-2 text-xs md:grid-cols-[6.25rem_minmax(0,1fr)]">
                      <dt className="text-muted-foreground">构建</dt>
                      <dd className="break-all font-mono">{[profile.managedBuild?.installCommand, profile.managedBuild?.buildCommand].filter(Boolean).join(' && ') || '无需构建'}</dd>
                      <dt className="text-muted-foreground">启动</dt>
                      <dd className="break-all font-mono">{profile.managedBuild?.startCommand || '未生成'}</dd>
                      <dt className="text-muted-foreground">产物</dt>
                      <dd className="break-all font-mono">{profile.managedBuild?.artifactImage || '未生成'}</dd>
                      <dt className="text-muted-foreground">能力依赖</dt>
                      <dd>{profile.dependsOn?.join('、') || '无'}</dd>
                    </dl>
                  </div>
                ))}
              </div>
            )}
    </Section> : null}
  </div>;
}

// ─────────────────────────────────────────────────────────────
// 项目基础设施 Tab(2026-05-28 新增)
// 用户反馈:openvisual 的烂 minio infra 配置没法在 UI 里删,只能调
// `/api/infra/:id?project=<id>` DELETE。本 Tab 把列表 + 启停 + 删除做出来。
// ─────────────────────────────────────────────────────────────

interface ProjectInfraService {
  id: string;
  projectId: string;
  name: string;
  dockerImage: string;
  containerPort: number;
  hostPort: number;
  containerName: string;
  status: 'running' | 'stopped' | 'error';
  errorMessage?: string;
  command?: string | string[];
  entrypoint?: string | string[];
  restartPolicy?: string;
  createdAt: string;
}

// 项目配置 Tab — 虚拟 cds-compose.yml 读写 + 三级权威标注 (2026-05-29)
interface ComposeAuthorityEntry {
  path: string;
  authority: 'repo' | 'platform' | 'user';
  reason: string;
  known: boolean;
}
interface ProjectComposeResponse {
  yaml: string;
  hasPersisted: boolean;
  version: number;
  updatedAt: string | null;
  source: string | null;
  authority: ComposeAuthorityEntry[];
}

const AUTHORITY_META: Record<'repo' | 'platform' | 'user', { label: string; desc: string; cls: string }> = {
  repo: { label: 'repo 权威', desc: '构建/启动方式，由仓库结构决定，可改但应回写 repo', cls: 'bg-info-soft text-info' },
  platform: { label: 'platform 权威', desc: '端口/网络/域名，由 CDS 分配，只读', cls: 'bg-warn-soft text-warn' },
  user: { label: 'user 权威', desc: '环境变量等运营参数，用户可覆盖', cls: 'bg-ok-soft text-ok' },
};

function ProjectComposeTab({
  projectId,
  onToast,
}: {
  projectId: string;
  onToast: (message: string) => void;
}): JSX.Element {
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const query = new URLSearchParams(window.location.search);
  const section = query.get('section') || (query.get('tab') === 'build' ? 'services' : query.get('tab') === 'routing' ? 'routing' : '');
  const sectionKey = section === 'services' ? 'services' : section === 'routing' ? 'x-cds-routing' : '';
  function locateSection(): void {
    const editor = editorRef.current;
    if (!editor || !sectionKey) return;
    const match = new RegExp(`^${sectionKey}:.*$`, 'm').exec(editor.value);
    if (!match) return;
    editor.focus({ preventScroll: true });
    editor.setSelectionRange(match.index, match.index + match[0].length);
    const lineHeight = parseFloat(getComputedStyle(editor).lineHeight) || parseFloat(getComputedStyle(editor).fontSize);
    editor.scrollTop = editor.value.slice(0, match.index).split('\n').length * lineHeight - editor.clientHeight / 3;
  }
  const [data, setData] = useState<ProjectComposeResponse | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);

  const savedYaml = useRef('');
  const [readError, setReadError] = useState('');
  const beginRefreshRead = useSettingsReadRequest();
  const refresh = useCallback(async (preserve = false) => {
    const signal = beginRefreshRead();
    setReadError('');
    try {
      const res = await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/compose`), { credentials: 'include', signal });
      const body = await res.json();
      if (signal.aborted) return;
      if (!res.ok) { setReadError(body.error || String(res.status)); onToast(`加载失败:${body.error || res.status}`); return; }
      setData(body as ProjectComposeResponse);
      const previous = savedYaml.current;
      const next = body.yaml || '';
      savedYaml.current = next;
      setDraft(current => preserve && current !== previous ? current : next);
      if (!preserve) setDirty(false);
    } catch (err) {
      if (signal.aborted) return;
      setReadError((err as Error).message);
      onToast(`加载异常:${(err as Error).message}`);
    }
  }, [projectId, onToast, beginRefreshRead]);

  useEffect(() => { void refresh(); }, [refresh]);
  useProjectSettingsRefresh(() => refresh(true));

  useEffect(() => {
    if (data) locateSection();
    // 定位只在首次读取目标配置后执行，后续编辑不抢焦点。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Boolean(data), sectionKey]);

  const onSave = useCallback(async () => {
    if (!draft.trim()) { onToast('配置不能为空'); return; }
    setBusy(true);
    try {
      const res = await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/compose`), {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ yaml: draft, actor: 'user', source: 'manual-edit' }),
      });
      const body = await res.json();
      if (!res.ok) {
        if (body.violations && body.violations.length > 0) {
          const paths = body.violations.map((v: { path: string }) => v.path).join('、');
          onToast(`保存被拒:${paths} 属于平台权威,不可修改`);
        } else {
          onToast(`保存失败:${body.error || res.status}`);
        }
        return;
      }
      onToast(`已保存为 v${body.version}(改动 ${(body.changedPaths || []).length} 个字段)`);
      await refresh();
    } catch (err) {
      onToast(`保存异常:${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, [draft, projectId, onToast, refresh]);

  if (!data && readError) return <div className="space-y-3"><ErrorBlock message={readError} /><Button onClick={() => void refresh()}>重试</Button></div>;
  if (!data) return <LoadingBlock label="加载项目配置…" />;

  // 按权威分组统计
  const counts = data.authority.reduce(
    (acc, a) => { acc[a.authority] = (acc[a.authority] || 0) + 1; return acc; },
    {} as Record<string, number>,
  );

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h3 className="text-base font-semibold">项目配置(cds-compose.yml)</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          修改影响当前项目的所有分支配置；保存不会自动重新部署，构建与路由变更需在相应分支重新部署后生效。
          {data.hasPersisted
            ? <> 当前 <span className="font-mono">v{data.version}</span>{data.updatedAt ? ` · ${new Date(data.updatedAt).toLocaleString()}` : ''}{data.source ? ` · 来源 ${data.source}` : ''}。</>
            : <> 该项目尚未固化配置,下方是从已落库 profile/infra 反向生成的<strong>只读起点</strong>,编辑保存后即成为正式 SSOT。</>}
        </p>
      </div>

      {sectionKey ? <div className="flex flex-wrap items-center gap-2 text-sm" role="status">
        <strong>{section === 'services' ? '构建与启动' : '自定义路由'}</strong>
        {new RegExp(`^${sectionKey}:`, 'm').test(draft)
          ? <><span className="text-muted-foreground">编辑下方 <code>{sectionKey}</code> 配置。</span><Button type="button" variant="outline" size="sm" onClick={locateSection}>定位配置段</Button></>
          : <span className="text-muted-foreground">当前配置没有 <code>{sectionKey}</code> 段。{section === 'routing' ? '尚未定义额外自定义路由；服务路径也可在 services 的 cds.path-prefix 标签中配置。' : '请先在项目配置中定义服务。'}</span>}
      </div> : null}

      {/* 三级权威图例 */}
      <div className="flex flex-wrap gap-2 text-xs">
        {(['repo', 'platform', 'user'] as const).map((k) => (
          <span key={k} className={`inline-flex items-center gap-1 rounded px-2 py-1 ${AUTHORITY_META[k].cls}`} title={AUTHORITY_META[k].desc}>
            {AUTHORITY_META[k].label}{counts[k] ? ` · ${counts[k]}` : ''}
          </span>
        ))}
        <span className="self-center text-muted-foreground">platform 字段(端口/网络/域名)受保护,保存时若改动会被拒绝</span>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" asChild>
          <a href={apiUrl(`/api/projects/${encodeURIComponent(projectId)}/compose.yml`)} download="cds-compose.yml">
            <Download /> 下载 cds-compose.yml
          </a>
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => { void navigator.clipboard?.writeText(draft); onToast('已复制到剪贴板'); }}>
          复制
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => void refresh()} disabled={busy}>
          <RefreshCw /> 重新加载
        </Button>
        <Button type="button" variant="default" size="sm" onClick={() => void onSave()} disabled={busy || !dirty}>
          {busy ? <Loader2 className="animate-spin" /> : <Save />} 保存配置
        </Button>
      </div>

      <textarea
        ref={editorRef}
        aria-label="项目配置 YAML"
        value={draft}
        onChange={(e) => { setDraft(e.target.value); setDirty(true); }}
        className="w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-3 font-mono text-xs"
        rows={20}
        spellCheck={false}
        disabled={busy}
        style={{ minHeight: '20rem', overflowY: 'auto' }}
      />

      {/* 字段权威明细 */}
      {data.authority.length > 0 ? (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">字段权威明细({data.authority.length})</summary>
          <div className="mt-2 space-y-1">
            {data.authority.map((a) => (
              <div key={a.path} className="flex items-center gap-2">
                <span className={`inline-flex shrink-0 rounded px-1.5 py-0.5 ${AUTHORITY_META[a.authority].cls}`}>{a.authority}</span>
                <code className="font-mono">{a.path}</code>
                <span className="truncate text-muted-foreground">{a.reason}</span>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}

// ---- 项目迁移(配置打包复刻 + 数据迁移扫描，2026-06-23) ----

interface MigrationPeer {
  id: string;
  name: string;
  baseUrl: string;
  hasKey: boolean;
  keyMasked: string | null;
  createdAt: string;
  lastVerifiedAt?: string;
  remoteLabel?: string;
}

interface ConfigPreview {
  yaml: string;
  bytes: number;
  summary: { profiles: number; infra: number; envVars: number; routingRules: number };
}

interface ReplicateResult {
  ok: boolean;
  dryRun: boolean;
  cleanMode: string;
  sentBytes: number;
  remoteStatus: number;
  remoteResult: unknown;
  error?: string;
}

interface DataPlanResult {
  sourceStores: Array<{ id: string; name: string; image: string; dbName?: string }>;
  target: { reachable: boolean; error?: string };
  manualBridge: Array<{ store: string; download: string; restore: string; note: string }>;
}

interface StandbyAudit {
  checkedAt: string;
  remoteReachable: boolean;
  protocolReady: boolean;
  repositoryMatches: boolean;
  configMatches: boolean;
  secretKeysMatch: boolean;
  defaultBranchMatches: boolean;
  dataSnapshotReady: boolean;
  currentDataVerified?: boolean;
  dataReadinessReason?: string;
  readyForFailover: boolean;
  missingBranches: string[];
  divergentBranches: Array<{ name: string; sourceCommit: string | null; targetCommit: string | null }>;
  performance: {
    samples: number;
    healthP50Ms: number | null;
    healthP95Ms: number | null;
    fingerprintMs: number | null;
    localFingerprintMs: number;
  };
  error?: string;
}

interface StandbyConfig {
  peerId: string;
  remoteProjectId: string;
  enabled: boolean;
  intervalMinutes: number;
  branchSyncPolicy?: 'audit-only' | 'catalog' | 'warm-running';
  autoFailover: false;
  lastAudit?: StandbyAudit;
  lastBranchSync?: StandbyBranchSyncResult;
}

interface StandbyBranchSyncResult {
  completedAt: string;
  dryRun: boolean;
  policy: 'audit-only' | 'catalog' | 'warm-running';
  sourceBranchCount: number;
  targetBranchCount: number;
  planned: Array<{ name: string; kind: 'create' | 'deploy' | 'stop' | 'divergent'; reason: string }>;
  created: string[];
  deployed: string[];
  stopped: string[];
  divergent: Array<{ name: string; sourceCommit: string | null; targetCommit: string | null }>;
  failed: Array<{ name: string; action: string; error: string }>;
}

export function ProjectMigrationTab({
  projectId,
  onToast,
}: {
  projectId: string;
  onToast: (message: string) => void;
}): JSX.Element {
  const base = `/api/projects/${encodeURIComponent(projectId)}/migration`;

  const [peers, setPeers] = useState<MigrationPeer[] | null>(null);
  const [selectedPeerId, setSelectedPeerId] = useState<string>('');
  const peerSelectionEdited = useRef(false);
  const [newName, setNewName] = useState('');
  const [newUrl, setNewUrl] = useState('');
  const [newKey, setNewKey] = useState('');
  const [adding, setAdding] = useState(false);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);

  const [preview, setPreview] = useState<ConfigPreview | null>(null);
  const [showYaml, setShowYaml] = useState(false);
  const [replicating, setReplicating] = useState<'dry' | 'apply' | null>(null);
  const [replicateResult, setReplicateResult] = useState<ReplicateResult | null>(null);

  const [scanning, setScanning] = useState(false);
  const [dataPlan, setDataPlan] = useState<DataPlanResult | null>(null);
  const [standby, setStandby] = useState<StandbyConfig | null>(null);
  const [standbyRemoteProjectId, setStandbyRemoteProjectId] = useState(projectId);
  const [standbyEnabled, setStandbyEnabled] = useState(false);
  const [standbyInterval, setStandbyInterval] = useState(15);
  const [branchSyncPolicy, setBranchSyncPolicy] = useState<'audit-only' | 'catalog' | 'warm-running'>('audit-only');
  const [savingStandby, setSavingStandby] = useState(false);
  const [auditingStandby, setAuditingStandby] = useState(false);
  const [syncingBranches, setSyncingBranches] = useState<'dry' | 'apply' | null>(null);
  const [branchSyncResult, setBranchSyncResult] = useState<StandbyBranchSyncResult | null>(null);
  const [auditElapsedSeconds, setAuditElapsedSeconds] = useState(0);
  const standbyReadyForFailover = standby?.lastAudit?.readyForFailover && standby.lastAudit.currentDataVerified === true;

  // projectId 切换时:① 立刻清空上一个项目的残留(预览 cds-compose 含明文 env,绝不能跨项目串显);
  // ② 旧项目的慢响应到达时用 liveProjectId 丢弃,避免覆盖新项目视图(Bugbot High「Stale migration preview leak」)。
  const liveProjectId = useRef(projectId);
  liveProjectId.current = projectId;
  useEffect(() => {
    peerSelectionEdited.current = false;
    setPeers(null); setPreview(null); setSelectedPeerId('');
    setReplicateResult(null); setDataPlan(null); setShowYaml(false);
    setReplicating(null); setScanning(false);
    setStandby(null); setStandbyRemoteProjectId(projectId); setStandbyEnabled(false);
    setStandbyInterval(15); setBranchSyncPolicy('audit-only'); setBranchSyncResult(null);
    setSavingStandby(false); setAuditingStandby(false); setSyncingBranches(null);
  }, [projectId]);

  const beginPeersRead = useSettingsReadRequest();
  const loadPeers = useCallback(async () => {
    const signal = beginPeersRead();
    const reqPid = projectId;
    try {
      const res = await fetch(apiUrl(`${base}/peers`), { credentials: 'include', signal });
      const body = await res.json();
      if (signal.aborted) return;
      if (reqPid !== liveProjectId.current) return; // 项目已切换,丢弃旧响应
      if (!res.ok) { onToast(`加载迁移目标失败:${body.error || res.status}`); setPeers(previous => previous ?? []); return; }
      const list = (body.peers || []) as MigrationPeer[];
      setPeers(list);
      setSelectedPeerId((prev) => prev || (list[0]?.id ?? ''));
    } catch (err) {
      if (signal.aborted) return;
      if (reqPid !== liveProjectId.current) return;
      onToast(`加载异常:${(err as Error).message}`);
      setPeers(previous => previous ?? []); // 失败也要退出 loading,否则一直卡在「加载迁移设置…」(Bugbot「Migration tab infinite loading」)
    }
  }, [base, onToast, projectId, beginPeersRead]);

  const beginPreviewRead = useSettingsReadRequest();
  const loadPreview = useCallback(async () => {
    const signal = beginPreviewRead();
    const reqPid = projectId;
    try {
      const res = await fetch(apiUrl(`${base}/config-preview`), { credentials: 'include', signal });
      const body = await res.json();
      if (signal.aborted) return;
      if (reqPid !== liveProjectId.current) return; // 项目已切换,丢弃旧响应(防别项目 cds-compose + env 泄露)
      if (!res.ok) { onToast(`加载配置预览失败:${body.error || res.status}`); return; }
      setPreview(body as ConfigPreview);
    } catch (err) {
      if (signal.aborted) return;
      if (reqPid !== liveProjectId.current) return;
      onToast(`加载异常:${(err as Error).message}`);
    }
  }, [base, onToast, projectId, beginPreviewRead]);

  const loadStandby = useCallback(async () => {
    const reqPid = projectId;
    try {
      const res = await fetch(apiUrl(`${base}/standby`), { credentials: 'include' });
      const body = await res.json();
      if (reqPid !== liveProjectId.current) return;
      if (!res.ok) { onToast(`加载备用站设置失败:${body.error || res.status}`); return; }
      const config = (body.config || null) as StandbyConfig | null;
      setStandby(config);
      if (config) {
        if (!peerSelectionEdited.current) setSelectedPeerId(config.peerId);
        setStandbyRemoteProjectId(config.remoteProjectId);
        setStandbyEnabled(config.enabled);
        setStandbyInterval(config.intervalMinutes);
        setBranchSyncPolicy(config.branchSyncPolicy || 'audit-only');
        setBranchSyncResult(config.lastBranchSync || null);
      }
    } catch (err) {
      if (reqPid === liveProjectId.current) onToast(`加载备用站设置异常:${(err as Error).message}`);
    }
  }, [base, onToast, projectId]);

  useEffect(() => { void loadPeers(); void loadPreview(); void loadStandby(); }, [loadPeers, loadPreview, loadStandby]);
  useProjectSettingsRefresh(() => Promise.all([loadPeers(), loadPreview(), loadStandby()]));

  useEffect(() => {
    if (!auditingStandby) { setAuditElapsedSeconds(0); return undefined; }
    const startedAt = Date.now();
    const timer = window.setInterval(() => setAuditElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1_000);
    return () => window.clearInterval(timer);
  }, [auditingStandby]);

  const addPeer = useCallback(async () => {
    if (!newUrl.trim()) { onToast('请填写目标节点地址'); return; }
    setAdding(true);
    try {
      const res = await fetch(apiUrl(`${base}/peers`), {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newName.trim(), baseUrl: newUrl.trim(), accessKey: newKey.trim() || undefined }),
      });
      const body = await res.json();
      if (!res.ok) { onToast(`添加失败:${body.error || res.status}`); return; }
      onToast('已添加迁移目标');
      setNewName(''); setNewUrl(''); setNewKey('');
      await loadPeers();
      if (body.peer?.id) { peerSelectionEdited.current = true; setSelectedPeerId(body.peer.id); }
    } catch (err) {
      onToast(`添加异常:${(err as Error).message}`);
    } finally {
      setAdding(false);
    }
  }, [base, newName, newUrl, newKey, onToast, loadPeers]);

  const verifyPeer = useCallback(async (peerId: string) => {
    setVerifyingId(peerId);
    try {
      const res = await fetch(apiUrl(`${base}/peers/${encodeURIComponent(peerId)}/verify`), {
        method: 'POST', credentials: 'include',
      });
      const body = await res.json();
      if (body.ok) onToast(`连接成功:${body.identity?.username || body.peer?.remoteLabel || '已连接'}`);
      else onToast(`连接失败:${body.error || `HTTP ${body.remoteStatus ?? res.status}`}`);
      await loadPeers();
    } catch (err) {
      onToast(`连接异常:${(err as Error).message}`);
    } finally {
      setVerifyingId(null);
    }
  }, [base, onToast, loadPeers]);

  const deletePeer = useCallback(async (peerId: string) => {
    try {
      const res = await fetch(apiUrl(`${base}/peers/${encodeURIComponent(peerId)}`), {
        method: 'DELETE', credentials: 'include',
      });
      if (!res.ok) { const b = await res.json().catch(() => ({})); onToast(`删除失败:${b.error || res.status}`); return; }
      onToast('已删除迁移目标');
      if (selectedPeerId === peerId) setSelectedPeerId('');
      await loadPeers();
    } catch (err) {
      onToast(`删除异常:${(err as Error).message}`);
    }
  }, [base, onToast, loadPeers, selectedPeerId]);

  const replicate = useCallback(async (dryRun: boolean) => {
    if (!selectedPeerId) { onToast('请先选择一个迁移目标'); return; }
    const reqPid = projectId;
    setReplicating(dryRun ? 'dry' : 'apply');
    setReplicateResult(null);
    try {
      // 只走 merge(纯新增/更新)。后端已强制 merge —— 远端 import-config 的 replace-all
      // 是全局破坏,会清掉目标其它项目的配置,迁移语义下绝不使用。
      const res = await fetch(apiUrl(`${base}/replicate-config`), {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ peerId: selectedPeerId, dryRun }),
      });
      const body = await res.json();
      if (reqPid !== liveProjectId.current) return; // 项目已切换,旧推送结果/toast 不得落到新项目
      setReplicateResult(body as ReplicateResult);
      if (body.ok) onToast(dryRun ? '预演完成:目标已返回将要变更的内容' : '配置已推送到目标 CDS 复刻');
      else onToast(`推送失败:${body.error || `HTTP ${body.remoteStatus ?? res.status}`}`);
    } catch (err) {
      if (reqPid !== liveProjectId.current) return;
      onToast(`推送异常:${(err as Error).message}`);
    } finally {
      if (reqPid === liveProjectId.current) setReplicating(null);
    }
  }, [base, selectedPeerId, onToast, projectId]);

  const runDataPlan = useCallback(async () => {
    if (!selectedPeerId) { onToast('请先选择一个迁移目标'); return; }
    const reqPid = projectId;
    setScanning(true);
    setDataPlan(null);
    try {
      const res = await fetch(apiUrl(`${base}/data-plan`), {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ peerId: selectedPeerId }),
      });
      const body = await res.json();
      if (reqPid !== liveProjectId.current) return; // 项目已切换,旧扫描结果/toast 不得落到新项目
      if (!res.ok) { onToast(`扫描失败:${body.error || res.status}`); return; }
      setDataPlan(body as DataPlanResult);
    } catch (err) {
      if (reqPid !== liveProjectId.current) return;
      onToast(`扫描异常:${(err as Error).message}`);
    } finally {
      if (reqPid === liveProjectId.current) setScanning(false);
    }
  }, [base, selectedPeerId, onToast]);

  const saveStandby = useCallback(async (): Promise<boolean> => {
    if (!selectedPeerId) { onToast('请先选择一个迁移目标'); return false; }
    if (!standbyRemoteProjectId.trim()) { onToast('请填写目标项目 ID'); return false; }
    const reqPid = projectId;
    setSavingStandby(true);
    try {
      const res = await fetch(apiUrl(`${base}/standby`), {
        method: 'PUT', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          peerId: selectedPeerId,
          remoteProjectId: standbyRemoteProjectId.trim(),
          enabled: standbyEnabled,
          intervalMinutes: standbyInterval,
          branchSyncPolicy,
        }),
      });
      const body = await res.json();
      if (reqPid !== liveProjectId.current) return false;
      if (!res.ok) { onToast(`保存备用站设置失败:${body.error || res.status}`); return false; }
      setStandby(body.config as StandbyConfig);
      onToast('备用站设置已保存');
      return true;
    } catch (err) {
      if (reqPid === liveProjectId.current) onToast(`保存备用站设置异常:${(err as Error).message}`);
      return false;
    } finally {
      if (reqPid === liveProjectId.current) setSavingStandby(false);
    }
  }, [base, branchSyncPolicy, onToast, projectId, selectedPeerId, standbyEnabled, standbyInterval, standbyRemoteProjectId]);

  const auditStandby = useCallback(async () => {
    if (!(await saveStandby())) return;
    const reqPid = projectId;
    setAuditingStandby(true);
    try {
      const res = await fetch(apiUrl(`${base}/standby/audit`), {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ peerId: selectedPeerId, remoteProjectId: standbyRemoteProjectId.trim() }),
      });
      const body = await res.json();
      if (reqPid !== liveProjectId.current) return;
      if (body.audit) {
        setStandby((current) => current ? { ...current, lastAudit: body.audit as StandbyAudit } : current);
      }
      if (!res.ok) onToast(`备用站核对未通过:${body.audit?.error || body.error || res.status}`);
      else onToast(body.audit?.readyForFailover ? '备用站已具备切换条件' : '核对完成，仍有未通过项');
      await loadStandby();
    } catch (err) {
      if (reqPid === liveProjectId.current) onToast(`备用站核对异常:${(err as Error).message}`);
    } finally {
      if (reqPid === liveProjectId.current) setAuditingStandby(false);
    }
  }, [base, loadStandby, onToast, projectId, saveStandby, selectedPeerId, standbyRemoteProjectId]);

  const reconcileBranches = useCallback(async (dryRun: boolean) => {
    if (!selectedPeerId) { onToast('请先选择一个迁移目标'); return; }
    if (!standbyRemoteProjectId.trim()) { onToast('请填写目标项目 ID'); return; }
    // 预演只提交临时方案；不能暗中保存 enabled 并触发后台真实同步。
    if (!dryRun && !(await saveStandby())) return;
    const reqPid = projectId;
    setSyncingBranches(dryRun ? 'dry' : 'apply');
    try {
      const res = await fetch(apiUrl(`${base}/standby/reconcile`), {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          peerId: selectedPeerId,
          remoteProjectId: standbyRemoteProjectId.trim(),
          policy: branchSyncPolicy,
          dryRun,
        }),
      });
      const body = await res.json();
      if (reqPid !== liveProjectId.current) return;
      if (body.result) setBranchSyncResult(body.result as StandbyBranchSyncResult);
      if (!res.ok && res.status !== 207) {
        onToast(`分支同步失败:${body.error || res.status}`);
      } else if (body.result?.failed?.length) {
        onToast(`分支同步部分完成，${body.result.failed.length} 项失败`);
      } else {
        onToast(dryRun ? '分支同步预演完成' : '分支同步完成');
      }
      if (!dryRun) await loadStandby();
    } catch (err) {
      if (reqPid === liveProjectId.current) onToast(`分支同步异常:${(err as Error).message}`);
    } finally {
      if (reqPid === liveProjectId.current) setSyncingBranches(null);
    }
  }, [base, branchSyncPolicy, loadStandby, onToast, projectId, saveStandby, selectedPeerId, standbyRemoteProjectId]);

  if (!peers) return <LoadingBlock label="加载迁移设置…" />;

  const renderRemotePreview = (result: unknown): JSX.Element | null => {
    const r = result as { valid?: boolean; applied?: boolean; preview?: Record<string, { add?: number; replace?: number; skip?: number; items?: string[] }>; message?: string } | null;
    if (!r || typeof r !== 'object') return null;
    const pv = r.preview || {};
    return (
      <div className="mt-2 space-y-1 text-xs">
        <div className="text-muted-foreground">
          目标校验:{r.valid ? '通过' : '未通过'} · {r.applied ? '已落库' : '仅预演(未改动目标)'}
        </div>
        {Object.entries(pv).map(([k, v]) => (
          <div key={k} className="flex flex-wrap items-center gap-2">
            <code className="font-mono">{k}</code>
            <span className="text-muted-foreground">新增 {v.add ?? 0} · 替换 {v.replace ?? 0} · 跳过 {v.skip ?? 0}</span>
            {(v.items || []).slice(0, 6).map((it, i) => (
              <span key={i} className="rounded bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5">{it}</span>
            ))}
          </div>
        ))}
        {r.message ? <div className="text-muted-foreground">{r.message}</div> : null}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h3 className="text-base font-semibold">项目迁移</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          把本项目「打包复刻」到另一个 CDS 节点:导出可移植的 <code className="font-mono">cds-compose</code> 配置并推送到目标节点复刻部署,再按需迁移数据库。
        </p>
      </div>

      {/* 1. 迁移目标(远端 CDS 节点) */}
      <section className="rounded-md border border-[hsl(var(--hairline))] p-4">
        <div className="mb-3 flex items-center gap-2">
          <Server className="h-4 w-4" />
          <h4 className="text-sm font-semibold">迁移目标</h4>
          <span className="text-xs text-muted-foreground">远端 CDS 节点,用其 AI Access Key 鉴权(留空则用本机同款密钥)</span>
        </div>

        <div className="mb-3 flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1">
            <label className="text-xs text-muted-foreground">名称(可选)</label>
            <input className={inputClass} style={{ width: '11.25rem' }} value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="生产 CDS" />
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-xs text-muted-foreground">节点地址</label>
            <input className={monoInputClass} style={{ width: '17.5rem' }} value={newUrl} onChange={(e) => setNewUrl(e.target.value)} placeholder="noroenrn.com" />
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-xs text-muted-foreground">Access Key(可选,留空用本机同款)</label>
            <input className={monoInputClass} style={{ width: '15rem' }} type="password" autoComplete="off" value={newKey} onChange={(e) => setNewKey(e.target.value)} placeholder="目标 AI Access Key" />
          </div>
          <Button type="button" size="sm" onClick={() => void addPeer()} disabled={adding}>
            {adding ? <Loader2 className="animate-spin" /> : <Plus />} 添加目标
          </Button>
        </div>

        {peers.length === 0 ? (
          <div className="rounded-md border border-dashed border-[hsl(var(--hairline))] p-4 text-center text-sm text-muted-foreground">
            还没有迁移目标。填入要移植到的 CDS 节点地址(如 noroenrn.com)并「添加目标」。
          </div>
        ) : (
          <div className="space-y-2">
            {peers.map((p) => (
              <div
                key={p.id}
                className={`flex flex-wrap items-center gap-2 rounded-md border p-2.5 ${selectedPeerId === p.id ? 'border-[hsl(var(--primary))]' : 'border-[hsl(var(--hairline))]'}`}
              >
                <input type="radio" name="migration-peer" checked={selectedPeerId === p.id} onChange={() => { peerSelectionEdited.current = true; setSelectedPeerId(p.id); }} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    {p.name}
                    {p.remoteLabel ? <span className="rounded bg-ok-soft px-1.5 py-0.5 text-[0.6875rem] text-ok">{p.remoteLabel}</span> : null}
                  </div>
                  <div className="truncate font-mono text-xs text-muted-foreground">
                    {p.baseUrl} · key {p.keyMasked || '本机回退'}{p.lastVerifiedAt ? ` · 验证于 ${new Date(p.lastVerifiedAt).toLocaleString()}` : ''}
                  </div>
                </div>
                <Button type="button" variant="outline" size="sm" onClick={() => void verifyPeer(p.id)} disabled={verifyingId === p.id}>
                  {verifyingId === p.id ? <Loader2 className="animate-spin" /> : <ShieldCheck />} 测试连接
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => void deletePeer(p.id)}>
                  <Trash2 />
                </Button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 2. 配置复刻 */}
      <section className="rounded-md border border-[hsl(var(--hairline))] p-4">
        <div className="mb-3 flex items-center gap-2">
          <Send className="h-4 w-4" />
          <h4 className="text-sm font-semibold">配置复刻</h4>
          <span className="text-xs text-muted-foreground">导出本项目配置并推送到目标 CDS 复刻部署</span>
        </div>

        {preview ? (
          <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded bg-[hsl(var(--surface-sunken))] px-2 py-1">构建配置 {preview.summary.profiles}</span>
            <span className="rounded bg-[hsl(var(--surface-sunken))] px-2 py-1">基础设施 {preview.summary.infra}</span>
            <span className="rounded bg-[hsl(var(--surface-sunken))] px-2 py-1">环境变量 {preview.summary.envVars}</span>
            <span className="rounded bg-[hsl(var(--surface-sunken))] px-2 py-1">路由规则 {preview.summary.routingRules}</span>
            <span className="text-muted-foreground">{preview.bytes} 字节</span>
            <Button type="button" variant="ghost" size="sm" onClick={() => setShowYaml((v) => !v)}>
              <Eye /> {showYaml ? '隐藏' : '查看'} YAML
            </Button>
          </div>
        ) : null}

        {showYaml && preview ? (
          <textarea
            readOnly value={preview.yaml}
            className="mb-3 w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-3 font-mono text-xs"
            rows={12} spellCheck={false} style={{ minHeight: '12.5rem', overflowY: 'auto' }}
          />
        ) : null}

        <div className="mb-2 flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => void replicate(true)} disabled={replicating !== null || !selectedPeerId}>
            {replicating === 'dry' ? <Loader2 className="animate-spin" /> : <Eye />} 预演(dry-run)
          </Button>
          <Button type="button" size="sm" onClick={() => void replicate(false)} disabled={replicating !== null || !selectedPeerId}>
            {replicating === 'apply' ? <Loader2 className="animate-spin" /> : <Send />} 推送复刻
          </Button>
        </div>

        <p className="text-xs text-muted-foreground">
          复刻只做「合并」(新增/更新),不会删除目标节点上任何已有配置;先用「预演」看目标将要变更的内容再推送。
        </p>

        {replicateResult ? (
          <div className={`mt-3 rounded-md border p-3 ${replicateResult.ok ? 'border-ok/40 bg-ok-soft' : 'border-destructive/40 bg-destructive/5'}`}>
            <div className="text-sm font-medium">
              {replicateResult.ok ? (replicateResult.dryRun ? '预演成功' : '已推送复刻') : '推送失败'}
              <span className="ml-2 text-xs text-muted-foreground">远端 HTTP {replicateResult.remoteStatus} · 发送 {replicateResult.sentBytes} 字节 · {replicateResult.cleanMode}</span>
            </div>
            {replicateResult.error ? <div className="mt-1 text-xs text-destructive">{replicateResult.error}</div> : null}
            {renderRemotePreview(replicateResult.remoteResult)}
          </div>
        ) : null}
      </section>

      {/* 3. 备用站持续核对 */}
      <section className="rounded-md border border-[hsl(var(--hairline))] p-4">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4" />
              <h4 className="text-sm font-semibold">备用站核对</h4>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              对比配置指纹、密钥项、主分支提交、数据快照证据与访问耗时。密钥值不会跨节点传输，自动切流保持关闭。
            </p>
          </div>
          <Button type="button" size="sm" onClick={() => void auditStandby()} disabled={auditingStandby || savingStandby || !selectedPeerId}>
            {auditingStandby ? <Loader2 className="animate-spin" /> : <RefreshCw />}
            {auditingStandby ? `正在核对 ${auditElapsedSeconds}s` : '保存并立即核对'}
          </Button>
        </div>

        <div className="mb-3 flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            目标项目 ID
            <input
              className={monoInputClass}
              style={{ width: '17.5rem' }}
              value={standbyRemoteProjectId}
              onChange={(event) => setStandbyRemoteProjectId(event.target.value)}
              placeholder={projectId}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            自动核对间隔（分钟）
            <input
              className={monoInputClass}
              style={{ width: '9rem' }}
              type="number"
              min={5}
              max={1440}
              value={standbyInterval}
              onChange={(event) => setStandbyInterval(Number(event.target.value))}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            分支同步策略
            <select
              className={monoInputClass}
              style={{ width: '13rem' }}
              value={branchSyncPolicy}
              onChange={(event) => setBranchSyncPolicy(event.target.value as typeof branchSyncPolicy)}
            >
              <option value="audit-only">只核对</option>
              <option value="catalog">补齐分支目录</option>
              <option value="warm-running">补齐并对齐运行态</option>
            </select>
          </label>
          <label className="flex items-center gap-2 pb-2 text-sm">
            <input type="checkbox" checked={standbyEnabled} onChange={(event) => setStandbyEnabled(event.target.checked)} />
            按间隔持续核对
          </label>
          <Button type="button" variant="outline" size="sm" onClick={() => void saveStandby()} disabled={savingStandby || auditingStandby || !selectedPeerId}>
            {savingStandby ? <Loader2 className="animate-spin" /> : <Save />} 保存设置
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => void reconcileBranches(true)} disabled={syncingBranches !== null || savingStandby || !selectedPeerId}>
            {syncingBranches === 'dry' ? <Loader2 className="animate-spin" /> : <Eye />} 预演分支同步
          </Button>
          <Button type="button" size="sm" onClick={() => void reconcileBranches(false)} disabled={syncingBranches !== null || savingStandby || branchSyncPolicy === 'audit-only' || !selectedPeerId}>
            {syncingBranches === 'apply' ? <Loader2 className="animate-spin" /> : <RefreshCw />} 立即同步分支
          </Button>
        </div>

        <p className="mb-3 text-xs text-muted-foreground">
          “补齐分支目录”只创建缺少的分支，不启动容器；“补齐并对齐运行态”会让备用站跟随源站启动或停止。目标独有分支不会删除，提交不同的分支不会自动覆盖。
        </p>

        {branchSyncResult ? (
          <div className="mb-3 overflow-x-auto rounded-md border border-[hsl(var(--hairline))]">
            <table className="w-full text-left text-xs">
              <thead className="bg-[hsl(var(--surface-sunken))] text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">分支同步</th>
                  <th className="px-3 py-2 font-medium">数量</th>
                  <th className="px-3 py-2 font-medium">结果</th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-t border-[hsl(var(--hairline))]">
                  <td className="px-3 py-2">源站 / 目标</td>
                  <td className="px-3 py-2">{branchSyncResult.sourceBranchCount} / {branchSyncResult.targetBranchCount}</td>
                  <td className="px-3 py-2 text-muted-foreground">{branchSyncResult.dryRun ? '预演' : '已执行'} · {branchSyncResult.policy}</td>
                </tr>
                <tr className="border-t border-[hsl(var(--hairline))]">
                  <td className="px-3 py-2">本轮动作</td>
                  <td className="px-3 py-2">{branchSyncResult.planned.length}</td>
                  <td className="px-3 py-2 text-muted-foreground">
                    创建 {branchSyncResult.created.length}，启动 {branchSyncResult.deployed.length}，停止 {branchSyncResult.stopped.length}，分叉 {branchSyncResult.divergent.length}，失败 {branchSyncResult.failed.length}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        ) : null}

        {standby?.lastAudit ? (
          <div className="overflow-x-auto rounded-md border border-[hsl(var(--hairline))]">
            <table className="w-full text-left text-xs">
              <thead className="bg-[hsl(var(--surface-sunken))] text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">核对项</th>
                  <th className="px-3 py-2 font-medium">结果</th>
                  <th className="px-3 py-2 font-medium">证据</th>
                </tr>
              </thead>
              <tbody>
                {[
                  ['目标 CDS', standby.lastAudit.remoteReachable, standby.lastAudit.protocolReady ? '可达，协议兼容' : (standby.lastAudit.error || '不可达')],
                  ['代码仓库', standby.lastAudit.repositoryMatches, standby.lastAudit.repositoryMatches ? '两端绑定同一仓库' : '仓库身份不同或缺失'],
                  ['配置与密钥项', standby.lastAudit.configMatches && standby.lastAudit.secretKeysMatch, `配置 ${standby.lastAudit.configMatches ? '一致' : '不一致'}，密钥项 ${standby.lastAudit.secretKeysMatch ? '齐全' : '有差异'}`],
                  ['主分支提交', standby.lastAudit.defaultBranchMatches, standby.lastAudit.defaultBranchMatches ? '提交一致' : '提交不一致或缺少主分支'],
                  ['当前数据就绪', standby.lastAudit.currentDataVerified === true, standby.lastAudit.dataReadinessReason
                    || (standby.lastAudit.dataSnapshotReady ? '已有历史快照，请重新核对当前数据' : '尚无当前数据一致性证据')],
                ].map(([label, passed, evidence]) => (
                  <tr key={String(label)} className="border-t border-[hsl(var(--hairline))]">
                    <td className="px-3 py-2 font-medium">{String(label)}</td>
                    <td className={`px-3 py-2 ${passed ? 'text-ok' : 'text-warn'}`}>{passed ? '通过' : '未通过'}</td>
                    <td className="px-3 py-2 text-muted-foreground">{String(evidence)}</td>
                  </tr>
                ))}
                <tr className="border-t border-[hsl(var(--hairline))]">
                  <td className="px-3 py-2 font-medium">控制面耗时</td>
                  <td className="px-3 py-2">{standby.lastAudit.performance.samples} 次样本</td>
                  <td className="px-3 py-2 text-muted-foreground">
                    目标健康 p50 {standby.lastAudit.performance.healthP50Ms ?? '-'} ms，p95 {standby.lastAudit.performance.healthP95Ms ?? '-'} ms，指纹 {standby.lastAudit.performance.fingerprintMs ?? '-'} ms
                  </td>
                </tr>
              </tbody>
            </table>
            <div className={`border-t border-[hsl(var(--hairline))] px-3 py-2 text-sm font-medium ${standbyReadyForFailover ? 'text-ok' : 'text-warn'}`}>
              {standbyReadyForFailover ? '全部门禁通过，可以进入切流演练' : '尚不允许切流，请先处理表格中的未通过项'}
              <span className="ml-2 text-xs font-normal text-muted-foreground">核对于 {new Date(standby.lastAudit.checkedAt).toLocaleString()}</span>
            </div>
          </div>
        ) : (
          <div className="rounded-md border border-dashed border-[hsl(var(--hairline))] p-4 text-center text-sm text-muted-foreground">
            尚无核对记录。选择上方目标节点，填写目标项目 ID 后运行一次核对。
          </div>
        )}
      </section>

      {/* 4. 数据迁移(扫描,高级折叠) */}
      <details className="rounded-md border border-[hsl(var(--hairline))] p-4">
        <summary className="flex cursor-pointer items-center gap-2">
          <Database className="h-4 w-4" />
          <h4 className="inline text-sm font-semibold">数据迁移(高级)</h4>
          <span className="text-xs text-muted-foreground">扫描源库与目标可达性;全量落库走已测的备份/恢复原语</span>
        </summary>

        <Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => void runDataPlan()} disabled={scanning || !selectedPeerId}>
          {scanning ? <Loader2 className="animate-spin" /> : <RefreshCw />} 扫描数据迁移计划
        </Button>

        {dataPlan ? (
          <div className="mt-3 space-y-2 text-xs">
            <div className="text-muted-foreground">
              目标可达:{dataPlan.target.reachable ? '是' : `否${dataPlan.target.error ? ` (${dataPlan.target.error})` : ''}`}
            </div>
            {dataPlan.sourceStores.length === 0 ? (
              <div className="text-muted-foreground">本项目未发现 MongoDB 基础设施。</div>
            ) : (
              dataPlan.manualBridge.map((b) => (
                <div key={b.store} className="rounded-md border border-[hsl(var(--hairline))] p-2.5">
                  <div className="text-sm font-medium">{b.store}</div>
                  <div className="mt-1 text-muted-foreground">{b.note}</div>
                  <div className="mt-1 flex flex-wrap gap-2">
                    <Button type="button" variant="outline" size="sm" asChild>
                      <a href={apiUrl(b.download)} download>
                        <Download /> 下载源库快照
                      </a>
                    </Button>
                    <code className="self-center font-mono text-[0.6875rem] text-muted-foreground">恢复到 → {b.restore}</code>
                  </div>
                </div>
              ))
            )}
            <p className="text-muted-foreground">
              提示:建议先完成「配置复刻」,使目标节点 infra id 与源端对齐,再做数据迁移。
            </p>
          </div>
        ) : null}
      </details>
    </div>
  );
}

interface ProjectStorageVolumeRow {
  name: string;
  sizeBytes: number | null;
  sizeHuman: string;
  mountedBy: string[];
  containerPath: string;
  type: 'volume' | 'bind';
  note?: string;
}

interface ProjectStorageDiskInfo {
  filesystem?: string;
  totalBytes: number | null;
  usedBytes: number | null;
  availBytes: number | null;
  usePercent: number | null;
  mountedOn?: string;
}

interface ProjectStorageResponse {
  volumes: ProjectStorageVolumeRow[];
  totalBytes: number;
  totalHuman: string;
  diskInfo?: ProjectStorageDiskInfo;
  note?: string;
}

function ProjectStorageTab({
  projectId,
  onToast,
}: {
  projectId: string;
  onToast: (message: string) => void;
}): JSX.Element {
  const [data, setData] = useState<ProjectStorageResponse | null>(null);
  const [busy, setBusy] = useState(false);

  const [readError, setReadError] = useState('');
  const beginRefreshRead = useSettingsReadRequest();
  const refresh = useCallback(async () => {
    const signal = beginRefreshRead();
    setReadError('');
    setBusy(true);
    try {
      const res = await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/storage`), { credentials: 'include', signal });
      const body = await res.json();
      if (signal.aborted) return;
      if (!res.ok) { setReadError(body.error || String(res.status)); onToast(`加载失败：${body.error || res.status}`); return; }
      setData(body as ProjectStorageResponse);
    } catch (err) {
      if (signal.aborted) return;
      setReadError((err as Error).message);
      onToast(`加载异常：${(err as Error).message}`);
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }, [projectId, onToast, beginRefreshRead]);

  useEffect(() => { void refresh(); }, [refresh]);
  useProjectSettingsRefresh(refresh);

  if (!data && readError) return <div className="space-y-3"><ErrorBlock message={readError} /><Button onClick={() => void refresh()}>重试</Button></div>;
  if (!data) return <LoadingBlock label="加载存储信息…" />;

  const disk = data.diskInfo;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold">项目存储</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            本项目各基础设施服务的数据卷（docker named volume）大小与挂载关系。
            数据卷在重建容器时会保留，删除前请确认数据已备份。
          </p>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => void refresh()} disabled={busy}>
          {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />} 刷新
        </Button>
      </div>

      {/* 概览：总占用 + 卷数量 + 可选磁盘信息 */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <MetricTile
          icon={<Database className="h-3.5 w-3.5" />}
          label="数据卷总占用"
          value={data.totalHuman}
        />
        <MetricTile
          icon={<HardDrive className="h-3.5 w-3.5" />}
          label="数据卷数量"
          value={data.volumes.length}
        />
        {disk ? (
          <MetricTile
            icon={<HardDrive className="h-3.5 w-3.5" />}
            label="宿主机磁盘"
            value={
              disk.usePercent != null
                ? `已用 ${disk.usePercent}%`
                : '未知'
            }
            detail={
              disk.availBytes != null
                ? `剩余 ${formatBytes(disk.availBytes)}${disk.mountedOn ? ` · ${disk.mountedOn}` : ''}`
                : undefined
            }
          />
        ) : null}
      </div>

      {data.note ? (
        <div className="flex items-start gap-2 rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-xs text-warn">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{data.note}</span>
        </div>
      ) : null}

      {/* 卷列表 / 空状态 */}
      {data.volumes.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-md border border-dashed border-border px-4 py-10 text-center">
          <Database className="h-8 w-8 text-muted-foreground" />
          <div className="text-sm font-medium">该项目还没有任何数据卷</div>
          <p className="max-w-md text-xs text-muted-foreground">
            数据卷由基础设施服务（如 MongoDB / Redis）声明。先到「基础设施」标签页添加带数据卷的服务，
            或在「项目配置」里给服务补上 volumes，重新同步后这里就会出现卷的占用情况。
          </p>
          <Button type="button" variant="outline" size="sm" asChild>
            <a href={`#infra`} onClick={(e) => { e.preventDefault(); window.location.hash = 'infra'; }}>
              前往基础设施
            </a>
          </Button>
        </div>
      ) : (
        <div className="overflow-hidden rounded-md border border-border">
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left font-medium">数据卷</th>
                <th className="px-3 py-2 text-right font-medium">大小</th>
                <th className="px-3 py-2 text-left font-medium">挂载服务</th>
                <th className="px-3 py-2 text-left font-medium">容器内路径</th>
                <th className="px-3 py-2 text-left font-medium">类型</th>
              </tr>
            </thead>
            <tbody>
              {data.volumes.map((vol) => (
                <tr key={vol.name} className="border-t border-border align-top">
                  <td className="px-3 py-2">
                    <code className="font-mono text-xs">{vol.name}</code>
                    {vol.note ? (
                      <div className="mt-0.5 text-xs text-muted-foreground">{vol.note}</div>
                    ) : null}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-xs">
                    {vol.sizeHuman}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap gap-1">
                      {vol.mountedBy.map((svc) => (
                        <span key={svc} className="inline-flex rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{svc}</span>
                      ))}
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <code className="font-mono text-xs text-muted-foreground">{vol.containerPath || '—'}</code>
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {vol.type === 'bind' ? '目录挂载' : '数据卷'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ProjectInfraTab({
  projectId,
  onToast,
}: {
  projectId: string;
  onToast: (message: string) => void;
}): JSX.Element {
  const [services, setServices] = useState<ProjectInfraService[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [resyncOpen, setResyncOpen] = useState(false);

  const beginRefreshRead = useSettingsReadRequest();
  const refresh = useCallback(async () => {
    const signal = beginRefreshRead();
    try {
      setError(null);
      const data = await apiRequest<{ services?: ProjectInfraService[] }>(
        `/api/infra?project=${encodeURIComponent(projectId)}&live=1`, { signal },
      );
      if (signal.aborted) return;
      setServices(data.services || []);
    } catch (err) {
      if (signal.aborted) return;
      const msg = err instanceof ApiError ? err.message : (err as Error).message;
      setError(msg || '加载失败');
      setServices(previous => previous ?? []);
    }
  }, [projectId, beginRefreshRead]);

  useEffect(() => { void refresh(); }, [refresh]);
  useProjectSettingsRefresh(refresh);

  const doStart = useCallback(async (id: string) => {
    setBusy(id);
    try {
      await apiRequest(`/api/infra/${encodeURIComponent(id)}/start?project=${encodeURIComponent(projectId)}`, { method: 'POST' });
      onToast(`已启动 ${id}`);
      await refresh();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : (err as Error).message;
      onToast(`启动失败:${msg}`);
    } finally {
      setBusy(null);
    }
  }, [projectId, refresh, onToast]);

  const doStop = useCallback(async (id: string) => {
    setBusy(id);
    try {
      await apiRequest(`/api/infra/${encodeURIComponent(id)}/stop?project=${encodeURIComponent(projectId)}`, { method: 'POST' });
      onToast(`已停止 ${id}`);
      await refresh();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : (err as Error).message;
      onToast(`停止失败:${msg}`);
    } finally {
      setBusy(null);
    }
  }, [projectId, refresh, onToast]);

  const doDelete = useCallback(async (id: string) => {
    setBusy(id);
    try {
      await apiRequest(`/api/infra/${encodeURIComponent(id)}?project=${encodeURIComponent(projectId)}`, { method: 'DELETE' });
      onToast(`已删除 ${id}`);
      setConfirmDeleteId(null);
      await refresh();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : (err as Error).message;
      onToast(`删除失败:${msg}`);
    } finally {
      setBusy(null);
    }
  }, [projectId, refresh, onToast]);

  if (services === null) return <LoadingBlock label="加载基础设施列表…" />;
  if (error && services.length === 0) return <ErrorBlock message={error} />;

  const runningCount = services.filter((s) => s.status === 'running').length;
  const stoppedCount = services.filter((s) => s.status !== 'running').length;

  const doStopAll = async (): Promise<void> => {
    if (busy) return;
    const running = services.filter((s) => s.status === 'running');
    if (running.length === 0) return;
    setBusy('__bulk__');
    try {
      for (const s of running) {
        try {
          await apiRequest(`/api/infra/${encodeURIComponent(s.id)}/stop?project=${encodeURIComponent(projectId)}`, { method: 'POST' });
        } catch { /* tolerate single failure */ }
      }
      onToast(`已停止 ${running.length} 个 infra 服务(数据卷保留)`);
      await refresh();
    } finally {
      setBusy(null);
    }
  };

  const doStartAll = async (): Promise<void> => {
    if (busy) return;
    const stopped = services.filter((s) => s.status !== 'running');
    if (stopped.length === 0) return;
    setBusy('__bulk__');
    try {
      for (const s of stopped) {
        try {
          await apiRequest(`/api/infra/${encodeURIComponent(s.id)}/start?project=${encodeURIComponent(projectId)}`, { method: 'POST' });
        } catch { /* tolerate */ }
      }
      onToast(`已启动 ${stopped.length} 个 infra 服务`);
      await refresh();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-3" data-project-infra>
      <div className="flex flex-col gap-3 xl:flex-row xl:items-start xl:justify-between">
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-semibold">项目基础设施</h3>
          <p className="mt-1 text-sm leading-6 text-muted-foreground">
            mongodb / redis / postgres 等 infra 容器,跟随项目独立部署。审批 cds-compose.yml 时自动创建,这里可启停/删除。
          </p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            <span className="font-medium text-foreground/80">数据卷不丢失</span>:删除/停止容器不影响 docker named volume,
            下次同名 infra 创建会自动挂回原数据。
          </p>
        </div>
        <div className="flex flex-wrap gap-2 shrink-0">
          <Button className="min-h-[3.25rem] min-w-[3.25rem] sm:min-h-0 sm:min-w-0" type="button" variant="outline" size="sm"
            onClick={doStartAll} disabled={busy !== null || stoppedCount === 0}
            title={stoppedCount === 0 ? '没有可启动的服务' : `启动 ${stoppedCount} 个已停止的服务`}>
            全部启动 {stoppedCount > 0 ? `(${stoppedCount})` : ''}
          </Button>
          <Button className="min-h-[3.25rem] min-w-[3.25rem] sm:min-h-0 sm:min-w-0" type="button" variant="outline" size="sm"
            onClick={doStopAll} disabled={busy !== null || runningCount === 0}
            title={runningCount === 0 ? '没有正在运行的服务' : `停止 ${runningCount} 个运行中的服务(数据保留)`}>
            全部停止 {runningCount > 0 ? `(${runningCount})` : ''}
          </Button>
          <Button className="min-h-[3.25rem] min-w-[3.25rem] sm:min-h-0 sm:min-w-0" type="button" variant="default" size="sm" onClick={() => setResyncOpen(true)} disabled={busy !== null}>
            重新同步配置
          </Button>
          <Button className="min-h-[3.25rem] min-w-[3.25rem] sm:min-h-0 sm:min-w-0" type="button" variant="outline" size="sm" onClick={refresh} disabled={busy !== null}>
            <RefreshCw /> 刷新
          </Button>
        </div>
      </div>

      <InfraResyncDialog
        open={resyncOpen}
        onOpenChange={(open) => { setResyncOpen(open); if (!open) void refresh(); }}
        projectId={projectId}
        onToast={onToast}
      />

      {services.length === 0 ? (
        <div className="rounded-md border border-dashed border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-6 text-center text-sm text-muted-foreground">
          该项目尚无 infra 容器
        </div>
      ) : (
        <div className="space-y-2">
          {services.map((svc) => {
            const isBusy = busy === svc.id;
            const cmdText = svc.command === undefined ? null
              : Array.isArray(svc.command) ? svc.command.join(' ')
              : String(svc.command);
            return (
              <div
                key={svc.id}
                data-infra-id={svc.id}
                className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] p-3"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-start gap-x-3 gap-y-1 text-sm">
                      <span className="min-w-0 break-words font-semibold text-foreground">{svc.name}</span>
                      <span className={
                        `inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-xs ` +
                        (svc.status === 'running'
                          ? 'bg-ok-soft text-ok'
                          : svc.status === 'error'
                            ? 'bg-bad-soft text-bad'
                            : 'bg-muted text-muted-foreground')
                      }>
                        {svc.status === 'running' ? '运行中' : svc.status === 'error' ? '错误' : '已停止'}
                      </span>
                    </div>
                    <code className="mt-1 block break-all font-mono text-xs text-muted-foreground">{svc.id}</code>
                    <div className="mt-1 break-all text-xs text-muted-foreground font-mono">
                      {svc.dockerImage}
                      {' · '}
                      :{svc.hostPort}→{svc.containerPort}
                    </div>
                    {cmdText ? (
                      <div className="mt-1 text-xs leading-5 text-muted-foreground font-mono break-all">
                        cmd: {cmdText}
                      </div>
                    ) : null}
                    {svc.errorMessage ? (
                      <div className="mt-1.5 text-xs leading-5 break-words text-bad">
                        {svc.errorMessage}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-2">
                    {svc.status === 'running' ? (
                      <Button className="min-h-[3.25rem] min-w-[3.25rem] sm:min-h-0 sm:min-w-0" type="button" variant="outline" size="sm" onClick={() => doStop(svc.id)} disabled={isBusy}>
                        {isBusy ? <Loader2 className="animate-spin" /> : null}
                        停止
                      </Button>
                    ) : (
                      <Button className="min-h-[3.25rem] min-w-[3.25rem] sm:min-h-0 sm:min-w-0" type="button" variant="outline" size="sm" onClick={() => doStart(svc.id)} disabled={isBusy}>
                        {isBusy ? <Loader2 className="animate-spin" /> : null}
                        启动
                      </Button>
                    )}
                    <Button
                      className="min-h-[3.25rem] min-w-[3.25rem] sm:min-h-0 sm:min-w-0"
                      type="button"
                      variant="destructive"
                      size="sm"
                      onClick={() => setConfirmDeleteId(svc.id)}
                      disabled={isBusy}
                    >
                      <Trash2 />
                      删除
                    </Button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Dialog open={confirmDeleteId !== null} onOpenChange={(open) => { if (!open) setConfirmDeleteId(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-destructive" />
              确认删除 infra 服务
            </DialogTitle>
            <DialogDescription>
              将停止并删除容器 <code className="break-all font-mono">{confirmDeleteId}</code>,以及对应的持久卷映射记录。
              数据卷本身不会被删(volumes 由 docker 单独管理),但服务不会再启动。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button className="min-h-[3.25rem] min-w-[3.25rem] sm:min-h-0 sm:min-w-0" type="button" variant="outline" onClick={() => setConfirmDeleteId(null)}>取消</Button>
            <Button
                      className="min-h-[3.25rem] min-w-[3.25rem] sm:min-h-0 sm:min-w-0"
              type="button"
              variant="destructive"
              onClick={() => confirmDeleteId && doDelete(confirmDeleteId)}
              disabled={busy !== null}
            >
              {busy !== null ? <Loader2 className="animate-spin" /> : null}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// 项目基础设施 重新同步对话框 (2026-05-29)
// 用户反馈:"我想重新初始化这个项目, 比如彻底重装这个数据库啊...
//   缺乏一个重新从 cds-compose.yml 初始化的功能...这是个断头应用了"
// ─────────────────────────────────────────────────────────────

interface ResyncDiff {
  adds: Array<{ id: string; name: string; dockerImage: string; containerPort: number }>;
  updates: Array<{ id: string; name: string; reasons: string[] }>;
  removes: Array<{ id: string; name: string; containerName: string; status: string }>;
  noChange: Array<{ id: string; name: string }>;
}

function InfraResyncDialog({
  open, onOpenChange, projectId, onToast,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  onToast: (message: string) => void;
}): JSX.Element {
  const [yamlText, setYamlText] = useState('');
  const dialogs = useCdsDialog(open ? projectId : undefined);
  const [diff, setDiff] = useState<ResyncDiff | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [cmdError, setCmdError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmTextInput, setConfirmTextInput] = useState('');
  const [deleteVolumes, setDeleteVolumes] = useState(false);
  // yaml 来源:project-repo(默认) / approved-<importId> / manual
  const [sourceKind, setSourceKind] = useState<'repo' | 'approved' | 'manual'>('repo');
  const [sources, setSources] = useState<{
    repoCompose?: { found: boolean; fileName?: string; yaml?: string; error?: string };
    recentApproved?: Array<{ importId: string; agentName: string; decidedAt?: string; yaml: string }>;
  } | null>(null);

  // 重置时清空
  useEffect(() => {
    if (!open) {
      setYamlText('');
      setDiff(null);
      setPreviewError(null);
      setCmdError(null);
      setConfirmTextInput('');
      setDeleteVolumes(false);
      setSourceKind('repo');
      setSources(null);
    }
  }, [open]);

  // 打开时拉来源:项目根目录 cds-compose.yml + 最近审批记录
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/infra/resync/sources`), { credentials: 'include' })
      .then((r) => r.json())
      .then((body) => {
        if (cancelled) return;
        setSources(body);
        // 默认用项目根目录的 yaml(若存在)
        if (body.repoCompose?.found && body.repoCompose.yaml) {
          setSourceKind('repo');
          setYamlText(body.repoCompose.yaml);
        } else if ((body.recentApproved || []).length > 0) {
          setSourceKind('approved');
          setYamlText(body.recentApproved[0].yaml);
        } else {
          setSourceKind('manual');
        }
      })
      .catch(() => { /* 静默,用户可手动粘贴 */ });
    return () => { cancelled = true; };
  }, [open, projectId]);

  const onPreview = useCallback(async () => {
    if (!yamlText.trim()) return;
    setBusy(true);
    setPreviewError(null);
    setCmdError(null);
    setDiff(null);
    try {
      const res = await fetch(
        apiUrl(`/api/projects/${encodeURIComponent(projectId)}/infra/resync/preview`),
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ composeYaml: yamlText }),
        },
      );
      const body = await res.json();
      if (!res.ok) {
        setPreviewError(body.error || `HTTP ${res.status}`);
        if (body.cmdValidationError) setCmdError(body.cmdValidationError);
        return;
      }
      setDiff(body as ResyncDiff);
    } catch (err) {
      setPreviewError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }, [projectId, yamlText]);

  const onExecute = useCallback(async () => {
    if (!diff) return;
    if (diff.removes.length > 0 && confirmTextInput.trim().toLowerCase() !== 'yes') {
      onToast('删除项需要输入 yes 确认');
      return;
    }
    if (diff.adds.length > 0 && !await dialogs.confirm({
      title: '为新增服务初始化存储？', accept: '确认执行', danger: diff.removes.length > 0,
      description: `将为新增的 ${diff.adds.length} 个服务中需要存储的服务创建独立空数据卷。不会接管或替换历史卷，发现已有或无法确认的卷会停止。`,
    })) return;
    setBusy(true);
    try {
      const res = await fetch(
        apiUrl(`/api/projects/${encodeURIComponent(projectId)}/infra/resync/execute`),
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ composeYaml: yamlText, confirmText: confirmTextInput || undefined, deleteVolumes, ...(diff.adds.length > 0 ? {initializeStorage: 'new-only'} : {}) }),
        },
      );
      const body = await res.json();
      if (!res.ok) {
        onToast(`执行失败:${body.error || res.status}${body.recoveryRequired ? '；已保留已分配的存储与原配置，请先核对结果，不要重复新建。' : ''}`);
        return;
      }
      const a = body.applied || {};
      const errCount = (body.errors || []).length;
      const volCount = (body.volumeRemovals || []).filter((v: { ok: boolean }) => v.ok).length;
      onToast(`同步完成:新增 ${(a.added || []).length} · 更新 ${(a.updated || []).length} · 删除 ${(a.removed || []).length}${volCount > 0 ? ` · 删卷 ${volCount}` : ''}${errCount > 0 ? ` · 错误 ${errCount}` : ''}`);
      onOpenChange(false);
    } catch (err) {
      onToast(`执行异常:${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, [dialogs, diff, confirmTextInput, deleteVolumes, projectId, yamlText, onToast, onOpenChange]);

  const pickSource = useCallback((kind: 'repo' | 'approved' | 'manual', yaml?: string) => {
    setSourceKind(kind);
    setDiff(null);
    setPreviewError(null);
    if (kind === 'manual') {
      setYamlText('');
    } else if (yaml !== undefined) {
      setYamlText(yaml);
    }
  }, []);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>重新同步项目基础设施</DialogTitle>
          <DialogDescription>
            粘贴 cds-compose.yml，先预览再执行。已有服务只复用经核验的原存储映射；
            新增服务经确认后创建独立空卷。已有或无法确认的历史卷不会被接管、替换或重新创建。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3" style={{ minHeight: 0 }}>
          {/* yaml 来源选择 */}
          <div className="flex flex-wrap gap-2 text-xs">
            <span className="text-muted-foreground self-center">来源:</span>
            <button type="button" disabled={busy || !sources?.repoCompose?.found}
              onClick={() => pickSource('repo', sources?.repoCompose?.yaml)}
              className={`rounded px-2 py-1 border ${sourceKind === 'repo' ? 'border-primary bg-primary/10 text-foreground' : 'border-[hsl(var(--hairline))] text-muted-foreground'} disabled:opacity-40`}>
              项目根目录{sources?.repoCompose?.found ? ` (${sources.repoCompose.fileName})` : ' (未找到)'}
            </button>
            {(sources?.recentApproved || []).length > 0 ? (
              <button type="button" disabled={busy}
                onClick={() => pickSource('approved', sources?.recentApproved?.[0]?.yaml)}
                className={`rounded px-2 py-1 border ${sourceKind === 'approved' ? 'border-primary bg-primary/10 text-foreground' : 'border-[hsl(var(--hairline))] text-muted-foreground'}`}>
                最近审批 ({sources?.recentApproved?.[0]?.agentName || 'agent'})
              </button>
            ) : null}
            <button type="button" disabled={busy}
              onClick={() => pickSource('manual')}
              className={`rounded px-2 py-1 border ${sourceKind === 'manual' ? 'border-primary bg-primary/10 text-foreground' : 'border-[hsl(var(--hairline))] text-muted-foreground'}`}>
              手动粘贴
            </button>
          </div>

          <div>
            <label className="text-xs font-medium text-foreground/80">cds-compose.yml</label>
            <textarea
              value={yamlText}
              onChange={(e) => { setYamlText(e.target.value); setDiff(null); setSourceKind('manual'); }}
              className="mt-1 w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-2 font-mono text-xs"
              rows={8}
              placeholder={`x-cds-project:\n  name: my-project\nservices:\n  mongodb:\n    image: mongo:7\n    ports: ["27017"]\n    volumes: [mongodb-data:/data/db]\n`}
              disabled={busy}
              style={{ minHeight: '10rem', maxHeight: '17.5rem', overflowY: 'auto' }}
            />
          </div>

          {previewError ? (
            <div className="rounded-md border border-bad/30 bg-bad-soft p-3 text-sm text-bad">
              <div className="font-semibold">预览失败</div>
              <div>{previewError}</div>
              {cmdError ? <div className="mt-2 font-mono text-xs">{cmdError}</div> : null}
            </div>
          ) : null}

          {!diff ? (
            <div className="flex justify-end">
              <Button type="button" onClick={onPreview} disabled={busy || !yamlText.trim()}>
                {busy ? <Loader2 className="animate-spin" /> : null}
                预览 diff
              </Button>
            </div>
          ) : (
            <div className="space-y-3 max-h-[40vh] overflow-y-auto" style={{ overscrollBehavior: 'contain', minHeight: 0 }}>
              {diff.adds.length > 0 ? (
                <div>
                  <div className="text-xs font-semibold text-ok">
                    新增 {diff.adds.length}
                  </div>
                  {diff.adds.map((a) => (
                    <div key={`add-${a.id}`} className="mt-1 rounded border border-ok/30 bg-ok-soft px-2 py-1 text-xs">
                      <code className="font-mono">{a.id}</code> · {a.dockerImage}:{a.containerPort}
                    </div>
                  ))}
                </div>
              ) : null}
              {diff.updates.length > 0 ? (
                <div>
                  <div className="text-xs font-semibold text-info">
                    更新 {diff.updates.length}(image/cmd/env/volumes/ports 任一变化即重建)
                  </div>
                  {diff.updates.map((u) => (
                    <div key={`upd-${u.id}`} className="mt-1 rounded border border-info/30 bg-info-soft px-2 py-1 text-xs">
                      <code className="font-mono">{u.id}</code>
                      <ul className="mt-0.5 list-disc pl-4 text-[0.6875rem] text-foreground/80">
                        {u.reasons.map((r, i) => <li key={i}>{r}</li>)}
                      </ul>
                    </div>
                  ))}
                </div>
              ) : null}
              {diff.removes.length > 0 ? (
                <div>
                  <div className="text-xs font-semibold text-bad">
                    删除 {diff.removes.length}(yaml 中已不存在 · 默认仅删容器,数据卷保留)
                  </div>
                  {diff.removes.map((r) => (
                    <div key={`rm-${r.id}`} className="mt-1 rounded border border-bad/30 bg-bad-soft px-2 py-1 text-xs">
                      <code className="font-mono">{r.id}</code> · {r.containerName} · {r.status}
                    </div>
                  ))}
                  <label className="mt-2 flex items-start gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={deleteVolumes}
                      onChange={(e) => setDeleteVolumes(e.target.checked)}
                      disabled={busy}
                      className="mt-0.5"
                    />
                    <span>
                      <span className="font-semibold text-bad">同时删除数据卷(不可恢复)</span>
                      <br />
                      <span className="text-muted-foreground">
                        默认不勾:只删容器,docker named volume 保留,数据安全。
                        勾选后被删服务的 named volume 会一并 <code className="font-mono">docker volume rm</code>,
                        相当于"彻底重装"。
                      </span>
                    </span>
                  </label>
                  <div className="mt-2">
                    <label className="text-xs">输入 <code className="font-mono">yes</code> 确认删除上述 {diff.removes.length} 个服务{deleteVolumes ? '(含数据卷)' : ''}:</label>
                    <input
                      type="text"
                      value={confirmTextInput}
                      onChange={(e) => setConfirmTextInput(e.target.value)}
                      className="mt-1 w-32 rounded border border-[hsl(var(--hairline))] bg-background px-2 py-1 font-mono text-xs"
                      placeholder="yes"
                      disabled={busy}
                    />
                  </div>
                </div>
              ) : null}
              {diff.noChange.length > 0 ? (
                <div className="text-xs text-muted-foreground">
                  无变化 {diff.noChange.length}:{diff.noChange.map((n) => n.id).join(', ')}
                </div>
              ) : null}
              {diff.adds.length === 0 && diff.updates.length === 0 && diff.removes.length === 0 ? (
                <div className="rounded-md border border-dashed border-[hsl(var(--hairline))] p-4 text-center text-sm text-muted-foreground">
                  完全一致,无需同步
                </div>
              ) : null}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>取消</Button>
          {diff && (diff.adds.length + diff.updates.length + diff.removes.length) > 0 ? (
            <Button type="button" variant="default" onClick={onExecute}
              disabled={busy || (diff.removes.length > 0 && confirmTextInput.trim().toLowerCase() !== 'yes')}>
              {busy ? <Loader2 className="animate-spin" /> : null}
              执行同步
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
