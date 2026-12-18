import { followBranchConsole } from '@/hooks/useCdsEvents';
import { watchStreamDeadline } from '@/lib/streamDeadline';
import { reconnectDelayMs } from '@/lib/cdsReconnectPolicy';
import { beginExperience, useExperienceReady, observeExperienceStream } from '@/lib/experience-diagnostics';
import { listReadError, type ListReadError } from '@/lib/list-read';
import { ListReadErrorPanel } from '@/components/ListReadErrorPanel';
import { AnchoredPopover } from '@/components/ui/anchored-popover';
import { BranchSearchDropdown } from '@/components/branch/BranchSearchDropdown';
import type { RemoteBranch } from '@/lib/remoteBranches';
import { useRemoteBranches } from '@/hooks/useRemoteBranches';
import { MotionLink as Link, useSurfaceNavigate as useNavigate } from '@/components/layout/RouteMotion';
import { consoleAccountIdentity } from '@/lib/consoleIdentity';
import { rememberRelationReturn, relationRestoreForVisit, consumeRelationRestore } from '@/lib/relationReturn';
import { SurfaceCard, findSurfaceCard, useCardDrawer } from '@/components/layout/SurfaceCard';
import { ArchivedBranchCard, BranchLifecycleControls, type BranchArchiveView } from '@/components/branch/BranchLifecycleControls';
import { CiImageNotice } from '@/components/branch/CiImageNotice';
import { ciImageNotice, type CiDiagnosisView, type CiImageNoticeInput } from '@/lib/ci-image-notice';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import type { ReleasePreflightResult } from './release-center/types';
import { projectUnavailable } from '../lib/project-availability.js';
import { BranchListOverview } from '@/components/branch/BranchListOverview';
import { Fragment, lazy, memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Navigate, useLocation, useParams } from 'react-router-dom';
import {
  Activity,
  Database,
  AlertTriangle,
  ArrowLeft,
  Bot,
  CheckCircle2,
  ChevronDown,
  Circle,
  ExternalLink,
  Eye,
  FileText,
  Gauge,
  GitBranch,
  GitPullRequest,
  Github,
  Lightbulb,
  Loader2,
  MoreHorizontal,
  Network,
  Play,
  PowerOff,
  Plus,
  RefreshCw,
  RotateCw,
  Rocket,
  Search,
  SearchCode,
  Server,
  Settings,
  Square,
  Star,
  Tags,
  Trash2,
  X,
  Layers,
  XCircle,
  FolderInput,
  Pin,
  Users,
  Pencil,
  CheckSquare,
  LayoutGrid,
  List,
} from 'lucide-react';

import { AppShell, Crumb, PaletteHint, TopBar, Workspace, ConsoleAuthContext, useCanManageConsole, canUseConsolePreview, MEMBER_PREVIEW_MODE_NOTICE, isPaletteShortcut, openCommandPalette } from '@/components/layout/AppShell';
import { BranchListSkeleton } from '@/components/skeletons/PageSkeletons';
import type { BranchDeploymentItem, BranchDrawerNavContext, BranchResourceDetailTab } from '@/components/BranchDetailDrawer';
import { DatabaseDirectoryDialog } from '@/components/branch/DatabaseDirectoryDialog';
import { useNowTick } from '@/hooks/useNowTick';
import { buildProjectGroups } from '@/lib/replicaGroups';
import {
  BRANCH_GROUP_LIMITS,
  assignBranchToGroup,
  groupAcceptsPin,
  BRANCH_GROUP_COLORS,
  groupBranches,
  groupDropSide,
  moveGroupOnto,
  newBranchGroupId,
  pinBranch,
  type BranchGroup,
  type BranchGroupsSettings,
} from '@/lib/branchGroups';
import { BranchGroupHeader, type BranchGroupSummaryPart } from '@/components/branch-groups/BranchGroupHeader';
import { BranchGroupEditorDialog } from '@/components/branch-groups/BranchGroupEditorDialog';
import { BranchGroupSuggestions, EMPTY_SUGGESTION_DRAFT, type BranchGroupSuggestionDraft } from '@/components/branch-groups/BranchGroupSuggestions';
import { BranchViewGroupHeader } from '@/components/branch-groups/BranchSubmitterHeader';
import { BranchViewManagerDialog } from '@/components/branch-groups/BranchViewManagerDialog';
import { BRANCH_VIEW_SOURCES, branchViewGroups, branchViewsStorageKey, defaultBranchViews, groupBranchesByView, readBranchViews, type BranchViewGroup, type BranchViewsSettings } from '@/lib/branchViews';
import { MonitoringDialog, warmMonitoringDialog } from '@/components/monitoring/DeferredMonitoringDialog';
import { firstRead } from '@/components/monitoring/firstRead';
import type { PerfHealth, PerfWarning } from '@/components/monitoring/useMonitoringData';
import { PreviewActionSplitButton } from '@/components/branch/PreviewActionSplitButton';
import { buildReleaseEnvironmentTask } from '@/lib/releaseAgentTask';
import { PrebuiltRuntimeIcon } from '@/components/branch/PrebuiltRuntimeIcon';
import { DetectStackDialog } from '@/components/branch/DetectStackDialog';
import { CapacityFullDialog } from '@/components/CapacityFullDialog';

/** 分支卡上的复制集成员最小视图（整组卡按 projectGroupId join 用） */
type RsCardMember = { id?: string; status?: string; hostPort?: number; projectGroupId?: string; createdAt?: string };
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ConfirmAction } from '@/components/ui/confirm-action';
import { DropdownDivider, DropdownItem, DropdownLabel, DropdownMenu } from '@/components/ui/dropdown-menu';
import { apiRequest, ApiError, apiUrl } from '@/lib/api';
import { canQuickStartBranch } from '@/lib/branch-quick-actions';
import { branchCardPhase, deployOutcome, deployingServiceIds, isDeployPhase, isDeployStartedPhase, type BranchCardPhase } from '@/lib/branchCardPhase';
import { profileColor, profileShortName } from '@/lib/replica-colors';
import { branchSnapshotEmpty, reduceBranchListState, type BranchSnapshotFrame, type BranchListAction, type BranchListSlice } from '@/lib/branch-list-state';
import { releaseCenterHref } from '@/lib/releaseCenter';
import { branchPreviewUrls } from '@/lib/releaseDialogAddress';
import { multiPreviewUrl, simplePreviewUrl } from '@/lib/previewUrl';
import { resolveReleaseSteps, type ReleaseRunProgressLike, type ReleaseStepState } from '@/lib/releaseSteps';
import {
  buildBranchResources,
  ResourceIcon,
  type BranchResourceCard,
  type BranchResourceInfraInput,
  type BranchResourceProfileInput,
} from '@/lib/resources';
import { githubPullRequestUrl } from '@/lib/github-urls';
import { statusRailClass } from '@/lib/statusStyle';
import { MetricTile } from '@/pages/cds-settings/components';
import { bottomRightToastStyle } from '@/lib/overlayOffsets';

interface ProjectSummary {
  branchPreview?: { mode: PreviewModeResponse['mode']; address: CdsConfigResponse };
  id: string;
  slug: string;
  name: string;
  aliasName?: string;
  resourceChipDisplay?: ResourceChipDisplay;
  description?: string;
  cloneStatus?: 'pending' | 'cloning' | 'ready' | 'error';
  cloneError?: string;
  githubRepoFullName?: string;
  gitRepoUrl?: string;
  gitDefaultBranch?: string | null;
  defaultBranch?: string | null;
  branchCount?: number;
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

/* 应用 chips 超过该数才折叠为「+N」;基础容器托盘不参与折叠(通常 1-3 个)。
   2026-07-14 从 8 降到 3:让端口行恒为单行(3 个端口 + 「+N」+ 基础托盘在常见
   3-4 列宽度下不换行),配合卡片固定行高(min-h)消除卡与卡之间的巨大空洞。
   超出的端口收进「+N」的悬浮浮层(见 portsPopover),不再原地撑开推高整行。 */
const APP_CHIP_FOLD_THRESHOLD = 3;

/* 前端已发起、服务端状态还没跟上时，页脚单段「处理中」的文案（见 lib/branchCardPhase）。 */
const PENDING_ACTION_LABELS: Record<string, string> = {
  deploy: '正在提交部署',
  rebuild: '正在提交重建',
  restart: '正在重启',
  pull: '正在拉取代码',
  stop: '正在停止',
  reset: '正在重置',
  delete: '正在删除',
  create: '正在创建',
  preview: '正在准备预览',
};

/* 稳定的空数组引用：给 memo 化的 BranchCard 当默认值，避免每次渲染新建 [] 打破浅比较。 */
const EMPTY_RESOURCES: BranchResourceCard[] = [];
const EMPTY_ACTIVITY: ActivityEvent[] = [];

// BranchListSkeleton 的 SSOT 在 @/components/skeletons/PageSkeletons（路由切换骨架与本页数据骨架共用同一副）。

/* 基础容器托盘里的短名:托盘空间金贵,MongoDB → Mongo 这种通行缩写不损失辨识。 */
const INFRA_RUNTIME_SHORT_NAME: Record<string, string> = {
  MongoDB: 'Mongo',
  PostgreSQL: 'Postgres',
  'SQL Server': 'MSSQL',
  RabbitMQ: 'Rabbit',
};

function infraShortName(runtime: string): string {
  return INFRA_RUNTIME_SHORT_NAME[runtime] || runtime;
}

interface ServiceState {
  profileId: string;
  containerName: string;
  hostPort: number;
  status: 'idle' | 'building' | 'starting' | 'running' | 'restarting' | 'stopping' | 'stopped' | 'error';
  errorMessage?: string;
}

type InfraServiceSummary = BranchResourceInfraInput;
type BuildProfileSummary = BranchResourceProfileInput;

interface BranchSummary {
  previewUrl?: string;
  previewUrls?: string[];
  id: string;
  projectId: string;
  branch: string;
  /** 父实例镜像来的只读分支（预览实例专用）：状态是采集时刻的状态，本实例上没有容器 */
  mirror?: { capturedAt: string; source: string; previewUrl?: string; subject?: string };
  status: 'idle' | 'building' | 'starting' | 'running' | 'restarting' | 'stopping' | 'error';
  /** 仅前端：这条事件来自「部署跑完但分支状态没落盘」，收尾不播「部署成功」 */
  stateFlushFailed?: boolean;
  services: Record<string, ServiceState>;
  replicaSets?: Record<string, { enabled?: boolean; members?: RsCardMember[] }>;
  /** 本分支额外服务（branch-local profile）；后端列表接口随分支下发，env 已脱敏，这里只用 id */
  extraProfiles?: Array<{ id: string }>;
  resources?: BranchResourceCard[];
  createdAt: string;
  lastPushAt?: string;
  lastAccessedAt?: string;
  lastPullAt?: string;
  lastDeployAt?: string;
  lastDeployStartedAt?: string;
  /** 构建并发闸排队快照（2026-07-09）：存在 = 有服务仍在排队等构建槽位。 */
  buildQueue?: {
    queuedAt: string;
    ahead: number;
    active: number;
    max: number;
    serviceIds: string[];
  };
  /** 本轮部署累计排队等待毫秒（耗时对比与 ETA 均需剔除）。 */
  lastDeployQueueWaitMs?: number;
  lastDeployDispatchAt?: string;
  lastStoppedAt?: string;
  lastStopReason?: string;
  lastStopSource?: 'user' | 'scheduler' | 'executor' | 'crash' | 'oom' | 'external' | 'cds' | 'webhook' | 'ai' | 'system';
  errorMessage?: string;
  runningCommitSha?: string | null;
  targetCommitSha?: string | null;
  commitSha?: string;
  subject?: string;
  builder?: {
    name: string;
    email?: string;
    login?: string;
    avatarUrl?: string;
  };
  previewSlug?: string;
  githubCommitSha?: string;
  githubRepoFullName?: string;
  githubPrNumber?: number;
  githubSenderLogin?: string;
  githubSenderAvatarUrl?: string;
  tags?: string[];
  isFavorite?: boolean;
  isColorMarked?: boolean;
  deployCount?: number;
  pullCount?: number;
  stopCount?: number;
  aiOpCount?: number;
  lastAiOccupantAt?: string;
  // 2026-06-23 极速版（CI 预构建）状态
  ciImageStatus?: 'waiting' | 'ready' | 'failed';
  ciTargetSha?: string;
  ciWorkflowConclusion?: string;
  ciWorkflowRunUrl?: string;
  ciWaitingSince?: string;
  ciImageError?: string;
  ciDiagnosis?: CiDiagnosisView | null;
  lastDeploymentCiFailure?: CiImageNoticeInput['lastDeploymentCiFailure'];
  archive?: BranchArchiveView | null;
  deployRuntime?: {
    kind: 'source' | 'release' | 'mixed';
    label: string;
    title: string;
    activeProfiles: number;
    releaseProfiles: number;
    sourceProfiles: number;
    modes: string[];
    pendingPublish?: boolean;
    /** 2026-06-23 极速版：**任一** profile 走预构建镜像部署模式（机制判断用，不能拿来展示「极速版」） */
    prebuilt?: boolean;
    /** 走极速版的 profile id；阶段条按这次正在部署的服务选步骤 */
    prebuiltProfileIds?: string[];
    /** 2026-10-08 极速版覆盖程度：只有 all 才显示「极速版」与闪电 */
    prebuiltCoverage?: 'all' | 'partial' | 'none';
    // P0 止血：期望态 vs 实际态漂移（后端 summarizeBranchDeployRuntime 计算）
    drift?: {
      expectedCount: number;
      healthyCount: number;
      missingProfileIds: string[];
      unhealthyProfileIds: string[];
      hasDrift: boolean;
    };
  };
  /**
   * 2026-06-20：两种部署模式的历史中位预计耗时（毫秒）+ 样本数。
   * 后端 getBranchDeployEstimate 计算，构建中卡片据此展示"预计 MM:SS（近 N 次中位值）"。
   * median 为 null = 无历史样本，卡片只显示已耗时，不编造预计值。
   */
  deployEstimate?: {
    releaseMedianMs: number | null;
    releaseSamples: number;
    sourceMedianMs: number | null;
    sourceSamples: number;
  };
}

interface BranchCommitSummary {
  hash: string;
  subject: string;
  author?: string;
  date?: string;
}

interface BranchesResponse {
  branches: BranchSummary[];
  capacity?: {
    maxContainers: number;
    runningContainers: number;
    totalMemGB: number;
  };
}

interface ReleaseTargetSummary {
  id: string;
  projectId: string;
  name: string;
  type: string;
  isEnabled: boolean;
  lifecycle?: string;
  environment?: string;
  projectIdentity?: { projectId: string; projectSlug: string; repository?: string };
  strategy?: {
    mode: 'project-script' | 'managed-script' | 'existing-script' | 'generated-compose' | 'generated-static';
    scriptFile?: string;
    script?: string;
    command?: string;
    composeFile?: string;
    buildCommand?: string;
    artifactDirectory?: string;
    publicDirectory?: string;
  };
  ssh?: {
    host: string;
    port: number;
    user: string;
    privateKeyRef?: string;
    appPath?: string;
    deployCommand?: string;
    rollbackCommand?: string;
    healthcheckUrl: string;
  };
}

interface ReleaseRunSummary {
  forceReason?: string;
  autoRestoreStartedAt?: string;
  autoRestoredAt?: string;
  releaseId: string;
  projectId: string;
  branchId: string;
  commitSha: string;
  targetId: string;
  status: string;
  startedAt: string;
  finishedAt?: string;
  operator?: string;
  logs: ReleaseLogEntry[];
  previousReleaseId?: string;
  rollbackOf?: string;
  /** 后端下发的结构化步骤（阶段二起）。存量 run 没有，走 resolveReleaseSteps 的退化骨架。 */
  progress?: ReleaseRunProgressLike;
}

interface ReleaseLogEntry {
  seq: number;
  at: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  phase?: string;
}

interface PreviewModeResponse {
  mode: 'simple' | 'port' | 'multi';
}

const AI_ACTIVE_TTL_MS = 5 * 60 * 1000;

interface CdsConfigResponse {
  workerPort?: number;
  mainDomain?: string;
  previewDomain?: string;
  rootDomains?: string[];
}

interface PreviewPortResponse {
  port: number;
}

interface ActivityEvent {
  id: number;
  requestId?: string;
  ts: string;
  method: string;
  path: string;
  status: number;
  duration: number;
  type?: 'cds' | 'web';
  source?: 'user' | 'ai';
  agent?: string;
  label?: string;
  body?: string;
  errorSummary?: string;
  query?: string;
  branchId?: string;
  branchTags?: string[];
  profileId?: string;
  remoteAddr?: string;
  referer?: string;
  userAgent?: string;
}

interface SlowHttpEndpoint {
  endpoint: string;
  method: string;
  requestKind?: HttpRequestKind;
  count: number;
  errorCount: number;
  errorRate: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  slowest: {
    ts: string;
    requestId: string;
    status: number;
    durationMs: number;
    path: string;
    branchId?: string | null;
    profileId?: string | null;
  };
}

type HttpRequestKind = 'user-traffic' | 'control-plane' | 'deploy' | 'container-op' | 'polling' | 'sse';

interface ActiveHttpRequest {
  id: string;
  startedAt: string;
  ageMs: number;
  layer: 'master' | 'master-proxy' | 'forwarder';
  requestKind: HttpRequestKind;
  requestId: string;
  method: string;
  host?: string;
  path: string;
  branchId?: string | null;
  profileId?: string | null;
  upstream?: string | null;
}

interface PerfOverviewResponse {
  ok: boolean;
  disabled?: boolean;
  sampleSize: number;
  durationSampleSize?: number;
  noiseCount?: number;
  total?: number;
  window?: {
    newest?: string | null;
    oldest?: string | null;
  };
  endpoints?: SlowHttpEndpoint[];
  slowEndpoints?: SlowHttpEndpoint[];
  slowByKind?: {
    userTraffic?: SlowHttpEndpoint[];
    controlPlane?: SlowHttpEndpoint[];
    deploy?: SlowHttpEndpoint[];
    containerOp?: SlowHttpEndpoint[];
    polling?: SlowHttpEndpoint[];
    sse?: SlowHttpEndpoint[];
  };
  activeRequests?: ActiveHttpRequest[];
  activeSummary?: {
    total: number;
    over10s: number;
    over30s: number;
    over60s: number;
    byKind: Record<HttpRequestKind, number>;
  };
  message?: string;
}

interface FocusBranchEventDetail {
  projectId?: string;
  branchId?: string;
}


type LoadState =
  | { status: 'loading' }
  | ListReadError
  | { status: 'unavailable'; message: string; failure?: ListReadError['failure'] }
  | {
      status: 'ok';
      project: ProjectSummary;
      branches: BranchSummary[];
      lastKnownGoodBranches: BranchSummary[];
      previewMode: 'simple' | 'port' | 'multi';
      config: CdsConfigResponse;
      buildProfiles: BuildProfileSummary[];
      /** 构建配置这一轮真的取到了。取失败时 buildProfiles 是空数组，不能拿它去认「僵尸服务」。 */
      buildProfilesLoaded: boolean;
      infraServices: InfraServiceSummary[];
      infraRequest?: { version: number; url: string };
      capacity?: BranchesResponse['capacity'];
      projectWarning?: string;
      // Codex review(PR #590):banner 条件需要 infra service dockerImage,而非 branch.services 的 key。
      // 因为数据库通常作 infra service 部署(独立于 build-profile),首次 deploy 前 branch.services 为空,
      // 又或者 infra id 是 'db' 之类不含 mysql 关键字。fetch infra 接口取真实信号源。
      hasSchemafulInfra: boolean;
    };

type OkLoadState = Extract<LoadState, { status: 'ok' }>;

function applyBranchListAction(
  current: OkLoadState,
  action: BranchListAction<BranchSummary>,
  snapshot?: ReturnType<typeof trackBranchSnapshot>,
): { state: OkLoadState; needsEmptyRecheck: boolean } {
  const slice: BranchListSlice<BranchSummary> = {
    branches: current.branches,
    lastKnownGoodBranches: current.lastKnownGoodBranches,
    projectWarning: current.projectWarning,
  };
  const result = reduceBranchListState(slice, action);
  // 先保留原来的空列表复核语义，再合并在途事件。避免“空快照 + 一条新增”误删其他卡片。
  const branches = snapshot?.apply(result.state.branches) ?? result.state.branches;
  return {
    state: {
      ...current,
      branches,
      lastKnownGoodBranches: branches === result.state.branches ? result.state.lastKnownGoodBranches : branches,
      projectWarning: result.state.projectWarning,
    },
    needsEmptyRecheck: result.needsEmptyRecheck,
  };
}

function parseSseJson<T>(event: Event): T | null {
  try {
    return JSON.parse((event as MessageEvent).data) as T;
  } catch {
    return null;
  }
}

type SlowHttpState =
  | { status: 'idle' | 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; data: PerfOverviewResponse };

type BranchAction = {
  kind: 'preview' | 'open' | 'deploy' | 'restart' | 'pull' | 'stop' | 'create' | 'favorite' | 'reset' | 'delete' | 'rebuild';
  status: 'running' | 'success' | 'error';
  message: string;
  log: string[];
  startedAt: number;
  finishedAt?: number;
  lastStep?: string;
  phase?: string;
  suggestion?: string;
};

type PreviewTarget = Window | null;

type FailedDeployTarget = {
  branch: BranchSummary;
  profileId?: string;
  label: string;
};

function createAction(kind: BranchAction['kind'], message: string): BranchAction {
  return {
    kind,
    status: 'running',
    message,
    log: [],
    startedAt: Date.now(),
    phase: actionPhaseFromText(message),
  };
}

function finishAction(
  current: BranchAction | undefined,
  kind: BranchAction['kind'],
  message: string,
  status: BranchAction['status'],
  suggestion?: string,
): BranchAction {
  return {
    ...(current || createAction(kind, message)),
    kind,
    status,
    message,
    phase: current?.phase || actionPhaseFromText(message),
    suggestion,
    finishedAt: Date.now(),
  };
}

function actionPhaseFromText(value: string): string {
  const text = value.toLowerCase();
  if (/clone|worktree|checkout|fetch|pull|拉取|检出|工作树|分支/.test(text)) return '代码';
  if (/detect|profile|配置|buildprofile|command|image|端口|路由/.test(text)) return '配置';
  if (/install|build|pnpm|npm|yarn|构建|依赖/.test(text)) return '构建';
  if (/container|docker|容器|启动|运行|端口/.test(text)) return '容器';
  if (/preview|proxy|预览|转发|域名/.test(text)) return '预览';
  if (/error|fail|失败|异常/.test(text)) return '失败';
  if (/done|complete|完成|就绪/.test(text)) return '完成';
  return '执行';
}

function failureSuggestion(message: string, log: string[], branch?: BranchSummary): string {
  const failedServices = branch ? Object.values(branch.services || {}).filter((service) => service.status === 'error') : [];
  const text = [message, ...log, branch?.errorMessage || '', ...failedServices.map((service) => service.errorMessage || '')]
    .join('\n')
    .toLowerCase();

  if (/command|启动命令|no command|missing command|缺少.*命令/.test(text)) {
    return '先在分支详情的“有效配置”里补 command，然后重部署失败服务。';
  }
  if (/image|pull access denied|manifest|镜像|not found/.test(text)) {
    return '先确认 Docker 镜像名和权限；如果是项目自动识别错误，去项目设置或 BuildProfile 修正镜像后重部署。';
  }
  if (/mongoconfigurationexception|mongodb:\/\/[^/\s]+:\s|cds_mongodb_port|mongodb.*connection string/.test(text)) {
    return 'MongoDB 连接串缺少端口。检查项目环境变量中的 CDS_MONGODB_PORT / MongoDB__ConnectionString，或先启动/注册项目的 MongoDB 基础设施。';
  }
  if (/eaddrinuse|bind|port|端口|address already in use/.test(text)) {
    return '优先检查端口冲突或 containerPort 配置；修正端口后重部署该服务。';
  }
  if (/clone|checkout|worktree|fetch|pull|仓库|repository|git/.test(text)) {
    return '先确认仓库已 clone 完成、远程分支存在且凭证有效，再重新部署或重新克隆项目。';
  }
  if (/capacity|no space|容器.*容量|内存|memory|disk/.test(text)) {
    return '先在右侧运维面板腾出容量或停止旧分支，再重新部署。';
  }
  if (failedServices.length) {
    return `先打开详情页查看 ${failedServices.map((service) => service.profileId).join(', ')} 的构建日志和容器日志。`;
  }
  return '打开分支详情查看构建日志；若配置无误，重置异常后重新部署。';
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

function formatLatency(ms: number): string {
  if (!Number.isFinite(ms)) return '0ms';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  return formatDuration(ms);
}

function requestKindLabel(kind?: HttpRequestKind): string {
  switch (kind) {
    case 'user-traffic': return '用户访问';
    case 'control-plane': return '控制面';
    case 'deploy': return '部署';
    case 'container-op': return '容器操作';
    case 'polling': return '轮询';
    case 'sse': return '长连接';
    default: return '未分类';
  }
}

function requestKindTone(kind?: HttpRequestKind): string {
  switch (kind) {
    case 'user-traffic': return 'border-ok/30 bg-ok-soft text-ok';
    case 'deploy': return 'border-warn/30 bg-warn-soft text-warn';
    case 'container-op': return 'border-warn/30 bg-warn-soft text-warn';
    case 'control-plane': return 'border-info/30 bg-info-soft text-info';
    case 'polling': return 'border-muted-foreground/20 bg-muted/30 text-muted-foreground';
    case 'sse': return 'border-violet-500/30 bg-violet-500/10 text-violet-700';
    default: return 'border-border bg-muted/30 text-muted-foreground';
  }
}

function formatShortTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '--:--';
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function activityLabel(event: ActivityEvent): string {
  if (event.label) return event.label;
  const trimmed = event.path.replace(/^\/api\//, '');
  return trimmed.length > 42 ? `${trimmed.slice(0, 39)}...` : trimmed;
}

function activityStatusClass(status: number): string {
  if (status >= 500) return 'border-destructive/30 bg-destructive/10 text-destructive';
  if (status >= 400) return 'border-warn/30 bg-warn-soft text-warn';
  return 'border-ok/30 bg-ok-soft text-ok';
}

function activitySourceLabel(event: ActivityEvent): string {
  if (event.source === 'ai') return event.agent ? `AI ${event.agent}` : 'AI';
  return event.type === 'web' ? 'Web' : 'API';
}

// 每个在途 HTTP 请求只记录自己开始后收到的分支变更。按 ID 合并高频事件，
// 让晚到的旧快照补齐其他分支和未推送字段，同时不能回退状态或复活已删除分支。
export function trackBranchSnapshot(projectId: string) {
  type Change = { kind: 'remove' } | { kind: 'patch'; fields: Partial<BranchSummary> }
    | { kind: 'upsert'; fields: BranchSummary; recreated: boolean };
  const changes = new Map<string, Change>();
  function accept(action: BranchListAction<BranchSummary>) {
    if (!('projectId' in action) || action.projectId !== projectId) return;
    const id = action.type === 'sseBranchUpsert' ? action.branch.id : action.branchId;
    const prior = changes.get(id);
    if (action.type === 'sseBranchRemove') changes.set(id, { kind: 'remove' });
    else if (action.type === 'sseBranchUpsert') {
      if (action.branch.projectId !== projectId) return;
      const recreated = prior?.kind === 'remove' || (prior?.kind === 'upsert' && prior.recreated);
      const fields = prior && prior.kind !== 'remove' ? { ...prior.fields, ...action.branch } : action.branch;
      changes.set(id, { kind: 'upsert', fields, recreated });
    } else if (prior?.kind !== 'remove') {
      const fields = { ...prior?.fields, ...action.patch, id, projectId };
      changes.set(id, prior?.kind === 'upsert' ? { ...prior, fields: { ...prior.fields, ...fields } } : { kind: 'patch', fields });
    }
  }
  function apply(rows: BranchSummary[]) {
    if (!changes.size) return rows;
    const remaining = new Map(changes);
    const result: BranchSummary[] = [];
    for (const row of rows) {
      const change = row.projectId === projectId && remaining.get(row.id);
      if (!change) { remaining.delete(row.id); result.push(row); continue; }
      remaining.delete(row.id);
      if (change.kind === 'remove') continue;
      result.push(change.kind === 'upsert' && change.recreated ? change.fields : { ...row, ...change.fields });
    }
    const added = [...remaining.values()].flatMap(change => change.kind === 'upsert' ? [change.fields] : []);
    return added.reverse().concat(result);
  }
  return { accept, apply };
}

// 首屏补读、断流轮询仍以 HTTP 快照为准。只复用 JSON 内容相同的卡片；
// 按响应的顺序返回，新增、删除、跨项目同名分支都不能从旧快照补回。
export function reuseBranchSnapshot(previous: BranchSummary[], incoming: BranchSummary[]): BranchSummary[] {
  if (!previous.length || !incoming.length) return incoming;
  const byId = new Map(previous.map((branch) => [branch.id, branch]));
  const next = incoming.map((branch) => {
    const old = byId.get(branch.id);
    return old && old.projectId === branch.projectId && JSON.stringify(old) === JSON.stringify(branch) ? old : branch;
  });
  return next.length === previous.length && next.every((branch, i) => branch === previous[i]) ? previous : next;
}

export function indexBranchActivity(events: ActivityEvent[]): Map<string, ActivityEvent[]> {
  const byBranch = new Map<string, ActivityEvent[]>();
  for (const event of events) {
    if (event.source !== 'ai') continue;
    // 空分支匹配全部，branchId 和 branchTags 重叠时去重，保持原顺序只取最近五条。
    for (const id of new Set(['', event.branchId || '', ...(event.branchTags || [])])) {
      const matches = byBranch.get(id);
      if (!matches) byBranch.set(id, [event]);
      else if (matches.length < 5) matches.push(event);
    }
  }
  return byBranch;
}

// SSE 只替换命中分支的对象。配置不变时，让其余卡片沿用本地推导的资源数组。
// WeakMap 不持有被替换、移除的分支，切换配置时整个解析器随 useMemo 一起更换。
export function createBranchResourceLookup(
  { buildProfiles, infraServices, config, previewMode }: Pick<OkLoadState, 'buildProfiles' | 'infraServices' | 'config' | 'previewMode'>,
) {
  const fallback = new WeakMap<BranchSummary, BranchResourceCard[]>();
  return (branch: BranchSummary): BranchResourceCard[] => {
    if (branch.resources?.length) return branch.resources;
    const cached = fallback.get(branch);
    if (cached) return cached;
    const resources = buildBranchResources({
      branchId: branch.id,
      branchName: branch.branch,
      services: branch.services || {},
      profiles: buildProfiles,
      infraServices,
      previewUrl: previewMode === 'simple' ? simplePreviewUrl(config) : multiPreviewUrl(branch, config),
    });
    fallback.set(branch, resources);
    return resources;
  };
}

function estimatedNewContainers(branch: BranchSummary): number {
  if (branch.status === 'running') return 0;
  const knownServices = serviceCount(branch);
  if (knownServices === 0) return 1;
  return Math.max(0, knownServices - runningServiceCount(branch));
}

function capacityMessage(
  capacity: BranchesResponse['capacity'] | undefined,
  branchesToDeploy: BranchSummary[],
): string {
  if (!capacity || capacity.maxContainers <= 0) return '';
  const required = branchesToDeploy.reduce((sum, branch) => sum + estimatedNewContainers(branch), 0);
  if (required <= 0) return '';
  const remaining = Math.max(0, capacity.maxContainers - capacity.runningContainers);
  if (required <= remaining) return '';
  return `预计需要 ${required} 个新容器，但当前只剩 ${remaining} 个容量槽。`;
}

function sortOldestRunning(left: BranchSummary, right: BranchSummary): number {
  const leftTime = new Date(left.lastAccessedAt || left.lastDeployAt || left.lastPushAt || left.createdAt || 0).getTime() || 0;
  const rightTime = new Date(right.lastAccessedAt || right.lastDeployAt || right.lastPushAt || right.createdAt || 0).getTime() || 0;
  return leftTime - rightTime;
}

type BranchVisualRole = 'main' | 'master' | 'environment' | 'regular';

const ENVIRONMENT_BRANCH_ORDER = ['dev', 'develop', 'development', 'staging', 'stage', 'test', 'qa', 'prod', 'production'];

function normalizedBranchName(value: string): string {
  return value.trim().replace(/^refs\/heads\//, '').replace(/^origin\//, '').toLowerCase();
}

function branchVisualRole(branchName: string): BranchVisualRole {
  const name = normalizedBranchName(branchName);
  if (name === 'main') return 'main';
  if (name === 'master') return 'master';
  if (ENVIRONMENT_BRANCH_ORDER.includes(name)) return 'environment';
  return 'regular';
}

function branchSortRank(branchName: string): number {
  const name = normalizedBranchName(branchName);
  if (name === 'main') return 0;
  if (name === 'master') return 1;
  const envIndex = ENVIRONMENT_BRANCH_ORDER.indexOf(name);
  return envIndex >= 0 ? 10 + envIndex : 100;
}

function branchRoleCardClass(role: BranchVisualRole): string {
  switch (role) {
    case 'main':
      return 'border-ok/55 shadow-[0_0_0_1px_rgba(52,211,153,0.16),0_1rem_2.125rem_-1.75rem_rgba(52,211,153,0.85)]';
    case 'master':
      return 'border-cyan-400/55 shadow-[0_0_0_1px_rgba(34,211,238,0.15),0_1rem_2.125rem_-1.75rem_rgba(34,211,238,0.8)]';
    case 'environment':
      return 'border-warn/42 shadow-[0_0_0_1px_rgba(251,191,36,0.12),0_1rem_2.125rem_-1.875rem_rgba(251,191,36,0.72)]';
    default:
      return '';
  }
}

function shortCommitSha(branch: BranchSummary): string {
  const sha = branch.commitSha || branch.githubCommitSha || '';
  return /^[0-9a-f]{7,40}$/i.test(sha) ? sha.slice(0, 7) : '';
}

function commitSubject(branch: BranchSummary): string {
  return branch.subject?.trim() || '';
}

function githubAvatarUrlFromHandle(value?: string): string {
  const handle = (value || '').trim().replace(/^@/, '');
  if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(handle)) return '';
  return `https://github.com/${encodeURIComponent(handle)}.png?size=64`;
}

type AvatarLoadStatus = 'idle' | 'loading' | 'loaded' | 'failed';

const AVATAR_CACHE_STORAGE_KEY = 'cds.branch.avatarLoadStatus.v1';
const AVATAR_CACHE_MAX_ENTRIES = 160;
const avatarLoadStatusCache = new Map<string, AvatarLoadStatus>();

function readAvatarStorage(): Record<string, { status: 'loaded' | 'failed'; ts: number }> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(AVATAR_CACHE_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeAvatarStorage(
  url: string,
  status: 'loaded' | 'failed',
): void {
  if (typeof window === 'undefined') return;
  try {
    const next = readAvatarStorage();
    next[url] = { status, ts: Date.now() };
    const entries = Object.entries(next).sort((a, b) => b[1].ts - a[1].ts).slice(0, AVATAR_CACHE_MAX_ENTRIES);
    window.localStorage.setItem(AVATAR_CACHE_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // localStorage may be blocked or full; in-memory cache still avoids same-session flicker.
  }
}

function cachedAvatarStatus(url: string): AvatarLoadStatus {
  if (!url) return 'failed';
  const memory = avatarLoadStatusCache.get(url);
  if (memory) return memory;
  const stored = readAvatarStorage()[url]?.status;
  if (stored) {
    avatarLoadStatusCache.set(url, stored);
    return stored;
  }
  return 'idle';
}

function rememberAvatarStatus(url: string, status: 'loaded' | 'failed'): void {
  if (!url) return;
  avatarLoadStatusCache.set(url, status);
  writeAvatarStorage(url, status);
}

/**
 * 分支眼下「该有」的服务里出错的那些：只认项目构建配置 + 本分支额外服务里还在的 profile。
 * 删构建配置时分支正忙会跳过清理，留下一条 error 的僵尸条目；后端汇总部署结果时同样排除它们
 * （branches.ts「只考虑本次 deploy 实际参与的 services」），前端不能拿它判这条分支坏了
 * （Codex P2，PR #1646）。projectProfileIds 为 null = 构建配置没取到，此时不过滤——
 * 宁可多报一条，也不能因为配置读失败把真实失败静默藏掉。
 */
function failedLiveServices(
  branch: Pick<BranchSummary, 'services' | 'extraProfiles'>,
  projectProfileIds: ReadonlySet<string> | null,
): ServiceState[] {
  const failed = Object.values(branch.services || {}).filter((service) => service.status === 'error');
  if (!projectProfileIds) return failed;
  const extraIds = new Set((branch.extraProfiles || []).map((profile) => profile.id));
  return failed.filter((service) => projectProfileIds.has(service.profileId) || extraIds.has(service.profileId));
}

/**
 * 分支是否带着部署失败——分支级 error，或任一「该有」的服务 error。单服务部署失败时别的服务还健康，
 * 分支聚合仍是 running，只看分支状态会漏掉（Codex P2，PR #1646）。
 * 页头「出错需要处理」计数、出错置顶、卡片出错呈现与「重新部署失败项」共用这一个判据，不许各写一份。
 */
/** 拖组头时的提示：落点在目标前面还是后面，与 moveGroupOnto 同一个判断。 */
function groupDropHintText(groups: BranchGroup[], fromId: string | null, target: BranchGroup | null): string {
  if (!target) return '';
  const side = fromId ? groupDropSide(groups, fromId, target.id) : null;
  if (!side) return '松手不改变顺序';
  return `松手把分组挪到「${target.name}」${side === 'before' ? '前面' : '后面'}`;
}

function branchHasDeployFailure(
  branch: Pick<BranchSummary, 'status' | 'services' | 'extraProfiles'>,
  projectProfileIds: ReadonlySet<string> | null,
): boolean {
  return branch.status === 'error' || failedLiveServices(branch, projectProfileIds).length > 0;
}

export function sortBranchList(
  branches: readonly BranchSummary[],
  activeTagFilter: string | null,
  projectProfileIds: ReadonlySet<string> | null,
): BranchSummary[] {
  const filtered = activeTagFilter
    ? branches.filter((b) => (b.tags || []).includes(activeTagFilter))
    : branches;
  if (filtered.length < 2) return filtered.slice();

  // 和页头、卡片共用失败判据。先按标签筛选，每个可见分支只扫描一次服务，每个时间字段只解析一次。
  const isErrored = (b: BranchSummary): boolean => branchHasDeployFailure(b, projectProfileIds);
  const timestamp = (value?: string) => value ? Date.parse(value) || 0 : 0;
  return filtered.map((branch) => ({
    branch,
    rank: branchSortRank(branch.branch),
    failed: isErrored(branch) ? 1 : 0,
    favorite: branch.isFavorite ? 1 : 0,
    activity: Math.max(
      timestamp(branch.lastPushAt),
      timestamp(branch.lastAccessedAt),
      timestamp(branch.lastDeployAt),
      timestamp(branch.createdAt),
    ),
  })).sort((left, right) =>
    left.rank - right.rank
    || right.failed - left.failed
    || right.favorite - left.favorite
    || right.activity - left.activity,
  ).map(({ branch }) => branch);
}

function deployFailureMessage(branch: BranchSummary | undefined, projectProfileIds: ReadonlySet<string> | null): string {
  if (!branch) return '';
  const failedServices = failedLiveServices(branch, projectProfileIds);
  if (branch.status !== 'error' && failedServices.length === 0) return '';
  const label = branchIssueLabel(branch, projectProfileIds);
  const serviceNames = failedServices.map((svc) => svc.profileId).join(', ');
  if (branch.errorMessage) return `${label}：${branch.errorMessage}`;
  const serviceErrors = failedServices
    .map((svc) => svc.errorMessage ? `${svc.profileId}: ${svc.errorMessage}` : '')
    .filter(Boolean);
  if (serviceErrors.length > 0) return `${label}：${serviceErrors.join('；')}`;
  if (serviceNames) return `${label}：${serviceNames} 启动失败`;
  return `${label}：分支进入异常状态`;
}

function projectIdFromQuery(): string {
  return new URLSearchParams(window.location.search).get('project') || '';
}

function resourceDetailTabFromQuery(value: string | null): BranchResourceDetailTab {
  const allowed = new Set<BranchResourceDetailTab>(['overview', 'connection', 'data', 'backups', 'variables', 'metrics', 'logs', 'settings']);
  return value && allowed.has(value as BranchResourceDetailTab) ? value as BranchResourceDetailTab : 'data';
}

function displayName(project: ProjectSummary): string {
  return project.aliasName || project.name || project.slug || project.id;
}

function projectSwitcherMeta(project: ProjectSummary): string {
  const title = displayName(project);
  const candidates = [project.slug, project.githubRepoFullName, project.id].filter(Boolean) as string[];
  return candidates.find((value) => value !== title) || '';
}

function projectEnvSettingsHref(projectId: string): string {
  return `/settings/${encodeURIComponent(projectId)}?tab=env`;
}

function fallbackProjectSummary(projectId: string): ProjectSummary {
  return {
    id: projectId,
    slug: projectId,
    name: projectId,
  };
}

function branchReadDenied(error: ListReadError) {
  const { httpStatus } = error.failure;
  return httpStatus === 401 || httpStatus === 403;
}

function formatRelativeTime(value?: string | null, fallback = '等待首次部署'): string {
  if (!value) return fallback;
  const ts = new Date(value).getTime();
  if (!Number.isFinite(ts)) return fallback;
  const diff = Date.now() - ts;
  if (diff < 0) return '刚刚';
  const minutes = Math.max(1, Math.round(diff / 60_000));
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  return `${days} 天前`;
}

function formatElapsedFrom(since: string | undefined | null, now: number): string {
  if (!since) return '00:00';
  const ts = new Date(since).getTime();
  if (!Number.isFinite(ts)) return '00:00';
  const seconds = Math.max(0, Math.floor((now - ts) / 1000));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

/** 把毫秒格式化成 MM:SS（与 formatElapsedFrom 同口径，供"预计耗时"展示）。 */
function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return '00:00';
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

/** 「6 分 40 秒」式时长，给收尾文案用（读起来是一句话，不是计时器）。 */
function formatDurationZh(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes === 0) return `${rest} 秒`;
  return rest === 0 ? `${minutes} 分钟` : `${minutes} 分 ${rest} 秒`;
}

/** 「0:30」式短时长，给「超出预计 0:30」用：分钟位不补零，读起来是差值而不是时刻。 */
function formatOverrunMs(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * 本轮部署的「净构建耗时」（2026-07-09 构建排队可视化）：
 * 从 busySince 起算，剔除已结清的排队等待（lastDeployQueueWaitMs）与
 * 仍在排队的进行中等待（buildQueue.queuedAt → now）。排队 ≠ 构建慢，
 * 混进耗时会让「耗时 vs 预计」在多分支并发 push 时必然误报琥珀色超时。
 */
function effectiveDeployElapsedMs(branch: BranchSummary, busySince: string | undefined, now: number): number {
  const startMs = busySince ? Date.parse(busySince) : NaN;
  if (!Number.isFinite(startMs)) return 0;
  const settledQueueMs = branch.lastDeployQueueWaitMs || 0;
  const inflightQueuedAt = branch.buildQueue ? Date.parse(branch.buildQueue.queuedAt) : NaN;
  const inflightQueueMs = Number.isFinite(inflightQueuedAt) ? Math.max(0, now - inflightQueuedAt) : 0;
  return Math.max(0, now - startMs - settledQueueMs - inflightQueueMs);
}

/**
 * 根据分支当前运行模式（deployRuntime.kind）选对应的历史预计耗时。
 *   - kind='release'/'mixed' → 发布版样本
 *   - 其余 → 源码/热加载样本
 * 无样本（median=null）时返回 null —— 卡片只显示已耗时，不编造预计值。
 */
function pickDeployEstimate(
  branch: BranchSummary,
  /** 这次部署实际走的是源码三段（混合分支只重建源码服务）：取源码样本，与阶段条同一判断（Codex P2，PR #1646） */
  sourceSequence = false,
): { mode: 'release' | 'source'; medianMs: number; samples: number } | null {
  const est = branch.deployEstimate;
  if (!est) return null;
  const kind = branch.deployRuntime?.kind;
  // 只有「带极速版的分支这次却在编译源码」才改取源码样本：极速版样本是拉镜像的耗时，和编译没有可比性。
  // 本机构建的发布版（static 等，非极速版）也走三段阶段条，但后端按分支类型把它记进发布版样本桶，
  // 三段本身不代表源码，这里必须与后端的归桶一致（Codex P2，PR #1646）。
  const compilingOnExpress = sourceSequence && branch.deployRuntime?.prebuilt === true;
  // pendingPublish=配置已切发布版但容器还没跟上(重建中)，此时 kind 仍报 source；
  // 用户实际在等的是发布版重建，应取发布版样本桶（修复 PR #865 codex P2）。
  const isRelease = !compilingOnExpress && (kind === 'release' || kind === 'mixed' || branch.deployRuntime?.pendingPublish === true);
  if (isRelease) {
    if (est.releaseMedianMs != null && est.releaseSamples > 0) {
      return { mode: 'release', medianMs: est.releaseMedianMs, samples: est.releaseSamples };
    }
    return null;
  }
  if (est.sourceMedianMs != null && est.sourceSamples > 0) {
    return { mode: 'source', medianMs: est.sourceMedianMs, samples: est.sourceSamples };
  }
  return null;
}

/** 构建中卡片的模式标签：发布版 / 热加载（源码即热加载/dev 运行）。 */
function deployModeLabel(branch: BranchSummary): string {
  // 极速版（CI 预构建）优先：它分类上属 release，但要细化标签让用户知道是「拉镜像非本机编译」。
  // 只有全部服务都走预构建才叫极速版；部分极速的落到下面的「混合」。
  if (isFullyPrebuilt(branch.deployRuntime)) return '极速版';
  const kind = branch.deployRuntime?.kind;
  if (kind === 'release') return '发布版';
  if (kind === 'mixed') return '混合';
  // 配置已切发布版、容器重建中：标签也跟着显示发布版，别误标热加载。
  if (branch.deployRuntime?.pendingPublish === true) return '发布版';
  return '热加载';
}

function formatElapsedSecondsFrom(since: string | undefined | null, now: number): string {
  if (!since) return '0s';
  const ts = new Date(since).getTime();
  if (!Number.isFinite(ts)) return '0s';
  const seconds = Math.max(0, Math.floor((now - ts) / 1000));
  if (seconds < 3600) return `${seconds}s`;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

type AiOperationStatus = 'none' | 'active' | 'timeout' | 'released';

function formatLocalDateTime(value?: string | null): string {
  if (!value) return '-';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '-';
  return date.toLocaleString();
}

function aiOperationState(branch: BranchSummary, now: number): {
  active: boolean;
  visible: boolean;
  history: boolean;
  status: AiOperationStatus;
  label: string;
  title: string;
  lastAt?: string;
  timeoutAt?: string;
  relative: string;
} {
  const lastAt = branch.lastAiOccupantAt || null;
  const lastAtMs = lastAt ? new Date(lastAt).getTime() : Number.NaN;
  const hasValidLastAt = Number.isFinite(lastAtMs);
  const active = hasValidLastAt && now - lastAtMs <= AI_ACTIVE_TTL_MS;
  const visible = active;
  const history = active || (branch.aiOpCount || 0) > 0 || hasValidLastAt;
  const timeoutAt = hasValidLastAt ? new Date(lastAtMs + AI_ACTIVE_TTL_MS).toISOString() : undefined;
  const relative = hasValidLastAt ? formatRelativeTime(lastAt, '未知时间') : '';
  const status: AiOperationStatus = !history
    ? 'none'
    : active
      ? 'active'
      : branch.status === 'idle'
        ? 'released'
        : 'timeout';
  const label = status === 'active'
    ? 'AI 正在操作'
    : status === 'timeout'
      ? 'AI 已超时'
      : status === 'released'
        ? 'AI 已释放'
        : '无 AI 操作';
  const count = branch.aiOpCount ? ` · ${branch.aiOpCount} 次` : '';
  return {
    active,
    visible,
    history,
    status,
    label,
    title: history
      ? `${label}${relative ? ` · 最近 ${relative}` : ''}${count}`
      : '无 AI 操作记录',
    lastAt: lastAt || undefined,
    timeoutAt,
    relative,
  };
}

/**
 * AI 进度轨的形态判定。
 *
 * 核心纪律：**不知道总步数就不画分段**。分段这个形状本身在向用户承诺
 * 「共 N 步」，他会据此估还要等多久——估错就是预期失控。所以段数一律来自
 * 数据，没有总量时退到不分段的形态，绝不凑一个好看的段数。
 *
 * 三档（降级方向永远是往信息更少的那一档退，不许往上编）：
 *   staged        部署——CDS 里唯一像流水线的路径
 *   indeterminate 只知道在做什么（最近一条 AI 调用的 label），没有总量
 *   heartbeat     只有 lastAiOccupantAt 心跳，连在做什么都不知道
 */
type AiRailMode = 'staged' | 'indeterminate' | 'heartbeat';

const AI_DEPLOY_STAGES = ['构建中', '启动中', '就绪'] as const;

/**
 * 只有 building / starting 映射成「当前段」。
 *
 * running 故意不在表里：到了 running 部署就结束了，此时 AI 往往在做别的事
 * （改配置、查日志），再显示「就绪 3/3」等于拿一条已经跑完的流水线冒充当前
 * 活动，会一直挂在那儿不动。到 running 就该落到 indeterminate / heartbeat。
 * restarting / stopping 同理——它们没有已知的阶段序列，不许硬塞进这三段。
 */
const AI_DEPLOY_STAGE_INDEX: Partial<Record<BranchSummary['status'], number>> = {
  building: 0,
  starting: 1,
};

function aiRailState(branch: BranchSummary, activityEvents: ActivityEvent[]): {
  mode: AiRailMode;
  total: number;
  current: number;
  label: string;
  detail: string;
} {
  const stageIndex = AI_DEPLOY_STAGE_INDEX[branch.status];
  if (stageIndex !== undefined) {
    const label = AI_DEPLOY_STAGES[stageIndex];
    return {
      mode: 'staged',
      total: AI_DEPLOY_STAGES.length,
      current: stageIndex,
      label,
      detail: `${label} · ${stageIndex + 1}/${AI_DEPLOY_STAGES.length}`,
    };
  }
  const recent = activityEvents[0];
  if (recent) {
    const label = activityLabel(recent);
    return { mode: 'indeterminate', total: 1, current: 0, label, detail: label };
  }
  return { mode: 'heartbeat', total: 1, current: 0, label: 'AI 正在操作', detail: 'AI 正在操作' };
}

function AiRail({
  state,
  orientation,
}: {
  state: { mode: AiRailMode; total: number; current: number };
  orientation: 'v' | 'h';
}): JSX.Element {
  const segments = state.mode === 'staged'
    ? Array.from({ length: state.total }, (_, index) => (
      index < state.current ? 'done' : index === state.current ? 'running' : 'idle'
    ))
    : [state.mode];
  // 类名必须字面写全：这几条规则在 index.css 的 @layer components 里，Tailwind
  // 会摇掉「选择器里的类没在源码字面出现过」的规则。用模板串把方向后缀拼进类名的
  // 话，拼接结果扫不到，整条 --v / --h 规则被静默删除（tsc 与 build 都是绿的）。
  // 守卫见 tests/web/branch-list-preview-contract.test.ts。
  const railClass = orientation === 'v'
    ? 'cds-ai-rail cds-ai-rail--v'
    : 'cds-ai-rail cds-ai-rail--h';
  return (
    <span className={railClass} aria-hidden>
      {segments.map((seg, index) => (
        <i key={index} data-seg={seg} />
      ))}
    </span>
  );
}

function aiBadgeClass(status: AiOperationStatus): string {
  switch (status) {
    case 'active':
      return 'border-info/50 bg-info/10 text-info hover:bg-info/15';
    case 'timeout':
      return 'border-warn/45 bg-warn/10 text-warn hover:bg-warn/15';
    case 'released':
      return 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground hover:text-foreground';
    default:
      return 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground';
  }
}

function branchBusySince(branch: BranchSummary, action?: BranchAction): string | undefined {
  if (action?.status === 'running') return new Date(action.startedAt).toISOString();
  return branch.lastAccessedAt || branch.lastDeployAt || branch.lastPushAt || branch.createdAt;
}

function branchTimeBadge(branch: BranchSummary, now = Date.now(), busySince?: string): { label: string; text: string; title: string } {
  if (isBusy(branch)) {
    const since = busySince || branchBusySince(branch);
    return {
      label: '部署',
      text: formatElapsedSecondsFrom(since, now),
      title: since
        ? `部署已持续 ${formatElapsedSecondsFrom(since, now)}；开始时间: ${since}`
        : '部署正在进行，完成后会写入最近部署时间',
    };
  }
  if (branch.status === 'error' || branch.errorMessage) {
    if (branch.lastAccessedAt) {
      return {
        label: '部署失败',
        text: formatRelativeTime(branch.lastAccessedAt),
        title: branch.errorMessage
          ? `最近一次部署失败: ${branch.lastAccessedAt} · ${branch.errorMessage}`
          : `最近一次部署失败: ${branch.lastAccessedAt}`,
      };
    }
    return {
      label: '部署',
      text: '未完成',
      title: branch.errorMessage || '最近一次部署未完成，详情见分支面板',
    };
  }
  const pushMs = branch.lastPushAt ? Date.parse(branch.lastPushAt) : 0;
  const deployAttemptMs = branch.lastAccessedAt ? Date.parse(branch.lastAccessedAt) : 0;
  const deploySuccessMs = branch.lastDeployAt ? Date.parse(branch.lastDeployAt) : 0;
  const deployedMs = Math.max(deployAttemptMs || 0, deploySuccessMs || 0);
  if (branch.lastPushAt && pushMs > deployedMs) {
    const deployPart = branch.lastDeployAt
      ? `；最近成功部署: ${branch.lastDeployAt}`
      : branch.lastAccessedAt
        ? `；最近部署尝试: ${branch.lastAccessedAt}`
        : '';
    return {
      label: '最近推送',
      text: formatRelativeTime(branch.lastPushAt),
      title: `GitHub push 到达 CDS: ${branch.lastPushAt}${deployPart}`,
    };
  }
  // lastAccessedAt 同时被两件事盖戳：① 预览代理请求（scheduler.touch）② **部署尝试**（deploy 前盖，
  // 让失败/被拒也更新可见时间）。所以不能无条件把它当「最近访问」——否则一次成功部署（部署前盖了
  // lastAccessedAt、成功后又写更晚的 lastDeployAt）会被显示成「最近访问」而非「部署成功」（Bugbot
  // Medium）。判据：成功部署的 lastDeployAt 必晚于部署前盖的 lastAccessedAt，故 deploy>=access 即代表
  // 最近一次事件是部署；只有访问确实晚于部署才显示「最近访问」。
  const accessMs = branch.lastAccessedAt ? Date.parse(branch.lastAccessedAt) : 0;
  const deployMs = branch.lastDeployAt ? Date.parse(branch.lastDeployAt) : 0;
  if (deployMs && deployMs >= accessMs) {
    return {
      label: '部署成功',
      text: formatRelativeTime(branch.lastDeployAt),
      title: branch.lastAccessedAt
        ? `最近一次成功部署完成: ${branch.lastDeployAt}；最近一次预览访问: ${branch.lastAccessedAt}`
        : `最近一次成功部署完成: ${branch.lastDeployAt}`,
    };
  }
  if (branch.lastAccessedAt) {
    return {
      label: '最近访问',
      text: formatRelativeTime(branch.lastAccessedAt),
      title: branch.lastDeployAt
        ? `最近一次预览访问: ${branch.lastAccessedAt}；最近成功部署: ${branch.lastDeployAt}`
        : `最近一次预览访问: ${branch.lastAccessedAt}`,
    };
  }
  if (branch.lastDeployAt) {
    return {
      label: '部署成功',
      text: formatRelativeTime(branch.lastDeployAt),
      title: `最近一次成功部署完成: ${branch.lastDeployAt}`,
    };
  }
  return {
    label: '部署',
    text: '等待首次完成',
    title: branch.createdAt ? `尚无成功部署；分支创建于 ${branch.createdAt}` : '尚无成功部署记录',
  };
}

// 错误归责分类(2026-05-21)
//   - cds-runtime: CDS 自己该擦的屁股,容器在 docker 层消失/镜像拉不到/forwarder 挂了/磁盘满了
//                  这些都不是应用代码的错,标红与应用代码错误区分开
//   - app-code:    应用启动后崩了/找不到依赖/健康检查不通过/进程 exit code 非零
//                  这是业务侧自查,CDS 不该自动 redeploy 替它擦
//   - deploy-config: 端口冲突/OOM/资源不足,介于两者之间,通常调配额可解决
//   - unknown:     未匹配到关键词
type BranchIssueCategory = 'cds-runtime' | 'app-code' | 'deploy-config' | 'unknown';

const BRANCH_ISSUE_LABELS: Record<BranchIssueCategory, string> = {
  'cds-runtime': 'CDS 运行时错误',
  'app-code': '应用代码错误',
  'deploy-config': '部署配置错误',
  'unknown': '未分类错误',
};

function branchIssueCategory(branch: BranchSummary, projectProfileIds: ReadonlySet<string> | null = null): BranchIssueCategory {
  // 只按现有构建配置对应的服务归类：已删配置留下的僵尸条目不参与，否则它的旧错误会把当前失败
  // 错归成别的类别（出错原因那一行已经滤掉了它，归类必须同口径，Codex P2，PR #1646）。
  const extraIds = new Set((branch.extraProfiles || []).map((profile) => profile.id));
  const liveServices = Object.values(branch.services || {}).filter((service) =>
    !projectProfileIds || projectProfileIds.has(service.profileId) || extraIds.has(service.profileId));
  const text = [
    branch.errorMessage || '',
    ...liveServices.map((service) => service.errorMessage || ''),
  ].join('\n').toLowerCase();
  if (!text.trim()) return 'unknown';

  // CDS 运行时(容器丢失/CDS 重启中断/镜像拉取/调度器/forwarder/磁盘容量)
  if (
    /容器已丢失|cds 重启|cds重启|上一次部署|forwarder|proxy|调度|scheduler|docker daemon|no space|磁盘|capacity|容量|镜像.*(拉取|pull)|image.*(not found|pull access|manifest unknown|repository does not exist)|network.*(unreachable|超时)/.test(text)
  ) {
    return 'cds-runtime';
  }

  // 部署配置(端口冲突 / OOM / 资源不足)
  // 端口冲突文案与后端 isPortConflictError(src/routes/branches.ts) 对齐:
  // docker 报 'port is already allocated',内核报 'address already in use'/EADDRINUSE
  if (/eaddrinuse|address already in use|port is already allocated|端口被占用|端口.*(占用|冲突)|oomkilled|out of memory|cannot allocate memory|内存超限/.test(text)) {
    return 'deploy-config';
  }

  // 应用代码(编译失败/异常退出/缺依赖/启动失败/健康检查/就绪探测超时)
  // 注:就绪探测超时多为应用代码侧根因(编译失败/启动崩溃),后端 detectContainerFatalCause
  // 已把根因(如 error CS0101)点名到 errorMessage,这里一并归到 app-code,
  // 不再误落到"未分类错误"(参见 cds/src/routes/branches.ts:detectContainerFatalCause)。
  if (
    /容器异常退出|容器.*启动后退出|疑似崩溃|exit\s*(code|ed with code)?\s*[:=]?\s*\d+|cannot find module|module not found|module_not_found|启动信号超时|就绪探测超时|容器进程未监听端口|构建失败|编译失败|编译错误|代码侧根因|error\s+cs\d|error\s+ts\d|健康检查.*超时|health.*(check.*timeout|probe failed)|readiness probe failed/.test(text)
  ) {
    return 'app-code';
  }

  return 'unknown';
}

function branchIssueLabel(branch: BranchSummary, projectProfileIds: ReadonlySet<string> | null = null): string {
  return BRANCH_ISSUE_LABELS[branchIssueCategory(branch, projectProfileIds)];
}

function branchIssueClass(branch: BranchSummary, projectProfileIds: ReadonlySet<string> | null = null): string {
  const category = branchIssueCategory(branch, projectProfileIds);
  if (category === 'cds-runtime') {
    return 'border-destructive/40 bg-destructive/15 text-destructive font-semibold';
  }
  if (category === 'app-code') {
    return 'border-warn/45 bg-warn-soft text-warn font-semibold';
  }
  if (category === 'deploy-config') {
    return 'border-warn/45 bg-warn-soft text-warn font-semibold';
  }
  return 'border-muted-foreground/30 bg-muted/30 text-muted-foreground font-semibold';
}

function branchIssueRailClass(branch: BranchSummary, projectProfileIds: ReadonlySet<string> | null = null): string {
  const category = branchIssueCategory(branch, projectProfileIds);
  if (category === 'cds-runtime') return 'bg-destructive';
  if (category === 'app-code') return 'bg-warn';
  if (category === 'deploy-config') return 'bg-warn';
  return 'bg-muted-foreground/40';
}

// 错误卡片整体描边/底色/光晕 —— 必须与 badge/rail 同一 category 配色,
// 否则胶囊显橙(deploy-config)/灰(unknown)而卡片边框还是琥珀,视觉割裂。
function branchIssueCardClass(branch: BranchSummary, projectProfileIds: ReadonlySet<string> | null = null): string {
  const category = branchIssueCategory(branch, projectProfileIds);
  if (category === 'cds-runtime') {
    return 'border-destructive/60 bg-[hsl(var(--surface-raised))] ring-1 ring-destructive/30 shadow-[0_0_0_1px_hsl(var(--destructive)/0.25),0_0.25rem_1rem_-0.25rem_hsl(var(--destructive)/0.35)]';
  }
  if (category === 'app-code') {
    return 'border-warn/55 bg-[hsl(var(--surface-raised))] ring-1 ring-warn/20 shadow-[0_0.25rem_1rem_-0.25rem_rgba(245,158,11,0.32)]';
  }
  if (category === 'deploy-config') {
    return 'border-warn/55 bg-[hsl(var(--surface-raised))] ring-1 ring-warn/20 shadow-[0_0.25rem_1rem_-0.25rem_rgba(249,115,22,0.32)]';
  }
  return 'border-muted-foreground/40 bg-[hsl(var(--surface-raised))] ring-1 ring-muted-foreground/15 shadow-[0_0.25rem_1rem_-0.25rem_rgba(100,116,139,0.28)]';
}

// 错误提示条文字色 —— 同样按 category 派发,与卡片/胶囊一致。
function statusLabel(status: BranchSummary['status'] | ServiceState['status']): string {
  const labels: Record<string, string> = {
    idle: '未运行',
    building: '构建中',
    starting: '启动中',
    running: '运行中',
    restarting: '重启中',
    stopping: '停止中',
    stopped: '已停止',
    error: '异常',
  };
  return labels[status] || status;
}

// Bugbot fix(2026-05-04 PR #523):statusClass + statusRailClass 已抽到
// `cds/web/src/lib/statusStyle.ts` 共享模块,与 BranchDetailDrawer 等其它
// 组件共用单一 SSOT。改色 / 调字重 / 改 dot 形状 → 全部改那一个文件。

function serviceCount(branch: BranchSummary): number {
  return Object.keys(branch.services || {}).length;
}

function runningServiceCount(branch: BranchSummary): number {
  return Object.values(branch.services || {}).filter((svc) => svc.status === 'running').length;
}

/**
 * 「未运行」分组的判据（2026-09-29）：停下的、从没部署过的分支收到网格下方一个可折叠分组里，
 * 真有服务或部署操作在跑的留在活跃区；CI等待/失败但没有任何活跃服务的归入未运行。
 */
function isDormantBranch(branch: BranchSummary, action?: BranchAction): boolean {
  if (branch.archive || action?.status === 'running') return false;
  if (branch.status !== 'idle' || branch.buildQueue) return false;
  // 从停止状态单独部署一个服务时，分支聚合状态到结束前一直是 idle，只有那个服务在 building / starting；
  // 这时它在部署，不许收进「未运行」分组被折叠藏起来（Codex P2，PR #1646）。
  if (deployingServiceIds(branch.services).length > 0) return false;
  if (Object.values(branch.services || {}).some(service => service.status === 'running' || service.status === 'stopping')) return false;
  if (Object.values(branch.replicaSets || {}).some(set => set.members?.some(member =>
    ['running', 'starting', 'provisioning', 'stopping'].includes(member.status || '')))) return false;
  return true;
}

/**
 * 一组分支此刻怎样——页头一句话汇总与每个分组的组头共用这一个口径（2026-09-29）。
 * 同一分支只落一类：出错 > 排队 > 在构建 > 运行中；「未运行」单独数（停止的分支）。
 */
function summarizeBranchStates(
  list: BranchSummary[],
  actions: Record<string, BranchAction | undefined>,
  projectProfileIds: ReadonlySet<string> | null,
): {
  errored: number;
  building: number;
  queued: number;
  running: number;
  dormant: number;
  slot: { active: number; max: number } | null;
  parts: BranchGroupSummaryPart[];
} {
  let errored = 0;
  let building = 0;
  let queued = 0;
  let running = 0;
  let slot: { active: number; max: number } | null = null;
  for (const branch of list) {
    if (isDormantBranch(branch, actions[branch.id])) continue;
    const phase = branchCardPhase({
      status: branch.status,
      services: branch.services,
      buildQueue: branch.buildQueue,
      ciImageStatus: branch.ciImageStatus,
      prebuilt: branch.deployRuntime?.prebuilt,
      prebuiltProfileIds: branch.deployRuntime?.prebuiltProfileIds,
      activeProfileCount: branch.deployRuntime?.activeProfiles,
    });
    if (branch.buildQueue) slot = { active: branch.buildQueue.active, max: branch.buildQueue.max };
    // 与卡片同一个判断：卡片正在走部署阶段（重试时旧服务的 error 还没被覆盖）就算在构建，不算出错；
    // 只有被动的「等 CI 镜像」让位给真实失败（Codex P2，PR #1646）
    const failed = branchHasDeployFailure(branch, projectProfileIds);
    const cardPhase = phase?.key === 'ci-waiting' && failed ? null : phase;
    if (branch.status === 'error' || (failed && !cardPhase)) errored += 1;
    else if (cardPhase?.key === 'queued') queued += 1;
    else if (cardPhase && isDeployPhase(cardPhase)) building += 1;
    else if (branch.status === 'running') running += 1;
  }
  const dormant = list.filter((branch) => isDormantBranch(branch, actions[branch.id])).length;
  const parts = [
    errored ? { text: `${errored} 个出错需要处理`, tone: 'warn' as const } : null,
    building ? { text: `${building} 个在构建`, tone: 'info' as const } : null,
    queued ? { text: `${queued} 个排队`, tone: 'info' as const } : null,
    running ? { text: `${running} 个运行中`, tone: 'plain' as const } : null,
    dormant ? { text: `${dormant} 个未运行`, tone: 'plain' as const } : null,
  ].filter((part): part is BranchGroupSummaryPart => Boolean(part));
  return { errored, building, queued, running, dormant, slot, parts };
}

const DORMANT_COLLAPSED_KEY = 'cds_branch_dormant_collapsed';
const BRANCH_GROUP_COLLAPSED_KEY = 'cds_branch_group_collapsed';
const BRANCH_LIST_DENSITY_KEY = 'cds_branch_list_density';

type BranchQuickStatusFilter = 'all' | 'error' | 'building' | 'queued' | 'running' | 'dormant' | 'favorite' | 'idle12h';
type BranchListDensity = 'cards' | 'compact';

function readBranchListDensity(): BranchListDensity {
  try {
    return localStorage.getItem(BRANCH_LIST_DENSITY_KEY) === 'compact' ? 'compact' : 'cards';
  } catch {
    return 'cards';
  }
}

function isBranchIdleOver12h(branch: BranchSummary): boolean {
  if (branch.status !== 'running' || runningServiceCount(branch) === 0) return false;
  const lastTouch = branch.lastAccessedAt || branch.lastDeployAt || branch.lastPushAt || branch.createdAt;
  if (!lastTouch) return false;
  const ts = Date.parse(lastTouch);
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts >= 12 * 3600 * 1000;
}

const MUTED_BRANCH_PREFIXES = ['codex/', 'claude/', 'feat/', 'feature/', 'fix/', 'hotfix/', 'chore/', 'refactor/', 'polish/', 'perf/', 'test/'];

function renderSmartBranchNameTokens(branchName: string): JSX.Element {
  const lower = branchName.toLowerCase();
  const matchedPrefix = MUTED_BRANCH_PREFIXES.find((p) => lower.startsWith(p));
  const prefix = matchedPrefix ? branchName.slice(0, matchedPrefix.length) : '';
  const body = matchedPrefix ? branchName.slice(matchedPrefix.length) : branchName;
  const segments = body.split(/([/-])/g).filter(Boolean);
  return (
    <>
      {prefix ? (
        <>
          <span className="font-normal text-muted-foreground">{prefix}</span>
          <wbr />
        </>
      ) : null}
      {segments.map((seg, idx) => (
        seg === '/' || seg === '-' ? (
          <Fragment key={idx}>
            <span>{seg}</span>
            <wbr />
          </Fragment>
        ) : (
          <span key={idx}>{seg}</span>
        )
      ))}
    </>
  );
}

/** 视图模式与分组收起状态按项目记在本机浏览器：个人习惯，不进项目共享数据。 */
function loadBranchViewPreferences(key: string | null, projectId: string): BranchViewsSettings {
  try {
    return key ? readBranchViews(localStorage, key, projectId) : defaultBranchViews();
  } catch { return defaultBranchViews(); }
}

function readCollapsedGroups(projectId: string): Set<string> {
  try {
    const raw = localStorage.getItem(`${BRANCH_GROUP_COLLAPSED_KEY}:${projectId}`);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []);
  } catch {
    return new Set();
  }
}

function readDormantCollapsed(): boolean {
  try {
    return localStorage.getItem(DORMANT_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

function isBusy(branch?: BranchSummary): boolean {
  if (!branch) return false;
  return branch.status === 'building' || branch.status === 'starting' || branch.status === 'restarting' || branch.status === 'stopping';
}

// 预览地址推导已抽到 @/lib/previewUrl 作为唯一判定源：发布中心的就地发布
// 也要算同一个地址，两处各留一份必然漂移（判据分裂）。这里只保留调用。

function parseSseBlock(raw: string): { event: string; data: unknown } | null {
  let event = 'message';
  let data = '';
  for (const line of raw.split('\n')) {
    if (line.startsWith('event: ')) event = line.slice(7).trim();
    if (line.startsWith('data: ')) data += line.slice(6);
  }
  if (!data) return { event, data: null };
  try {
    return { event, data: JSON.parse(data) };
  } catch {
    return { event, data };
  }
}

/**
 * 部署请求被合并（同分支已有在途操作，manual/webhook deploy 转入待部署队列，
 * 当前操作完成后自动执行）时后端 SSE complete 事件带 operationStatus='merged'。
 * 调用方据此把结果显示为「已合并为待部署」而非「部署完成」——合并只是排上号，
 * 后续那次部署仍可能失败（Codex P2，2026-07-16）。
 */
/**
 * 2026-09-08：除 merged 外新增 joined——同一提交的部署已在进行中，本次请求直接并入
 * 在途操作（不新开、不排队、不取代）。两者都「不是本次部署完成」，文案要分开说。
 */
function acceptedDeployStatus(event: string, data: unknown): 'merged' | 'joined' | null {
  if (event !== 'complete' || typeof data !== 'object' || data === null) return null;
  const status = (data as { operationStatus?: unknown }).operationStatus;
  return status === 'merged' || status === 'joined' ? status : null;
}

function acceptedDeployMessage(status: 'merged' | 'joined', label = ''): string {
  return status === 'joined'
    ? `同一提交的部署已在进行中${label ? ` ${label}` : ''}，本次请求已并入在途部署`
    : `已合并为最新待部署请求${label ? ` ${label}` : ''}，当前部署完成后自动执行`;
}

async function postSse(
  path: string,
  body: unknown,
  onEvent: (event: string, data: unknown) => void,
): Promise<void> {
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });

  if (!res.ok) {
    const text = await res.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch { /* keep text */ }
    const message =
      typeof parsed === 'object' && parsed !== null && 'message' in parsed && (parsed as { message: unknown }).message
        ? String((parsed as { message: unknown }).message)
        : typeof parsed === 'object' && parsed !== null && 'error' in parsed
          ? String((parsed as { error: unknown }).error)
          : `${path} -> ${res.status}`;
    throw new ApiError(res.status, parsed, message);
  }

  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (value) {
      buffer += decoder.decode(value, { stream: !done });
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (block.trim() && !block.startsWith(':')) {
          const parsed = parseSseBlock(block);
          if (parsed) onEvent(parsed.event, parsed.data);
        }
        index = buffer.indexOf('\n\n');
      }
    }
    if (done) break;
  }
}

function eventMessage(event: string, data: unknown): string {
  if (typeof data === 'object' && data !== null) {
    const obj = data as Record<string, unknown>;
    if (typeof obj.title === 'string') return obj.title;
    if (typeof obj.message === 'string') return obj.message;
    if (typeof obj.chunk === 'string') return obj.chunk.trim();
    if (typeof obj.step === 'string') return obj.step;
  }
  if (typeof data === 'string') return data;
  return event;
}

/**
 * Opens the short-lived preview transition page in the new window before the
 * target preview URL is known. Keep this route-based so the real handoff and
 * the settings preview share the same ReactBits Hyperspeed surface.
 */
function openPreviewPlaceholder(branchName = 'preview-handoff'): PreviewTarget {
  const params = new URLSearchParams({ branch: branchName, t: String(Date.now()) });
  const target = window.open(`/preview-preparing?${params.toString()}`, '_blank');
  if (!target) return null;
  try {
    target.opener = null;
  } catch {
    // Some browsers can deny opener mutation after window creation.
  }
  return target;
}

function navigatePreview(target: PreviewTarget, url: string): void {
  if (target && !target.closed) {
    target.location.replace(url);
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

function closePreviewTarget(target: PreviewTarget): void {
  try {
    if (target && !target.closed && target.location.pathname === '/preview-preparing') target.close();
  } catch {
    // ignore cross-origin or already-closed windows
  }
}

// 先请求列表，再预热包含日志、数据工作台和配置编辑器的详情抽屉；缓存已解析模块引用以便点击瞬间零异步跳帧同步展开。
const loadBranchDrawerModule = () => import('@/components/BranchDetailDrawer');
let cachedBranchDrawerComponent: Awaited<ReturnType<typeof loadBranchDrawerModule>>['BranchDetailDrawer'] | undefined;
const loadBranchDrawer = () => loadBranchDrawerModule().then((mod) => {
  cachedBranchDrawerComponent = mod.BranchDetailDrawer;
  return mod;
});
const LazyBranchDetailDrawer = lazy(() => loadBranchDrawer()
  .then(({ BranchDetailDrawer }) => ({ default: BranchDetailDrawer })));
function warmBranchDrawer() {
  void loadBranchDrawer().catch(() => { /* 实际打开失败时交给路由错误边界 */ });
}

export function BranchListPage(): JSX.Element {
  const { projectId: projectIdParam } = useParams();
  const projectId = projectIdParam || projectIdFromQuery();
  const { status, pending } = useContext(ConsoleAuthContext);
  const owner = useCanManageConsole();
  // 首次确认权限只补读管理员数据。已确认的账号、权限或项目切换则丢弃整页快照和抽屉。
  const identity = pending ? null : JSON.stringify([
    consoleAccountIdentity(status) ?? status?.user?.username ?? status?.user?.githubLogin,
    status?.user?.authProvider ?? status?.activeProvider, status?.mode, status?.user?.role, owner,
  ]);
  const [scope, setScope] = useState({ identity, generation: 0 });
  // 重新校验期间不能沿用上一个身份的权限或快照。
  if (pending && (scope.identity !== null || status)) return <BranchListSkeleton />;
  if (identity !== scope.identity) {
    setScope({ identity, generation: scope.generation + (scope.identity === null ? 0 : 1) });
  }
  return <ProjectBranchList key={JSON.stringify([projectId, scope.generation])} projectId={projectId} />;
}

function ProjectBranchList({ projectId }: { projectId: string }): JSX.Element {
  const location = useLocation();
  const navigate = useNavigate();
  const branchReturn = new URLSearchParams(location.search);
  const returnBranchId = branchReturn.get('branch');
  const returnToBranchSettings = branchReturn.get('branchTab') === 'config' && branchReturn.get('configSection') === 'settings';
  const canManageConsole = useCanManageConsole();
  const { status: authStatus, pending: authPending } = useContext(ConsoleAuthContext);
  const relationActor = authPending ? null : consoleAccountIdentity(authStatus);
  const relationRestore = useMemo(() => relationRestoreForVisit(relationActor, location.key, window.history.state?.idx, projectId), [relationActor, location.key, projectId]);
  const restoredRelationTask = relationRestore?.task ?? null;
  const account = authStatus?.enabled === false ? 'local' : authStatus?.user?.githubLogin || authStatus?.user?.username;
  const viewPreferencesKey = account ? branchViewsStorageKey(`${authStatus?.mode ?? 'local'}:${account}`, projectId) : null;
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const refreshVersion = useRef(0);
  const startupRead = useRef<AbortController | null>(null);
  const supplementalRead = useRef<AbortController | null>(null);
  const pendingSnapshots = useRef(new Set<ReturnType<typeof trackBranchSnapshot>>());
  const markRetry = useExperienceReady('branches', projectId, state.status === 'ok' && state.project.id === projectId,
    state.status === 'error' || state.status === 'unavailable' ? state.failure ?? true : false);
  const canOpenPreview = canUseConsolePreview(state.status === 'ok' ? state.previewMode : undefined, canManageConsole);
  const [selectedBranchIds, setSelectedBranchIds] = useState<string[]>(() => [...(restoredRelationTask?.selectedBranchIds || [])]);
  const [manualBranchName, setManualBranchName] = useState('');
  // 用户从搜索下拉选中已有分支时,使用稳定选中态标记卡片。
  // 不再用短暂 pulse + 计时器,避免分支流刷新/列表重排时动画被吃掉。
  const [highlightedBranchId, setHighlightedBranchId] = useState<string | null>(null);
  const [highlightPulseBranchId, setHighlightPulseBranchId] = useState<string | null>(null);
  const [toast, setToast] = useState('');
  const [actions, setActions] = useState<Record<string, BranchAction>>({});
  const [activityEvents, setActivityEvents] = useState<ActivityEvent[]>([]);
  // 2026-07-09：perf-health 的 critical 告警前置到「运维」入口按钮（红点 + 红描边）。
  // 此前唯一消费方是运维弹窗打开后的 useMonitoringData——调度器禁用/主机过载这类
  // 会拖垮主机的状态用户不点开弹窗就永远看不到，「避免静默复发」的目标落空一半。
  // 挂载轻量拉一次即可（弹窗内已有实时链路），旧版无端点/失败一律静默。
  const [perfCriticals, setPerfCriticals] = useState<PerfWarning[]>([]);
  const healthRead = useMemo(() => firstRead<PerfHealth>(),
    [relationActor, projectId, canManageConsole, authStatus?.user?.isSystemOwner, authStatus?.user?.authProvider]);
  useEffect(() => {
    setPerfCriticals([]);
    if (!canManageConsole) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    const read = apiRequest<PerfHealth>('/api/cds-system/perf-health', {signal:controller.signal});
    const clear = healthRead.offer(read);
    read.then((res) => {
      if (!controller.signal.aborted) setPerfCriticals((res.warnings || []).filter((w) => w.level === 'critical'));
    }).catch(() => { /* best-effort */ }).finally(() => window.clearTimeout(timeout));
    return () => { window.clearTimeout(timeout); clear(); controller.abort(); };
  }, [canManageConsole, healthRead]);
  const [slowHttpState, setSlowHttpState] = useState<SlowHttpState>({ status: 'idle' });
  const [redeployFailedRunning, setRedeployFailedRunning] = useState(false);
  const [cleanupDamagedRunning, setCleanupDamagedRunning] = useState(false);
  const [showArchived, setShowArchived] = useState(() => restoredRelationTask?.showArchived || false);
  // 项目切换器 — Week 4.8 Round 4d:Crumb 上的项目名变成 1 步切换的 dropdown
  // 不阻塞首屏加载;失败默默静默(降级到只显示项目列表入口)
  const [allProjects, setAllProjects] = useState<ProjectSummary[]>([]);
  const [selectedBranchId, setSelectedBranchId] = useState<string | null>(null);
  const [opsDrawerOpen, setOpsDrawerOpen] = useState(false);
  const projectNoticesAvailable = state.status === 'ok' && !state.projectWarning;
  const noticeProject = useMemo(() => (
    state.status === 'ok' ? state.project : projectId ? fallbackProjectSummary(projectId) : null
  ), [projectId, state.status, state.status === 'ok' ? state.project.id : null, state.status === 'ok' ? state.project.slug : null, state.status === 'ok' ? state.project.name : null, state.status === 'ok' ? state.project.aliasName : null]);
  // 2026-05-07 wave 1.3:容量超限交互式选择停哪个分支
  const [capacityDialog, setCapacityDialog] = useState<{
    branch: BranchSummary;
    needSlots: number;
  } | null>(null);
  const [detailDrawerBranchId, setDetailDrawerBranchId] = useState<string | null>(() => restoredRelationTask?.branchId || returnBranchId);
  const detailDrawerBranchIdRef = useRef<string | null>(detailDrawerBranchId);
  detailDrawerBranchIdRef.current = detailDrawerBranchId;
  const readStoredDrawerWide = useCallback((): boolean => {
    try {
      return typeof window !== 'undefined' && window.localStorage.getItem('cds_drawer_wide') === '1';
    } catch {
      return false;
    }
  }, []);
  const [drawerEffectiveWide, setDrawerEffectiveWide] = useState<boolean>(() => (
    Boolean(restoredRelationTask?.branchId || returnBranchId) && readStoredDrawerWide()
  ));
  useEffect(() => {
    if (!detailDrawerBranchId) setDrawerEffectiveWide(false);
  }, [detailDrawerBranchId]);
  const masterRailOpen = Boolean(detailDrawerBranchId) && !drawerEffectiveWide;
  useEffect(() => { if (returnBranchId) setDetailDrawerBranchId(returnBranchId); }, [location.key, returnBranchId]);
  const [detailDrawerResourceFocus, setDetailDrawerResourceFocus] = useState<{
    resourceId: string;
    detailTab: BranchResourceDetailTab;
    /* 从分支卡片的数据库 chip 直接进工作台：关掉工作台就一路退回分支列表，
       不把用户丢在中间那层抽屉里（2026-09-01 用户反馈「点一次要走两步」）。 */
    directWorkbench?: boolean;
  } | null>(null);
  const [detailDrawerLogFocus, setDetailDrawerLogFocus] = useState<{
    tab: 'logs' | 'deployments';
    profileId: string | null;
    issuesOnly: boolean;
    nonce: number;
  } | null>(null);
  const [statusFilter, setStatusFilter] = useState<BranchQuickStatusFilter>('all');
  const [gridFilterQuery, setGridFilterQuery] = useState('');
  const [batchSelectMode, setBatchSelectMode] = useState(false);
  const [listDensity, setListDensity] = useState<BranchListDensity>(() => readBranchListDensity());
  const persistListDensity = useCallback((next: BranchListDensity) => {
    setListDensity(next);
    try {
      localStorage.setItem(BRANCH_LIST_DENSITY_KEY, next);
    } catch {
      // ignore privacy mode
    }
  }, []);
  const [releaseBranchId, setReleaseBranchId] = useState<string | null>(null);
  const [branchSearchOpen, setBranchSearchOpen] = useState(false);
  // 波3 补 UI:新建分支时可选「配置来源分支」——选中后把该分支的分支级配置
  // 快照拷贝到新分支(走 POST /api/branches 的 sourceBranchId)。默认 null =
  // 不派生,新分支从项目模板起步(零摩擦:不选也能建)。
  const [configSourceBranchId, setConfigSourceBranchId] = useState<string | null>(null);
  // 波5:空项目「检测技术栈」对话框(项目无构建配置时的接入入口)。
  const [detectStackOpen, setDetectStackOpen] = useState(false);
  const [pendingEnvKeys, setPendingEnvKeys] = useState<string[]>([]);
  // 标签过滤:用户点击 BranchCard 上某个标签 chip 时切到只显示该标签的分支;
  // 顶部出现"正在过滤:#xxx ×"chip,点 × 清除。单标签过滤(对齐 legacy)。
  const [activeTagFilter, setActiveTagFilter] = useState<string | null>(() => restoredRelationTask?.activeTagFilter || null);
  const [pendingRelationExpanded, setPendingRelationExpanded] = useState(() => restoredRelationTask?.relationExpanded || false);
  const appliedRelationRestore = useRef<string | null>(null);
  useEffect(() => {
    if (!relationRestore || appliedRelationRestore.current === relationRestore.token) return;
    appliedRelationRestore.current = relationRestore.token;
    const task = relationRestore.task;
    setSelectedBranchIds([...task.selectedBranchIds]); setShowArchived(task.showArchived); setActiveTagFilter(task.activeTagFilter);
    setDetailDrawerBranchId(task.branchId); setDetailDrawerResourceFocus(null); setPendingRelationExpanded(task.relationExpanded);
    consumeRelationRestore(relationRestore.token);
  }, [relationRestore]);
  const [dormantCollapsed, setDormantCollapsed] = useState<boolean>(() => readDormantCollapsed());
  /* 自定义分组（2026-09-29）：分组定义按项目存在服务端、项目内共享；视图模式与收起状态只记本机。 */
  const [viewPreferences, setViewPreferences] = useState(() => ({ key: viewPreferencesKey, settings: loadBranchViewPreferences(viewPreferencesKey, projectId) }));
  // 切账号 / 项目时同步读取新偏好，防止 effect 执行前短暂沿用上一个人的分类。
  const savedViewSettings = useMemo(() => loadBranchViewPreferences(viewPreferencesKey, projectId), [viewPreferencesKey, projectId]);
  const viewSettings = viewPreferences.key === viewPreferencesKey ? viewPreferences.settings : savedViewSettings;
  const selectedView = viewSettings.views.find((view) => view.id === viewSettings.selectedId) ?? viewSettings.views[0];
  const viewMode = selectedView.source;
  const automaticView = viewMode !== 'status' && viewMode !== 'groups';
  const [viewManagerOpen, setViewManagerOpen] = useState(false);
  const [branchGroups, setBranchGroups] = useState<BranchGroupsSettings | null>(null);
  const [groupsLoadError, setGroupsLoadError] = useState('');
  const [groupsSaving, setGroupsSaving] = useState(false);
  const [groupsSaveError, setGroupsSaveError] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => readCollapsedGroups(projectId));
  const [expandedDormantGroups, setExpandedDormantGroups] = useState<Set<string>>(() => new Set());
  /** basedOn：打开时还没回来的那几步保存。草稿取自包含它们的乐观版本；其中哪一步失败被撤回，
   *  草稿就要换回已确认版本。那几步成功了则与草稿无关——只记「当时有没有在途保存」会在之后
   *  编辑器自己保存失败时误丢用户的修改（Codex P2，PR #1647）。 */
  const [groupEditor, setGroupEditor] = useState<{ group: BranchGroup; isNew: boolean; basedOn?: ReadonlyArray<(groups: BranchGroup[]) => BranchGroup[]> } | null>(null);
  /** reject：拖着的这张卡放到这里不会生效（按规则归组的拖去未归组、目标组钉满等），悬停时就说清原因 */
  const [groupDropTarget, setGroupDropTarget] = useState<{ id: string; kind: 'branch' | 'group'; reject?: string } | null>(null);
  // 拖动悬停时读不到 dataTransfer 里的分支 id（浏览器只在 drop 时给），拎起时记一份
  const draggingBranchIdRef = useRef<string | null>(null);
  const draggingGroupIdRef = useRef<string | null>(null);
  // 首次建组建议的勾选与组名草稿放在页面上：建议面板点「创建」就会卸载，失败回来时草稿还在
  const [suggestionDraft, setSuggestionDraft] = useState<BranchGroupSuggestionDraft>(EMPTY_SUGGESTION_DRAFT);
  // 切项目时把上一个项目的分组残留一并清掉：开着的编辑器、保存中 / 保存失败的提示、拖拽落点。
  // 不清的话，编辑器里上个项目的分组会带着新项目的版本号存进新项目（Codex P2，PR #1647）。
  useEffect(() => {
    setCollapsedGroups(readCollapsedGroups(projectId));
    setViewManagerOpen(false);
    // 已停止行的展开是按分组 id 记的，而「未分组」与同名 id 在各项目里是同一个键：
    // 不清的话 A 项目展开过的行，进 B 项目时照样展开着（Codex P2，PR #1647）
    setExpandedDormantGroups(new Set());
    setBranchGroups(null);
    setStatusFilter('all');
    setGridFilterQuery('');
    setBatchSelectMode(false);
    setGroupsLoadError('');
    setGroupEditor(null);
    setGroupsSaving(false);
    setGroupsSaveError('');
    setGroupDropTarget(null);
    setSuggestionDraft(EMPTY_SUGGESTION_DRAFT);
    confirmedGroupsRef.current = null;
    pendingGroupUpdatesRef.current = [];
    // 每次进入一个项目都是新的一代：A → B → A 回来后，第一次进 A 时发出的保存响应也不许再写进来
    // （只比项目 id 会放行它，Codex P2，PR #1647）。
    groupsEpochRef.current += 1;
    // 保存队列按项目分开：上一个项目卡住的请求不许把新项目的保存堵在后面（Codex P2，PR #1647）。
    groupSaveChainRef.current = Promise.resolve();
    if (!projectId) return;
    let cancelled = false;
    apiRequest<BranchGroupsSettings & { ok: boolean }>(`/api/projects/${encodeURIComponent(projectId)}/branch-groups`)
      .then((res) => {
        if (cancelled) return;
        const loaded = { groups: res.groups || [], updatedAt: res.updatedAt ?? null, updatedBy: res.updatedBy ?? null, readOnly: Boolean(res.readOnly) };
        confirmedGroupsRef.current = loaded;
        setBranchGroups(loaded);
      })
      .catch((error: unknown) => {
        if (!cancelled) setGroupsLoadError(error instanceof Error ? error.message : '分组读取失败');
      });
    return () => { cancelled = true; };
  }, [projectId]);
  const saveViewPreferences = useCallback((settings: BranchViewsSettings): boolean => {
    if (!viewPreferencesKey) return false;
    setViewPreferences({ key: viewPreferencesKey, settings });
    try { localStorage.setItem(viewPreferencesKey, JSON.stringify(settings)); return true; }
    catch { return false; }
  }, [viewPreferencesKey]);
  const setViewMode = (id: string) => {
    if (!saveViewPreferences({ ...viewSettings, selectedId: id })) setToast('分类已切换，但浏览器无法记住偏好；刷新后需要重新选择。');
  };
  const toggleGroupCollapsed = useCallback((groupId: string) => {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      try { localStorage.setItem(`${BRANCH_GROUP_COLLAPSED_KEY}:${projectId}`, JSON.stringify([...next])); } catch { /* 同上 */ }
      return next;
    });
  }, [projectId]);
  /**
   * 保存分组。调用方给的是「怎么改」（一个把分组列表变成新列表的函数），不是改完的整份列表：
   *   - 先乐观应用到界面，让拖拽立刻生效；
   *   - 请求一个接一个发，每个都在服务端上一次确认的版本上重新套用自己的改动、带那个版本号——
   *     连续拖两下不会拿同一个旧版本号撞出假冲突（Codex P2，PR #1647）；
   *   - 服务端说「别人刚改过」（409）时载入最新版本并说清楚，其它失败撤掉这一步。
   * 界面上显示的永远是「服务端确认的版本 + 还在路上的改动」。返回是否保存成功，编辑弹窗据此决定关不关。
   */
  const branchGroupsRef = useRef<BranchGroupsSettings | null>(null);
  branchGroupsRef.current = branchGroups;
  const confirmedGroupsRef = useRef<BranchGroupsSettings | null>(null);
  const pendingGroupUpdatesRef = useRef<Array<(groups: BranchGroup[]) => BranchGroup[]>>([]);
  const groupSaveChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const groupsEpochRef = useRef(0);
  // 一次保存失败后，排在它后面的改动可能依赖它（比如拖进一个还没建成功的组），一并撤回：
  // 失败时这个批次号加一，旧批次里还没发出的改动不再发（Codex P2，PR #1647）。
  const groupSaveBatchRef = useRef(0);
  const saveBranchGroups = useCallback((update: (groups: BranchGroup[]) => BranchGroup[]): Promise<boolean> => {
    if (!canManageConsole) {
      setGroupsSaveError('分组仅供查看，修改请联系系统所有者');
      return Promise.resolve(false);
    }
    const requestProject = projectId;
    // 保存还没回来用户就切了项目（哪怕又切回来）：这次响应属于上一次进入，一律丢弃（Codex P2，PR #1647）。
    const requestEpoch = groupsEpochRef.current;
    const switchedAway = () => groupsEpochRef.current !== requestEpoch;
    const batch = groupSaveBatchRef.current;
    const showConfirmedPlusPending = () => {
      const confirmed = confirmedGroupsRef.current;
      if (!confirmed) return;
      const groups = pendingGroupUpdatesRef.current.reduce((acc, apply) => apply(acc), confirmed.groups);
      setBranchGroups({ ...confirmed, groups });
    };
    if (confirmedGroupsRef.current?.readOnly) {
      setGroupsSaveError('这是从父实例镜像来的项目，分组只能在父实例上改');
      return Promise.resolve(false);
    }
    pendingGroupUpdatesRef.current = [...pendingGroupUpdatesRef.current, update];
    setGroupsSaving(true);
    setGroupsSaveError('');
    setBranchGroups((current) => (current ? { ...current, groups: update(current.groups) } : current));
    const run = async (): Promise<boolean> => {
      if (switchedAway()) return false;
      if (batch !== groupSaveBatchRef.current) return false;
      const base = confirmedGroupsRef.current;
      const settle = () => {
        pendingGroupUpdatesRef.current = pendingGroupUpdatesRef.current.filter((item) => item !== update);
        if (pendingGroupUpdatesRef.current.length === 0) setGroupsSaving(false);
      };
      try {
        const res = await apiRequest<BranchGroupsSettings & { ok: boolean }>(
          `/api/projects/${encodeURIComponent(requestProject)}/branch-groups`,
          { method: 'PUT', body: { groups: update(base?.groups ?? []), baseUpdatedAt: base?.updatedAt ?? null } },
        );
        if (switchedAway()) return false;
        confirmedGroupsRef.current = { groups: res.groups, updatedAt: res.updatedAt, updatedBy: res.updatedBy, readOnly: base?.readOnly };
        settle();
        showConfirmedPlusPending();
        return true;
      } catch (error) {
        if (switchedAway()) return false;
        settle();
        // 撤回排在后面的改动：它们是在这一步的乐观结果上做的，这一步没成，它们的前提也就不在了。
        const droppedUpdates = pendingGroupUpdatesRef.current;
        const dropped = droppedUpdates.length;
        groupSaveBatchRef.current += 1;
        pendingGroupUpdatesRef.current = [];
        setGroupsSaving(false);
        const droppedNote = dropped > 0 ? `；排在它后面的 ${dropped} 步也一并撤回（它们建立在这一步之上）` : '';
        const body = error instanceof ApiError ? (error.body as { latest?: BranchGroupsSettings; message?: string } | null) : null;
        if (error instanceof ApiError && error.status === 409 && body?.latest) {
          const latest = body.latest;
          confirmedGroupsRef.current = { ...latest, readOnly: base?.readOnly };
          showConfirmedPlusPending();
          // 开着的编辑器草稿也换成最新版本里的这一组，否则再点保存就会拿旧草稿 + 新版本号把别人的修改覆盖掉
          // （Codex P2，PR #1647）。这一组已被别人删了就关掉编辑器；新建的组不受影响，草稿保留。
          setGroupEditor((editor) => {
            if (!editor || editor.isNew) return editor;
            const fresh = latest.groups.find((group) => group.id === editor.group.id);
            return fresh ? { group: fresh, isNew: false } : null;
          });
          setGroupsSaveError(`分组刚被别人改过，已载入最新版本；这次修改没有保存，请在最新版本上重做${droppedNote}`);
        } else {
          showConfirmedPlusPending();
          // 在别的保存还没回来时打开的编辑器，草稿取自乐观版本（可能含这次被撤回的钉入 / 新建）；
          // 不换回已确认版本的话，再点保存会把刚撤回的改动悄悄重新写进去（Codex P2，PR #1647）。
          // 编辑器自己那次保存失败（打开时没有在途保存）则保留草稿，方便重试。
          const confirmedNow = confirmedGroupsRef.current;
          const withdrawn = new Set([update, ...droppedUpdates]);
          setGroupEditor((editor) => {
            if (!editor || editor.isNew || !confirmedNow || !editor.basedOn?.some((dep) => withdrawn.has(dep))) return editor;
            const fresh = confirmedNow.groups.find((group) => group.id === editor.group.id);
            return fresh ? { group: fresh, isNew: false } : null;
          });
          setGroupsSaveError(`保存失败：${body?.message || (error instanceof Error ? error.message : '未知原因')}；这一步已撤回${droppedNote}`);
        }
        return false;
      }
    };
    const result = groupSaveChainRef.current.then(run, run);
    groupSaveChainRef.current = result;
    return result;
  }, [projectId, canManageConsole]);
  const openExistingGroupEditor = useCallback((group: BranchGroup) => {
    if (!canManageConsole || branchGroupsRef.current?.readOnly) return;
    setGroupsSaveError('');
    setGroupEditor({ group, isNew: false, basedOn: [...pendingGroupUpdatesRef.current] });
  }, [canManageConsole]);
  const [bulkTagBranchId, setBulkTagBranchId] = useState<string | null>(null);
  const [bulkTagDraft, setBulkTagDraft] = useState('');
  const [bulkTagError, setBulkTagError] = useState('');
  const branchSearchRef = useRef<HTMLDivElement | null>(null);
  const searchGlobally = () => {
    setBranchSearchOpen(false);
    openCommandPalette(masterRailOpen ? (gridFilterQuery || manualBranchName) : manualBranchName);
  };
  const actionRef = useRef<Record<string, BranchAction>>({});
  const highlightPulseTimerRef = useRef<number | null>(null);
  const previewQueryRef = useRef(new URLSearchParams(window.location.search).get('preview') || '');
  const previewQueryConsumedRef = useRef(false);
  const resourceOpenQueryParams = new URLSearchParams(window.location.search);
  const resourceOpenQueryRef = useRef<{
    branchId: string;
    resourceId: string;
    detailTab: BranchResourceDetailTab;
  }>({
    branchId: resourceOpenQueryParams.get('openBranch') || '',
    resourceId: resourceOpenQueryParams.get('resource') || '',
    detailTab: resourceDetailTabFromQuery(resourceOpenQueryParams.get('resourceTab')),
  });
  const resourceOpenQueryConsumedRef = useRef(false);
  const [databaseDirectoryOpen, setDatabaseDirectoryOpen] = useState(() => new URLSearchParams(window.location.search).get('panel') === 'databases');

  const setAction = useCallback((key: string, next: BranchAction | null) => {
    actionRef.current = { ...actionRef.current };
    if (next) actionRef.current[key] = next;
    else delete actionRef.current[key];
    setActions(actionRef.current);
  }, []);

  const appendActionLog = useCallback((key: string, line: string) => {
    if (!line) return;
    const current = actionRef.current[key];
    if (!current) return;
    setAction(key, {
      ...current,
      phase: actionPhaseFromText(line),
      lastStep: line,
      log: [...current.log.slice(-60), line],
    });
  }, [setAction]);

  // 2026-07-09 性能重构：删除页面顶层 1s setInterval(setActionClock)。
  // 它曾把 5800 行页面 + 全部分支卡每秒整树重渲染（59 分支实测掉帧）。
  // 「已用时」计时下沉到 BranchCard / BranchDetailDrawer 内部的 useNowTick
  //（hooks/useNowTick.ts），滴答只重渲染需要计时的那张卡。

  // refresh 拆分(2026-04-30):远程分支独立 lazy load,不阻塞主区
  // ----------------------------------------------------------
  // 历史问题:`Promise.all` 5 API 全等,/api/remote-branches 后端
  // 同步跑 git fetch (timeout 30s),把整个首屏 loading 拖死。
  //
  // 现在:
  //   - 主 refresh 只 await 4 个核心 API(project / branches /
  //     preview-mode / config),首屏几十毫秒就进 ok 状态
  //   - 远程分支由独立 useEffect 触发,首次走 cache(后端 5 分钟内
  //     不再 git fetch),用户主动刷新时才 force refresh
  //   - UI 在远程区独立显示"加载远程分支..."chip,不阻塞主链路
  const confirmEmptyBranchList = useCallback(async (source: string) => {
    if (!projectId) return;
    const snapshot = trackBranchSnapshot(projectId);
    pendingSnapshots.current.add(snapshot);
    try {
      const [projectResult, branchesResult] = await Promise.allSettled([
        apiRequest<ProjectSummary>(`/api/projects/${encodeURIComponent(projectId)}`),
        apiRequest<BranchesResponse>(`/api/branches?project=${encodeURIComponent(projectId)}&view=cards&live=false`),
      ]);
      const unavailable = projectResult.status === 'rejected' ? projectUnavailable(projectResult.reason) : null;
      if (unavailable) {
        setState({ status: 'unavailable', message: unavailable });
        return;
      }
      if (branchesResult.status === 'rejected') {
        if (branchesResult.reason instanceof ApiError && branchesResult.reason.transient) {
          // 边缘 / CDN 抖动,静默保留缓存
          return;
        }
        const error = listReadError('branches', branchesResult.reason);
        if (branchReadDenied(error)) {
          setState({ ...error, status: 'unavailable' });
          return;
        }
        setState((prev) => {
          if (prev.status !== 'ok') return prev;
          return applyBranchListAction(prev, {
            type: 'refreshFailed',
            message: `${error.message}已保留上次可用内容。`,
          }).state;
        });
        return;
      }
      const project = projectResult.status === 'fulfilled' ? projectResult.value : undefined;
      const projectWarning = projectResult.status === 'rejected'
        ? `${listReadError('project', projectResult.reason).message}已保留上次确认的分支。`
        : undefined;
      pendingSnapshots.current.delete(snapshot);
      setState((prev) => {
        if (prev.status !== 'ok') return prev;
        const applied = applyBranchListAction(prev, {
          type: 'authoritativeLoaded',
          branches: branchesResult.value.branches || [],
          source,
          confirmedEmpty: true,
          projectBranchCount: project?.branchCount,
          warning: projectWarning,
        }, snapshot);
        return {
          ...applied.state,
          project: project || prev.project,
          capacity: branchesResult.value.capacity || prev.capacity,
          projectWarning: applied.state.projectWarning || projectWarning,
        };
      });
    } catch (err) {
      if (err instanceof ApiError && err.transient) return;
      const message = listReadError('branches', err).message;
      setState((prev) => {
        if (prev.status !== 'ok') return prev;
        return applyBranchListAction(prev, {
          type: 'refreshFailed',
          message: `${message}已保留上次可用内容。`,
        }).state;
      });
    } finally {
      pendingSnapshots.current.delete(snapshot);
    }
  }, [projectId]);

  const refreshLiveBranches = useCallback(async (signal?: AbortSignal, fresh = false) => {
    if (!projectId) return;
    const snapshot = trackBranchSnapshot(projectId);
    pendingSnapshots.current.add(snapshot);
    try {
      const branchesRes = await apiRequest<BranchesResponse>(`/api/branches?project=${encodeURIComponent(projectId)}&view=cards&live=false${fresh ? '&fresh=1' : ''}`, { signal });
      if (signal?.aborted) return;
      let needsEmptyRecheck = false;
      pendingSnapshots.current.delete(snapshot);
      setState((prev) => {
        if (prev.status !== 'ok') return prev;
        const applied = applyBranchListAction(prev, {
          type: 'authoritativeLoaded',
          branches: reuseBranchSnapshot(prev.branches, branchesRes.branches || []),
          source: '后台刷新',
          projectBranchCount: prev.project.branchCount,
        }, snapshot);
        needsEmptyRecheck = needsEmptyRecheck || applied.needsEmptyRecheck;
        return {
          ...applied.state,
          capacity: branchesRes.capacity,
        };
      });
      if (needsEmptyRecheck) void confirmEmptyBranchList('后台刷新');
      return true;
    } catch (err) {
      if (signal?.aborted) return;
      // 2026-05-28:Cloudflare 边缘偶发 400 / 5xx 走 ApiError.transient,
      // 这种情况下不弹横幅(用户根本不需要看见),只在 console 留痕。
      // 真实持续失败才弹 toast。
      if (err instanceof ApiError && err.transient) {
        return;
      }
      const error = listReadError('branches', err);
      setState((prev) => {
        if (prev.status !== 'ok') return prev;
        if (branchReadDenied(error)) return { ...error, status: 'unavailable' };
        return applyBranchListAction(prev, {
          type: 'refreshFailed',
          message: `${error.message}已保留上次可用内容。`,
        }).state;
      });
      // 首屏已显示缓存态;后台快照刷新失败时保留现状,让 SSE 和手动刷新兜底。
    } finally {
      pendingSnapshots.current.delete(snapshot);
    }
  }, [confirmEmptyBranchList, projectId]);

  const refresh = useCallback(async (showLoading = false, forceLive = false, fresh = false) => {
    if (!projectId) return;
    const version = ++refreshVersion.current;
    supplementalRead.current?.abort();
    const initial = showLoading ? new AbortController() : null;
    if (initial) {
      startupRead.current = initial;
      setState((prev) => prev.status === 'ok' ? prev : { status: 'loading' });
    }
    const snapshot = trackBranchSnapshot(projectId);
    pendingSnapshots.current.add(snapshot);
    try {
      const branchUrl = `/api/branches?project=${encodeURIComponent(projectId)}&view=cards&live=${forceLive ? 'true' : 'false'}&fresh=${fresh ? '1' : '0'}`;
      const infraUrl = `/api/infra?project=${encodeURIComponent(projectId)}&live=${forceLive ? 'true' : 'false'}`;
      const profilesUrl = `/api/build-profiles?project=${encodeURIComponent(projectId)}`;
      const [projectResult, branchesResult] = await Promise.allSettled([
        apiRequest<ProjectSummary>(`/api/projects/${encodeURIComponent(projectId)}?view=branch-list`),
        apiRequest<BranchesResponse>(branchUrl),
      ]);
      if (version !== refreshVersion.current) return;
      if (projectResult.status === 'rejected') {
        const unavailable = projectUnavailable(projectResult.reason);
        if (unavailable) {
          setState({ status: 'unavailable', message: unavailable, failure: listReadError('project', projectResult.reason).failure });
          return;
        }
      }
      if (branchesResult.status === 'rejected') {
        const cause = branchesResult.reason;
        const error = listReadError('branches', cause);
        if (branchReadDenied(error)) {
          setState({ ...error, status: 'unavailable' });
          return;
        }
        setState((prev) => {
          // 静默保留的前提是当前项目确有可用快照。首屏请求结束后必须退出骨架。
          if (prev.status !== 'ok' || prev.project.id !== projectId) return error;
          if (cause instanceof ApiError && cause.transient) return prev;
          return applyBranchListAction(prev, {
            type: 'refreshFailed',
            message: `${error.message}已保留上次可用内容。`,
          }).state;
        });
        return;
      }
      const branchesRes = branchesResult.value;
      const project = projectResult.status === 'fulfilled'
        ? projectResult.value
        : fallbackProjectSummary(projectId);
      const projectWarning = projectResult.status === 'rejected'
        ? `${listReadError('project', projectResult.reason).message}仍可查看分支列表。`
        : undefined;
      // A rolling upgrade can serve the previous API to a newer client.
      let preview = project.branchPreview;
      if (!preview) {
        const [mode, address] = await Promise.allSettled([
          apiRequest<PreviewModeResponse>(`/api/projects/${encodeURIComponent(projectId)}/preview-mode`),
          apiRequest<CdsConfigResponse>('/api/config?view=preview-address'),
        ]);
        if (version !== refreshVersion.current) return;
        preview = { mode: mode.status === 'fulfilled' ? mode.value.mode : 'multi',
          address: address.status === 'fulfilled' ? address.value : {} };
      }
      const { mode: previewMode, address: config } = preview;
      let needsEmptyRecheck = false;
      pendingSnapshots.current.delete(snapshot);
      setState((prev) => {
        if (prev.status !== 'ok' && projectResult.status === 'rejected' && branchesRes.branches.length === 0) {
          return listReadError('project', projectResult.reason);
        }
        const base: OkLoadState = prev.status === 'ok'
          ? prev
          : {
            status: 'ok',
            project,
            branches: [],
            lastKnownGoodBranches: [],
            previewMode, config,
            buildProfiles: [],
            buildProfilesLoaded: false,
            infraServices: [],
            capacity: branchesRes.capacity,
            projectWarning,
            hasSchemafulInfra: false,
          };
        const applied = applyBranchListAction(base, {
          type: 'authoritativeLoaded',
          branches: branchesRes.branches || [],
          source: '分支列表刷新',
          projectBranchCount: project.branchCount,
          warning: projectWarning,
        }, snapshot);
        needsEmptyRecheck = needsEmptyRecheck || applied.needsEmptyRecheck;
        return {
          ...applied.state,
          project,
          previewMode, config,
          infraRequest: { version, url: infraUrl },
          capacity: branchesRes.capacity,
          projectWarning: applied.state.projectWarning || projectWarning,
        };
      });
      if (needsEmptyRecheck) void confirmEmptyBranchList('分支列表刷新');
      if (initial) window.setTimeout(() => {
        if (!initial.signal.aborted) void refreshLiveBranches(initial.signal);
      }, 0);
      // Neither diagnostic source controls first paint or completion of a
      // user action. Keep them independent, including on subsequent refreshes.
      const supplement = new AbortController();
      supplementalRead.current = supplement;
      void apiRequest<{ profiles: BuildProfileSummary[] }>(profilesUrl, { signal: supplement.signal }).then(result => {
        if (version !== refreshVersion.current) return;
        if (!Array.isArray(result.profiles)) throw new Error('构建配置返回格式异常');
        setState(previous => previous.status !== 'ok' ? previous : {
          ...previous, buildProfiles: result.profiles, buildProfilesLoaded: true,
        });
      }).catch(() => {
        if (version !== refreshVersion.current) return;
        setState(previous => previous.status !== 'ok' ? previous : {
          ...previous, buildProfilesLoaded: false,
        });
      });
    } catch (err) {
      if (version !== refreshVersion.current) return;
      setState(listReadError('branches', err));
    } finally {
      pendingSnapshots.current.delete(snapshot);
    }
  }, [confirmEmptyBranchList, projectId, refreshLiveBranches]);

  const infraRequest = state.status === 'ok' ? state.infraRequest : undefined;
  const readInfrastructure = useCallback((request: NonNullable<OkLoadState['infraRequest']>, signal: AbortSignal) => {
    const { version, url: infraUrl } = request;
    if (authPending || version !== refreshVersion.current) return;
    if (canManageConsole) void apiRequest<{ services: InfraServiceSummary[] }>(infraUrl, { signal }).then(infra => {
      if (signal.aborted || version !== refreshVersion.current) return;
      const infraServices = infra.services || [];
      // 只有 SQL 类型的服务才需要显示 schema.sql 初始化提示。
      const hasSchemafulInfra = infraServices.some(service =>
        /(mysql|mariadb|postgres)/i.test(`${service.dockerImage || ''} ${service.id || ''}`));
      setState((previous) => {
        if (previous.status !== 'ok' || previous.infraRequest !== request) return previous;
        if (!infraServices.length && !previous.infraServices.length && !previous.hasSchemafulInfra) return previous;
        return { ...previous, infraServices, hasSchemafulInfra };
      });
    }).catch(() => { /* Retain the last successful infrastructure snapshot. */ });
  }, [authPending, canManageConsole]);

  useEffect(() => {
    if (!infraRequest) return;
    const controller = new AbortController();
    readInfrastructure(infraRequest, controller.signal);
    return () => controller.abort();
  }, [infraRequest, readInfrastructure]);

  useEffect(() => {
    void refresh(true);
    return () => { refreshVersion.current++; startupRead.current?.abort(); supplementalRead.current?.abort(); };
  }, [refresh]);

  useEffect(() => {
    if (!projectId || (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return;
    if (typeof window.requestIdleCallback !== 'function') return;
    const work = window.requestIdleCallback(warmBranchDrawer);
    return () => window.cancelIdleCallback(work);
  }, [projectId]);

  // 搜索建议独立于主列表。不开选择器就不占 Git 执行槽。
  const remote = useRemoteBranches(projectId, branchSearchOpen && state.status === 'ok');

  const refreshSlowHttp = useCallback(async () => {
    setSlowHttpState((current) => current.status === 'ok' ? current : { status: 'loading' });
    try {
      const data = await apiRequest<PerfOverviewResponse>('/api/perf/overview?sample=1000&top=8', {
        headers: { 'X-CDS-Poll': 'true' },
      });
      setSlowHttpState({ status: 'ok', data });
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setSlowHttpState({ status: 'error', message });
    }
  }, []);

  // 运维抽屉打开时刷新「慢接口」数据（cluster/executor/host-stats 已由
  // MonitoringDialog 内部 useMonitoringData 自取，不在此重复轮询 —— Bugbot Low）。
  useEffect(() => {
    if (!opsDrawerOpen) return;
    void refreshSlowHttp();
    const timer = window.setInterval(() => {
      void refreshSlowHttp();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [opsDrawerOpen, refreshSlowHttp]);

  // 一次性拉所有项目列表给 Crumb 上的项目切换 dropdown 用。
  // 失败静默降级到"无 dropdown,但 Crumb 项目名仍能跳 /project-list"。
  useEffect(() => {
    let cancelled = false;
    void apiRequest<{ projects: ProjectSummary[] }>('/api/projects?view=branch-switcher')
      .then((res) => {
        if (cancelled) return;
        setAllProjects(res.projects || []);
      })
      .catch(() => { /* 静默降级 */ });
    return () => { cancelled = true; };
  }, []);

  /*
   * Detect TODO placeholders in project env vars after a cds-compose
   * import. Without this, the user has no signal that the imported
   * compose left TENCENT_COS_BUCKET / JWT_SECRET / AI_ACCESS_KEY etc.
   * unfilled — they would only find out when a deploy fails. Pull the
   * env map once on mount + when state refreshes.
   */
  // Phase 9.6 — 缺失必填 env 检测(独立于 TODO 占位符模式)
  const [missingRequiredKeys, setMissingRequiredKeys] = useState<string[]>([]);
  useEffect(() => {
    if (!projectId || !canManageConsole || state.status !== 'ok') return;
    let cancelled = false;
    void apiRequest<{
      env: Record<string, string>;
      envMeta?: Record<string, { kind: string; hint?: string }>;
      missingRequiredEnvKeys?: string[];
    }>(`/api/env?scope=${encodeURIComponent(projectId)}`)
      .then((res) => {
        if (cancelled) return;
        const todoRe = /^\s*(TODO|请填写|placeholder|<.+>|FILL[ _-]?ME|change[ _-]?me)/i;
        const pending = Object.entries(res.env || {})
          .filter(([, value]) => typeof value === 'string' && todoRe.test(value))
          .map(([key]) => key);
        setPendingEnvKeys(pending);
        // Phase 9.6 — 后端直接告诉我们哪些 required 没填
        setMissingRequiredKeys(res.missingRequiredEnvKeys || []);
      })
      .catch(() => {
        if (cancelled) return;
        setPendingEnvKeys([]);
        setMissingRequiredKeys([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, state.status, canManageConsole]);

  useEffect(() => {
    if (!projectNoticesAvailable || !projectId || !noticeProject) return;
    if (missingRequiredKeys.length === 0) return;
    const keys = [...missingRequiredKeys].sort();
    window.dispatchEvent(new CustomEvent('cds:notice:upsert', {
      detail: {
        id: `branch:${projectId}:missing-required:${keys.join(',')}`,
        title: '必填环境变量缺失',
        body: `${keys.length} 个必填项还没填：${keys.slice(0, 6).join(', ')}${keys.length > 6 ? ` 等 ${keys.length} 项` : ''}。deploy 会被阻止，先去项目设置补齐。`,
        tone: 'danger',
        href: projectEnvSettingsHref(projectId),
        actionLabel: '立刻填写',
        source: 'env',
        projectId,
        projectName: displayName(noticeProject),
        projectSlug: noticeProject.slug,
      },
    }));
  }, [missingRequiredKeys, noticeProject, projectId, projectNoticesAvailable]);

  useEffect(() => {
    if (!projectNoticesAvailable || !projectId || !noticeProject) return;
    // 项目元信息走了 fallback(project 404/暂不可读)时不发站内信:此时 projectId
    // 可能指向已删除的项目,发出去的通知会携带死链接,用户点开即 404
    // (2026-07-21 用户实例:通知里的项目 id 已被删除重建)。
    if (pendingEnvKeys.length === 0) return;
    const keys = [...pendingEnvKeys].sort();
    window.dispatchEvent(new CustomEvent('cds:notice:upsert', {
      detail: {
        id: `branch:${projectId}:pending-env:${keys.join(',')}`,
        title: '项目环境变量待补全',
        body: `${keys.length} 个变量仍是 TODO 占位：${keys.slice(0, 5).join(' · ')}${keys.length > 5 ? ` 等 ${keys.length} 项` : ''}。先填好再部署。`,
        tone: 'warning',
        href: projectEnvSettingsHref(projectId),
        actionLabel: '前往填写',
        source: 'env',
        projectId,
        projectName: displayName(noticeProject),
        projectSlug: noticeProject.slug,
      },
    }));
  }, [noticeProject, pendingEnvKeys, projectId, projectNoticesAvailable]);

  useEffect(() => {
    if (state.status !== 'ok' || !projectId || !state.hasSchemafulInfra) return;
    // 同上:项目元信息 fallback 时不发,避免为已不可解析的项目新造死链通知。
    if (state.projectWarning) return;
    window.dispatchEvent(new CustomEvent('cds:notice:upsert', {
      detail: {
        id: `branch:${projectId}:schema-init`,
        title: '数据库初始化建议',
        body: '检测到 mysql / postgres 类基础设施。CDS 会先扫描 Prisma、Django、Alembic、schema.sql 等初始化信号并给出推荐方式；手动导入 SQL 仅作为兜底。',
        tone: 'info',
        href: projectEnvSettingsHref(projectId),
        actionLabel: '查看推荐方式',
        source: 'schema',
        projectId,
        projectName: displayName(state.project),
        projectSlug: state.project.slug,
      },
    }));
  }, [projectId, state]);

  // SSE 连接状态只用于故障兜底。在线状态不再渲染绿点,避免无意义状态噪音。
  const [streamState, setStreamState] = useState<'online' | 'offline' | 'recovering' | 'resuming'>('online');
  const [streamGeneration, setStreamGeneration] = useState(0);
  const streamFailures = useRef(0);
  // HTTP/1.1 的两个分支页开六路 SSE 会耗尽同源连接，连详情 GET 都发不出去。
  // 仅在此协议协商合流。老服务首帧未确认时恢复原有独立活动流。
  const [http1] = useState(() => typeof performance !== 'undefined'
    && (performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined)
      ?.nextHopProtocol?.startsWith('http/1.') === true);
  const combineActivity = http1 && canManageConsole && Boolean(projectId);
  const [separateActivity, setSeparateActivity] = useState(false);
  // 三个可见窗口各占一条连接。切入后台只暂停分支与活动，
  // 保留全局通知；重新可见后由服务端回放活动，分支终态必须另读权威列表。
  const [hidden, setHidden] = useState(() => http1 && document.hidden);
  const pauseStream = combineActivity && hidden;
  useEffect(() => {
    if (!http1) return;
    const sync = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => document.removeEventListener('visibilitychange', sync);
  }, [http1]);
  const acceptActivity = useCallback((event: ActivityEvent | null) => {
    if (!event?.id || !event.path) return;
    setActivityEvents(current => {
      const previous = current.find(item => item.id === event.id);
      if (previous?.ts === event.ts) return current;
      return [event, ...current.filter(item => item.id !== event.id)].slice(0, 30);
    });
  }, []);
  // 补读只能合并到已有列表。首屏未成功时抢读既不能恢复列表，还会与首屏争用连接和重复重试。
  const hasSnapshot = state.status === 'ok' && state.project.id === projectId;
  useEffect(() => {
    if (pauseStream || !hasSnapshot || streamState === 'online' || streamState === 'resuming') return;
    // 断线补读会立即读一轮，取消仍在排队的首屏补读。
    startupRead.current?.abort();
    let controller: AbortController | undefined;
    const sync = async () => {
      // 上一轮仍未返回就取消，避免补读本身长挂，或旧响应盖掉重连后的权威列表。
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      // SSE 的 snapshot 仅是重连信号。重连后绕过短缓存，补全断线期间的终态。
      const ok = await refreshLiveBranches(signal, streamState === 'recovering');
      if (ok && !signal.aborted && streamState === 'recovering') {
        setStreamState(current => current === 'recovering' ? 'online' : current);
      }
    };
    void sync();
    const timer = window.setInterval(() => { void sync(); }, 15_000);
    return () => { controller?.abort(); window.clearInterval(timer); };
  }, [pauseStream, hasSnapshot, streamState, refreshLiveBranches]);
  /*
   * 卡片生命周期动效(2026-06-23 用户反馈「webhook 回收分支没有动效」):
   *   - 新分支(branch.created)→ enteringIds → 卡片淡入长出来
   *   - 分支回收(branch.removed,GitHub 删分支链路)→ 两段式:先标记 leavingIds
   *     播淡出收起动画,~360ms 动画结束后才真正从列表 filter 掉,避免「瞬间消失」。
   * 用 ref 存计时器以便 projectId 切换 / 卸载时清理,防止泄漏 + 重复触发。
   */
  const [enteringIds, setEnteringIds] = useState<Set<string>>(() => new Set());
  const [leavingIds, setLeavingIds] = useState<Set<string>>(() => new Set());
  const cardPhaseTimersRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    if (!projectId) return;
    if (pauseStream) {
      // 首屏补读可能尚未发出或仍在等待。旧结果不能覆盖回前台后的新快照。
      startupRead.current?.abort();
      setSeparateActivity(false);
      setStreamState('resuming');
      return;
    }
    const query = combineActivity ? '&activity=1&consoleEvents=1' : '';
    const path = `/api/branches/stream?project=${encodeURIComponent(projectId)}&snapshot=hint${query}`;
    const diagnostics = observeExperienceStream(combineActivity ? apiUrl(path) : path);
    const source = new EventSource(diagnostics.url);
    let activityConfirmed = false;
    let releaseConsole: (() => void) | undefined;
    if (combineActivity) source.addEventListener('activity', event => {
      if (activityConfirmed) acceptActivity(parseSseJson<ActivityEvent>(event));
    });
    let retry: number | undefined;
    const handleFailure = () => {
      if (retry !== undefined) return;
      deadline.stop();
      diagnostics.error();
      setStreamState('offline');
      releaseConsole?.();
      setSeparateActivity(false);
      // 阻断浏览器原生 3s 重试。失联期间保留权威快照补读，收到正常首帧后才结束补读。
      source.close();
      retry = window.setTimeout(() => setStreamGeneration(value => value + 1),
        reconnectDelayMs(++streamFailures.current));
    };
    const deadline = watchStreamDeadline(handleFailure);
    source.onopen = diagnostics.open;
    source.onerror = handleFailure;
    const applySseAction = (action: BranchListAction<BranchSummary>) => {
      for (const pending of pendingSnapshots.current) pending.accept(action);
      let needsEmptyRecheck = false;
      setState((current) => {
        if (current.status !== 'ok') return current;
        const applied = applyBranchListAction(current, action);
        needsEmptyRecheck = needsEmptyRecheck || applied.needsEmptyRecheck;
        return applied.state;
      });
      if (needsEmptyRecheck) void confirmEmptyBranchList(action.type === 'sseSnapshot' ? action.source : '实时事件');
    };
    source.addEventListener('snapshot', (ev) => {
      const data = diagnostics.frame((ev as MessageEvent).data, () => parseSseJson<BranchSnapshotFrame>(ev));
      if (!data) {
        applySseAction({ type: 'sseMalformed', source: '实时快照' });
        return;
      }
      const empty = branchSnapshotEmpty(data, projectId);
      if (empty === undefined) return;
      deadline.stop();
      streamFailures.current = 0;
      activityConfirmed = combineActivity && data.activity === true;
      if (activityConfirmed) releaseConsole ??= followBranchConsole(source, handleFailure);
      setSeparateActivity(combineActivity && !activityConfirmed);
      setStreamState(current => current === 'offline' || current === 'resuming' ? 'recovering' : current);
      if (empty) applySseAction({ type: 'sseSnapshot', empty, source: '实时快照' });
    });
    source.addEventListener('branch.created', (ev) => {
      const data = parseSseJson<{ branch?: BranchSummary }>(ev);
      if (!data) {
        applySseAction({ type: 'sseMalformed', source: 'branch.created' });
        return;
      }
      if (!data.branch || data.branch.projectId !== projectId) return;
      applySseAction({ type: 'sseBranchUpsert', branch: data.branch, projectId });
      // 新分支淡入动画:仅对 branch.created 触发(快照/branch.updated 不触发,
      // 否则首屏全量卡片会一起闪)。播 ~480ms 后摘掉 entering 标记。
      const newId = data.branch.id;
      // 互斥(Codex P2):若同一 id 正处于 leaving(回收动画 + 360ms 延迟移除中)
      // 时分支被重建/重新 push,必须先取消 pending 的 leave 定时器 + 清掉 leaving
      // 标记,否则旧 leave 定时器会把刚 upsert 进来的卡片误删,直到下次刷新/SSE 修复。
      const staleLeaveKey = `leave:${newId}`;
      const staleLeave = cardPhaseTimersRef.current.get(staleLeaveKey);
      if (staleLeave) {
        window.clearTimeout(staleLeave);
        cardPhaseTimersRef.current.delete(staleLeaveKey);
      }
      setLeavingIds((prev) => { if (!prev.has(newId)) return prev; const next = new Set(prev); next.delete(newId); return next; });
      const enterKey = `enter:${newId}`;
      const prevEnter = cardPhaseTimersRef.current.get(enterKey);
      if (prevEnter) window.clearTimeout(prevEnter);
      setEnteringIds((prev) => { const next = new Set(prev); next.add(newId); return next; });
      cardPhaseTimersRef.current.set(enterKey, window.setTimeout(() => {
        cardPhaseTimersRef.current.delete(enterKey);
        setEnteringIds((prev) => { const next = new Set(prev); next.delete(newId); return next; });
      }, 480));
    });
    source.addEventListener('branch.updated', (ev) => {
      const data = parseSseJson<{ branch?: BranchSummary; projectId?: string; stateFlushFailed?: boolean }>(ev);
      if (!data) {
        applySseAction({ type: 'sseMalformed', source: 'branch.updated' });
        return;
      }
      if (!data.branch || data.branch.projectId !== projectId) return;
      applySseAction({
        type: 'sseBranchUpsert',
        // 显式写 true / false：列表按字段合并，只写 true 会让标记在后续事件里一直残留，
        // 之后每次成功部署都被压掉「部署成功」（Codex P2，PR #1646）。
        branch: { ...data.branch, stateFlushFailed: Boolean(data.stateFlushFailed) },
        projectId,
      });
    });
    source.addEventListener('branch.status', (ev) => {
      const data = parseSseJson<{
        branchId?: string;
        projectId?: string;
        status?: BranchSummary['status'];
        branch?: BranchSummary;
      }>(ev);
      if (!data) {
        applySseAction({ type: 'sseMalformed', source: 'branch.status' });
        return;
      }
      if (!data.branchId || !data.status) return;
      const eventProjectId = data.branch?.projectId || data.projectId;
      if (eventProjectId !== projectId) return;
      if (data.branch) {
        applySseAction({
          type: 'sseBranchUpsert',
          branch: { ...data.branch, status: data.status, stateFlushFailed: false },
          projectId,
        });
        return;
      }
      applySseAction({
        type: 'sseBranchPatch',
        branchId: data.branchId,
        projectId,
        patch: { status: data.status } as Partial<BranchSummary>,
      });
    });
    source.addEventListener('branch.removed', (ev) => {
      const data = parseSseJson<{ branchId?: string; projectId?: string }>(ev);
      if (!data) {
        applySseAction({ type: 'sseMalformed', source: 'branch.removed' });
        return;
      }
      if (!data.branchId) return;
      if (data.projectId !== projectId) return;
      // 两段式回收:先标记 leaving 播淡出收起动画,动画结束再真正移除。
      const removedId = data.branchId;
      // 互斥:取消可能 pending 的 enter 定时器 + 清 entering 标记,避免同一 id
      // 既 entering 又 leaving(回收优先)。
      const staleEnterKey = `enter:${removedId}`;
      const staleEnter = cardPhaseTimersRef.current.get(staleEnterKey);
      if (staleEnter) {
        window.clearTimeout(staleEnter);
        cardPhaseTimersRef.current.delete(staleEnterKey);
      }
      setEnteringIds((prev) => { if (!prev.has(removedId)) return prev; const next = new Set(prev); next.delete(removedId); return next; });
      const leaveKey = `leave:${removedId}`;
      const prevLeave = cardPhaseTimersRef.current.get(leaveKey);
      if (prevLeave) window.clearTimeout(prevLeave);
      setLeavingIds((prev) => { const next = new Set(prev); next.add(removedId); return next; });
      cardPhaseTimersRef.current.set(leaveKey, window.setTimeout(() => {
        cardPhaseTimersRef.current.delete(leaveKey);
        applySseAction({ type: 'sseBranchRemove', branchId: removedId, projectId });
        setLeavingIds((prev) => { const next = new Set(prev); next.delete(removedId); return next; });
      }, 360));
    });
    return () => {
      deadline.stop();
      window.clearTimeout(retry);
      releaseConsole?.();
      diagnostics.stop();
      source.close();
      // 切项目 / 卸载:清掉所有未触发的动效计时器,避免泄漏 + 对旧项目的延迟移除。
      // 但 leave 计时器被清前必须先把「回收」收尾(真正从列表移除),否则一个已被
      // branch.removed 处理的分支会因为 pending remove 被丢弃,而以「正常卡片」残留
      // 在旧列表数据里,直到下次刷新完成(Cursor Bugbot Medium)。enter 计时器直接清
      // 即可——entering 分支本就该留下,只是少播一次入场动画。
      for (const [key, timer] of cardPhaseTimersRef.current.entries()) {
        window.clearTimeout(timer);
        if (key.startsWith('leave:')) {
          applySseAction({ type: 'sseBranchRemove', branchId: key.slice('leave:'.length), projectId });
        }
      }
      cardPhaseTimersRef.current.clear();
      // 计时器被清后,完成回调不会再跑 → 必须把 entering/leaving 标记一并清空,
      // 否则某个 id 残留在集合里,下次进同项目时卡片会带着错误 phase class
      // 渲染(且永远不会被移除,因为对应的延迟 remove 定时器已被清掉)。
      setEnteringIds((prev) => (prev.size ? new Set() : prev));
      setLeavingIds((prev) => (prev.size ? new Set() : prev));
    };
  }, [confirmEmptyBranchList, projectId, streamGeneration, combineActivity, pauseStream, acceptActivity]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(''), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (pauseStream || (combineActivity && !separateActivity)) return;
    if (!canManageConsole) return;
    const diagnostics = observeExperienceStream(apiUrl('/api/activity-stream'));
    const source = new EventSource(diagnostics.url);
    source.onopen = diagnostics.open;
    source.onmessage = event => acceptActivity(diagnostics.frame(event.data, () => parseSseJson<ActivityEvent>(event)));
    source.onerror = () => {
      diagnostics.error();
      // 2026-05-28 之前注释说 "let browser retry",但 Cloudflare 偶发 400 时
      // 浏览器每 3s 重试会产生 400 风暴。改为单次 close 阻断,真断了由其他
      // 拉取路径兜底(host-stats setInterval 还在跑)。
      try { source.close(); } catch { /* tolerate */ }
    };
    return () => { diagnostics.stop(); source.close(); };
  }, [canManageConsole, combineActivity, separateActivity, pauseStream, acceptActivity]);

  const allBranches = state.status === 'ok' ? state.branches : [];
  const archivedCount = allBranches.filter(branch => branch.archive).length;
  const branches = useMemo(() => allBranches.filter(branch => showArchived ? Boolean(branch.archive) : !branch.archive), [allBranches, showArchived]);
  const trackedByName = useMemo(() => new Map(branches.map((branch) => [branch.branch, branch])), [branches]);
  const selectedBranches = useMemo(
    () => branches.filter((branch) => selectedBranchIds.includes(branch.id)),
    [branches, selectedBranchIds],
  );
  // 项目构建配置 id：认「僵尸服务」（配置已删、条目还留在分支上）的依据；没取到就是 null，判据不过滤。
  const loadedProfiles = state.status === 'ok' && state.buildProfilesLoaded ? state.buildProfiles : null;
  const projectProfileIds = useMemo(
    () => loadedProfiles ? new Set(loadedProfiles.map((profile) => profile.id)) : null,
    [loadedProfiles],
  );
  const failedDeployTargets = useMemo<FailedDeployTarget[]>(() => {
    const targets: FailedDeployTarget[] = [];
    for (const branch of branches) {
      if (branch.archive) continue;
      if (!branchHasDeployFailure(branch, projectProfileIds)) continue;
      const failedServices = failedLiveServices(branch, projectProfileIds);
      if (failedServices.length > 0) {
        for (const service of failedServices) {
          targets.push({
            branch,
            profileId: service.profileId,
            label: `${branch.branch} / ${service.profileId}`,
          });
        }
        continue;
      }
      // 分支级 error 但没有哪个服务单独报错：整分支重部署。
      targets.push({
        branch,
        label: `${branch.branch} / 全部分支服务`,
      });
    }
    return targets;
  }, [branches, projectProfileIds]);
  const damagedContainerCount = useMemo(() => branches.reduce((count, branch) => (
    count + Object.values(branch.services || {}).filter((service) => (
      Boolean(service.containerName)
      && service.status !== 'running'
      && service.status !== 'building'
      && service.status !== 'starting'
      && service.status !== 'restarting'
    )).length
  ), 0), [branches]);
  const baseSortedBranches = useMemo(
    () => sortBranchList(branches, activeTagFilter, projectProfileIds),
    [branches, activeTagFilter, projectProfileIds],
  );
  const idleOver12hBranches = useMemo(
    () => branches.filter((b) => isBranchIdleOver12h(b)),
    [branches],
  );
  const effectiveGridFilterQuery = useMemo(
    () => gridFilterQuery.trim().toLowerCase(),
    [gridFilterQuery],
  );
  const sortedBranches = useMemo(() => {
    const q = effectiveGridFilterQuery;
    return baseSortedBranches.filter((branch) => {
      if (statusFilter !== 'all') {
        if (statusFilter === 'favorite') {
          if (!branch.isFavorite) return false;
        } else if (statusFilter === 'idle12h') {
          if (!isBranchIdleOver12h(branch)) return false;
        } else {
          const single = summarizeBranchStates([branch], actions, projectProfileIds);
          if (statusFilter === 'error' && single.errored === 0) return false;
          if (statusFilter === 'building' && single.building === 0) return false;
          if (statusFilter === 'queued' && single.queued === 0) return false;
          if (statusFilter === 'running' && single.running === 0) return false;
          if (statusFilter === 'dormant' && single.dormant === 0) return false;
        }
      }
      if (!q) return true;
      const ports = Object.values(branch.services || {})
        .map((svc) => (svc.hostPort ? `:${svc.hostPort} ${svc.hostPort} ${svc.profileId}` : svc.profileId))
        .join(' ');
      const prText = branch.githubPrNumber ? `#${branch.githubPrNumber} pr${branch.githubPrNumber}` : '';
      const haystack = [
        branch.branch,
        branch.id,
        branch.commitSha || '',
        branch.runningCommitSha || '',
        branch.targetCommitSha || '',
        branch.subject || '',
        branch.builder?.name || '',
        branch.builder?.login || '',
        branch.githubSenderLogin || '',
        prText,
        ports,
        ...(branch.tags || []).map((t) => `#${t} ${t}`),
      ].join(' ').toLowerCase();
      return haystack.includes(q);
    });
  }, [actions, baseSortedBranches, effectiveGridFilterQuery, projectProfileIds, statusFilter]);
  const sortedBranchIdsRef = useRef<Set<string>>(new Set());
  sortedBranchIdsRef.current = new Set(sortedBranches.map((branch) => branch.id));
  useEffect(() => {
    if (!masterRailOpen) return;
    if (gridFilterQuery.trim().length > 0 && sortedBranches.length === 0) {
      setBranchSearchOpen(true);
    }
  }, [gridFilterQuery, masterRailOpen, sortedBranches.length]);
  const selectedBranchIdSet = useMemo(() => new Set(selectedBranchIds), [selectedBranchIds]);
  const toggleSelectBranchId = useCallback((branchId: string) => {
    setSelectedBranchIds((current) => (
      current.includes(branchId) ? current.filter((id) => id !== branchId) : [...current, branchId]
    ));
  }, []);
  // 所有已存在的标签集合(去重 + 排序),用于过滤 chip 自动消失等逻辑
  const allTags = useMemo(() => {
    const set = new Set<string>();
    branches.forEach((b) => (b.tags || []).forEach((t) => set.add(t)));
    return Array.from(set).sort();
  }, [branches]);
  const resourceConfig = state.status === 'ok' ? state : null;
  const resourcesFor = useMemo(
    () => resourceConfig && createBranchResourceLookup(resourceConfig),
    [resourceConfig?.buildProfiles, resourceConfig?.infraServices, resourceConfig?.config, resourceConfig?.previewMode],
  );
  const branchResourcesById = useMemo(() => {
    const map = new Map<string, BranchResourceCard[]>();
    if (resourcesFor) for (const branch of allBranches) map.set(branch.id, resourcesFor(branch));
    return map;
  }, [allBranches, resourcesFor]);
  const databaseDirectoryEntries = useMemo(() => branches.flatMap((branch) =>
    (branchResourcesById.get(branch.id) || []).filter((resource) => resource.kind === 'database')
      .map((resource) => ({ branchId: branch.id, branchName: branch.branch, resource }))), [branches, branchResourcesById]);
  const aiActivityByBranch = useMemo(() => indexBranchActivity(activityEvents), [activityEvents]);
  /* 网格上方的一句话汇总 + 共享基础设施 + 构建槽（2026-09-29）：先给结论，再给明细。
     分类走卡片页脚同一个判定源 branchCardPhase，两处不会各说各的。 */
  const activeBranches = useMemo(
    () => sortedBranches.filter((branch) => !isDormantBranch(branch, actions[branch.id])),
    [sortedBranches, actions],
  );
  const dormantBranches = useMemo(
    () => sortedBranches.filter((branch) => isDormantBranch(branch, actions[branch.id])),
    [sortedBranches, actions],
  );
  // 定位卡片（搜索下拉 / cds:focus-branch）要知道目标是不是在「已停止」分组里：
  // 分组收起时那张卡根本没渲染，得先展开（Codex P2，PR #1646）。
  // 从未经标签筛选的全部分支算：定位会先清掉标签筛选，被筛掉的停止分支也要认得出来（Codex P2）。
  const dormantIdsRef = useRef<Set<string>>(new Set());
  dormantIdsRef.current = new Set(branches.filter((branch) => isDormantBranch(branch, actions[branch.id])).map((branch) => branch.id));
  /* 「按分组」视图的分区：归组判定只走 lib/branchGroups（钉入 > 规则按组序 > 未归组）。 */
  const groupList = useMemo(() => branchGroups?.groups ?? [], [branchGroups]);
  const groupedView = viewMode === 'groups' && groupList.length > 0;
  // 普通账号和父实例镜像项目均只读：移组、拖拽、编辑、新建共用这一判据。
  const groupsReadOnly = !canManageConsole || Boolean(branchGroups?.readOnly);
  const groupsEditable = groupedView && !groupsReadOnly;
  const groupedBranches = useMemo(() => groupBranches(groupList, sortedBranches), [groupList, sortedBranches]);
  const automaticSections = useMemo(() => automaticView ? groupBranchesByView(selectedView, sortedBranches) : [], [automaticView, selectedView, sortedBranches]);
  // 当前每个分支归哪组、怎么归进去的；拖放 / 菜单移组前用来判断这次操作会不会真的改变什么
  const groupAssignmentRef = useRef<Map<string, { groupId: string; via: 'pin' | 'rule' }>>(new Map());
  groupAssignmentRef.current = groupedBranches.assignment;
  // 钉入前先看目标组满没满（每组最多 200 个）：满了就说清楚，不发一个后端必然拒绝的请求（Codex P2，PR #1647）。
  /**
   * 把某个分支钉进某组 / 移出（groupId 为 null）会不会生效，以及不生效的原因。拖动悬停的提示与松手后的
   * 处理共用这一个判断，提示不会承诺一个松手后会被拒绝的结果（Codex P2，PR #1647）。
   * silent：本来就在那里，什么都不用做，也不用提示。
   */
  const pinVerdict = useCallback((branchId: string, groupId: string | null): { ok: true } | { ok: false; reason: string; silent?: boolean } => {
    const current = branchGroupsRef.current?.groups ?? [];
    const pinnedIn = current.find((group) => group.pinnedBranchIds.includes(branchId));
    // 不会改变任何东西的操作不发请求：发了也只是原样替换一次，却推进共享版本号，
    // 可能让别人同时保存的真实修改撞上冲突（Codex P2，PR #1647）。
    if (!groupId && !pinnedIn) {
      // 按规则归进来的分支，取消钉入之后规则会立刻把它认领回去：拖到「未归组」移不出来，说清楚该改哪儿
      const byRule = groupAssignmentRef.current.get(branchId);
      const ruleGroup = byRule?.via === 'rule' ? current.find((group) => group.id === byRule.groupId) : undefined;
      return ruleGroup
        ? { ok: false, reason: `这个分支是按「${ruleGroup.name}」的规则归进来的，拖到「未归组」移不出来；要移出，请编辑「${ruleGroup.name}」的规则` }
        : { ok: false, reason: '已经在未归组', silent: true };
    }
    if (groupId && pinnedIn?.id === groupId) return { ok: false, reason: '已经钉在这一组', silent: true };
    const target = groupId ? current.find((group) => group.id === groupId) : undefined;
    // 钉入前先看目标组满没满（每组最多 200 个）：满了就说清楚，不发一个后端必然拒绝的请求（Codex P2，PR #1647）。
    if (target && !groupAcceptsPin(target, branchId)) {
      return { ok: false, reason: `「${target.name}」已钉入 ${BRANCH_GROUP_LIMITS.pinsPerGroup} 个分支，到上限了；先在编辑里移除几个，或改用规则归组` };
    }
    return { ok: true };
  }, []);
  const pinIntoGroup = useCallback((branchId: string, groupId: string | null) => {
    const verdict = pinVerdict(branchId, groupId);
    if (!verdict.ok) {
      if (!verdict.silent) setGroupsSaveError(verdict.reason);
      return;
    }
    void saveBranchGroups((groups) => pinBranch(groups, branchId, groupId));
  }, [pinVerdict, saveBranchGroups]);
  const moveBranchToGroup = useCallback((branch: BranchSummary, groupId: string | null) => {
    pinIntoGroup(branch.id, groupId);
  }, [pinIntoGroup]);
  const groupMenu = useMemo<BranchGroupMenu | undefined>(() => (
    groupsEditable
      ? { options: groupList.map((group) => ({ id: group.id, name: group.name, pinnedFull: group.pinnedBranchIds.length >= BRANCH_GROUP_LIMITS.pinsPerGroup, pinnedIds: group.pinnedBranchIds })), onMove: moveBranchToGroup }
      : undefined
  ), [groupsEditable, groupList, moveBranchToGroup]);
  const groupNameById = useMemo(() => new Map(groupList.map((group) => [group.id, group.name])), [groupList]);
  // 定位卡片时（搜索下拉 / cds:focus-branch），分组视图里目标可能在收起的组、或组内收起的「已停止」行里，
  // 卡片根本没渲染——先把它所在的组与那一行展开（只临时展开，不改写收起记忆）。
  const revealInGroupsRef = useRef<(branchId: string) => void>(() => undefined);
  revealInGroupsRef.current = (branchId: string) => {
    if (!groupedView && !automaticView) return;
    // 搜索会清除标签筛选；从全部分支找身份，才能展开原先被筛掉的目标。
    const target = branches.find((branch) => branch.id === branchId);
    const sectionId = automaticView && target
      ? branchViewGroups(selectedView, target)[0].id
      : target ? assignBranchToGroup(groupList, target)?.groupId ?? '__ungrouped__' : '__ungrouped__';
    setCollapsedGroups((current) => {
      if (!current.has(sectionId)) return current;
      const next = new Set(current);
      next.delete(sectionId);
      return next;
    });
    if (dormantIdsRef.current.has(branchId)) {
      setExpandedDormantGroups((current) => (current.has(sectionId) ? current : new Set(current).add(sectionId)));
    }
  };
  const allBranchTags = useMemo(
    () => Array.from(new Set(branches.flatMap((branch) => branch.tags || []))).sort((a, b) => a.localeCompare(b)),
    [branches],
  );
  const openNewGroupEditor = useCallback(() => {
    if (groupsReadOnly) return;
    // 一个项目最多 30 个分组：到上限就不打开新建编辑器（入口也已置灰，这里兜底，Codex P2，PR #1647）。
    if ((branchGroupsRef.current?.groups.length ?? 0) >= BRANCH_GROUP_LIMITS.groups) {
      setGroupsSaveError(`一个项目最多 ${BRANCH_GROUP_LIMITS.groups} 个分组，已到上限；先删掉不用的分组再新建`);
      return;
    }
    setGroupsSaveError('');
    setGroupEditor({
      // 默认取第一个还没被用过的颜色（灰留给未归组的观感，排最后）
      group: {
        id: newBranchGroupId(),
        name: '',
        color: BRANCH_GROUP_COLORS.find((color) => !(branchGroupsRef.current?.groups ?? []).some((group) => group.color === color)) ?? 'orange',
        rules: [{ kind: 'prefix', value: '' }],
        pinnedBranchIds: [],
      },
      isNew: true,
    });
  }, [groupsReadOnly]);
  /*
   * 拖拽：卡片拖进组 = 手动钉入（优先于规则）；拖进「未归组」= 取消钉入；
   * 组头把手拖到另一组上 = 调顺序（靠上的组优先认领规则命中的分支）。
   * 用两个 MIME 区分拖的是卡还是组；键盘与触屏走卡片菜单「移到分组」。
   */
  const BRANCH_DRAG_TYPE = 'application/x-cds-branch';
  const GROUP_DRAG_TYPE = 'application/x-cds-branch-group';
  const onGroupAreaDragStart = useCallback((event: React.DragEvent<HTMLElement>) => {
    const card = (event.target as HTMLElement).closest?.('[data-branch-card-id]') as HTMLElement | null;
    const branchId = card?.getAttribute('data-branch-card-id');
    if (!card || !branchId) return;
    event.dataTransfer.setData(BRANCH_DRAG_TYPE, branchId);
    event.dataTransfer.effectAllowed = 'move';
    draggingBranchIdRef.current = branchId;
    // 被拎起的卡：原位变淡加虚线框（「从这里拿走了」），拖影是一张略倾斜、带主色边框与投影的副本。
    card.setAttribute('data-dragging', 'true');
    const ghost = card.cloneNode(true) as HTMLElement;
    ghost.classList.add('cds-branch-drag-ghost');
    ghost.style.width = `${card.getBoundingClientRect().width}px`;
    document.body.appendChild(ghost);
    const rect = card.getBoundingClientRect();
    event.dataTransfer.setDragImage(ghost, Math.min(event.clientX - rect.left, rect.width), Math.min(event.clientY - rect.top, rect.height));
    window.setTimeout(() => ghost.remove(), 0);
  }, []);
  const onGroupAreaDragEnd = useCallback((event: React.DragEvent<HTMLElement>) => {
    (event.target as HTMLElement).closest?.('[data-branch-card-id]')?.removeAttribute('data-dragging');
    draggingBranchIdRef.current = null;
    setGroupDropTarget(null);
  }, []);
  const onGroupDragOver = useCallback((event: React.DragEvent<HTMLElement>, targetId: string) => {
    const types = Array.from(event.dataTransfer.types);
    const kind: 'branch' | 'group' | null = types.includes(BRANCH_DRAG_TYPE)
      ? 'branch'
      : types.includes(GROUP_DRAG_TYPE) && targetId !== '__ungrouped__'
        ? 'group'
        : null;
    if (!kind) return;
    // 拖着分支悬停：放下去不会生效就不接受放下，并在组头说清原因（与松手后的判断是同一个）
    const verdict = kind === 'branch' && draggingBranchIdRef.current
      ? pinVerdict(draggingBranchIdRef.current, targetId === '__ungrouped__' ? null : targetId)
      : { ok: true as const };
    const reject = verdict.ok ? undefined : verdict.reason;
    if (verdict.ok) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
    } else {
      event.dataTransfer.dropEffect = 'none';
    }
    setGroupDropTarget((current) => (current?.id === targetId && current.kind === kind && current.reject === reject ? current : { id: targetId, kind, reject }));
  }, [pinVerdict]);
  const onGroupDrop = useCallback((event: React.DragEvent<HTMLElement>, targetId: string) => {
    event.preventDefault();
    setGroupDropTarget(null);
    const branchId = event.dataTransfer.getData(BRANCH_DRAG_TYPE);
    if (branchId) {
      pinIntoGroup(branchId, targetId === '__ungrouped__' ? null : targetId);
      return;
    }
    const fromGroupId = event.dataTransfer.getData(GROUP_DRAG_TYPE) || draggingGroupIdRef.current;
    if (fromGroupId && targetId !== '__ungrouped__' && fromGroupId !== targetId) {
      void saveBranchGroups((groups) => moveGroupOnto(groups, fromGroupId, targetId));
    }
  }, [pinIntoGroup, saveBranchGroups]);
  const branchOverview = useMemo(() => {
    const { parts, queued, slot } = summarizeBranchStates(branches, actions, projectProfileIds);
    const infraById = new Map<string, BranchResourceCard>();
    for (const list of branchResourcesById.values()) {
      for (const resource of list) {
        if (resource.source === 'infra' && !infraById.has(resource.id)) infraById.set(resource.id, resource);
      }
    }
    const sharedInfra = Array.from(infraById.values());
    return { total: branches.length, parts: showArchived ? [] : parts, queued, slot: showArchived ? null : slot, sharedInfra: showArchived ? [] : sharedInfra };
  }, [branches, actions, branchResourcesById, projectProfileIds, showArchived]);
  // 当前过滤的标签已被全部分支删除时,自动清除过滤
  useEffect(() => {
    if (state.status === 'ok' && activeTagFilter && !allTags.includes(activeTagFilter)) {
      setActiveTagFilter(null);
    }
  }, [activeTagFilter, allTags, state.status]);
  const deployments = useMemo<BranchDeploymentItem[]>(() => (
    Object.entries(actions)
      .reduce<BranchDeploymentItem[]>((items, [key, action]) => {
        const branch = branches.find((item) => item.id === key);
        if (!branch) return items;
        items.push({
          key,
          branchId: branch.id,
          branchName: branch.branch,
          commitSha: branch.commitSha,
          kind: action.kind,
          status: action.status,
          message: action.message,
          log: action.log,
          startedAt: action.startedAt,
          finishedAt: action.finishedAt,
          lastStep: action.lastStep,
          phase: action.phase,
          suggestion: action.suggestion,
        });
        return items;
      }, [])
      .sort((left, right) => right.startedAt - left.startedAt)
  ), [actions, branches]);

  /*
   * Service-canvas selection model. The canvas shows a single "selected" branch
   * as the right-side master view. We auto-select the most relevant branch on
   * load (running > favorite > most-recent) and keep the selection valid as
   * branches stream in / out. selectedBranchId is kept for the search
   * dropdown's "pick tracked → navigate to detail" path; the main view
   * itself is now a tile grid, not a single master view.
   */
  useEffect(() => {
    if (branches.length === 0) {
      if (selectedBranchId) setSelectedBranchId(null);
      return;
    }
    if (selectedBranchId && branches.some((branch) => branch.id === selectedBranchId)) return;
    setSelectedBranchId(branches[0].id);
  }, [branches, selectedBranchId]);

  useEffect(() => {
    if (state.status !== 'ok' || selectedBranchIds.length === 0) return;
    const liveIds = new Set(branches.map((branch) => branch.id));
    setSelectedBranchIds((current) => current.filter((id) => liveIds.has(id)));
  }, [branches, selectedBranchIds.length, state.status]);

  const openRunningPreview = useCallback(async (branch: BranchSummary, target?: PreviewTarget): Promise<void> => {
    if (state.status !== 'ok') return;
    if (!canOpenPreview) {
      closePreviewTarget(target || null);
      setToast(MEMBER_PREVIEW_MODE_NOTICE);
      return;
    }
    /*
     * 「打开正在跑的预览」是 `open`，不是 `preview`（Codex P2，核对属实）。
     *
     * `preview` 这个 kind 同时被 deployBranch(openAfterDeploy=true) 用着，那是
     * **真的构建一次再打开**；而这里一行构建都没有，只是拼个 URL 跳过去。失败时
     * （最常见：缺预览域名配置）落一条 finished + error 的 `preview` 记录，总览
     * 的部署柱状图按 kind 一收就把它算成一次构建失败，成功率与「上次构建耗时」
     * 一起被污染。两件事共用一个 kind，本身就是这条缺陷的根。
     */
    setAction(branch.id, createAction('open', '正在打开预览'));
    try {
      let url = '';
      if (state.previewMode === 'port') {
        const result = await apiRequest<PreviewPortResponse>(`/api/branches/${encodeURIComponent(branch.id)}/preview-port`, {
          method: 'POST',
        });
        url = `${window.location.protocol}//${window.location.hostname}:${result.port}`;
      } else if (state.previewMode === 'simple') {
        await apiRequest(`/api/branches/${encodeURIComponent(branch.id)}/set-default`, { method: 'POST' });
        url = simplePreviewUrl(state.config);
      } else {
        url = multiPreviewUrl(branch, state.config);
      }

      if (!url) throw new Error('缺少预览域名配置');
      navigatePreview(target || null, url);
      setAction(branch.id, null);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      closePreviewTarget(target || null);
      setAction(branch.id, finishAction(actionRef.current[branch.id], 'open', message, 'error'));
      setToast(message);
    }
  }, [canOpenPreview, setAction, state]);

  const openRelations = useCallback((branchId: string, expanded: boolean) => {
    const token = rememberRelationReturn({ kind: 'branches', projectId, branchId, activeTagFilter, showArchived, selectedBranchIds, relationExpanded: expanded }, relationActor, location.key, window.history.state?.idx);
    navigate(`/branch-relations/${encodeURIComponent(branchId)}`, { state: token ? { relationReturn: token } : undefined });
  }, [projectId, activeTagFilter, showArchived, selectedBranchIds, relationActor, location.key, navigate]);

  // 首次渲染 React.lazy 即便命中浏览器缓存也会挂起。先取回组件，再同步挂载，
  // 让相机过渡捕获真实抽屉。深链、任务恢复等没有相机过渡的入口仍走 Suspense。
  type LoadedBranchDrawer = Awaited<ReturnType<typeof loadBranchDrawer>>['BranchDetailDrawer'];
  const [readyDrawer, setReadyDrawer] = useState<LoadedBranchDrawer | undefined>(() => cachedBranchDrawerComponent);
  const BranchDetailDrawer = readyDrawer ?? cachedBranchDrawerComponent ?? LazyBranchDetailDrawer;
  const drawerRequest = useRef(0);
  const { open: expandCard, retarget: retargetCard, close: collapseCard } = useCardDrawer();
  const railAnchorRef = useRef<{ branchId: string; beforeTop: number | null; mode: 'open' | 'switch' | 'close' } | null>(null);
  const prevMasterRailOpenRef = useRef(masterRailOpen);
  const prevDrawerBranchIdRef = useRef<string | null>(detailDrawerBranchId);
  useEffect(() => () => { drawerRequest.current++; }, [location.key]);
  const showDrawer = useCallback(async (branchId: string, show: () => void) => {
    beginExperience('branch-detail', branchId);
    const request = ++drawerRequest.current;
    const source = findSurfaceCard(`branch:${branchId}`);
    const beforeTop = source ? source.getBoundingClientRect().top : null;
    const wasOpen = Boolean(detailDrawerBranchIdRef.current);
    const commitShow = () => {
      if (!wasOpen) {
        setDrawerEffectiveWide(readStoredDrawerWide());
      }
      railAnchorRef.current = {
        branchId,
        beforeTop: source?.isConnected ? source.getBoundingClientRect().top : beforeTop,
        mode: wasOpen ? 'switch' : 'open',
      };
      if (dormantIdsRef.current.has(branchId)) setDormantCollapsed(false);
      revealInGroupsRef.current(branchId);
      setBranchSearchOpen(false);
      setSelectedBranchId(branchId);
      setHighlightedBranchId(branchId);
      show();
    };
    if (wasOpen) {
      retargetCard(source ?? `branch:${branchId}`);
      commitShow();
      return;
    }
    const warmComponent = readyDrawer ?? cachedBranchDrawerComponent;
    if (warmComponent) {
      expandCard(source, () => {
        if (request !== drawerRequest.current) return;
        if (!readyDrawer) setReadyDrawer(() => warmComponent);
        commitShow();
      });
      return;
    }
    // 加载失败则交给 lazy 的现有错误边界处理；慢网下不冻结整个视图。
    const module = await loadBranchDrawer().catch(() => null);
    if (request !== drawerRequest.current || (source && !source.isConnected)) return;
    expandCard(source, () => {
      if (request !== drawerRequest.current) return;
      if (module) setReadyDrawer(() => module.BranchDetailDrawer);
      commitShow();
    });
  }, [expandCard, readStoredDrawerWide, retargetCard]);

  useEffect(() => {
    if (!detailDrawerBranchId) return;
    setSelectedBranchId(detailDrawerBranchId);
    setHighlightedBranchId(detailDrawerBranchId);
    if (dormantIdsRef.current.has(detailDrawerBranchId)) setDormantCollapsed(false);
    revealInGroupsRef.current(detailDrawerBranchId);
  }, [detailDrawerBranchId]);

  const closeBranchDetail = useCallback(() => {
    const closingId = detailDrawerBranchIdRef.current;
    const closingCard = closingId ? findSurfaceCard(`branch:${closingId}`) : null;
    if (closingId) {
      retargetCard(closingCard ?? `branch:${closingId}`);
    }
    railAnchorRef.current = closingId
      ? {
          branchId: closingId,
          beforeTop: closingCard ? closingCard.getBoundingClientRect().top : null,
          mode: 'close',
        }
      : null;
    collapseCard(() => {
      if (closingId) {
        if (!sortedBranchIdsRef.current.has(closingId)) {
          setActiveTagFilter(null);
          setStatusFilter('all');
          setGridFilterQuery('');
        }
        if (dormantIdsRef.current.has(closingId)) setDormantCollapsed(false);
        revealInGroupsRef.current(closingId);
        setSelectedBranchId(closingId);
        setHighlightedBranchId(closingId);
        if (highlightPulseTimerRef.current) {
          window.clearTimeout(highlightPulseTimerRef.current);
        }
        setHighlightPulseBranchId(closingId);
        highlightPulseTimerRef.current = window.setTimeout(() => {
          setHighlightPulseBranchId((cur) => (cur === closingId ? null : cur));
          highlightPulseTimerRef.current = null;
        }, 950);
      }
      setBranchSearchOpen(false);
      setDetailDrawerBranchId(null);
      setDetailDrawerResourceFocus(null);
      setDetailDrawerLogFocus(null);
    });
    if (returnBranchId) {
      const next = new URLSearchParams(location.search);
      for (const key of ['branch', 'branchTab', 'configSection']) next.delete(key);
      navigate(`${location.pathname}${next.size ? `?${next}` : ''}${location.hash}`, { replace: true, preventScrollReset: true });
    }
  }, [collapseCard, location.hash, location.pathname, location.search, navigate, retargetCard, returnBranchId]);

  useLayoutEffect(() => {
    const wasRailOpen = prevMasterRailOpenRef.current;
    const prevBranchId = prevDrawerBranchIdRef.current;
    prevMasterRailOpenRef.current = masterRailOpen;
    prevDrawerBranchIdRef.current = detailDrawerBranchId;

    const pending = railAnchorRef.current;
    railAnchorRef.current = null;

    const targetBranchId = detailDrawerBranchId ?? (wasRailOpen && !masterRailOpen ? (pending?.branchId ?? prevBranchId) : null);
    if (!targetBranchId) return undefined;

    const withdrewDrawer = wasRailOpen && !masterRailOpen && !detailDrawerBranchId;
    const enteredRail = !wasRailOpen && masterRailOpen && Boolean(detailDrawerBranchId);
    const layoutChanged = enteredRail || withdrewDrawer;
    const branchSwitched = Boolean(masterRailOpen && detailDrawerBranchId && prevBranchId !== detailDrawerBranchId);
    if (!layoutChanged && !branchSwitched) {
      if (detailDrawerBranchId) {
        retargetCard(findSurfaceCard(`branch:${detailDrawerBranchId}`) ?? `branch:${detailDrawerBranchId}`);
      }
      return undefined;
    }

    let settledDesiredTop: number | null = null;
    const alignTargetCard = (isFollowUpFrame = false): boolean => {
      const card = findSurfaceCard(`branch:${targetBranchId}`);
      if (!card) return false;
      if (detailDrawerBranchId) {
        retargetCard(card);
      }
      const main = card.closest<HTMLElement>('.cds-main');
      if (!main) return true;
      const mainRect = main.getBoundingClientRect();
      if (mainRect.height <= 0) return true;
      const dock = masterRailOpen
        ? main.querySelector<HTMLElement>('[data-testid="master-rail-search-dock"]')
        : null;
      const dockBottom = dock ? dock.getBoundingClientRect().bottom : mainRect.top;
      const safeTop = Math.max(mainRect.top + 16, dockBottom + 16);
      const safeBottom = mainRect.bottom - 14;
      const cardRect = card.getBoundingClientRect();

      if (isFollowUpFrame && settledDesiredTop !== null) {
        const drift = cardRect.top - settledDesiredTop;
        if (Math.abs(drift) > 2 && (cardRect.top < safeTop || cardRect.bottom > safeBottom || Math.abs(drift) > 24)) {
          main.scrollTop += drift;
        }
        return true;
      }

      if (!wasRailOpen && masterRailOpen) {
        // 多列网格收缩为左侧单列长串：若首屏顶部卡片本身仍在安全可视区内且偏移极小，则保留页头不强滚；
        // 否则按点击前的屏幕纵向视觉位置锚定，防止后排卡片因变单列瞬间掉出屏幕底部。
        if (main.scrollTop < 24 && cardRect.top >= safeTop && cardRect.bottom <= safeBottom && (pending?.beforeTop == null || Math.abs(cardRect.top - pending.beforeTop) < 96)) {
          settledDesiredTop = cardRect.top;
          return true;
        }
        const maxTop = Math.max(safeTop, safeBottom - Math.min(cardRect.height, (safeBottom - safeTop) * 0.78));
        const hasValidBefore = pending?.beforeTop !== null && pending?.beforeTop !== undefined
          && pending.beforeTop >= mainRect.top - 24 && pending.beforeTop <= mainRect.bottom;
        const desiredTop = hasValidBefore
          ? Math.min(Math.max(pending!.beforeTop!, safeTop), maxTop)
          : safeTop + Math.max(0, (safeBottom - safeTop - Math.min(cardRect.height, safeBottom - safeTop)) * 0.25);
        settledDesiredTop = desiredTop;
        const delta = cardRect.top - desiredTop;
        if (Math.abs(delta) > 1) {
          main.scrollTop += delta;
        }
      } else if (withdrewDrawer) {
        // 撤回抽屉（单列长串恢复为多列网格）：锁定刚查看的那张分支卡回到用户视线内。
        const maxTop = Math.max(safeTop, safeBottom - Math.min(cardRect.height, (safeBottom - safeTop) * 0.78));
        const hasValidBefore = pending?.beforeTop !== null && pending?.beforeTop !== undefined
          && pending.beforeTop >= mainRect.top - 24 && pending.beforeTop <= mainRect.bottom;
        const desiredTop = hasValidBefore
          ? Math.min(Math.max(pending!.beforeTop!, safeTop), maxTop)
          : safeTop + Math.max(0, (safeBottom - safeTop - Math.min(cardRect.height, safeBottom - safeTop)) * 0.32);
        settledDesiredTop = desiredTop;
        const delta = cardRect.top - desiredTop;
        if (Math.abs(delta) > 1) {
          main.scrollTop += delta;
        }
      } else if (branchSwitched) {
        if (cardRect.top < safeTop) {
          const completelyAbove = cardRect.bottom < safeTop;
          const desiredTop = completelyAbove
            ? safeTop + Math.max(0, (safeBottom - safeTop - Math.min(cardRect.height, safeBottom - safeTop)) * 0.25)
            : safeTop;
          settledDesiredTop = desiredTop;
          main.scrollTop += cardRect.top - desiredTop;
        } else if (cardRect.bottom > safeBottom) {
          const completelyBelow = cardRect.top > safeBottom;
          if (completelyBelow) {
            const desiredTop = safeTop + Math.max(0, (safeBottom - safeTop - Math.min(cardRect.height, safeBottom - safeTop)) * 0.25);
            settledDesiredTop = desiredTop;
            main.scrollTop += cardRect.top - desiredTop;
          } else {
            main.scrollTop += cardRect.bottom - safeBottom;
          }
        }
      }
      return true;
    };

    const alignedNow = alignTargetCard(false);
    if (!alignedNow || layoutChanged) {
      const frame = window.requestAnimationFrame(() => {
        alignTargetCard(alignedNow);
      });
      return () => window.cancelAnimationFrame(frame);
    }
    return undefined;
  }, [detailDrawerBranchId, masterRailOpen, retargetCard]);

  const openBranchDetail = useCallback((branchId: string) => {
    void showDrawer(branchId, () => {
      setDetailDrawerResourceFocus(null);
      setDetailDrawerLogFocus(null);
      setDetailDrawerBranchId(branchId);
    });
  }, [showDrawer]);

  const openBranchFailureLogs = useCallback((branch: BranchSummary) => {
    const svcList = Object.values(branch.services || {});
    const failedSvc = svcList.find((svc) => svc.status === 'error')?.profileId || null;
    const targetTab: 'logs' | 'deployments' = failedSvc || svcList.length > 0 ? 'logs' : 'deployments';
    void showDrawer(branch.id, () => {
      setDetailDrawerResourceFocus(null);
      setDetailDrawerLogFocus({
        tab: targetTab,
        profileId: failedSvc,
        issuesOnly: targetTab === 'logs',
        nonce: Date.now(),
      });
      setDetailDrawerBranchId(branch.id);
    });
  }, [showDrawer]);

  const openBranchResourcePanel = useCallback((branch: BranchSummary, resource: BranchResourceCard) => {
    void showDrawer(branch.id, () => {
      setDetailDrawerLogFocus(null);
      setDetailDrawerResourceFocus({
        resourceId: resource.id,
        detailTab: resource.kind === 'app' ? 'logs' : 'data',
        directWorkbench: resource.kind === 'database',
      });
      setDetailDrawerBranchId(branch.id);
    });
  }, [showDrawer]);

  const deployBranch = useCallback(async (
    branch: BranchSummary,
    openAfterDeploy = false,
    previewTarget?: PreviewTarget,
  ): Promise<void> => {
    const key = branch.id;
    const kind = openAfterDeploy ? 'preview' : 'deploy';
    setAction(key, createAction(kind, '正在部署'));
    openBranchDetail(branch.id);
    try {
      let acceptedStatus: 'merged' | 'joined' | null = null;
      await postSse(`/api/branches/${encodeURIComponent(branch.id)}/deploy`, {}, (event, data) => {
        appendActionLog(key, eventMessage(event, data));
        acceptedStatus = acceptedDeployStatus(event, data) ?? acceptedStatus;
      });
      if (acceptedStatus) {
        // 请求被合并进待部署队列 / 并入在途部署：不是部署成功，如实显示（Codex P2）。
        setAction(key, finishAction(actionRef.current[key], kind, acceptedDeployMessage(acceptedStatus), 'success'));
        await refresh(false);
        setToast(`${branch.branch} ${acceptedDeployMessage(acceptedStatus)}`);
        // 合并 = 排上号未执行，此刻打开的还是旧版本预览，会造成「已部署完成」假象；
        // 等待重放的那次部署真正完成后由用户再开（Codex P2，2026-07-16）。
        closePreviewTarget(previewTarget || null);
        return;
      }
      let latestBranch: BranchSummary | undefined;
      if (projectId) {
        const latest = await apiRequest<BranchesResponse>(`/api/branches?project=${encodeURIComponent(projectId)}&view=cards&live=false`);
        latestBranch = latest.branches.find((item) => item.id === branch.id);
      }
      const failure = deployFailureMessage(latestBranch, projectProfileIds);
      if (failure) {
        setAction(key, finishAction(
          actionRef.current[key],
          kind,
          failure,
          'error',
          failureSuggestion(failure, actionRef.current[key]?.log || [], latestBranch),
        ));
        await refresh(false);
        setToast(failure);
        // 2026-05-07 wave 1.3:capacity 超限 → 弹交互式选择 stop 列表 + 自动重试
        if (/capacity|no space|容器.*容量|内存|memory|disk/.test(failure)) {
          const newContainerCount = Object.keys(branch.services || {}).length || 1;
          setCapacityDialog({ branch, needSlots: newContainerCount });
        }
        return;
      }
      setAction(key, finishAction(actionRef.current[key], kind, '部署完成', 'success'));
      await refresh(false);
      if (openAfterDeploy) {
        await openRunningPreview(branch, previewTarget);
      } else {
        setToast(`${branch.branch} 部署完成`);
      }
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      closePreviewTarget(previewTarget || null);
      setAction(key, finishAction(
        actionRef.current[key],
        kind,
        message,
        'error',
        failureSuggestion(message, actionRef.current[key]?.log || [], branch),
      ));
      setToast(message);
    }
  }, [appendActionLog, openBranchDetail, openRunningPreview, projectId, projectProfileIds, refresh, setAction]);

  const openPreview = useCallback(async (branch: BranchSummary, deployWhenNeeded = false): Promise<void> => {
    if (state.status !== 'ok') return;
    if (!canOpenPreview) {
      setToast(MEMBER_PREVIEW_MODE_NOTICE);
      return;
    }
    if (branch.status !== 'running') {
      if (!deployWhenNeeded || isBusy(branch)) {
        setToast(`${branch.branch} 还未运行。预览不会自动部署，请手动点击部署。`);
        return;
      }
      const target = openPreviewPlaceholder(branch.branch);
      await deployBranch(branch, true, target);
      return;
    }

    const target = openPreviewPlaceholder(branch.branch);
    await openRunningPreview(branch, target);
  }, [canOpenPreview, deployBranch, openRunningPreview, state]);

  // Phase 8.6 — 行云流水部署:从 ProjectListPage 跳转过来时,如果 sessionStorage 里
  // 有 autoDeployOnArrival 标记,自动触发主分支(优先 default branch / fallback 第一个)
  // 部署。整个 import → env 配置 → 部署链路一气呵成,用户不需要再点任何按钮。
  const autoDeployTriggeredRef = useRef(false);
  useEffect(() => {
    if (!projectId) return;
    if (state.status !== 'ok') return;
    if (autoDeployTriggeredRef.current) return;
    const flagKey = `cds:autoDeployOnArrival:${projectId}`;
    if (sessionStorage.getItem(flagKey) !== '1') return;
    sessionStorage.removeItem(flagKey);
    autoDeployTriggeredRef.current = true;
    // 选要部署的分支:default → 第一个 → 都没有就跳过(用户得先创建分支)
    const defaultBranchName = state.project?.gitDefaultBranch || state.project?.defaultBranch;
    let target: BranchSummary | undefined;
    if (defaultBranchName) {
      target = state.branches.find((b) => b.branch === defaultBranchName);
    }
    if (!target) target = state.branches[0];
    if (!target) {
      setToast('环境变量已保存。请创建分支后再部署。');
      return;
    }
    setToast(`环境变量已保存,正在自动部署 ${target.branch}...`);
    void deployBranch(target, true);
  }, [deployBranch, projectId, state]);

  const stopBranch = useCallback(async (branch: BranchSummary): Promise<void> => {
    setAction(branch.id, createAction('stop', '正在停止'));
    try {
      await apiRequest(`/api/branches/${encodeURIComponent(branch.id)}/stop`, { method: 'POST' });
      setAction(branch.id, null);
      setToast(`${branch.branch} 已停止`);
      await refresh(false);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setAction(branch.id, finishAction(actionRef.current[branch.id], 'stop', message, 'error'));
      setToast(message);
    }
  }, [refresh, setAction]);

  const restartBranch = useCallback(async (branch: BranchSummary): Promise<void> => {
    setAction(branch.id, createAction('restart', '正在启动'));
    try {
      await apiRequest(`/api/branches/${encodeURIComponent(branch.id)}/restart`, { method: 'POST' });
      setAction(branch.id, null);
      setToast(`${branch.branch} 已开始启动`);
      await refresh(false);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setAction(branch.id, finishAction(actionRef.current[branch.id], 'restart', message, 'error'));
      setToast(message);
    }
  }, [refresh, setAction]);

  const patchBranch = useCallback(async (
    branch: BranchSummary,
    body: Partial<Pick<BranchSummary, 'isFavorite' | 'isColorMarked' | 'tags'>>,
  ): Promise<void> => {
    try {
      await apiRequest(`/api/branches/${encodeURIComponent(branch.id)}`, {
        method: 'PATCH',
        body,
      });
      setState((current) => {
        if (current.status !== 'ok') return current;
        return {
          ...current,
          branches: current.branches.map((item) =>
            item.id === branch.id ? { ...item, ...body } : item,
          ),
        };
      });
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setToast(message);
    }
  }, []);

  const resetBranch = useCallback(async (branch: BranchSummary): Promise<void> => {
    setAction(branch.id, createAction('reset', '正在重置状态'));
    try {
      await apiRequest(`/api/branches/${encodeURIComponent(branch.id)}/reset`, { method: 'POST' });
      setAction(branch.id, null);
      setToast(`${branch.branch} 状态已重置`);
      await refresh(false);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setAction(branch.id, finishAction(actionRef.current[branch.id], 'reset', message, 'error'));
      setToast(message);
    }
  }, [refresh, setAction]);

  const deleteBranchCore = useCallback(async (
    branch: BranchSummary,
    options: { confirmFirst?: boolean; refreshAfter?: boolean } = {},
  ): Promise<boolean> => {
    const { refreshAfter = true } = options;
    setAction(branch.id, createAction('delete', '正在删除分支'));
    try {
      const res = await fetch(`/api/branches/${encodeURIComponent(branch.id)}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: { Accept: 'text/event-stream' },
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `DELETE /api/branches/${branch.id} -> ${res.status}`);
      }
      if (res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (value) {
            buffer += decoder.decode(value, { stream: !done });
            let index = buffer.indexOf('\n\n');
            while (index >= 0) {
              const block = buffer.slice(0, index);
              buffer = buffer.slice(index + 2);
              const parsed = parseSseBlock(block);
              if (parsed) appendActionLog(branch.id, eventMessage(parsed.event, parsed.data));
              index = buffer.indexOf('\n\n');
            }
          }
          if (done) break;
        }
      }
      setAction(branch.id, null);
      setToast(`${branch.branch} 已删除`);
      setState((current) => (
        current.status === 'ok'
          ? applyBranchListAction(current, {
            type: 'sseBranchRemove',
            branchId: branch.id,
            projectId: branch.projectId,
          }).state
          : current
      ));
      if (refreshAfter) await refresh(false);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setAction(branch.id, finishAction(actionRef.current[branch.id], 'delete', message, 'error'));
      setToast(message);
      return false;
    }
  }, [appendActionLog, refresh, setAction]);

  const deleteBranch = useCallback(async (branch: BranchSummary): Promise<void> => {
    await deleteBranchCore(branch);
  }, [deleteBranchCore]);

  const editTags = useCallback((branch: BranchSummary): void => {
    setBulkTagBranchId(branch.id);
    setBulkTagDraft((branch.tags || []).join(', '));
    setBulkTagError('');
  }, []);

  const submitBulkTagEdit = useCallback(async (): Promise<void> => {
    if (!bulkTagBranchId || state.status !== 'ok') return;
    const branch = state.branches.find((item) => item.id === bulkTagBranchId);
    if (!branch) {
      setBulkTagBranchId(null);
      return;
    }
    const tags = Array.from(
      new Set(
        bulkTagDraft
          .split(',')
          .map((tag) => tag.trim())
          .filter(Boolean),
      ),
    );
    if (tags.length === 0 && (branch.tags || []).length > 0) {
      setBulkTagError('将清空全部标签，请再次点击保存确认');
      if (bulkTagError !== '将清空全部标签，请再次点击保存确认') return;
    }
    await patchBranch(branch, { tags });
    setBulkTagBranchId(null);
    setBulkTagDraft('');
    setBulkTagError('');
  }, [bulkTagBranchId, bulkTagDraft, bulkTagError, patchBranch, state]);

  // 单标签 add:由卡片内浮层输入新标签 → 去重 → PATCH /api/branches/:id
  // optimistic update:UI 立即出现新 chip,失败时回滚。对齐 legacy 行为。
  const addTagToBranch = useCallback(async (branch: BranchSummary, tag: string): Promise<void> => {
    const trimmed = tag.trim();
    if (!trimmed) return;
    const oldTags = branch.tags || [];
    if (oldTags.includes(trimmed)) {
      setToast('标签已存在');
      return;
    }
    const newTags = [...oldTags, trimmed];
    // 乐观更新
    setState((current) => {
      if (current.status !== 'ok') return current;
      return {
        ...current,
        branches: current.branches.map((item) => (item.id === branch.id ? { ...item, tags: newTags } : item)),
      };
    });
    try {
      await apiRequest(`/api/branches/${encodeURIComponent(branch.id)}`, {
        method: 'PATCH',
        body: { tags: newTags },
      });
    } catch (err) {
      // 回滚
      setState((current) => {
        if (current.status !== 'ok') return current;
        return {
          ...current,
          branches: current.branches.map((item) => (item.id === branch.id ? { ...item, tags: oldTags } : item)),
        };
      });
      const message = err instanceof ApiError ? err.message : String(err);
      setToast(message);
    }
  }, []);

  // 单标签 remove:确认入口由卡片内浮层负责。这里只执行乐观更新 + PATCH。
  const removeTagFromBranch = useCallback(async (branch: BranchSummary, tag: string): Promise<void> => {
    const oldTags = branch.tags || [];
    if (!oldTags.includes(tag)) return;
    const newTags = oldTags.filter((t) => t !== tag);
    setState((current) => {
      if (current.status !== 'ok') return current;
      return {
        ...current,
        branches: current.branches.map((item) => (item.id === branch.id ? { ...item, tags: newTags } : item)),
      };
    });
    try {
      await apiRequest(`/api/branches/${encodeURIComponent(branch.id)}`, {
        method: 'PATCH',
        body: { tags: newTags },
      });
    } catch (err) {
      setState((current) => {
        if (current.status !== 'ok') return current;
        return {
          ...current,
          branches: current.branches.map((item) => (item.id === branch.id ? { ...item, tags: oldTags } : item)),
        };
      });
      const message = err instanceof ApiError ? err.message : String(err);
      setToast(message);
    }
  }, []);

  const pullBranch = useCallback(async (branch: BranchSummary): Promise<void> => {
    setAction(branch.id, createAction('pull', '正在拉取代码'));
    try {
      await apiRequest(`/api/branches/${encodeURIComponent(branch.id)}/pull`, { method: 'POST' });
      setAction(branch.id, null);
      setToast(`${branch.branch} 已更新`);
      await refresh(false);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setAction(branch.id, finishAction(actionRef.current[branch.id], 'pull', message, 'error'));
      setToast(message);
    }
  }, [refresh, setAction]);

  // 2026-05-07 新增「重新生成」(force-rebuild):销毁容器 + 清构建产物 + 重新构建。
  // 调 force-rebuild 端点遍历该分支所有 profile(如 api + admin),依次重建。
  // 适用场景:vite re-optimize 卡死、容器陷入异常状态但 status 没标 error、
  // 想要彻底干净的重新部署(比 pull 更激进,比 reset 更彻底)。
  const forceRebuildBranch = useCallback(async (branch: BranchSummary): Promise<void> => {
    const profileIds = Object.keys(branch.services || {});
    if (profileIds.length === 0) {
      setToast(`${branch.branch} 没有配置任何 profile,无法重新生成`);
      return;
    }
    setAction(branch.id, createAction('rebuild', `正在重新生成 (${profileIds.length} 个服务)`));
    try {
      for (const [index, profileId] of profileIds.entries()) {
        const reserve = index === profileIds.length - 1 ? '?reserveDeploy=1&deployScope=branch' : '';
        await apiRequest(
          `/api/branches/${encodeURIComponent(branch.id)}/force-rebuild/${encodeURIComponent(profileId)}${reserve}`,
          { method: 'POST' },
        );
      }
      setToast(`${branch.branch} 已清理构建缓存，正在重新部署`);
      await deployBranch(branch, false);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setAction(branch.id, finishAction(actionRef.current[branch.id], 'rebuild', message, 'error'));
      setToast(message);
    }
  }, [deployBranch, setAction]);

  // 2026-07-09 性能重构：BranchCard 的回调走「latest ref」模式——
  // cardHandlers 本身 useMemo([]) 恒定引用（配合 React.memo 让未变化的卡
  // 跳过重渲染），实际实现每次渲染写进 ref，调用时读最新值，规避 stale closure。
  const cardCallbacksRef = useRef({
    openPreview, deployBranch, openBranchDetail, openBranchFailureLogs, openBranchResourcePanel,
    pullBranch, stopBranch, restartBranch, forceRebuildBranch, patchBranch, resetBranch,
    deleteBranch, editTags, addTagToBranch, removeTagFromBranch,
    setReleaseBranchId, toggleSelectBranchId,
  });
  cardCallbacksRef.current = {
    openPreview, deployBranch, openBranchDetail, openBranchFailureLogs, openBranchResourcePanel,
    pullBranch, stopBranch, restartBranch, forceRebuildBranch, patchBranch, resetBranch,
    deleteBranch, editTags, addTagToBranch, removeTagFromBranch,
    setReleaseBranchId, toggleSelectBranchId,
  };
  const cardHandlers = useMemo(() => ({
    canManageConsole,
    canPreview: canOpenPreview,
    onPreview: (branch: BranchSummary) => void cardCallbacksRef.current.openPreview(branch, false),
    onRelease: canManageConsole ? (branch: BranchSummary) => cardCallbacksRef.current.setReleaseBranchId(branch.id) : undefined,
    onDeploy: (branch: BranchSummary) => void cardCallbacksRef.current.deployBranch(branch, false),
    onDetail: (branch: BranchSummary) => cardCallbacksRef.current.openBranchDetail(branch.id),
    onFailureLogs: (branch: BranchSummary) => cardCallbacksRef.current.openBranchFailureLogs(branch),
    onToggleSelect: (branch: BranchSummary) => cardCallbacksRef.current.toggleSelectBranchId(branch.id),
    onResourcePanel: (branch: BranchSummary, resource: BranchResourceCard) => cardCallbacksRef.current.openBranchResourcePanel(branch, resource),
    onPull: (branch: BranchSummary) => void cardCallbacksRef.current.pullBranch(branch),
    onStop: (branch: BranchSummary) => void cardCallbacksRef.current.stopBranch(branch),
    onRestart: (branch: BranchSummary) => void cardCallbacksRef.current.restartBranch(branch),
    onForceRebuild: (branch: BranchSummary) => void cardCallbacksRef.current.forceRebuildBranch(branch),
    onToggleFavorite: (branch: BranchSummary) => void cardCallbacksRef.current.patchBranch(branch, { isFavorite: !branch.isFavorite }),
    onToggleDebug: (branch: BranchSummary) => void cardCallbacksRef.current.patchBranch(branch, { isColorMarked: !branch.isColorMarked }),
    onReset: (branch: BranchSummary) => void cardCallbacksRef.current.resetBranch(branch),
    onDelete: (branch: BranchSummary) => void cardCallbacksRef.current.deleteBranch(branch),
    onEditTags: (branch: BranchSummary) => void cardCallbacksRef.current.editTags(branch),
    onAddTag: (branch: BranchSummary, tag: string) => void cardCallbacksRef.current.addTagToBranch(branch, tag),
    onRemoveTag: (branch: BranchSummary, tag: string) => void cardCallbacksRef.current.removeTagFromBranch(branch, tag),
  }), [canManageConsole, canOpenPreview]);

  const redeployFailedContainers = useCallback(async (): Promise<void> => {
    if (redeployFailedRunning) return;
    if (failedDeployTargets.length === 0) {
      setToast('当前项目没有失败容器');
      return;
    }

    setRedeployFailedRunning(true);
    try {
      const startedAt = Date.now();
      const startedIso = new Date().toISOString();
      const total = failedDeployTargets.length;
      let successCount = 0;
      let failedCount = 0;
      const failedLabels: string[] = [];

      setToast(`开始队列重部署失败容器：${total} 个`);

      for (let index = 0; index < failedDeployTargets.length; index += 1) {
        const target = failedDeployTargets[index];
        const { branch, profileId } = target;
        const label = `${index + 1}/${total} ${target.label}`;
        let ok = true;

        setAction(branch.id, createAction('deploy', `队列重部署 ${label}`));
        try {
          const endpoint = profileId
            ? `/api/branches/${encodeURIComponent(branch.id)}/deploy/${encodeURIComponent(profileId)}`
            : `/api/branches/${encodeURIComponent(branch.id)}/deploy`;
          let acceptedStatus: 'merged' | 'joined' | null = null;
          await postSse(endpoint, {}, (event, data) => {
            appendActionLog(branch.id, eventMessage(event, data));
            if (event === 'complete' && typeof data === 'object' && data !== null && 'ok' in data) {
              ok = Boolean((data as { ok?: unknown }).ok);
            }
            acceptedStatus = acceptedDeployStatus(event, data) ?? acceptedStatus;
            if (event === 'error') ok = false;
          });

          if (acceptedStatus) {
            // 合并进待部署队列 / 并入在途部署 = 尚未由本次执行，不计成功也不计失败（Codex P2）。
            setAction(branch.id, finishAction(actionRef.current[branch.id], 'deploy', acceptedDeployMessage(acceptedStatus, label), 'success'));
          } else if (ok) {
            successCount += 1;
            setAction(branch.id, finishAction(actionRef.current[branch.id], 'deploy', `队列重部署完成 ${label}`, 'success'));
          } else {
            failedCount += 1;
            failedLabels.push(target.label);
            setAction(branch.id, finishAction(actionRef.current[branch.id], 'deploy', `队列重部署仍失败 ${label}`, 'error'));
          }
        } catch (err) {
          failedCount += 1;
          const message = err instanceof ApiError ? err.message : String(err);
          failedLabels.push(`${target.label}: ${message}`);
          setAction(branch.id, finishAction(actionRef.current[branch.id], 'deploy', message, 'error'));
        }
      }

      try {
        await refresh(false);
      } catch {
        // The queue has already run; a transient list refresh failure should not
        // prevent the completion notice from being written.
      }

      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      const noticeTone = failedCount > 0 ? 'warning' : 'info';
      const failedText = failedLabels.length > 0
        ? `；仍失败：${failedLabels.slice(0, 5).join('、')}${failedLabels.length > 5 ? ` 等 ${failedLabels.length} 个` : ''}`
        : '';
      const noticeId = `branch:${projectId}:redeploy-failed:${startedIso}`;
      window.dispatchEvent(new CustomEvent('cds:notice:upsert', {
        detail: {
          id: noticeId,
          title: '失败容器重部署队列已完成',
          body: `共 ${total} 个，成功 ${successCount} 个，失败 ${failedCount} 个，耗时 ${elapsedSec}s${failedText}`,
          tone: noticeTone,
          href: `/branches/${encodeURIComponent(projectId)}`,
          actionLabel: '查看分支',
          source: 'ops',
        },
      }));
      setToast(`失败容器重部署完成：成功 ${successCount}/${total}${failedCount ? `，失败 ${failedCount}` : ''}`);
    } finally {
      setRedeployFailedRunning(false);
    }
  }, [appendActionLog, failedDeployTargets, projectId, redeployFailedRunning, refresh, setAction]);

  const cleanupDamagedContainers = useCallback(async (): Promise<void> => {
    if (cleanupDamagedRunning) return;
    if (damagedContainerCount === 0) {
      setToast('当前项目没有未运行的损坏容器');
      return;
    }
    setCleanupDamagedRunning(true);
    try {
      const result = await apiRequest<{ removedCount?: number; skippedRunningCount?: number }>(
        `/api/branches/cleanup-damaged-containers?project=${encodeURIComponent(projectId)}`,
        { method: 'POST' },
      );
      const removed = result.removedCount || 0;
      setToast(removed > 0
        ? `已删除 ${removed} 个未运行的损坏容器`
        : '没有可删除的损坏容器，运行中的容器已保留');
      await refresh(false);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setToast(message);
    } finally {
      setCleanupDamagedRunning(false);
    }
  }, [cleanupDamagedRunning, damagedContainerCount, projectId, refresh]);

  const runBulkAction = useCallback(async (
    label: string,
    branchList: BranchSummary[],
    action: (branch: BranchSummary) => Promise<void>,
  ): Promise<void> => {
    if (branchList.length === 0) {
      setToast('先选择分支');
      return;
    }
    setToast(`${label}：${branchList.length} 个分支`);
    for (const branch of branchList) {
      await action(branch);
    }
    setSelectedBranchIds([]);
    await refresh(false);
  }, [refresh]);

  const bulkSetFavorite = useCallback(async (branchList: BranchSummary[], value: boolean): Promise<void> => {
    if (branchList.length === 0) {
      setToast('先选择分支');
      return;
    }
    setToast(`${value ? '收藏' : '取消收藏'}：${branchList.length} 个分支`);
    for (const branch of branchList) {
      setAction(branch.id, createAction('favorite', value ? '正在收藏' : '正在取消收藏'));
      try {
        await apiRequest(`/api/branches/${encodeURIComponent(branch.id)}`, {
          method: 'PATCH',
          body: { isFavorite: value },
        });
        setAction(branch.id, null);
      } catch (err) {
        const message = err instanceof ApiError ? err.message : String(err);
        setAction(branch.id, finishAction(actionRef.current[branch.id], 'favorite', message, 'error'));
        setToast(message);
      }
    }
    setSelectedBranchIds([]);
    await refresh(false);
  }, [refresh, setAction]);

  const bulkResetErrored = useCallback(async (branchList: BranchSummary[]): Promise<void> => {
    const errored = branchList.filter((branch) => branch.status === 'error');
    if (errored.length === 0) {
      setToast('所选分支没有异常状态');
      return;
    }
    await runBulkAction('批量重置异常', errored, resetBranch);
  }, [resetBranch, runBulkAction]);

  const bulkDeleteBranches = useCallback(async (branchList: BranchSummary[]): Promise<void> => {
    if (branchList.length === 0) {
      setToast('先选择分支');
      return;
    }
    let deleted = 0;
    for (const branch of branchList) {
      if (await deleteBranchCore(branch, { confirmFirst: false, refreshAfter: false })) deleted += 1;
    }
    setSelectedBranchIds([]);
    setToast(`已删除 ${deleted}/${branchList.length} 个分支`);
    await refresh(false);
  }, [deleteBranchCore, refresh]);

  // 搜索命中后将卡片设为稳定选中态并滚动到视口中部。选中态保留到下一次
  // 选择其它分支,比临时动画更符合"这是你刚选中的面板"的用户心智。
  const focusBranchCard = useCallback((branchId: string): void => {
    // 搜索或命令面板定位到一个分支时，先清除会把目标卡片藏起来的标签与状态筛选。
    setActiveTagFilter(null);
    setStatusFilter('all');
    setGridFilterQuery('');
    setManualBranchName('');
    // 只临时展开、不写回 localStorage：用户收起分组的偏好不因一次定位被改掉。
    if (dormantIdsRef.current.has(branchId)) setDormantCollapsed(false);
    revealInGroupsRef.current(branchId);
    setHighlightedBranchId(branchId);
    if (highlightPulseTimerRef.current) {
      window.clearTimeout(highlightPulseTimerRef.current);
      highlightPulseTimerRef.current = null;
    }
    setHighlightPulseBranchId(null);
    const findCard = () => findSurfaceCard(`branch:${branchId}`)
      ?? document.querySelector<HTMLElement>(`[data-branch-card-id="${CSS.escape(branchId)}"]`);
    requestAnimationFrame(() => {
      const el = findCard();
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      requestAnimationFrame(() => {
        // 刚展开「已停止」分组时，卡片要到这一帧才挂上。
        if (!el) findCard()?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setHighlightPulseBranchId(branchId);
        highlightPulseTimerRef.current = window.setTimeout(() => {
          setHighlightPulseBranchId((current) => (current === branchId ? null : current));
          highlightPulseTimerRef.current = null;
        }, 900);
      });
    });
  }, []);

  useEffect(() => () => {
    if (highlightPulseTimerRef.current) window.clearTimeout(highlightPulseTimerRef.current);
  }, []);

  useEffect(() => {
    const onFocusBranch = (event: Event): void => {
      const detail = (event as CustomEvent<FocusBranchEventDetail>).detail || {};
      if (!detail.branchId || detail.projectId !== projectId) return;
      const branch = branches.find((item) => item.id === detail.branchId);
      if (!branch) return;
      setActiveTagFilter(null);
      if (detailDrawerBranchIdRef.current) {
        openBranchDetail(branch.id);
      }
      focusBranchCard(branch.id);
    };
    window.addEventListener('cds:focus-branch', onFocusBranch);
    return () => window.removeEventListener('cds:focus-branch', onFocusBranch);
  }, [branches, focusBranchCard, openBranchDetail, projectId]);

  /*
   * Add a remote branch and start its deployment WITHOUT opening a
   * preview tab.
   *
   * 2026-04-29 user feedback: pre-opening "CDS is preparing the preview"
   * in a new tab before the branch is even built is a confusing UX —
   * the user just wanted to add the branch. Now we stay on the grid;
   * the new BranchCard appears with a "构建中" status and the user can
   * click 预览 on the card once it's running.
   */
  const previewRemoteBranch = useCallback(async (remote: RemoteBranch, sourceBranchId?: string | null): Promise<void> => {
    if (!projectId || state.status !== 'ok') return;
    const existing = trackedByName.get(remote.name);
    if (existing) {
      // 已跟踪分支:不开新 tab、不跳详情页;若抽屉已打开则直接切换到该分支,否则稳定选中卡片。
      if (detailDrawerBranchIdRef.current) {
        openBranchDetail(existing.id);
      }
      focusBranchCard(existing.id);
      return;
    }
    setAction(remote.name, createAction('create', '正在创建分支'));
    try {
      const result = await apiRequest<{ branch: BranchSummary }>('/api/branches', {
        method: 'POST',
        // 波3 派生:选了来源分支才带 sourceBranchId,否则走项目模板(不派生)。
        body: { branch: remote.name, projectId, ...(sourceBranchId ? { sourceBranchId } : {}) },
      });
      setConfigSourceBranchId(null);
      setAction(remote.name, null);
      await refresh(false);
      // Pass `null` as the preview target so deployBranch doesn't try to
      // navigate to a preview URL when the deploy finishes.
      setToast(`已添加 ${remote.name}，正在后台部署`);
      // 新卡片刚出现也设为选中,引导用户视线落到新加的位置。
      focusBranchCard(result.branch.id);
      await deployBranch(result.branch, false, null);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setAction(remote.name, finishAction(actionRef.current[remote.name], 'create', message, 'error'));
      setToast(message);
    }
  }, [deployBranch, focusBranchCard, projectId, refresh, setAction, state, trackedByName]);

  const previewBranchByName = useCallback(async (name: string, sourceBranchId?: string | null): Promise<void> => {
    const branchName = name.trim();
    if (!branchName) {
      setToast('输入分支名');
      return;
    }
    if (!projectId || state.status !== 'ok') return;
    // 命中规则:branch name(完整 / 大小写敏感)→ branch.id → commitSha 前缀。
    // 后两个让"粘贴 commit / tag"也能落到本地已部署的卡片,不至于走创建分支兜底。
    const lower = branchName.toLowerCase();
    const existing =
      trackedByName.get(branchName) ||
      branches.find((branch) => branch.id === branchName) ||
      branches.find((branch) => branch.commitSha && branch.commitSha.toLowerCase().startsWith(lower) && lower.length >= 7);
    if (existing) {
      // 用户反馈:已有分支不要跳页;抽屉已展开时同步切换详情抽屉,否则本页稳定选中即可。
      setManualBranchName('');
      setBranchSearchOpen(false);
      if (detailDrawerBranchIdRef.current) {
        openBranchDetail(existing.id);
      }
      focusBranchCard(existing.id);
      return;
    }
    setAction(branchName, createAction('create', '正在创建分支'));
    try {
      const result = await apiRequest<{ branch: BranchSummary }>('/api/branches', {
        method: 'POST',
        // 波3 派生:选了来源分支才带 sourceBranchId,否则走项目模板(不派生)。
        body: { branch: branchName, projectId, ...(sourceBranchId ? { sourceBranchId } : {}) },
      });
      setManualBranchName('');
      setConfigSourceBranchId(null);
      setAction(branchName, null);
      await refresh(false);
      setToast(`已添加 ${branchName}，正在后台部署`);
      // 新加的卡片刚出现,设为选中让用户视线落到它身上,不跳页。
      focusBranchCard(result.branch.id);
      await deployBranch(result.branch, false, null);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setAction(branchName, finishAction(actionRef.current[branchName], 'create', message, 'error'));
      setToast(message);
    }
  }, [branches, deployBranch, focusBranchCard, projectId, refresh, setAction, state, trackedByName]);

  useEffect(() => {
    const requestedBranch = previewQueryRef.current.trim();
    if (previewQueryConsumedRef.current || !requestedBranch || state.status !== 'ok') return;
    previewQueryConsumedRef.current = true;
    setManualBranchName(requestedBranch);
    const params = new URLSearchParams(window.location.search);
    params.delete('preview');
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}`);
    void previewBranchByName(requestedBranch);
  }, [previewBranchByName, state.status]);

  useEffect(() => {
    if (resourceOpenQueryConsumedRef.current || state.status !== 'ok') return;
    const request = resourceOpenQueryRef.current;
    if (!request.branchId || (!request.resourceId && new URLSearchParams(window.location.search).get('configureAddress') !== '1')) return;
    const branch = state.branches.find((item) => item.id === request.branchId);
    if (!branch) return;
    resourceOpenQueryConsumedRef.current = true;
    setDetailDrawerResourceFocus(request.resourceId ? {
      resourceId: request.resourceId,
      detailTab: request.detailTab,
    } : null);
    setDetailDrawerBranchId(branch.id);
    const params = new URLSearchParams(window.location.search);
    params.delete('openBranch');
    params.delete('resource');
    params.delete('resourceTab');
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}`);
  }, [state]);

  const capacityAssist = useMemo(() => {
    if (state.status !== 'ok' || !state.capacity || selectedBranches.length === 0) {
      return { deficit: 0, candidates: [] as BranchSummary[], freed: 0 };
    }
    const required = selectedBranches.reduce((sum, branch) => sum + estimatedNewContainers(branch), 0);
    const remaining = Math.max(0, state.capacity.maxContainers - state.capacity.runningContainers);
    const deficit = Math.max(0, required - remaining);
    if (deficit === 0) return { deficit: 0, candidates: [] as BranchSummary[], freed: 0 };

    const selectedIds = new Set(selectedBranches.map((branch) => branch.id));
    const candidates: BranchSummary[] = [];
    let freed = 0;
    for (const branch of branches
      .filter((item) => item.status === 'running' && !selectedIds.has(item.id))
      .sort(sortOldestRunning)) {
      candidates.push(branch);
      freed += Math.max(1, runningServiceCount(branch));
      if (freed >= deficit) break;
    }
    return { deficit, candidates, freed };
  }, [branches, selectedBranches, state]);

  const stopOldBranchesForCapacity = useCallback(async (): Promise<void> => {
    if (capacityAssist.deficit <= 0 || capacityAssist.candidates.length === 0) {
      setToast('没有可停止的旧运行分支');
      return;
    }
    for (const branch of capacityAssist.candidates) {
      await stopBranch(branch);
    }
    await refresh(false);
  }, [capacityAssist, refresh, stopBranch]);

  if (!projectId) return <Navigate to="/project-list" replace />;

  const title = state.status === 'ok' ? displayName(state.project) : projectId;
  const runningServices = branches.reduce((sum, branch) => sum + runningServiceCount(branch), 0);
  const selectedAllFavorite = selectedBranches.length > 0 && selectedBranches.every((branch) => branch.isFavorite);
  const selectedErroredCount = selectedBranches.filter((branch) => branch.status === 'error').length;
  const selectedNewContainers = selectedBranches.reduce((sum, branch) => sum + estimatedNewContainers(branch), 0);
  const capacityRemaining = state.status === 'ok' && state.capacity
    ? Math.max(0, state.capacity.maxContainers - state.capacity.runningContainers)
    : null;
  const selectedCapacityWarning = state.status === 'ok' ? capacityMessage(state.capacity, selectedBranches) : '';
  const slowHttpData = slowHttpState.status === 'ok' ? slowHttpState.data : null;
  const activeHttpRequests = slowHttpData?.activeRequests || [];
  const slowHttpSections = [
    { key: 'userTraffic', title: '用户访问慢榜', items: slowHttpData?.slowByKind?.userTraffic || [] },
    { key: 'controlPlane', title: '控制面慢榜', items: slowHttpData?.slowByKind?.controlPlane || [] },
    { key: 'deploy', title: '部署慢榜', items: slowHttpData?.slowByKind?.deploy || [] },
    { key: 'containerOp', title: '容器操作慢榜', items: slowHttpData?.slowByKind?.containerOp || [] },
  ];

  /*
   * Render — Week 4.6 visual rebuild.
   *
   * AppShell carries the rail. TopBar carries breadcrumb + inline stats +
   * project switching actions. Hero collapses the legacy "一键预览控制台"
   * banner into a single primary input row matching ProjectListPage.
   *
   * Inner branch grid + right ops aside are kept as-is in this slice; the
   * Railway service-canvas reorganization (left list + right master view)
   * is the next slice once the visual surface is unified.
   */
  /* 一张分支卡（含紧随其后的复制集派生卡）。「活跃」与「未运行」两个网格共用。 */
  const renderBranchTile = (branch: BranchSummary): JSX.Element => {
    if (branch.archive) return <ArchivedBranchCard key={branch.id} projectId={projectId} branch={{ ...branch, archive: branch.archive }}
      onRefresh={async () => { await refresh(false, false, true); }} onToast={setToast} />;

    // 项目级复制集显形（2026-07-25 用户拍板）：派生卡紧随主卡右侧（网格自然换行），
    // 名为 <branch>-replicaset-N；非独立 git 分支，仅是同分支的复制集实例组视图。
    const rsMap = (branch as { replicaSets?: Record<string, { enabled?: boolean; members?: Array<RsCardMember> }> }).replicaSets ?? {};
    const rsMode = (branch as { replicaMode?: 'container' | 'project' }).replicaMode;
    // 按持久化组身份 join（Codex 第二十轮 P1）：与 ReplicaSetPanel 同一 SSOT，
    // 数组错位时不再按位拼出假组
    const rsPids = Object.keys(rsMap).filter((pid) => rsMap[pid]?.enabled).sort((a, b) => a.localeCompare(b));
    const rsGroups = rsMode === 'project'
      ? buildProjectGroups(rsPids, (pid) => (rsMap[pid]?.members ?? []).filter((m): m is RsCardMember & { id: string } => Boolean(m.id)))
      : [];
    const rsPreviewBase = state.status === 'ok' && canOpenPreview
      ? (state.previewMode === 'simple' ? simplePreviewUrl(state.config) : multiPreviewUrl(branch, state.config))
      : '';
    return (
      <Fragment key={branch.id}>
        <BranchCard
          branch={branch}
          resources={branchResourcesById.get(branch.id) || EMPTY_RESOURCES}
          action={actions[branch.id]}
          projectId={projectId}
          resourceChipDisplay={state.status === 'ok' ? state.project.resourceChipDisplay : undefined}
          highlighted={highlightedBranchId === branch.id}
          highlightPulse={highlightPulseBranchId === branch.id}
          activeInDrawer={detailDrawerBranchId === branch.id}
          selected={selectedBranchIdSet.has(branch.id)}
          batchMode={batchSelectMode}
          phase={leavingIds.has(branch.id) ? 'leaving' : enteringIds.has(branch.id) ? 'entering' : undefined}
          activityEvents={aiActivityByBranch.get(branch.id) || EMPTY_ACTIVITY}
          capacityWarning={state.status === 'ok' ? capacityMessage(state.capacity, [branch]) : ''}
          activeTagFilter={activeTagFilter}
          projectProfileIds={projectProfileIds}
          handlers={cardHandlers}
          groupMenu={groupMenu}
          currentGroupId={groupedView ? groupedBranches.assignment.get(branch.id)?.groupId ?? null : null}
          pinnedGroupName={groupedView && groupedBranches.assignment.get(branch.id)?.via === 'pin'
            ? groupNameById.get(groupedBranches.assignment.get(branch.id)?.groupId || '') ?? null
            : null}
          draggableToGroup={groupsEditable}
        />
        {rsGroups.map((group, k) => (
          <ReplicaGroupCard
            key={`${branch.id}-replicaset-${k + 1}`}
            branch={branch}
            groupIndex={k}
            group={group}
            previewBase={rsPreviewBase}
            onDetail={() => cardHandlers.onDetail(branch)}
          />
        ))}
      </Fragment>
    );
  };

  const renderCompactBranchTable = (items: BranchSummary[]): JSX.Element => {
    const selectableItems = items.filter((b) => !b.archive);
    const allChecked = selectableItems.length > 0 && selectableItems.every((b) => selectedBranchIdSet.has(b.id));
    return (
      <div className="overflow-hidden rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))]" data-testid="branch-compact-table" data-keep-drawer-open>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/65 font-semibold text-muted-foreground">
                <th className="w-9 py-2.5 pl-3.5 pr-2">
                  <input
                    type="checkbox"
                    checked={allChecked}
                    aria-label="全选当前列表分支"
                    className="h-3.5 w-3.5 cursor-pointer accent-primary"
                    onChange={() => {
                      if (allChecked) {
                        const removeSet = new Set(selectableItems.map((b) => b.id));
                        setSelectedBranchIds((cur) => cur.filter((id) => !removeSet.has(id)));
                      } else {
                        const nextSet = new Set([...selectedBranchIds, ...selectableItems.map((b) => b.id)]);
                        setSelectedBranchIds(Array.from(nextSet));
                      }
                    }}
                  />
                </th>
                <th className="px-2.5 py-2.5">分支名 / PR</th>
                <th className="px-2.5 py-2.5">状态与诊断</th>
                <th className={masterRailOpen ? 'hidden' : 'hidden px-2.5 py-2.5 lg:table-cell'}>端口与服务</th>
                <th className={masterRailOpen ? 'hidden' : 'hidden px-2.5 py-2.5 md:table-cell'}>运行提交与说明</th>
                <th className={masterRailOpen ? 'hidden' : 'px-2.5 py-2.5'}>最近活跃</th>
                <th className="py-2.5 pl-2 pr-3 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[hsl(var(--hairline))]">
              {items.map((branch) => {
                if (branch.archive) {
                  return (
                    <tr key={branch.id} className="text-muted-foreground">
                      <td className="py-2 pl-3.5 pr-2">-</td>
                      <td className="px-2.5 py-2 font-mono">{branch.branch}</td>
                      <td className="px-2.5 py-2" colSpan={2}>已归档分支（切换至卡片网格可恢复或永久清理）</td>
                      <td className={masterRailOpen ? 'hidden' : 'hidden lg:table-cell'} />
                      <td className={masterRailOpen ? 'hidden' : 'hidden md:table-cell'} />
                      <td className={masterRailOpen ? 'hidden' : ''} />
                    </tr>
                  );
                }
                const single = summarizeBranchStates([branch], actions, projectProfileIds);
                const isErr = single.errored > 0;
                const isBuild = single.building > 0 || single.queued > 0;
                const isDorm = single.dormant > 0;
                const isRun = branch.status === 'running' && !isErr;
                const activeDrawer = detailDrawerBranchId === branch.id;
                const isHighlighted = highlightedBranchId === branch.id;
                const isHighlightPulse = highlightPulseBranchId === branch.id;
                const checked = selectedBranchIdSet.has(branch.id);
                const busy = actions[branch.id]?.status === 'running' || isBusy(branch);
                const svcValues = Object.values(branch.services || {});
                const upCount = svcValues.filter((s) => s.status === 'running').length;
                const ports = svcValues.filter((s) => s.hostPort).slice(0, 3);
                const prHref = branch.githubRepoFullName && branch.githubPrNumber
                  ? githubPullRequestUrl(branch.githubRepoFullName, branch.githubPrNumber)
                  : null;
                const runSha = (branch.runningCommitSha || branch.commitSha || '')?.slice(0, 7);
                const issueText = isErr ? (branchIssueLabel(branch, projectProfileIds) || branch.errorMessage || '部署异常') : '';
                const lastActiveRaw = branch.lastAccessedAt || branch.lastDeployAt || branch.lastPushAt || branch.createdAt;
                const lastActiveText = lastActiveRaw ? formatRelativeTime(lastActiveRaw) : '-';
                return (
                  <tr
                    key={branch.id}
                    data-branch-compact-row={branch.id}
                    data-surface-card={`branch:${branch.id}`}
                    data-drawer-active={activeDrawer || undefined}
                    onClick={() => cardHandlers.onDetail(branch)}
                    className={`cursor-pointer transition-colors ${
                      activeDrawer
                        ? 'bg-primary/[0.11] ring-1 ring-inset ring-primary/45'
                        : isHighlighted
                          ? 'bg-primary/[0.06] ring-1 ring-inset ring-primary/30'
                          : 'hover:bg-[hsl(var(--surface-sunken))]/45'
                    } ${isDorm && !activeDrawer && !isHighlighted ? 'opacity-70 hover:opacity-100' : ''} ${isHighlightPulse ? 'cds-card-selected-flash' : ''}`}
                  >
                    <td className="py-2 pl-3.5 pr-2" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={checked}
                        aria-label={`选择分支 ${branch.branch}`}
                        className="h-3.5 w-3.5 cursor-pointer accent-primary"
                        onChange={() => cardHandlers.onToggleSelect(branch)}
                      />
                    </td>
                    <td className={masterRailOpen ? 'max-w-[11rem] px-2 py-2' : 'max-w-[18rem] px-2.5 py-2'}>
                      <div className="flex min-w-0 items-center gap-1.5">
                        {activeDrawer ? (
                          <span className="h-4 w-1.5 shrink-0 rounded-full bg-primary" aria-hidden />
                        ) : isHighlighted ? (
                          <span className="h-4 w-1 shrink-0 rounded-full bg-primary/80" aria-hidden />
                        ) : null}
                        <span className="min-w-0 truncate font-mono font-semibold text-foreground" title={branch.branch}>
                          {renderSmartBranchNameTokens(branch.branch)}
                        </span>
                        {activeDrawer ? (
                          <span
                            data-testid="branch-active-viewing-badge"
                            className="shrink-0 rounded border border-primary/45 bg-primary/15 px-1 py-0.5 text-[0.625rem] font-semibold leading-none text-primary"
                          >
                            当前查看
                          </span>
                        ) : null}
                        {branch.isFavorite ? <Star className="h-3 w-3 shrink-0 fill-current text-warn" /> : null}
                        {branch.githubPrNumber && prHref ? (
                          <a
                            href={prHref}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="shrink-0 rounded border border-primary/35 bg-primary/10 px-1 py-0.5 font-mono text-[0.6875rem] font-semibold text-primary hover:underline"
                          >
                            #{branch.githubPrNumber}
                          </a>
                        ) : null}
                      </div>
                    </td>
                    <td className="max-w-[16rem] px-2.5 py-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {isErr ? (
                          <span className="shrink-0 whitespace-nowrap rounded border border-destructive/35 bg-destructive/10 px-1.5 py-0.5 font-semibold text-destructive">
                            异常
                          </span>
                        ) : isBuild ? (
                          <span className="shrink-0 whitespace-nowrap rounded border border-info/35 bg-info-soft px-1.5 py-0.5 font-semibold text-info">
                            {single.queued > 0 ? '排队中' : '构建中'}
                          </span>
                        ) : isDorm ? (
                          <span className="shrink-0 whitespace-nowrap rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 text-muted-foreground">
                            未运行
                          </span>
                        ) : (
                          <span className="shrink-0 whitespace-nowrap rounded border border-ok/35 bg-ok-soft px-1.5 py-0.5 font-semibold text-ok">
                            运行中 {upCount}/{svcValues.length || upCount}
                          </span>
                        )}
                        {issueText ? (
                          <span className="min-w-0 truncate text-destructive" title={issueText}>{issueText}</span>
                        ) : null}
                      </div>
                    </td>
                    <td className={masterRailOpen ? 'hidden' : 'hidden px-2.5 py-2 font-mono text-muted-foreground lg:table-cell'}>
                      {ports.length > 0 ? (
                        <span className="inline-flex items-center gap-1.5">
                          {ports.map((p) => <span key={p.profileId}>:{p.hostPort}</span>)}
                          {svcValues.length > ports.length ? <span>+{svcValues.length - ports.length}</span> : null}
                        </span>
                      ) : (
                        <span>{isDorm ? '容器保留' : '-'}</span>
                      )}
                    </td>
                    <td className={masterRailOpen ? 'hidden' : 'hidden max-w-[16rem] px-2.5 py-2 md:table-cell'}>
                      <div className="flex min-w-0 items-center gap-1.5">
                        {runSha ? <code className="shrink-0 font-mono font-semibold text-foreground/85">{runSha}</code> : null}
                        <span className="min-w-0 truncate text-muted-foreground" title={branch.subject || ''}>
                          {branch.subject || '-'}
                        </span>
                      </div>
                    </td>
                    <td className={masterRailOpen ? 'hidden' : 'whitespace-nowrap px-2.5 py-2 text-muted-foreground'}>
                      {lastActiveText}
                    </td>
                    <td className="whitespace-nowrap py-2 pl-2 pr-3 text-right" onClick={(e) => e.stopPropagation()}>
                      <div className="inline-flex items-center justify-end gap-1.5">
                        {isErr ? (
                          <>
                            <Button size="sm" variant="outline" className="h-7 px-2" onClick={() => cardHandlers.onFailureLogs(branch)}>
                              日志
                            </Button>
                            <Button size="sm" variant="outline" className="h-7 px-2" disabled={busy} onClick={() => cardHandlers.onDeploy(branch)}>
                              重部署
                            </Button>
                          </>
                        ) : isRun ? (
                          <Button size="sm" variant="outline" className="h-7 px-2.5" disabled={busy || !cardHandlers.canPreview} onClick={() => cardHandlers.onPreview(branch)}>
                            预览
                          </Button>
                        ) : canQuickStartBranch(branch) ? (
                          <Button size="sm" variant="outline" className="h-7 px-2.5" disabled={busy} onClick={() => cardHandlers.onRestart(branch)}>
                            一键启动
                          </Button>
                        ) : (
                          <Button size="sm" variant="outline" className="h-7 px-2.5" disabled={busy} onClick={() => cardHandlers.onDeploy(branch)}>
                            部署
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  /* 一个分组区块：组头（与页头同口径的一句话汇总）+ 组内运行中 / 构建中的卡片 + 停止的收成一行。 */
  const renderGroupSection = (group: BranchGroup | null, list: BranchSummary[], submitter?: BranchViewGroup): JSX.Element => {
    const id = submitter?.id ?? (group ? group.id : '__ungrouped__');
    const forceExpandForFilter = effectiveGridFilterQuery !== '';
    if (forceExpandForFilter && list.length === 0) return <Fragment key={id} />;
    const collapsed = !forceExpandForFilter && collapsedGroups.has(id);
    const summary = summarizeBranchStates(list, actions, projectProfileIds);
    const active = list.filter((branch) => !isDormantBranch(branch, actions[branch.id]));
    const dormant = list.filter((branch) => isDormantBranch(branch, actions[branch.id]));
    const dormantOpen = forceExpandForFilter || expandedDormantGroups.has(id);
    const dropping = !submitter && groupDropTarget?.id === id ? groupDropTarget : null;
    const dropHint = !dropping
      ? ''
      : dropping.reject
        ? dropping.reject
        : dropping.kind === 'branch'
        ? group ? `松手放入「${group.name}」· 手动钉入，优先于规则` : '松手取消钉入 · 回到按规则归组'
        : groupDropHintText(groupList, draggingGroupIdRef.current, group);
    return (
      <section
        key={id}
        aria-label={submitter ? `${selectedView.name} ${submitter.name}` : group ? group.name : '未归组'}
        data-branch-group={id}
        data-branch-submitter={viewMode === 'submitters' ? submitter?.id : undefined}
        data-branch-view-section={submitter?.id}
        className={`rounded-xl border-2 px-2 py-1.5 transition-colors ${dropping ? 'border-dashed border-primary bg-primary/5' : 'border-transparent'} ${!group && !submitter && !dropping ? 'opacity-80' : ''}`}
        onDragOver={submitter ? undefined : (event) => onGroupDragOver(event, id)}
        onDragLeave={submitter ? undefined : (event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setGroupDropTarget((current) => (current?.id === id ? null : current));
          }
        }}
        onDrop={submitter ? undefined : (event) => onGroupDrop(event, id)}
      >
        {submitter ? (
          <BranchViewGroupHeader
            group={submitter}
            label={viewMode === 'submitters' ? '提交者' : selectedView.name}
            userIcon={viewMode === 'submitters' || viewMode === 'roles'}
            count={list.length}
            parts={summary.parts}
            collapsed={collapsed}
            onToggle={() => toggleGroupCollapsed(id)}
          />
        ) : <BranchGroupHeader
          group={group}
          count={list.length}
          parts={summary.parts}
          collapsed={collapsed}
          onToggle={() => toggleGroupCollapsed(id)}
          onEdit={group && !groupsReadOnly ? () => openExistingGroupEditor(group) : undefined}
          onGripDragStart={group && !groupsReadOnly ? (event) => {
            draggingGroupIdRef.current = group.id;
            event.dataTransfer.setData(GROUP_DRAG_TYPE, group.id);
            event.dataTransfer.effectAllowed = 'move';
          } : undefined}
          onGripDragEnd={() => { draggingGroupIdRef.current = null; setGroupDropTarget(null); }}
          dropHint={dropHint}
        />}
        {!collapsed ? (
          listDensity === 'compact' && !showArchived ? (
            <div className="mt-3">{renderCompactBranchTable(list)}</div>
          ) : (
          <>
            {active.length > 0 ? (
              <div className="cds-branch-card-grid mt-3" onDragStart={submitter ? undefined : onGroupAreaDragStart} onDragEnd={submitter ? undefined : onGroupAreaDragEnd}>
                {active.map(renderBranchTile)}
              </div>
            ) : null}
            {dormant.length > 0 ? (
              <>
                <button
                  type="button"
                  className="mt-3 flex h-8 w-full min-w-0 items-center gap-2.5 rounded-md border border-dashed border-[hsl(var(--hairline))] px-3 text-left text-xs text-muted-foreground transition-colors hover:border-[hsl(var(--hairline-strong))] hover:text-foreground"
                  aria-expanded={dormantOpen}
                  data-branch-group-dormant-toggle={id}
                  onClick={() => setExpandedDormantGroups((current) => {
                    const next = new Set(current);
                    if (next.has(id)) next.delete(id);
                    else next.add(id);
                    return next;
                  })}
                >
                  <ChevronDown className={`h-3.5 w-3.5 shrink-0 transition-transform ${dormantOpen ? '' : '-rotate-90'}`} aria-hidden />
                  <span className="shrink-0 font-medium text-foreground">
                    {dormantOpen ? '收起' : '另有'} {dormant.length} 个{dormant.every((branch) => canQuickStartBranch(branch)) ? '已停止' : '未运行'}
                  </span>
                  <span className="min-w-0 truncate">
                    {dormant.some((branch) => canQuickStartBranch(branch)) ? '容器保留，展开后可一键启动' : '推送代码或在分支详情里手动部署后启动'}
                  </span>
                </button>
                {dormantOpen ? (
                  <div className="cds-branch-card-grid mt-3" onDragStart={submitter ? undefined : onGroupAreaDragStart} onDragEnd={submitter ? undefined : onGroupAreaDragEnd}>
                    {dormant.map(renderBranchTile)}
                  </div>
                ) : null}
              </>
            ) : null}
            {list.length === 0 ? (
              <div className="ml-8 mt-2 rounded-lg border border-dashed border-[hsl(var(--hairline))] px-4 py-3 text-xs text-muted-foreground">
                {!group
                  ? '所有分支都已归组'
                  : groupsEditable
                    ? '这一组现在没有分支：把卡片拖到这里即可钉入，或编辑规则让新分支自动进来'
                    // 只读（镜像）项目不给出做不到的操作（Codex P2，PR #1647）
                    : '这一组现在没有分支（分组只读，要在父实例上调整）'}
              </div>
            ) : null}
          </>
          )
        ) : null}
      </section>
    );
  };

  const renderBranchSearchBox = (placement: 'topbar' | 'rail'): JSX.Element => {
    const isRail = placement === 'rail';
    const activeSearchValue = isRail ? gridFilterQuery : manualBranchName;
    const setActiveSearchValue = isRail ? setGridFilterQuery : setManualBranchName;
    const hasFilterValue = Boolean(activeSearchValue);
    const railTrim = isRail ? gridFilterQuery.trim() : '';
    const railLower = railTrim.toLowerCase();
    const isRailFilterSyntax = railTrim.startsWith(':') || railTrim.startsWith('#');
    const railExactUntrackedRemote = Boolean(railTrim) && !trackedByName.has(railTrim) && remote.branches.some((r) => r.name === railTrim);
    const railMatchedTracked = railTrim && !railExactUntrackedRemote
      ? (
          trackedByName.get(railTrim)
          || sortedBranches.find((b) => b.branch.toLowerCase() === railLower || b.id.toLowerCase() === railLower)
          || branches.find((b) => b.branch.toLowerCase() === railLower || b.id.toLowerCase() === railLower)
          || sortedBranches.find((b) => (
            railLower.length >= 7
            && [b.commitSha, b.runningCommitSha, b.targetCommitSha].some((sha) => Boolean(sha && sha.toLowerCase().startsWith(railLower)))
          ))
          || sortedBranches[0]
        )
      : undefined;
    const canCreateFromRail = Boolean(railTrim) && !isRailFilterSyntax && (railExactUntrackedRemote || !railMatchedTracked);
    return (
      <div
        ref={branchSearchRef}
        data-keep-drawer-open={isRail ? '' : undefined}
        className="relative w-full"
        onKeyDown={(event) => {
          if (!canManageConsole || !isPaletteShortcut(event.nativeEvent)) return;
          event.preventDefault();
          searchGlobally();
        }}
      >
        <form
          className="flex min-w-0 items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (isRail) {
              if (!railTrim) return;
              setBranchSearchOpen(false);
              if (!canCreateFromRail && railMatchedTracked) {
                openBranchDetail(railMatchedTracked.id);
                if (!sortedBranches.some((b) => b.id === railMatchedTracked.id)) {
                  focusBranchCard(railMatchedTracked.id);
                }
                return;
              }
              if (canCreateFromRail) {
                void previewBranchByName(railTrim, configSourceBranchId);
              }
              return;
            }
            if (manualBranchName.trim()) {
              setBranchSearchOpen(false);
              void previewBranchByName(manualBranchName, configSourceBranchId);
            }
          }}
        >
          <div className={`flex h-9 min-w-0 flex-1 items-center gap-1.5 rounded-md border pl-3 pr-1 focus-within:border-ring ${
            isRail
              ? 'border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] shadow-sm'
              : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]'
          }`}>
            <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <input
              value={activeSearchValue}
              onChange={(event) => {
                const next = event.target.value;
                setActiveSearchValue(next);
                if (!isRail) {
                  if (!branchSearchOpen) setBranchSearchOpen(true);
                } else if (!next.trim()) {
                  setBranchSearchOpen(false);
                }
              }}
              onFocus={() => {
                if (!isRail) setBranchSearchOpen(true);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  if (branchSearchOpen) {
                    event.preventDefault();
                    event.stopPropagation();
                    setBranchSearchOpen(false);
                    return;
                  }
                  if (hasFilterValue) {
                    event.preventDefault();
                    event.stopPropagation();
                    setActiveSearchValue('');
                    return;
                  }
                }
                if (isRail && event.key === 'ArrowDown' && !branchSearchOpen) {
                  event.preventDefault();
                  setBranchSearchOpen(true);
                }
              }}
              className="h-full min-w-0 flex-1 border-0 bg-transparent font-mono text-xs outline-none placeholder:text-muted-foreground focus-visible:ring-0"
              role="combobox" aria-haspopup="dialog" aria-autocomplete="list" aria-expanded={branchSearchOpen} aria-controls="branch-search-options"
              aria-label="搜索分支、提交或标签"
              placeholder={
                isRail
                  ? '搜索过滤左侧分支 · 粘贴 commit 回车预览'
                  : (canOpenPreview ? '搜索分支 · 粘贴 commit / tag · 回车预览' : '搜索或添加分支 · 粘贴 commit / tag')
              }
              autoComplete="off"
              spellCheck={false}
            />
            {isRail && hasFilterValue ? (
              <button
                type="button"
                tabIndex={-1}
                onClick={() => {
                  setGridFilterQuery('');
                  setBranchSearchOpen(false);
                }}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-[hsl(var(--surface-sunken))] hover:text-foreground"
                title="清空搜索词"
                aria-label="清空分支搜索"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : null}
            {isRail ? (
              <button
                type="button"
                data-testid="rail-remote-dropdown-toggle"
                aria-expanded={branchSearchOpen}
                onClick={() => setBranchSearchOpen((open) => !open)}
                title="展开远程未跟踪分支列表与配置来源选择"
                className={`inline-flex h-7 shrink-0 items-center gap-1 rounded border px-1.5 text-[0.6875rem] font-medium transition-colors ${
                  branchSearchOpen
                    ? 'border-primary/45 bg-primary/10 text-primary'
                    : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/70 text-muted-foreground hover:text-foreground'
                }`}
              >
                <GitBranch className="h-3 w-3 shrink-0" />
                <span>远程</span>
              </button>
            ) : null}
            <Button
              type="submit"
              size="sm"
              className="h-7 shrink-0 px-2"
              disabled={isRail ? (!canCreateFromRail && !railMatchedTracked) : !activeSearchValue.trim()}
            >
              <ExternalLink />
              {isRail && !canCreateFromRail && railMatchedTracked ? '定位' : (canOpenPreview ? '预览' : '添加分支')}
            </Button>
            <PaletteHint inlineSearch={searchGlobally} />
          </div>
        </form>
        {branchSearchOpen ? (
          <BranchSearchDropdown
            anchorRef={branchSearchRef} id="branch-search-options" onDismiss={() => setBranchSearchOpen(false)}
            describeTracked={(branch) => { const time = branchTimeBadge(branch); return `${statusLabel(branch.status)} · 服务 ${runningServiceCount(branch)}/${serviceCount(branch)} · ${time.label} ${time.text}`; }}
            trackedStatusClass={(branch) => statusRailClass(branch.status)}
            trackedBusy={isBusy}
            emptyHint={`没有匹配的分支。按 Enter 直接尝试以「${activeSearchValue.trim() || '...'}」预览。`}
            query={activeSearchValue}
            tracked={branches}
            remote={remote.branches}
            remoteLoading={remote.loading}
            remoteError={remote.error}
            trackedByName={trackedByName}
            actions={actions}
            configSourceBranchId={configSourceBranchId}
            onChangeConfigSource={setConfigSourceBranchId}
            onPickTracked={(branch) => {
              // 抽屉未展开时在本页稳定选中卡片；抽屉已展开时同步切换详情面板并锚定卡片。
              setBranchSearchOpen(false);
              setManualBranchName('');
              setSelectedBranchId(branch.id);
              if (detailDrawerBranchIdRef.current) {
                openBranchDetail(branch.id);
              }
              focusBranchCard(branch.id);
            }}
            onPickRemote={(remote) => {
              setBranchSearchOpen(false);
              setManualBranchName('');
              if (isRail) setGridFilterQuery('');
              void previewRemoteBranch(remote, configSourceBranchId);
            }}
            onForceFetchRemote={() => void remote.refresh()}
          />
        ) : null}
      </div>
    );
  };

  return (
    <AppShell
      active="projects"
      wide
      topbar={
        <TopBar
          centerWide={!masterRailOpen}
          center={masterRailOpen ? undefined : renderBranchSearchBox('topbar')}
          left={
            <>
              <Crumb
                items={[
                  { label: 'CDS', href: '/project-list' },
                  {
                    label: title,
                    href: `/branches/${encodeURIComponent(projectId)}`,
                    // 项目切换 dropdown(Round 4d):列出最近其它项目,1 步切换;
                    // 比之前"返回项目列表 → 找项目 → 进分支页"3 步短得多
                    dropdown: allProjects.length > 1 ? (
                      <ProjectSwitcher
                        currentProjectId={projectId}
                        projects={allProjects}
                      />
                    ) : null,
                  },
                  { label: '分支' },
                ]}
              />
              {/* 用户反馈(2026-05-07):左上角 "8 分支 · 8 运行 · 8/186 容器"
                  这种概览数字没有必要,占位且分散注意力,删除。容量数据仍可
                  在拓扑视图 / 项目设置看到。 */}
            </>
          }
          right={
            <>
              <Button variant="outline" size="sm" onClick={() => setDatabaseDirectoryOpen(true)} title="数据库操作面板、连接通行证和备份">
                <Database />数据库
              </Button>
              {canManageConsole && (failedDeployTargets.length > 0 || redeployFailedRunning) ? (
              <Button
                variant={failedDeployTargets.length > 0 ? 'outline' : 'ghost'}
                size="sm"
                onClick={() => void redeployFailedContainers()}
                disabled={redeployFailedRunning || failedDeployTargets.length === 0}
                title={failedDeployTargets.length > 0 ? `按队列重新部署 ${failedDeployTargets.length} 个失败目标` : '当前没有失败目标'}
              >
                {redeployFailedRunning ? <Loader2 className="animate-spin" /> : <RotateCw />}
                一键重部署{failedDeployTargets.length > 0 ? ` ${failedDeployTargets.length}` : ''}
              </Button>
              ) : null}
              {canManageConsole ? (
              <Button
                variant="ghost"
                size="sm"
                onPointerEnter={warmMonitoringDialog}
                onFocus={warmMonitoringDialog}
                onClick={() => setOpsDrawerOpen(true)}
                title={perfCriticals.length > 0
                  ? `运维健康告警：${perfCriticals[0].message}${perfCriticals.length > 1 ? `（共 ${perfCriticals.length} 条，点击查看）` : ''}`
                  : '运维（性能 / 执行器 / 活动 / 运维操作）'}
                className={perfCriticals.length > 0 ? 'relative text-bad ring-1 ring-bad/45 ' : undefined}
              >
                <Activity />
                运维
                {perfCriticals.length > 0 ? (
                  <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-destructive" aria-hidden />
                ) : null}
              </Button>
              ) : null}
              <BranchLifecycleControls projectId={projectId} showArchived={showArchived} archivedCount={archivedCount}
                onToggleArchive={() => { setShowArchived(value => !value); setSelectedBranchIds([]); setActiveTagFilter(null); }}
                damagedCount={damagedContainerCount} damagedBusy={cleanupDamagedRunning} onDamaged={() => void cleanupDamagedContainers()}
                onRefresh={async () => { setSelectedBranchIds([]); await refresh(false, false, true); }} onToast={setToast} canManage={canManageConsole}>
                <DropdownItem asChild href={`/dts?project=${encodeURIComponent(projectId)}`}><Database />数据同步</DropdownItem>
                <DropdownItem asChild href={`/code-reviews?project=${encodeURIComponent(projectId)}`}><SearchCode />代码审查</DropdownItem>
                {canManageConsole ? <>
                  <DropdownItem asChild href={`/branch-topology?project=${encodeURIComponent(projectId)}`}><Network />服务拓扑</DropdownItem>
                  <DropdownItem asChild href={`/settings/${encodeURIComponent(projectId)}`}><Settings />项目设置</DropdownItem>
                </> : null}
                <DropdownItem asChild href="/project-list"><ArrowLeft />项目列表</DropdownItem>
              </BranchLifecycleControls>
              {streamState === 'offline' || streamState === 'recovering' ? (
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => void refresh(false, true)}
                  aria-label="重新拉取(SSE 已中断)"
                  title="实时连接中断,点击手动刷新"
                  className="text-warn hover:text-warn"
                >
                  <RefreshCw />
                  <span className="md:hidden">手动刷新</span>
                </Button>
              ) : null}
            </>
          }
        />
      }
    >
      <Workspace fluid>
        {/* Hero: search-or-paste branch with autocomplete dropdown — replaces
            the old left "tracked / remote" two-list panel which the user
            said wasn't useful. Daily flow: focus the input, see all branches,
            type a few characters, click a row OR press Enter to preview. */}
        <div key={projectId} className={masterRailOpen ? 'cds-branch-master-rail' : undefined}>
        {state.status === 'ok' && masterRailOpen ? (
          <div
            data-testid="master-rail-search-dock"
            data-keep-drawer-open
            className="cds-master-rail-search-dock"
          >
            {renderBranchSearchBox('rail')}
          </div>
        ) : null}
        {state.status === 'loading' ? <BranchListSkeleton /> : null}
        {state.status === 'unavailable' ? (
          <div className="mt-6 rounded-lg border border-border bg-card p-6" role="status">
            <h2 className="text-lg font-semibold">项目不可用</h2>
            <p className="mt-2 text-sm text-muted-foreground">{state.message}</p>
            <Button asChild variant="outline" size="sm" className="mt-4">
              <Link to="/project-list">返回项目列表</Link>
            </Button>
          </div>
        ) : null}
        {state.status === 'error' ? (
          <div className="mt-6">
            <ListReadErrorPanel error={state} onRetry={() => { markRetry(); void refresh(true); }} />
          </div>
        ) : null}

        {state.status === 'ok' && !canOpenPreview ? <p role="status" className="mt-4 text-sm text-muted-foreground">{MEMBER_PREVIEW_MODE_NOTICE}</p> : null}
        {state.status === 'ok' && state.projectWarning ? (
          <div className="mt-6 rounded-md border border-warn/35 bg-warn-soft px-4 py-3 text-sm text-warn">
            {state.projectWarning}
          </div>
        ) : null}

        {state.status === 'ok' && state.project.cloneStatus && state.project.cloneStatus !== 'ready' ? (
          <div className="mt-6 rounded-md border border-warn/40 bg-warn-soft px-4 py-3 text-sm text-warn">
            当前项目仓库状态为 {state.project.cloneStatus}，克隆完成前不能创建或部署分支。
            {state.project.cloneError ? <span className="ml-2">{state.project.cloneError}</span> : null}
          </div>
        ) : null}

        {/* Branch tile grid — keeps cards readable while filling wider screens
            with more columns before falling back to stretched rows. */}
        {state.status === 'ok' ? (
          <div className={masterRailOpen ? 'mt-0' : 'mt-6'}>
            {/* 统计、视图和标签共用骨架已预留的工具条，返回数据不会再插入一行挤下卡片。 */}
            {branches.length > 0 || viewPreferencesKey ? (
              /* 一句话汇总（2026-09-29）：先说「所以呢」——几个要处理、几个在动——再把每张卡都
                 重复的共享基础设施、全项目共用的构建槽收到这里说一次。 */
              <BranchListOverview summary={
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1" data-branch-task-summary>
                  <h2 className="text-[1.625rem] font-semibold leading-7 tracking-tight text-foreground">
                    {showArchived ? (
                      `${branchOverview.total} 个归档分支`
                    ) : statusFilter !== 'all' ? (
                      <button
                        type="button"
                        onClick={() => setStatusFilter('all')}
                        className="rounded transition-opacity hover:opacity-80"
                        title="点击恢复查看全部分支"
                      >
                        {branchOverview.total} 个分支
                      </button>
                    ) : (
                      `${branchOverview.total} 个分支`
                    )}
                  </h2>
                  <p className="flex flex-wrap gap-x-3 gap-y-1 text-sm leading-5 text-muted-foreground">
                    {showArchived ? <span>保留 30 天，可恢复</span> : null}
                    {branchOverview.parts.map((part) => {
                      const filterKey: BranchQuickStatusFilter =
                        part.text.includes('出错') ? 'error'
                          : part.text.includes('在构建') ? 'building'
                            : part.text.includes('排队') ? 'queued'
                              : part.text.includes('运行中') ? 'running'
                                : 'dormant';
                      const active = statusFilter === filterKey;
                      return (
                        <button
                          key={part.text}
                          type="button"
                          aria-pressed={active}
                          data-branch-status-filter={filterKey}
                          onClick={() => setStatusFilter((cur) => (cur === filterKey ? 'all' : filterKey))}
                          title={active ? '再次点击恢复显示全部分支' : `点击仅筛选：${part.text}`}
                          className={`rounded px-1 -mx-1 leading-5 transition-colors ${
                            active
                              ? filterKey === 'error'
                                ? 'bg-destructive/15 font-semibold text-destructive ring-1 ring-destructive/40'
                                : filterKey === 'building' || filterKey === 'queued'
                                  ? 'bg-info-soft font-semibold text-info ring-1 ring-info/40'
                                  : 'bg-primary/15 font-semibold text-foreground ring-1 ring-primary/45'
                              : part.tone === 'plain'
                                ? 'hover:bg-[hsl(var(--surface-sunken))] hover:text-foreground'
                                : 'font-medium text-foreground hover:bg-[hsl(var(--surface-sunken))]'
                          }`}
                        >
                          {part.text}
                        </button>
                      );
                    })}
                  </p>
                </div>
              }>
                  <div className={masterRailOpen ? 'hidden 2xl:contents' : 'contents'}>
                  {branchOverview.sharedInfra.length > 0 ? (() => {
                    const broken = branchOverview.sharedInfra.filter((resource) => resource.status === 'error');
                    const stopped = branchOverview.sharedInfra.filter((resource) => resource.status !== 'running' && resource.status !== 'error');
                    return (
                      <details className="relative max-w-full" onKeyDown={event => { if (event.key === 'Escape') event.currentTarget.open = false; }} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}>
                        <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/50 px-2.5 text-xs">
                          <span className="font-medium">共享基础设施 {branchOverview.sharedInfra.length}</span>
                          <span className={broken.length ? 'font-medium text-destructive' : stopped.length ? 'text-muted-foreground' : 'text-ok'}>{broken.length ? `${broken.length} 个异常` : stopped.length ? `${stopped.length} 个未运行` : '全部运行中'}</span>
                          <ChevronDown className="h-3.5 w-3.5" />
                        </summary>
                        <ul className="absolute right-0 top-full z-50 mt-1 min-w-[17rem] max-w-[calc(100vw-3rem)] space-y-2 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] p-3 text-sm shadow-lg">
                          {branchOverview.sharedInfra.map(resource => <li key={resource.id} className="flex flex-wrap items-center gap-2"><ResourceIcon resource={resource} className="h-4 w-4" /><span>{resource.displayName}</span><span className="font-mono">{resource.port ? `:${resource.port}` : ''}</span><span className="text-muted-foreground">{resource.status === 'running' ? '运行中' : resource.status === 'error' ? '异常' : '未运行'}</span></li>)}
                        </ul>
                      </details>
                    );
                  })() : null}
                  {branchOverview.slot ? (
                    <span
                      className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/50 px-2.5 text-xs text-muted-foreground"
                      title="构建并发闸：同时在构建的分支数有上限，满了之后新的部署排队等空位；排队时间不计入构建耗时"
                    >
                      <span className="font-medium text-foreground">构建槽</span>
                      <span className="font-mono text-info">{branchOverview.slot.active}/{branchOverview.slot.max}</span>
                      <span>进行中 · 排队 {branchOverview.queued}</span>
                    </span>
                  ) : null}
                  {/* 自动提交者视图只读分类，沿用个人视图记忆，不写项目共享分组。 */}
                  </div>
                  <div className="inline-flex shrink-0 gap-0.5 rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/50 p-[3px]" role="group" aria-label="分支视图">
                    {viewSettings.views.slice(0, 3).map((view) => (
                      <button
                        key={view.id}
                        type="button"
                        aria-pressed={selectedView.id === view.id}
                        data-branch-view-toggle={view.id}
                        disabled={!viewPreferencesKey}
                        className={`h-7 max-w-40 truncate rounded-md px-3 text-[0.8125rem] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 ${selectedView.id === view.id ? 'bg-[hsl(var(--surface-raised))] font-semibold text-foreground shadow-[0_0_0_1px_hsl(var(--hairline-strong))]' : 'text-muted-foreground hover:text-foreground'}`}
                        onClick={() => setViewMode(view.id)}
                      >
                        {view.name}
                      </button>
                    ))}
                    {viewSettings.views.length > 3 ? <DropdownMenu trigger={
                      <Button size="sm" variant="ghost" className={`h-7 max-w-40 ${viewSettings.views.slice(3).some((view) => view.id === selectedView.id) ? 'bg-accent font-semibold' : 'text-muted-foreground'}`}>
                        <span className="truncate">{viewSettings.views.slice(3).some((view) => view.id === selectedView.id) ? selectedView.name : '更多分类'}</span><ChevronDown />
                      </Button>
                    }>
                      <DropdownLabel>其他分类</DropdownLabel>
                      {viewSettings.views.slice(3).map((view) => <DropdownItem key={view.id} onSelect={() => setViewMode(view.id)}><span className="min-w-0 truncate">{view.name}</span>{selectedView.id === view.id ? <CheckCircle2 className="ml-auto h-4 w-4 shrink-0" /> : null}</DropdownItem>)}
                    </DropdownMenu> : null}
                  </div>
                  <div className={masterRailOpen ? 'hidden 2xl:contents' : 'contents'}>
                  <Button type="button" variant="outline" size="sm" className="h-8" disabled={!viewPreferencesKey} onClick={() => setViewManagerOpen(true)} data-branch-view-manage><Settings />管理分类</Button>
                  {viewMode === 'groups' && groupsReadOnly ? (
                    <span
                      className="inline-flex h-8 items-center rounded-md border border-dashed border-border px-2.5 text-xs text-muted-foreground"
                      title={canManageConsole ? '这是从父实例镜像来的项目，分组跟着镜像走，要在父实例上改' : '分组仅供查看，修改请联系系统所有者'}
                      data-branch-groups-readonly
                    >
                      {canManageConsole ? '分组只读（镜像项目）' : '分组只读（仅系统所有者可编辑）'}
                    </span>
                  ) : viewMode === 'groups' && groupList.length > 0 ? (
                    <DropdownMenu
                      width={240}
                      trigger={(
                        <Button type="button" variant="outline" size="sm" className="h-8" data-branch-group-manage>
                          <Users />
                          管理分组
                        </Button>
                      )}
                    >
                      <DropdownLabel>编辑分组</DropdownLabel>
                      {groupList.map((group) => (
                        <DropdownItem
                          key={group.id}
                          onSelect={() => openExistingGroupEditor(group)}
                        >
                          <Pencil className="h-4 w-4 shrink-0" />
                          <span className="min-w-0 truncate">{group.name}</span>
                        </DropdownItem>
                      ))}
                      <DropdownDivider />
                      <DropdownItem onSelect={openNewGroupEditor} disabled={groupList.length >= BRANCH_GROUP_LIMITS.groups}>
                        <Plus className="h-4 w-4 shrink-0" />
                        {groupList.length >= BRANCH_GROUP_LIMITS.groups ? `新建分组（已到 ${BRANCH_GROUP_LIMITS.groups} 个上限）` : '新建分组'}
                      </DropdownItem>
                    </DropdownMenu>
                  ) : null}
                  </div>
                {allTags.length > 0 ? (
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-xs text-muted-foreground">标签:</span>
                    {allTags.map((tag) => {
                      const active = activeTagFilter === tag;
                      return (
                        <button
                          key={tag}
                          type="button"
                          onClick={() => setActiveTagFilter(active ? null : tag)}
                          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs transition-colors ${
                            active
                              ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/20'
                              : 'border-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground'
                          }`}
                          title={active ? '清除过滤' : `按 #${tag} 过滤`}
                        >
                          <Tags className="h-3 w-3" />
                          <span>#{tag}</span>
                          {active ? <X className="h-3 w-3" /> : null}
                        </button>
                      );
                    })}
                    {activeTagFilter ? (
                      <span className="text-xs text-muted-foreground">
                        共 {sortedBranches.length} 个分支
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </BranchListOverview>
            ) : null}
            {branches.length > 0 || viewPreferencesKey ? (
              <div className={masterRailOpen ? 'mb-4 flex min-h-8 flex-wrap items-center justify-between gap-1.5' : 'mb-4 flex h-8 items-center justify-between gap-2'} data-testid="branch-quick-filter-bar" data-keep-drawer-open>
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  {!masterRailOpen ? (
                    <div className="relative flex h-8 min-w-0 max-w-[15.5rem] flex-1 items-center rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-2.5 focus-within:border-primary sm:max-w-[17.5rem]">
                      <Search className="mr-2 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <input
                        type="search"
                        value={gridFilterQuery}
                        onChange={(event) => setGridFilterQuery(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape' && gridFilterQuery) {
                            event.stopPropagation();
                            setGridFilterQuery('');
                          }
                        }}
                        placeholder="过滤：名称 / 作者 / SHA / :端口 / #PR…"
                        aria-label="即时过滤当前分支列表"
                        className="h-full w-full min-w-0 bg-transparent text-xs font-medium text-foreground outline-none placeholder:font-normal placeholder:text-muted-foreground"
                      />
                      {gridFilterQuery ? (
                        <button
                          type="button"
                          onClick={() => setGridFilterQuery('')}
                          className="ml-1 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-[hsl(var(--surface-sunken))] hover:text-foreground"
                          title="清空过滤条件"
                          aria-label="清空过滤条件"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  <div
                    className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/55 p-0.5 text-xs"
                    role="group"
                    aria-label="分支展示密度"
                    data-testid="branch-density-switcher"
                  >
                    <button
                      type="button"
                      aria-pressed={listDensity === 'cards'}
                      onClick={() => persistListDensity('cards')}
                      title="标准卡片网格"
                      className={`inline-flex h-7 items-center gap-1 rounded px-2 font-medium transition-colors ${
                        listDensity === 'cards'
                          ? 'bg-[hsl(var(--surface-raised))] font-semibold text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <LayoutGrid className="h-3.5 w-3.5 shrink-0" />
                      <span className={masterRailOpen ? 'hidden 2xl:inline' : 'hidden sm:inline'}>卡片</span>
                    </button>
                    <button
                      type="button"
                      aria-pressed={listDensity === 'compact'}
                      onClick={() => persistListDensity('compact')}
                      title="高密度紧凑巡检列表（30+ 分支一屏直览）"
                      className={`inline-flex h-7 items-center gap-1 rounded px-2 font-medium transition-colors ${
                        listDensity === 'compact'
                          ? 'bg-[hsl(var(--surface-raised))] font-semibold text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <List className="h-3.5 w-3.5 shrink-0" />
                      <span className={masterRailOpen ? 'hidden 2xl:inline' : 'hidden sm:inline'}>紧凑</span>
                    </button>
                  </div>

                  {!showArchived ? (
                    <button
                      type="button"
                      aria-pressed={batchSelectMode || selectedBranchIds.length > 0}
                      data-testid="branch-batch-toggle"
                      onClick={() => {
                        if (batchSelectMode || selectedBranchIds.length > 0) {
                          setBatchSelectMode(false);
                          setSelectedBranchIds([]);
                        } else {
                          setBatchSelectMode(true);
                        }
                      }}
                      className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors ${
                        batchSelectMode || selectedBranchIds.length > 0
                          ? 'border-primary/50 bg-primary/10 font-semibold text-primary'
                          : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] text-muted-foreground hover:text-foreground'
                      }`}
                      title="开启批量勾选：可一键批量停止闲置分支腾容量或批量重部署"
                    >
                      <CheckSquare className="h-3.5 w-3.5 shrink-0" />
                      <span className={masterRailOpen ? 'hidden 2xl:inline' : 'hidden lg:inline'}>批量选择</span>
                      {selectedBranchIds.length > 0 ? (
                        <span className="font-mono font-semibold tabular-nums">({selectedBranchIds.length})</span>
                      ) : null}
                    </button>
                  ) : null}

                  {(statusFilter !== 'all' || effectiveGridFilterQuery !== '') ? (
                    <div className={masterRailOpen ? 'flex shrink-0 items-center gap-1.5 text-xs' : 'hidden shrink-0 items-center gap-1.5 text-xs sm:flex'}>
                      <span className="font-mono font-semibold text-primary tabular-nums">
                        {sortedBranches.length}/{branches.length}
                      </span>
                      <button
                        type="button"
                        onClick={() => { setStatusFilter('all'); setGridFilterQuery(''); setManualBranchName(''); }}
                        className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                      >
                        重置
                      </button>
                    </div>
                  ) : null}
                </div>

                <div className={masterRailOpen ? 'hidden shrink-0 items-center gap-1.5 2xl:flex' : 'flex shrink-0 items-center gap-1.5'}>
                  {!showArchived && branches.some((b) => b.isFavorite) ? (
                    <button
                      type="button"
                      aria-pressed={statusFilter === 'favorite'}
                      data-branch-status-filter="favorite"
                      onClick={() => setStatusFilter((cur) => (cur === 'favorite' ? 'all' : 'favorite'))}
                      title="仅看收藏分支"
                      className={`hidden h-8 items-center gap-1 rounded-md border px-2.5 text-xs font-medium transition-colors md:inline-flex ${
                        statusFilter === 'favorite'
                          ? 'border-warn/50 bg-warn-soft font-semibold text-warn'
                          : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <Star className="h-3.5 w-3.5 shrink-0" />
                      <span>收藏 {branches.filter((b) => b.isFavorite).length}</span>
                    </button>
                  ) : null}
                  {!showArchived && state.status === 'ok' && state.capacity && state.capacity.maxContainers > 0 ? (() => {
                    const used = state.capacity.runningContainers;
                    const max = state.capacity.maxContainers;
                    const high = used / max >= 0.78;
                    const activeIdle = statusFilter === 'idle12h';
                    return (
                      <button
                        type="button"
                        aria-pressed={activeIdle}
                        data-testid="branch-capacity-pill"
                        onClick={() => {
                          if (idleOver12hBranches.length > 0) {
                            setStatusFilter((cur) => (cur === 'idle12h' ? 'all' : 'idle12h'));
                          } else if (canManageConsole) {
                            setOpsDrawerOpen(true);
                          }
                        }}
                        title={
                          idleOver12hBranches.length > 0
                            ? `容器水位 ${used}/${max} · 点击筛选 ${idleOver12hBranches.length} 个闲置超 12h 的运行分支以释放容量`
                            : `容器水位 ${used}/${max}`
                        }
                        className={`hidden h-8 items-center gap-1 rounded-md border px-2.5 font-mono text-xs transition-colors sm:inline-flex ${
                          activeIdle || high
                            ? 'border-warn/50 bg-warn-soft font-semibold text-warn'
                            : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <span>容器 {used}/{max}</span>
                        {idleOver12hBranches.length > 0 ? (
                          <span className="font-sans">· 闲置 {idleOver12hBranches.length}</span>
                        ) : null}
                      </button>
                    );
                  })() : null}
                </div>
              </div>
            ) : null}
            {branches.length === 0 ? (
              <div className="cds-surface-raised cds-hairline px-8 py-16">
                <div className="mx-auto flex max-w-md flex-col items-center text-center">
                  {state.status === 'ok' && state.buildProfilesLoaded && state.buildProfiles.length === 0 && canManageConsole ? (
                    // 波5:项目还没有构建配置(webhook 自动 clone / 建时没勾服务)→
                    // 先引导「检测技术栈」,否则即便建了分支也无从部署。
                    <>
                      <div className="flex h-14 w-14 items-center justify-center rounded-full bg-primary/10 text-primary">
                        <Server className="h-6 w-6" />
                      </div>
                      <h2 className="mt-5 text-lg font-semibold">项目还没有构建配置</h2>
                      <p className="mt-2 max-w-sm text-sm leading-6 text-muted-foreground">
                        CDS 可以扫描已克隆的代码，按真实技术栈自动生成构建配置——不用手写。生成后即可创建分支预览。
                      </p>
                      <Button className="mt-5" onClick={() => setDetectStackOpen(true)}>
                        <Server />
                        检测技术栈
                      </Button>
                      <p className="mt-3 text-xs text-muted-foreground">
                        也可以在顶部搜索框直接粘贴分支名先建分支，稍后到「项目设置」手动配置。
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="flex h-14 w-14 items-center justify-center rounded-full bg-primary/10 text-primary">
                        <GitBranch className="h-6 w-6" />
                      </div>
                      <h2 className="mt-5 text-lg font-semibold">还没有分支</h2>
                      <p className="mt-2 max-w-sm text-sm leading-6 text-muted-foreground">
                        {state.buildProfilesLoaded && state.buildProfiles.length === 0 && !canManageConsole
                          ? '请联系系统所有者完成项目构建配置，再创建分支预览。'
                          : '在顶部搜索框粘贴远程分支名，或在下拉中选择已有远程分支，CDS 会自动创建工作树并打开预览。'}
                      </p>
                    </>
                  )}
                </div>
              </div>
            ) : sortedBranches.length === 0 ? (
              <div className="cds-surface-raised cds-hairline rounded-lg px-6 py-12 text-center">
                <div className="text-sm font-semibold text-foreground">没有匹配当前筛选条件的分支</div>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  可清空过滤词恢复全部 {branches.length} 个分支，或直接在顶部搜索栏按回车拉取远程分支新建预览。
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-4"
                  onClick={() => {
                    setStatusFilter('all');
                    setGridFilterQuery('');
                    setManualBranchName('');
                    setActiveTagFilter(null);
                  }}
                >
                  重置筛选条件（共 {branches.length} 个分支）
                </Button>
              </div>
            ) : (
              automaticView ? (
                <div className="flex flex-col gap-5" data-branch-submitters-view={viewMode === 'submitters' ? '' : undefined} data-branch-auto-view={selectedView.id}>
                  <p className="px-2 text-xs text-muted-foreground">
                    {BRANCH_VIEW_SOURCES[viewMode].description}{viewMode === 'tag-prefix' ? ` 当前前缀：${selectedView.tagPrefix}` : ''}
                  </p>
                  {automaticSections.map(({ group, branches: list }) => renderGroupSection(null, list, group))}
                </div>
              ) : viewMode === 'groups' ? (
                <div className="flex flex-col gap-4" data-branch-view="groups">
                  {/* 拖拽 / 菜单移组是先乐观挪卡、再排队落盘；落盘慢时（上限 30 秒）要让人看见「还没存住」，
                      否则看着已经完成，超时后又被撤回，像是自己弹回去的（Codex P2，PR #1647） */}
                  {groupsSaving && !groupEditor ? (
                    <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground" role="status" data-groups-saving>
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
                      <span>正在保存分组，存好前刷新页面会丢掉这次调整</span>
                    </div>
                  ) : null}
                  {groupsSaveError ? (
                    <div className="flex items-center gap-3 rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-warn" role="alert">
                      <span className="min-w-0 flex-1">{groupsSaveError}</span>
                      <button type="button" className="shrink-0 text-xs underline-offset-2 hover:underline" onClick={() => setGroupsSaveError('')}>知道了</button>
                    </div>
                  ) : null}
                  {groupsLoadError ? (
                    <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive" role="alert">
                      分组读取失败：{groupsLoadError}。刷新页面重试；在此之前可切回「按状态」查看全部分支。
                    </div>
                  ) : !branchGroups ? (
                    <ContentLoading label="读取分支分组" />
                  ) : groupList.length === 0 && groupsReadOnly ? (
                    <div className="px-2 text-sm text-muted-foreground">{canManageConsole ? '这是从父实例镜像来的项目，父实例上还没有建分组；分组要在父实例上建。' : '项目还没有分组，请联系系统所有者创建；你可以按状态查看分支。'}</div>
                  ) : groupList.length === 0 ? (
                    <BranchGroupSuggestions
                      /* 建出来的前缀规则作用于项目全部分支，建议也按全部分支数（Codex P2，PR #1647） */
                      branches={branches}
                      saving={groupsSaving}
                      error={groupsSaveError}
                      draft={suggestionDraft}
                      onDraftChange={setSuggestionDraft}
                      onCreate={(created) => { void saveBranchGroups((groups) => [...groups, ...created]); }}
                      onBlank={openNewGroupEditor}
                    />
                  ) : (
                    <>
                      {groupedBranches.sections.map(({ group, branches: list }) => renderGroupSection(group, list))}
                      {renderGroupSection(null, groupedBranches.ungrouped)}
                    </>
                  )}
                </div>
              ) : listDensity === 'compact' && !showArchived ? (
                renderCompactBranchTable(sortedBranches)
              ) : (
              <>
                  {activeBranches.length > 0 ? (
                    <div className="cds-branch-card-grid">
                      {activeBranches.map(renderBranchTile)}
                    </div>
                  ) : null}
                  {dormantBranches.length > 0 ? (
                    <section className={activeBranches.length > 0 ? 'mt-8' : ''} aria-label="未运行的分支">
                      <div className="flex min-w-0 items-center gap-3">
                        <button
                          type="button"
                          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:border-[hsl(var(--hairline-strong))] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                          aria-expanded={!dormantCollapsed || statusFilter === 'dormant' || effectiveGridFilterQuery !== ''}
                          onClick={() => {
                            const next = !dormantCollapsed;
                            setDormantCollapsed(next);
                            try { localStorage.setItem(DORMANT_COLLAPSED_KEY, next ? '1' : '0'); } catch { /* 隐私模式：只影响记忆，不影响开合 */ }
                          }}
                        >
                          <ChevronDown className={`h-3.5 w-3.5 transition-transform ${dormantCollapsed && statusFilter !== 'dormant' && effectiveGridFilterQuery === '' ? '-rotate-90' : ''}`} aria-hidden />
                          {dormantBranches.every((branch) => canQuickStartBranch(branch)) ? '已停止' : '未运行'} · {dormantBranches.length}
                        </button>
                        <span className="min-w-0 truncate text-xs text-muted-foreground">
                          {dormantBranches.some((branch) => canQuickStartBranch(branch))
                            ? '容器保留，点卡片右下角「一键启动」秒级恢复，不拉代码、不重建镜像'
                            : '推送代码或在分支详情里手动部署后启动'}
                        </span>
                        <span className="h-px min-w-6 flex-1 bg-[hsl(var(--hairline))]" aria-hidden />
                      </div>
                      {(!dormantCollapsed || statusFilter === 'dormant' || effectiveGridFilterQuery !== '') ? (
                        <div className="cds-branch-card-grid mt-4">
                          {dormantBranches.map(renderBranchTile)}
                        </div>
                      ) : null}
                    </section>
                  ) : null}
                </>
              )
            )}
          </div>
        ) : null}

        </div>

        {/* Ops drawer — slide-in panel for capacity / hosts / executors /
            batch / activity. Triggered by the "运维" button in the topbar. */}
        {/* Branch detail drawer — opens when 详情 is clicked on a card.
            Avoids the page navigation the user explicitly asked us to skip
            ("能在一个页面完成的，切勿跳转页面"). */}
        {viewManagerOpen && viewPreferencesKey ? <BranchViewManagerDialog
          key={viewPreferencesKey}
          settings={viewSettings}
          onApply={saveViewPreferences}
          onClose={() => setViewManagerOpen(false)}
        /> : null}
        <BranchGroupEditorDialog
          open={Boolean(groupEditor) && !groupsReadOnly}
          initial={groupEditor?.group ?? null}
          isNew={Boolean(groupEditor?.isNew)}
          groups={groupList}
          /* 规则保存后作用于项目全部分支，预览也得按全部算——标签筛选开着时 sortedBranches 只剩一部分（Codex P2，PR #1647） */
          branches={branches}
          tags={allBranchTags}
          updatedAt={branchGroups?.updatedAt ?? null}
          updatedBy={branchGroups?.updatedBy ?? null}
          saving={groupsSaving}
          error={groupsSaveError}
          onClose={() => setGroupEditor(null)}
          onSave={(group) => {
            void saveBranchGroups((groups) => (
              groups.some((item) => item.id === group.id)
                ? groups.map((item) => (item.id === group.id ? group : item))
                : [...groups, group]
            // 只关「这次保存的那个」编辑器：保存慢时用户可能已取消并打开了另一个组，不能把它一起关掉（Codex P2，PR #1647）
            )).then((ok) => { if (ok) setGroupEditor((current) => (current?.group.id === group.id ? null : current)); });
          }}
          onDelete={(groupId) => {
            void saveBranchGroups((groups) => groups.filter((item) => item.id !== groupId))
              .then((ok) => { if (ok) setGroupEditor((current) => (current?.group.id === groupId ? null : current)); });
          }}
        />
        <ReleaseBranchDialog
          branch={state.status === 'ok' && releaseBranchId ? state.branches.find((b) => b.id === releaseBranchId) || null : null}
          previewUrl={(() => {
            if (state.status !== 'ok' || !releaseBranchId) return '';
            const target = state.branches.find((b) => b.id === releaseBranchId);
            if (!target) return '';
            return branchPreviewUrls(target)[0] || '';
          })()}
          onClose={() => setReleaseBranchId(null)}
          onToast={setToast}
        />
        <DatabaseDirectoryDialog open={databaseDirectoryOpen} onOpenChange={setDatabaseDirectoryOpen} entries={databaseDirectoryEntries} loading={state.status !== 'ok'} onOpen={(entry, detailTab) => {
          setDatabaseDirectoryOpen(false);
          void showDrawer(entry.branchId, () => {
            setDetailDrawerLogFocus(null);
            setDetailDrawerResourceFocus({ resourceId: entry.resource.id, detailTab, directWorkbench: detailTab === 'data' });
            setDetailDrawerBranchId(entry.branchId);
          });
        }} />
        {(batchSelectMode || selectedBranches.length > 0) && !showArchived ? (
          <div
            data-testid="branch-bulk-action-bar"
            data-keep-drawer-open
            className={`fixed bottom-4 z-40 flex flex-wrap items-center gap-2.5 rounded-xl border border-primary/45 bg-[hsl(var(--surface-raised))] px-4 py-2.5 text-xs shadow-2xl ${
              masterRailOpen
                ? 'left-4 max-w-[calc(100vw-2rem)] md:left-[4.5rem] md:right-[calc(66.6667vw+1rem)] md:mx-auto md:w-fit md:max-w-[calc(33.3333vw-5.5rem)]'
                : 'left-1/2 max-w-[calc(100vw-2rem)] -translate-x-1/2'
            }`}
          >
            <div className="flex items-center gap-2">
              <span className="font-semibold text-foreground">
                已选 <span className="font-mono text-primary">{selectedBranches.length}</span> 个分支
              </span>
              {(() => {
                const releasableSlots = selectedBranches.reduce((sum, b) => sum + runningServiceCount(b), 0);
                return releasableSlots > 0 ? (
                  <span className="rounded border border-ok/35 bg-ok-soft px-2 py-0.5 font-mono font-semibold text-ok">
                    可释放 {releasableSlots} 个运行容器
                  </span>
                ) : null;
              })()}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/70 px-2 py-1 font-medium text-muted-foreground hover:text-foreground"
                onClick={() => setSelectedBranchIds(sortedBranches.filter((b) => !b.archive).map((b) => b.id))}
              >
                全选当前 ({sortedBranches.filter((b) => !b.archive).length})
              </button>
              {idleOver12hBranches.length > 0 ? (
                <button
                  type="button"
                  className="rounded border border-warn/40 bg-warn-soft px-2 py-1 font-medium text-warn"
                  onClick={() => setSelectedBranchIds(idleOver12hBranches.map((b) => b.id))}
                >
                  选闲置 &gt;12h ({idleOver12hBranches.length})
                </button>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={selectedBranches.filter((b) => runningServiceCount(b) > 0).length === 0}
                onClick={() => void runBulkAction('批量停止释放容量', selectedBranches.filter((b) => runningServiceCount(b) > 0), stopBranch)}
              >
                <PowerOff />
                批量停止
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={selectedBranches.length === 0}
                onClick={() => void runBulkAction('批量重新部署', selectedBranches, (b) => deployBranch(b, false, null))}
              >
                <RotateCw />
                批量重部署
              </Button>
              {canManageConsole ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onPointerEnter={warmMonitoringDialog}
                  onFocus={warmMonitoringDialog}
                  onClick={() => setOpsDrawerOpen(true)}
                >
                  <Activity />
                  运维批量台
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setSelectedBranchIds([]);
                  setBatchSelectMode(false);
                }}
              >
                <X />
                关闭
              </Button>
            </div>
          </div>
        ) : null}

        {detailDrawerBranchId && (
          <Suspense fallback={<ContentLoading variant="panel" label="读取分支详情" className="pointer-events-none fixed right-4 top-4 z-50 w-64 rounded-lg bg-background p-4 shadow-lg" />}>
            <BranchDetailDrawer
              open={!!detailDrawerBranchId}
              branchId={detailDrawerBranchId}
              initialBranch={
                state.status === 'ok' && detailDrawerBranchId
                  ? (state.branches.find((b) => b.id === detailDrawerBranchId) ?? null)
                  : null
              }
              onEffectiveWideChange={setDrawerEffectiveWide}
              initialTab={
                detailDrawerLogFocus
                  ? detailDrawerLogFocus.tab
                  : restoredRelationTask?.branchId === detailDrawerBranchId
                    ? 'overview'
                    : returnToBranchSettings && detailDrawerBranchId === returnBranchId
                      ? 'config'
                      : undefined
              }
              initialConfigSection={returnToBranchSettings && detailDrawerBranchId === returnBranchId ? 'settings' : undefined}
              initialLogProfileId={detailDrawerLogFocus?.profileId ?? null}
              initialLogIssuesOnly={detailDrawerLogFocus?.issuesOnly ?? false}
              focusNonce={detailDrawerLogFocus?.nonce ?? 0}
              branchNav={(() => {
                const navList = sortedBranches.length > 0 ? sortedBranches : baseSortedBranches;
                const idx = navList.findIndex((b) => b.id === detailDrawerBranchId);
                if (idx < 0 || navList.length <= 1) return null;
                const prev = idx > 0 ? navList[idx - 1] : null;
                const next = idx < navList.length - 1 ? navList[idx + 1] : null;
                const ctx: BranchDrawerNavContext = {
                  currentIndex: idx,
                  total: navList.length,
                  prevLabel: prev?.branch,
                  nextLabel: next?.branch,
                  onPrev: prev ? () => openBranchDetail(prev.id) : undefined,
                  onNext: next ? () => openBranchDetail(next.id) : undefined,
                  items: navList.map((b) => {
                    const st = summarizeBranchStates([b], actions, projectProfileIds);
                    return {
                      id: b.id,
                      label: b.branch,
                      status: b.status,
                      runningServices: runningServiceCount(b),
                      totalServices: serviceCount(b),
                      prNumber: b.githubPrNumber,
                      isError: st.errored > 0,
                      isDormant: st.dormant > 0,
                    };
                  }),
                  onSelect: (id) => openBranchDetail(id),
                };
                return ctx;
              })()}
              projectId={projectId}
              onOpenRelations={openRelations}
              initialRelationExpanded={pendingRelationExpanded && restoredRelationTask?.branchId === detailDrawerBranchId}
              onRelationRestoreConsumed={() => setPendingRelationExpanded(false)}
              deployments={deployments}
              activityEvents={activityEvents}
              previewUrl={(() => {
                // Compute preview URL once at the call site so the Drawer
                // doesn't need to load /api/config separately. running 时
                // 直接给 Drawer 顶部展示 URL chip(Week 4.8 Round 4b)。
                if (state.status !== 'ok' || !detailDrawerBranchId) return '';
                const target = state.branches.find((b) => b.id === detailDrawerBranchId);
                if (!target) return '';
                // 父实例镜像来的分支：地址是父实例算好的，本实例的域名推不出它
                if (target.mirror?.previewUrl) return target.mirror.previewUrl;
                if (state.previewMode === 'simple') return simplePreviewUrl(state.config);
                return multiPreviewUrl(target, state.config);
              })()}
              previewMode={state.status === 'ok' ? state.previewMode : 'multi'}
              initialResourceId={detailDrawerResourceFocus?.resourceId || null}
              initialResourceDetailTab={detailDrawerResourceFocus?.detailTab || null}
              resourceWorkbenchDirect={detailDrawerResourceFocus?.directWorkbench || false}
              branchStatus={(() => {
                if (state.status !== 'ok' || !detailDrawerBranchId) return undefined;
                const target = state.branches.find((b) => b.id === detailDrawerBranchId);
                return target?.status;
              })()}
              onClose={closeBranchDetail}
              onToast={setToast}
              onActionComplete={() => void refresh()}
              onRelease={(branchId) => setReleaseBranchId(branchId)}
            />
          </Suspense>
        )}

        {state.status === 'ok' && opsDrawerOpen ? (
          <MonitoringDialog
            open={opsDrawerOpen}
            takeHealth={canManageConsole && relationActor ? healthRead.take : undefined}
            onOpenChange={setOpsDrawerOpen}
            projectId={projectId}
            projectName={title}
            opsTabs={[
              {
                value: 'cleanup',
                label: '清理',
                icon: <Trash2 className="h-4 w-4 shrink-0" />,
                content: (
                  <div className="space-y-4">
                    {/* 2026-06-22:运维操作拆多个页签 + 抽屉化。清理页签承载孤儿/停止
                        分支清理 + 批量运维（部署/拉取/停止/收藏/重置异常/删除）。 */}
                    {/* 2026-05-07:孤儿容器清理 — 用户反馈"删除分支后过时容器还在面板上,
                        不知怎么清"。后端 POST /api/cleanup-orphans 已存在,加 UI 入口。
                        扫描 origin remote → 找出本地有但远端已删的分支 entry → 停容器 + 删 entry。 */}
                    <div className="flex flex-wrap items-center gap-2">
                      <ConfirmAction
                        title="清理孤儿容器?"
                        description={`扫描 origin 远端,把本地有但远端已删除的分支 worktree + 容器 + entry 全部清掉(已勾选项目 ${projectId} 范围)。停止过的服务可恢复(重新部署),但 worktree 删了 git 历史不动。`}
                        confirmLabel="开始清理"
                        onConfirm={async () => {
                          try {
                            let lastMsg = '清理完成';
                            await postSse(`/api/cleanup-orphans?project=${encodeURIComponent(projectId)}`, {}, (event, data) => {
                              if (event === 'complete' && data && typeof data === 'object') {
                                const d = data as { message?: string; orphanCount?: number };
                                lastMsg = d.message || `清理完成,共处理 ${d.orphanCount || 0} 个孤儿`;
                              }
                            });
                            setToast(lastMsg);
                            await refresh(false);
                          } catch (e) {
                            setToast(`清理失败: ${(e as Error).message}`);
                          }
                        }}
                        trigger={(
                          <Button type="button" variant="outline" size="sm">
                            <Trash2 />
                            清理孤儿
                          </Button>
                        )}
                      />
                      <span className="text-xs text-muted-foreground">可从顶部“清理分支”归档，数据保留30天。</span>
                    </div>
                    <div>
                      <div className="mb-3 flex items-center justify-between gap-3">
                        <div>
                          <h2 className="text-sm font-semibold">批量运维</h2>
                          <div className="mt-1 text-xs text-muted-foreground">
                            {selectedBranches.length ? `已选择 ${selectedBranches.length} 个分支` : '先在左侧勾选分支'}
                          </div>
                        </div>
                        <Settings className="h-4 w-4 text-muted-foreground" />
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {selectedCapacityWarning ? (
                          <ConfirmAction
                            title="容量不足，仍然批量部署？"
                            description={selectedCapacityWarning}
                            confirmLabel="继续部署"
                            disabled={selectedBranches.length === 0}
                            onConfirm={() => void runBulkAction('批量部署', selectedBranches, (branch) => deployBranch(branch, false))}
                            trigger={(
                              <Button variant="outline" size="sm">
                                <Play />
                                部署
                              </Button>
                            )}
                          />
                        ) : (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={selectedBranches.length === 0}
                            onClick={() => void runBulkAction('批量部署', selectedBranches, (branch) => deployBranch(branch, false))}
                          >
                            <Play />
                            部署
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={selectedBranches.length === 0}
                          onClick={() => void runBulkAction('批量拉取', selectedBranches, pullBranch)}
                        >
                          <RotateCw />
                          拉取
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={selectedBranches.length === 0}
                          onClick={() => void runBulkAction('批量停止', selectedBranches.filter((branch) => branch.status === 'running'), stopBranch)}
                        >
                          <Square />
                          停止
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={selectedBranches.length === 0}
                          onClick={() => void bulkSetFavorite(selectedBranches, !selectedAllFavorite)}
                        >
                          <Star />
                          {selectedAllFavorite ? '取消收藏' : '收藏'}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={selectedErroredCount === 0}
                          onClick={() => void bulkResetErrored(selectedBranches)}
                        >
                          <RotateCw />
                          重置异常
                        </Button>
                        <ConfirmAction
                          title={`删除 ${selectedBranches.length} 个分支？`}
                          description="会停止服务并删除对应工作区。"
                          confirmLabel="删除"
                          disabled={selectedBranches.length === 0}
                          onConfirm={() => void bulkDeleteBranches(selectedBranches)}
                          trigger={(
                            <Button variant="destructive" size="sm">
                              <Trash2 />
                              删除
                            </Button>
                          )}
                        />
                      </div>
                    </div>
                  </div>
                ),
              },
              {
                value: 'capacity',
                label: '运维状态',
                icon: <Gauge className="h-4 w-4 shrink-0" />,
                content: (
                  <div>
                    <div className="mb-3 flex items-center justify-between gap-3">
                      <h2 className="text-sm font-semibold">运维状态</h2>
                      <Gauge className="h-4 w-4 text-muted-foreground" />
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      <MetricTile label="运行服务" value={runningServices} />
                      <MetricTile label="容量槽" value={state.capacity ? `${state.capacity.runningContainers}/${state.capacity.maxContainers}` : '未知'} />
                      <MetricTile label="内存" value={state.capacity ? `${state.capacity.totalMemGB} GB` : '未知'} />
                    </div>
                    <div className={`mt-3 rounded-md border px-3 py-2 text-xs leading-5 ${
                      selectedCapacityWarning
                        ? 'border-warn/30 bg-warn-soft text-warn'
                        : 'border-border bg-muted/20 text-muted-foreground'
                    }`}
                    >
                      {selectedBranches.length ? (
                        selectedCapacityWarning ? (
                          <span>{selectedCapacityWarning} 点击部署时会在按钮旁确认。</span>
                        ) : (
                          <span>
                            已选分支预计新增 {selectedNewContainers} 个容器
                            {capacityRemaining === null ? '' : `，剩余容量 ${capacityRemaining} 个槽`}。
                          </span>
                        )
                      ) : (
                        <span>勾选分支后会预估部署容量；运行中的分支不会重复占用容量槽。</span>
                      )}
                    </div>
                    {capacityAssist.deficit > 0 ? (
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-xs">
                        <span className="text-warn">
                          还差 {capacityAssist.deficit} 个容量槽，可停止 {capacityAssist.candidates.length} 个较旧运行分支。
                        </span>
                        <ConfirmAction
                          title="停止较旧分支腾容量？"
                          description={`将停止 ${capacityAssist.candidates.length} 个较旧运行分支，预计腾出 ${capacityAssist.freed} 个容量槽。`}
                          confirmLabel="停止"
                          disabled={capacityAssist.candidates.length === 0}
                          onConfirm={() => void stopOldBranchesForCapacity()}
                          trigger={(
                            <Button type="button" size="sm" variant="outline">
                              <PowerOff />
                              腾容量
                            </Button>
                          )}
                        />
                      </div>
                    ) : null}
                  </div>
                ),
              },
              {
                value: 'requests',
                label: '请求观测',
                icon: <Activity className="h-4 w-4 shrink-0" />,
                content: (
                  <div>
                    <div className="mb-3 flex items-center justify-between gap-3">
                      <div>
                        <h2 className="text-sm font-semibold">请求观测</h2>
                        <div className="mt-1 text-xs text-muted-foreground">正在运行请求和已完成慢榜分开统计</div>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button type="button" variant="ghost" size="icon" onClick={() => void refreshSlowHttp()} title="刷新请求观测">
                          <RefreshCw />
                        </Button>
                        <Gauge className="h-4 w-4 text-muted-foreground" />
                      </div>
                    </div>
                    {slowHttpState.status === 'idle' || slowHttpState.status === 'loading' ? (
                      <ContentLoading label="读取 HTTP 耗时样本" variant="table" />
                    ) : slowHttpState.status === 'error' ? (
                      <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-3 text-xs text-destructive">
                        {slowHttpState.message}
                      </div>
                    ) : slowHttpData?.disabled ? (
                      <div className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
                        {slowHttpData.message || 'HTTP 持久化日志未启用'}
                      </div>
                    ) : !slowHttpData ? (
                      <div className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
                        暂无 HTTP 耗时样本。
                      </div>
                    ) : (
                      <div className="space-y-2">
                        <div className="grid grid-cols-3 gap-2">
                          <MetricTile label="样本" value={`${slowHttpData.sampleSize}`} />
                          <MetricTile label="耗时样本" value={`${slowHttpData.durationSampleSize ?? slowHttpData.sampleSize}`} />
                          <MetricTile label="运行中" value={`${slowHttpData.activeSummary?.total ?? activeHttpRequests.length}`} />
                        </div>
                        <div className="rounded-md border border-border bg-muted/15 px-2.5 py-2 text-xs">
                          <div className="mb-2 flex items-center justify-between gap-2">
                            <span className="font-medium">正在运行长请求</span>
                            <span className="text-muted-foreground">
                              10s+ {slowHttpData.activeSummary?.over10s ?? 0} / 30s+ {slowHttpData.activeSummary?.over30s ?? 0} / 60s+ {slowHttpData.activeSummary?.over60s ?? 0}
                            </span>
                          </div>
                          {activeHttpRequests.length === 0 ? (
                            <div className="rounded border border-dashed border-border px-2 py-2 text-muted-foreground">当前没有运行中的 HTTP 请求。</div>
                          ) : (
                            <div className="max-h-32 space-y-1 overflow-y-auto pr-1">
                              {activeHttpRequests.slice(0, 8).map((item) => (
                                <div key={item.id} className="flex items-center gap-2 rounded border border-border bg-background/60 px-2 py-1.5">
                                  <span className={`rounded border px-1.5 py-0.5 ${requestKindTone(item.requestKind)}`}>{requestKindLabel(item.requestKind)}</span>
                                  <span className="rounded border border-border px-1.5 py-0.5 font-mono">{item.method}</span>
                                  <code className="min-w-0 flex-1 truncate font-mono" title={`${item.host || ''}${item.path}`}>{item.path}</code>
                                  <span className="font-mono text-warn">{formatLatency(item.ageMs)}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                        <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                          {slowHttpSections.map((section) => (
                            <div key={section.key} className="rounded-md border border-border bg-muted/10 px-2.5 py-2 text-xs">
                              <div className="mb-1.5 flex items-center justify-between gap-2">
                                <span className="font-medium">{section.title}</span>
                                <span className="text-muted-foreground">{section.items.length} 个端点</span>
                              </div>
                              {section.items.length === 0 ? (
                                <div className="rounded border border-dashed border-border px-2 py-2 text-muted-foreground">暂无样本。</div>
                              ) : (
                                <div className="space-y-1.5">
                                  {section.items.slice(0, 5).map((item, index) => (
                                    <div key={`${section.key}:${item.method}:${item.endpoint}`} className="rounded border border-border bg-background/60 px-2 py-1.5">
                                      <div className="flex items-center gap-2">
                                        <span className="w-5 text-right font-mono text-muted-foreground">#{index + 1}</span>
                                        <span className={`rounded border px-1.5 py-0.5 ${requestKindTone(item.requestKind)}`}>{requestKindLabel(item.requestKind)}</span>
                                        <span className="rounded border border-border px-1.5 py-0.5 font-mono">{item.method}</span>
                                        <code className="min-w-0 flex-1 truncate font-mono" title={`${item.method} ${item.endpoint}`}>
                                          {item.endpoint}
                                        </code>
                                        <span className="font-mono text-warn">{formatLatency(item.p95Ms)}</span>
                                      </div>
                                      <div className="mt-1 flex flex-wrap gap-2 text-muted-foreground">
                                        <span>count {item.count}</span>
                                        <span>avg {formatLatency(item.avgMs)}</span>
                                        <span>max {formatLatency(item.maxMs)}</span>
                                        {item.errorCount > 0 ? <span className="text-destructive">error {item.errorCount}</span> : null}
                                        <span className="ml-auto font-mono">requestId {item.slowest.requestId}</span>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ),
              },
            ]}
          />
        ) : null}

        {/* 2026-05-07 wave 1.3:容量超限交互式选择停哪些分支 + 自动重试 */}
        {capacityDialog && state.status === 'ok' ? (
          <CapacityFullDialog
            open={true}
            onClose={() => setCapacityDialog(null)}
            selfBranchId={capacityDialog.branch.id}
            selfBranchName={capacityDialog.branch.branch}
            capacity={state.capacity ? {
              runningContainers: state.capacity.runningContainers,
              maxContainers: state.capacity.maxContainers,
            } : undefined}
            needSlots={capacityDialog.needSlots}
            candidates={branches
              .filter((b) => b.id !== capacityDialog.branch.id && b.status === 'running')
              .map((b) => ({
                id: b.id,
                branch: b.branch,
                serviceCount: Object.keys(b.services || {}).length,
                isPinned: !!b.isFavorite,
              }))}
            onConfirm={async (idsToStop) => {
              for (const id of idsToStop) {
                const target = branches.find((b) => b.id === id);
                if (target) await stopBranch(target);
              }
              await refresh(false);
              await deployBranch(capacityDialog.branch, false);
            }}
          />
        ) : null}

        {projectId ? (
          <DetectStackDialog
            projectId={projectId}
            open={detectStackOpen}
            onOpenChange={setDetectStackOpen}
            onApplied={() => {
              setToast('已生成构建配置，现在可以创建分支预览了');
              void refresh(false);
            }}
          />
        ) : null}

        {bulkTagBranchId && state.status === 'ok' ? (() => {
          const target = state.branches.find((branch) => branch.id === bulkTagBranchId);
          if (!target) return null;
          return (
            <Dialog open={true} onOpenChange={(open) => {
              if (!open) {
                setBulkTagBranchId(null);
                setBulkTagDraft('');
                setBulkTagError('');
              }
            }}>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>编辑标签</DialogTitle>
                  <DialogDescription>
                    分支 <span className="font-mono text-foreground">{target.branch}</span>，多个标签用逗号分隔。
                  </DialogDescription>
                </DialogHeader>
                <div className="grid gap-2">
                  <label className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <Tags className="h-3.5 w-3.5" aria-hidden />
                    标签
                  </label>
                  <textarea
                    value={bulkTagDraft}
                    onChange={(event) => {
                      setBulkTagDraft(event.target.value);
                      if (bulkTagError) setBulkTagError('');
                    }}
                    className="min-h-24 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-2 text-sm outline-none transition-colors placeholder:text-muted-foreground/60 focus:border-primary/55 focus:ring-2 focus:ring-primary/20"
                    placeholder="例如: 周报Agent, 毒舌秘书"
                    autoFocus
                  />
                  {bulkTagError ? <div className="text-xs text-destructive">{bulkTagError}</div> : null}
                </div>
                <DialogFooter>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      setBulkTagBranchId(null);
                      setBulkTagDraft('');
                      setBulkTagError('');
                    }}
                  >
                    取消
                  </Button>
                  <Button type="button" onClick={() => void submitBulkTagEdit()}>
                    保存
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          );
        })() : null}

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

/*
 * BranchSearchDropdown — popover under the hero search input, listing
 * matching tracked + remote branches. Replaces the old left "分支 / 远程"
 * column the user said was useless.
 *
 * Pick rules:
 *   - Tracked row → set as selectedBranch (master view updates).
 *   - Remote row  → preview / deploy via remote create flow.
 */
/**
 * ProjectSwitcher — Crumb 上挂的项目切换器(Week 4.8 Round 4d)。
 * 用户:"多项目切换路径长,5 步" → 这里收敛到 1 次点击。
 *
 * 设计:
 *   - 触发器是一个细小的 ChevronDown,贴在项目名后面,不喧宾夺主
 *   - 列出最近 8 个项目;超过 8 个有"查看全部"链接到 /project-list
 *   - 当前项目高亮但不可点;其它项目点击 → /branches/<id> 直跳
 *   - 失败静默降级:Crumb 上根本不渲染这个 trigger(allProjects.length <= 1)
 */
function ProjectSwitcher({
  currentProjectId,
  projects,
}: {
  currentProjectId: string;
  projects: ProjectSummary[];
}): JSX.Element {
  const navigate = useNavigate();
  // 把当前项目排第一,其它按字母序;最多展示 8 个,有更多就给"查看全部"
  const ordered = useMemo(() => {
    const current = projects.find((p) => p.id === currentProjectId);
    const rest = projects
      .filter((p) => p.id !== currentProjectId)
      .sort((a, b) => displayName(a).localeCompare(displayName(b), 'zh-Hans-CN'));
    const all = current ? [current, ...rest] : rest;
    return all.slice(0, 8);
  }, [projects, currentProjectId]);
  const hasMore = projects.length > ordered.length;

  return (
    <DropdownMenu
      align="start"
      width={360}
      trigger={
        <button
          type="button"
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
          title="切换项目"
          aria-label="切换项目"
        >
          <ChevronDown className="h-3.5 w-3.5" />
        </button>
      }
    >
      <DropdownLabel>切换项目</DropdownLabel>
      {ordered.map((p) => {
        const isCurrent = p.id === currentProjectId;
        const meta = projectSwitcherMeta(p);
        return (
          <DropdownItem
            key={p.id}
            disabled={isCurrent}
            onSelect={() => {
              navigate(`/branches/${encodeURIComponent(p.id)}`);
            }}
          >
            <span className="flex w-full items-start gap-2">
              <span
                className={`mt-2 h-1.5 w-1.5 rounded-full ${isCurrent ? 'bg-ok' : 'bg-muted-foreground/40'}`}
                aria-hidden
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{displayName(p)}</span>
                {meta ? (
                  <span className="mt-0.5 block truncate font-mono text-[0.6875rem] text-muted-foreground">
                    {meta}
                  </span>
                ) : null}
              </span>
              {isCurrent ? <span className="mt-0.5 shrink-0 text-[0.625rem] text-muted-foreground">当前</span> : null}
            </span>
          </DropdownItem>
        );
      })}
      {hasMore ? (
        <>
          <DropdownDivider />
          <DropdownItem onSelect={() => { navigate('/project-list'); }}>
            查看全部项目 →
          </DropdownItem>
        </>
      ) : null}
    </DropdownMenu>
  );
}

// OpsDrawer 已并入统一的「运维」面板（MonitoringDialog 的「运维操作」页签），
// 不再单独存在右侧抽屉 + 独立的「运维监控」按钮（2026-06-22 用户指出二者本是一个东西）。

function ReleaseBranchDialog({ branch, previewUrl, onClose, onToast }: {
  branch: BranchSummary | null; previewUrl: string; onClose: () => void; onToast: (message: string) => void;
}): JSX.Element {
  const [targets, setTargets] = useState<ReleaseTargetSummary[]>([]);
  const [loadingTargets, setLoadingTargets] = useState(false);
  const [selectedTarget, setSelectedTarget] = useState<ReleaseTargetSummary | null>(null);
  const [loadError, setLoadError] = useState('');
  const [phase, setPhase] = useState<'choose' | 'checking' | 'starting' | 'running'>('choose');
  const [error, setError] = useState('');
  const [preflight, setPreflight] = useState<ReleasePreflightResult | null>(null);
  const [forceReason, setForceReason] = useState('');
  const [run, setRun] = useState<ReleaseRunSummary | null>(null);
  const [logs, setLogs] = useState<ReleaseLogEntry[]>([]);
  const operation = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const hasRun = useRef(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  // 分支轮询会替换对象；不能因此重置已经开始的发布。
  useEffect(() => {
    setTargets([]); setSelectedTarget(null); setLoadError(''); setRun(null); setLogs([]); setPreflight(null); setForceReason(''); setError(''); setPhase('choose');
    hasRun.current = false; inFlight.current = false;
    if (!branch) return;
    const projectId = branch.projectId;
    const ctrl = new AbortController(); let disposed = false; let fetching = false;
    const refresh = async () => {
      if (fetching || inFlight.current || hasRun.current) return;
      fetching = true; setLoadingTargets(true);
      try {
        const data = await apiRequest<{ targets: ReleaseTargetSummary[] }>(`/api/releases/targets?project=${encodeURIComponent(projectId)}`, { signal: ctrl.signal });
        if (!disposed) {
          setTargets((data.targets || []).filter((target) => target.projectId === projectId && target.isEnabled && target.lifecycle !== 'archived'));
          setLoadError('');
        }
      } catch (failure) {
        if (!disposed) setLoadError(failure instanceof ApiError ? failure.message : '环境未能加载，请稍后重试。');
      } finally { fetching = false; if (!disposed) setLoadingTargets(false); }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    window.addEventListener('focus', refresh);
    return () => { disposed = true; ctrl.abort(); operation.current?.abort(); window.clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [branch?.id, branch?.projectId]);
  useEffect(() => {
    if (!run || isReleaseTerminal(run.status)) return;
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    const source = new EventSource(apiUrl(`/api/releases/runs/${encodeURIComponent(run.releaseId)}/stream?afterSeq=${run.logs.at(-1)?.seq || 0}`));
    source.addEventListener('snapshot', (event) => {
      const data = parseSseJson<{ run: ReleaseRunSummary; logs: ReleaseLogEntry[] }>(event);
      if (data?.run) { setRun(data.run); setLogs((items) => dedupeReleaseLogs([...items, ...(data.run.logs || []), ...(data.logs || [])])); }
    });
    source.addEventListener('release.log', (event) => {
      const data = parseSseJson<{ releaseId: string; log: ReleaseLogEntry }>(event);
      if (data?.log) setLogs((items) => dedupeReleaseLogs([...items, data.log]));
    });
    source.addEventListener('release.status', (event) => {
      const data = parseSseJson<{ run: ReleaseRunSummary }>(event);
      if (data?.run) { setRun(data.run); if (isReleaseTerminal(data.run.status)) source.close(); }
    });
    return () => { source.close(); window.clearInterval(timer); };
  }, [run?.releaseId, run?.status]);
  const publish = async (target: ReleaseTargetSummary): Promise<void> => {
    if (!branch || inFlight.current || hasRun.current) return;
    inFlight.current = true;
    const ctrl = new AbortController(); operation.current = ctrl;
    setSelectedTarget(target); setError(''); setPreflight(null); setForceReason(''); setPhase('checking');
    try {
      const check = await apiRequest<ReleasePreflightResult>(`/api/releases/branches/${encodeURIComponent(branch.id)}/preflight`, {
        method: 'POST', body: { targetId: target.id, previewUrl }, signal: ctrl.signal,
      });
      if (ctrl.signal.aborted) return;
      setPreflight(check);
      setPhase('choose');
    } catch (failure) {
      if (!ctrl.signal.aborted) { setError(failure instanceof ApiError ? failure.message : '发布前检查失败'); setPhase('choose'); }
    } finally { if (operation.current === ctrl) inFlight.current = false; }
  };
  const start = async (force = false): Promise<void> => {
    if (!branch || !selectedTarget || !preflight || inFlight.current || hasRun.current) return;
    inFlight.current = true;
    const ctrl = new AbortController(); operation.current = ctrl;
    setError(''); setPhase('starting');
    try {
      const result = await apiRequest<{ run: ReleaseRunSummary }>(`/api/releases/branches/${encodeURIComponent(branch.id)}/runs`, {
        method: 'POST', signal: ctrl.signal,
        body: { targetId: selectedTarget.id, previewUrl, preflightId: preflight.preflightId,
          expectedCommitSha: preflight.artifact?.commitSha,
          ...(force ? { forceReason: forceReason.trim() } : {}) },
      });
      if (ctrl.signal.aborted) return;
      hasRun.current = true; setRun(result.run); setLogs(result.run.logs || []); setPhase('running'); onToast('发布已开始');
    } catch (failure) {
      if (!ctrl.signal.aborted) { setError(failure instanceof ApiError ? failure.message : '发布请求未确认，请检查发布记录后重试。'); setPhase('choose'); }
    } finally { if (operation.current === ctrl) inFlight.current = false; }
  };
  const copyOnboarding = async () => {
    if (!branch) return;
    try { await navigator.clipboard.writeText(buildReleaseEnvironmentTask({ projectId: branch.projectId, branchId: branch.id, branchName: branch.branch, cdsHost: window.location.origin })); onToast('已复制接入任务，交给你的 Agent 即可'); }
    catch { setError('复制未成功。请告诉你的 Agent：帮我接入新的发布环境到 CDS。'); }
  };
  return (
    <Dialog open={!!branch} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent frame className="max-w-none" style={{ width: 'min(40rem, calc(100vw - 1rem))' }}>
        <DialogHeader className="min-w-0 shrink-0 p-4 pr-12"><DialogTitle>{run ? releaseStatusLabel(run.status) : '发布到'}</DialogTitle>
          <DialogDescription className="truncate">{branch?.branch} · {branch ? shortCommitSha(branch) : ''}</DialogDescription>
        </DialogHeader>
        <DialogBody className="grid gap-4 p-4" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
        {error || loadError ? <div role="alert" className="break-words rounded-md border border-bad/30 bg-bad-soft p-3 text-sm text-bad">{error || loadError}</div> : null}
        {phase === 'choose' && !run ? <>
          <p className="text-sm text-muted-foreground">选择发布环境，查看检查结果后开始发布。</p>
          {loadingTargets && targets.length === 0 ? <p role="status" className="flex items-center gap-2 text-sm"><Loader2 className="h-4 w-4 animate-spin" />正在加载环境…</p> : null}
          <div className="grid min-w-0 gap-2">
            {targets.map((target) => <button key={target.id} type="button" aria-label={`发布到 ${target.name}`} onClick={() => void publish(target)}
              className="flex min-w-0 items-center gap-3 rounded-lg border border-[hsl(var(--hairline))] p-3 text-left hover:border-primary/60 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
              <span className="min-w-0 flex-1 break-words font-medium">{target.name}
                {target.ssh?.healthcheckUrl ? <span className="mt-1 block break-all text-xs font-normal text-muted-foreground">{target.ssh.healthcheckUrl}</span> : null}</span>
            </button>)}
          </div>
          {!loadingTargets && targets.length === 0 ? <p className="text-sm text-muted-foreground">还没有发布环境。告诉你的 Agent：“帮我接入 xxx 环境到 CDS。”</p> : null}
          {preflight && selectedTarget ? (
            <div className="grid gap-3 rounded-lg border p-3 text-sm">
              <p className="font-medium">{selectedTarget.name} · {preflight.ok ? '可以发布' : '普通发布有阻断项'}</p>
              <ul className="grid gap-2">
                {preflight.checks.filter((check) => check.status !== 'pass').map((check) => (
                  <li key={check.id} className="break-words">
                    {check.blocking ? '阻断' : '警告'} · {check.label} · {check.message}
                  </li>
                ))}
              </ul>
              {preflight.forceAvailable ? (
                <label className="grid gap-1">
                  强制发布原因
                  <input className="rounded-md border bg-background px-3 py-2" value={forceReason}
                    maxLength={300} onChange={(event) => setForceReason(event.target.value)}
                    placeholder="强制发布会将外部业务依赖故障记为警告" />
                </label>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => void start()} disabled={!preflight.ok}>开始发布</Button>
                {preflight.forceAvailable ? <Button variant="outline" onClick={() => void start(true)}
                  disabled={!forceReason.trim() || !preflight.artifact?.commitSha}>强制发布</Button> : null}
              </div>
            </div>
          ) : null}
          <Button variant="ghost" className="h-auto min-w-0 whitespace-normal break-words py-2" title="复制接入任务给 Agent" onClick={() => void copyOnboarding()}>接入新环境</Button>
        </> : null}
        {phase === 'checking' || phase === 'starting' ? <div className="grid min-w-0 gap-2 rounded-lg bg-primary/10 p-4 text-sm"><p className="break-words">{phase === 'checking' ? `正在检查 ${selectedTarget?.name || '环境'}…` : '正在开始发布…'}</p><ContentLoading variant="inline" label={phase === 'checking' ? '检查发布环境' : '开始发布'} /></div> : null}
        {run ? <div className="min-w-0 space-y-3">
          <p className="break-words text-sm">{selectedTarget?.name} · {releaseStatusLabel(run.status)}{!isReleaseTerminal(run.status) ? ` · 已用时 ${formatReleaseElapsed(Math.max(0, nowTick - Date.parse(run.startedAt)))}` : ''}</p>
          {run.forceReason ? <p className="break-words text-sm text-warn">强制发布 · {run.forceReason}</p> : null}
          {run.autoRestoreStartedAt && isReleaseTerminal(run.status) ? (
            <p className="text-sm">{run.autoRestoredAt ? '已恢复发布前的运行版本，公网复验通过。' : '自动回滚尚未验证，请查看发布日志。'}</p>
          ) : null}
          {!isReleaseTerminal(run.status) ? <p className="text-xs text-muted-foreground">当前阶段：{releaseCurrentStepText(run, logs)}</p> : null}
          <ReleaseRunStepList run={run} logs={logs} />
          <details open={run.status === 'failed' || undefined}><summary className="cursor-pointer text-sm">查看发布日志</summary><pre className="mt-2 max-h-72 min-w-0 overflow-auto whitespace-pre-wrap break-all rounded-md bg-[hsl(var(--surface-sunken))] p-3 text-xs">{logs.map((log) => `[${formatShortTime(log.at)}] ${log.message}`).join('\n') || '等待发布日志…'}</pre></details>
          {!isReleaseTerminal(run.status) ? <p className="text-xs text-muted-foreground">可关闭窗口，发布会继续运行。</p> : null}
        </div> : null}
        </DialogBody>
        <div className="flex min-w-0 shrink-0 flex-wrap justify-between gap-2 border-t p-4"><Button asChild variant="ghost" className="h-auto min-w-0 whitespace-normal break-words py-2"><Link to={branch ? releaseCenterHref(branch.projectId) : '/release-center'}>发布记录</Link></Button><Button variant="outline" className="h-auto min-w-0 whitespace-normal py-2" onClick={onClose}>关闭</Button></div>
      </DialogContent>
    </Dialog>
  );
}

function ReleaseRunStepList({
  run,
  logs,
}: {
  run: ReleaseRunSummary;
  logs: ReleaseLogEntry[];
}): JSX.Element {
  // 步骤只从后端 run.progress 来（退化骨架也在同一处判定）。这里曾经自带一份
  // 「日志 phase 反推 + 本仓脚本名兜底」的拷贝，与发布中心那份各自漂移。
  const { steps } = resolveReleaseSteps({ ...run, logs });
  return (
    <div className="grid gap-2 md:grid-cols-2">
      {steps.map((step) => (
        <div
          key={step.id}
          className={`flex items-start gap-2 rounded-md border px-3 py-2 text-sm ${
            step.state === 'failed'
              ? 'border-bad/30 bg-bad-soft'
              : step.state === 'done'
                ? 'border-ok/30 bg-ok-soft'
                : step.state === 'running'
                  ? 'border-primary/30 bg-primary/10'
                  : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/40'
          }`}
        >
          <ReleaseStepIcon state={step.state} />
          <div className="min-w-0">
            <div className="font-medium">{step.label}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

function ReleaseStepIcon({ state }: { state: ReleaseStepState }): JSX.Element {
  if (state === 'done') return <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-ok" />;
  if (state === 'failed') return <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-bad" />;
  if (state === 'running') return <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-primary" />;
  return <Circle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />;
}

function dedupeReleaseLogs(items: ReleaseLogEntry[]): ReleaseLogEntry[] {
  const bySeq = new Map<number, ReleaseLogEntry>();
  for (const item of items) bySeq.set(item.seq, item);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

function isReleaseTerminal(status: string): boolean {
  return ['success', 'failed', 'rollback_success', 'rollback_failed'].includes(status);
}

function releaseCurrentStepText(run: ReleaseRunSummary, logs: ReleaseLogEntry[]): string {
  const { currentIndex, total, currentLabel, degraded } = resolveReleaseSteps({ ...run, logs });
  if (total === 0) return '收尾中';
  const label = currentLabel || '收尾中';
  // degraded = 存量 run 没有后端步骤表，序号是猜的；此时只说标题，不给「第 N/M 步」
  // 这种确定性表述，免得历史记录看起来比实际更精确。
  return degraded ? label : `第 ${currentIndex}/${total} 步 · ${label}`;
}

/** 把毫秒格式化成 mm:ss（发布是分钟级，不需要小时位）。 */
function formatReleaseElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function releaseStatusLabel(status: string): string {
  const map: Record<string, string> = {
    queued: '排队中',
    running: '发布中',
    healthchecking: '检查上线地址',
    success: '发布成功',
    failed: '发布失败',
    rollback_running: '回滚中',
    rollback_success: '回滚成功',
    rollback_failed: '回滚失败',
  };
  return map[status] || status;
}

/**
 * 卡片回调集合（2026-07-09 性能重构）：所有回调接收 branch 参数、由父组件
 * 经 latest-ref 模式产出**恒定引用**的一个对象——这是 BranchCard 能被
 * React.memo 跳过重渲染的前提（旧写法每张卡 17 个内联箭头，浅比较永远不中）。
 */
/** 所有卡片共用一份（按分组列表 memo），不破坏 BranchCard 的 memo。 */
interface BranchGroupMenu {
  /** pinnedFull：这个组钉入已到上限，除了已经钉在里面的分支，不能再移进来。 */
  options: Array<{ id: string; name: string; pinnedFull?: boolean; pinnedIds?: string[] }>;
  /** groupId 为 null = 取消钉入，回到按规则归组。 */
  onMove: (branch: BranchSummary, groupId: string | null) => void;
}

interface BranchCardHandlers {
  canManageConsole: boolean;
  canPreview: boolean;
  onPreview: (branch: BranchSummary) => void;
  onRelease?: (branch: BranchSummary) => void;
  // 2026-05-04 重设计:常规部署按钮从卡片右下移到「分支详情抽屉 → 设置 tab」。
  // 2026-05-29 P0 复活:onDeploy 重新被卡片使用 —— 漂移徽标「一键收敛」点击时
  // 调它（= deployBranch → POST /deploy，读项目全部 build profile，补齐缺失服务）。
  // 注意收敛必须走 /deploy 而非 force-rebuild：后者只 rebuild branch.services 快照
  // 里已有的服务，补不回缺失的 profile（正是本次 openvisual 漂移的病根）。
  onDeploy: (branch: BranchSummary) => void;
  onDetail: (branch: BranchSummary) => void;
  onFailureLogs: (branch: BranchSummary) => void;
  onToggleSelect: (branch: BranchSummary) => void;
  onResourcePanel: (branch: BranchSummary, resource: BranchResourceCard) => void;
  onPull: (branch: BranchSummary) => void;
  onStop: (branch: BranchSummary) => void;
  onRestart: (branch: BranchSummary) => void;
  onForceRebuild: (branch: BranchSummary) => void;
  onToggleFavorite: (branch: BranchSummary) => void;
  onToggleDebug: (branch: BranchSummary) => void;
  onReset: (branch: BranchSummary) => void;
  onDelete: (branch: BranchSummary) => void;
  onEditTags: (branch: BranchSummary) => void;
  // 单条标签操作(还原 legacy 卡片上的 chips + ×/+ 按钮)
  onAddTag: (branch: BranchSummary, tag: string) => void;
  onRemoveTag: (branch: BranchSummary, tag: string) => void;
}

/**
 * 项目级复制集派生卡（2026-07-25 用户拍板）：**非独立 git 分支**——同一分支的
 * 复制集实例组视图，紧随主分支卡右侧显形（网格自然换行），方便直达/看日志。
 * 名称固定 <branch>-replicaset-N；操作面收敛为「打开详情 / 预览本组」，
 * 不提供删除/部署等分支级动作（避免误伤真分支）。
 */
/**
 * 降温条件快捷编辑弹窗（2026-07-26 用户拍板）：调度器降温提示条悬浮出的入口。
 * 改的是 CDS 系统设置里的调度器空闲阈值（全部分支生效）——调度器每 tick 读
 * 配置，保存即刻生效，下一轮降温判定就按新阈值走。
 */
function CoolPolicyEditorModal({ onClose }: { onClose: () => void }): JSX.Element {
  const [minutes, setMinutes] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'saving' | 'error'>('loading');
  const [message, setMessage] = useState('');
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  useEffect(() => {
    apiRequest<{ config?: { idleTTLSeconds?: number; enabled?: boolean } | null }>('/api/scheduler/state?view=display')
      .then((snap) => {
        setMinutes(String(Math.max(1, Math.round((snap.config?.idleTTLSeconds ?? 900) / 60))));
        setEnabled(snap.config?.enabled ?? true);
        setPhase('ready');
      })
      .catch((err) => {
        setMessage(err instanceof ApiError ? err.message : String(err));
        setPhase('error');
      });
  }, []);
  const save = async (): Promise<void> => {
    const m = Number(minutes);
    if (!Number.isInteger(m) || m < 1 || m > 1440) { setMessage('阈值必须是 1-1440 的整数分钟'); return; }
    setPhase('saving');
    setMessage('');
    try {
      await apiRequest('/api/scheduler/config', { method: 'PUT', body: { enabled, idleTTLSeconds: m * 60 } });
      setMessage('已保存并即刻生效：下一轮降温判定按新阈值执行');
      setPhase('ready');
      window.setTimeout(onClose, 1200);
    } catch (err) {
      setMessage(err instanceof ApiError ? err.message : String(err));
      setPhase('ready');
    }
  };
  return createPortal(
    <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div className="w-full max-w-sm rounded-xl border border-[hsl(var(--hairline))] bg-background p-4 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 text-sm font-semibold">设置降温条件</div>
        <p className="mb-3 text-xs text-muted-foreground">
          CDS 系统设置 · 调度器空闲阈值（对全部分支生效）。保存即刻生效——调度器下一轮判定就按新值执行；被降温的分支访问预览或手动启动即回温。
        </p>
        {phase === 'loading' ? <ContentLoading label="读取降温配置" variant="rows" /> : (
          <>
            <div className="flex items-center gap-2">
              <label className="text-xs text-muted-foreground" htmlFor="cool-idle-minutes">空闲超过</label>
              <input
                id="cool-idle-minutes"
                className="h-9 w-24 rounded-md border border-input bg-background px-3 font-mono text-sm outline-none focus:ring-2 focus:ring-ring"
                value={minutes}
                inputMode="numeric"
                onChange={(e) => setMinutes(e.target.value)}
              />
              <span className="text-xs text-muted-foreground">分钟自动降温</span>
            </div>
            <label className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              启用调度器自动降温（关闭 = 所有分支永不自动降温）
            </label>
          </>
        )}
        {message ? <div className={`mt-3 text-xs ${message.startsWith('已保存') ? 'text-ok' : 'text-destructive'}`}>{message}</div> : null}
        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" size="sm" variant="outline" onClick={onClose}>取消</Button>
          <Button type="button" size="sm" disabled={phase !== 'ready'} onClick={() => void save()}>
            {phase === 'saving' ? <Loader2 className="animate-spin" /> : null}
            保存并生效
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function ReplicaGroupCard({ branch, groupIndex, group, previewBase, onDetail }: {
  branch: BranchSummary;
  groupIndex: number;
  /** 该组各 profile 的成员（按 projectGroupId join；存量无组 id 成员按位兜底，见 lib/replicaGroups） */
  group: Record<string, (RsCardMember & { id: string }) | undefined>;
  previewBase: string;
  onDetail: () => void;
}): JSX.Element {
  const entries = Object.entries(group)
    .filter((e): e is [string, RsCardMember & { id: string }] => Boolean(e[1]))
    .sort(([a], [b]) => a.localeCompare(b));
  // 预览链接带**每个 profile** 的作用域钉选条目 `profileId:memberId`（Codex P1
  // 二连）：__rs 多值让 forwarder 一次导航种齐各组的组作用域 cookie；裸成员 id
  // 列表在各 profile 成员数组错位时（A 组第 2 位是 res-2、B 组第 1 位恰好也是
  // res-2）会把 B 组静默钉到本该属于 A 组的 id——作用域条目只命中自己的组。
  const pinEntries = entries.map(([pid, m]) => `${encodeURIComponent(pid)}:${encodeURIComponent(m.id)}`);
  const previewUrl = previewBase && pinEntries.length > 0
    ? `${previewBase}${previewBase.includes('?') ? '&' : '?'}__rs=${pinEntries.join(',')}`
    : '';
  const bad = entries.some(([, m]) => m.status === 'error');
  const projectId = (branch as { projectId?: string }).projectId;
  return (
    <div className={`relative flex h-[15.25rem] flex-col overflow-hidden rounded-xl border-2 bg-[hsl(var(--surface-raised))] ${bad ? 'border-destructive/60' : 'border-indigo-500/55'}`}
      title={`由 ${branch.branch} 复制出的项目级复制集实例组（非独立 git 分支）：每个容器的第 ${groupIndex + 1} 个副本，入口已按权重负载`}>
      <div className="flex shrink-0 items-center gap-2 px-5 pt-4">
        <Layers className="h-4 w-4 shrink-0 text-indigo-500" />
        <span className="min-w-0 truncate text-base font-semibold">
          {branch.branch}<span className="text-indigo-500">-replicaset-{groupIndex + 1}</span>
        </span>
      </div>
      {/* 卡片等高后成员区是唯一可伸缩的一格：成员多到换行时在卡内滚动，
          不把「打开详情 / 预览本组」挤出卡片（Codex P2，PR #1646）。 */}
      <div data-replica-members className="flex min-h-0 max-w-full flex-1 flex-wrap content-start items-center gap-2 overflow-y-auto px-5 pt-3">
        {entries.map(([pid, m]) => {
          const color = m?.status === 'error' ? '#ef4444' : profileColor(pid);
          return (
            <span key={pid} className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs"
              style={{ borderColor: `${color}66`, color }}
              title={`${pid} 副本 ${m?.id ?? ''}：${m?.status === 'running' ? '运行中' : m?.status ?? '未创建'}`}>
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: m?.status === 'running' ? '#10b981' : m?.status === 'provisioning' ? '#f59e0b' : '#ef4444' }} />
              {profileShortName(pid, projectId)}
              {m?.hostPort ? <span className="font-mono text-muted-foreground">:{m.hostPort}</span> : null}
            </span>
          );
        })}
      </div>
      <div className="shrink-0 px-5 pt-3">
        <span className="inline-flex rounded border border-indigo-500/50 bg-indigo-500/10 px-1.5 py-0.5 text-[0.625rem] font-semibold text-indigo-500">复制集成员 · 入口已负载 · 非独立分支</span>
      </div>
      <div className="flex shrink-0 items-center justify-between gap-3 px-5 pb-4 pt-3">
        <Button type="button" variant="outline" size="sm" onClick={onDetail}>打开详情</Button>
        {previewUrl ? (
          <Button asChild size="sm">
            <a href={previewUrl} target="_blank" rel="noreferrer"><ExternalLink />预览本组</a>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

const BranchCard = memo(function BranchCard({
  branch,
  resources,
  action,
  capacityWarning,
  resourceChipDisplay,
  selected = false,
  batchMode = false,
  activeInDrawer = false,
  highlighted,
  highlightPulse,
  phase,
  activityEvents = EMPTY_ACTIVITY,
  activeTagFilter,
  projectProfileIds = null,
  handlers,
  groupMenu,
  currentGroupId,
  pinnedGroupName,
  draggableToGroup,
}: {
  branch: BranchSummary;
  resources: BranchResourceCard[];
  /** 项目构建配置 id；认僵尸服务用，null = 没取到、不过滤 */
  projectProfileIds?: ReadonlySet<string> | null;
  action?: BranchAction;
  capacityWarning?: string;
  activityEvents?: ActivityEvent[];
  // projectId is reserved for future inline modes; the call site already
  // passes it but BranchCard currently derives all routing data from
  // `branch.projectId`. Keeping the prop optional to avoid a churn of
  // callers when we later need it (e.g. cross-project routing tests).
  projectId?: string;
  resourceChipDisplay?: ResourceChipDisplay;
  selected?: boolean;
  batchMode?: boolean;
  activeInDrawer?: boolean;
  // 搜索框命中"已粘贴的分支名/SHA"时,父组件 set 这个 prop = true,触发
  // 稳定选中态 + 自动滚到可视区。详见 focusBranchCard / index.css。
  highlighted?: boolean;
  highlightPulse?: boolean;
  // 卡片生命周期动效阶段:'entering' = 新分支(webhook/手动创建)长出来;
  // 'leaving' = 分支被回收(GitHub 删分支 → branch.removed)淡出收起。
  // 由父组件根据 SSE 事件驱动,播完动画后才真正从列表移除(两段式)。
  phase?: 'entering' | 'leaving';
  // 当前激活的标签过滤(给 chip 高亮显示用)
  activeTagFilter?: string | null;
  handlers: BranchCardHandlers;
  /** 「按分组」视图下的「移到分组」菜单；没有分组时不传，菜单里就不出现这一段。 */
  groupMenu?: BranchGroupMenu;
  /** 这张卡此刻归哪组（按钉入或规则）；未归组为 null。 */
  currentGroupId?: string | null;
  /** 手动钉入时的组名：名字旁出现图钉。按规则归组的不显示。 */
  pinnedGroupName?: string | null;
  /** 「按分组」视图下卡片可拖进组头。 */
  draggableToGroup?: boolean;
}): JSX.Element {
  /*
   * BranchTile — compact card inside the adaptive branch grid. Primary
   * preview/release actions are merged into one split button; low-frequency
   * branch operations live in the kebab dropdown.
   */
  // 把 handlers 重绑定回旧的本地名（绑定当前 branch），卡片主体的调用点零改动。
  const onPreview = () => handlers.onPreview(branch);
  const onRelease = handlers.onRelease ? () => handlers.onRelease?.(branch) : undefined;
  const onDeploy = () => handlers.onDeploy(branch);
  const onDetail = () => handlers.onDetail(branch);
  const onFailureLogs = () => handlers.onFailureLogs(branch);
  const onToggleSelect = () => handlers.onToggleSelect(branch);
  const onResourcePanel = (resource: BranchResourceCard) => handlers.onResourcePanel(branch, resource);
  const onPull = () => handlers.onPull(branch);
  const onStop = () => handlers.onStop(branch);
  const onRestart = () => handlers.onRestart(branch);
  const onForceRebuild = () => handlers.onForceRebuild(branch);
  const onToggleFavorite = () => handlers.onToggleFavorite(branch);
  const onToggleDebug = () => handlers.onToggleDebug(branch);
  const onReset = () => handlers.onReset(branch);
  const onDelete = () => handlers.onDelete(branch);
  const onEditTags = () => handlers.onEditTags(branch);
  const onAddTag = (tag: string) => handlers.onAddTag(branch, tag);
  const onRemoveTag = (tag: string) => handlers.onRemoveTag(branch, tag);
  const busy = action?.status === 'running' || isBusy(branch);
  /* 构建页脚（2026-09-29 改版，取代 2026-09-08 方案 B 的整条背景填充）：
     构建期间页脚整条交给构建——头像缩小、哈希与提交说明收起、转圈按钮去掉，
     腾出来的宽度只讲三件事：到哪一段、用了多久、还要多久。
     阶段只来自 lib/branchCardPhase（唯一判定源）；这里只给阶段配上时间：
     排队看已等多久、等 CI 镜像看已等多久（CI 没有历史样本，不给预计），
     其余看净耗时对历史中位，超过中位改说「超出预计」。 */
  // 这次部署的记录（阶段、耗时、参与过的服务）；下面收尾判成败要用，阶段推导也要用它记住的参与服务。
  const lastBuildRef = useRef<{ phase: BranchCardPhase; phaseFrozen: boolean; elapsedMs: number; medianMs: number | null; serviceIds: string[]; started: boolean; express: boolean } | null>(null);
  const phaseFromState: BranchCardPhase | null = branchCardPhase({
    status: branch.status,
    services: branch.services,
    buildQueue: branch.buildQueue,
    ciImageStatus: branch.ciImageStatus,
    prebuilt: branch.deployRuntime?.prebuilt,
    prebuiltProfileIds: branch.deployRuntime?.prebuiltProfileIds,
    activeProfileCount: branch.deployRuntime?.activeProfiles,
    participants: lastBuildRef.current?.serviceIds,
    // 只在真的开始部署之后才锁：只是在等 CI 镜像的那一段不定步骤类型，否则等镜像期间手动部署源码服务
    // 会被锁成极速版的「启动容器」（Codex P2，PR #1646）。
    lockedExpress: lastBuildRef.current?.started ? lastBuildRef.current.express : undefined,
    pendingActionLabel: busy ? PENDING_ACTION_LABELS[action?.kind || ''] || '处理中' : undefined,
  });
  // 「等 CI 镜像」只是被动标记：这期间有服务真的失败了（手动重部署某个服务失败，分支因其余服务仍是 running），
  // 失败优先，卡片按出错呈现，给出原因与「日志 / 重新部署」，不再盖在等镜像下面（Codex P2，PR #1646）。
  const buildPhase: BranchCardPhase | null = phaseFromState?.key === 'ci-waiting' && branchHasDeployFailure(branch, projectProfileIds)
    ? null
    : phaseFromState;
  // 部署中的模式跟阶段条走同一个判断：混着极速版与源码版的分支只重建源码服务时，阶段条是源码三段，
  // 这里不能还说「极速版」（Codex P2，PR #1646）。deployModeLabel 只看「任一服务走极速版」。
  const phaseIsSourceSequence = Boolean(buildPhase && isDeployPhase(buildPhase) && buildPhase.steps.length > 1
    && !buildPhase.steps.some((step) => step.key === 'ci-waiting'));
  const modeText = phaseIsSourceSequence && deployModeLabel(branch) === '极速版' ? '源码编译' : deployModeLabel(branch);
  // 单服务重建（单个 profile 部署 / webhook 只重建一个服务）时分支仍是 running，
  // 只有 services 里那一个在 building——阶段条认得出来，时钟也得跟着走，
  // 否则页脚停在 00:00、永远不会「超出预计」（Codex P2，PR #1646）。
  const deployInFlight = Boolean(buildPhase && isDeployPhase(buildPhase));
  // 计时时钟下沉到卡片内部（原页面级 1s tick 已删）：仅本卡忙碌或 AI 活跃期内
  // 才起 interval，空闲卡零滴答零重渲染。AI 活跃判定用 Date.now() 预探——
  // 活跃时时钟跑起来，TTL 到期后 aiState.active 翻 false 自动停表。
  const now = useNowTick(
    busy
    || deployInFlight
    || ['building', 'starting', 'stopping', 'restarting'].includes(branch.status)
    || aiOperationState(branch, Date.now()).active,
  );
  const deleteBusy = action?.status === 'running' && action.kind === 'delete';
  const runningCount = runningServiceCount(branch);
  /* 容器分类(2026-07-05 方案 C「托盘胶囊」):应用容器与基础容器分开渲染——
     应用 chips 照旧,基础容器(Mongo/Redis 等)装进虚线托盘并冠名「基础」。
     历史 bug:这里曾 slice(0, 6) 硬砍 chips,5 应用 + Mongo 恰好 6 个,Redis
     排第 7 被静默切掉(排序 应用→数据库→缓存)。现改为全部显示;仅应用 chips
     超过 8 个时折叠为「+N」,基础托盘永远完整。 */
  const portedResources = resources.filter((resource) => resource.port);
  const appResources = portedResources.filter((resource) => resource.source !== 'infra');
  const infraResources = portedResources.filter((resource) => resource.source === 'infra');
  const [portsPopoverOpen, setPortsPopoverOpen] = useState(false);
  const portsAnchorRef = useRef<HTMLSpanElement>(null);
  const portsPanelRef = useRef<HTMLDivElement>(null);
  /* 复制集标识与端口 chip 挤在同一条单行槽里。它占一格，端口就少露一个，否则最窄卡宽下
     排在后面的端口与「+N」会被卡片的 overflow-hidden 裁掉、点不到（Codex P2，PR #1646）。 */
  const replicaEntries = Object.entries((branch as { replicaSets?: Record<string, { enabled?: boolean; members?: Array<{ status?: string }> }> }).replicaSets ?? {})
    .filter(([, rs]) => rs?.enabled && (rs.members?.length ?? 0) > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  // 端口行上所有「有时出现」的附加标记都要占名额：复制集、CI 失败、基础设施异常、配置漂移。
  // 每多一个，端口就少露一个（全收进「+N」也可以）；只减其中几个，剩下的在最窄卡宽下照样把
  // 后面的控件挤出卡片（Codex P2 三连，PR #1646）。标记本身也都可收缩、文字截断（完整说明在 title），
  // 只有「+N」保持原宽——同时出现几个标记最多显示成省略号，不会被裁出卡片。
  const ciFailedChip = (branch.ciImageStatus === 'failed' || Boolean(branch.lastDeploymentCiFailure))
    && branch.deployRuntime?.prebuilt !== false;
  const infraErrorChip = infraResources.some((resource) => resource.status === 'error');
  const driftChip = Boolean(branch.deployRuntime?.drift?.hasDrift);
  const portRowMarkers = [replicaEntries.length > 0, ciFailedChip, infraErrorChip, driftChip].filter(Boolean).length;
  const appChipBudget = Math.max(0, APP_CHIP_FOLD_THRESHOLD - portRowMarkers);
  const foldedAppCount = appResources.length > appChipBudget
    ? appResources.length - appChipBudget
    : 0;
  // 端口 chip 单行封顶:超过阈值只展示前 N 个,其余收进「+N」的悬浮浮层
  // (见下方 portsPopover)——保证端口行恒为单行、卡片高度稳定。展开走浮层
  // (position:absolute,浮在本卡之上)而非原地撑开,不推高本卡、不影响整行,
  // 复用 commitMenuOpen 的浮层模式(卡片 overflow-visible + 提 z)。
  const visibleAppResources = foldedAppCount > 0
    ? appResources.slice(0, appChipBudget)
    : appResources;
  const chipDisplay = normalizeResourceChipDisplay(resourceChipDisplay);
  const previewCapacityWarning = branch.status === 'running' ? '' : capacityWarning;

  // 新设计(2026-05-04 用户主诉求):
  //   1. 预览才是重点色(primary 橙) — running 态显示 Eye,主动作
  //   2. 部署不再放在卡片右下 — 走"打开抽屉 → 设置 tab → 重新部署"
  //      避免用户误点(部署=有副作用,需要确认上下文)
  //   3. 未运行/已停止 → 整卡 opacity-60 暗示,不再单独显示"未运行"chip
  //   4. 异常态保留 chip(因为是负面信号,需要醒目)
  const isRunning = branch.status === 'running';
  const isError = branch.status === 'error';
  /* 分支 running、却有服务 error，且眼下不在部署：单服务部署失败后的持久态。刷新页面后
     没有「刚才那次翻转」可看，只能从服务状态认出来；页头「出错需要处理」也是这么算的，
     两处必须一致（Codex P1，PR #1646）。卡片按出错呈现：两行原因 + 「日志 / 重新部署」。 */
  const serviceFailed = !isError && !buildPhase && branchHasDeployFailure(branch, projectProfileIds);
  const showsIssue = isError || serviceFailed;
  const isInterim = busy || ['building', 'starting', 'stopping', 'restarting'].includes(branch.status);
  const quickStartAvailable = canQuickStartBranch(branch);
  // 真正在构建 / 起容器 / 就绪探测时，计时从这次部署开始的时刻算（服务端在开始构建时写 lastDeployStartedAt）。
  // 分支从停止或出错单独起一个服务时，聚合状态虽是 building，lastAccessedAt 却是很久以前，
  // 按它算会一开始就显示几小时、立刻报「超出预计」（Codex P2，PR #1646）。
  // 排队与等 CI 镜像两段还没开始构建，lastDeployStartedAt 仍是上一次的，沿用原来的起点。
  const anchoredToDeployStart = deployInFlight && buildPhase?.key !== 'queued' && buildPhase?.key !== 'ci-waiting';
  const busySince = anchoredToDeployStart
    ? branch.lastDeployStartedAt || branchBusySince(branch, action)
    : isInterim
      ? branchBusySince(branch, action)
      : deployInFlight ? branch.lastDeployStartedAt || branchBusySince(branch, action) : undefined;
  const buildClock = buildPhase ? (() => {
    // 停止 / 重启 / 前端占位不是部署，不拿部署中位值去比。
    const estimate = isDeployPhase(buildPhase) ? pickDeployEstimate(branch, phaseIsSourceSequence) : null;
    if (buildPhase.key === 'queued') {
      return { elapsedMs: 0, estimate, overdue: false, text: `已等 ${formatElapsedFrom(branch.buildQueue?.queuedAt, now)}`, estimateText: '' };
    }
    if (buildPhase.key === 'ci-waiting') {
      return { elapsedMs: 0, estimate: null, overdue: false, text: `已等 ${formatElapsedFrom(branch.ciWaitingSince || branch.lastPushAt, now)}`, estimateText: '' };
    }
    const elapsedMs = effectiveDeployElapsedMs(branch, busySince, now);
    const overdue = Boolean(estimate && elapsedMs > estimate.medianMs);
    return {
      elapsedMs,
      estimate,
      overdue,
      text: formatDurationMs(elapsedMs),
      estimateText: estimate
        ? (overdue ? `超出预计 ${formatOverrunMs(elapsedMs - estimate.medianMs)}` : `/ 约 ${formatDurationMs(estimate.medianMs)}`)
        : '',
    };
  })() : null;
  const buildTitle = buildPhase && buildClock
    ? buildPhase.key === 'queued' && branch.buildQueue
      ? `构建并发已满（${branch.buildQueue.active}/${branch.buildQueue.max} 进行中），本分支排在第 ${branch.buildQueue.ahead + 1} 位；已等待 ${formatElapsedFrom(branch.buildQueue.queuedAt, now)}。排队时间不计入构建耗时对比。`
      : buildPhase.key === 'ci-waiting'
        ? `极速版：等待 GitHub Actions 把 commit ${(branch.ciTargetSha || '').slice(0, 7)} 编译成镜像，完成后自动拉取部署。${isRunning ? '期间旧版本继续服务，预览照常可用。' : ''}`
        : !isDeployPhase(buildPhase)
          ? `${buildPhase.label}；已用时 ${buildClock.text}`
        : buildClock.estimate
          ? `${buildPhase.label}；以「${modeText}」部署；净耗时 ${buildClock.text}，预计 ${formatDurationMs(buildClock.estimate.medianMs)}（近 ${buildClock.estimate.samples} 次成功部署的中位值）`
          : `${buildPhase.label}；以「${modeText}」部署；净耗时 ${buildClock.text}；暂无历史样本，完成后开始累积预计耗时`
    : '';
  /* 收尾：只在「构建中 → 运行中 / 出错」这次翻转上播一次。翻转前最后一刻的阶段与耗时
     记在 ref 里——翻转之后 branch 上已经没有这些信息了。卡片不在视野里时先不播，
     等它滚进来再播（IntersectionObserver），否则动效在屏幕外白白跑完。 */
  const cardRef = useRef<HTMLElement | null>(null);
  const [outcome, setOutcome] = useState<{ kind: 'done' | 'failed'; at: number; phase: BranchCardPhase; elapsedMs: number; medianMs: number | null; failedServiceIds: string[] } | null>(null);
  const [outcomeSeen, setOutcomeSeen] = useState(false);
  const inBuild = Boolean(buildPhase);
  useEffect(() => {
    // 只记真实的部署阶段。「处理中」是任意前端操作的占位、「正在重启」是原地重启容器、
    // 「正在停止」是停机，它们结束都不代表一次部署完成——记下来就会误播「部署成功」
    // （Codex P2 两条，PR #1646）。真正的部署一定会经过排队 / 等镜像 / 构建 / 就绪其中一段。
    if (buildPhase && buildClock && isDeployPhase(buildPhase)) {
      // 真实部署跑完、CI 还在等：卡片回到「等 CI 镜像」，这是一段新的被动等待，不是那次部署的延续。
      // 清掉上一次的记录（参与服务、已开始、步骤类型锁），否则 CI 之后失败会把旧部署播成「部署成功」，
      // CI 成功后自动发起的极速版部署又会继承源码的步骤锁（Codex P2，PR #1646）。
      if (buildPhase.key === 'ci-waiting' && lastBuildRef.current?.started) lastBuildRef.current = null;
      const prevElapsed = lastBuildRef.current?.elapsedMs || 0;
      // 这次部署碰过的服务取并集：结束时按它们判成败，而不是只看分支聚合状态。
      const serviceIds = Array.from(new Set([...(lastBuildRef.current?.serviceIds || []), ...deployingServiceIds(branch.services)]));
      // 失败停在哪一段：某个参与服务第一次出错时，把出错前最后看到的阶段定住。并行部署里兄弟服务
      // 之后还会推进到「就绪探测」，不定住的话收尾会说成「在就绪探测失败」，而它其实败在构建（Codex P2，PR #1646）
      const prevBuild = lastBuildRef.current;
      const participantFailed = serviceIds.some((id) => branch.services?.[id]?.status === 'error');
      const phaseFrozen = Boolean(prevBuild?.phaseFrozen) || participantFailed;
      lastBuildRef.current = {
        phase: prevBuild?.phaseFrozen ? prevBuild.phase : participantFailed ? prevBuild?.phase ?? buildPhase : buildPhase,
        phaseFrozen,
        elapsedMs: buildClock.elapsedMs || prevElapsed,
        medianMs: buildClock.estimate?.medianMs ?? lastBuildRef.current?.medianMs ?? null,
        serviceIds,
        // 真的开始部署了没有：只在排队 / 等镜像里结束的（CI 失败、排队被取消），不算一次部署。
        started: Boolean(lastBuildRef.current?.started) || serviceIds.length > 0 || isDeployStartedPhase(buildPhase),
        // 步骤类型在这次部署第一拍定下，之后不再随服务先后结束而翻转
        express: lastBuildRef.current?.started ? lastBuildRef.current.express : buildPhase.steps.some((step) => step.key === 'ci-waiting'),
      };
    } else if (buildPhase?.key === 'restarting' || buildPhase?.key === 'stopping') {
      // 部署中途转去重启 / 停止：接下来结束的是这个动作，不是那次部署，别拿旧记录播收尾。
      // 「处理中」不在此列——手动部署时服务端先翻 running、前端请求后返回，中间那一拍
      // 就是「处理中」，清掉会让每次手动部署都丢收尾。
      lastBuildRef.current = null;
    }
  });
  useEffect(() => {
    if (inBuild) {
      setOutcome(null);
      return;
    }
    const last = lastBuildRef.current;
    lastBuildRef.current = null;
    if (!last) return;
    // 容器起来了、但分支状态没落盘（接口已报错）：不播「部署成功」，卡片直接显示真实状态（Codex P2，PR #1646）
    if (branch.stateFlushFailed) return;
    const result = deployOutcome({ status: branch.status, services: branch.services, participants: last.serviceIds, started: last.started });
    if (!result) return;
    setOutcome({ ...result, at: Date.now(), phase: last.phase, elapsedMs: last.elapsedMs, medianMs: last.medianMs });
    if (result.kind === 'done') setOutcomeSeen(false);
    // branch.services 只在翻转那一刻读：effect 只跟「是否在部署」与分支状态走，服务状态的后续抖动不重判。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inBuild, branch.status]);
  useEffect(() => {
    if (outcome?.kind !== 'done' || outcomeSeen) return;
    const el = cardRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setOutcomeSeen(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setOutcomeSeen(true);
        observer.disconnect();
      }
    }, { threshold: 0.4 });
    observer.observe(el);
    return () => observer.disconnect();
  }, [outcome, outcomeSeen]);
  useEffect(() => {
    // 「刚部署成功」停留 60 秒后页脚换回提交信息；从真正播出那一刻算起。
    if (outcome?.kind !== 'done' || !outcomeSeen) return;
    const timer = window.setTimeout(() => setOutcome(null), 60_000);
    return () => window.clearTimeout(timer);
  }, [outcome, outcomeSeen]);
  // 失败态一直留到「分支不再出错、这次失败的服务也不再出错」为止——单服务失败时分支仍是 running。
  const failureStillShowing = outcome?.kind === 'failed'
    && (isError || outcome.failedServiceIds.some((id) => branch.services?.[id]?.status === 'error'));
  useEffect(() => {
    if (outcome?.kind === 'failed' && !failureStillShowing) setOutcome(null);
    if (outcome?.kind === 'done' && branch.status !== 'running') setOutcome(null);
  }, [outcome, branch.status, failureStillShowing]);
  const finishing = outcome?.kind === 'done' && outcomeSeen && isRunning;
  /* 动效只在播出后的 1.9 秒内挂类名（外圈脉冲 1000ms 起、播 780ms），之后换成静态终态。原因：列表会因为别的分支状态变化而重排，
     DOM 节点一挪位置，浏览器就把 CSS 动画从头再播一遍——端口重新变暗、预览按钮重新隐身。 */
  const [finishAnimating, setFinishAnimating] = useState(false);
  useEffect(() => {
    if (!finishing) {
      setFinishAnimating(false);
      return;
    }
    setFinishAnimating(true);
    const timer = window.setTimeout(() => setFinishAnimating(false), 1900);
    return () => window.clearTimeout(timer);
  }, [finishing]);
  const failedPhase = failureStillShowing && outcome ? outcome.phase : null;
  const finishNote = finishing && outcome && outcome.medianMs && outcome.elapsedMs > 0
    ? (() => {
      const diff = outcome.elapsedMs - outcome.medianMs;
      if (Math.abs(diff) < 5000) return '与历史中位持平';
      return `比中位${diff > 0 ? '慢' : '快'} ${formatDurationZh(Math.abs(diff))}`;
    })()
    : '';
  const deployPhaseAttr = buildPhase ? buildPhase.key : showsIssue || failedPhase ? 'failed' : finishing ? 'done' : undefined;
  const phaseBarSource: BranchCardPhase | null = buildPhase || failedPhase || (finishing && outcome ? outcome.phase : null);
  const timeBadge = branchTimeBadge(branch, now, busySince);
  const origin = branchOriginBadge(branch);
  const runtime = branchRuntimeBadge(branch);
  const runtimeIconClass = runtime?.kind === 'pending'
    ? 'text-warn'
    : runtime?.prebuilt
    ? 'text-info'
    : runtime?.kind === 'mixed'
      ? 'text-violet-500'
      : runtime?.kind === 'release'
        ? 'text-ok'
        : 'text-info';
  const runtimeIconTitle = runtime
    ? `${runtime.label}: ${runtime.title}\n来源: ${origin.label} — ${origin.title}`
    : `源码版: 源码 / 热加载\n来源: ${origin.label} — ${origin.title}`;
  const role = branchVisualRole(branch.branch);
  // 停下的卡不再挂角色光晕（main 的绿边绿光读起来像「运行中」），只靠整卡变暗表达「没在跑」。
  const roleCardClass = !isRunning && !isError && !isInterim && !isBusy(branch) ? '' : branchRoleCardClass(role);
  const issueLabel = showsIssue ? branchIssueLabel(branch, projectProfileIds) : '';
  const issueClass = showsIssue ? branchIssueClass(branch, projectProfileIds) : '';
  const issueRailClass = showsIssue ? branchIssueRailClass(branch, projectProfileIds) : '';
  const aiState = aiOperationState(branch, now);
  const isAiOperated = aiState.visible;
  const isAiActive = aiState.active;
  const recentAiAgent = activityEvents.find((event) => event.agent)?.agent || '';
  const aiTitle = recentAiAgent ? `${aiState.title}\n最近 Agent: ${recentAiAgent}` : aiState.title;
  const aiRail = aiRailState(branch, activityEvents);
  const [tagEditorOpen, setTagEditorOpen] = useState(false);
  const [tagDraft, setTagDraft] = useState('');
  const [tagDraftError, setTagDraftError] = useState('');
  const [tagDeleteTarget, setTagDeleteTarget] = useState<string | null>(null);
  const [aiPanelOpen, setAiPanelOpen] = useState(false);
  const tagInputRef = useRef<HTMLInputElement | null>(null);
  // 整卡淡化:非 running 且非异常(异常需要醒目,不淡化)且非中间态。
  // 中间态保持正常亮度让 loading 动画清晰可见。
  const dimWholeCard = !isRunning && !isError && !isInterim && !activeInDrawer && !highlighted;
  const builderLabel = branch.builder?.name || branch.builder?.login || branch.githubSenderLogin || '';
  const builderAvatarUrl = branch.builder?.avatarUrl
    || branch.githubSenderAvatarUrl
    || githubAvatarUrlFromHandle(branch.builder?.login || branch.githubSenderLogin || branch.builder?.name);
  const builderTitle = branch.builder
    ? `构建者: ${builderLabel}${branch.builder.email ? ` <${branch.builder.email}>` : ''}`
    : branch.githubSenderLogin
      ? `推送者: @${branch.githubSenderLogin}`
      : '推送者: 未知（暂无 webhook sender / commit author 元数据）';
  const builderInitial = builderLabel ? (builderLabel.trim().charAt(0) || '?').toUpperCase() : '?';
  const footerSha = shortCommitSha(branch);
  const footerSubject = commitSubject(branch);
  const [builderAvatarStatus, setBuilderAvatarStatus] = useState<AvatarLoadStatus>(() => cachedAvatarStatus(builderAvatarUrl));
  const [commitMenuOpen, setCommitMenuOpen] = useState(false);
  const commitAnchorRef = useRef<HTMLButtonElement | null>(null);
  const aiAnchorRef = useRef<HTMLButtonElement | null>(null);
  const tagAnchorRef = useRef<HTMLButtonElement | null>(null);
  // 降温条件快捷编辑（2026-07-26 用户拍板）：调度器降温的提示条悬浮显示设置入口，
  // 就地改空闲阈值（PUT /api/scheduler/config，调度器每 tick 读配置——保存即生效）
  const [coolEditOpen, setCoolEditOpen] = useState(false);
  const [commitHistoryState, setCommitHistoryState] = useState<
    { status: 'idle' | 'loading' | 'ok' | 'error'; commits: BranchCommitSummary[]; message?: string }
  >({ status: 'idle', commits: [] });
  const stopSourceLabel = branch.lastStopSource === 'user' ? '用户'
    : branch.lastStopSource === 'scheduler' ? '调度器'
      : branch.lastStopSource === 'executor' ? '执行器'
        : branch.lastStopSource === 'cds' ? 'CDS'
          : branch.lastStopSource === 'webhook' ? 'GitHub'
            : branch.lastStopSource === 'ai' ? 'AI'
              : branch.lastStopSource === 'oom' ? 'OOM'
                : branch.lastStopSource === 'external' ? '外部'
                  : branch.lastStopSource === 'crash' ? '崩溃'
                    : branch.lastStopSource === 'system' ? '系统'
                      : '无记录';
  // 2026-06-24 可观测性补洞：把「等 CI 镜像」「CI 镜像未就绪」「从未部署」从泛化的
  // 「容器停止 · 无记录」里拆出来，别再把 idle 一律误标成「停止」。
  // - isCiWaiting：极速版还在等 GitHub Actions 把镜像构建好（不是停止，是没启动）。
  // - isCiFailed：CI 镜像构建失败 / 看门狗超时（有人类可读 ciImageError 归因）。
  // - hasStopSignal：严格对齐后端 isStoppedBranch 口径——services 非空 + 无任何活跃 service +
  //   至少一个 stopped。**不**把孤立的 lastStop* 元数据当停止信号（否则 services 已清空、
  //   只剩 lastStop* 残留的 idle 分支会被误显「容器停止」而非「待部署」，Bugbot Low）。
  //   面板里的来源/原因/时间文案仍读 lastStop*，只是不靠它来「判定是否停止」。
  // - isNeverDeployed：从没部署过（无 lastDeployAt、services 为空、无停止信号）→「待部署」。
  // prebuilt !== false 门：分支若从极速版切回源码模式，profile 路由只存 override、不清旧的
  // ciImageStatus，故源码模式分支不该再进 CI 等待/失败行（Codex P2）。用 !== false 而非
  // === true：deployRuntime 仅由 GET /branches 注入，SSE 新建的极速版分支缺它（缺省=显示，
  // 明确 prebuilt=false 即已切源码=隐藏），与下方 CI chip 同口径。
  // 优先级（precedence）：ciImageStatus='waiting'/'failed' 只由「新 push」写入（push 把分支
  // 重置进极速版等待），是比残留 service 状态**更新、更权威**的信号，故 CI 行优先于「容器停止」
  // 面板。一个真正被用户停掉的分支不会处于 'waiting'（停止动作不写 ciImageStatus），所以
  // 「停止 + waiting」这种组合只会出现在「停过 → 又 push」的场景，此时它确实在等 CI，应显示
  // 「等待 CI 镜像」而非「容器停止」（Bugbot：stopped services hide CI wait）。因此 isCiWaiting/
  // isCiFailed **不**再被 hasStopSignal 抑制；hasStopSignal 仅在 ciImageStatus 非 waiting/failed
  // 时（即 shouldShowStopReason 兜底）才显示停止面板。
  const branchServices = Object.values(branch.services || {});
  const hasStopSignal = branchServices.length > 0
    && !branchServices.some((svc) => svc.status === 'running' || svc.status === 'building'
      || svc.status === 'starting' || svc.status === 'restarting')
    && branchServices.some((svc) => svc.status === 'stopped');
  const ciPrebuilt = branch.deployRuntime?.prebuilt !== false;
  const isCiWaiting = !isRunning && !isInterim && ciPrebuilt && branch.ciImageStatus === 'waiting' && !branch.lastDeploymentCiFailure;
  const isCiFailed = !isRunning && !isInterim && !isError && ciFailedChip;
  const isNeverDeployed = !isRunning && !isInterim && !isError && !isCiWaiting && !isCiFailed
    && !hasStopSignal && !branch.lastDeployAt && branchServices.length === 0;
  // 真正展示「停止记录」面板：非运行/中间态，且排除上面那几种「其实没停止」的情况。
  const shouldShowStopReason = !isRunning && !isInterim && !isCiWaiting && !isCiFailed && !isNeverDeployed;
  const ciNotice = ciImageNotice(branch);
  const stopReasonText = branch.lastStopReason || '无停止记录';
  /* 卡面上的停止原因先说外因、再说要不要紧（external-cause-first）：来源标签已经写了
     「GitHub」，原因里再重复「GitHub webhook」只剩内部术语；容器还在就直接告诉用户能秒级恢复。 */
  const stopReasonDisplay = branch.lastStopSource === 'webhook' && /webhook/i.test(stopReasonText)
    ? '事件触发停止，无需处理'
    : stopReasonText;
  const failureAt = branch.lastDeployStartedAt || branch.lastDeployDispatchAt || branch.lastDeployAt || branch.lastPushAt || branch.createdAt;
  const statusTimeText = showsIssue || (outcome?.kind === 'failed')
    ? (failureAt ? formatRelativeTime(failureAt) : '时间未知')
    : (branch.lastStoppedAt ? formatRelativeTime(branch.lastStoppedAt) : '时间未知');
  /* 信息槽（端口槽下面那一行）：左边一句「它现在怎样」，右边一个时间。
     构建期间右边不再显示「部署 448s」——同一个数页脚已经在走，重复两遍只会互相打架。 */
  const serviceTotal = serviceCount(branch);
  const rebuildingServices = branchServices.filter((svc) => svc.status === 'building' || svc.status === 'starting' || svc.status === 'restarting');
  const cardSummary = buildPhase
    ? (() => {
      if ((buildPhase.key === 'ci-waiting' || buildPhase.key === 'queued') && runningCount > 0) return `${modeText} · 旧版本仍在服务`;
      if (rebuildingServices.length === 1) {
        const svc = rebuildingServices[0];
        return `${modeText} · ${svc.profileId} 正在${svc.status === 'building' ? '构建' : '启动'}`;
      }
      if (rebuildingServices.length > 1) return `${modeText} · ${rebuildingServices.length} 个服务在重建`;
      return modeText;
    })()
    : isRunning
      ? `${modeText} · ${runningCount === serviceTotal ? `${serviceTotal} 个服务运行` : `${runningCount}/${serviceTotal} 个服务运行`}`
      : isNeverDeployed
        ? '尚未部署'
        : isCiFailed
          ? `${modeText} · ${branch.lastDeploymentCiFailure ? '部署尚未开始' : '镜像未就绪'}`
          : serviceTotal > 0
            ? `${serviceTotal} 个服务已停止`
            : '没有运行中的服务';
  const metaBadge: { label: string; text: string; title: string } | null = failedPhase
    ? { label: '', text: statusTimeText, title: deployFailureMessage(branch, projectProfileIds) }
    : finishing
    ? { label: '', text: '刚刚', title: outcome ? `部署完成于 ${new Date(outcome.at).toLocaleString('zh-CN', { hour12: false })}` : '' }
    : buildPhase
    ? (branch.lastPushAt
      ? { label: '最近推送', text: formatRelativeTime(branch.lastPushAt), title: `GitHub push 到达 CDS: ${branch.lastPushAt}` }
      : branch.lastDeployAt
        ? { label: '上次部署', text: formatRelativeTime(branch.lastDeployAt), title: `上一次成功部署完成: ${branch.lastDeployAt}` }
        : null)
    : branch.lastDeploymentCiFailure
      ? { label: '', text: formatRelativeTime(branch.lastDeploymentCiFailure.checkedAt), title: ciNotice.title }
    : shouldShowStopReason && !isError && branch.lastStoppedAt
      ? { label: '', text: `${statusTimeText}停止`, title: `${stopSourceLabel} · ${branch.lastStoppedAt}\n${stopReasonText}` }
      : timeBadge;
  useEffect(() => {
    if (!tagEditorOpen) return;
    const frame = window.requestAnimationFrame(() => tagInputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [tagEditorOpen]);
  useEffect(() => {
    if (!isAiOperated && aiPanelOpen) {
      setAiPanelOpen(false);
    }
  }, [aiPanelOpen, isAiOperated]);
  useEffect(() => {
    setBuilderAvatarStatus(cachedAvatarStatus(builderAvatarUrl));
  }, [builderAvatarUrl]);
  const toggleCommitMenu = async (): Promise<void> => {
    const nextOpen = !commitMenuOpen;
    setCommitMenuOpen(nextOpen);
    if (!nextOpen || commitHistoryState.status === 'ok' || commitHistoryState.status === 'loading') return;
    setCommitHistoryState({ status: 'loading', commits: [] });
    try {
      const result = await apiRequest<{ commits?: BranchCommitSummary[] }>(
        `/api/branches/${encodeURIComponent(branch.id)}/git-log?count=6`,
      );
      setCommitHistoryState({ status: 'ok', commits: result.commits || [] });
    } catch (err) {
      setCommitHistoryState({
        status: 'error',
        commits: [],
        message: err instanceof ApiError ? err.message : String(err),
      });
    }
  };
  const submitTagDraft = async (): Promise<void> => {
    const trimmed = tagDraft.trim();
    if (!trimmed) {
      setTagDraftError('请输入标签名称');
      return;
    }
    if ((branch.tags || []).includes(trimmed)) {
      setTagDraftError('标签已存在');
      return;
    }
    await onAddTag?.(trimmed);
    setTagDraft('');
    setTagDraftError('');
    setTagEditorOpen(false);
    setTagDeleteTarget(null);
  };
  const commitHistoryPanel = commitMenuOpen ? (
    <AnchoredPopover open anchorRef={commitAnchorRef} widthRem={22.5} side="top" autoFocus="first" onDismiss={() => setCommitMenuOpen(false)}
      className="z-[300] rounded-md border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] p-2 shadow-2xl"
      role="menu"
      aria-label={`${branch.branch} 最近提交`}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="mb-1 flex items-center justify-between gap-2 px-1.5 text-[0.6875rem] text-muted-foreground">
        <span>最近提交</span>
        <span className="truncate font-mono">{branch.branch}</span>
      </div>
      {commitHistoryState.status === 'loading' ? <ContentLoading label="读取提交历史" variant="rows" /> : null}
      {commitHistoryState.status === 'error' ? (
        <div className="px-2 py-3 text-xs leading-5 text-destructive">{commitHistoryState.message || '读取失败'}</div>
      ) : null}
      {commitHistoryState.status === 'ok' && commitHistoryState.commits.length === 0 ? (
        <div className="rounded-md border border-dashed border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 px-3 py-3 text-xs leading-5 text-muted-foreground">
          这个分支还没有可展示的提交历史。
        </div>
      ) : null}
      {commitHistoryState.status === 'ok' && commitHistoryState.commits.length > 0 ? (
        <div className="max-h-56 overflow-y-auto pr-1">
          {commitHistoryState.commits.map((commit, index) => (
            <div
              key={`${commit.hash}-${index}`}
              className="grid grid-cols-[4rem_minmax(0,1fr)] gap-3 rounded-md px-2 py-1.5 text-xs hover:bg-muted/35"
              role="menuitem" tabIndex={0}
              title={`${commit.hash} ${commit.subject}`}
            >
              <span className="block truncate font-mono text-muted-foreground">{commit.hash}</span>
              <span className="min-w-0">
                <span className="block truncate text-foreground">{commit.subject || '未命名提交'}</span>
                <span className="mt-0.5 block truncate text-[0.6875rem] text-muted-foreground">
                  {[commit.author, commit.date].filter(Boolean).join(' · ')}
                </span>
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </AnchoredPopover>
  ) : null;

  return (
    <SurfaceCard
      surfaceId={`branch:${branch.id}`}
      ref={cardRef}
      data-branch-card-id={branch.id}
      onPointerEnter={warmBranchDrawer}
      onFocus={warmBranchDrawer}
      data-deploy-phase={deployPhaseAttr}
      draggable={draggableToGroup || undefined}
      className={`group relative flex cursor-pointer flex-col ${finishAnimating ? 'cds-finish-ring ' : ''}${phase === 'leaving' ? 'cds-branch-card-leave overflow-hidden' : phase === 'entering' ? 'cds-branch-card-enter' : ''} ${tagEditorOpen || tagDeleteTarget || aiPanelOpen || commitMenuOpen || portsPopoverOpen ? 'z-40 overflow-visible' : showsIssue ? 'overflow-visible' : phase || activeInDrawer || highlighted ? 'overflow-hidden' : 'overflow-hidden cds-cv-auto'} rounded-xl border ${
        failedPhase
          // 刚在眼前失败（含单服务部署失败、分支仍 running）：红边框承担「构建失败」信号；
          // 历史错误仍按错误分类配色。
          ? 'border-destructive/60 bg-[hsl(var(--surface-raised))] ring-1 ring-destructive/25'
          : showsIssue
            ? branchIssueCardClass(branch, projectProfileIds)
          : 'cds-branch-card border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))]'
      } transition-[border-color,box-shadow,opacity] duration-150 hover:border-[hsl(var(--hairline-strong))] hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 ${
        dimWholeCard ? 'opacity-60' : ''
      } ${roleCardClass} ${isInterim ? 'cds-branch-card-busy' : ''} ${isAiActive ? 'cds-ai-active-card' : ''} ${activeInDrawer ? 'cds-card-drawer-active' : highlighted ? 'cds-card-selected' : ''} ${selected ? 'ring-2 ring-primary/55 border-primary/55' : ''} ${highlightPulse ? 'cds-card-selected-flash' : ''}`}
      role="button"
      tabIndex={0}
      data-drawer-active={activeInDrawer || undefined}
      onClick={onDetail}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onDetail();
        }
      }}
      aria-label={`打开 ${branch.branch} 详情`}
    >
      {activeInDrawer ? (
        <div className="pointer-events-none absolute bottom-3.5 left-[0.3125rem] top-3.5 w-[3px] rounded-full bg-primary" aria-hidden />
      ) : highlighted ? (
        <div className="pointer-events-none absolute bottom-4 left-[0.3125rem] top-4 w-[2px] rounded-full bg-primary/60" aria-hidden />
      ) : null}
      {isAiActive ? (
        <>
          {/* 环境光：光带缓慢斜掠整卡。自带 overflow-hidden，卡片因浮层打开切到
              overflow-visible 时也不会溢出到相邻卡片上。 */}
          <div className="cds-ai-card-sweep pointer-events-none absolute inset-0 overflow-hidden rounded-xl" aria-hidden>
            <span />
          </div>
          <AiRail state={aiRail} orientation="v" />
        </>
      ) : null}
      {/* Header — 用户反馈 2026-05-06:
          - 时间和 ··· 不可挡住分支名 → 时间下沉到 chip 行右侧 / commit 行,
            顶行只保留 dot + 分支名 + ···(右上角缩到 6×6 容器,不挤标题)
          - 分支名给最大宽度,truncate(必要时 hover 显示完整) */}
      <header className="flex min-w-0 items-start justify-between gap-3 px-5 pt-5">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span className="mt-1.5 inline-flex h-4 w-4 shrink-0 items-center justify-center" title={batchMode || selected ? '勾选加入批量操作' : runtimeIconTitle}>
            {(batchMode || selected) ? (
              <input
                type="checkbox"
                checked={selected}
                aria-label={`选择分支 ${branch.branch}`}
                className="h-3.5 w-3.5 cursor-pointer rounded accent-primary"
                onClick={(event) => event.stopPropagation()}
                onChange={() => onToggleSelect()}
              />
            ) : (
              <span className="inline-flex">
                {runtime && (runtime.prebuilt || branch.deployRuntime?.prebuiltCoverage === 'partial') ? (
                  <PrebuiltRuntimeIcon
                    partial={branch.deployRuntime?.prebuiltCoverage === 'partial'}
                    pending={runtime.kind === 'pending'}
                    label={runtime.label}
                    className={isInterim ? 'animate-pulse' : ''}
                  />
                ) : runtime ? (
                  <Rocket
                    className={`h-4 w-4 ${runtimeIconClass} ${isInterim ? 'animate-pulse' : ''}`}
                    aria-label={runtime.label}
                  />
                ) : (
                  <Github
                    className={`h-4 w-4 ${runtimeIconClass} ${isInterim ? 'animate-pulse' : ''}`}
                    aria-label="源码版"
                  />
                )}
              </span>
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-start gap-2">
              <h3
                className="cds-branch-name min-w-0 flex-1 line-clamp-2 break-words [overflow-wrap:anywhere] group-focus-visible:line-clamp-none text-[1.0625rem] font-semibold leading-7"
                title={branch.branch}
              >
                {/* 智能词元断行：弱化常见前缀（codex/ 等）并在分隔符处优先断行，防止长后缀数字如 20261212 被硬劈成两半 */}
                {renderSmartBranchNameTokens(branch.branch)}
              </h3>
              {activeInDrawer ? (
                <span
                  data-testid="branch-active-viewing-badge"
                  className="mt-1 inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full border border-primary/25 bg-primary/[0.08] px-2 text-[0.6875rem] font-medium tracking-tight text-primary"
                >
                  <span className="h-[0.3125rem] w-[0.3125rem] rounded-full bg-primary" aria-hidden />
                  当前查看
                </span>
              ) : null}
              {branch.isFavorite ? <Star className="mt-2 h-3 w-3 shrink-0 fill-current text-warn" /> : null}
              {pinnedGroupName ? (
                <Pin
                  className="mt-2 h-3 w-3 shrink-0 text-primary"
                  aria-label={`已手动钉入「${pinnedGroupName}」`}
                  data-branch-pinned-group={pinnedGroupName}
                >
                  <title>{`已手动钉入「${pinnedGroupName}」，优先于规则`}</title>
                </Pin>
              ) : null}
              {branch.isColorMarked ? <Lightbulb className="mt-2 h-3 w-3 shrink-0 text-primary" /> : null}
              {branch.githubPrNumber && branch.githubRepoFullName ? (() => {
                const prHref = githubPullRequestUrl(branch.githubRepoFullName, branch.githubPrNumber);
                return prHref ? (
                  <a
                    href={prHref}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(event) => event.stopPropagation()}
                    title={`打开关联 GitHub PR #${branch.githubPrNumber}`}
                    className="mt-1 inline-flex h-5 shrink-0 items-center rounded border border-primary/35 bg-primary/10 px-1.5 font-mono text-[0.625rem] font-semibold text-primary transition-colors hover:bg-primary/15 hover:underline"
                  >
                    #{branch.githubPrNumber}
                  </a>
                ) : null;
              })() : null}
              {branch.mirror ? (
                <span
                  className="mt-1 shrink-0 rounded border border-info/40 bg-info-soft px-1 text-[0.5625rem] font-semibold leading-4 text-info"
                  title={`父实例镜像：状态是采集时刻（${new Date(branch.mirror.capturedAt).toLocaleString('zh-CN', { hour12: false })}）的状态，本实例上没有对应容器，只读`}
                  data-testid="branch-mirror-badge"
                >镜像</span>
              ) : null}
              {/* PR 徽章 2026-08-05 收进右上角 ... 菜单：它挤占标题宽度，而标题
                  （分支名）才是这张卡最需要看清的东西。入口见 BranchMoreMenu。 */}
              {isAiOperated ? (
                <button
                  type="button"
                  className={`relative mt-1 inline-flex h-5 shrink-0 items-center gap-1 rounded border px-1.5 text-[0.625rem] font-semibold transition-colors ${isAiActive ? 'cds-ai-badge-ring' : ''} ${aiBadgeClass(aiState.status)}`}
                  title={aiTitle}
                  aria-expanded={aiPanelOpen}
                  onClick={(event) => {
                    event.stopPropagation();
                    setTagEditorOpen(false);
                    setTagDeleteTarget(null);
                    aiAnchorRef.current = event.currentTarget;
                    setAiPanelOpen((current) => !current);
                  }}
                >
                  <Bot className="h-2.5 w-2.5" aria-hidden />
                  AI
                </button>
              ) : null}
            </div>
          </div>
        </div>

        <div className="relative flex shrink-0 items-start" onClick={(event) => event.stopPropagation()}>
          <BranchMoreMenu
            busy={busy}
            deleteDisabled={deleteBusy}
            branch={branch}
            onPull={onPull}
            onStop={onStop}
            onForceRebuild={onForceRebuild}
            onReset={onReset}
            onToggleFavorite={onToggleFavorite}
            onToggleDebug={onToggleDebug}
            onEditTags={onEditTags}
            onDelete={onDelete}
            groupMenu={groupMenu}
            currentGroupId={currentGroupId ?? null}
            pinned={Boolean(pinnedGroupName)}
          />
        </div>
      </header>

      {aiPanelOpen && isAiOperated ? (
        <AnchoredPopover open anchorRef={aiAnchorRef} widthRem={21.25} align="end" onDismiss={() => setAiPanelOpen(false)}
          className="z-[300] rounded-md border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] p-3 text-xs shadow-2xl"
          role="dialog" aria-label={`${branch.branch} AI 操作记录`} onClick={event => event.stopPropagation()}>
          <div className="mb-2 flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2 font-semibold">
              <Bot className={`h-4 w-4 ${isAiActive ? 'text-info' : aiState.status === 'timeout' ? 'text-warn' : 'text-muted-foreground'}`} />
              <span className="truncate">{aiState.label}</span>
              {recentAiAgent ? (
                <span className="max-w-[7.5rem] truncate rounded border border-info/25 bg-info/10 px-1.5 py-0.5 text-[0.625rem] text-info">
                  {recentAiAgent}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted/40 hover:text-foreground"
              onClick={() => setAiPanelOpen(false)}
              aria-label="关闭 AI 操作面板"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="grid gap-1.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/55 px-3 py-2 text-muted-foreground">
            <div className="flex justify-between gap-3">
              <span>最近操作</span>
              <span className="text-foreground">{aiState.relative || '-'}</span>
            </div>
            <div className="flex justify-between gap-3">
              <span>最后时间</span>
              <span className="font-mono">{formatLocalDateTime(aiState.lastAt)}</span>
            </div>
            <div className="flex justify-between gap-3">
              <span>租约超时</span>
              <span className="font-mono">{formatLocalDateTime(aiState.timeoutAt)}</span>
            </div>
            <div className="flex justify-between gap-3">
              <span>结束判定</span>
              <span className="text-foreground">
                {aiState.status === 'active' ? '租约内' : aiState.status === 'timeout' ? '租约超时' : '已释放'}
              </span>
            </div>
            <div className="flex justify-between gap-3">
              <span>记录次数</span>
              <span className="text-foreground">{branch.aiOpCount || activityEvents.length || 1}</span>
            </div>
            <div className="flex justify-between gap-3">
              <span>最近 Agent</span>
              <span className="min-w-0 max-w-[11.25rem] truncate text-foreground">{recentAiAgent || '-'}</span>
            </div>
          </div>
          <div className="mt-2 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 px-3 py-2 leading-5 text-muted-foreground">
            {aiState.status === 'active'
              ? '当前仍在 AI 租约窗口内；如果超时前没有续租，会自动降级为已超时。'
              : aiState.status === 'timeout'
                ? '超过租约窗口后没有新的 AI 续租记录，按已超时处理。'
                : '当前分支未处于 AI 活跃窗口，视为 AI 已释放。'}
          </div>
          <div className="mt-3">
            <div className="mb-1.5 text-[0.6875rem] font-medium text-muted-foreground">最近 AI 记录</div>
            {activityEvents.length > 0 ? (
              <div className="max-h-32 space-y-1 overflow-auto pr-1">
                {activityEvents.map((event) => (
                  <div key={event.id} className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 px-2 py-1.5">
                    <div className="flex items-center gap-2">
                      <span className={`rounded border px-1 py-0.5 font-mono ${activityStatusClass(event.status)}`}>{event.status}</span>
                      <span className="min-w-0 flex-1 truncate text-foreground">{activityLabel(event)}</span>
                      <span className="font-mono text-muted-foreground">{formatDuration(event.duration)}</span>
                    </div>
                    <div className="mt-1 flex items-center gap-2 text-[0.6875rem] text-muted-foreground">
                      <span>{activitySourceLabel(event)}</span>
                      <span>{formatShortTime(event.ts)}</span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="rounded border border-dashed border-[hsl(var(--hairline))] px-2 py-2 text-muted-foreground">
                暂无细分活动；当前只拿到分支级 AI 占用时间与次数。
              </div>
            )}
          </div>
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setAiPanelOpen(false);
                onDetail();
              }}
            >
              打开详情
            </Button>
            {isRunning ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!handlers.canPreview}
                title={!handlers.canPreview ? MEMBER_PREVIEW_MODE_NOTICE : undefined}
                onClick={() => {
                  setAiPanelOpen(false);
                  onPreview();
                }}
              >
                <ExternalLink />
                人工预览
              </Button>
            ) : null}
          </div>
        </AnchoredPopover>
      ) : null}

      {/* 状态/服务 chip 行 — wrap 不 nowrap。应用 chips 全部显示(超过 8 个才
          折叠为「+N」,可展开);基础容器走虚线托盘、永远完整(2026-07-05 方案 C)。
          用户反馈 2026-05-06:
          - running 时端口 chip 已带绿点,"运行中"chip 完全冗余 → 删
          - 启动中 / 异常 时,端口 chip 色统一跟 branch 状态(以前是
            service.status,会出现"branch 启动中蓝 / 服务 chip 绿"割裂)
          - 时间挪到这一行最右,小号灰字,绝对不挡分支名 */}
      {/* 网格按同排最高卡片拉齐，失败摘要最多两行，完整原因在分支详情。 */}
      {showsIssue && !failedPhase ? (
        <div className={`mx-5 mt-3 flex min-w-0 flex-col gap-0.5 rounded-md border px-2.5 py-1 ${issueClass}`}>
          <div className="flex min-w-0 items-center gap-1.5 text-xs leading-4">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 truncate">{issueLabel}</span>
            <span className="ml-auto shrink-0 whitespace-nowrap font-normal opacity-75">{statusTimeText}</span>
          </div>
          <div className="line-clamp-2 break-words text-xs font-normal leading-5 text-foreground/85">
            {deployFailureMessage(branch, projectProfileIds).replace(`${issueLabel}：`, '')}
          </div>
        </div>
      ) : (
      <div className="relative mx-5 mt-3 flex h-7 min-w-0 flex-nowrap items-center gap-2">
        {/* 复制集标识（2026-07-25 用户拍板三改）：项目级复制集已在右侧显形为独立派生卡，
            主卡只标「已复制」不再列 xN；容器级仍是每容器专属色 chip + xN。健康态不用红
            （红色专属出错——有副本 error 才转红）。 */}
        {(() => {
          const entries = replicaEntries;
          if (entries.length === 0) return null;
          const mode = (branch as { replicaMode?: 'container' | 'project' }).replicaMode ?? 'container';
          if (mode === 'project') {
            const bad = entries.some(([, rs]) => (rs.members ?? []).some((m) => m.status === 'error'));
            return (
              <span className={`inline-flex h-7 min-w-0 shrink items-center gap-1 rounded-md border px-2 text-xs font-medium ${bad ? 'border-destructive/60 bg-destructive/10 text-destructive' : 'border-indigo-500/50 bg-indigo-500/10 text-indigo-500'}`}
                title={bad ? '项目级复制集有副本异常，详见右侧复制集卡' : '该分支已做项目级复制：复制集实例组显示在右侧独立卡片'}>
                <Layers className="h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 truncate">{bad ? '已复制 · 有异常' : '已复制'}</span>
              </span>
            );
          }
          // 容器级：只占一格。一个容器做了复制就写「api x3」；多个就合成「复制集 · N」，明细放 title。
          const projectId = (branch as { projectId?: string }).projectId;
          const bad = entries.some(([, rs]) => (rs.members ?? []).some((m) => m.status === 'error'));
          const [firstPid, firstRs] = entries[0];
          const color = bad ? '#ef4444' : entries.length === 1 ? profileColor(firstPid) : '#6366f1';
          const detail = entries.map(([pid, rs]) => {
            const n = rs.members?.length ?? 0;
            const pidBad = (rs.members ?? []).some((m) => m.status === 'error');
            return pidBad ? `${pid}：有副本异常，进「运行」页签查看` : `${pid}：复制集 1 主 + ${n} 副本，入口按权重分流`;
          }).join('\n');
          return (
            <span
              className="inline-flex h-7 min-w-0 shrink items-center gap-1 rounded-md border px-2 text-xs font-medium"
              style={{ borderColor: `${color}80`, color, background: `${color}1a` }}
              title={detail}
            >
              <Layers className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 truncate">
                {entries.length === 1
                  ? `${profileShortName(firstPid, projectId)} x${(firstRs.members?.length ?? 0) + 1}`
                  : `复制集 · ${entries.length}`}
              </span>
            </span>
          );
        })()}
        {/* 2026-06-22 用户主诉求：停止/降温/出错（!running && !interim）时，隐藏"服务端口那一横"，
            在同一槽位单行显示「容器停止/出错」统一标识 + 信息提醒（停止来源/调度器降温原因/错误），
            让每张卡片这一行恒为单行 → 等高。运行/中间态才显示端口 chip。
            2026-06-24：在「停止」面板之前先拦截「等 CI 镜像 / CI 未就绪 / 待部署」三种
            其实没停止的 idle 态，别再把它们误标成「容器停止 · 无记录 · 时间未知」。 */}
        {isCiWaiting || isCiFailed ? (
          <CiImageNotice branch={branch} className={`h-7 min-w-0 flex-1 rounded-md border px-2.5 text-xs [&>div]:h-full ${isCiFailed ? issueClass : 'border-[hsl(var(--hairline))] text-muted-foreground'}`} />
        ) : isNeverDeployed ? (
          <div
            className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 px-2.5 text-xs text-muted-foreground"
            title="该分支尚未部署预览（push 后会自动构建，或在分支详情手动部署）"
          >
            <Rocket className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="shrink-0 font-medium text-foreground/80">待部署</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground/85">尚未构建预览,推送或手动部署后启动</span>
          </div>
        ) : shouldShowStopReason && !failedPhase ? (
          <div
            className={`group flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md border px-2.5 text-xs ${isError ? issueClass : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 text-muted-foreground'}`}
            title={isError
              ? deployFailureMessage(branch, projectProfileIds)
              : `${stopSourceLabel} · ${branch.lastStoppedAt || '时间未知'}\n${stopReasonText}${branch.lastStopSource === 'webhook' ? '\nGitHub 侧的 PR 合并/关闭、分支删除，或 PR 评论里的停止指令都会走这条路径' : ''}`}
          >
            {isError ? <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden /> : <PowerOff className="h-3.5 w-3.5 shrink-0" aria-hidden />}
            {isError ? (
              // 出错：直接展示完整失败原因（含"应用代码错误："前缀 + 服务名/就绪探测超时等），
              // 这是唯一的错误提醒——原先卡片底部单独的 BranchFailureHint 已并入此槽位（2026-06-22）。
              <span className="min-w-0 flex-1 truncate">{deployFailureMessage(branch, projectProfileIds)}</span>
            ) : (
              <>
                <span className="shrink-0 font-medium text-foreground/80">{stopSourceLabel}</span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground/85">{stopReasonDisplay}</span>
              </>
            )}
            {/* 调度器降温条：悬浮显示「设置降温条件」（2026-07-26 用户拍板）——
                就地改空闲阈值，保存即生效，不用去 CDS 系统设置绕一圈 */}
            {handlers.canManageConsole && !isError && branch.lastStopSource === 'scheduler' ? (
              <button
                type="button"
                className="shrink-0 rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-1.5 py-0.5 text-[0.625rem] font-medium text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
                title="设置降温条件：修改调度器空闲阈值（CDS 系统设置，全部分支生效，保存即刻生效）"
                onClick={(e) => { e.stopPropagation(); if (handlers.canManageConsole) setCoolEditOpen(true); }}
              >
                设置降温条件
              </button>
            ) : null}
          </div>
        ) : (
          <>
        {/* status chip 仅在异常态显示;running 删除(冗余)。
            2026-07-26 用户拍板：构建中的「状态 + 计时 + 模式/耗时/预计进度」全部
            挪到卡片底部 footer 右下角——顶部这一行构建期间保持端口/容器信息不动。 */}
        {/* 「等待 CI 镜像」2026-09-29 起是页脚阶段条的一段，不再插在端口行里把端口挤换行。 */}
        {/* 端口行是单行固定槽：这里只放一个短标记，完整说明进 title，动作收成「点标记开详情 + 图标看 CI」，
            不再用「CI 构建失败 / 查看 / 切回源码编译」一整串把后面的端口与「+N」挤出卡片。 */}
        {ciFailedChip ? (
          <span
            className="inline-flex h-6 min-w-0 shrink items-center gap-1 rounded-md border border-warn/40 bg-warn-soft px-2 text-xs text-warn"
            title={`${ciNotice.title}：${ciNotice.message} 旧版本仍在服务，点击查看详情。`}
          >
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onDetail(); }}
              className="inline-flex min-w-0 items-center gap-1 font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warn/40"
              aria-label={`${ciNotice.title}，查看原因；旧版本仍在服务`}
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" aria-hidden />
              <span className="min-w-0 truncate">{ciNotice.title}</span>
            </button>
            {ciNotice.actionUrl && (branch.lastDeploymentCiFailure?.actionUrl || branch.ciWorkflowRunUrl) ? (
              <a
                href={ciNotice.actionUrl}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => e.stopPropagation()}
                className="inline-flex shrink-0 items-center opacity-80 hover:opacity-100"
                aria-label="查看 CI 运行记录"
                title="查看 CI 运行记录"
              >
                <ExternalLink className="h-3 w-3" aria-hidden />
              </a>
            ) : null}
          </span>
        ) : null}
        {portedResources.length > 0 ? (
          <>
            {visibleAppResources.map((resource, chipIndex) => {
              // 端口 chip 颜色优先跟 branch 整体态:isInterim/isError 时强制对齐
              // (端口监听了不代表流量已通,容易给用户"绿色=就绪"的错觉);
              // running 时才用 service 自身状态做精细化区分。
              // 刚失败的卡（failedPhase）按服务自身状态着色：只把出事的那个服务标红，
              // 其余照常——一眼看出是谁挂的（2026-09-29 设计稿 E 态）。
              const chipStatus = isInterim ? branch.status : isError && failedPhase ? resource.status : isError ? branch.status : resource.status;
              const chipRailClass = isError && !failedPhase ? issueRailClass : statusRailClass(chipStatus);
              // "碎点"治理(2026-06-26 用户验收 #5):running 态由 chip 底色已表达,无需再缀一个
              // 状态点;只在 error/中间态保留状态点(负面/过渡信号才值得这一点)。
              const showDot = isInterim || (isError && (!failedPhase || resource.status === 'error'));
              // 构建期间逐个服务区分：正在重建的那几个变暗并呼吸，其余（旧版本还在服务）保持常亮，
              // 一眼看出是哪个服务在拖后腿（2026-09-29 设计稿 C 态）。
              const chipRebuilding = Boolean(buildPhase) && ['building', 'starting', 'restarting'].includes(resource.status);
              const showPort = chipDisplay.port && typeof resource.port === 'number';
              const chipToneClass = chipStatus === 'running'
                ? 'border-ok/25 bg-ok-soft text-foreground/85 hover:border-ok/40 hover:bg-ok-soft hover:text-foreground'
                : chipStatus === 'error'
                  ? 'border-destructive/30 bg-destructive/10 text-foreground/85 hover:border-destructive/45 hover:bg-destructive/15 hover:text-foreground'
                  : isInterim
                    ? 'border-info/30 bg-info-soft text-foreground/85 hover:border-info/45 hover:bg-info-soft hover:text-foreground'
                    : 'border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))]/75 text-foreground/75 hover:border-primary/30 hover:bg-[hsl(var(--surface-raised))]/90 hover:text-foreground';
              return (
                <button
                  key={resource.id}
                  type="button"
                  className={`inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs shadow-[inset_0_1px_0_rgba(255,255,255,0.035)] transition-[background-color,border-color,color,box-shadow] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 ${chipToneClass} ${
                    resource.access === 'external' ? 'ring-1 ring-[hsl(var(--hairline))]' : ''
                  }${finishAnimating ? ' cds-finish-chip' : ''}${chipRebuilding ? ' opacity-55' : ''}`}
                  style={finishAnimating ? { animationDelay: `${700 + chipIndex * 40}ms` } : undefined}
                  title={`${resource.displayName}\n${resource.serviceName}${resource.containerName ? ` · ${resource.containerName}` : ''}${typeof resource.port === 'number' ? `\n端口 :${resource.port}` : ''}\n点击打开资源面板`}
                  aria-label={`打开 ${resource.displayName} 资源面板`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onResourcePanel?.(resource);
                  }}
                >
                  {showDot ? <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${chipRailClass}${chipRebuilding ? ' animate-pulse' : ''}`} aria-hidden /> : null}
                  {chipDisplay.icon ? <ResourceIcon resource={resource} className="h-3.5 w-3.5 shrink-0 opacity-85 saturate-100 brightness-105" /> : null}
                  {showPort ? <span className="font-mono text-foreground/80">:{resource.port}</span> : null}
                </button>
              );
            })}
            {foldedAppCount + infraResources.length > 0 ? (
              // 「+N」折叠气泡（2026-09-29 起 N 含基础设施：托盘从卡面挪到页头汇总，
              // 这里保留逐分支直达资源面板 / 数据库工作台的入口，不丢能力）:悬浮 / 点击 / 键盘弹出浮层展开全部端口。浮层
              // 经共享浮层挂到 body，只展开当前卡，不推挤网格，并按可见视口避让。
              // 交互契约(2026-07-14,修 Codex P2 键盘/触摸可达性):
              //  - 点击/回车/触摸 = 打开(set true,不 toggle):触摸端 mouseenter+click 会
              //    连发两次,toggle 会一开一关净关闭 → 改为幂等打开,任何模态都能开。
              //  - onBlur 挂在 wrapper 上并判 relatedTarget 是否仍在 wrapper 内:
              //    Tab 进入菜单项时焦点仍在 wrapper 内 → 不关闭,菜单项可被 Tab 逐个聚焦
              //    (原来 onBlur 挂 button 上,Tab 一离开 button 就 unmount,菜单永远够不到)。
              //  - 关闭走:鼠标移出 / 焦点离开 wrapper / Esc / 点中某个端口。
              <span
                ref={portsAnchorRef}
                className="relative inline-flex shrink-0"
                onMouseEnter={() => setPortsPopoverOpen(true)}
                onMouseLeave={event => { if (!portsPanelRef.current?.contains(event.relatedTarget as Node | null)) setPortsPopoverOpen(false); }}
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null) && !portsPanelRef.current?.contains(event.relatedTarget as Node | null)) {
                    setPortsPopoverOpen(false);
                  }
                }}
                onKeyDown={(event) => {
                  // 拦掉浮层内的键盘事件,别冒泡到卡片根的 onKeyDown——那里 Enter/Space 会
                  // preventDefault + 导航到详情,会抢掉「+N」/菜单项的原生 click 激活。
                  // 只 stopPropagation、不 preventDefault:让原生 button click 照常触发
                  // onClick(打开浮层 / 打开端口面板)。Esc 关闭浮层。
                  if (event.key === 'Escape') {
                    portsAnchorRef.current?.querySelector('button')?.focus();
                    setPortsPopoverOpen(false);
                  }
                  event.stopPropagation();
                }}
              >
                <button
                  type="button"
                  className="inline-flex h-6 shrink-0 items-center rounded-md border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))]/75 px-2 text-xs text-muted-foreground transition-colors hover:border-primary/30 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                  title={`还有 ${foldedAppCount} 个服务端口${infraResources.length > 0 ? `、${infraResources.length} 个基础设施` : ''}，点击或悬浮展开`}
                  aria-haspopup="menu"
                  aria-expanded={portsPopoverOpen}
                  onClick={(event) => {
                    event.stopPropagation();
                    setPortsPopoverOpen(true);
                  }}
                >
                  +{foldedAppCount + infraResources.length}
                </button>
                {portsPopoverOpen ? (
                  // 外层从 +N 底边(top-full,0 间距)起,用透明 pt-1.5 把可见面板往下推 6px:
                  // 视觉上仍有 6px 间隙,但这 6px 属于 wrapper 子树、被 hover 覆盖 —— 鼠标从
                  // +N 移到端口时不再跨越「空隙」触发 wrapper 的 onMouseLeave(Codex P2 悬停桥)。
                  <AnchoredPopover open anchorRef={portsAnchorRef} contentRef={portsPanelRef} widthRem={20} gap={0} onDismiss={() => setPortsPopoverOpen(false)}
                    onMouseLeave={event => { if (!portsAnchorRef.current?.contains(event.relatedTarget as Node | null)) setPortsPopoverOpen(false); }}
                    className="z-[300] pt-1.5" role="menu" aria-label="全部服务端口"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <div
                      className="flex max-w-[min(20rem,calc(100vw-3rem))] flex-wrap gap-1.5 rounded-md border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] p-2 shadow-2xl"
                    >
                      {appResources.map((resource) => (
                        <button
                          key={resource.id}
                          type="button"
                          role="menuitem"
                          className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] px-2 text-xs text-foreground/80 transition-colors hover:border-primary/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                          title={`${resource.displayName}${typeof resource.port === 'number' ? `\n端口 :${resource.port}` : ''}\n点击打开资源面板`}
                          onClick={(event) => {
                            event.stopPropagation();
                            setPortsPopoverOpen(false);
                            onResourcePanel?.(resource);
                          }}
                        >
                          <ResourceIcon resource={resource} className="h-3.5 w-3.5 shrink-0 opacity-85" />
                          {typeof resource.port === 'number' ? <span className="font-mono text-foreground/80">:{resource.port}</span> : null}
                        </button>
                      ))}
                      {infraResources.length > 0 ? (
                        <>
                          <span className="basis-full pt-1 text-[0.625rem] font-semibold tracking-wider text-muted-foreground/75">基础设施 · 项目共享</span>
                          {infraResources.map((resource) => (
                            <button
                              key={resource.id}
                              type="button"
                              role="menuitem"
                              className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-dashed border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] px-2 text-xs text-foreground/80 transition-colors hover:border-primary/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                              title={`${resource.displayName}（基础设施 · 项目共享）${typeof resource.port === 'number' ? `\n端口 :${resource.port}` : ''}\n点击打开资源面板`}
                              onClick={(event) => {
                                event.stopPropagation();
                                setPortsPopoverOpen(false);
                                onResourcePanel?.(resource);
                              }}
                            >
                              {resource.status === 'error' ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive" aria-hidden /> : null}
                              <ResourceIcon resource={resource} className="h-3.5 w-3.5 shrink-0 opacity-85" />
                              <span className="font-semibold">{infraShortName(resource.runtime)}</span>
                              {typeof resource.port === 'number' ? <span className="font-mono text-foreground/70">:{resource.port}</span> : null}
                            </button>
                          ))}
                        </>
                      ) : null}
                    </div>
                  </AnchoredPopover>
                ) : null}
              </span>
            ) : null}
            {infraErrorChip ? (
              <span
                className="inline-flex h-6 min-w-0 shrink items-center gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-2 text-xs text-destructive"
                data-infra-error-chip
                title={infraResources.filter((resource) => resource.status === 'error').map((resource) => `${resource.displayName}${resource.errorMessage ? `：${resource.errorMessage}` : ''}`).join('\n')}
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive" aria-hidden />
                <span className="min-w-0 truncate">基础设施异常</span>
              </span>
            ) : null}
            {/* 基础设施托盘 2026-09-29 挪到页头汇总（每张卡都一样，重复 N 遍等于每张卡浪费一行，
                而且它正是「运行中的卡比停止的卡高一截」的来源）；卡面只在出异常时报一个 chip，
                逐分支入口收进上面的「+N」浮层。 */}
          </>
        ) : (
          // 没有 port 时显示概览(只有当至少有 service 才显示,否则啥都不显示)
          serviceCount(branch) > 0 ? (
            <span className="inline-flex h-6 shrink-0 items-center rounded-md border border-[hsl(var(--hairline))] px-2 text-xs text-muted-foreground">
              服务 {runningCount}/{serviceCount(branch)}
            </span>
          ) : null
        )}
        {/*
          P0 止血(2026-05-29):期望态 vs 实际态漂移徽标 + 一键收敛。
          病根:branch.services 是上次部署的快照,项目新增 build profile 后已部署
          分支不回灌 → main 3 个服务、PR 分支 2 个,卡片只显示数量看不出少了谁。
          后端 summarizeBranchDeployRuntime 已算好 drift,这里显式化:
            - 文案点名"缺 N 个 / M 个异常",hover 看具体哪几个 profile
            - 点击 = onDeploy(走 /deploy 读全部 profile 补齐),而非 force-rebuild
              (后者只 rebuild 快照里已有的,补不回缺失服务,正是病根本身)
        */}
        {branch.deployRuntime?.drift?.hasDrift ? (() => {
          const drift = branch.deployRuntime!.drift!;
          const missing = drift.missingProfileIds;
          const unhealthy = drift.unhealthyProfileIds;
          const parts: string[] = [];
          if (missing.length > 0) parts.push(`缺 ${missing.length} 个服务`);
          if (unhealthy.length > 0) parts.push(`${unhealthy.length} 个服务异常`);
          const detailLines = [
            `期望 ${drift.expectedCount} 个服务，实际健康 ${drift.healthyCount} 个`,
            missing.length > 0 ? `缺失（从未部署或被移除）: ${missing.join(', ')}` : '',
            unhealthy.length > 0 ? `异常（停止/错误）: ${unhealthy.join(', ')}` : '',
            '点击重新部署：按项目最新构建配置重新部署，补齐缺失/异常的服务',
          ].filter(Boolean);
          return (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onDeploy();
              }}
              disabled={busy || isInterim}
              className="inline-flex h-6 min-w-0 shrink items-center gap-1.5 rounded-md border border-warn/40 bg-warn-soft px-2 text-xs font-medium text-warn transition-colors hover:bg-warn-soft disabled:opacity-50"
              title={detailLines.join('\n')}
              aria-label={`${parts.join('，')}，点击重新部署`}
              data-drift-chip
            >
              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />
              <span className="min-w-0 truncate">{parts.join(' · ')}</span>
              <span className="shrink-0 text-warn/70">重新部署</span>
            </button>
          );
        })() : null}
          </>
        )}
      </div>
      )}
      {!showsIssue || failedPhase ? (
        <div className="mx-5 mt-2.5 mb-3 flex min-h-[1.125rem] min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs leading-[1.125rem] text-muted-foreground">
          {failedPhase ? (
            <span className="min-w-0 max-w-full truncate text-destructive">
              {deployFailureMessage(branch, projectProfileIds).replace(`${issueLabel}：`, '')}
            </span>
          ) : finishing ? (
            /* 与页脚同样交叉换字：原来那句先留着，新的一句浮上来时它才退场，这一行任何时刻都不空。 */
            <span className="relative block min-w-0 flex-1 self-stretch">
              {finishAnimating ? <span className="cds-finish-note-out absolute inset-0 truncate" aria-hidden>{cardSummary}</span> : null}
              <span className={`${finishAnimating ? 'cds-finish-note ' : ''}absolute inset-0 truncate text-ok`}>刚部署成功{finishNote ? ` · ${finishNote}` : ''}</span>
            </span>
          ) : (
            <span className="min-w-0 truncate" title={cardSummary}>{cardSummary}</span>
          )}
          {metaBadge ? (
            <span className="shrink-0 whitespace-nowrap" title={metaBadge.title}>
              {metaBadge.label ? `${metaBadge.label} ` : ''}{metaBadge.text}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* 停止/降温/出错的统一状态提醒已并入上方端口槽位（同一行、等高），不再单独占一行。 */}

      {/* 标签 chips 行(还原 legacy app.js:3868-3881):
          - 卡片内 tag chip 只展示；点击 chip/行空白处走卡片整体 onClick 打开详情
          - hover 时右侧出现 × 单删按钮(快速删除,无确认)
          - "+ 标签"按钮 → 原地浮层输入,单条新增(乐观更新 + 失败回滚)
          - 多于 3 个时折叠为"+N",避免撑爆卡片宽度。点击折叠按钮跳到批量编辑。
          - 只有 × / +N / +标签 这些明确按钮 stopPropagation。 */}
      {/* handlers 重构后标签回调恒定存在，原可选 prop 守卫移除 */}
      {(branch.tags?.length || tagEditorOpen || tagDeleteTarget) ? (
        <div className="relative mx-5 mt-2 mb-3 flex min-h-6 min-w-0 flex-wrap items-center gap-1.5">
          {(branch.tags || []).slice(0, 3).map((tag) => {
            const isActive = activeTagFilter === tag;
            return (
              <span
                key={tag}
                className={`group/tag inline-flex h-6 min-w-0 items-center gap-1 rounded-md border px-2 text-[0.6875rem] font-medium shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] transition-colors ${
                  isActive
                    ? 'border-primary/45 bg-primary/15 text-primary'
                    : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-foreground/75 hover:border-primary/40 hover:bg-primary/10 hover:text-primary'
                }`}
                title={`标签: ${tag}`}
              >
                <Tags className="h-3 w-3 shrink-0" aria-hidden />
                <span className="min-w-0 max-w-[7.5rem] truncate">{tag}</span>
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    setTagEditorOpen(false);
                    tagAnchorRef.current = event.currentTarget;
                    setTagDeleteTarget((current) => (current === tag ? null : tag));
                  }}
                  className="ml-0.5 inline-flex h-3.5 w-3.5 items-center justify-center rounded-sm opacity-0 transition-opacity hover:bg-destructive/20 hover:text-destructive group-hover/tag:opacity-100 focus:opacity-100"
                  title="删除标签"
                  aria-label={`删除标签 ${tag}`}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            );
          })}
          {(branch.tags || []).length > 3 ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onEditTags();
              }}
              className="inline-flex h-6 items-center rounded-md border border-dashed border-[hsl(var(--hairline))] bg-transparent px-2 text-[0.6875rem] text-muted-foreground transition-colors hover:border-primary/40 hover:text-primary"
              title="编辑全部标签"
            >
              +{(branch.tags || []).length - 3}
            </button>
          ) : null}
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              tagAnchorRef.current = event.currentTarget;
              setTagEditorOpen((current) => !current);
              setTagDeleteTarget(null);
              setTagDraftError('');
            }}
            /* 「+ 标签」平时隐身、悬停卡片才出现（有指针悬停的设备）；触屏没有悬停，照常常显。
               编辑器开着时保持可见，否则按钮会在输入时消失。 */
            className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-dashed border-[hsl(var(--hairline))] bg-transparent px-2 text-[0.6875rem] font-medium text-muted-foreground transition-[opacity,color,background-color,border-color] hover:border-primary/45 hover:bg-primary/10 hover:text-primary focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 ${
              tagEditorOpen ? '' : '[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100'
            }`}
            title="添加标签"
            aria-expanded={tagEditorOpen}
          >
            <Plus className="h-3 w-3" />
            <span>标签</span>
          </button>
          {tagEditorOpen ? (
            <AnchoredPopover open anchorRef={tagAnchorRef} widthRem={17.5} role="dialog" aria-label="添加标签" onDismiss={() => setTagEditorOpen(false)} className="z-[300] rounded-md border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] p-2.5 shadow-xl">
            <form
              className="min-w-0"
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === 'Escape') {
                  tagAnchorRef.current?.focus();
                  setTagEditorOpen(false);
                  setTagDraft('');
                  setTagDraftError('');
                }
              }}
              onSubmit={(event) => {
                event.preventDefault();
                void submitTagDraft();
              }}
            >
              <label className="mb-1.5 flex items-center gap-1.5 text-[0.6875rem] font-medium text-muted-foreground">
                <Tags className="h-3 w-3" aria-hidden />
                新标签
              </label>
              <div className="flex items-center gap-2">
                <input
                  ref={tagInputRef}
                  value={tagDraft}
                  onChange={(event) => {
                    setTagDraft(event.target.value);
                    if (tagDraftError) setTagDraftError('');
                  }}
                  className="h-8 min-w-0 flex-1 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2.5 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground/60 focus:border-primary/55 focus:ring-2 focus:ring-primary/20"
                  placeholder="输入标签名称"
                />
                <Button
                  type="submit"
                  size="sm"
                  className="shrink-0 font-semibold"
                >
                  添加
                </Button>
              </div>
              {tagDraftError ? <div className="mt-1.5 text-[0.6875rem] text-destructive">{tagDraftError}</div> : null}
            </form></AnchoredPopover>
          ) : null}
          {tagDeleteTarget && onRemoveTag ? (
            <AnchoredPopover open anchorRef={tagAnchorRef} widthRem={18.75} onDismiss={() => setTagDeleteTarget(null)} role="dialog" aria-label={`删除标签 ${tagDeleteTarget}`} className="z-[300] rounded-md border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] p-2.5 shadow-2xl" onClick={event => event.stopPropagation()}>
              <div className="mb-1.5 flex items-center gap-1.5 text-[0.6875rem] font-medium text-muted-foreground">
                <Tags className="h-3 w-3" aria-hidden />
                删除标签
              </div>
              <div className="rounded-md border border-destructive/25 bg-destructive/10 px-2.5 py-2 text-xs leading-5 text-foreground">
                从 <span className="font-medium">{branch.branch}</span> 移除{' '}
                <span className="font-mono text-ok">#{tagDeleteTarget}</span>
              </div>
              <div className="mt-2.5 flex justify-end gap-2">
                <button
                  type="button"
                  className="inline-flex h-8 items-center rounded-md border border-[hsl(var(--hairline))] px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
                  onClick={() => setTagDeleteTarget(null)}
                >
                  取消
                </button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className="font-semibold"
                  onClick={() => {
                    const target = tagDeleteTarget;
                    setTagDeleteTarget(null);
                    void onRemoveTag(target);
                  }}
                >
                  删除
                </Button>
              </div>
            </AnchoredPopover>
          ) : null}
        </div>
      ) : null}

      {/* 错误提醒已并入上方端口槽位（与停止/降温提醒同一行、只此一处），不再单独占一行（2026-06-22 用户："只一个提醒"）。 */}

      {handlers.canManageConsole && coolEditOpen ? <CoolPolicyEditorModal onClose={() => setCoolEditOpen(false)} /> : null}
      <footer
        className={`relative mt-auto flex h-[3.5rem] shrink-0 items-center gap-2.5 border-t border-transparent px-5 ${buildPhase ? 'bg-[hsl(var(--surface-sunken))]' : 'bg-[hsl(var(--surface-sunken))]/32'}`}
        onClick={(event) => {
          const target = event.target as HTMLElement;
          if (target.closest('button,a,input,textarea,select,[role="menuitem"]')) {
            event.stopPropagation();
          }
        }}
      >
        {!phaseBarSource ? (
          <span aria-hidden className="pointer-events-none absolute inset-x-4 top-0 h-px bg-[hsl(var(--hairline)_/_0.68)]" />
        ) : null}
        {/* 阶段条：页脚顶边一条细线。构建中 / 刚失败 / 刚完成三种时刻才有，平时不画
            （一条不表示任何进度的线只是噪音）。样式与读法见 index.css 的 .cds-phase-bar。 */}
        {phaseBarSource ? (
          <div
            className={`cds-phase-bar${buildClock?.overdue ? ' cds-phase-bar--overdue' : ''}${failedPhase ? ' cds-phase-bar--failed' : ''}${finishing ? (finishAnimating ? ' cds-phase-bar--finish' : ' cds-phase-bar--done') : ''}`}
            aria-hidden
          >
            {phaseBarSource.steps.map((step) => (
              <span
                key={step.key}
                className={`cds-phase-seg${
                  finishing
                    ? ''
                    : step.state === 'done'
                      ? ' cds-phase-seg--done'
                      : step.state === 'current'
                        ? failedPhase
                          ? ' cds-phase-seg--failed'
                          : step.key === 'queued' || step.key === 'ci-waiting' || !buildClock?.estimate
                            ? ' cds-phase-seg--waiting'
                            : ' cds-phase-seg--current'
                        : ''
                }`}
              />
            ))}
          </div>
        ) : null}
        {finishAnimating ? (
          <span className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden>
            <span className="cds-finish-sweep" />
          </span>
        ) : null}
        <div
          className={`relative flex shrink-0 items-center justify-center overflow-hidden rounded-full border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] text-[0.6875rem] font-semibold text-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] ${buildPhase ? 'h-6 w-6' : 'h-7 w-7'}`}
          title={builderTitle}
          aria-label={builderTitle}
        >
          <span className="absolute inset-0 flex items-center justify-center" aria-hidden>
            {builderInitial}
          </span>
          {builderAvatarUrl && builderAvatarStatus !== 'failed' ? (
            <img
              src={builderAvatarUrl}
              alt=""
              className="relative h-full w-full object-cover"
              referrerPolicy="no-referrer"
              onLoad={() => {
                rememberAvatarStatus(builderAvatarUrl, 'loaded');
                setBuilderAvatarStatus('loaded');
              }}
              onError={() => {
                rememberAvatarStatus(builderAvatarUrl, 'failed');
                setBuilderAvatarStatus('failed');
              }}
            />
          ) : null}
        </div>
        {buildPhase && buildClock ? (
          /* 构建中：一行说完「哪一段 · 第几步 · 用时 / 预计」。data-footer-status 给取证脚本
             量截断用：这一行被截掉任何一个字都算缺陷（旧版被截掉的恰好是预计时长）。 */
          <div
            className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden text-[0.8125rem]"
            title={buildTitle}
            data-footer-status
          >
            <span className={`h-1.5 w-1.5 shrink-0 animate-pulse rounded-full ${buildClock.overdue ? 'bg-warn' : 'bg-info'}`} aria-hidden />
            {buildPhase.key === 'queued' ? (
              <span className="shrink-0 whitespace-nowrap font-medium text-foreground">
                排队中 · 第{' '}
                <span className="inline-block overflow-hidden align-bottom font-mono">
                  <span key={branch.buildQueue?.ahead ?? 0} className="cds-roll-in">{(branch.buildQueue?.ahead ?? 0) + 1}</span>
                </span>{' '}
                位
              </span>
            ) : (
              <span className="min-w-0 truncate font-medium text-foreground">{buildPhase.label}</span>
            )}
            {buildPhase.showStep ? (
              <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">{buildPhase.index + 1}/{buildPhase.steps.length}</span>
            ) : null}
            <span className={`ml-auto shrink-0 whitespace-nowrap font-mono text-xs tabular-nums ${buildClock.overdue ? 'text-warn' : buildClock.estimateText ? 'text-foreground' : 'text-muted-foreground'}`}>
              {buildClock.text}
              {buildClock.estimateText ? (
                buildClock.overdue
                  ? ` · ${buildClock.estimateText}`
                  : <span className="text-muted-foreground"> {buildClock.estimateText}</span>
              ) : null}
            </span>
          </div>
        ) : finishing && outcome ? (
          /* 收尾：旧文字向上淡出、新文字从下方淡入（同一格位置交叉），不是整块替换。 */
          <div className="relative min-w-0 flex-1 self-stretch text-[0.8125rem]" data-footer-status>
            {finishAnimating ? (
              <div className="cds-finish-text-out absolute inset-0 flex items-center gap-2" aria-hidden>
                <span className="min-w-0 truncate font-medium text-foreground">{outcome.phase.label}</span>
                {outcome.elapsedMs > 0 ? <span className="ml-auto shrink-0 font-mono text-xs tabular-nums text-foreground">{formatDurationMs(outcome.elapsedMs)}</span> : null}
              </div>
            ) : null}
            <div className={`${finishAnimating ? 'cds-finish-text-in ' : ''}absolute inset-0 flex items-center gap-2`}>
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-ok" aria-hidden />
              <span className="shrink-0 font-medium text-foreground">部署成功</span>
              {outcome.elapsedMs > 0 ? <span className="min-w-0 truncate text-xs text-muted-foreground">{formatDurationZh(outcome.elapsedMs)}</span> : null}
            </div>
          </div>
        ) : (
          <div className="relative flex min-w-0 flex-1 items-center gap-2 text-muted-foreground">
            {failedPhase ? (
              /* 刚在眼前失败的这一次：页脚左侧直接说「失败在哪一段」，与阶段条上那段红色对上。 */
              <span className="flex min-w-0 flex-1 items-center gap-1.5 text-destructive" title={`部署停在「${failedPhase.label}」这一段`} data-footer-status>
                <XCircle className="h-4 w-4 shrink-0" aria-hidden />
                <span className="min-w-0 truncate whitespace-nowrap text-[0.8125rem] font-medium">构建失败</span>
              </span>
            ) : footerSha ? (
              <span data-footer-primary-status className="min-w-0 max-w-full shrink truncate whitespace-nowrap rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))]/70 px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground" title={`运行版本 ${branch.runningCommitSha || '未确认'}；待发布目标 ${branch.targetCommitSha || '未确认'}`}>
                {showsIssue ? '异常' : branch.targetCommitSha && branch.targetCommitSha !== branch.runningCommitSha ? '待发布' : isRunning ? '运行中' : '待部署'}
                {branch.runningCommitSha ? <span className="ml-1 font-mono">{branch.runningCommitSha.slice(0, 7)}</span> : null}
              </span>
            ) : null}
            {/* AI 活跃时这一格让给「AI 在做什么」：它有时效性，commit subject
                是静态信息且右边的提交历史下拉一点就能看到。AI 一释放就还回去。 */}
            {failedPhase ? null : showsIssue ? (
              <span className="min-w-0 flex-1" aria-hidden />
            ) : isAiActive ? (
              <span
                className="cds-ai-activity flex min-w-0 flex-1 items-center gap-2"
                title={`${aiState.label} · ${aiRail.detail}${aiState.relative ? ` · 最近 ${aiState.relative}` : ''}${footerSubject ? `\ncommit: ${footerSubject}` : ''}`}
              >
                {/* heartbeat 档不画条：一条不表示任何进度的横线只是噪音（用户原话
                    「有点丑陋、单调」）。什么都不知道时就用一颗脉冲点表示「还活着」，
                    把「画出来的形状 = 拥有的信息」这条纪律贯彻到底。 */}
                {aiRail.mode === 'heartbeat' ? (
                  <span className="cds-ai-pulse-dot" aria-hidden />
                ) : (
                  <AiRail state={aiRail} orientation="h" />
                )}
                <span className="cds-ai-activity-text min-w-0 flex-1 truncate text-[0.75rem]">
                  {aiRail.detail}
                  {aiState.relative ? (
                    <span className="cds-ai-activity-meta"> · {aiState.relative}</span>
                  ) : null}
                </span>
              </span>
            ) : footerSubject ? (
              <span className="min-w-0 flex-1 truncate text-sm" title={footerSubject}>
                {footerSubject}
              </span>
            ) : (
              <span className="min-w-0 flex-1" aria-hidden />
            )}
            {failedPhase || showsIssue ? null : (
            <button
              type="button"
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
              title="查看提交历史"
              aria-label={`${branch.branch} 提交历史`}
              aria-expanded={commitMenuOpen}
              onClick={(event) => {
                event.stopPropagation();
                commitAnchorRef.current = event.currentTarget;
                void toggleCommitMenu();
              }}
            >
              <ChevronDown className={`h-3.5 w-3.5 transition-transform ${commitMenuOpen ? 'rotate-180' : ''}`} />
            </button>
            )}
            {commitHistoryPanel}
          </div>
        )}
        {/*
          右下角动作（2026-09-29 改版后）：
            - 构建中：不放按钮——转圈按钮和阶段条说的是同一件事。唯一例外是「等 CI 镜像时
              旧版本还在跑」，这时预览照常可用，给一个图标按钮，不让用户白等几分钟。
            - 刚完成：预览按钮放大淡入（收尾动效的一部分）。
            - 出错：直接给「日志」「重新部署」，不用先点开卡片再找。
            - 运行中：预览 + 发布合并的 split button（2026-07-22）。
            - 真正已停止：「一键启动」，复用轻量 restart，不拉代码、不重建镜像。
        */}
        <div className="relative flex shrink-0 items-center gap-2">
          {buildPhase ? (
            isRunning && buildPhase.key === 'ci-waiting' ? (
              <Button
                size="icon"
                variant="outline"
                className="h-8 w-8 [&_svg]:size-[1.125rem]"
                title="预览（新镜像出来之前，旧版本照常服务）"
                aria-label={`预览 ${branch.branch}`}
                disabled={!handlers.canPreview}
                onClick={(event) => {
                  event.stopPropagation();
                  onPreview();
                }}
              >
                <Eye />
              </Button>
            ) : null
          ) : showsIssue || failedPhase ? (
            <>
              <Button
                size="sm"
                variant="outline"
                className={`h-8 px-2.5 shadow-none ${failedPhase
                  // 刚失败时「日志」是第一动作（设计稿 E 态的红框强调）；历史错误里它退回中性。
                  ? 'border-destructive/55 bg-destructive/10 text-destructive hover:bg-destructive/15 hover:text-destructive'
                  : 'border-[hsl(var(--hairline-strong))] bg-transparent text-muted-foreground hover:bg-muted/40 hover:text-foreground'}`}
                title="直达分支详情的报错容器异常日志"
                aria-label={`查看 ${branch.branch} 的部署日志`}
                onClick={(event) => {
                  event.stopPropagation();
                  onFailureLogs();
                }}
              >
                <FileText />
                日志
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-8 border-warn/45 bg-warn-soft px-2.5 text-warn shadow-none hover:bg-warn-soft hover:text-warn"
                disabled={busy}
                title="按项目最新构建配置重新部署这个分支"
                aria-label={`重新部署 ${branch.branch}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onDeploy();
                }}
              >
                <RotateCw />
                重新部署
              </Button>
            </>
          ) : isRunning ? (
            <span className={finishAnimating ? 'cds-finish-pop' : undefined}>
              <PreviewActionSplitButton
                disabled={busy || (!isAiOperated && !handlers.canPreview)}
                loading={busy}
                fill={!isAiOperated}
                className={isAiOperated ? '' : 'min-w-0'}
                icon={isAiOperated ? <Bot className="h-4 w-4" /> : undefined}
                previewLabel={isAiOperated ? undefined : '预览'}
                previewTitle={isAiOperated ? `${aiTitle} · 打开 AI 操作面板` : '预览'}
                previewAriaLabel={isAiOperated ? `${aiState.label}，打开 AI 操作面板` : '预览'}
                previewConfirmTitle={previewCapacityWarning && !isAiOperated ? '容量不足，仍然预览部署？' : undefined}
                previewConfirmDescription={previewCapacityWarning && !isAiOperated ? previewCapacityWarning : undefined}
                onPreview={isAiOperated
                  ? () => setAiPanelOpen((current) => !current)
                  : onPreview}
                onRelease={onRelease}
              />
            </span>
          ) : quickStartAvailable ? (
            <Button
              size="sm"
              variant="outline"
              className="cursor-pointer border-[hsl(var(--hairline-strong))] bg-transparent text-muted-foreground shadow-none hover:bg-muted/40 hover:text-foreground"
              disabled={busy}
              title="启动已停止的容器，不拉取代码、不重建镜像"
              aria-label={`一键启动 ${branch.branch}`}
              onClick={(event) => {
                event.stopPropagation();
                onRestart();
              }}
            >
              <Play />
              一键启动
            </Button>
          ) : null}
        </div>
      </footer>
    </SurfaceCard>
  );
});

function BranchMoreMenu({
  busy,
  deleteDisabled,
  branch,
  onPull,
  onStop,
  onForceRebuild,
  onReset,
  onToggleFavorite,
  onToggleDebug,
  onEditTags,
  onDelete,
  groupMenu,
  currentGroupId,
  pinned,
}: {
  busy: boolean;
  deleteDisabled: boolean;
  branch: BranchSummary;
  onPull: () => void;
  onStop: () => void;
  onForceRebuild: () => void;
  onReset: () => void;
  onToggleFavorite: () => void;
  onToggleDebug: () => void;
  onEditTags: () => void;
  onDelete: () => void;
  groupMenu?: BranchGroupMenu;
  currentGroupId: string | null;
  pinned: boolean;
}): JSX.Element {
  const deleteConfirmTriggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <span className="pointer-events-none absolute right-8 top-0 inline-flex">
        <ConfirmAction
          title={`删除分支 ${branch.branch}？`}
          description={`将停止 ${Object.keys(branch.services || {}).length} 个服务,删除该分支工作区与构建产物 — 此操作不可撤销。git 历史不受影响(仅 CDS 端忘记这个分支),分支可重新部署但 CDS 内的部署历史/日志/指标会丢失。`}
          confirmLabel="确认删除(不可恢复)"
          disabled={deleteDisabled}
          onConfirm={onDelete}
          trigger={(
            <button
              ref={deleteConfirmTriggerRef}
              type="button"
              className="pointer-events-none inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive focus-visible:pointer-events-auto focus-visible:z-20 focus-visible:bg-[hsl(var(--surface-raised))] focus-visible:opacity-100"
              aria-label="删除分支"
              title="删除分支"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          )}
        />
      </span>
      <DropdownMenu
        width={200}
        trigger={
          <button
            type="button"
            className="-mr-1 inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-[hsl(var(--surface-sunken))] hover:text-foreground"
            aria-label="更多操作"
            title="更多操作"
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>
        }
      >
        <DropdownLabel>分支操作</DropdownLabel>
        <DropdownItem onSelect={onPull} disabled={busy}>
          <RotateCw className="h-4 w-4 shrink-0" />
          拉取最新
        </DropdownItem>
        <DropdownItem onSelect={onStop} disabled={busy || branch.status !== 'running'}>
          <Square className="h-4 w-4 shrink-0" />
          停止运行
        </DropdownItem>
        <DropdownItem onSelect={onForceRebuild} disabled={busy}>
          <RefreshCw className="h-4 w-4 shrink-0" />
          重新生成
        </DropdownItem>
        <DropdownItem onSelect={onReset} disabled={busy || branch.status !== 'error'}>
          <RotateCw className="h-4 w-4 shrink-0" />
          重置异常
        </DropdownItem>
        <DropdownDivider />
        <DropdownItem onSelect={onToggleFavorite} disabled={busy}>
          <Star className={`h-4 w-4 shrink-0 ${branch.isFavorite ? 'fill-current text-warn' : ''}`} />
          {branch.isFavorite ? '取消收藏' : '收藏'}
        </DropdownItem>
        <DropdownItem onSelect={onToggleDebug} disabled={busy}>
          <Lightbulb className={`h-4 w-4 shrink-0 ${branch.isColorMarked ? 'fill-current text-primary' : ''}`} />
          {branch.isColorMarked ? '取消调试' : '调试标记'}
        </DropdownItem>
        <DropdownItem onSelect={onEditTags} disabled={busy}>
          <Tags className="h-4 w-4 shrink-0" />
          编辑标签
        </DropdownItem>
        {/* 关联 PR：原本是标题行的一枚徽章，2026-08-05 按用户要求收进本菜单，
            把标题宽度还给分支名。URL 走 lib/github-urls 唯一拼装源。 */}
        {/* 移到分组：拖拽的键盘 / 触屏等价入口。钉入优先于规则；取消钉入后按规则重新归组。 */}
        {groupMenu && groupMenu.options.length > 0 ? (
          <>
            <DropdownDivider />
            <DropdownLabel>移到分组</DropdownLabel>
            {groupMenu.options.map((option) => (
              <DropdownItem
                key={option.id}
                onSelect={() => groupMenu.onMove(branch, option.id)}
                disabled={(pinned && option.id === currentGroupId) || (option.pinnedFull && !option.pinnedIds?.includes(branch.id))}
              >
                <FolderInput className="h-4 w-4 shrink-0" />
                <span className="min-w-0 truncate">{option.name}</span>
                {option.id === currentGroupId
                  ? <span className="ml-auto shrink-0 text-xs text-muted-foreground">当前</span>
                  : option.pinnedFull && !option.pinnedIds?.includes(branch.id)
                    ? <span className="ml-auto shrink-0 text-xs text-muted-foreground">钉入已满</span>
                    : null}
              </DropdownItem>
            ))}
            {pinned ? (
              <DropdownItem onSelect={() => groupMenu.onMove(branch, null)}>
                <Pin className="h-4 w-4 shrink-0" />
                取消钉入（按规则归组）
              </DropdownItem>
            ) : null}
          </>
        ) : null}
        {branch.githubPrNumber && branch.githubRepoFullName ? (
          <DropdownItem
            asChild
            href={githubPullRequestUrl(branch.githubRepoFullName, branch.githubPrNumber)}
            target="_blank"
            rel="noreferrer"
          >
            <GitPullRequest className="h-4 w-4 text-violet-600 dark:text-violet-300" />
            打开 PR #{branch.githubPrNumber}
          </DropdownItem>
        ) : null}
        <DropdownDivider />
        <DropdownItem
          disabled={deleteDisabled}
          destructive
          onSelect={() => {
            window.setTimeout(() => {
              deleteConfirmTriggerRef.current?.click();
            }, 0);
          }}
        >
          <Trash2 className="h-4 w-4 shrink-0" />
          删除分支
        </DropdownItem>
      </DropdownMenu>
    </>
  );
}

// BranchFailureHint 已删除：错误提醒并入卡片端口槽位的统一状态行（只一个提醒，2026-06-22 用户要求）。

/**
 * 整条分支是不是极速版（2026-10-08）：所有服务都走预构建镜像才算。
 * deployRuntime.prebuilt 只表示「任一服务」，9 个服务里 1 个极速、8 个在宿主编译时它也是 true，
 * 全部与部分分别用黄、蓝闪电；待生效不亮完成态闪电。旧后端沿用 prebuilt。
 */
function isFullyPrebuilt(runtime: BranchSummary['deployRuntime']): boolean {
  if (!runtime) return false;
  if (runtime.prebuiltCoverage) return runtime.prebuiltCoverage === 'all';
  return runtime.prebuilt === true;
}

function branchRuntimeBadge(branch: BranchSummary): { kind: 'release' | 'mixed' | 'pending'; label: string; title: string; className: string; prebuilt?: boolean } | null {
  const runtime = branch.deployRuntime;
  // 全部服务仍计入分母；辅助服务未标记预构建，不等于正在宿主编译。
  if (runtime?.prebuiltCoverage === 'partial') {
    const fast = runtime.prebuiltProfileIds?.length ?? 0;
    const total = runtime.activeProfiles;
    const ratio = `极速 ${fast}/${total}`;
    return {
      kind: runtime.pendingPublish ? 'pending' : 'mixed',
      label: runtime.pendingPublish ? `混合 · ${ratio} · 待生效` : `混合 · ${ratio}`,
      title: `${total} 个服务里 ${fast} 个配置为极速版（CI 预构建）；其余可能是依赖镜像、辅助服务或源码模式，不能据此判定正在宿主编译。${runtime.title ? ` ${runtime.title}` : ''}`,
      className: runtime.pendingPublish
        ? 'border-warn/40 bg-warn/10 text-warn'
        : 'border-express-partial/35 bg-express-partial/10 text-express-partial',
    };
  }
  // 2026-06-23 极速版（CI 预构建）：分类上属 release,但要从「发布版」里细分出来,
  // 全量已生效用黄闪电；部分用蓝闪电，待生效显示时钟。
  if (runtime && isFullyPrebuilt(runtime)) {
    // 配置=极速版,但容器还没真正以极速版跑起来（force-align 后未重部署 / 重建中 / 还停着）
    // → 「极速版·待生效」橙色,别误显示绿/青的「已在跑」（Codex review）。
    if (runtime.pendingPublish) {
      return {
        kind: 'pending',
        prebuilt: true,
        label: '极速版·待生效',
        title: runtime.title || '已配置极速版（CI 预构建），但容器还没以极速版跑起来（重部署后生效）',
        className: 'border-warn/40 bg-warn/10 text-warn',
      };
    }
    return {
      kind: 'release',
      prebuilt: true,
      label: '极速版',
      title: runtime.title || '极速版（CI 预构建）：拉取 GitHub Actions 编译的镜像运行,CDS 不本机编译',
      className: 'border-express-full/35 bg-express-full/10 text-express-full',
    };
  }
  if (runtime?.kind === 'release') {
    return {
      kind: 'release',
      label: runtime.label || '发布版',
      title: runtime.title || '当前分支使用发布版构建模式',
      className: 'border-ok/35 bg-ok/10 text-ok',
    };
  }
  // 2026-05-14 真实态徽章：配置已切发布版但容器还没真正以发布版跑起来
  // （重部署中 / 还停着 / 旧源码容器仍在跑）→ 橙色「发布版·待生效」，
  // 明确区分"配置意图"与"运行现状"，不再设了 override 就亮绿误导。
  if (runtime?.pendingPublish) {
    return {
      kind: 'pending',
      label: '发布版·待生效',
      title: runtime.title || '已配置发布版，等待重新部署后真正生效',
      className: 'border-warn/40 bg-warn/10 text-warn',
    };
  }
  if (runtime?.kind === 'mixed') {
    return {
      kind: 'mixed',
      label: runtime.label || '混合',
      title: runtime.title || '当前分支同时存在发布版和源码模式服务',
      className: 'border-violet-400/35 bg-violet-400/10 text-violet-700 dark:text-violet-300',
    };
  }
  return null;
}

function branchOriginBadge(branch: BranchSummary): { label: string; title: string; className: string } {
  if (branch.githubRepoFullName || branch.githubCommitSha) {
    return {
      label: 'Webhook',
      title: `GitHub webhook 关联${branch.githubRepoFullName ? `: ${branch.githubRepoFullName}` : ''}`,
      className: 'border-info/35 bg-info-soft text-info',
    };
  }
  if ((branch.deployCount || 0) > 0 || (branch.pullCount || 0) > 0) {
    return {
      label: '手动',
      title: '由 CDS 页面或 API 手动创建/部署，没有关联 GitHub webhook 投递记录',
      className: 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground',
    };
  }
  return {
    label: '待配置',
    title: '未检测到 webhook 元数据或部署记录。打开详情后可重新部署、拉取或检查项目设置',
    className: 'border-warn/35 bg-warn-soft text-warn',
  };
}
