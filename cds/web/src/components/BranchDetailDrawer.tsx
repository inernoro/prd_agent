import { beginExperience, useExperienceReady } from '@/lib/experience-diagnostics';
import { useDrawerRead, type FirstDrawerRead } from './useDrawerRead';
import { useDrawerPolling, type DrawerReadTask } from './useDrawerPolling';
import { MotionLink } from '@/components/layout/RouteMotion';
import { AnchoredPopover } from '@/components/ui/anchored-popover';
import { CiImageNotice } from '@/components/branch/CiImageNotice';
import type { CiDiagnosisView } from '@/lib/ci-image-notice';
import { TCP_DISABLED_DESCRIPTION } from '@/lib/resourceTcpStatus';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import type { ReactNode } from 'react';
import { databaseFailure, type DatabaseFailure } from '@/lib/databaseFailure';
import { copyTextToClipboard } from '@/lib/clipboard';
import { DatabaseExecutionNotice } from '@/components/branch/DatabaseExecutionNotice';
import { MongoMemory } from '@/components/branch/MongoMemory';
import { SqlServerWebReadPanel } from '@/components/branch/SqlServerWebReadPanel';
import { DatabasePassPanel } from '@/components/branch/DatabasePassPanel';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { deferredPanel } from './DeferredPanel';
import { AlertCircle, ArrowDownToLine, Braces, CheckCircle2, ChevronDown, ChevronRight, ChevronUp, Clock, Columns2, Copy, Database, Eye, EyeOff, ExternalLink, GitBranch, GitPullRequest, HelpCircle, Loader2, Maximize2, Minimize2, MoreHorizontal, Play, PowerOff, RefreshCw, Rocket, RotateCw, Search, Settings, Square, Table2, Terminal, Trash2, WrapText, Wrench, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownDivider, DropdownItem, DropdownLabel, DropdownMenu } from '@/components/ui/dropdown-menu';
import { useCanManageConsole, useFocusTrap, canUseConsolePreview, MEMBER_PREVIEW_MODE_NOTICE } from '@/components/layout/AppShell';
import { apiRequest, apiUrl, ApiError, readActivitySnapshot, postSse } from '@/lib/api';
import { githubPullRequestUrl } from '@/lib/github-urls';
import { createLatestWinsGate } from '@/lib/latest-wins';
import { resolveWebEntryPresentation, type PreviewMode, type WebEntryCollectionLike } from '@/lib/previewUrl';
import { useNowTick } from '@/hooks/useNowTick';
import { statusClass, statusRailClass } from '@/lib/statusStyle';
import { ErrorBlock, LoadingBlock } from '@/pages/cds-settings/components';
import { BranchDrawerSkeleton } from '@/components/branch/BranchDrawerSkeleton';
import { DRAWER_TAB_BUTTON_CLASS, DRAWER_TAB_NAV_CLASS, drawerTabs, resolveDrawerTabShortcutIndex, type DrawerTab } from '@/components/branch/drawerTabs';
import type { DeploymentPath } from '../../../src/shared/deployment-path';
import { DeploymentFailurePath } from '@/components/deployment/DeploymentFailurePath';
import { ActiveDeployment } from '@/components/deployment/ActiveDeployment';
import { HistoryRow } from '@/components/deployment/HistoryRow';
import { PreviewActionSplitButton } from '@/components/branch/PreviewActionSplitButton';
import { DbProbePanel } from '@/components/branch/DbProbePanel';
import type { ProfileReplicaSetView } from '@/components/branch/ReplicaSetPanel';
import {
  OverviewPanel,
  seedMetricSeries,
  type MetricSeries,
  type OverviewDeployment,
  type OverviewService,
} from '@/components/branch/OverviewPanel';
import { Layers, Lock, Plus } from 'lucide-react';
import { createPortal } from 'react-dom';
import { BranchDbKeepList, type BranchDbChoice } from '@/components/branch/BranchDbKeepList';
import { RelationCard } from '@/components/branch/RelationCard';
import { BranchCommitsLedger } from '@/components/branch/BranchCommitsLedger';
import { BranchServiceMaintenanceBar, resolveSingleServiceSseOutcome } from '@/components/branch/BranchServiceMaintenanceBar';
import { findCurrentDeploymentRunId } from '@/lib/deploymentMeta';
import { deriveBranchPhases, type PhaseKey } from '@/lib/deploymentPhases';
import { normalizeContainerLogsForDisplay } from '@/lib/containerLogs';
import { pickActiveDeployment } from './branchDeploymentSelection';
import {
  buildBranchResources,
  ResourceIcon,
  resourceAccessIcon,
  resourceKindLabel,
  supportsBranchDatabase,
  resourceStatusLabel,
  type BranchResource,
  type BranchResourceInfraInput,
  type BranchResourceProfileInput,
} from '@/lib/resources';
import type { PhaseLogState } from '@/components/deployment/PhaseTree';

// Load secondary editors and tools on demand, each behind its own boundary.
const EnvEditor = deferredPanel('环境变量编辑器', () => import('@/pages/cds-settings/EnvEditor'), module => module.EnvEditor);
const IndexCatalogPanel = deferredPanel('索引目录', () => import('@/components/branch/IndexCatalogPanel'), module => module.IndexCatalogPanel);
const ExtraServicesPanel = deferredPanel('额外服务', () => import('@/components/branch/ExtraServicesPanel'), module => module.ExtraServicesPanel);
const ReplicaSetPanel = deferredPanel('副本管理', () => import('@/components/branch/ReplicaSetPanel'), module => module.ReplicaSetPanel);
const WebEntryConfigDialog = deferredPanel('入口配置', () => import('@/components/branch/WebEntryConfigDialog'), module => module.WebEntryConfigDialog);
const EffectiveConfigPanel = deferredPanel('生效配置', () => import('@/components/branch/EffectiveConfigPanel'), module => module.EffectiveConfigPanel);
const ReferencesPanel = deferredPanel('引用关系', () => import('@/components/branch/ReferencesPanel'), module => module.ReferencesPanel);

/*
 * BranchDetailDrawer — right-side slide-in showing the most-used parts
 * of BranchDetailPage without leaving the current page.
 *
 * Why exists: user feedback — "能在一个页面完成的，切勿跳转页面"。
 * Clicking "详情" on a BranchCard now slides this drawer over the
 * branch list grid instead of router-pushing to /branch-panel/<id>.
 *
 * What it loads:
 *   - GET /api/branches/:id              → branch + services
 *   - GET /api/branches/:id/logs         → recent build/run logs (last 5)
 *
 * Escape hatch: header has an external-detail link → /branch-panel/<id> for
 * the dedicated page when the user wants the full set of tabs.
 */

interface ServiceState {
  profileId: string;
  containerName: string;
  hostPort: number;
  status: 'idle' | 'building' | 'starting' | 'running' | 'restarting' | 'stopping' | 'stopped' | 'error';
  errorMessage?: string;
}

interface BranchDetailData {
  id: string;
  projectId: string;
  branch: string;
  /** 父实例镜像来的只读分支（预览实例专用） */
  mirror?: { capturedAt: string; source: string; previewUrl?: string; subject?: string };
  status: string;
  previewSlug?: string;
  previewUrl?: string;
  previewUrls?: string[];
  services: Record<string, ServiceState>;
  /** 复制集模式（design.cds.replica-set）：profileId → 配置。用于资源卡特殊标识与「复制集」tab。 */
  replicaSets?: Record<string, ProfileReplicaSetView>;
  resources?: BranchResource[];
  createdAt?: string;
  runningCommitSha?: string | null;
  targetCommitSha?: string | null;
  ciImageStatus?: 'waiting' | 'ready' | 'failed';
  ciDiagnosis?: CiDiagnosisView | null;
  ciTargetSha?: string;
  ciWorkflowConclusion?: string;
  ciImageError?: string;
  ciWorkflowRunUrl?: string;
  commitSha?: string;
  pinnedCommit?: string | null;
  subject?: string;
  githubRepoFullName?: string;
  githubCommitSha?: string;
  githubPrNumber?: number;
  lastPushAt?: string;
  lastDeployAt?: string;
  lastAccessedAt?: string;
  lastReadyAt?: string;
  /** 2026-05-14: 最近一次停止的时间戳与原因，drawer 顶部用它解释"分支变灰"。 */
  lastStoppedAt?: string;
  lastStopReason?: string;
  previewReclaims?: Array<{
    at: string; reason: string; profileId?: string; containerId?: string; operationId?: string;
    result: 'cooled' | 'pending' | 'removed' | 'cancelled' | 'unconfirmed';
  }>;
  lastStopSource?: 'user' | 'scheduler' | 'executor' | 'crash' | 'oom' | 'external' | 'cds' | 'webhook' | 'ai' | 'system';
  deployCount?: number;
  pullCount?: number;
  stopCount?: number;
  errorMessage?: string;
  currentVersionId?: string;
  deployRuntime?: {
    kind: 'source' | 'release' | 'mixed' | 'inactive';
    githubExpressLocked?: boolean;
    prebuilt?: boolean;
    label: string;
    title: string;
    pendingPublish?: boolean;
  };
  /** 播种端的来路说明；以「演示数据」开头即为预览实例的演示分支（isDemoBranch） */
  notes?: string;
}

export type BranchDetailSeed = Omit<BranchDetailData, 'replicaSets' | 'resources'>;
export type BranchDetailSnapshot = { branches: BranchDetailData[] };

interface BuildProfileOverride {
  dockerImage?: string;
  command?: string;
  containerWorkDir?: string;
  containerPort?: number;
  env?: Record<string, string>;
  pathPrefixes?: string[];
  resources?: { memoryMB?: number; cpus?: number };
  activeDeployMode?: string;
  startupSignal?: string;
  dbScope?: 'shared' | 'per-branch';
  notes?: string;
}

interface ProfileRow {
  profileId: string;
  profileName: string;
  baseline: {
    id: string;
    name: string;
    deployModes?: Record<string, { label?: string }>;
    activeDeployMode?: string;
    dbScope?: 'shared' | 'per-branch';
  };
  override?: BuildProfileOverride | null;
  effective?: {
    dockerImage?: string;
    command?: string;
    containerPort?: number;
    pathPrefixes?: string[];
    dependsOn?: string[];
    activeDeployMode?: string;
    deployModes?: Record<string, { label?: string }>;
    dbScope?: 'shared' | 'per-branch';
  };
  hasOverride?: boolean;
}

type ProfileOverridesState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ok'; profiles: ProfileRow[] }
  | { status: 'error'; message: string };

interface OperationLogEvent {
  step: string;
  status: string;
  title?: string;
  log?: string;
  timestamp?: string;
  chunk?: string;
  detail?: Record<string, unknown>;
}

interface OperationLog {
  type: string;
  startedAt: string;
  finishedAt?: string;
  runtimeStartedAt?: string;
  containerLogSnapshots?: DeploymentContainerLogSnapshot[];
  status: 'running' | 'completed' | 'error';
  events: OperationLogEvent[];
  // 2026-06-27 构建历史元数据（后端 additive block，详见 cds/src/types.ts）。
  triggerSource?: 'webhook' | 'manual' | 'retry' | 'cooldown-rewarm' | 'system';
  deployMode?: string;
  commitSha?: string;
  shortCommit?: string;
}

type DeploymentRunStatus = 'pending' | 'queued' | 'preparing' | 'building' | 'starting' | 'verifying' | 'running' | 'failed' | 'cancelled';

interface DeploymentRunSummary {
  id: string;
  projectId: string;
  branchId: string;
  trigger: 'webhook' | 'manual' | 'retry' | 'scheduler' | 'system';
  status: DeploymentRunStatus;
  phase: string;
  seq: number;
  eventCount: number;
  commitSha?: string;
  versionId?: string;
  operationId?: string;
  executorId?: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  latestEvent?: {
    seq: number;
    at: string;
    phase: string;
    level: 'info' | 'warn' | 'error';
    status: string;
    message: string;
  };
  failure?: {
    code: string;
    owner: 'code' | 'config' | 'cds' | 'external' | 'unknown';
    retryable: boolean;
    summary: string;
    suggestedAction?: string;
    evidenceRefs?: string[];
  };
}

interface DeploymentDiagnosisResponse {
  path?: DeploymentPath;
  runId: string;
  status: DeploymentRunStatus;
  headline: string;
  failure?: DeploymentRunSummary['failure'] & { serviceId?: string; phase?: string };
  actions: string[];
  evidenceRefs: string[];
  ai: {
    status: 'disabled' | 'ready' | 'failed';
    explanation?: { summary: string; actions: string[]; cautions?: string[] };
    error?: string;
  };
}

interface DeploymentVersionSummary {
  id: string;
  projectId: string;
  branchId: string;
  commitSha: string;
  configHash: string;
  profiles: Array<{
    profileId: string;
    name: string;
    artifactImage: string;
    reusable: boolean;
    reuseBlockedReason?: string;
  }>;
  createdByRunId: string;
  createdAt: string;
}

export interface DeploymentContainerLogSnapshot {
  profileId: string;
  containerName: string;
  hostPort?: number;
  status?: string;
  capturedAt: string;
  tailLines: number;
  source: 'deploy-finalize' | 'deploy-error';
  logs: string;
  message?: string;
}

export function formatCompactServicePillLabel(
  profileId: string,
  projectId?: string | null,
  allProfileIds?: readonly string[],
): string {
  const trimmed = (profileId || '').trim();
  const proj = (projectId || '').trim();
  if (!trimmed || !proj || proj === 'default') return trimmed;
  const suffix = `-${proj}`;
  if (!trimmed.endsWith(suffix) || trimmed.length <= suffix.length) return trimmed;
  const candidate = trimmed.slice(0, -suffix.length);
  if (allProfileIds && allProfileIds.length > 1) {
    const collision = allProfileIds.some((other) => {
      if (other === trimmed) return false;
      const otherShort = other.endsWith(suffix) && other.length > suffix.length
        ? other.slice(0, -suffix.length)
        : other;
      return otherShort === candidate;
    });
    if (collision) return trimmed;
  }
  return candidate;
}

interface ServiceLogsState {
  status: 'idle' | 'loading' | 'ok' | 'error';
  profileId?: string;
  logs?: string;
  message?: string;
}

interface DrawerActivityEvent {
  id?: number;
  requestId?: string;
  ts?: string;
  method?: string;
  path?: string;
  status?: number;
  duration?: number;
  type?: 'cds' | 'web';
  branchId?: string;
  profileId?: string;
  label?: string;
  errorSummary?: string;
}

// GET /api/branches/:id/subdomain-aliases → 用户可见 Web 入口。
interface WebEntryUrl {
  subdomain?: string;
  serviceId?: string;
  name: string;
  url: string;
  primary: boolean;
}

// 2026-05-18: 分支生命周期系统日志（部署 / 停止 / 崩溃 / 重启 / 回收）。
// 后端 GET /api/branches/:id/activity-logs 返回，已按最新在前排序。
interface BranchActivityLog {
  id: string;
  at: string;
  type: string;
  branchId?: string;
  branchName?: string;
  actor?: string;
  note?: string;
}
type SystemLogsState =
  | { status: 'idle' }
  | { status: 'loading'; retrying?: 'timeout' | 'gateway' }
  | { status: 'ok'; logs: BranchActivityLog[] }
  | { status: 'error'; message: string };

interface BuildLogSelection {
  title: string;
  status: string;
  commitSha?: string;
  startedAt?: number | string;
  message?: string;
  lines: string[];
}

interface GithubWebhookDelivery {
  id: string;
  receivedAt: string;
  durationMs: number;
  deliveryId?: string;
  event: string;
  repoFullName?: string;
  ref?: string;
  commitSha?: string;
  commitMessage?: string;
  actor?: string;
  signatureValid: boolean;
  dispatchAction: 'branch-created' | 'deploy' | 'queued' | 'skipped' | 'ignored' | 'error';
  dispatchReason?: string;
  branchId?: string;
  deployDispatched?: boolean;
  deployDispatchError?: string;
  deployDedupSkipped?: boolean;
  selfStatusBroadcast?: boolean;
  payloadSnippet?: string;
  error?: string;
}

export interface BranchDeploymentItem {
  key: string;
  branchId: string;
  branchName: string;
  commitSha?: string;
  kind: 'preview' | 'open' | 'deploy' | 'restart' | 'pull' | 'stop' | 'create' | 'favorite' | 'reset' | 'delete' | 'rebuild';
  status: 'running' | 'success' | 'error';
  message: string;
  log: string[];
  startedAt: number;
  finishedAt?: number;
  runtimeStartedAt?: number;
  runtimeEndedAt?: number;
  containerLogSnapshots?: DeploymentContainerLogSnapshot[];
  lastStep?: string;
  phase?: string;
  suggestion?: string;
  // 2026-06-27 构建历史元数据：触发器 / 部署类型 / 版本短哈希，供历史行展开展示。
  triggerSource?: 'webhook' | 'manual' | 'retry' | 'cooldown-rewarm' | 'system';
  deployMode?: string;
}

export type BranchResourceDetailTab = 'overview' | 'connection' | 'data' | 'backups' | 'variables' | 'metrics' | 'logs' | 'settings';
type ResourceCloneMode = 'empty' | 'clone-main' | 'restore-backup' | 'connect-existing';

interface ResourceExternalAccessInput {
  enabled: boolean;
  ttlMinutes?: number;
  allowlist?: string[];
}

interface ResourceCloneInput {
  mode: ResourceCloneMode;
  backupName?: string;
  backupId?: string;
  targetDatabase?: string;
  connectionString?: string;
  externalConnectionName?: string;
}
// 2026-05-18: 日志页签合一。原本 Webhook 日志 / 日志 / HTTP 三个并列页签
// 用户找不全，合并成单个「日志」页签，内部用 pill 切换：
// 系统日志（生命周期：谁停的/何时/为什么）/ 构建日志 / 容器日志 / Webhook / HTTP。
type LogsMode = 'system' | 'build' | 'container' | 'webhook' | 'http';
export function availableDrawerLogModes(canManageConsole: boolean): Array<[LogsMode, string]> {
  const modes: Array<[LogsMode, string]> = [
    ['container', '容器日志'], ['system', '系统日志'], ['webhook', 'Webhook'], ['http', 'HTTP'],
  ];
  return modes.filter(([mode]) => canManageConsole || mode !== 'webhook');
}
// 全屏详情抽屉的日志区由父级 flex 布局分配剩余高度，不写固定像素高度。
// 这样高屏不会在日志卡下方制造大片空白，矮屏仍由最近内容层滚动。
const DETAIL_LOG_VIEWPORT_CLASS = 'min-h-0 flex-1 overflow-auto';
const DETAIL_LOG_EMPTY_CLASS = 'flex min-h-0 flex-1 items-center px-5 text-sm leading-6 text-muted-foreground';

// drawerTabs / DrawerTab 的 SSOT 在 ./branch/drawerTabs.ts（与加载骨架共用同一张表）。

/** 配置页签内三分区（方案 A：变量/检查器/设置读写同域合并） */
type ConfigSection = 'variables' | 'references' | 'inspector' | 'settings';

// Phase A (2026-05-04):分支生效环境变量
type EnvSource = 'cds-builtin' | 'cds-derived' | 'mirror' | 'global' | 'project' | 'branch';
interface EffectiveEnvVar {
  key: string;
  /**
   * 显示用值。当 isSecret=true 时,后端已经做了 server-side redaction,这里
   * 是 '••••' + 末 4 位的 mask 串,**不**是明文。要拿明文走 reveal 端点
   * (Bugbot PR #524 第三轮反馈:之前明文随列表一起下发,网络面板/截图泄露)。
   */
  value: string;
  source: EnvSource;
  isSecret: boolean;
  /** 真实 value 的字符长度,UI 展示用("21 字符的密钥") */
  valueLength?: number;
}
interface EffectiveEnvResponse {
  branchId: string;
  projectId: string;
  projectSlug: string;
  total: number;
  bySource: Record<EnvSource, number>;
  variables: EffectiveEnvVar[];
}
type EffectiveEnvState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; data: EffectiveEnvResponse };

// Phase B (2026-05-04):分支指标
interface ContainerStatsResponse {
  name: string;
  cpuPercent: number;
  memUsedBytes: number;
  memLimitBytes: number;
  memPercent: number;
  netRxBytes: number;
  netTxBytes: number;
  blockReadBytes: number;
  blockWriteBytes: number;
  pids: number;
}
interface MetricsResponse {
  branchId: string;
  ts: number;
  runningCount: number;
  totalCount: number;
  services: Array<{
    profileId: string;
    containerName: string;
    /**
     * 服务端在**本次请求时刻**读到的状态，比抽屉打开时那份 branch.services 快照新鲜。
     * 这里如实声明成 ServiceState['status'] 而不是宽泛的 string：服务端返回的就是它，
     * 声明宽了只会逼调用方去断言。
     */
    status: ServiceState['status'];
    stats: ContainerStatsResponse | null;
  }>;
}
type MetricsState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; data: MetricsResponse };

interface ResourceMetricsResponse {
  branchId: string;
  projectId?: string;
  resourceId: string;
  resourceName: string;
  containerName: string | null;
  status: string;
  ts: number;
  stats: ContainerStatsResponse | null;
}
type ResourceMetricsState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; data: ResourceMetricsResponse };

interface ResourceLogsResponse {
  branchId: string;
  projectId?: string;
  resourceId: string;
  resourceName: string;
  containerName: string;
  status: string;
  tail: number;
  masked: boolean;
  logs: string;
}
type ResourceLogsState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; data: ResourceLogsResponse };

type TriggerLogsState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | {
      status: 'ok';
      deliveries: GithubWebhookDelivery[];
      total: number;
      filteredTotal: number;
      hasMore: boolean;
      loadingMore?: boolean;
    };

// 2026-05-14: webhook 日志分页 — 每页 20 条，懒加载下一页，与 buffer 1000 配合。
const TRIGGER_LOGS_PAGE_SIZE = 20;

// MetricSeries / 环形缓冲 / 系列色都在 OverviewPanel —— 图表与它的数据结构同处一地，
// 免得改了一边忘另一边（predicate-and-wiring-discipline 形状 3）。


interface DrawerTabBadge {
  text: string;
  tone: 'neutral' | 'ok' | 'warn' | 'bad' | 'info';
}

const TAB_BADGE_TONE_CLASS: Record<DrawerTabBadge['tone'], string> = {
  neutral: 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground',
  ok: 'border-ok/35 bg-ok-soft text-ok',
  warn: 'border-warn/40 bg-warn-soft text-warn',
  bad: 'border-destructive/40 bg-destructive/12 text-destructive',
  info: 'border-info/35 bg-info-soft text-info',
};

function DrawerTabButton({
  tab,
  active,
  badge,
  shortcutHint,
  onClick,
}: {
  tab: { key: DrawerTab; label: string; planned?: boolean };
  active: boolean;
  badge?: DrawerTabBadge | null;
  shortcutHint?: string;
  onClick: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      title={shortcutHint ? `${tab.label} (${shortcutHint})` : undefined}
      className={`${DRAWER_TAB_BUTTON_CLASS} ${
        active ? 'font-semibold text-foreground' : 'text-foreground/75 hover:text-foreground'
      }`}
      onClick={onClick}
    >
      <span>{tab.label}</span>
      {badge ? (
        <span
          aria-hidden="true"
          className={`rounded border px-1.5 py-0.5 font-mono text-[0.625rem] font-semibold leading-none tabular-nums ${TAB_BADGE_TONE_CLASS[badge.tone]}`}
        >
          {badge.text}
        </span>
      ) : null}
      {tab.planned ? <span aria-hidden="true" className="rounded border border-[hsl(var(--hairline))] px-1.5 py-0.5 text-[0.625rem] font-medium text-muted-foreground">计划</span> : null}
      {active ? <span className="absolute inset-x-2 bottom-0 h-0.5 bg-primary" /> : null}
    </button>
  );
}

/**
 * 页签之上的说明区有没有东西可说。三种内容各自的显示条件抄自渲染处，收成一个判据，
 * 让「不渲染空 section」和「里面画什么」不会各判各的（形状 3：判据分裂）。
 */
export function branchNoticeVisible(branch: Pick<BranchDetailData, 'status' | 'lastStoppedAt'>, failureReason: string | null | undefined): boolean {
  const stoppedNote = Boolean(branch.lastStoppedAt) && !['running', 'building', 'starting', 'restarting'].includes(branch.status);
  const idleNote = branch.status === 'idle' || branch.status === 'stopped';
  return stoppedNote || Boolean(failureReason) || idleNote;
}

/**
 * 预览实例的演示分支：没有真实容器，「构建中」永远不会变成「运行中」。
 * 判据与播种端同一个标记词（notes 以「演示数据」开头，preview-instance-seed 的守卫扫的就是它），
 * 不另发明一个字段——否则播种端改了标记这里就静默失效。
 */
function isDemoBranch(branch: Pick<BranchDetailData, 'notes'>): boolean {
  return typeof branch.notes === 'string' && branch.notes.startsWith('演示数据');
}

function statusLabel(s: string): string {
  return ({
    idle: '未运行', building: '构建中', starting: '启动中', running: '运行中',
    restarting: '重启中', stopping: '停止中', stopped: '已停止', error: '异常',
  } as Record<string, string>)[s] || s;
}

// Bugbot fix(2026-05-04 PR #523):statusClass + statusRailClass 已抽到
// `cds/web/src/lib/statusStyle.ts` 共享模块,见顶部 import。

function deploymentStatusClass(status: BranchDeploymentItem['status']): string {
  if (status === 'running') return 'border-info/30 bg-info-soft text-info';
  if (status === 'success') return 'border-ok/30 bg-ok-soft text-ok';
  return 'border-destructive/30 bg-destructive/10 text-destructive';
}

function deploymentKindLabel(kind: BranchDeploymentItem['kind']): string {
  return ({
    preview: '预览部署',
    open: '打开预览',
    deploy: '部署',
    restart: '启动',
    pull: '拉取',
    stop: '停止',
    create: '创建分支',
    favorite: '收藏',
    reset: '重置',
    delete: '删除',
    rebuild: '重新生成',
  } as Record<BranchDeploymentItem['kind'], string>)[kind];
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

function githubBranchTreeUrl(repoFullName: string, branchName: string): string {
  const encodedBranch = branchName.split('/').map((part) => encodeURIComponent(part)).join('/');
  return `https://github.com/${repoFullName}/tree/${encodedBranch}`;
}


function deploymentStages(log: string[]): string[] {
  const stages = new Set<string>();
  for (const line of log) {
    if (/代码|clone|checkout|git|pull/i.test(line)) stages.add('代码');
    if (/容器|docker|image|镜像/i.test(line)) stages.add('容器');
    if (/构建|build|install|compile|tsc|npm|pnpm|dotnet/i.test(line)) stages.add('构建');
    if (/运行|启动|run|listen|health/i.test(line)) stages.add('执行');
  }
  return Array.from(stages);
}

function eventText(event: OperationLogEvent): string {
  const detailMessage = event.detail && typeof event.detail.message === 'string'
    ? event.detail.message
    : '';
  const primary = event.title || event.log || event.chunk || detailMessage || event.step;
  const extra = event.title && event.log
    ? event.log
    : event.title && event.chunk
      ? event.chunk
      : event.title && detailMessage
        ? detailMessage
        : '';
  return `[${event.status}] ${primary}${extra ? ` - ${extra}` : ''}`;
}

function logFailureReason(log: OperationLog): string {
  const error = log.events.slice().reverse().find((event) => event.status === 'error' || event.log);
  return error ? eventText(error) : '';
}

function deriveRuntimeStartedAt(log: OperationLog): number | undefined {
  if (log.runtimeStartedAt) {
    const explicit = new Date(log.runtimeStartedAt).getTime();
    if (Number.isFinite(explicit)) return explicit;
  }
  const readyEvents = (log.events || []).filter((event) => {
    if (event.status !== 'done') return false;
    const text = `${event.step || ''} ${event.title || ''}`;
    return text.includes('runtime-ready')
      || text.includes('运行于')
      || text.includes('启动成功')
      || text.includes('已通过就绪探测');
  });
  const lastReady = readyEvents[readyEvents.length - 1];
  if (!lastReady?.timestamp) return undefined;
  const derived = new Date(lastReady.timestamp).getTime();
  return Number.isFinite(derived) ? derived : undefined;
}

function branchFailureReason(branch: BranchDetailData): string {
  if (branch.errorMessage) return branch.errorMessage;
  const failed = Object.values(branch.services || {}).filter((svc) => svc.status === 'error');
  if (failed.length === 0) return '';
  return failed.map((svc) => `${svc.profileId}: ${svc.errorMessage || '启动失败'}`).join('\n');
}

function buildLlmFailurePrompt(
  branch: BranchDetailData,
  failureReason: string,
  diagnostics: Array<{
    profileId: string;
    containerName?: string;
    tailLines: string[];
    errorCategory: string;
    errorHint: string;
    responsibilitySide: 'code' | 'config' | 'cds' | 'unknown';
  }>,
): string {
  const services = Object.values(branch.services || {});
  const lines = [
    '请作为资深工程师分析并修复下面这个 CDS 分支部署/启动失败问题。',
    '要求：先判断是应用代码、配置、依赖、资源还是 CDS 平台问题；给出最小修复步骤；如果需要改代码，请指出应检查的文件、命令和验证方式。',
    '',
    '## 分支上下文',
    `项目ID: ${branch.projectId}`,
    `分支ID: ${branch.id}`,
    `分支名: ${branch.branch}`,
    `状态: ${branch.status}`,
    branch.githubRepoFullName ? `GitHub仓库: ${branch.githubRepoFullName}` : '',
    branch.githubCommitSha ? `GitHub提交: ${branch.githubCommitSha}` : '',
    branch.commitSha ? `当前提交: ${branch.commitSha}` : '',
    branch.lastPushAt ? `最近推送: ${branch.lastPushAt}` : '',
    branch.lastDeployAt ? `最近成功部署: ${branch.lastDeployAt}` : '',
    '',
    '## 失败摘要',
    failureReason || branch.errorMessage || '未提供失败摘要',
    '',
    '## 服务状态',
    ...services.map((svc) => [
      `- ${svc.profileId}`,
      `container=${svc.containerName}`,
      `port=${svc.hostPort}`,
      `status=${svc.status}`,
      svc.errorMessage ? `error=${svc.errorMessage}` : '',
    ].filter(Boolean).join(' · ')),
    '',
    '## CDS 诊断',
    diagnostics.length > 0
      ? diagnostics.map((diag) => [
        `### ${diag.profileId}`,
        diag.containerName ? `container: ${diag.containerName}` : '',
        `category: ${diag.errorCategory}`,
        `side: ${diag.responsibilitySide}`,
        diag.errorHint ? `hint: ${diag.errorHint}` : '',
        diag.tailLines.length > 0 ? 'tail logs:' : '',
        diag.tailLines.slice(-30).join('\n'),
      ].filter(Boolean).join('\n')).join('\n\n')
      : 'CDS 未返回结构化诊断；请基于失败摘要和服务状态分析。',
    '',
    '## 可用排查入口',
    `- GET /api/branches/${encodeURIComponent(branch.id)}/failure-diagnosis`,
    `- GET /api/branches/${encodeURIComponent(branch.id)}/logs`,
    `- POST /api/branches/${encodeURIComponent(branch.id)}/container-logs { "profileId": "<服务ID>" }`,
    `- GET /api/branches/${encodeURIComponent(branch.id)}/activity-logs?limit=100`,
    '',
    '请输出：根因判断、修复方案、验证命令、风险点。',
  ];
  return lines.filter((line) => line !== '').join('\n');
}

function isGenericFailureHint(value: string): boolean {
  return /未识别的错误模式|查看完整日志诊断/i.test(value);
}

function failureKeyLogLines(lines: string[], max = 8): string[] {
  const keywords = [
    /error\b/i,
    /exception\b/i,
    /failed?\b/i,
    /fatal\b/i,
    /denied\b/i,
    /timeout|timed out/i,
    /not found/i,
    /cannot|can't/i,
    /缺少|失败|异常|错误|超时|拒绝|不存在|找不到|无法/,
  ];
  const ignored = [
    /update available/i,
    /packages?: \+/i,
    /progress: resolved/i,
    /all projects are up-to-date/i,
    /lockfile is up to date/i,
    /determining projects to restore/i,
  ];
  const cleaned = lines
    .map((line) => line.trimEnd())
    .filter((line) => line.trim())
    .filter((line) => !ignored.some((pattern) => pattern.test(line)));
  const selected: string[] = [];
  cleaned.forEach((line, index) => {
    if (!keywords.some((pattern) => pattern.test(line))) return;
    for (let offset = -1; offset <= 4; offset += 1) {
      const context = cleaned[index + offset];
      if (context) selected.push(context.trim());
    }
  });
  return Array.from(new Set(selected)).slice(-max);
}

/**
 * 去重时把「同一次操作的不同叫法」归成一类（Codex P2，核对属实）。
 *
 * 一次「部署并打开」由 `deployBranch(..., openAfterDeploy=true)` 发起，实时那条
 * 记录的 kind 是 `preview`；而它落库后经 `legacyLogToDeploymentItem` 回来时 kind
 * 恒为 `deploy`。按 kind 严格相等去重就留下两条，抽屉一 reload 同一次部署在柱状图上
 * 出现两根柱子，中位线、成功率、趋势全被带偏。
 *
 * `rebuild` 落库后同样回成 `deploy`，所以三种构建类叫法归一处。
 * `open`（只打开、不构建）不在其中——它本来就不该进部署统计，见 openRunningPreview。
 */
const BUILD_KINDS = new Set<BranchDeploymentItem['kind']>(['deploy', 'preview', 'rebuild']);

export function sameOperationKind(a: BranchDeploymentItem['kind'], b: BranchDeploymentItem['kind']): boolean {
  if (BUILD_KINDS.has(a) && BUILD_KINDS.has(b)) return true;
  return a === b;
}

/**
 * 取指标失败时给用户看的那句话（Codex P1，核对属实）。
 *
 * `ApiError.message` 是 `api.ts` 拼给开发者的诊断串：
 * `GET /_cds/api/branches/xxx/metrics/series?after=-1800 失败：… (HTTP 500) · requestId=…`。
 * 之前 `seriesError` / `metricsError` 直接存它、面板直接渲染，普通用户就在总览上
 * 看到内部路径、HTTP 状态和 requestId —— 违反 `.Codex/rules/user-readable-errors.md`
 * 第 1、2、9 条（不透传异常原文、不出现状态码与端点、前端不得直接展示 error.message）。
 *
 * 这里是那条规则要求的「统一错误映射入口」：对外只给「发生了什么 + 接下来怎么做」，
 * 原始诊断留在 console。分类对齐规则第 5 条的可预期错误集合。
 */
export function describeMetricsFailure(err: unknown, what: '实时指标' | '指标历史'): string {
  console.warn(`[overview] ${what}读取失败`, err);
  if (!(err instanceof ApiError)) return `${what}读取失败，可能是网络中断，请检查网络后重试。`;
  if (err.status === 401 || err.status === 403) return `没有权限读取${what}，请重新登录后重试。`;
  if (err.status === 404) return `当前 CDS 版本没有${what}接口，更新 CDS 后即可显示。`;
  if (err.status === 429) return `请求过于频繁，${what}稍后会自动恢复。`;
  if (err.status >= 500) return `${what}服务暂时不可用，稍后会自动重试。`;
  return `${what}读取失败，请刷新页面重试。`;
}

function legacyLogToDeploymentItem(log: OperationLog, branchId: string): BranchDeploymentItem {
  const events = log.events || [];
  const lines = events.map(eventText);
  const finishedAt = log.finishedAt ? new Date(log.finishedAt).getTime() : undefined;
  const startedAt = log.startedAt ? new Date(log.startedAt).getTime() : Date.now();
  const runtimeStartedAt = deriveRuntimeStartedAt(log);
  const status: BranchDeploymentItem['status'] = log.status === 'completed'
    ? 'success'
    : log.status === 'error'
      ? 'error'
      : 'running';
  const lastStep = events.length > 0 ? eventText(events[events.length - 1]) : log.type;
  const message = logFailureReason(log) || lastStep;
  return {
    key: `legacy-${log.startedAt}-${log.type}`,
    branchId,
    branchName: '',
    kind: 'deploy',
    status,
    message,
    log: lines,
    startedAt,
    finishedAt,
    runtimeStartedAt,
    containerLogSnapshots: log.containerLogSnapshots || [],
    lastStep,
    triggerSource: log.triggerSource,
    deployMode: log.deployMode,
    commitSha: log.commitSha || undefined,
  };
}

export interface BranchDrawerNavItem {
  id: string;
  label: string;
  status: string;
  runningServices?: number;
  totalServices?: number;
  prNumber?: number;
  isError?: boolean;
  isDormant?: boolean;
}

export interface BranchDrawerNavContext {
  currentIndex: number;
  total: number;
  prevLabel?: string;
  nextLabel?: string;
  onPrev?: () => void;
  onNext?: () => void;
  items?: BranchDrawerNavItem[];
  onSelect?: (branchId: string) => void;
}

const IDLE_METRICS_STATE: MetricsState = { status: 'idle' };
const EMPTY_METRIC_SERIES: Record<string, MetricSeries> = {};
const EMPTY_LIVE_STATS: Record<string, ContainerStatsResponse> = {};

export function BranchDetailDrawer({
  branchId,
  projectId,
  open,
  onClose,
  initialBranch = null,
  firstSnapshot,
  deployments = [],
  activityEvents = [],
  previewUrl = '',
  previewMode = 'multi',
  branchStatus,
  initialResourceId,
  initialTab,
  initialConfigSection,
  initialResourceDetailTab,
  resourceWorkbenchDirect = false,
  initialLogProfileId,
  initialLogIssuesOnly = false,
  focusNonce = 0,
  branchNav = null,
  onEffectiveWideChange,
  onToast,
  onActionComplete,
  onRelease,
  onOpenRelations,
  initialRelationExpanded = false,
  onRelationRestoreConsumed,
}: {
  branchId: string | null;
  projectId: string;
  open: boolean;
  onClose: () => void;
  /** 父列表已持有的分支卡片快照：打开或切换分支首帧立即直出顶栏与服务矩阵，消除整屏假骨架闪白与顶挤重排 */
  initialBranch?: BranchDetailSeed | null;
  firstSnapshot?: FirstDrawerRead<BranchDetailSnapshot>;
  onOpenRelations?: (branchId: string, expanded: boolean) => void;
  initialRelationExpanded?: boolean;
  onRelationRestoreConsumed?: () => void;
  deployments?: BranchDeploymentItem[];
  activityEvents?: DrawerActivityEvent[];
  /** 由父页面注入的 toast 函数 — 设置 tab 操作完成后用它反馈结果 */
  onToast?: (message: string) => void;
  /** 操作(deploy/pull/stop/reset/delete)完成后回调,父页面用来重拉 BranchList。
      delete 完成时本组件会自动 onClose,父页面无需特别处理。 */
  onActionComplete?: (action: 'deploy' | 'restart' | 'pull' | 'stop' | 'reset' | 'delete') => void;
  onRelease?: (branchId: string) => void;
  /**
   * Production preview URL precomputed at the caller (so the Drawer
   * doesn't have to load /api/config independently). Empty string =
   * no preview available (eg. running on simple mode without main
   * domain configured). Drawer 仅在 running 时显示 URL chip。
   */
  previewUrl?: string;
  /** 决定主入口是否需要保留 simple/port 模式下由调用方给出的 host。 */
  previewMode?: PreviewMode;
  initialResourceId?: string | null;
  initialTab?: DrawerTab;
  initialConfigSection?: ConfigSection;
  initialResourceDetailTab?: BranchResourceDetailTab | null;
  /* 从分支卡片的数据库 chip 直达工作台：关掉工作台直接退回分支列表，
     不把用户留在中间这层抽屉里。 */
  resourceWorkbenchDirect?: boolean;
  /** 从异常卡片的「日志」按钮直达指定报错容器并默认开启仅看异常 */
  initialLogProfileId?: string | null;
  initialLogIssuesOnly?: boolean;
  focusNonce?: number;
  /** 主从联动：抽屉顶栏直接展示当前筛选列表中的位置并支持上一分支/下一分支（Alt+Up/Down） */
  branchNav?: BranchDrawerNavContext | null;
  /** 当抽屉进入/退出宽屏工作台模式（96vw）时通知左侧列表解开 1/3 导览轨收缩 */
  onEffectiveWideChange?: (wide: boolean) => void;
  /**
   * Branch status at the time of opening, used to decide whether to
   * actually render the URL chip (only running). The Drawer also has
   * its own `branch.status` after load — this prop covers the gap
   * between drawer-open and load completion.
   */
  branchStatus?: string;
}): JSX.Element | null {
  const canManageConsole = useCanManageConsole();
  const drawerPanel = useRef<HTMLDivElement>(null);
  useFocusTrap(open && Boolean(branchId), drawerPanel);
  const canOpenPreview = canUseConsolePreview(previewMode, canManageConsole);
  // 2026-07-09 性能重构：时钟从父页面 prop 改为抽屉内自持——原先由
  // BranchListPage 顶层 1s tick 供给（那个 tick 会整页重渲染，已删）。
  // 抽屉打开期间才滴答，驱动「进行中部署」的实时耗时显示。
  const now = useNowTick(open);
  // The list may open a usable drawer before the detail response. The
  // failure shortcut is a default, not a redirect after a user selection.
  const failureAutoSwitchedRef = useRef(false);
  const [activeTab, commitTab] = useState<DrawerTab>(
    initialResourceId ? 'services' : (initialLogProfileId || initialLogIssuesOnly) ? 'logs' : initialTab || 'overview',
  );
  const setActiveTab = useCallback((tab: DrawerTab) => {
    failureAutoSwitchedRef.current = true;
    commitTab(tab);
  }, []);
  const [logIssuesSeed, setLogIssuesSeed] = useState<{ nonce: number; enabled: boolean }>({
    nonce: focusNonce,
    enabled: Boolean(initialLogIssuesOnly),
  });
  const prevOpenSessionBranchRef = useRef<string | null>(null);
  const lastConsumedFocusNonceRef = useRef<number>(focusNonce);
  const [configSection, setConfigSection] = useState<ConfigSection>(initialConfigSection || 'variables');
  const [headerRefreshing, setHeaderRefreshing] = useState(false);
  const [wideMode, setWideMode] = useState<boolean>(() => {
    try {
      return typeof window !== 'undefined' && window.localStorage.getItem('cds_drawer_wide') === '1';
    } catch {
      return false;
    }
  });
  const [tempWideForSplit, setTempWideForSplit] = useState(false);
  const persistWideMode = useCallback((next: boolean) => {
    setWideMode(next);
    try {
      window.localStorage.setItem('cds_drawer_wide', next ? '1' : '0');
    } catch {
      // ignore storage quota / privacy mode errors
    }
  }, []);
  const [pendingConfigRestart, setPendingConfigRestart] = useState<string | null>(null);
  const [maintenanceFocusProfileId, setMaintenanceFocusProfileId] = useState<string | null>(null);
  const [branchPickerOpen, setBranchPickerOpen] = useState(false);
  const [branchPickerQuery, setBranchPickerQuery] = useState('');
  const [branchPickerFilter, setBranchPickerFilter] = useState<'all' | 'running' | 'error' | 'dormant'>('all');
  const branchPickerTriggerRef = useRef<HTMLButtonElement | null>(null);

  // 只用分支快照解锁页签。每个 GET 独立完成、重试和取消，无关页签不占浏览器连接。
  const scope = useMemo(() => ({ projectId, branchId, canManageConsole }), [projectId, branchId, canManageConsole]);
  const query = open && branchId ? `project=${encodeURIComponent(projectId)}&branch=${encodeURIComponent(branchId)}` : null;
  const base = open && branchId ? `/api/branches/${encodeURIComponent(branchId)}` : null;
  const snapshot = useDrawerRead<BranchDetailSnapshot>(scope, query ? `/api/branches?${query}&live=false` : null, 2_000, firstSnapshot);
  const liveBranch = snapshot.data?.branches?.find(item => item.id === branchId) ?? null;
  const branchNotFound = Boolean(snapshot.data && !liveBranch);
  const seededBranch = useMemo<BranchDetailData | null>(
    () => (!snapshot.discarded && !branchNotFound && initialBranch && initialBranch.id === branchId ? { ...initialBranch } : null),
    [branchId, branchNotFound, initialBranch, snapshot.discarded],
  );
  const branch = liveBranch ?? seededBranch;
  const loading = snapshot.pending;
  const error = snapshot.error || (branchNotFound ? 'branch_not_found' : '');
  const factsUpdatedAt = snapshot.updatedAt;
  const showingDeployments = Boolean(branch && query && activeTab === 'deployments');
  const showingResources = Boolean(base && activeTab === 'services');
  const showingOverview = activeTab === 'overview' || activeTab === 'run';
  const history = useDrawerRead<{ logs: OperationLog[] }>(scope,
    base && (activeTab === 'overview' || showingDeployments) ? `${base}/logs` : null, 2_000);
  const runs = useDrawerRead<{ runs: DeploymentRunSummary[] }>(scope,
    showingDeployments ? `/api/deployment-runs?${query}&limit=10` : null, 2_000);
  const versions = useDrawerRead<{ versions: DeploymentVersionSummary[] }>(scope,
    showingDeployments && canManageConsole ? `/api/deployment-versions?${query}&limit=10` : null, 2_000);
  const profiles = useDrawerRead<{ profiles: ProfileRow[] }>(scope,
    base && (showingResources || (activeTab === 'config' && configSection === 'settings')) ? `${base}/profile-overrides` : null);
  const infra = useDrawerRead<{ services: BranchResourceInfraInput[] }>(scope,
    base && canManageConsole && (showingOverview || showingResources) ? `/api/infra?project=${encodeURIComponent(projectId)}&live=false` : null);
  const inventory = useDrawerRead<{ resources: BranchResource[] }>(scope,
    showingResources ? `${base}/resources?live=false` : null);
  const aliases = useDrawerRead<WebEntryCollectionLike<WebEntryUrl>>(scope,
    base && showingOverview && canOpenPreview ? `${base}/subdomain-aliases` : null);
  const logs = history.data?.logs ?? [];
  const deploymentRuns = runs.data?.runs ?? [];
  const deploymentVersions = versions.data?.versions ?? [];
  const infraServices = infra.data?.services ?? [];
  const resourceSnapshot = inventory.data?.resources ?? [];
  const profileState = useMemo<ProfileOverridesState>(() => {
    if (profiles.error) return { status: 'error', message: profiles.error };
    if (profiles.data) return { status: 'ok', profiles: profiles.data.profiles || [] };
    return { status: profiles.pending ? 'loading' : 'idle' };
  }, [profiles.error, profiles.data, profiles.pending]);
  const readFailures: Record<string, string> = {};
  for (const [source, failure] of Object.entries({
    部署日志: history.error, 部署记录: runs.error, 版本记录: versions.error, 分支配置: profiles.error,
    基础设施: infra.error, 资源清单: inventory.error, 预览入口: aliases.error,
  })) {
    if (failure) readFailures[source] = failure;
  }

  const { primaryEntry, primaryEntryUrl, webEntries } = useMemo(
    () => canOpenPreview ? resolveWebEntryPresentation(
      previewMode,
      previewUrl || branch?.previewUrl || '',
      aliases.data || {},
    ) : { primaryEntry: null, primaryEntryUrl: '', webEntries: [] as WebEntryUrl[] },
    [branch?.previewUrl, canOpenPreview, aliases.data, previewMode, previewUrl],
  );
  // Phase A — Variables tab(2026-05-04)
  const [envState, setEnvState] = useState<EffectiveEnvState>({ status: 'idle' });
  const envGateRef = useRef(createLatestWinsGate());
  const drawerSessionRef = useRef(0);
  // 已 reveal 的 secret 明文 cache:key → 明文。server-side redaction 之后,
  // 列表响应里 secret 是 '••••' + 末 4 位,真值需要按 key 调 reveal 端点。
  const [revealedValues, setRevealedValues] = useState<Map<string, string>>(new Map());
  const [envQuery, setEnvQuery] = useState('');
  const [branchEnvEditorOpen, setBranchEnvEditorOpen] = useState(false);
  // 手动多出口配置弹窗：入口卡右上角的「配置入口」按钮打开它（不必找 Agent 改 compose）
  const [webEntryConfigOpen, setWebEntryConfigOpen] = useState(false);
  useEffect(() => {
    if (!branchId || new URLSearchParams(window.location.search).get('configureAddress') !== '1') return;
    setWebEntryConfigOpen(true);
    const params = new URLSearchParams(window.location.search); params.delete('configureAddress');
    window.history.replaceState(null, '', `${window.location.pathname}${params.size ? `?${params}` : ''}`);
  }, [branchId]);
  // Phase B — Metrics tab(2026-05-04)
  const [metricsSessionBranchId, setMetricsSessionBranchId] = useState<string | null>(branchId);
  const [rawMetricsState, setMetricsState] = useState<MetricsState>(IDLE_METRICS_STATE);
  /**
   * 最后一次**成功**的 /metrics 响应。
   *
   * 一次失败的轮询会把 metricsState 整个换成 error，于是总览的服务清单退回抽屉打开
   * 那一刻的 branch.services 快照——抽屉开着期间起来/停掉/新增/删除的服务瞬间被
   * 打回旧状态，健康环、判断句、合计一起跳一下，等下一次轮询成功再跳回来
   * （Codex P2，核对属实）。而这一帧数据其实还在手里，只是被错误状态盖掉了。
   *
   * 错误归错误（照旧在图上方显示提示条），数据归数据：失败时继续用最后一次成功的
   * 那一帧，别退回更陈的快照。切分支时随其它 state 一起清空。
   */
  const [rawLastGoodMetrics, setLastGoodMetrics] = useState<MetricsResponse | null>(null);

  /**
   * 服务端这次实际给了什么——桶宽（秒）与它真正覆盖的时间窗。
   *
   * 两样都不能由前端猜（Codex P2 ×2，均核对属实）：
   *   - 桶宽是按观测节奏自适应算的，骨架屏拿采样器的标称 45s 去估「还要等多久」，
   *     两个方向都会说谎；
   *   - 窗口会被网格吸附撑宽（30 分钟的请求，45s 节奏那一档实际是 27 × 70s = 31.5 分钟），
   *     而 x 轴却写死「30 分钟前 → 现在」，峰值因此对不上时间刻度。
   *
   * 一次请求返回什么就用什么，没拿到就是 null（骨架屏那边不给数字，轴退回请求值）。
   */
  const [rawSeriesMeta, setSeriesMeta] = useState<{ groupSeconds: number; after: number; before: number } | null>(null);
  const [triggerLogsState, setTriggerLogsState] = useState<TriggerLogsState>({ status: 'idle' });
  const triggerLogsGateRef = useRef(createLatestWinsGate());
  // 2026-05-14 Codex review P2 修复：loadMore 的 offset 不能从 setState 的
  // updater 里"顺便"读出来（React 会 batch，updater 可能在 fetch 之后才跑，
  // 导致 offset 仍是 0、第二页重复拉第一页并 append 重复 webhook 记录）。
  // 用一个 ref 同步镜像当前已加载条数，loadMore 时同步读取。
  const triggerLogsCountRef = useRef(0);
  // 2026-05-14 Codex review P2：loadMore 的并发守卫不能只靠 setState
  // updater 的 loadingMore（异步提交）。双击在 React commit 前两次都能
  // 过 updater 检查 → 用同一 offset 发两次请求、同页追加两次。这个 ref
  // 同步置位，是真正的去重闸门。
  const triggerLogsLoadMoreInFlightRef = useRef(false);
  const [modeSavingProfileId, setModeSavingProfileId] = useState<string | null>(null);
  // ring buffer keyed by profileId,内存级,关抽屉就丢(metrics 是观测,不是审计)
  const [rawMetricSeries, setMetricSeries] = useState<Record<string, MetricSeries>>(EMPTY_METRIC_SERIES);
  const branchMetricsMatched = metricsSessionBranchId === branchId;
  const metricsState = branchMetricsMatched ? rawMetricsState : IDLE_METRICS_STATE;
  const lastGoodMetrics = branchMetricsMatched ? rawLastGoodMetrics : null;
  const seriesMeta = branchMetricsMatched ? rawSeriesMeta : null;
  const metricSeries = branchMetricsMatched ? rawMetricSeries : EMPTY_METRIC_SERIES;
  /**
   * 总览的服务清单：**成员集合与状态出自同一个新鲜来源**。
   *
   * `branch.services` 是抽屉打开时那一次加载的快照，`load()` 之后不再轮询；
   * 而 `/metrics` 每 5 秒返回的 services 既是当下真实的成员集合，也带着服务端
   * 当下读到的 status。
   *
   * 这里栽过两次，是同一个洞的两半（Codex P2 ×2，均核对属实）：
   *   1. 先是拿陈快照的 **status** 判「跳过停机容器」——刚启动完的服务有实时读数
   *      却被标「停止」并被排除出合计，被外部停掉的服务还挂着停机前的旧值；
   *   2. 修完 status 之后，**成员集合**仍留在陈快照里——部署期间新增的 profile 在
   *      总览上根本不存在（健康环、服务数、堆叠层都没有它），删掉的 profile 赖着不走。
   *
   * 教训是别再只刷新「每个成员的某个字段」：成员集合和它的状态是同一个问题的两面，
   * 必须一起取自同一处。`branch.services` 只在 metrics 尚未就绪时兜底，让首帧不空白。
   */
  const overviewServices = useMemo<OverviewService[]>(() => {
    // 优先这一帧；但对于未运行/容器保留分支，/metrics 可能因无活跃容器返回空数组 services: []，
    // 此时若直接采用空数组会导致总览误报「尚未配置服务 (0/0)」，应回退到 branch.services 快照。
    const fresh = metricsState.status === 'ok' ? metricsState.data : lastGoodMetrics;
    const isActiveBranch =
      branch?.status === 'running'
      || branch?.status === 'building'
      || branch?.status === 'starting'
      || branch?.status === 'restarting';
    if (fresh && (fresh.services.length > 0 || isActiveBranch)) {
      return fresh.services.map((svc) => ({
        profileId: svc.profileId,
        containerName: svc.containerName,
        status: svc.status,
      }));
    }
    return Object.values(branch?.services || {}).map((sv) => ({
      profileId: sv.profileId,
      containerName: sv.containerName,
      status: sv.status,
    }));
  }, [metricsState, lastGoodMetrics, branch?.services, branch?.status]);

  /** 图例里的「当前值」走实时快照；图本身只认服务端分桶的 series，两者口径分开。 */
  const [rawLiveStats, setLiveStats] = useState<Record<string, ContainerStatsResponse>>(EMPTY_LIVE_STATS);
  /**
   * series 端点自己的失败。
   *
   * 此前 loadSeries 的 catch 把一切都吞了，于是它持续失败时骨架屏会一直说
   * 「约还需 45 秒出现曲线」——那是撒谎，曲线永远不会来（Codex P2，核对属实）。
   * 两个数据源就要有两个错误面：docker stats 挂了不该藏历史图，历史挂了也不该
   * 假装还在攒点。
   */
  const [rawSeriesError, setSeriesError] = useState<string | null>(null);
  const liveStats = branchMetricsMatched ? rawLiveStats : EMPTY_LIVE_STATS;
  const seriesError = branchMetricsMatched ? rawSeriesError : null;
  /**
   * 历史轮询的并发取舍（Codex P2 ×3，核对属实）。
   *
   * 语义与理由都写在 `lib/latest-wins.ts`——抽出去是因为它必须被**真正测到**：
   * 这套取舍此前散在下面的 loadSeries 里，守卫只能扫源码字符串，而扫字符串
   * 证明不了行为（把记账挪到请求之前就会丢弃每个响应，那种守卫照样全绿）。
   */
  const seriesGateRef = useRef(createLatestWinsGate());
  /**
   * 服务端这次实际用的桶宽（秒）。骨架屏用它算「还要等多久」。
   *
   * 分辨率是服务端按观测到的采集节奏自适应定的：抽屉开着时 5s 端点也在写，桶宽会
   * 自己收窄；窗口里只剩稀疏样本时又会变粗。前端拿采样器的标称 45s 去算，两个方向
   * 都会说谎（Codex P2，核对属实）。没拿到就是 null，骨架屏那边不给数字。
   */
  // 上次响应快照,用来算 rx/tx 速率(后端只给累计值,前端做 delta/dt)。
  // 必须用 ref 而不是 state:setInterval 在 useEffect [activeTab, branchId]
  // 内创建,只会捕获**首次** loadMetrics 闭包。state 变了之后,新 loadMetrics
  // 永远不会被 interval 调到。结果就是每次 tick 看到 ts=0 / map={},dt=0,
  // rxRate/txRate 永远算成 0。改 ref 后同步可读最新值,不依赖 dep array。
  const lastMetricsTsRef = useRef<number>(0);
  const lastMetricsByServiceRef = useRef<Record<string, ContainerStatsResponse>>({});
  // 当前 mounted branchId 的 ref。Bugbot PR #524 第四轮反馈:用户在 metrics
  // tab 打开时切换分支,之前的 in-flight loadMetrics 请求可能在 branchId 已
  // 切换后才 resolve,把上一个分支的累计 bytes 写进新分支的 ring buffer,
  // 第一笔 delta 算出乱七八糟的网络速率(两个不同容器的累计计数器相减)。
  // 每个请求开始前 capture branchId,resolve 时对 ref.current 一致性校验,
  // 不一致就丢弃(stale response)。
  // 显式 MutableRefObject:不传 null/undefined 联合避开 React 的 RefObject 只读重载
  const branchIdRef = useRef<string>(branchId || '');
  useEffect(() => { branchIdRef.current = branchId || ''; }, [branchId]);
  const openRef = useRef<boolean>(open);
  openRef.current = open;
  const branchStatusRef = useRef<string | undefined>(branch?.status);
  branchStatusRef.current = branch?.status;
  // Phase C — Settings tab(2026-05-04)
  const [actionBusy, setActionBusy] = useState<{ branchId: string; action: 'deploy' | 'restart' | 'pull' | 'stop' | 'reset' | 'delete' } | null>(null);
  const [singleRedeployBusy, setSingleRedeployBusy] = useState<Record<string, boolean>>({});
  const singleRedeployInFlightRef = useRef<Set<string>>(new Set());
  const pendingQueuedLogRefreshesRef = useRef<Map<string, { sawActiveDeploy: boolean }>>(new Map());
  const queuedRunTimersRef = useRef<Map<string, number>>(new Map());
  const queuedRunWatchTokensRef = useRef<Map<string, number>>(new Map());
  const queuedRunWatchSeqRef = useRef(0);
  const completedWhileAwayLogsRef = useRef<Set<string>>(new Set());
  const [queuedFallbackTick, setQueuedFallbackTick] = useState(0);
  const [versionBusyId, setVersionBusyId] = useState<string | null>(null);
  const currentActionBusy = actionBusy?.branchId === branchId ? actionBusy.action : null;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [logsMode, setLogsMode] = useState<LogsMode>(initialLogProfileId ? 'container' : 'system');
  const activity = useDrawerRead<{ logs: BranchActivityLog[] }>(scope,
    base && branch && activeTab === 'logs' && logsMode === 'system' ? `${base}/activity-logs?limit=100` : null, readActivitySnapshot);
  const systemLogsState: SystemLogsState = activity.error ? { status: 'error', message: activity.error }
    : activity.data ? { status: 'ok', logs: Array.isArray(activity.data.logs) ? activity.data.logs : [] }
    : activity.pending ? { status: 'loading', retrying: activity.retrying } : { status: 'idle' };
  useExperienceReady('branch-detail', open && branchId ? branchId : null,
    !loading && liveBranch?.id === branchId && Boolean(liveBranch), Boolean(error));
  const markLogRefresh = useExperienceReady('system-logs', open && branchId && activeTab === 'logs' && logsMode === 'system' ? branchId : null,
    !activity.pending && systemLogsState.status === 'ok', systemLogsState.status === 'error');
  const loadSystemLogs = () => {
    markLogRefresh();
    return activity.refresh();
  };
  const [selectedBuildLog, setSelectedBuildLog] = useState<BuildLogSelection | null>(null);
  const [selectedServiceId, setSelectedServiceId] = useState<string | null>(initialLogProfileId || null);
  const [selectedResourceId, setSelectedResourceId] = useState<string | null>(initialResourceId || null);
  const [serviceLogs, setServiceLogs] = useState<ServiceLogsState>({ status: 'idle' });
  const primaryLogGateRef = useRef(createLatestWinsGate());
  const [splitLogsOpen, setSplitLogsOpen] = useState(false);
  const [secondaryLogServiceId, setSecondaryLogServiceId] = useState<string | null>(null);
  const [secondaryServiceLogs, setSecondaryServiceLogs] = useState<ServiceLogsState>({ status: 'idle' });
  const secondaryLogGateRef = useRef(createLatestWinsGate());
  const activePrimaryLogIdRef = useRef<string | null>(null);
  const activeSecondaryLogIdRef = useRef<string | null>(null);
  const splitLogsOpenRef = useRef(false);
  const userPickedLogsModeRef = useRef(false);
  const [logQuery, setLogQuery] = useState('');
  const [logLiveTail, setLogLiveTail] = useState(false);
  const logsSectionRef = useRef<HTMLElement | null>(null);
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);
  const skipNextTabScrollResetRef = useRef(false);
  const lastScrollBranchIdRef = useRef<string | null>(branchId);
  const [copiedHeaderField, setCopiedHeaderField] = useState<'branch' | 'sha' | null>(null);
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [deploymentsSection, setDeploymentsSection] = useState<'all' | 'pipeline' | 'commits' | 'versions'>('all');
  // 失败诊断(2026-05-04 UX 优化):分支 status === 'error' 时 lazy-load,显示
  // 错误归类 + 最后 5 行 stderr + 责任归属。
  const [rawFailureDiag, setFailureDiag] = useState<{
    failedServices: Array<{
      profileId: string;
      containerName?: string;
      tailLines: string[];
      errorCategory: string;
      errorHint: string;
      responsibilitySide: 'code' | 'config' | 'cds' | 'unknown';
    }>;
  } | null>(null);
  const failureDiag = branchMetricsMatched ? rawFailureDiag : null;
  const [copiedFailurePrompt, setCopiedFailurePrompt] = useState(false);

  // 写后刷新仍等到对应数据落定，界面无需等最慢的请求才展示已就绪的部分。
  const load = useCallback(() => Promise.all([
    snapshot.refresh(), history.refresh(), runs.refresh(), versions.refresh(),
    profiles.refresh(), infra.refresh(), inventory.refresh(), aliases.refresh(),
  ]), [snapshot.refresh, history.refresh, runs.refresh, versions.refresh,
    profiles.refresh, infra.refresh, inventory.refresh, aliases.refresh]);

  const loadTriggerLogs = useCallback(async () => {
    if (!canManageConsole || !branchId) return;
    const forBranch = branchId;
    const ticket = triggerLogsGateRef.current.begin();
    setTriggerLogsState({ status: 'loading' });
    try {
      const params = new URLSearchParams();
      params.set('limit', String(TRIGGER_LOGS_PAGE_SIZE));
      params.set('offset', '0');
      params.set('branchId', forBranch);
      if (branch?.githubRepoFullName) params.set('repoFullName', branch.githubRepoFullName);
      if (branch?.branch) params.set('ref', `refs/heads/${branch.branch}`);
      const raw = await apiRequest<unknown>(
        `/api/cds-system/github/webhook-deliveries?${params.toString()}`,
      );
      if (branchIdRef.current !== forBranch || !triggerLogsGateRef.current.accept(ticket)) return;
      if (
        !raw ||
        typeof raw !== 'object' ||
        !Array.isArray((raw as { deliveries?: unknown }).deliveries)
      ) {
        setTriggerLogsState({
          status: 'error',
          message: '后端响应格式异常 — 当前 CDS 可能没有 GitHub webhook 投递日志过滤能力,请先更新 CDS。',
        });
        return;
      }
      const data = raw as {
        deliveries: GithubWebhookDelivery[];
        total?: number;
        filteredTotal?: number;
        hasMore?: boolean;
      };
      const deliveries = data.deliveries || [];
      const filteredTotal = typeof data.filteredTotal === 'number' ? data.filteredTotal : deliveries.length;
      setTriggerLogsState({
        status: 'ok',
        deliveries,
        total: typeof data.total === 'number' ? data.total : deliveries.length,
        filteredTotal,
        hasMore: typeof data.hasMore === 'boolean' ? data.hasMore : deliveries.length < filteredTotal,
      });
    } catch (err) {
      if (branchIdRef.current !== forBranch || !triggerLogsGateRef.current.accept(ticket)) return;
      setTriggerLogsState({ status: 'error', message: err instanceof ApiError ? err.message : String(err) });
    }
  }, [branch?.branch, branch?.githubRepoFullName, branchId, canManageConsole]);

  /**
   * 2026-05-14: 加载下一页 webhook 日志。state 必须已经是 ok，把后端返回的下一段
   * 追加到当前 deliveries 数组（保留时间顺序，最新在前）。
   */
  const loadMoreTriggerLogs = useCallback(async () => {
    if (!canManageConsole || !branchId) return;
    const forBranch = branchId;
    const session = drawerSessionRef.current;
    // 同步读 ref（由下方 useEffect 镜像 deliveries.length），不依赖 setState
    // updater 的执行时机；这才是这次 offset bug 的根因修复。
    const currentOffset = triggerLogsCountRef.current;
    if (currentOffset <= 0) return; // 还没有第一页，loadMore 无意义
    // 同步去重闸门：双击在 React commit loadingMore 前不会两次进入。
    if (triggerLogsLoadMoreInFlightRef.current) return;
    let proceed = true;
    setTriggerLogsState((prev) => {
      if (prev.status !== 'ok' || !prev.hasMore || prev.loadingMore) {
        proceed = false;
        return prev;
      }
      return { ...prev, loadingMore: true };
    });
    if (!proceed) return;
    triggerLogsLoadMoreInFlightRef.current = true;
    try {
      const params = new URLSearchParams();
      params.set('limit', String(TRIGGER_LOGS_PAGE_SIZE));
      params.set('offset', String(currentOffset));
      params.set('branchId', forBranch);
      if (branch?.githubRepoFullName) params.set('repoFullName', branch.githubRepoFullName);
      if (branch?.branch) params.set('ref', `refs/heads/${branch.branch}`);
      const raw = await apiRequest<unknown>(
        `/api/cds-system/github/webhook-deliveries?${params.toString()}`,
      );
      if (branchIdRef.current !== forBranch || drawerSessionRef.current !== session) return;
      const data = raw as {
        deliveries?: GithubWebhookDelivery[];
        total?: number;
        filteredTotal?: number;
        hasMore?: boolean;
      };
      const more = data.deliveries || [];
      setTriggerLogsState((prev) => {
        if (prev.status !== 'ok') return prev;
        const merged = [...prev.deliveries, ...more];
        const filteredTotal = typeof data.filteredTotal === 'number' ? data.filteredTotal : merged.length;
        return {
          status: 'ok',
          deliveries: merged,
          total: typeof data.total === 'number' ? data.total : prev.total,
          filteredTotal,
          hasMore: typeof data.hasMore === 'boolean' ? data.hasMore : merged.length < filteredTotal,
          loadingMore: false,
        };
      });
    } catch (err) {
      if (branchIdRef.current !== forBranch || drawerSessionRef.current !== session) return;
      // 翻页失败保留前面已加载的部分，仅清掉 loading 旗，避免清掉整个列表。
      setTriggerLogsState((prev) => {
        if (prev.status !== 'ok') return prev;
        return { ...prev, loadingMore: false };
      });
      console.error('[trigger-logs] loadMore failed', err);
    } finally {
      if (drawerSessionRef.current === session) {
        triggerLogsLoadMoreInFlightRef.current = false;
      }
    }
  }, [branch?.branch, branch?.githubRepoFullName, branchId, canManageConsole]);

  // 2026-05-14 Codex review P2 修复配套：把 deliveries.length 镜像到 ref，
  // loadMore 时同步读取真实 offset，杜绝 React batch 导致的"重复拉第一页"。
  useEffect(() => {
    triggerLogsCountRef.current =
      triggerLogsState.status === 'ok' ? triggerLogsState.deliveries.length : 0;
  }, [triggerLogsState]);

  useEffect(() => {
    if (!open || !branchId) {
      prevOpenSessionBranchRef.current = null;
      setMetricsSessionBranchId(null);
      return;
    }
    const branchOrSessionChanged = prevOpenSessionBranchRef.current !== branchId;
    const isSeamlessSwitch =
      prevOpenSessionBranchRef.current !== null && branchOrSessionChanged;
    const explicitDeepLink =
      (focusNonce > 0 && focusNonce !== lastConsumedFocusNonceRef.current) ||
      Boolean(initialResourceId) ||
      Boolean(initialLogProfileId) ||
      Boolean(initialTab);
    prevOpenSessionBranchRef.current = branchId;
    lastConsumedFocusNonceRef.current = focusNonce;

    failureAutoSwitchedRef.current = Boolean(initialTab || initialResourceId || initialLogProfileId || initialLogIssuesOnly || isSeamlessSwitch);
    if (explicitDeepLink || !isSeamlessSwitch) {
      userPickedLogsModeRef.current = false;
      commitTab(
        initialResourceId ? 'services' : (initialLogProfileId || initialLogIssuesOnly) ? 'logs' : initialTab || 'overview',
      );
      setConfigSection(initialConfigSection || 'variables');
      setLogsMode(initialLogProfileId ? 'container' : 'system');
    }
    setSelectedBuildLog(null);
    setSelectedServiceId(initialLogProfileId || null);
    setLogIssuesSeed(prev => prev.nonce === focusNonce && prev.enabled === Boolean(initialLogIssuesOnly)
      ? prev : { nonce: focusNonce, enabled: Boolean(initialLogIssuesOnly) });
    setSelectedResourceId(initialResourceId || null);
    setPendingConfigRestart(null);
    setMaintenanceFocusProfileId(null);
    setSplitLogsOpen(false);
    setTempWideForSplit(false);
    setSecondaryLogServiceId(null);
    setSecondaryServiceLogs(prev => prev.status === 'idle' ? prev : { status: 'idle' });
    secondaryLogGateRef.current.newSession();
    activeSecondaryLogIdRef.current = null;
    // 2026-05-14 Codex review P2：切到另一分支时必须清空内联容器日志的
    // 用户选择，否则 drawer 复用、且新分支有同名 profileId 时，旧分支选过
    // 的 profile 会粘住，deploymentLogProfileId 不再回退到新分支的
    // errored/running service。
    setSelectedDeploymentLogProfileId(null);
    setServiceLogs(prev => prev.status === 'idle' ? prev : { status: 'idle' });
    primaryLogGateRef.current.newSession();
    setLogQuery('');
    setShowAllHistory(false);
    setVersionBusyId(null);
    drawerSessionRef.current += 1;
    setEnvState(prev => prev.status === 'idle' ? prev : { status: 'idle' });
    envGateRef.current.newSession();
    setModeSavingProfileId(null);
    setRevealedValues(prev => prev.size ? new Map() : prev);
    setEnvQuery('');
    setBranchEnvEditorOpen(false);
    setWebEntryConfigOpen(false);
    setConfirmDelete(false);
    setTriggerLogsState(prev => prev.status === 'idle' ? prev : { status: 'idle' });
    triggerLogsGateRef.current.newSession();
    triggerLogsLoadMoreInFlightRef.current = false;
    if (branchOrSessionChanged) {
      setMetricsSessionBranchId(branchId);
      setMetricsState(IDLE_METRICS_STATE);
      setLastGoodMetrics(null);
      setMetricSeries(EMPTY_METRIC_SERIES);
      setLiveStats(EMPTY_LIVE_STATS);
      setSeriesMeta(null);
      setSeriesError(null);
      setFailureDiag(null);
      seriesGateRef.current.newSession();
      lastMetricsTsRef.current = 0;
      lastMetricsByServiceRef.current = {};
    }
    setCopiedFailurePrompt(false);
  }, [open, branchId, canManageConsole, initialTab, initialConfigSection, initialResourceId, initialLogProfileId, initialLogIssuesOnly, focusNonce]);

  useEffect(() => {
    if (!open || !initialResourceId) return;
    setActiveTab('services');
    setSelectedResourceId(initialResourceId);
  }, [open, initialResourceId]);

  // 失败分支默认开"日志"tab + 自动选中失败 service。
  // 用户痛点(2026-05-04):接班看到一个失败分支,drawer 默认"部署"tab(空),
  // 要再切 tab + 选 service 才看到 ERROR 日志。智能默认让 0 click 直接看错误。
  // 仅在每个 drawer session 第一次加载到失败状态时跳一次,之后用户切 tab 我们不抢。
  useEffect(() => {
    if (!open || !liveBranch || failureAutoSwitchedRef.current || userPickedLogsModeRef.current) return;
    if (liveBranch.status !== 'error') return;
    const failed = Object.values(liveBranch.services || {}).find((s) => s.status === 'error');
    if (!failed?.profileId) return;
    failureAutoSwitchedRef.current = true;
    commitTab('logs');
    setLogsMode('container');
    setSelectedServiceId(failed.profileId);
  }, [open, liveBranch]);

  // 失败诊断 lazy-load:status === 'error' 时拉一次。轮询不必要,失败状态稳定。
  useEffect(() => {
    if (!open || !branch || branch.status !== 'error' || !branchId) {
      setFailureDiag(null);
      return;
    }
    setFailureDiag(null);
    let cancelled = false;
    (async () => {
      try {
        const r = await apiRequest<{ failedServices?: Array<{
          profileId: string; tailLines?: string[]; errorCategory?: string;
          containerName?: string; errorHint?: string; responsibilitySide?: string;
        }> }>(`/api/branches/${encodeURIComponent(branchId)}/failure-diagnosis`);
        if (cancelled) return;
        setMetricsSessionBranchId(branchId);
        setFailureDiag({
          failedServices: (r.failedServices || []).map((s) => ({
            profileId: s.profileId,
            containerName: s.containerName,
            tailLines: s.tailLines || [],
            errorCategory: s.errorCategory || 'unknown',
            errorHint: s.errorHint || '',
            responsibilitySide: (s.responsibilitySide as 'code' | 'config' | 'cds' | 'unknown') || 'unknown',
          })),
        });
      } catch {
        // 旧 CDS 没这个端点,静默不显示诊断面板
      }
    })();
    return () => { cancelled = true; };
  }, [open, branch?.status, branchId]);

  // Phase A — lazy-load effective env when the variables tab is opened.
  // Single fetch per drawer-open + tab-switch, no polling(env doesn't
  // change without an explicit Save in 项目设置)。
  const loadEnv = useCallback(async () => {
    if (!branchId) return;
    const forBranch = branchId;
    const ticket = envGateRef.current.begin();
    setEnvState({ status: 'loading' });
    try {
      const raw = await apiRequest<unknown>(
        `/api/branches/${encodeURIComponent(forBranch)}/effective-env`,
      );
      if (branchIdRef.current !== forBranch || !envGateRef.current.accept(ticket)) return;
      // Defense(2026-05-04):API 可能因为旧版 CDS 没这个 endpoint 而被
      // legacy SPA fallback 当 200 + HTML 返回。apiRequest 解析失败时
      // 把 string 透传给我们,如果直接当对象用 → `.bySource` undefined → 崩。
      // 这里 shape-validate,失败提示用户「CDS 没这个 endpoint,需要更新」。
      if (
        !raw ||
        typeof raw !== 'object' ||
        !('variables' in raw) ||
        !Array.isArray((raw as { variables: unknown }).variables) ||
        !('bySource' in raw)
      ) {
        setEnvState({
          status: 'error',
          message: '后端响应格式异常 — 当前 CDS 可能没有 /api/branches/:id/effective-env 端点,请先 self-update CDS 到最新分支。',
        });
        return;
      }
      setEnvState({ status: 'ok', data: raw as EffectiveEnvResponse });
    } catch (err) {
      if (branchIdRef.current !== forBranch || !envGateRef.current.accept(ticket)) return;
      setEnvState({ status: 'error', message: err instanceof ApiError ? err.message : String(err) });
    }
  }, [branchId]);

  useEffect(() => {
    if (activeTab === 'config' && configSection === 'variables' && envState.status === 'idle') {
      void loadEnv();
    }
  }, [activeTab, configSection, envState.status, loadEnv]);

  useEffect(() => {
    if (activeTab !== 'logs' || !branch) return;
    if (canManageConsole && logsMode === 'webhook' && triggerLogsState.status === 'idle') {
      void loadTriggerLogs();
    }
  }, [activeTab, logsMode, branch, canManageConsole, loadTriggerLogs, triggerLogsState.status]);

  useEffect(() => {
    if (!canManageConsole && logsMode === 'webhook') setLogsMode('system');
  }, [canManageConsole, logsMode]);

  // Phase B — Metrics: 5s polling while metrics tab is active.
  // 关闭 tab 或抽屉就停止(useEffect 清理函数)。ring buffer 每点存:
  //   - cpu%(后端瞬时值,直接 push)
  //   - mem%(同上)
  //   - rxRate / txRate(后端给累计 bytes,前端 (curr - prev) / (ts - prevTs))
  // 第一次响应没有 prev,rxRate/txRate 入 0(占位避免锯齿状)。
  const readMetrics = useCallback<DrawerReadTask>(async (signal, current) => {
    if (!branchId) return;
    setMetricsState(s => s.status === 'idle' ? { status: 'loading' } : s);
    const requestForBranch: string = branchId;
    try {
      const raw = await apiRequest<unknown>(
        `/api/branches/${encodeURIComponent(branchId)}/metrics`, { signal },
      );
      // 切分支后旧请求可能才 resolve,直接丢弃避免污染新分支 ring buffer
      if (!current() || branchIdRef.current !== requestForBranch) return;
      setMetricsSessionBranchId(requestForBranch);
      if (
        !raw ||
        typeof raw !== 'object' ||
        !('services' in raw) ||
        !Array.isArray((raw as { services: unknown }).services)
      ) {
        // 同样不向用户抛内部端点路径（Codex P1）。
        setMetricsState({ status: 'error', message: '当前 CDS 版本没有实时指标接口，更新 CDS 后即可显示。' });
        return;
      }
      const data = raw as MetricsResponse;
      setMetricsState({ status: 'ok', data });
      setLastGoodMetrics(data);

      /*
       * 这里**不再**往图的数组尾巴上追加实时点（2026-09-02 修）。
       *
       * 病象：X 轴在说谎，而且抽屉开得越久越离谱——恰好就是真人验收时的姿势。
       * 病根：铺底用的是服务端的桶（自适应后每桶约 67 秒），而这里每 5 秒 append
       * 一个点；图按数组下标等距画，于是抽屉开 5 分钟后，右边 60 个点占了 69% 的
       * 宽度却只代表 5 分钟，左边 27 个点占 31% 却代表 30 分钟，横跨全宽差七倍。
       * 这和最初那片锯齿是同一类病（图的几何与数据的时间对不上），只是藏在实时
       * 更新这条路上。
       *
       * 现在职责分开：**图只认服务端统一分桶的 series**（一条轴一个口径），
       * **数字认这里的实时快照**。这一趟请求仍然有用——它顺带把 5 秒一帧写进
       * 服务端历史，也提供图例里的「当前值」。
       */
      const liveMap: Record<string, ContainerStatsResponse> = {};
      for (const svc of data.services) {
        if (svc.stats) liveMap[svc.profileId] = svc.stats;
      }
      lastMetricsTsRef.current = data.ts;
      lastMetricsByServiceRef.current = liveMap;
      setLiveStats(liveMap);
    } catch (err) {
      // 同样保护:切分支后旧请求 reject 不要写到新 state
      if (!current() || branchIdRef.current !== requestForBranch) return;
      setMetricsSessionBranchId(requestForBranch);
      if (err instanceof ApiError && [401, 403, 404].includes(err.status)) {
        setLastGoodMetrics(null);
        setLiveStats({});
      }
      setMetricsState({ status: 'error', message: describeMetricsFailure(err, '实时指标') });
    }
  }, [branchId, scope]);

  /*
   * 图的唯一数据源：服务端分桶的 series（2026-09-02 起）。
   *
   * 以前是「打开时铺一次底，之后前端每 5 秒往数组尾巴 append」——两种时间粒度
   * 混在同一个按下标等距绘制的数组里，X 轴就开始说谎（详见 loadMetrics 里的注释）。
   * 现在整条数组每次都由服务端重算，一条轴只有一个口径；这个端点是纯内存的，
   * 5 秒一拉不心疼，而且返回值只在新桶落成时才变，图因此是「按桶推进」而不是
   * 每 5 秒抖一下。
   */
  const HISTORY_WINDOW_MINUTES = 30;
  const loadSeries = useCallback<DrawerReadTask>(async (signal, current) => {
    if (!branchId) return;
    const requestForBranch = branchId;
    const ticket = seriesGateRef.current.begin();
    try {
      const data = await apiRequest<{
        groupSeconds?: number;
        after?: number;
        before?: number;
        services?: Array<{ profileId: string; points?: Array<{ cpuPercent: number | null; memUsedBytes: number | null; rxRate: number | null; txRate: number | null }> }>;
      }>(`/api/branches/${encodeURIComponent(requestForBranch)}/metrics/series?after=-${HISTORY_WINDOW_MINUTES * 60}&points=120`, { signal });
      if (!current() || branchIdRef.current !== requestForBranch) return;
      // 换过会话、或比已贴上去的更旧 → 丢弃；慢但仍是最新的照常采用。
      if (!seriesGateRef.current.accept(ticket)) return;
      setMetricsSessionBranchId(requestForBranch);
      setSeriesMeta(
        typeof data?.groupSeconds === 'number' && typeof data?.after === 'number' && typeof data?.before === 'number'
          ? { groupSeconds: data.groupSeconds, after: data.after, before: data.before }
          : null,
      );
      const next: Record<string, MetricSeries> = {};
      for (const svc of data?.services ?? []) {
        if (svc.points && svc.points.length > 0) next[svc.profileId] = seedMetricSeries(svc.points);
      }
      /*
       * 无条件整体替换。
       *
       * 「非空才替换」是「铺底不覆盖已追加点」那套逻辑的遗留，现在已经没有前端追加了。
       * 留着它有害：loadSeries 成功返回空（服务全删了 / 历史过期了）本身就是事实，
       * 跳过 setState 会让上一次的曲线一直挂在屏幕上冒充当前数据（Codex P2）。
       * 合并同样不行——不同批次的桶混进同一个数组就是时间轴说谎的老病根。
       */
      setMetricSeries(next);
      setSeriesError(null);
    } catch (err) {
      if (!current() || branchIdRef.current !== requestForBranch) return;
      // 同上：旧请求的失败不该抹掉新请求刚拿回来的曲线。
      if (!seriesGateRef.current.accept(ticket)) return;
      setMetricsSessionBranchId(requestForBranch);
      // 老版本 CDS 没有这个端点也走这里——照样要说出来，否则骨架屏会一直
      // 承诺一条永远不会出现的曲线。面板拿到它就改画「只有实时数字」那一档。
      if (err instanceof ApiError && [401, 403, 404].includes(err.status)) {
        setMetricSeries({});
        setSeriesMeta(null);
      }
      setSeriesError(describeMetricsFailure(err, '指标历史'));
    }
  }, [branchId, scope]);

  const pollOverview = open && branchId && activeTab === 'overview';
  useDrawerPolling(pollOverview ? loadSeries : null, 5_000);
  const loadMetrics = useDrawerPolling(pollOverview ? readMetrics : null, 5_000);

  // Phase C — Settings tab actions(2026-05-04)
  // 直接 reuse 现有 endpoints,不引入新 backend 路径。delete 成功后自动关抽屉,
  // 其它操作完成后重新拉一次 branch 详情(让"运行中"状态及时更新)。
  const runBranchAction = useCallback(async (
    action: 'deploy' | 'restart' | 'pull' | 'stop' | 'reset' | 'delete',
    label: string,
    extra?: { dbs?: BranchDbChoice[] },
  ): Promise<void> => {
    if (!branchId) return;
    const actionBranchId = branchId;
    setActionBusy({ branchId: actionBranchId, action });
    try {
      const path = `/api/branches/${encodeURIComponent(branchId)}` + (
        action === 'delete' ? '' : `/${action}`
      );
      const method = action === 'delete' ? 'DELETE' : 'POST';
      // 删分支带上派生库的去向（收敛 3）：默认保留，勾选丢弃的走后端门禁
      await apiRequest(path, extra?.dbs ? { method, body: { dbs: extra.dbs.map((d) => ({ entryId: d.entryId, dbName: d.dbName, action: d.action, ...(d.confirmDbName ? { confirmDbName: d.confirmDbName } : {}) })) } } : { method });
      // 原地 restart 与 stop 均不会按新环境变量、数据库隔离或容器命令/端口重建容器，
      // 因此仅在整分支重新部署（deploy）后清除待重部署配置提醒（Codex P2 / Bugbot High）。
      if (action === 'deploy') {
        setPendingConfigRestart(null);
      }
      onToast?.(`${label} 已提交`);
      onActionComplete?.(action);
      if (action === 'delete') {
        onClose();
      } else {
        // 立刻重拉详情(deploy/pull 是异步的,状态会变成 building/pulling)
        void load();
      }
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      onToast?.(`${label} 失败:${message}`);
    } finally {
      setActionBusy((current) => (
        current?.branchId === actionBranchId && current.action === action ? null : current
      ));
    }
  }, [branchId, onToast, onActionComplete, onClose, load]);

  const deployVersion = useCallback(async (version: DeploymentVersionSummary, rollback: boolean): Promise<void> => {
    if (!branchId || !canManageConsole || error || versions.error || versionBusyId) return;
    setVersionBusyId(version.id);
    try {
      const response = await apiRequest<{ runId?: string }>(
        rollback
          ? `/api/branches/${encodeURIComponent(branchId)}/rollback`
          : `/api/deployment-versions/${encodeURIComponent(version.id)}/deploy`,
        {
          method: 'POST',
          body: rollback ? { versionId: version.id } : { branchId },
        },
      );
      setPendingConfigRestart(null);
      onToast?.(`${rollback ? '版本回滚' : '版本重新部署'}已提交${response.runId ? `，runId: ${response.runId}` : ''}`);
      await load();
      onActionComplete?.('deploy');
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      onToast?.(`${rollback ? '版本回滚' : '版本重新部署'}失败:${message}`);
    } finally {
      setVersionBusyId(null);
    }
  }, [branchId, canManageConsole, error, versions.error, versionBusyId, load, onActionComplete, onToast]);

  const setProfileDeployMode = useCallback(async (profile: ProfileRow, mode: string): Promise<void> => {
    if (!canManageConsole || !branchId) return;
    setModeSavingProfileId(profile.profileId);
    try {
      const next: BuildProfileOverride = { ...(profile.override || {}) };
      next.activeDeployMode = mode;
      const compacted = compactProfileOverride(next);
      if (!hasProfileOverrideFields(compacted)) {
        await apiRequest(`/api/branches/${encodeURIComponent(branchId)}/profile-overrides/${encodeURIComponent(profile.profileId)}`, {
          method: 'DELETE',
        });
      } else {
        await apiRequest(`/api/branches/${encodeURIComponent(branchId)}/profile-overrides/${encodeURIComponent(profile.profileId)}`, {
          method: 'PUT',
          body: compacted,
        });
      }
      onToast?.('已切换本分支运行模式，正在重新部署本分支');
      await apiRequest(`/api/branches/${encodeURIComponent(branchId)}/deploy`, {
        method: 'POST',
      });
      setPendingConfigRestart(null);
      await load();
      onActionComplete?.('deploy');
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      onToast?.(`切换运行模式或重新部署失败:${message}`);
    } finally {
      setModeSavingProfileId(null);
    }
  }, [branchId, canManageConsole, load, onActionComplete, onToast]);

  // 波1 W1c:按分支切换数据库隔离档位(dbScope)。与部署模式不同,**只保存不自动重部署**——
  // 切库是重操作(应用重启后连到另一个 database),用户应自己决定重部署时机(最小惊讶)。
  const setProfileDbScope = useCallback(async (profile: ProfileRow, scope: '' | 'shared' | 'per-branch'): Promise<void> => {
    if (!canManageConsole || !branchId) return;
    setModeSavingProfileId(profile.profileId);
    try {
      const next: BuildProfileOverride = { ...(profile.override || {}) };
      if (scope === '') delete next.dbScope;
      else next.dbScope = scope;
      const compacted = compactProfileOverride(next);
      if (!hasProfileOverrideFields(compacted)) {
        await apiRequest(`/api/branches/${encodeURIComponent(branchId)}/profile-overrides/${encodeURIComponent(profile.profileId)}`, {
          method: 'DELETE',
        });
      } else {
        await apiRequest(`/api/branches/${encodeURIComponent(branchId)}/profile-overrides/${encodeURIComponent(profile.profileId)}`, {
          method: 'PUT',
          body: compacted,
        });
      }
      onToast?.(scope === 'per-branch'
        ? '已切为分支独立库(DB 名加分支后缀),重新部署后生效'
        : scope === 'shared'
          ? '已切为共享库,重新部署后生效'
          : '已恢复继承项目配置,重新部署后生效');
      if (branch?.status === 'running') {
        setPendingConfigRestart('数据库隔离档位已更新，运行中容器需重新部署后切换至新数据库。');
      }
      await load();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      onToast?.(`切换数据库隔离失败:${message}`);
    } finally {
      setModeSavingProfileId(null);
    }
  }, [branchId, canManageConsole, load, onToast]);

  const loadServiceLogs = useCallback(async (profileId: string, options?: { silent?: boolean }) => {
    if (!branchId) return;
    const forBranch = branchId;
    const ticket = primaryLogGateRef.current.begin();
    setSelectedServiceId(profileId);
    if (!options?.silent) {
      setServiceLogs({ status: 'loading', profileId });
    }
    // 复制集成员容器日志（2026-07-25，debt #4 偿还）：选择键形如 `pid::memberId`
    const [pid, memberId] = profileId.split('::');
    try {
      const res = await apiRequest<{ logs: string }>(`/api/branches/${encodeURIComponent(forBranch)}/container-logs`, {
        method: 'POST',
        body: memberId ? { profileId: pid, memberId } : { profileId },
      });
      if (branchIdRef.current !== forBranch || !primaryLogGateRef.current.accept(ticket)) return;
      const nextLogs = res.logs || '';
      setServiceLogs((cur) => (
        cur.status === 'ok' && cur.profileId === profileId && cur.logs === nextLogs
          ? cur
          : { status: 'ok', profileId, logs: nextLogs }
      ));
    } catch (err) {
      if (branchIdRef.current !== forBranch || !primaryLogGateRef.current.accept(ticket)) return;
      if (options?.silent) return;
      const message = err instanceof ApiError ? err.message : String(err);
      setServiceLogs({ status: 'error', profileId, message });
    }
  }, [branchId]);

  const loadSecondaryServiceLogs = useCallback(async (profileId: string, options?: { silent?: boolean }) => {
    if (!branchId) return;
    const forBranch = branchId;
    const ticket = secondaryLogGateRef.current.begin();
    setSecondaryLogServiceId(profileId);
    if (!options?.silent) {
      setSecondaryServiceLogs({ status: 'loading', profileId });
    }
    const [pid, memberId] = profileId.split('::');
    try {
      const res = await apiRequest<{ logs: string }>(`/api/branches/${encodeURIComponent(forBranch)}/container-logs`, {
        method: 'POST',
        body: memberId ? { profileId: pid, memberId } : { profileId },
      });
      if (branchIdRef.current !== forBranch || !secondaryLogGateRef.current.accept(ticket)) return;
      const nextLogs = res.logs || '';
      setSecondaryServiceLogs((cur) => (
        cur.status === 'ok' && cur.profileId === profileId && cur.logs === nextLogs
          ? cur
          : { status: 'ok', profileId, logs: nextLogs }
      ));
    } catch (err) {
      if (branchIdRef.current !== forBranch || !secondaryLogGateRef.current.accept(ticket)) return;
      if (options?.silent) return;
      const message = err instanceof ApiError ? err.message : String(err);
      setSecondaryServiceLogs({ status: 'error', profileId, message });
    }
  }, [branchId]);

  useEffect(() => {
    if (!open || !branchId || activeTab !== 'logs' || logsMode !== 'container' || !logLiveTail) return;
    const primaryTarget = selectedServiceId || activePrimaryLogIdRef.current;
    if (!primaryTarget) return;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const curPrimary = selectedServiceId || activePrimaryLogIdRef.current;
      if (curPrimary) void loadServiceLogs(curPrimary, { silent: true });
      const curSecondary = secondaryLogServiceId || activeSecondaryLogIdRef.current;
      if (splitLogsOpen && curSecondary) {
        void loadSecondaryServiceLogs(curSecondary, { silent: true });
      }
    }, 3000);
    return () => window.clearInterval(timer);
  }, [
    activeTab,
    branchId,
    loadSecondaryServiceLogs,
    loadServiceLogs,
    logLiveTail,
    logsMode,
    open,
    secondaryLogServiceId,
    selectedServiceId,
    splitLogsOpen,
  ]);

  const refreshVisibleContainerLogsForProfile = useCallback((forBranch: string, targetPid: string) => {
    if (branchIdRef.current !== forBranch) return;
    if (activePrimaryLogIdRef.current === targetPid) {
      void loadServiceLogs(targetPid);
    }
    if (splitLogsOpenRef.current && activeSecondaryLogIdRef.current === targetPid) {
      void loadSecondaryServiceLogs(targetPid);
    }
  }, [loadSecondaryServiceLogs, loadServiceLogs]);

  const clearQueuedRunTimers = useCallback(() => {
    for (const timer of queuedRunTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    queuedRunTimersRef.current.clear();
    queuedRunWatchTokensRef.current.clear();
  }, []);

  useEffect(() => {
    if (!open) {
      clearQueuedRunTimers();
      pendingQueuedLogRefreshesRef.current.clear();
      completedWhileAwayLogsRef.current.clear();
    }
    return () => { clearQueuedRunTimers(); };
  }, [clearQueuedRunTimers, open]);

  const watchAcceptedDeploymentRunForLogRefresh = useCallback((forBranch: string, targetPid: string, runId: string) => {
    const busyKey = `${forBranch}::${targetPid}`;
    const prevTimer = queuedRunTimersRef.current.get(busyKey);
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
      queuedRunTimersRef.current.delete(busyKey);
    }
    const token = ++queuedRunWatchSeqRef.current;
    queuedRunWatchTokensRef.current.set(busyKey, token);
    let attempts = 0;
    const poll = async (): Promise<void> => {
      if (!openRef.current || queuedRunWatchTokensRef.current.get(busyKey) !== token) return;
      queuedRunTimersRef.current.delete(busyKey);
      attempts += 1;
      try {
        const res = await apiRequest<{ run?: { status?: string } }>(`/api/deployment-runs/${encodeURIComponent(runId)}`);
        if (!openRef.current || queuedRunWatchTokensRef.current.get(busyKey) !== token) return;
        const status = res.run?.status;
        if (status === 'running' || status === 'failed' || status === 'cancelled') {
          queuedRunWatchTokensRef.current.delete(busyKey);
          if (branchIdRef.current === forBranch) {
            await load();
            if (openRef.current && branchIdRef.current === forBranch) {
              refreshVisibleContainerLogsForProfile(forBranch, targetPid);
            }
          } else {
            completedWhileAwayLogsRef.current.add(busyKey);
          }
          return;
        }
      } catch {
        if (!openRef.current || queuedRunWatchTokensRef.current.get(busyKey) !== token) return;
      }
      if (attempts < 120 && openRef.current && queuedRunWatchTokensRef.current.get(busyKey) === token) {
        const timer = window.setTimeout(() => { void poll(); }, 2500);
        queuedRunTimersRef.current.set(busyKey, timer);
      } else {
        queuedRunWatchTokensRef.current.delete(busyKey);
      }
    };
    const initialTimer = window.setTimeout(() => { void poll(); }, 2000);
    queuedRunTimersRef.current.set(busyKey, initialTimer);
  }, [load, refreshVisibleContainerLogsForProfile]);

  const redeploySingleContainer = useCallback(async (profileId: string) => {
    if (!canManageConsole || !branchId || !profileId) return;
    const forBranch = branchId;
    const busyKey = `${forBranch}::${profileId}`;
    if (singleRedeployInFlightRef.current.has(busyKey)) return;
    singleRedeployInFlightRef.current.add(busyKey);
    setSingleRedeployBusy((cur) => ({ ...cur, [busyKey]: true }));
    const sseEvents: Array<{ event: string; data: unknown }> = [];
    try {
      await postSse(
        `/api/branches/${encodeURIComponent(forBranch)}/deploy/${encodeURIComponent(profileId)}`,
        {},
        (event, data) => { sseEvents.push({ event, data }); },
      );
      const outcome = resolveSingleServiceSseOutcome(sseEvents, profileId);
      if (!outcome.ok) {
        if (branchIdRef.current === forBranch) onToast?.(outcome.message);
        await load();
        refreshVisibleContainerLogsForProfile(forBranch, profileId);
      } else if (outcome.acceptedStatus) {
        const completePayload = [...sseEvents].reverse().find((e) => e.event === 'complete')?.data as { deploymentRunId?: unknown } | undefined;
        const acceptedRunId = typeof completePayload?.deploymentRunId === 'string' && completePayload.deploymentRunId.trim()
          ? completePayload.deploymentRunId.trim()
          : null;
        if (acceptedRunId) {
          watchAcceptedDeploymentRunForLogRefresh(forBranch, profileId, acceptedRunId);
        } else {
          const alreadyDeploying =
            outcome.acceptedStatus === 'joined'
            || branchStatusRef.current === 'building'
            || branchStatusRef.current === 'starting'
            || branchStatusRef.current === 'restarting';
          pendingQueuedLogRefreshesRef.current.set(busyKey, { sawActiveDeploy: alreadyDeploying });
          setQueuedFallbackTick((n) => n + 1);
        }
        if (branchIdRef.current === forBranch) {
          onToast?.(
            outcome.acceptedStatus === 'joined'
              ? `同一提交的部署已在进行中，${profileId} 重部署已并入在途部署，完成后自动刷新日志`
              : `${profileId} 重部署请求已合并入队列，待该部署完成后自动刷新日志`,
          );
        }
        await load();
      } else {
        if (branchIdRef.current === forBranch) onToast?.(`容器 ${profileId} 已重新部署`);
        await load();
        refreshVisibleContainerLogsForProfile(forBranch, profileId);
      }
    } catch (err) {
      if (branchIdRef.current !== forBranch) return;
      onToast?.(`重部署 ${profileId} 失败：${err instanceof ApiError ? err.message : String(err)}`);
    } finally {
      singleRedeployInFlightRef.current.delete(busyKey);
      setSingleRedeployBusy((cur) => {
        if (!cur[busyKey]) return cur;
        const next = { ...cur };
        delete next[busyKey];
        return next;
      });
    }
  }, [branchId, canManageConsole, load, onToast, refreshVisibleContainerLogsForProfile, watchAcceptedDeploymentRunForLogRefresh]);

  const refreshCurrentPanel = useCallback(async () => {
    if (!branchId || headerRefreshing) return;
    setHeaderRefreshing(true);
    try {
      const facts = load();
      if (activeTab === 'logs') {
        if (logsMode === 'system') {
          await loadSystemLogs();
        } else if (canManageConsole && logsMode === 'webhook') {
          await loadTriggerLogs();
        } else if (logsMode === 'container') {
          if (selectedServiceId) await loadServiceLogs(selectedServiceId);
          const secondaryTarget = secondaryLogServiceId || activeSecondaryLogIdRef.current;
          if (splitLogsOpen && secondaryTarget) await loadSecondaryServiceLogs(secondaryTarget);
        }
      } else if (activeTab === 'config') {
        await loadEnv();
      } else if (activeTab === 'overview') {
        await loadMetrics();
      }
      await facts;
      onToast?.('已刷新当前分支面板');
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      onToast?.(`刷新失败:${message}`);
    } finally {
      setHeaderRefreshing(false);
    }
  }, [
    activeTab,
    branchId,
    canManageConsole,
    headerRefreshing,
    load,
    loadEnv,
    loadMetrics,
    loadSecondaryServiceLogs,
    loadServiceLogs,
    loadSystemLogs,
    loadTriggerLogs,
    logsMode,
    onToast,
    secondaryLogServiceId,
    selectedServiceId,
    splitLogsOpen,
  ]);

  const visibleDeployments = useMemo(() => {
    const scoped = deployments.filter((item) => item.branchId === branchId);
    return scoped.sort((left, right) => right.startedAt - left.startedAt);
  }, [branchId, deployments]);

  // ── 总览面板的派生数据 ───────────────────────────────────────────────
  // 入口：主入口 + cds.web-entry-* 声明的页面，主入口置顶。readiness/health 探针
  // 不是用户入口，不进这个列表。
  const overviewEntries = useMemo(() => ([
    ...(primaryEntryUrl
      ? [{ name: primaryEntry?.name || '主应用入口', url: primaryEntryUrl, subdomain: primaryEntry?.subdomain, primary: true }]
      : []),
    ...[...webEntries]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => ({ name: entry.name, url: entry.url, subdomain: entry.subdomain, primary: false })),
  ]), [primaryEntry, primaryEntryUrl, webEntries]);

  const overviewReplicaSummary = useMemo(() => {
    const sets = Object.values(branch?.replicaSets ?? {}).filter((rs) => rs?.enabled);
    const members = sets.reduce((n, rs) => n + (rs.members?.length ?? 0), 0);
    if (members === 0) return '未启用 · 单副本';
    const bad = sets.some((rs) => (rs.members ?? []).some((m) => m.status === 'error'));
    return `${members} 副本${bad ? ' · 有异常' : ' · 入口按权重分流'}`;
  }, [branch?.replicaSets]);

  const overviewInfraSummary = useMemo(() => (
    infra.pending ? '读取中' : infra.error ? '尚未确认' : infraServices.length === 0 ? '无' : infraServices.map((svc) => svc.name).join(' · ')
  ), [infraServices, infra.pending, infra.error]);

  const combinedDeployments = useMemo<BranchDeploymentItem[]>(() => {
    if (!branchId) return visibleDeployments;
    const legacy = logs
      .slice()
      .reverse()
      .slice(0, 6)
      .map((log) => legacyLogToDeploymentItem(log, branchId));
    /*
     * 两个来源会重复：一次部署结束后，BranchListPage 的 actions 里仍留着它的完成态，
     * 而 /branches/:id/logs 里也已经落了同一次部署的持久记录（Codex P2，核对属实）。
     * 直接拼起来，最近那次部署会在柱状图里出现两根柱子，把中位线、成功率、趋势
     * 一起带偏——而且只偏最近这一次，看起来像是「刚才那次特别慢/特别快」。
     *
     * 按「操作类型 + 起始时刻」去重：同一次部署的两份记录，kind 相同、startedAt 同源，
     * 差别只在一个还带着实时进度。留先出现的那条（visibleDeployments 在前，它带实时
     * 状态，正在跑的那次要靠它更新）。允许几秒误差——两边的时间戳来自同一个事件，
     * 但序列化路径不同，不做精确相等。
     */
    const START_TOLERANCE_MS = 3_000;
    const all: BranchDeploymentItem[] = [];
    for (const item of [...visibleDeployments, ...legacy]) {
      const dup = all.some((kept) => sameOperationKind(kept.kind, item.kind)
        && Math.abs(kept.startedAt - item.startedAt) <= START_TOLERANCE_MS);
      if (!dup) all.push(item);
    }
    const sorted = all.sort((left, right) => right.startedAt - left.startedAt);
    return sorted.map((item, index) => {
      if (!item.runtimeStartedAt) return item;
      const newer = index > 0 ? sorted[index - 1] : null;
      const stoppedAt = branch?.lastStoppedAt ? new Date(branch.lastStoppedAt).getTime() : undefined;
      const runtimeEndedAt = newer?.startedAt && newer.startedAt > item.runtimeStartedAt
        ? newer.startedAt
        : stoppedAt && stoppedAt > item.runtimeStartedAt
          ? stoppedAt
          : undefined;
      return runtimeEndedAt ? { ...item, runtimeEndedAt } : item;
    });
  }, [branch?.lastStoppedAt, branchId, visibleDeployments, logs]);

  /**
   * 部署柱状图的数据源是 `combinedDeployments`，**不是 `visibleDeployments`**。
   *
   * 2026-09-02（Codex P2，核对属实）：`visibleDeployments` 来自 `deployments` prop，
   * 而那个 prop 在 BranchListPage 里是 `Object.entries(actions)` 摊平来的——`actions`
   * 按分支 id 作键，**一个分支最多一条**（本次操作的实时状态）。按当前分支一过滤就
   * 只剩 0-1 条，而柱状图要 3 条才画。也就是说这张卡从落地那天起就没渲染出来过，
   * 编译过、测试绿、通读也看不出来（形状 2：建了一半）。
   *
   * `combinedDeployments` 把抽屉打开时 `load()` 拉回来的操作日志并了进来，才是真正
   * 有历史的那一份。它定义在下面，所以这个 memo 也挪到了它之后。
   *
   * 仍然只认「构建类」记录：restart / stop / favorite 的耗时跟构建不可比，混进同一张图
   * 会把中位线拉歪。
   */
  const overviewDeployments = useMemo<OverviewDeployment[]>(() => combinedDeployments
    .filter((d) => d.kind === 'deploy' || d.kind === 'preview' || d.kind === 'rebuild')
    .map((d) => ({
      key: d.key,
      kind: d.kind,
      status: d.status,
      commitSha: d.commitSha,
      startedAt: d.startedAt,
      finishedAt: d.finishedAt,
    })), [combinedDeployments]);

  const latestDeployDurationMs = useMemo(() => {
    const latest = overviewDeployments.find((d) => d.finishedAt && d.finishedAt > d.startedAt);
    return latest?.finishedAt ? latest.finishedAt - latest.startedAt : undefined;
  }, [overviewDeployments]);

  const activeDeployment = useMemo(
    () => pickActiveDeployment(combinedDeployments, now),
    [combinedDeployments, now],
  );

  const historyDeployments = useMemo<BranchDeploymentItem[]>(() => {
    if (!activeDeployment) return combinedDeployments;
    return combinedDeployments.filter((item) => item.key !== activeDeployment.key);
  }, [activeDeployment, combinedDeployments]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const activeDialog = document.activeElement instanceof Element ? document.activeElement.closest('[role="dialog"]') : null;
      if (activeDialog && activeDialog !== drawerPanel.current?.closest('[role="dialog"]')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previousOverflow;
    };
  }, [open, onClose]);

  const services = branch ? Object.values(branch.services || {}) : [];
  const resourceProfiles = useMemo<BranchResourceProfileInput[]>(() => (
    profileState.status === 'ok'
      ? profileState.profiles.map((profile) => ({
        id: profile.profileId,
        name: profile.profileName,
        dockerImage: profile.effective?.dockerImage,
        command: profile.effective?.command,
        containerPort: profile.effective?.containerPort,
        pathPrefixes: profile.effective?.pathPrefixes,
        dependsOn: profile.effective?.dependsOn,
      }))
      : []
  ), [profileState]);
  const resources = useMemo<BranchResource[]>(() => {
    if (!branch || !showingResources || inventory.pending) return [];
    if (resourceSnapshot.length > 0) return resourceSnapshot;
    if (branch.resources && branch.resources.length > 0) return branch.resources;
    return buildBranchResources({
      branchId: branch.id,
      branchName: branch.branch,
      services: branch.services || {},
      profiles: resourceProfiles,
      infraServices,
      previewUrl: canOpenPreview ? previewUrl : '',
    });
  }, [branch, canOpenPreview, infraServices, previewUrl, resourceProfiles, resourceSnapshot, showingResources, inventory.pending]);
  const defaultResource = resources.find((resource) => resource.kind !== 'app') || resources[0] || null;
  const selectedResource = (selectedResourceId ? resources.find((resource) => resource.id === selectedResourceId) : null) || defaultResource;
  // 复制集副本日志目标（2026-07-26 用户反馈「副本日志看不了 / 分不清」修复）：
  // 副本选择键形如 `pid::memberId`，在 services 里永远匹配不到——旧代码兜底到
  // services[0]，面板身份校验（state.profileId === service.profileId）失败后直接
  // 显示「暂无容器日志」——副本日志加载成功却永远看不见。现在副本合成一个
  // 「服务形状」的展示对象（身份键 = 复合键），面板/复制按钮同一链路直出。
  const memberLogTargets = useMemo(() =>
    Object.entries((branch?.replicaSets as Record<string, { enabled?: boolean; members?: Array<{ id: string; status?: string; hostPort?: number; containerName?: string }> }> | undefined) ?? {})
      .flatMap(([pid, rs]) => (rs?.enabled ? rs.members ?? [] : []).map((m) => ({ key: `${pid}::${m.id}`, pid, member: m }))),
  [branch?.replicaSets]);
  const selectedMemberTarget = memberLogTargets.find((t) => t.key === selectedServiceId) || null;
  const selectedService = selectedMemberTarget
    ? null
    : services.find((svc) => svc.profileId === selectedServiceId) || services[0] || null;
  const selectedLogService: ServiceState | null = selectedMemberTarget
    ? {
        profileId: selectedMemberTarget.key,
        containerName: selectedMemberTarget.member.containerName || `cds-${branch?.id ?? ''}-${selectedMemberTarget.pid}-${selectedMemberTarget.member.id}`,
        hostPort: selectedMemberTarget.member.hostPort ?? 0,
        status: selectedMemberTarget.member.status === 'running' ? 'running'
          : selectedMemberTarget.member.status === 'error' ? 'error' : 'starting',
      }
    : selectedService;
  // 复制集化（含成员）的服务集合：资源卡加特殊标识（design.cds.replica-set）
  const replicaProfileIds = useMemo(() => {
    const set = new Set<string>();
    for (const [profileId, replicaSet] of Object.entries(branch?.replicaSets ?? {})) {
      if (replicaSet?.enabled && (replicaSet.members?.length ?? 0) > 0) set.add(profileId);
    }
    return set;
  }, [branch?.replicaSets]);
  // 芯片级复制集信息：成员数 + 是否有启动中的成员（光环动画依据）
  const replicaChipInfo = useMemo(() => {
    const map: Record<string, { members: number; provisioning: boolean }> = {};
    for (const [profileId, replicaSet] of Object.entries(branch?.replicaSets ?? {})) {
      if (!replicaSet?.enabled) continue;
      map[profileId] = {
        members: replicaSet.members?.length ?? 0,
        provisioning: (replicaSet.members ?? []).some((m) => m.status === 'provisioning'),
      };
    }
    return map;
  }, [branch?.replicaSets]);
  // Railway 式「+ N 副本」：当前版本同版本实例，权重自动均分（design.cds.replica-set MVP-3）
  // 芯片快捷加副本也走执行计划（与复制集页签「草稿-保存」同一模型：有执行记录、
  // 失败可见、CDS 重启有启动收敛兜底——不许存在绕过计划的隐形执行通道）
  const quickAddReplicas = useCallback(async (profileId: string, count: number) => {
    if (!canManageConsole || !branchId) return;
    try {
      await apiRequest(`/api/branches/${encodeURIComponent(branchId)}/replica-plans`, {
        method: 'POST',
        body: {
          onFailure: 'stop',
          // 芯片快捷加副本是单容器操作 → 容器级模式；分支若已钉在项目级会被后端 409 拦下（二选一）
          mode: 'container',
          steps: Array.from({ length: count }, () => ({ kind: 'add-replica', profileId })),
        },
      });
      onToast?.(`已保存执行计划：${profileId} 新增 ${count} 个副本，进度见「部署 → 复制集」`);
      void load();
    } catch (err) {
      onToast?.(err instanceof ApiError ? err.message : String(err));
    }
  }, [branchId, canManageConsole, load, onToast]);
  // 数据库保护罩（design.cds.replica-set 波4）：锁按钮一键克隆隔离副本，
  // 克隆期间芯片环绕动画，轮询进度直到 done/error（禁止空白等待）。
  const [dbGuardBusy, setDbGuardBusy] = useState<Record<string, boolean>>({});
  const startDbGuard = useCallback(async (infraId: string) => {
    if (!canManageConsole || !branchId) return;
    try {
      await apiRequest(`/api/branches/${encodeURIComponent(branchId)}/db-guard`, {
        method: 'POST',
        body: { infraId },
      });
      setDbGuardBusy((prev) => ({ ...prev, [infraId]: true }));
      onToast?.('保护罩启动：正在整库克隆隔离副本…');
      const poll = async (): Promise<void> => {
        try {
          const res = await apiRequest<{ run: { stage: string; detail: string; dbName?: string } | null }>(
            `/api/branches/${encodeURIComponent(branchId)}/db-guard/${encodeURIComponent(infraId)}`,
          );
          if (res.run?.stage === 'done') {
            setDbGuardBusy((prev) => ({ ...prev, [infraId]: false }));
            onToast?.(res.run.detail || `隔离副本 ${res.run.dbName} 已就绪，见「部署 → 复制集」数据快照`);
            return;
          }
          if (res.run?.stage === 'error') {
            setDbGuardBusy((prev) => ({ ...prev, [infraId]: false }));
            onToast?.(`保护罩失败：${res.run.detail}`);
            return;
          }
          setTimeout(() => { void poll(); }, 3000);
        } catch {
          setDbGuardBusy((prev) => ({ ...prev, [infraId]: false }));
        }
      };
      setTimeout(() => { void poll(); }, 3000);
    } catch (err) {
      onToast?.(err instanceof ApiError ? err.message : String(err));
    }
  }, [branchId, canManageConsole, onToast]);

  useEffect(() => {
    if (!open || activeTab !== 'services') return;
    if (!initialResourceId || !selectedResource || selectedResource.id !== initialResourceId || selectedResource.source !== 'app') return;
    const raw = selectedResource.raw as ServiceState;
    if (!raw.profileId || serviceLogs.profileId === raw.profileId) return;
    void loadServiceLogs(raw.profileId);
  }, [activeTab, initialResourceId, loadServiceLogs, open, selectedResource?.id, selectedResource?.source, serviceLogs.profileId]);

  const fullPageHref = `/branch-panel/${encodeURIComponent(branchId || '')}?project=${encodeURIComponent(projectId)}`;
  const githubPrHref = branch?.githubRepoFullName && branch.githubPrNumber
    ? githubPullRequestUrl(branch.githubRepoFullName, branch.githubPrNumber)
    : '';
  const githubBranchHref = branch?.githubRepoFullName
    ? githubBranchTreeUrl(branch.githubRepoFullName, branch.branch)
    : '';
  const currentFailureReason = branch ? branchFailureReason(branch) : '';
  const copyFailurePrompt = useCallback(async () => {
    if (!branch) return;
    const text = buildLlmFailurePrompt(branch, currentFailureReason, failureDiag?.failedServices || []);
    try {
      await copyTextToClipboard(text);
      setCopiedFailurePrompt(true);
      window.setTimeout(() => setCopiedFailurePrompt(false), 1800);
    } catch {
      setCopiedFailurePrompt(false);
    }
  }, [branch, currentFailureReason, failureDiag]);
  const visibleActivityEvents = useMemo(() => {
    if (!branch) return [];
    return activityEvents
      .filter((event) => (
        event.type === 'web' &&
        (event.branchId === branch.id || (selectedService?.profileId && event.profileId === selectedService.profileId))
      ))
      .slice(-80)
      .reverse();
  }, [activityEvents, branch, selectedService?.profileId]);

  // Container logs are loaded only when a visible log surface needs them:
  // the active deployment card, container-log tab, service selector,
  // maximize, or refresh. Do not poll in the background.

  // 部署 tab 内联容器日志只在该 tab 可见时读取一次默认服务日志；
  // 不做后台轮询，也不在其它 tab 预取。
  const activeDeploymentPhases = useMemo(() => {
    if (!activeDeployment) return null;
    return deriveBranchPhases(
      activeDeployment.log,
      activeDeployment.status,
      currentFailureReason || activeDeployment.message,
    );
  }, [activeDeployment, currentFailureReason]);

  const failedPhaseKey: PhaseKey | null = useMemo(() => {
    return activeDeploymentPhases?.find((p) => p.status === 'error')?.key ?? null;
  }, [activeDeploymentPhases]);

  /**
   * 2026-05-14: 部署 tab 内联容器日志的多容器选择。null = 让自动逻辑挑（错误/运行中/启动中）。
   * 用户在 tab strip 上点击其他 service 后会写入这里，覆盖自动逻辑。
   */
  const [selectedDeploymentLogProfileId, setSelectedDeploymentLogProfileId] = useState<string | null>(null);
  const autoDeploymentLogProfileId = useMemo(() => {
    if (!services.length) return null;
    const errored = services.find((s) => s.status === 'error');
    const running = services.find((s) => s.status === 'running');
    const starting = services.find((s) => s.status === 'starting');
    return errored?.profileId || running?.profileId || starting?.profileId || services[0].profileId;
  }, [services]);
  const deploymentLogProfileId = useMemo(() => {
    // 用户选过 → 校验该 service 还在；不在了 fallback 自动选择。
    if (selectedDeploymentLogProfileId && services.some((s) => s.profileId === selectedDeploymentLogProfileId)) {
      return selectedDeploymentLogProfileId;
    }
    return autoDeploymentLogProfileId;
  }, [autoDeploymentLogProfileId, selectedDeploymentLogProfileId, services]);

  useEffect(() => {
    if (!open || activeTab !== 'deployments' || !activeDeployment || !deploymentLogProfileId) return;
    if (serviceLogs.profileId === deploymentLogProfileId && serviceLogs.status !== 'idle') return;
    void loadServiceLogs(deploymentLogProfileId);
  }, [
    activeDeployment,
    activeTab,
    deploymentLogProfileId,
    loadServiceLogs,
    open,
    serviceLogs.profileId,
    serviceLogs.status,
  ]);

  /**
   * 2026-05-14: 内联容器日志的 tab strip + 最大化控制。
   * 多于 1 个 service 时 PhaseTree 会渲染 tab 条。最大化 → 跳到 Logs tab 容器模式。
   */
  const inlineContainerLogControls = useMemo(() => {
    if (services.length === 0) return undefined;
    return {
      services: services.map((svc) => ({
        profileId: svc.profileId,
        status: svc.status,
        hostPort: svc.hostPort,
      })),
      selected: deploymentLogProfileId,
      onSelect: (profileId: string) => {
        setSelectedDeploymentLogProfileId(profileId);
        void loadServiceLogs(profileId);
      },
      onMaximize: () => {
        if (deploymentLogProfileId) {
          // 复用 openContainerLogs 的跳转逻辑
          setLogsMode('container');
          setActiveTab('logs');
          void loadServiceLogs(deploymentLogProfileId);
        }
      },
    };
  }, [deploymentLogProfileId, loadServiceLogs, services]);

  const containerLogsByPhase = useMemo<Partial<Record<PhaseKey, PhaseLogState>> | undefined>(() => {
    if (!activeDeployment) return undefined;
    if (!deploymentLogProfileId) return undefined;
    const diagnostic =
      failureDiag?.failedServices.find((item) => item.profileId === deploymentLogProfileId) ||
      failureDiag?.failedServices.find((item) => item.tailLines.length > 0);
    const state: PhaseLogState | null =
      serviceLogs.profileId === deploymentLogProfileId
        ? serviceLogs.status === 'ok'
          ? { status: 'ok', logs: serviceLogs.logs || '' }
          : serviceLogs.status === 'error'
            ? { status: 'error', message: serviceLogs.message }
            : { status: 'loading' }
        : diagnostic && diagnostic.tailLines.length > 0
          ? { status: 'ok', logs: diagnostic.tailLines.join('\n') }
          : null;
    if (!state) return undefined;
    const phaseKeys = new Set((activeDeploymentPhases || []).map((phase) => phase.key));
    const preferredPhase: PhaseKey = failedPhaseKey || 'deploy';
    const targetPhase: PhaseKey = phaseKeys.has(preferredPhase)
      ? preferredPhase
      : phaseKeys.has('deploy')
        ? 'deploy'
        : activeDeploymentPhases?.[0]?.key || 'deploy';
    return { [targetPhase]: state };
  }, [activeDeployment, activeDeploymentPhases, deploymentLogProfileId, failedPhaseKey, failureDiag, serviceLogs]);

  // 方案 A：构建日志是「某一次部署」的一次性记录——就地在部署页签内联展开，
  // 不再跳到日志页签（旧「日志·构建」模式已移除，消除双日志面板）
  const openBuildLogs = useCallback((selection?: BuildLogSelection) => {
    setSelectedBuildLog(selection || null);
    setActiveTab('deployments');
  }, []);

  const openDeploymentBuildLogs = useCallback((deployment: BranchDeploymentItem) => {
    openBuildLogs({
      title: `${deployment.branchName} / ${deploymentKindLabel(deployment.kind)}`,
      status: deployment.status,
      commitSha: deployment.commitSha,
      startedAt: deployment.startedAt,
      message: deployment.message,
      lines: deployment.log.length > 0 ? deployment.log : [deployment.lastStep || deployment.message],
    });
  }, [openBuildLogs]);

  const copyDeploymentDiagnosis = useCallback(async (deployment: BranchDeploymentItem) => {
    const lines = [
      `分支：${deployment.branchName || branch?.branch || ''}`,
      `状态：${deployment.status}`,
      deployment.commitSha ? `Commit：${deployment.commitSha.slice(0, 7)}` : '',
      deployment.message ? `摘要：${deployment.message}` : '',
      '',
      ...(deployment.log || []).slice(-40),
    ].filter(Boolean);
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
    } catch {
      // ignore — clipboard 可能在沙箱环境下不可用
    }
  }, [branch]);

  const secondaryLogService: ServiceState | null = useMemo(() => {
    const fallback = services.find((svc) => svc.profileId !== selectedService?.profileId) || services[0] || null;
    if (!secondaryLogServiceId) return fallback;
    return services.find((svc) => svc.profileId === secondaryLogServiceId) || fallback;
  }, [secondaryLogServiceId, selectedService?.profileId, services]);
  activePrimaryLogIdRef.current = selectedLogService?.profileId ?? null;
  activeSecondaryLogIdRef.current = secondaryLogService?.profileId ?? null;
  splitLogsOpenRef.current = splitLogsOpen;

  useEffect(() => {
    if (!branch?.id) return;
    const prefix = `${branch.id}::`;
    for (const key of Array.from(completedWhileAwayLogsRef.current)) {
      if (!key.startsWith(prefix)) continue;
      completedWhileAwayLogsRef.current.delete(key);
      const targetPid = key.slice(prefix.length);
      refreshVisibleContainerLogsForProfile(branch.id, targetPid);
    }
    const isDeployingNow = branch.status === 'building' || branch.status === 'starting' || branch.status === 'restarting';
    if (isDeployingNow) {
      for (const [key, entry] of pendingQueuedLogRefreshesRef.current.entries()) {
        if (key.startsWith(prefix)) entry.sawActiveDeploy = true;
      }
      return;
    }
    if (branch.status === 'stopping') return;
    for (const [key, entry] of Array.from(pendingQueuedLogRefreshesRef.current.entries())) {
      if (!entry.sawActiveDeploy || !key.startsWith(prefix)) continue;
      pendingQueuedLogRefreshesRef.current.delete(key);
      const targetPid = key.slice(prefix.length);
      refreshVisibleContainerLogsForProfile(branch.id, targetPid);
    }
  }, [branch?.id, branch?.status, queuedFallbackTick, refreshVisibleContainerLogsForProfile]);
  const effectiveWideDrawer = wideMode || (activeTab === 'logs' && logsMode === 'container' && splitLogsOpen && tempWideForSplit);
  useEffect(() => {
    onEffectiveWideChange?.(Boolean(open && branchId && effectiveWideDrawer));
  }, [branchId, effectiveWideDrawer, onEffectiveWideChange, open]);
  const handleToggleWideDrawer = useCallback(() => {
    if (effectiveWideDrawer) {
      setTempWideForSplit(false);
      if (wideMode) persistWideMode(false);
    } else {
      persistWideMode(true);
    }
  }, [effectiveWideDrawer, persistWideMode, wideMode]);

  const tabBadges = useMemo<Partial<Record<DrawerTab, DrawerTabBadge>>>(() => {
    const map: Partial<Record<DrawerTab, DrawerTabBadge>> = {};
    if (services.length > 0) {
      const errCount = services.filter((s) => s.status === 'error').length;
      const upCount = services.filter((s) => s.status === 'running').length;
      map.overview = errCount > 0
        ? { text: `${errCount} 异常`, tone: 'bad' }
        : { text: `${upCount}/${services.length}`, tone: upCount === services.length && branch?.status === 'running' ? 'ok' : 'neutral' };
    }
    const replicaMembers = Object.values(branch?.replicaSets ?? {})
      .filter((rs) => rs?.enabled)
      .reduce((sum, rs) => sum + (rs.members?.length ?? 0), 0);
    if (replicaMembers > 0) {
      map.run = { text: `+${replicaMembers} 副本`, tone: 'info' };
    } else if (services.length > 0) {
      map.run = { text: `${services.length}`, tone: 'neutral' };
    }
    if (activeDeployment && activeDeployment.status === 'running') {
      map.deployments = { text: '进行中', tone: 'info' };
    } else if (branch?.pinnedCommit) {
      map.deployments = { text: '已锁定', tone: 'warn' };
    } else if (branch?.runningCommitSha && branch?.targetCommitSha && branch.targetCommitSha !== branch.runningCommitSha) {
      map.deployments = { text: '待更新', tone: 'info' };
    }
    if (branch?.status === 'error' || services.some((s) => s.status === 'error')) {
      map.logs = { text: '异常', tone: 'bad' };
    }
    const isolatedDb = profileState.status === 'ok' && profileState.profiles.some(
      (p) => (p.override?.dbScope ?? p.effective?.dbScope ?? p.baseline?.dbScope) === 'per-branch',
    );
    if (isolatedDb) {
      map.services = { text: '独立库', tone: 'ok' };
    } else if (infraServices.length > 0) {
      map.services = { text: `${infraServices.length}`, tone: 'neutral' };
    }
    if (pendingConfigRestart && branch?.status === 'running') {
      map.config = { text: '待生效', tone: 'warn' };
    } else if (profileState.status === 'ok') {
      const ovCount = profileState.profiles.filter((p) => p.hasOverride || p.override).length;
      if (ovCount > 0) map.config = { text: `${ovCount} 覆写`, tone: 'neutral' };
    }
    return map;
  }, [
    activeDeployment,
    branch?.pinnedCommit,
    branch?.replicaSets,
    branch?.runningCommitSha,
    branch?.status,
    branch?.targetCommitSha,
    infraServices.length,
    pendingConfigRestart,
    profileState,
    services,
  ]);

  const openContainerLogs = useCallback((profileId?: string) => {
    // 复合键（副本）与普通服务键都接受：优先显式传入，其次保持当前选择
    const errored = services.find((svc) => svc.status === 'error')?.profileId;
    const target = profileId || selectedServiceId || errored || selectedService?.profileId;
    userPickedLogsModeRef.current = true;
    setLogsMode('container');
    setActiveTab('logs');
    if (target) {
      void loadServiceLogs(target);
    }
  }, [loadServiceLogs, selectedService?.profileId, selectedServiceId, services]);

  useEffect(() => {
    if (!open || activeTab !== 'logs') return;
    if (services.length === 0) return;
    if (logsMode !== 'container' && userPickedLogsModeRef.current) return;
    const selectedBasePid = selectedServiceId ? selectedServiceId.split('::')[0] : null;
    const validSelected =
      selectedServiceId && services.some((svc) => svc.profileId === selectedBasePid)
        ? selectedServiceId
        : null;
    const errored = services.find((svc) => svc.status === 'error')?.profileId;
    const target = validSelected || errored || services[0]?.profileId;
    if (!target) return;
    if (logsMode !== 'container') {
      setLogsMode('container');
    }
    if (serviceLogs.profileId !== target || serviceLogs.status === 'idle') {
      void loadServiceLogs(target);
    }
  }, [activeTab, loadServiceLogs, logsMode, open, selectedServiceId, serviceLogs.profileId, serviceLogs.status, services]);

  useEffect(() => {
    if (!open || activeTab !== 'logs' || logsMode !== 'container' || !splitLogsOpen || !secondaryLogService?.profileId) return;
    if (secondaryServiceLogs.profileId === secondaryLogService.profileId && secondaryServiceLogs.status !== 'idle') return;
    void loadSecondaryServiceLogs(secondaryLogService.profileId);
  }, [activeTab, loadSecondaryServiceLogs, logsMode, open, secondaryLogService?.profileId, secondaryServiceLogs.profileId, secondaryServiceLogs.status, splitLogsOpen]);

  const openFailureLogs = useCallback((profileId?: string) => {
    if (activeTab !== 'logs') {
      skipNextTabScrollResetRef.current = true;
    }
    setLogIssuesSeed((cur) => ({ nonce: cur.nonce + 1, enabled: true }));
    openContainerLogs(profileId);
    window.requestAnimationFrame(() => {
      logsSectionRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
  }, [activeTab, openContainerLogs]);

  useEffect(() => {
    if (!open) return undefined;
    document.body.dataset.cdsBranchDrawerOpen = 'true';
    return () => {
      delete document.body.dataset.cdsBranchDrawerOpen;
    };
  }, [open]);

  useEffect(() => {
    const branchChanged = lastScrollBranchIdRef.current !== branchId;
    lastScrollBranchIdRef.current = branchId;
    if (branchChanged) {
      skipNextTabScrollResetRef.current = false;
      scrollBodyRef.current?.scrollTo({ top: 0 });
      return;
    }
    if (skipNextTabScrollResetRef.current) {
      skipNextTabScrollResetRef.current = false;
      window.requestAnimationFrame(() => {
        logsSectionRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      });
      return;
    }
    scrollBodyRef.current?.scrollTo({ top: 0 });
  }, [activeTab, branchId]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const panel = drawerPanel.current;
      if (!panel) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const target = (event.target as HTMLElement | null) ?? activeEl;
      if (target) {
        if (
          target.tagName === 'INPUT'
          || target.tagName === 'TEXTAREA'
          || target.tagName === 'SELECT'
          || target.isContentEditable
        ) {
          return;
        }
        if (target.closest('[role="menu"], [role="listbox"], [role="alertdialog"]')) {
          return;
        }
        const enclosingDialog = target.closest('[role="dialog"]');
        if (enclosingDialog && enclosingDialog !== panel.parentElement) {
          return;
        }
      }
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (event.key === 'ArrowUp' && branchNav?.onPrev) {
          event.preventDefault();
          branchNav.onPrev();
          return;
        }
        if (event.key === 'ArrowDown' && branchNav?.onNext) {
          event.preventDefault();
          branchNav.onNext();
          return;
        }
      }
      const idx = resolveDrawerTabShortcutIndex(event, drawerTabs.length);
      if (idx === null) return;
      if (activeEl && activeEl !== document.body && !panel.contains(activeEl)) {
        return;
      }
      const nextTab = drawerTabs[idx];
      if (!nextTab) return;
      event.preventDefault();
      if (nextTab.key === 'logs' && activeTab !== 'logs' && branchId) {
        if (!userPickedLogsModeRef.current && services.length > 0) {
          const errored = services.find((svc) => svc.status === 'error')?.profileId;
          const targetSvc = selectedServiceId || errored || services[0]?.profileId;
          setLogsMode('container');
          if (targetSvc) void loadServiceLogs(targetSvc);
        } else if (logsMode === 'system') {
          beginExperience('system-logs', branchId);
        }
      }
      setActiveTab(nextTab.key);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, branchId, branchNav, loadServiceLogs, logsMode, open, selectedServiceId, services]);

  // 桌面端主从联动：不再用全屏透明遮罩吞掉左侧分支卡片的点击；
  // 点左侧另一张分支卡/紧凑行/筛选栏直接切换或筛选，点空白背景区才关闭抽屉。
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && !window.matchMedia('(min-width: 48rem)').matches) {
        return;
      }
      const panel = drawerPanel.current;
      const target = event.target instanceof Element ? event.target : null;
      if (!panel || !target) return;
      if (panel.contains(target)) return;
      if (
        target.closest(
          '[data-branch-card-id], [data-branch-compact-row], [data-testid="branch-overview-bar"], [data-keep-drawer-open], .cds-rail-footer, .cds-rail-action-entry, .cds-topbar, [data-cds-anchored-popover], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]',
        )
      ) {
        return;
      }
      onClose();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open, onClose]);

  if (!open || !branchId) return null;

  const drawer = (
    <div className="fixed inset-0 z-50 flex md:pointer-events-none" role="dialog" aria-modal="true" aria-label="分支详情">
      <button
        type="button"
        className="absolute inset-0 z-0 bg-foreground/20 md:hidden"
        onClick={onClose}
        aria-label="关闭分支详情"
      />
      <div
        ref={drawerPanel}
        className={`cds-branch-detail-drawer cds-drawer-anim pointer-events-auto relative z-10 ml-auto flex h-full w-full flex-col bg-[hsl(var(--surface-base))] shadow-[-0.75rem_0_2rem_-1rem_hsl(var(--scrim)/0.24)] ${effectiveWideDrawer ? 'md:w-[min(96vw,90rem)] md:border-l' : 'md:w-2/3 md:border-l'} md:border-[hsl(var(--hairline-strong))]`}
        style={{ minHeight: 0 }}
      >
        <header className="cds-branch-detail-header flex min-h-14 shrink-0 items-center justify-between gap-3 px-4 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="shrink-0 whitespace-nowrap text-sm font-semibold">分支详情</span>
            {branch ? (
              <>
                <span className="text-muted-foreground/60">·</span>
                <button
                  type="button"
                  className="inline-flex min-w-0 items-center gap-1 rounded px-1 py-0.5 font-mono text-xs font-semibold text-foreground transition-colors hover:bg-[hsl(var(--surface-sunken))]"
                  title="点击复制分支名"
                  onClick={() => {
                    copyTextToClipboard(branch.branch)
                      .then(() => {
                        setCopiedHeaderField('branch');
                        onToast?.(`已复制分支名：${branch.branch}`);
                        window.setTimeout(() => setCopiedHeaderField((cur) => (cur === 'branch' ? null : cur)), 1500);
                      })
                      .catch(() => {});
                  }}
                >
                  <span className="min-w-0 truncate whitespace-nowrap">{branch.branch}</span>
                  {copiedHeaderField === 'branch' ? <CheckCircle2 className="h-3 w-3 shrink-0 text-ok" /> : null}
                </button>
                {/* 2026-07-25 用户拍板：状态条并入标题行（不重要信息丢弃，不再单独占一格） */}
                <span className={`shrink-0 rounded border px-1.5 py-0.5 text-[0.625rem] font-semibold ${statusClass(branch.status)}`}>{statusLabel(branch.status)}</span>
                {isDemoBranch(branch) ? (
                  <span
                    className="shrink-0 rounded border border-warn/40 bg-warn-soft px-1.5 py-0.5 text-[0.625rem] font-medium text-warn"
                    title={branch.notes}
                    data-testid="drawer-demo-badge"
                  >演示数据 · 不会真的{branch.status === 'building' || branch.status === 'starting' ? '构建' : '运行'}</span>
                ) : null}
                {branch.mirror ? (
                  <span
                    className="shrink-0 rounded border border-info/40 bg-info-soft px-1.5 py-0.5 text-[0.625rem] font-medium text-info"
                    title="父实例镜像：这是采集时刻的状态，本实例上没有对应容器；日志、exec、实时 docker stats 在这里都拿不到"
                    data-testid="drawer-mirror-badge"
                  >镜像 · 采集于 {new Date(branch.mirror.capturedAt).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
                ) : null}
                {branch.runningCommitSha ? (
                  <button
                    type="button"
                    className="inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 font-mono text-xs font-medium text-foreground/80 transition-colors hover:bg-[hsl(var(--surface-sunken))] hover:text-foreground"
                    title={`点击复制运行提交号：${branch.runningCommitSha}`}
                    onClick={() => {
                      const sha = branch.runningCommitSha;
                      if (!sha) return;
                      copyTextToClipboard(sha)
                        .then(() => {
                          setCopiedHeaderField('sha');
                          onToast?.(`已复制运行提交：${sha.slice(0, 7)}`);
                          window.setTimeout(() => setCopiedHeaderField((cur) => (cur === 'sha' ? null : cur)), 1500);
                        })
                        .catch(() => {});
                    }}
                  >
                    <span>运行 {branch.runningCommitSha.slice(0, 7)}</span>
                    {copiedHeaderField === 'sha' ? <CheckCircle2 className="h-3 w-3 shrink-0 text-ok" /> : null}
                  </button>
                ) : (
                  <span className="shrink-0 font-mono text-xs font-medium text-muted-foreground">运行 未确认</span>
                )}
                {(() => {
                  const svcList = Object.values(branch.services || {});
                  if (!svcList.length) return null;
                  const up = svcList.filter((x) => (x as { status?: string }).status === 'running').length;
                  return <span className="shrink-0 text-xs font-medium text-foreground/80">服务 {up}/{svcList.length}</span>;
                })()}
              </>
            ) : null}
          </div>
          <div className="cds-branch-detail-header-actions flex shrink-0 items-center gap-1">
            {factsUpdatedAt ? (
              <span
                className="mr-1 hidden shrink-0 items-center rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/60 px-2 py-0.5 font-mono text-[0.625rem] text-muted-foreground 2xl:inline-flex"
                aria-label="部署事实更新时间"
                title={`事实更新于 ${new Date(factsUpdatedAt).toLocaleTimeString('zh-CN')} · 自动刷新`}
              >
                {new Date(factsUpdatedAt).toLocaleTimeString('zh-CN')} · 自动
              </span>
            ) : null}
            {branchNav && branchNav.total > 1 ? (
              <div
                className="mr-0.5 inline-flex h-8 shrink-0 items-center rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/65 p-0.5"
                data-testid="drawer-branch-nav"
                role="group"
                aria-label="切换上下分支"
              >
                <button
                  type="button"
                  disabled={!branchNav.onPrev}
                  onClick={() => branchNav.onPrev?.()}
                  title={branchNav.prevLabel ? `上一分支：${branchNav.prevLabel} (Alt+Up)` : '已是列表第一个分支'}
                  aria-label="上一分支"
                  className="inline-flex h-7 w-7 items-center justify-center rounded text-foreground/80 transition-colors hover:bg-[hsl(var(--surface-raised))] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <ChevronUp className="h-4 w-4" />
                </button>
                {branchNav.items && branchNav.items.length > 1 && branchNav.onSelect ? (
                  <>
                    <button
                      ref={branchPickerTriggerRef}
                      type="button"
                      data-testid="drawer-branch-picker-trigger"
                      aria-expanded={branchPickerOpen}
                      aria-haspopup="dialog"
                      title="点击搜索并快速跳转到任意分支"
                      onClick={() => {
                        setBranchPickerOpen((prev) => !prev);
                        setBranchPickerQuery('');
                      }}
                      className={`inline-flex h-7 items-center gap-1 rounded px-2 font-mono text-[0.6875rem] font-semibold tabular-nums transition-colors ${
                        branchPickerOpen
                          ? 'bg-[hsl(var(--surface-raised))] text-foreground shadow-sm'
                          : 'text-foreground/85 hover:bg-[hsl(var(--surface-raised))] hover:text-foreground'
                      }`}
                    >
                      <span>{branchNav.currentIndex + 1}/{branchNav.total}</span>
                      <ChevronDown className={`h-3 w-3 text-muted-foreground transition-transform ${branchPickerOpen ? 'rotate-180' : ''}`} />
                    </button>
                    {branchPickerOpen ? (
                      <AnchoredPopover
                        open={branchPickerOpen}
                        anchorRef={branchPickerTriggerRef}
                        widthRem={22}
                        align="end"
                        onDismiss={() => setBranchPickerOpen(false)}
                        role="dialog"
                        aria-label="搜索并切换分支"
                        className="z-[320] rounded-lg border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] shadow-2xl"
                      >
                        {(() => {
                          const allItems = branchNav.items ?? [];
                          const q = branchPickerQuery.trim().toLowerCase();
                          const runTotal = allItems.filter((it) => !it.isDormant && !it.isError && it.status === 'running').length;
                          const errTotal = allItems.filter((it) => it.isError || it.status === 'error').length;
                          const dormTotal = allItems.filter((it) => it.isDormant || it.status === 'idle' || it.status === 'stopped').length;
                          const filteredItems = allItems.filter((it) => {
                            if (branchPickerFilter === 'running' && (it.isDormant || it.isError || it.status !== 'running')) return false;
                            if (branchPickerFilter === 'error' && !it.isError && it.status !== 'error') return false;
                            if (branchPickerFilter === 'dormant' && !it.isDormant && it.status !== 'idle' && it.status !== 'stopped') return false;
                            if (!q) return true;
                            return it.label.toLowerCase().includes(q) || (it.prNumber ? `#${it.prNumber}`.includes(q) || String(it.prNumber).includes(q) : false);
                          });
                          return (
                            <div data-testid="drawer-branch-picker-popover" className="flex flex-col">
                              <div className="space-y-2 border-b border-[hsl(var(--hairline))] p-2.5">
                                <div className="relative flex h-8 items-center rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2.5 focus-within:border-primary">
                                  <Search className="mr-1.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                  <input
                                    type="search"
                                    autoFocus
                                    value={branchPickerQuery}
                                    onChange={(e) => setBranchPickerQuery(e.target.value)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Escape') {
                                        e.stopPropagation();
                                        setBranchPickerOpen(false);
                                      } else if (e.key === 'Enter' && filteredItems.length > 0) {
                                        e.preventDefault();
                                        branchNav.onSelect?.(filteredItems[0].id);
                                        setBranchPickerOpen(false);
                                      }
                                    }}
                                    placeholder={`搜索 ${allItems.length} 个分支名或 #PR…`}
                                    aria-label="搜索分支列表"
                                    className="h-full w-full min-w-0 bg-transparent font-mono text-xs text-foreground outline-none placeholder:font-sans placeholder:text-muted-foreground"
                                  />
                                </div>
                                <div className="flex flex-wrap items-center gap-1 text-[0.6875rem]">
                                  {([
                                    { key: 'all' as const, label: `全部 ${allItems.length}`, show: true },
                                    { key: 'running' as const, label: `运行中 ${runTotal}`, show: runTotal > 0 },
                                    { key: 'error' as const, label: `异常 ${errTotal}`, show: errTotal > 0 },
                                    { key: 'dormant' as const, label: `未运行 ${dormTotal}`, show: dormTotal > 0 },
                                  ]).filter((p) => p.show).map((pill) => (
                                    <button
                                      key={pill.key}
                                      type="button"
                                      onClick={() => setBranchPickerFilter(pill.key)}
                                      className={`rounded border px-1.5 py-0.5 font-medium transition-colors ${
                                        branchPickerFilter === pill.key
                                          ? 'border-primary/50 bg-primary/10 font-semibold text-foreground'
                                          : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/50 text-muted-foreground hover:text-foreground'
                                      }`}
                                    >
                                      {pill.label}
                                    </button>
                                  ))}
                                </div>
                              </div>
                              <div className="max-h-72 divide-y divide-[hsl(var(--hairline))]/50 overflow-y-auto">
                                {filteredItems.length === 0 ? (
                                  <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                                    没有匹配的分支
                                  </div>
                                ) : (
                                  filteredItems.map((it) => {
                                    const active = it.id === branchId;
                                    const dotTone = it.isError || it.status === 'error'
                                      ? 'bg-bad'
                                      : !it.isDormant && it.status === 'running'
                                        ? 'bg-ok'
                                        : it.status === 'building' || it.status === 'starting' || it.status === 'restarting'
                                          ? 'bg-info'
                                          : 'bg-muted-foreground/45';
                                    return (
                                      <button
                                        key={it.id}
                                        type="button"
                                        onClick={() => {
                                          branchNav.onSelect?.(it.id);
                                          setBranchPickerOpen(false);
                                        }}
                                        className={`flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors ${
                                          active
                                            ? 'bg-primary/12 font-semibold text-foreground'
                                            : 'text-foreground/85 hover:bg-[hsl(var(--surface-sunken))]/65'
                                        }`}
                                      >
                                        <div className="flex min-w-0 items-center gap-2">
                                          <span className={`h-2 w-2 shrink-0 rounded-full ${dotTone}`} aria-hidden />
                                          <span className="min-w-0 truncate font-mono" title={it.label}>{it.label}</span>
                                          {it.prNumber ? (
                                            <span className="shrink-0 rounded border border-primary/30 bg-primary/10 px-1 py-0.5 font-mono text-[0.625rem] text-primary">
                                              #{it.prNumber}
                                            </span>
                                          ) : null}
                                        </div>
                                        <div className="flex shrink-0 items-center gap-1.5 font-mono text-[0.6875rem] text-muted-foreground">
                                          {typeof it.totalServices === 'number' && it.totalServices > 0 ? (
                                            <span>{it.runningServices ?? 0}/{it.totalServices}</span>
                                          ) : null}
                                          {active ? <CheckCircle2 className="h-3.5 w-3.5 text-primary" /> : null}
                                        </div>
                                      </button>
                                    );
                                  })
                                )}
                              </div>
                            </div>
                          );
                        })()}
                      </AnchoredPopover>
                    ) : null}
                  </>
                ) : (
                  <span className="px-1.5 font-mono text-[0.6875rem] font-semibold text-muted-foreground tabular-nums">
                    {branchNav.currentIndex + 1}/{branchNav.total}
                  </span>
                )}
                <button
                  type="button"
                  disabled={!branchNav.onNext}
                  onClick={() => branchNav.onNext?.()}
                  title={branchNav.nextLabel ? `下一分支：${branchNav.nextLabel} (Alt+Down)` : '已是列表最后一个分支'}
                  aria-label="下一分支"
                  className="inline-flex h-7 w-7 items-center justify-center rounded text-foreground/80 transition-colors hover:bg-[hsl(var(--surface-raised))] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <ChevronDown className="h-4 w-4" />
                </button>
              </div>
            ) : null}
            {githubPrHref ? (
              <Button
                asChild
                variant="ghost"
                size="icon"
                className="text-violet-600 hover:bg-violet-500/10 hover:text-violet-700 dark:text-violet-300 dark:hover:text-violet-200"
                title={`打开 GitHub PR #${branch?.githubPrNumber}`}
                aria-label="打开 GitHub PR"
              >
                <a href={githubPrHref} target="_blank" rel="noreferrer">
                  <GitPullRequest />
                </a>
              </Button>
            ) : (
              <Button variant="ghost" size="icon" disabled title="没有关联 GitHub PR" aria-label="没有关联 GitHub PR">
                <GitPullRequest />
              </Button>
            )}
            {githubBranchHref ? (
              <Button
                asChild
                variant="ghost"
                size="icon"
                className="text-info hover:bg-info-soft hover:text-info dark:hover:text-info"
                title="打开 GitHub 分支"
                aria-label="打开 GitHub 分支"
              >
                <a href={githubBranchHref} target="_blank" rel="noreferrer">
                  <GitBranch />
                </a>
              </Button>
            ) : (
              <Button variant="ghost" size="icon" disabled title="没有关联 GitHub 分支" aria-label="没有关联 GitHub 分支">
                <GitBranch />
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="hidden md:inline-flex"
              onClick={handleToggleWideDrawer}
              title={effectiveWideDrawer ? '收起为标准三分之二抽屉宽度' : '展开为宽屏工作台（适合拓扑画布、双容器日志对照与数据工作区）'}
              aria-pressed={effectiveWideDrawer}
              data-testid="drawer-wide-toggle"
            >
              {effectiveWideDrawer ? <Minimize2 /> : <Maximize2 />}
              {effectiveWideDrawer ? '标准宽' : '宽屏'}
            </Button>
            <Button asChild variant="ghost" size="sm" title="打开分支详情页">
              <a href={fullPageHref}>
                <ExternalLink />
                详情页
              </a>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void refreshCurrentPanel()}
              disabled={headerRefreshing}
              title={headerRefreshing ? '正在刷新当前面板' : '刷新当前面板'}
              aria-label={headerRefreshing ? '正在刷新当前面板' : '刷新当前面板'}
            >
              <RefreshCw className={headerRefreshing ? 'animate-spin' : undefined} />
              {headerRefreshing ? '刷新中' : '刷新'}
            </Button>
            <Button variant="ghost" size="icon" onClick={onClose} title="关闭" aria-label="关闭">
              <X />
            </Button>
          </div>
        </header>

        <div
          ref={scrollBodyRef}
          className={`min-h-0 flex-1 overflow-y-auto ${activeTab === 'logs' ? 'pb-0 md:flex md:flex-col md:overflow-hidden' : 'pb-8'}`}
          style={{ overscrollBehavior: 'contain' }}
        >
          {/*
                加载骨架必须是总览的形状（2026-09-17 用户反馈「先出一幅老骨架、三秒后再出一幅更像真实的骨架」）：
                通用的「四块指标 + 两块内容」和数据到达后的「判断行 / 关系 / 入口 / 曲线」根本不是一个轮廓，
                于是用户看到的是两副骨架接力。现在骨架期与就绪期共用同一批部件（页签表、关系卡骨架、曲线骨架），
                数据到了是「被填上」，不是「换一幅」。
              */}
              {loading && !branch ? <BranchDrawerSkeleton status={branchStatus} /> : null}
          {error ? <div className="p-5"><ErrorBlock message={error} /></div> : null}
          {branch ? (
            <div className={activeTab === 'logs' ? 'flex min-h-full flex-col md:h-full md:min-h-0 md:flex-1' : undefined}>
              {!canOpenPreview ? <p role="status" className="px-5 py-3 text-sm text-muted-foreground">{MEMBER_PREVIEW_MODE_NOTICE}</p> : null}
              {/* URL 优先用调用方算好的 previewUrl(simple 模式=simplePreviewUrl,
                  set-default 后真正生效的主域名),缺失才回退 branch.previewUrl。
                  原「运行中」卡删除后,这里是唯一 URL 出口,不能再指向 wildcard 地址
                  (Codex review P2)。
                  状态判定同时看抽屉内快照 branch.status 与父组件经 SSE 实时透传的
                  branchStatus —— 抽屉打开期间 building→running 时 branch 快照不刷,
                  只看 branch.status 会让 URL 卡在部署完成后仍隐藏(Codex review P2)。 */}
              {/* 2026-07-26 用户拍板：入口卡不再常驻抽屉头部占每个页签 ~180px——
                  只在「总览」（现在怎么样）保留；「运行」页签由画布入口节点承载同一组入口 */}
              {/* 入口卡已并入总览面板（OverviewPanel）——原先它常驻在页签之上，
                  和总览里的「入口 N 个」计数各说各话；现在只有一处。 */}

              {/* 关系卡已并入总览面板（OverviewPanel 的 relationSlot，判断行之下、入口之上）——
                  原先常驻页签之上等于给每次打开抽屉加 350px 的「头图」，而它的信息量不配那个位置（2026-09-16）。 */}
              {/* 说明区（上次停止 / 最近失败 / 服务未运行）只在真有话说时才渲染：
                  运行中、构建中的分支此前也顶着一条空的 py-4 section，页签上方多出一条空带（2026-09-17 用户圈出）。 */}
              {branch.previewReclaims?.length ? (
                <details className="shrink-0 border-b border-[hsl(var(--hairline))] px-5 py-2 text-xs">
                  <summary className="cursor-pointer text-muted-foreground">
                    资源回收记录 · {branch.previewReclaims.length} 条 · 最近 {formatDeployTimestamp(branch.previewReclaims[0].at)}
                  </summary>
                  <ol className="mt-2 max-h-[20vh] space-y-2 overflow-auto">
                    {branch.previewReclaims.map((item, index) => (
                      <li key={item.at + index} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                        <time className="text-muted-foreground" dateTime={item.at}>{formatDeployTimestamp(item.at)}</time>
                        <strong>{{ cooled: '已降温', removed: '已回收容器', pending: '结果待核实',
                          unconfirmed: '移除未确认', cancelled: '条件变化，已取消' }[item.result]}</strong>
                        {item.profileId ? <code>{item.profileId} · {item.containerId?.slice(0, 12)}</code> : null}
                        <span>{item.reason}</span>
                        {item.operationId ? <code className="break-all">操作编号 {item.operationId}</code> : null}
                        {item.result === 'removed' ? <span>分支和版本记录保留，需要时可重新部署。</span> : null}
                      </li>
                    ))}
                  </ol>
                </details>
              ) : null}
              {branchNoticeVisible(branch, currentFailureReason) ? (
              <section className="border-b border-[hsl(var(--hairline))] max-h-[24vh] shrink-0 overflow-y-auto px-5 py-2.5">
                {(() => {
                  const hasStopRecord = Boolean(
                    branch.lastStoppedAt && !['running', 'building', 'starting', 'restarting'].includes(branch.status),
                  );
                  return (
                    <>
                      {hasStopRecord ? (
                        <div
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-xs leading-5 text-warn"
                          data-testid="drawer-stop-diagnosis-bar"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold">已停止</span>
                              <span className="font-mono text-[0.6875rem] opacity-90">{formatDeployTimestamp(branch.lastStoppedAt!)}</span>
                              {branch.lastStopSource ? (
                                <span className="rounded border border-warn/40 px-1.5 py-0.5 text-[0.6875rem] font-medium">
                                  {branch.lastStopSource === 'user' ? '用户手动'
                                    : branch.lastStopSource === 'scheduler' ? '预览休眠'
                                    : branch.lastStopSource === 'executor' ? '执行器'
                                    : branch.lastStopSource === 'cds' ? 'CDS 自动保护'
                                    : branch.lastStopSource === 'webhook' ? 'Webhook'
                                    : branch.lastStopSource === 'ai' ? 'AI'
                                    : branch.lastStopSource === 'oom' ? '内存超限 OOM'
                                    : branch.lastStopSource === 'external' ? '外部操作'
                                    : branch.lastStopSource === 'crash' ? '进程退出'
                                    : '系统'}
                                </span>
                              ) : null}
                              <span className="min-w-0 truncate opacity-95">
                                {branch.lastStopReason || idleBranchExplanation(branch)}
                              </span>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              userPickedLogsModeRef.current = true;
                              setLogsMode('system');
                              if (branchId) beginExperience('system-logs', branchId);
                              setActiveTab('logs');
                            }}
                            className="shrink-0 rounded border border-warn/40 bg-background/60 px-2 py-0.5 text-[0.6875rem] font-medium text-warn transition-colors hover:bg-background"
                          >
                            查看系统日志
                          </button>
                        </div>
                      ) : null}
                      {currentFailureReason ? (
                        <div className={`${hasStopRecord ? 'mt-2' : ''} rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs leading-5 text-destructive`}>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="font-semibold">最近失败原因</div>
                            <button
                              type="button"
                              onClick={() => void copyFailurePrompt()}
                              className={`inline-flex h-7 items-center gap-1.5 rounded-md border border-destructive/45 bg-destructive/15 px-2 text-[0.6875rem] font-semibold text-destructive transition-colors hover:bg-destructive/25 ${
                                copiedFailurePrompt ? '' : 'animate-pulse'
                              }`}
                              title="复制错误上下文和大模型修复提示词"
                            >
                              <Copy className="h-3.5 w-3.5" />
                              {copiedFailurePrompt ? '已复制' : '复制到大模型'}
                            </button>
                          </div>
                          <div className="mt-1 whitespace-pre-wrap break-words text-destructive/90">{currentFailureReason}</div>
                          {failureDiag && failureDiag.failedServices.length > 0 ? (
                            <div className="mt-2 space-y-2 border-t border-destructive/20 pt-2">
                              {failureDiag.failedServices.map((diag) => {
                                const keyLines = failureKeyLogLines(diag.tailLines);
                                return (
                                <div key={diag.profileId} className="space-y-1.5">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="rounded border border-destructive/40 bg-destructive/15 px-1.5 py-0.5 text-[0.625rem] font-medium uppercase">
                                      {diag.profileId}
                                    </span>
                                    <span className="rounded border border-destructive/30 px-1.5 py-0.5 text-[0.625rem] uppercase tracking-wide">
                                      {diag.errorCategory.replace('-', ' ')}
                                    </span>
                                    <span className={`rounded px-1.5 py-0.5 text-[0.625rem] font-medium ${
                                      diag.responsibilitySide === 'cds' ? 'bg-warn-soft text-warn'
                                        : diag.responsibilitySide === 'code' ? 'bg-bad-soft text-bad'
                                        : diag.responsibilitySide === 'config' ? 'bg-info-soft text-info'
                                        : 'bg-gray-500/15 text-gray-600 dark:text-gray-400'
                                    }`}>
                                      {diag.responsibilitySide === 'cds' ? 'CDS 侧'
                                        : diag.responsibilitySide === 'code' ? '代码侧'
                                        : diag.responsibilitySide === 'config' ? '配置侧'
                                        : '未识别'}
                                    </span>
                                  </div>
                                  {diag.errorHint && !isGenericFailureHint(diag.errorHint) ? (
                                    <div className="text-destructive/90">{diag.errorHint}</div>
                                  ) : null}
                                  {keyLines.length > 0 ? (
                                    <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-words rounded border border-destructive/20 bg-[hsl(var(--code-bg))] px-2.5 py-1.5 font-mono text-xs font-medium leading-5 text-[hsl(var(--code-fg))]">
                                      {keyLines.join('\n')}
                                    </pre>
                                  ) : null}
                                </div>
                                );
                              })}
                              <button
                                type="button"
                                onClick={() => {
                                  const first = failureDiag.failedServices[0];
                                  openFailureLogs(first?.profileId);
                                }}
                                className="inline-flex items-center gap-1 rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-[0.6875rem] font-medium text-destructive transition-colors hover:bg-destructive/20"
                              >
                                打开容器日志 →
                              </button>
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                      {/* 仅在既无失败原因也无明确停机记录（如从未部署过的新分支）时才展示中性未运行说明，避免与上方停机横幅叠成双层高墙 */}
                      {!currentFailureReason && !hasStopRecord && (branch.status === 'idle' || branch.status === 'stopped') ? (
                        <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-2 text-xs leading-5 text-muted-foreground">
                          <span className="mr-2 font-semibold text-foreground">服务未运行</span>
                          <span>{idleBranchExplanation(branch)}</span>
                        </div>
                      ) : null}
                    </>
                  );
                })()}
              </section>
              ) : null}

              <nav className={DRAWER_TAB_NAV_CLASS}>
                {drawerTabs.map((tab, index) => (
                  <DrawerTabButton key={tab.key} tab={tab} active={activeTab === tab.key} badge={tabBadges[tab.key] ?? null} shortcutHint={`Alt+${index + 1}`} onClick={() => {
                    if (tab.key === 'logs' && activeTab !== 'logs' && branchId) {
                      if (!userPickedLogsModeRef.current && services.length > 0) {
                        const errored = services.find((svc) => svc.status === 'error')?.profileId;
                        const target = selectedServiceId || errored || services[0]?.profileId;
                        setLogsMode('container');
                        if (target) void loadServiceLogs(target);
                      } else if (logsMode === 'system') {
                        beginExperience('system-logs', branchId);
                      }
                    }
                    setActiveTab(tab.key);
                  }} />
                ))}
              </nav>

              <div className={activeTab === 'logs' ? 'flex min-h-0 flex-1 flex-col p-5' : 'p-5'}>
                {pendingConfigRestart && branch.status === 'running' ? (
                  <div
                    role="status"
                    data-testid="pending-config-restart-banner"
                    className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-xs text-warn"
                  >
                    <span className="font-medium">{pendingConfigRestart}</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        disabled={!!currentActionBusy}
                        onClick={() => void runBranchAction('deploy', '重新部署')}
                      >
                        <Play />
                        重新部署生效
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setPendingConfigRestart(null)}
                      >
                        稍后处理
                      </Button>
                    </div>
                  </div>
                ) : null}
                {Object.keys(readFailures).length > 0 ? <div role="alert" className="mb-4 flex flex-wrap items-center gap-2 rounded-md border border-warn/35 bg-warn-soft px-3 py-2 text-sm">
                  <span>{Object.keys(readFailures).join('、')}读取失败，当前结果不完整；未读取到的内容不能视为不存在。</span>
                  <Button variant="outline" size="sm" onClick={() => void load()}>重试读取</Button>
                  <details className="basis-full"><summary className="cursor-pointer">查看读取错误</summary><ul className="mt-2 space-y-1">{Object.entries(readFailures).map(([source, message]) => <li key={source}>{source}：{message}</li>)}</ul></details>
                </div> : null}
                {activeTab === 'run' ? (
                  <>
                    {canManageConsole ? (
                      <Suspense fallback={<ContentLoading variant="panel" label="读取副本管理" />}>
                        <ReplicaSetPanel
                          key={branch.id}
                          branchId={branch.id}
                          previewUrl={primaryEntryUrl}
                          services={branch.services || {}}
                          infra={infraServices.map((svc) => ({ id: svc.id, name: svc.name, dockerImage: svc.dockerImage, status: svc.status }))}
                          entries={[
                            // 入口卡入画布（2026-07-26 用户拍板）：抽屉头部入口卡只留总览，
                            // 运行画布的入口节点承载同一组公开入口（主应用 + 其他 Web 页面）
                            ...(primaryEntryUrl ? [{ name: primaryEntry?.name || '主应用', url: primaryEntryUrl }] : []),
                            ...[...webEntries]
                              .sort((a, b) => a.name.localeCompare(b.name))
                              .map((entry) => ({ name: entry.name, url: entry.url })),
                          ]}
                          onToast={onToast}
                          onSelectService={(pid) => setMaintenanceFocusProfileId(pid)}
                          onOpenRelations={() => {
                            if (onOpenRelations) onOpenRelations(branch.id, false);
                            else setActiveTab('overview');
                          }}
                        />
                      </Suspense>
                    ) : <section className="cds-surface-raised cds-hairline px-5 py-8 text-sm text-muted-foreground">
                      副本管理仅系统管理员可用，请联系管理员配置副本、分流实测或数据库保护。已授权分支的部署、启停和资源只读查看仍可使用。
                    </section>}
                    {canManageConsole ? <BranchServiceMaintenanceBar
                      key={branch.id}
                      projectId={projectId}
                      branchId={branch.id}
                      branchRunning={branch.status === 'running'}
                      canManageConsole={canManageConsole}
                      services={branch.services || {}}
                      focusProfileId={maintenanceFocusProfileId}
                      onFocusConsumed={() => setMaintenanceFocusProfileId(null)}
                      onOpenServiceLogs={(pid) => openContainerLogs(pid)}
                      onBranchRefresh={load}
                      onConfigMutated={(reason) => setPendingConfigRestart(reason)}
                      onToast={onToast}
                    /> : null}
                  </>
                ) : null}
                {activeTab === 'deployments' ? (
                  <div className="space-y-4">
                    {/* 版本与发布态势舱：一眼看清当前运行提交、远端同步/Pin 锁定状态与最近构建表现 */}
                    {(() => {
                      const runSha = branch.runningCommitSha?.slice(0, 7) || null;
                      const targetSha = (branch.targetCommitSha || branch.githubCommitSha)?.slice(0, 7) || null;
                      const isPinned = Boolean(branch.pinnedCommit);
                      const hasDrift = Boolean(runSha && targetSha && runSha !== targetSha);
                      const finishedBuilds = overviewDeployments.filter((d) => d.finishedAt && d.finishedAt > d.startedAt);
                      const okBuilds = finishedBuilds.filter((d) => d.status === 'success').length;
                      return (
                        <section
                          data-testid="deployments-posture-strip"
                          className="rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] p-3.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2 text-xs">
                              <div className="flex items-center gap-2">
                                <span className="text-muted-foreground">运行提交</span>
                                <code className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 font-mono font-semibold text-foreground">
                                  {runSha || '未确认'}
                                </code>
                              </div>
                              <div className="flex items-center gap-2">
                                <span className="text-muted-foreground">目标版本</span>
                                <code className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 font-mono font-semibold text-foreground">
                                  {branch.pinnedCommit ? branch.pinnedCommit.slice(0, 7) : targetSha || runSha || '未确认'}
                                </code>
                                {isPinned ? (
                                  <span className="rounded border border-warn/40 bg-warn-soft px-1.5 py-0.5 text-[0.6875rem] font-semibold text-warn">
                                    已锁定固定提交
                                  </span>
                                ) : hasDrift ? (
                                  <span className="rounded border border-info/40 bg-info-soft px-1.5 py-0.5 text-[0.6875rem] font-semibold text-info">
                                    存在待部署更新
                                  </span>
                                ) : runSha ? (
                                  <span className="rounded border border-ok/35 bg-ok-soft px-1.5 py-0.5 text-[0.6875rem] font-semibold text-ok">
                                    已与目标同步
                                  </span>
                                ) : null}
                              </div>
                              {finishedBuilds.length > 0 ? (
                                <div className="flex items-center gap-2 text-muted-foreground">
                                  <span>构建成功率</span>
                                  <span className="font-mono font-semibold text-foreground">
                                    {okBuilds}/{finishedBuilds.length}
                                  </span>
                                  {latestDeployDurationMs ? (
                                    <span className="font-mono">· 最近 {formatDuration(latestDeployDurationMs)}</span>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                            <div className="flex shrink-0 items-center gap-2">
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={Boolean(currentActionBusy)}
                                onClick={() => void runBranchAction('pull', '拉取最新')}
                                title="从远端仓库拉取最新代码状态"
                              >
                                {currentActionBusy === 'pull' ? <Loader2 className="animate-spin" /> : <GitBranch />}
                                拉取最新
                              </Button>
                            </div>
                          </div>
                        </section>
                      );
                    })()}

                    {/* 方案 A：构建日志内联在部署页签（一次性记录跟事件走）——点任意
                        部署记录的「日志」在此就地展开，不再跳日志页签 */}
                    {selectedBuildLog ? (
                      <section className="cds-surface-raised cds-hairline flex max-h-[26rem] flex-col overflow-hidden rounded-md border border-[hsl(var(--hairline))]">
                        <header className="flex shrink-0 items-center gap-2 border-b border-[hsl(var(--hairline))] px-4 py-2.5">
                          <span className="text-xs font-semibold">构建日志 · {selectedBuildLog.title}</span>
                          {selectedBuildLog.commitSha ? (
                            <span className="rounded border border-[hsl(var(--hairline))] px-1.5 py-0.5 font-mono text-[0.625rem] text-muted-foreground">{selectedBuildLog.commitSha.slice(0, 7)}</span>
                          ) : null}
                          <button
                            type="button"
                            className="ml-auto rounded p-1 text-muted-foreground hover:text-foreground"
                            title="收起构建日志"
                            onClick={() => setSelectedBuildLog(null)}
                          >
                            <X className="h-4 w-4" />
                          </button>
                        </header>
                        <BuildLogsPanel logs={logs} query="" selection={selectedBuildLog} />
                      </section>
                    ) : null}

                    {/* 进行中部署全程置顶，不受子分区切换遮蔽 */}
                    {activeDeployment ? (
                      <ActiveDeployment
                        deployment={activeDeployment}
                        branchErrorMessage={currentFailureReason || undefined}
                        now={now}
                        onOpenLogs={openDeploymentBuildLogs}
                        onCopyDiagnosis={(item) => void copyDeploymentDiagnosis(item)}
                        containerLogsByPhase={containerLogsByPhase}
                        containerLogControls={inlineContainerLogControls}
                      />
                    ) : null}

                    {/* 结构化分段工作台：告别四本台账超长纵向堆叠，一键直达部署流水、提交锁定或产物回滚 */}
                    <div
                      className="inline-flex flex-wrap rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-1"
                      role="tablist"
                      aria-label="部署与版本工作台视图"
                      data-testid="deployments-subview-tabs"
                    >
                      {([
                        ['all', '同屏全览', null],
                        ['pipeline', '部署流水与诊断', historyDeployments.length + deploymentRuns.length > 0 ? `${Math.max(historyDeployments.length, deploymentRuns.length)}` : null],
                        ['commits', 'Git 提交与锁定', branch.pinnedCommit ? '已锁定' : null],
                        ['versions', '不可变产物回滚', deploymentVersions.length > 0 ? `${deploymentVersions.length}` : null],
                      ] as const).map(([key, label, badgeText]) => (
                        <button
                          key={key}
                          type="button"
                          role="tab"
                          aria-selected={deploymentsSection === key}
                          onClick={() => setDeploymentsSection(key)}
                          className={`inline-flex h-8 items-center gap-1.5 rounded px-3 text-xs font-medium transition-colors ${
                            deploymentsSection === key
                              ? 'bg-[hsl(var(--surface-raised))] font-semibold text-foreground shadow-sm'
                              : 'text-foreground/75 hover:text-foreground'
                          }`}
                        >
                          <span>{label}</span>
                          {badgeText ? (
                            <span className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 font-mono text-[0.625rem] text-muted-foreground">
                              {badgeText}
                            </span>
                          ) : null}
                        </button>
                      ))}
                    </div>

                    {(deploymentsSection === 'pipeline' || deploymentsSection === 'all') ? (
                      <div className="space-y-4">
                        {history.pending || runs.pending ? <ContentLoading label="读取部署记录" variant="rows" /> : null}
                        {!history.pending && !runs.pending && !activeDeployment && historyDeployments.length === 0 && deploymentRuns.length === 0 ? (
                          <section className="cds-surface-raised cds-hairline rounded-md border border-dashed border-[hsl(var(--hairline))] px-4 py-8 text-center text-sm text-muted-foreground">
                            {readFailures['部署日志'] || readFailures['部署记录'] ? '部署记录读取不完整，请重试读取；不能据此判断是否已有部署。' : '还没有构建记录。点击部署后，构建计划和日志会出现在这里。'}
                          </section>
                        ) : null}

                        {!readFailures['部署记录'] || deploymentRuns.length > 0 ? <DeploymentRunLedger
                          runs={deploymentRuns}
                          currentRunId={findCurrentDeploymentRunId(deploymentRuns, branch)}
                          now={now}
                        /> : <p className="text-sm text-muted-foreground">部署记录尚未确认。</p>}

                        {historyDeployments.length > 0 ? (
                          deploymentRuns.length > 0 ? (
                            <details className="group rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))]">
                              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-2.5 text-xs font-medium text-muted-foreground hover:text-foreground">
                                <span>原始构建操作日志归档（{historyDeployments.length} 条 · 点击任意记录可展开构建终端全文）</span>
                                <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" />
                              </summary>
                              <div className="space-y-2 border-t border-[hsl(var(--hairline))] p-3">
                                {(showAllHistory ? historyDeployments : historyDeployments.slice(0, 5)).map((item) => (
                                  <HistoryRow
                                    key={item.key}
                                    deployment={item}
                                    onOpenLogs={openDeploymentBuildLogs}
                                  />
                                ))}
                                {historyDeployments.length > 5 ? (
                                  <button
                                    type="button"
                                    className="text-xs text-primary hover:underline"
                                    onClick={() => setShowAllHistory((value) => !value)}
                                  >
                                    {showAllHistory ? '收起' : `显示全部 ${historyDeployments.length} 条`}
                                  </button>
                                ) : null}
                              </div>
                            </details>
                          ) : (
                            <section>
                              <header className="mb-2 flex items-center justify-between gap-3 px-1">
                                <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                                  历史 · {historyDeployments.length}
                                </h4>
                                {historyDeployments.length > 5 ? (
                                  <button
                                    type="button"
                                    className="text-xs text-primary hover:underline"
                                    onClick={() => setShowAllHistory((value) => !value)}
                                  >
                                    {showAllHistory ? '收起' : '显示全部'}
                                  </button>
                                ) : null}
                              </header>
                              <div className="space-y-2">
                                {(showAllHistory ? historyDeployments : historyDeployments.slice(0, 5)).map((item) => (
                                  <HistoryRow
                                    key={item.key}
                                    deployment={item}
                                    onOpenLogs={openDeploymentBuildLogs}
                                  />
                                ))}
                              </div>
                            </section>
                          )
                        ) : null}
                      </div>
                    ) : null}

                    {(deploymentsSection === 'commits' || deploymentsSection === 'all') ? (
                      <BranchCommitsLedger
                        key={branch.id}
                        projectId={projectId}
                        branchId={branch.id}
                        canManageConsole={canManageConsole}
                        runningCommitSha={branch.runningCommitSha}
                        targetCommitSha={branch.targetCommitSha}
                        githubCommitSha={branch.githubCommitSha}
                        pinnedCommit={branch.pinnedCommit}
                        actionBusy={Boolean(currentActionBusy)}
                        onChanged={load}
                        onRedeploy={() => void runBranchAction('deploy', '重新部署')}
                        onToast={onToast}
                      />
                    ) : null}

                    {(deploymentsSection === 'versions' || deploymentsSection === 'all') ? (
                      versions.pending ? <ContentLoading label="读取版本记录" variant="rows" />
                        : canManageConsole && (!readFailures['版本记录'] || deploymentVersions.length > 0) ? <DeploymentVersionLedger
                        versions={deploymentVersions}
                        currentVersionId={branch.currentVersionId}
                        busyVersionId={versionBusyId}
                        disabled={Boolean(error || versions.error)}
                        onDeploy={(version, rollback) => void deployVersion(version, rollback)}
                      /> : <p className="px-1 text-sm text-muted-foreground">{canManageConsole ? '版本记录尚未确认。' : '不可变部署版本仅系统管理员可用；你仍可部署此分支并查看上方运行历史。'}</p>
                    ) : null}
                  </div>
                ) : null}

                {activeTab === 'logs' ? (
                  <section ref={logsSectionRef} className="cds-surface-raised cds-hairline flex min-h-0 flex-1 flex-col overflow-hidden">
                    <header className="shrink-0 border-b border-[hsl(var(--hairline))] px-4 py-3">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="inline-flex flex-wrap rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-1">
                          {/* 方案 A：构建日志模式移除（归部署页签内联）——这里只留持续流 */}
                          {availableDrawerLogModes(canManageConsole).map(([mode, label]) => (
                            <button
                              key={mode}
                              type="button"
                              className={`h-8 rounded px-3 text-xs font-medium transition-colors ${logsMode === mode ? 'bg-[hsl(var(--surface-raised))] font-semibold text-foreground shadow-sm' : 'text-foreground/75 hover:text-foreground'}`}
                              onClick={() => {
                                userPickedLogsModeRef.current = true;
                                if (mode === 'container') { openContainerLogs(); return; }
                                if (mode === 'system' && logsMode !== 'system' && branchId) {
                                  beginExperience('system-logs', branchId);
                                }
                                setLogsMode(mode);
                              }}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                        <div className="flex min-w-0 items-center gap-2">
                          <div className="relative">
                            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                            <input
                              className="h-8 w-56 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] pl-8 pr-7 text-xs font-medium text-foreground outline-none placeholder:font-normal placeholder:text-muted-foreground focus:border-primary"
                              value={logQuery}
                              onChange={(event) => setLogQuery(event.target.value)}
                              onKeyDown={(event) => {
                                if (event.key === 'Escape' && logQuery) {
                                  event.stopPropagation();
                                  setLogQuery('');
                                }
                              }}
                              placeholder="搜索日志关键字 / 状态码…"
                              aria-label="搜索日志关键字或状态码"
                            />
                            {logQuery ? (
                              <button
                                type="button"
                                className="absolute right-1.5 top-1/2 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-[hsl(var(--surface-raised))] hover:text-foreground"
                                onClick={() => setLogQuery('')}
                                title="清空搜索条件"
                                aria-label="清空搜索条件"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            ) : null}
                          </div>
                          {logsMode === 'container' ? (
                            <Button
                              type="button"
                              size="sm"
                              variant={logLiveTail ? 'secondary' : 'outline'}
                              data-testid="toggle-log-live-tail"
                              aria-pressed={logLiveTail}
                              onClick={() => setLogLiveTail((cur) => !cur)}
                              title={logLiveTail ? '每 3 秒静默拉取最新容器标准输出，点击暂停跟随' : '开启后每 3 秒自动刷新当前容器标准输出'}
                            >
                              <span className={`h-2 w-2 rounded-full ${logLiveTail ? 'animate-pulse bg-ok' : 'bg-muted-foreground/45'}`} />
                              {logLiveTail ? '跟随中 3s' : '自动跟随'}
                            </Button>
                          ) : null}
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              if (logsMode === 'system') return void loadSystemLogs();
                              if (canManageConsole && logsMode === 'webhook') return void loadTriggerLogs();
                              if (logsMode === 'http') return void load();
                              const target = selectedServiceId || selectedService?.profileId;
                              if (target) void loadServiceLogs(target);
                              if (splitLogsOpen && secondaryLogService?.profileId) {
                                void loadSecondaryServiceLogs(secondaryLogService.profileId);
                              }
                            }}
                          >
                            <RefreshCw />
                            刷新
                          </Button>
                        </div>
                      </div>
                    </header>
                    {logsMode === 'system' ? (
                      <SystemLogsPanel state={systemLogsState} query={logQuery} />
                    ) : canManageConsole && logsMode === 'webhook' ? (
                      <TriggerLogsPanel
                        state={triggerLogsState}
                        query={logQuery}
                        branch={branch}
                        onLoadMore={() => void loadMoreTriggerLogs()}
                      />
                    ) : logsMode === 'http' ? (
                      <HttpLogsPanel events={visibleActivityEvents} query={logQuery} />
                    ) : (
                      <>
                        {/* 容器选择器：主容器 / 副本容器分两行分组（2026-07-26 用户反馈——
                            此前 10 个 chip 挤一条横滚行，副本排末尾被遮住根本翻不到） */}
                        <div className="shrink-0 space-y-2 border-b border-[hsl(var(--hairline))] px-4 py-3">
                          <div className="flex min-w-0 items-center gap-3">
                            <span className="w-14 shrink-0 font-mono text-[0.6875rem] font-semibold uppercase tracking-wide text-foreground/75">主容器</span>
                            <div className="flex min-w-0 flex-1 flex-wrap gap-2">
                              {(services.length > 0 ? services : []).map((svc, _, arr) => {
                                const allPids = arr.map((item) => item.profileId);
                                const shortLabel = formatCompactServicePillLabel(svc.profileId, projectId, allPids);
                                return (
                                <button
                                  key={svc.profileId}
                                  type="button"
                                  title={`${svc.profileId}${svc.hostPort ? ` :${svc.hostPort}` : ''}`}
                                  className={`inline-flex h-8 shrink-0 items-center gap-2 rounded-md border px-3 text-xs font-medium transition-colors ${
                                    !selectedMemberTarget && selectedService?.profileId === svc.profileId
                                      ? 'border-primary bg-primary/10 font-semibold text-foreground'
                                      : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/55 text-foreground/80 hover:text-foreground'
                                  }`}
                                  onClick={() => {
                                    setLogIssuesSeed((cur) => (cur.enabled ? { nonce: cur.nonce + 1, enabled: false } : cur));
                                    openContainerLogs(svc.profileId);
                                  }}
                                >
                                  <span className={`h-1.5 w-1.5 rounded-full ${svc.status === 'running' ? 'bg-ok' : svc.status === 'error' ? 'bg-destructive' : 'bg-muted-foreground/40'}`} />
                                  {shortLabel}
                                  <span className="font-mono text-muted-foreground">:{svc.hostPort || '?'}</span>
                                </button>
                                );
                              })}
                            </div>
                            {services.length > 1 ? (
                              <Button
                                type="button"
                                size="sm"
                                variant={splitLogsOpen ? 'secondary' : 'outline'}
                                className={splitLogsOpen ? 'inline-flex' : 'hidden lg:inline-flex'}
                                title="并排同时观察两个容器的实时标准输出（适合前端 + API 或网关 + 上游联调）"
                                onClick={() => {
                                  if (splitLogsOpen) {
                                    setSplitLogsOpen(false);
                                    setTempWideForSplit(false);
                                  } else {
                                    if (!wideMode) setTempWideForSplit(true);
                                    setSplitLogsOpen(true);
                                  }
                                }}
                                data-testid="toggle-split-container-logs"
                              >
                                <Columns2 />
                                {splitLogsOpen ? '退出双屏' : '双容器对照'}
                              </Button>
                            ) : null}
                            <CopyServiceLogsButton service={selectedLogService} state={filterServiceLogs(serviceLogs, logQuery)} />
                          </div>
                          {memberLogTargets.length > 0 ? (
                            <div className="flex min-w-0 items-center gap-3">
                              <span className="w-14 shrink-0 font-mono text-[0.6875rem] font-semibold uppercase tracking-wide text-indigo-500 dark:text-indigo-400">副本容器</span>
                              <div className="flex min-w-0 flex-1 flex-wrap gap-2">
                                {memberLogTargets.map(({ key, pid, member: m }) => (
                                  <button
                                    key={key}
                                    type="button"
                                    className={`inline-flex h-8 shrink-0 items-center gap-2 rounded-md border px-3 text-xs font-medium transition-colors ${
                                      selectedServiceId === key
                                        ? 'border-indigo-500 bg-indigo-500/10 font-semibold text-foreground'
                                        : 'border-indigo-500/40 bg-indigo-500/[.04] text-foreground/80 hover:text-foreground'
                                    }`}
                                    title={`复制集副本容器 ${pid} · ${m.id}`}
                                    onClick={() => {
                                      setLogIssuesSeed((cur) => (cur.enabled ? { nonce: cur.nonce + 1, enabled: false } : cur));
                                      openContainerLogs(key);
                                    }}
                                  >
                                    <span className={`h-1.5 w-1.5 rounded-full ${m.status === 'running' ? 'bg-ok' : m.status === 'error' ? 'bg-destructive' : 'bg-warn'}`} />
                                    {pid} · {m.id}
                                    <span className="font-mono text-muted-foreground">:{m.hostPort || '?'}</span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          ) : null}
                        </div>
                        {splitLogsOpen && services.length > 1 ? (
                          <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:grid-rows-[auto_minmax(0,1fr)_auto_minmax(0,1fr)] lg:grid-cols-2 lg:grid-rows-[auto_minmax(0,1fr)]">
                            <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 px-3 py-1.5 text-xs lg:col-start-1 lg:row-start-1">
                              <span className="font-semibold text-foreground/85">基准容器</span>
                              <div className="flex flex-wrap items-center gap-1.5">
                                {selectedLogService ? (
                                  <span className="inline-flex items-center gap-1.5 rounded border border-primary/50 bg-primary/10 px-2 py-0.5 font-mono text-[0.6875rem] font-semibold text-foreground">
                                    <span className={`h-1.5 w-1.5 rounded-full ${selectedLogService.status === 'running' ? 'bg-ok' : selectedLogService.status === 'error' ? 'bg-destructive' : 'bg-muted-foreground/40'}`} />
                                    {selectedMemberTarget ? `${selectedMemberTarget.pid} · ${selectedMemberTarget.member.id}` : selectedLogService.profileId}
                                    <span className="text-muted-foreground">:{selectedLogService.hostPort || '?'}</span>
                                  </span>
                                ) : (
                                  <span className="text-muted-foreground">未选择</span>
                                )}
                              </div>
                            </div>
                            <div className="flex min-h-0 flex-col overflow-hidden lg:col-start-1 lg:row-start-2">
                              <ServiceLogsPanel
                                service={selectedLogService}
                                state={serviceLogs}
                                query={logQuery}
                                issueSeed={logIssuesSeed}
                                replica={selectedMemberTarget ? { pid: selectedMemberTarget.pid, memberId: selectedMemberTarget.member.id } : undefined}
                                onRedeployService={canManageConsole && !selectedMemberTarget ? redeploySingleContainer : undefined}
                                redeployBusy={Boolean(branchId && selectedLogService?.profileId && singleRedeployBusy[`${branchId}::${selectedLogService.profileId}`])}
                                onOpenServiceRuntime={canManageConsole && !selectedMemberTarget ? (pid) => { setMaintenanceFocusProfileId(pid); setActiveTab('run'); } : undefined}
                              />
                            </div>
                            <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-2 border-y border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 px-3 py-1.5 text-xs lg:col-start-2 lg:row-start-1 lg:border-l lg:border-t-0">
                              <span className="font-semibold text-foreground/85">对照容器</span>
                              <div className="flex flex-wrap items-center gap-1.5">
                                {services.map((svc, _, arr) => {
                                  const allPids = arr.map((item) => item.profileId);
                                  const shortLabel = formatCompactServicePillLabel(svc.profileId, projectId, allPids);
                                  return (
                                  <button
                                    key={svc.profileId}
                                    type="button"
                                    title={svc.profileId}
                                    onClick={() => void loadSecondaryServiceLogs(svc.profileId)}
                                    className={`rounded border px-2 py-0.5 font-mono text-[0.6875rem] font-medium transition-colors ${
                                      secondaryLogService?.profileId === svc.profileId
                                        ? 'border-primary bg-primary/10 font-semibold text-foreground'
                                        : 'border-[hsl(var(--hairline))] text-foreground/75 hover:text-foreground'
                                    }`}
                                  >
                                    {shortLabel}
                                  </button>
                                  );
                                })}
                                <button
                                  type="button"
                                  className="ml-1 inline-flex items-center rounded p-0.5 text-muted-foreground hover:text-foreground"
                                  title="关闭对照容器"
                                  aria-label="关闭对照容器"
                                  onClick={() => {
                                    setSplitLogsOpen(false);
                                    setTempWideForSplit(false);
                                  }}
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </div>
                            <div className="flex min-h-0 flex-col overflow-hidden lg:col-start-2 lg:row-start-2 lg:border-l lg:border-[hsl(var(--hairline))]">
                              <ServiceLogsPanel
                                service={secondaryLogService}
                                state={secondaryServiceLogs}
                                query={logQuery}
                                onRedeployService={canManageConsole && secondaryLogService ? redeploySingleContainer : undefined}
                                redeployBusy={Boolean(branchId && secondaryLogService?.profileId && singleRedeployBusy[`${branchId}::${secondaryLogService.profileId}`])}
                                onOpenServiceRuntime={canManageConsole && secondaryLogService ? (pid) => { setMaintenanceFocusProfileId(pid); setActiveTab('run'); } : undefined}
                              />
                            </div>
                          </div>
                        ) : (
                          <ServiceLogsPanel
                            service={selectedLogService}
                            state={serviceLogs}
                            query={logQuery}
                            issueSeed={logIssuesSeed}
                            replica={selectedMemberTarget ? { pid: selectedMemberTarget.pid, memberId: selectedMemberTarget.member.id } : undefined}
                            onRedeployService={canManageConsole && !selectedMemberTarget ? redeploySingleContainer : undefined}
                            redeployBusy={Boolean(branchId && selectedLogService?.profileId && singleRedeployBusy[`${branchId}::${selectedLogService.profileId}`])}
                            onOpenServiceRuntime={canManageConsole && !selectedMemberTarget ? (pid) => { setMaintenanceFocusProfileId(pid); setActiveTab('run'); } : undefined}
                          />
                        )}
                      </>
                    )}
                  </section>
                ) : null}

                {activeTab === 'services' ? (
                  inventory.pending || (!resourceSnapshot.length && !branch.resources?.length && (profiles.pending || infra.pending))
                    ? <ContentLoading label="读取资源清单" variant="rows" />
                    : <ResourceConsole
                    key={branch.id}
                    resources={resources}
                    readIncomplete={!!(readFailures['资源清单'] || readFailures['基础设施'])}
                    replicaProfileIds={replicaProfileIds}
                    replicaChipInfo={replicaChipInfo}
                    onQuickReplica={canManageConsole ? quickAddReplicas : undefined}
                    onDbGuard={canManageConsole ? startDbGuard : undefined}
                    dbGuardBusy={dbGuardBusy}
                    selectedResource={selectedResource}
                    initialDetailTab={initialResourceDetailTab}
                    onWorkbenchDismiss={resourceWorkbenchDirect ? onClose : undefined}
                    onOpenDbIsolationSettings={canManageConsole ? () => { setConfigSection('settings'); setActiveTab('config'); } : undefined}
                    onOpenConfigVariables={() => { setConfigSection('variables'); setActiveTab('config'); }}
                    serviceLogs={serviceLogs}
                    branchName={branch.branch}
                    onSelect={(resource) => {
                      setSelectedResourceId(resource.id);
                      if (resource.source === 'app') {
                        const raw = resource.raw as ServiceState;
                        void loadServiceLogs(raw.profileId);
                      }
                    }}
                    onOpenLogs={(resource) => {
                      if (resource.source !== 'app') return;
                      const raw = resource.raw as ServiceState;
                      openContainerLogs(raw.profileId);
                    }}
                    onInfraAction={async (resource, action) => {
                      if (resource.source !== 'infra') return;
                      const raw = resource.raw as BranchResourceInfraInput;
                      await apiRequest(`/api/infra/${encodeURIComponent(raw.id)}/${action}?project=${encodeURIComponent(projectId)}`, { method: 'POST' });
                      onToast?.(`${resource.runtime} 已${action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'}`);
                      void load();
                    }}
                    onExternalAccess={async (resource, input) => {
                      await apiRequest(`/api/branches/${encodeURIComponent(branch.id)}/resources/${encodeURIComponent(resource.id)}/external-access`, {
                        method: 'PUT',
                        body: input,
                      });
                      onToast?.(`${resource.runtime} 外部访问已${input.enabled ? '开启' : '关闭'}`);
                      void load();
                    }}
                    onCreateCloneTask={async (resource, input) => {
                      await apiRequest(`/api/branches/${encodeURIComponent(branch.id)}/resources/${encodeURIComponent(resource.id)}/clone-tasks`, {
                        method: 'POST',
                        body: input,
                      });
                      onToast?.(`${resource.runtime} ${input.mode === 'empty' ? '分支空库' : input.mode === 'connect-existing' ? '外部连接' : '克隆/恢复'}任务已创建`);
                      void load();
                    }}
                    onResetCredentials={async (resource, confirmResourceName) => {
                      await apiRequest(`/api/branches/${encodeURIComponent(branch.id)}/resources/${encodeURIComponent(resource.id)}/credentials/reset`, {
                        method: 'POST',
                        body: { confirmResourceName },
                      });
                      onToast?.(`${resource.runtime} 凭据已重置，依赖应用需要重新部署`);
                      void load();
                    }}
                    onInjectConnection={async (resource) => {
                      const targetResourceIds = resources
                        .filter((item) => item.source === 'app' && (resource.consumers || []).includes(item.serviceName))
                        .map((item) => item.id);
                      await apiRequest(`/api/branches/${encodeURIComponent(branch.id)}/resources/${encodeURIComponent(resource.id)}/inject-connection`, {
                        method: 'POST',
                        body: { targetResourceIds },
                      });
                      onToast?.(`${resource.runtime} 连接变量已注入依赖应用，重新部署后生效`);
                      void load();
                    }}
                    onCopy={async (value) => {
                      await navigator.clipboard.writeText(value);
                      onToast?.('已复制');
                    }}
                  />
                ) : null}

                {/* 总览 = 仪表盘（2026-07-26 用户拍板「让总览像一个总览」）：
                    状态/服务/复制集/版本/CPU/内存/流量 一屏仪表块，不再是文字堆砌 */}
                {branch.deployRuntime?.prebuilt !== false && (branch.ciImageStatus === 'failed' || branch.ciImageStatus === 'waiting') ? (
                  <CiImageNotice branch={branch} expanded className="mx-4 my-2 rounded-lg border border-warn/40 bg-warn-soft p-3 text-sm" />
                ) : null}
                {activeTab === 'overview' ? (
                  <OverviewPanel
                    services={overviewServices}
                    /*
                     * running 优先用 SSE 带回来的实时状态（Codex P2，核对属实）。
                     *
                     * 原来是 `branch.status === 'running' || branchStatus === 'running'`——
                     * 或运算意味着**只要有一边说在跑就算在跑**，而 `branch` 是抽屉打开时
                     * 那一次加载的快照、之后不再更新。分支停掉之后快照仍写着 running，
                     * 于是判断句说「还有服务没起来」、已运行时长继续往上涨，而实际上
                     * 整个分支已经停了。有实时值就用实时值，没有才退回快照。
                     */
                    running={branchStatus ? branchStatus === 'running' : branch.status === 'running'}
                    // 原始七档状态一并传下去：折叠成布尔值会让「正在部署」和「已停机」
                    // 变成同一件事，部署途中总览会谎报「分支未运行」（Codex P2）。
                    lifecycle={branchStatus || branch.status}
                    branchName={branch.branch}
                    commitSha={branch.runningCommitSha || undefined}
                    targetCommitSha={branch.targetCommitSha || undefined}
                    ciImageStatus={branch.ciImageStatus}
                    lastReadyAt={branch.lastReadyAt}
                    lastDeployAt={branch.lastDeployAt}
                    deployDurationMs={latestDeployDurationMs}
                    entries={overviewEntries}
                    entryReadStatus={aliases.pending ? 'loading' : aliases.error ? 'error' : undefined}
                    expectedEntryCount={Math.max(overviewEntries.length, branch.previewUrls?.length ?? 0)}
                    deployments={overviewDeployments}
                    metricSeries={metricSeries}
                    liveStats={liveStats}
                    seriesError={seriesError ?? undefined}
                    metricsReady={metricsState.status === 'ok'}
                    metricsError={metricsState.status === 'error' ? metricsState.message : undefined}
                    replicaSummary={overviewReplicaSummary}
                    infraSummary={overviewInfraSummary}
                    now={now}
                    /*
                     * 轴的长度用服务端实际返回的窗口，不是请求值——网格吸附会把
                     * 30 分钟撑成 31.5 分钟，写死 30 会让峰值对不上刻度。
                     */
                    windowMinutes={seriesMeta
                      ? (seriesMeta.before - seriesMeta.after) / 60_000
                      : HISTORY_WINDOW_MINUTES}
                    bucketSeconds={seriesMeta?.groupSeconds}
                    rangeStart={seriesMeta?.after}
                    rangeEnd={seriesMeta?.before}
                    onRefreshMetrics={() => void loadMetrics()}
                    onConfigureEntries={canManageConsole ? () => setWebEntryConfigOpen(true) : undefined}
                    onOpenDeployments={() => setActiveTab('deployments')}
                    onOpenServiceLogs={(pid) => openContainerLogs(pid)}
                    onOpenServiceRuntime={canManageConsole ? (pid) => {
                      setMaintenanceFocusProfileId(pid);
                      setActiveTab('run');
                    } : undefined}
                    relationSlot={branchId ? <RelationCard branchId={branchId} variant="row" previewUrl={primaryEntryUrl || undefined} expectedServiceCount={overviewServices.length} expectedSubdomainCount={Math.max(0, Math.max(overviewEntries.length, branch.previewUrls?.length ?? 0) - 1)} onConfigure={canManageConsole ? () => setActiveTab('config') : undefined} onOpenRuntime={() => setActiveTab('run')} initialExpanded={initialRelationExpanded} onExpandedRestored={onRelationRestoreConsumed} onFullScreen={onOpenRelations ? expanded => onOpenRelations(branchId, expanded) : undefined} /> : null}
                  />
                ) : null}

                {/* 方案 A：配置页签三分区（读生效值 / 逐 key 溯源 / 写分支行为）——
                    原「变量 / 配置 / 设置」三个近义页签合并，进哪儿不再靠猜 */}
                {activeTab === 'config' ? (
                  <div className="mb-4 inline-flex rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-1">
                    {([
                      ['variables', '生效变量', '当前分支实际生效的环境变量（读，含来源标签）'],
                      ['references', '引用', '指向别的服务、分支或项目的地址；跨项目引用在这里切换分支'],
                      ['inspector', '配置检查器', '逐 key 溯源 + 部署计划'],
                      ['settings', '分支设置', '分支行为设置（写）'],
                    ] as Array<[ConfigSection, string, string]>).map(([key, label, hint]) => (
                      <button
                        key={key}
                        type="button"
                        title={hint}
                        className={`h-8 rounded px-3 text-xs font-medium transition-colors ${configSection === key ? 'bg-[hsl(var(--surface-raised))] font-semibold text-foreground shadow-sm' : 'text-foreground/75 hover:text-foreground'}`}
                        onClick={() => setConfigSection(key)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                ) : null}

                {activeTab === 'config' && configSection === 'variables' ? (
                  <VariablesPanel
                    key={branchId || branch.id}
                    canManageConsole={canManageConsole}
                    state={envState}
                    revealedValues={revealedValues}
                    onToggleReveal={async (k) => {
                      if (!canManageConsole) return;
                      // 已 revealed → 折叠回 mask;未 revealed → 调端点拉明文
                      if (revealedValues.has(k)) {
                        setRevealedValues((cur) => {
                          const next = new Map(cur);
                          next.delete(k);
                          return next;
                        });
                        return;
                      }
                      if (!branchId) return;
                      const forBranch = branchId;
                      const session = drawerSessionRef.current;
                      try {
                        const r = await apiRequest<{ value: string }>(
                          `/api/branches/${encodeURIComponent(forBranch)}/effective-env/reveal?key=${encodeURIComponent(k)}`,
                        );
                        if (branchIdRef.current !== forBranch || drawerSessionRef.current !== session) return;
                        if (r && typeof r.value === 'string') {
                          setRevealedValues((cur) => {
                            const next = new Map(cur);
                            next.set(k, r.value);
                            return next;
                          });
                        }
                      } catch (err) {
                        if (branchIdRef.current !== forBranch || drawerSessionRef.current !== session) return;
                        onToast?.(`显示密钥失败:${err instanceof ApiError ? err.message : String(err)}`);
                      }
                    }}
                    onCopySecret={async (k) => {
                      if (!canManageConsole) return;
                      // 复制 secret:已 revealed 直接用 cache,否则现取 + 复制 +
                      // 不入 cache(用户想"一次性复制"不留显示痕迹)。
                      const cached = revealedValues.get(k);
                      if (cached !== undefined) {
                        await navigator.clipboard.writeText(cached);
                        onToast?.('已复制');
                        return;
                      }
                      if (!branchId) return;
                      const forBranch = branchId;
                      const session = drawerSessionRef.current;
                      try {
                        const r = await apiRequest<{ value: string }>(
                          `/api/branches/${encodeURIComponent(forBranch)}/effective-env/reveal?key=${encodeURIComponent(k)}`,
                        );
                        if (branchIdRef.current !== forBranch || drawerSessionRef.current !== session) return;
                        if (r && typeof r.value === 'string') {
                          await navigator.clipboard.writeText(r.value);
                          onToast?.('已复制(未在界面显示)');
                        }
                      } catch (err) {
                        if (branchIdRef.current !== forBranch || drawerSessionRef.current !== session) return;
                        onToast?.(`复制密钥失败:${err instanceof ApiError ? err.message : String(err)}`);
                      }
                    }}
                    query={envQuery}
                    onQuery={setEnvQuery}
                    onRefresh={() => void loadEnv()}
                    branchId={branchId}
                    projectId={projectId}
                    editorOpen={branchEnvEditorOpen}
                    onToggleEditor={() => { if (canManageConsole) setBranchEnvEditorOpen((current) => !current); }}
                    onEnvChanged={() => {
                      if (branch.status === 'running') {
                        setPendingConfigRestart('分支环境变量覆盖已更新，运行中容器需重新部署后加载新变量。');
                      }
                      void loadEnv();
                    }}
                    onToast={(message) => onToast?.(message)}
                  />
                ) : null}

                {activeTab === 'config' && configSection === 'references' && branchId ? (
                  <Suspense fallback={<ContentLoading variant="panel" label="读取引用关系" />}>
                    <ReferencesPanel key={branchId} branchId={branchId} onToast={onToast} />
                  </Suspense>
                ) : null}

                {activeTab === 'config' && configSection === 'inspector' && branchId ? (
                  <Suspense fallback={<ContentLoading variant="panel" label="读取生效配置" />}>
                    <EffectiveConfigPanel key={branchId} branchId={branchId} onToast={onToast} />
                  </Suspense>
                ) : null}

                {activeTab === 'config' && configSection === 'settings' ? (
                  <SettingsPanel
                    key={branch.id}
                    canManageConsole={canManageConsole}
                    branch={branch}
                    projectId={projectId}
                    busy={currentActionBusy}
                    profileState={profileState}
                    modeSavingProfileId={modeSavingProfileId}
                    confirmDelete={confirmDelete}
                    onConfirmDelete={setConfirmDelete}
                    onRunAction={runBranchAction}
                    onSetProfileDeployMode={setProfileDeployMode}
                    onSetProfileDbScope={setProfileDbScope}
                    onOpenRuntimeMaintenance={canManageConsole ? () => setActiveTab('run') : undefined}
                    onToast={onToast}
                  />
                ) : null}

                {activeTab === 'config' && configSection !== 'settings' ? (
                  <div className="mt-5 shrink-0 text-center text-xs text-muted-foreground">
                    {canManageConsole ? <>需要修改公共构建配置 / 项目环境变量 / 路由规则？打开
                    <a href={`/settings/${encodeURIComponent(projectId)}`} className="ml-1 text-primary hover:underline">项目设置</a>。</> : null}
                    需要独立全页工作区或 Bridge 控制台？打开
                    <a href={fullPageHref} className="ml-1 text-primary hover:underline">分支详情页</a>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>

        {/* Quick action footer：六个页签全程锁定驻留（0px 跳动，切换数据存储等页签不再消失）。 */}
        {branch ? (
          <footer className="cds-branch-detail-footer flex shrink-0 items-center gap-2 border-t border-[hsl(var(--hairline))] bg-[hsl(var(--surface-base))] px-4 py-3">
            {(branch.status === 'idle' || branch.status === 'stopped' || branch.status === 'error') ? (
              <>
                <Button
                  className="cds-branch-detail-footer-primary flex-1"
                  disabled={!!currentActionBusy}
                  title="只把已构建好的容器拉起来（docker restart），不重新拉代码 / 不重建镜像。没有代码变更时用这个，秒级。"
                  onClick={() => void runBranchAction('restart', '重新启动')}
                >
                  {currentActionBusy === 'restart' ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                  {currentActionBusy === 'restart' ? '正在重启…' : '重新启动'}
                </Button>
                <Button
                  variant="outline"
                  className="cds-branch-detail-footer-secondary"
                  disabled={!!currentActionBusy}
                  title="拉取最新代码 + 重新构建镜像 + 重启（有代码变更 / 重启失败时用这个，较慢）。"
                  onClick={() => void runBranchAction('deploy', '部署')}
                >
                  {currentActionBusy === 'deploy' ? <Loader2 className="animate-spin" /> : <Play />}
                  {currentActionBusy === 'deploy' ? '正在部署…' : '重新部署'}
                </Button>
                <Button asChild variant="outline" className="cds-branch-detail-footer-secondary">
                  <a href={fullPageHref}>
                    <ExternalLink />
                    详情页
                  </a>
                </Button>
              </>
            ) : (
              <>
                {previewUrl && canOpenPreview ? (
                  <PreviewActionSplitButton
                    className="cds-branch-detail-footer-primary flex-[2_1_0]"
                    fill
                    previewHref={previewUrl}
                    previewLabel="打开预览"
                    previewTitle="打开预览页"
                    previewAriaLabel="打开预览页"
                    onRelease={canManageConsole && onRelease && branch ? () => onRelease(branch.id) : undefined}
                    releaseDisabled={!canManageConsole || !onRelease}
                  />
                ) : (
                  <Button className="cds-branch-detail-footer-primary flex-[2_1_0]" disabled title={!canOpenPreview ? MEMBER_PREVIEW_MODE_NOTICE : '当前没有可用预览地址'}>
                    <Play />
                    {canOpenPreview ? '等待预览页' : '预览暂不可用'}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  className="cds-branch-detail-footer-secondary"
                  disabled={!!currentActionBusy}
                  title={latestDeployDurationMs ? `拉取最新代码并重新部署（最近一次耗时 ${formatDuration(latestDeployDurationMs)}）` : '拉取最新代码并重新部署当前分支'}
                  onClick={() => void runBranchAction('deploy', '重新部署')}
                >
                  {currentActionBusy === 'deploy' ? <Loader2 className="animate-spin" /> : <Play />}
                  {currentActionBusy === 'deploy' ? '正在部署…' : '重新部署'}
                </Button>
                <div className="cds-branch-detail-footer-secondary flex min-w-0 items-center gap-1.5 sm:contents">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-w-0 flex-1 sm:flex-initial"
                    onClick={() => { setConfigSection('settings'); setActiveTab('config'); }}
                  >
                    <Settings />
                    详细设置
                  </Button>
                  <DropdownMenu
                    align="end"
                    trigger={(
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        className="shrink-0"
                        disabled={!!currentActionBusy}
                        title="更多分支操作"
                        aria-label="更多分支操作"
                      >
                        <MoreHorizontal />
                      </Button>
                    )}
                  >
                    <DropdownLabel>快捷生命周期</DropdownLabel>
                    <DropdownItem onSelect={() => void runBranchAction('restart', '重新启动')}>
                      <RefreshCw className="h-4 w-4 text-muted-foreground" />
                      <span>快速重启（不重建）</span>
                    </DropdownItem>
                    <DropdownItem onSelect={() => void runBranchAction('pull', '拉取最新')}>
                      <GitBranch className="h-4 w-4 text-muted-foreground" />
                      <span>拉取最新代码</span>
                    </DropdownItem>
                    <DropdownDivider />
                    <DropdownLabel>工作台直达</DropdownLabel>
                    <DropdownItem onSelect={() => setActiveTab('deployments')}>
                      <Clock className="h-4 w-4 text-muted-foreground" />
                      <span>提交锁定与版本回滚</span>
                    </DropdownItem>
                    {canManageConsole ? (
                      <DropdownItem onSelect={() => setActiveTab('run')}>
                        <Wrench className="h-4 w-4 text-muted-foreground" />
                        <span>单服务精细操控</span>
                      </DropdownItem>
                    ) : null}
                    <DropdownDivider />
                    <DropdownItem
                      disabled={branch.status !== 'running'}
                      onSelect={() => void runBranchAction('stop', '停止运行')}
                    >
                      <PowerOff className="h-4 w-4 text-muted-foreground" />
                      <span>停止运行</span>
                    </DropdownItem>
                    {canManageConsole ? (
                      <DropdownItem
                        destructive
                        onSelect={() => {
                          setConfigSection('settings');
                          setActiveTab('config');
                          setConfirmDelete(true);
                        }}
                      >
                        <Trash2 className="h-4 w-4" />
                        <span>删除分支…</span>
                      </DropdownItem>
                    ) : null}
                  </DropdownMenu>
                </div>
              </>
            )}
          </footer>
        ) : null}
      </div>
      {branchId && webEntryConfigOpen ? (
        <Suspense fallback={<ContentLoading variant="panel" label="读取入口配置" />}>
          <WebEntryConfigDialog
            key={branchId}
            open
            branchId={branchId}
            onClose={() => setWebEntryConfigOpen(false)}
            onSaved={(message) => {
              onToast?.(message);
              // 入口卡的数据来自 /subdomain-aliases，重拉一次才能看到刚配的入口
              void load();
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
  return typeof document === 'undefined' ? drawer : createPortal(drawer, document.body);
}

function DeploymentVersionLedger({
  versions,
  currentVersionId,
  busyVersionId,
  disabled,
  onDeploy,
}: {
  versions: DeploymentVersionSummary[];
  currentVersionId?: string;
  busyVersionId: string | null;
  disabled: boolean;
  onDeploy: (version: DeploymentVersionSummary, rollback: boolean) => void;
}): JSX.Element | null {
  if (versions.length === 0) return null;
  const visible = versions.slice(0, 5);

  return (
    <section className="overflow-hidden rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))]">
      <header className="flex items-center justify-between gap-3 border-b border-[hsl(var(--hairline))] px-4 py-3">
        <div>
          <h4 className="text-sm font-semibold">不可变部署版本</h4>
          <p className="mt-0.5 text-xs text-muted-foreground">可复用版本直接启动既有产物，不再重新拉取和编译源码。</p>
        </div>
        <span className="shrink-0 text-xs text-muted-foreground">最近 {visible.length} 个</span>
      </header>
      <div className="divide-y divide-[hsl(var(--hairline))]">
        {visible.map((version) => {
          const reusable = version.profiles.length > 0 && version.profiles.every((profile) => profile.reusable);
          const isCurrent = version.id === currentVersionId;
          const blockedReason = version.profiles.find((profile) => !profile.reusable)?.reuseBlockedReason;
          const busy = busyVersionId === version.id;
          return (
            <div key={version.id} className="px-4 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="font-mono text-xs font-semibold text-foreground" title={version.id}>{version.id.slice(0, 15)}</span>
                  <span className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 font-mono text-[0.6875rem] text-muted-foreground">{version.commitSha.slice(0, 7)}</span>
                  {isCurrent ? <span className="rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[0.6875rem] font-semibold text-primary">当前版本</span> : null}
                  <span className={`rounded border px-1.5 py-0.5 text-[0.6875rem] ${reusable ? 'border-ok/30 bg-ok-soft text-ok' : 'border-warn/30 bg-warn-soft text-warn'}`}>
                    {reusable ? '产物可复用' : '仅记录'}
                  </span>
                  <span className="text-xs text-muted-foreground">{version.profiles.length} 个服务 · {new Date(version.createdAt).toLocaleString()}</span>
                </div>
                {reusable ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={disabled || busyVersionId !== null}
                    onClick={() => onDeploy(version, !isCurrent)}
                  >
                    {busy ? <Loader2 className="animate-spin" /> : <RotateCw />}
                    {isCurrent ? '重新部署此版本' : '回滚到此版本'}
                  </Button>
                ) : null}
              </div>
              {!reusable && blockedReason ? (
                <p className="mt-1.5 break-words text-xs leading-5 text-warn">{blockedReason}</p>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function DeploymentRunLedger({
  runs,
  currentRunId,
  now,
}: {
  runs: DeploymentRunSummary[];
  currentRunId?: string;
  now: number;
}): JSX.Element | null {
  if (runs.length === 0) return null;
  const visible = runs.slice(0, 5);

  return (
    <section className="overflow-hidden rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))]">
      <header className="flex items-center justify-between gap-3 border-b border-[hsl(var(--hairline))] px-4 py-3">
        <div>
          <h4 className="text-sm font-semibold">部署记录</h4>
          <p className="mt-0.5 text-xs text-muted-foreground">查看部署进度、中断环节和处理建议。</p>
        </div>
        <span className="shrink-0 text-xs text-muted-foreground">最近 {visible.length} 次</span>
      </header>
      <div className="divide-y divide-[hsl(var(--hairline))]">
        {visible.map((run, index) => {
          const meta = deploymentRunStatusMeta(run);
          const ciFailure = run.failure?.owner === 'external' && run.failure.code.startsWith('upstream.ci.');
          const buildUrl = ciFailure ? run.failure?.evidenceRefs?.find(ref => /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(ref)) : undefined;
          const message = ciFailure ? 'GitHub Actions 构建未成功，本次部署未进入启动阶段。'
            : run.failure?.summary || run.latestEvent?.message || '等待部署事件';
          return (
            <div key={run.id} className="px-4 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className={`rounded border px-2 py-0.5 text-xs font-medium ${meta.className}`}>{meta.label}</span>
                  <span className="font-mono text-xs text-muted-foreground" title={run.id}>{run.id.slice(0, 15)}</span>
                  {run.id === currentRunId ? <span className="rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[0.6875rem] font-semibold text-primary">分支当前运行</span> : null}
                  <span className="text-xs font-medium text-foreground/85">{deploymentRunTriggerLabel(run.trigger)}</span>
                  {run.commitSha ? <span className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 font-mono text-[0.6875rem] text-muted-foreground">{run.commitSha.slice(0, 7)}</span> : null}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {run.status === 'queued'
                    ? <span className="text-warn">已等 {formatDuration(now - Date.parse(run.startedAt))}</span>
                    : null}
                  <span>事件 {run.eventCount}</span>
                  {run.executorId ? <span>执行器 {run.executorId}</span> : null}
                  <span>{new Date(run.updatedAt).toLocaleString()}</span>
                </div>
              </div>
              <p className={`mt-1.5 break-words text-xs leading-5 ${run.status === 'failed' ? 'font-medium text-destructive' : 'text-muted-foreground'}`}>
                {message}
              </p>
              {run.failure?.suggestedAction && run.phase !== 'artifact-wait-ended' && !run.failure.code.startsWith('registry.') ? (
                <p className="mt-1 break-words text-xs leading-5 text-warn">
                  建议: {run.failure.suggestedAction}
                </p>
              ) : null}
              {buildUrl ? (
                <a className="mr-4 mt-1 inline-block text-xs text-primary underline" href={buildUrl} target="_blank" rel="noreferrer">
                  查看 GitHub 构建记录
                </a>
              ) : null}
              {run.status === 'failed' ? <RunDiagnosisDisclosure run={run} newest={index === 0} /> : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function RunDiagnosisDisclosure({ run, newest }: { run: DeploymentRunSummary; newest: boolean }) {
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? newest;
  return (
    <>
      <button type="button" aria-expanded={open} className="mt-2 text-xs text-primary hover:underline"
        onClick={() => setExpanded(!open)}>{open ? '收起诊断' : '查看中断链路'}</button>
      {open ? <DeploymentRunDiagnosis runId={run.id} commit={run.commitSha} /> : null}
    </>
  );
}

function DeploymentRunDiagnosis({ runId, commit }: { runId: string; commit?: string }): JSX.Element {
  const [diagnosis, setDiagnosis] = useState<DeploymentDiagnosisResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [aiState, setAiState] = useState<{ status: 'idle' | 'loading' | 'ready' | 'error'; message?: string }>({ status: 'idle' });

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    apiRequest<{ diagnosis: DeploymentDiagnosisResponse }>(`/api/deployment-runs/${encodeURIComponent(runId)}/diagnosis`)
      .then((response) => { if (!cancelled) setDiagnosis(response.diagnosis); })
      .catch(() => { /* 旧服务端无结构化诊断时保留 run.failure 展示 */ })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [runId]);

  const explainWithAi = useCallback(async () => {
    setAiState({ status: 'loading', message: '正在准备结构化事实' });
    try {
      const response = await fetch(apiUrl(`/api/deployment-runs/${encodeURIComponent(runId)}/diagnosis/stream?ai=1`), {
        credentials: 'include',
        headers: { Accept: 'text/event-stream' },
      });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const consume = (block: string): void => {
        const eventName = block.match(/^event:\s*(.+)$/m)?.[1]?.trim() || 'message';
        const dataText = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
        if (!dataText) return;
        const data = JSON.parse(dataText) as any;
        if (eventName === 'facts-ready') setAiState({ status: 'loading', message: '结构化事实已就绪' });
        if (eventName === 'ai-stage') setAiState({ status: 'loading', message: data.message || 'AI Gateway 正在解释' });
        if (eventName === 'complete') {
          setDiagnosis(data as DeploymentDiagnosisResponse);
          const ai = (data as DeploymentDiagnosisResponse).ai;
          if (ai.status === 'ready' && ai.explanation) setAiState({ status: 'ready' });
          else if (ai.status === 'disabled') setAiState({ status: 'idle' });
          else if (ai.status === 'failed') setAiState({ status: 'error', message: ai.error || 'AI 解释失败' });
        }
      };
      while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() || '';
        for (const block of blocks) consume(block);
        if (done) break;
      }
      if (buffer.trim()) consume(buffer);
    } catch (err) {
      setAiState({ status: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  }, [runId]);

  if (loading) return <ContentLoading label="读取结构化诊断" variant="rows" />;
  if (!diagnosis) return <p className="mt-2 text-xs text-muted-foreground">暂时无法读取诊断，请收起后重新打开。</p>;
  const failure = diagnosis.failure;
  return (
    <div className="mt-3 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-3">
      {diagnosis.path ? (
        <DeploymentFailurePath path={diagnosis.path} runId={runId} code={failure?.code} commit={commit} />
      ) : (
        <div className="text-xs leading-5">
          <p>{failure?.code || diagnosis.headline}</p>
          {diagnosis.actions.map(action => <p key={action} className="text-muted-foreground">{action}</p>)}
        </div>
      )}
      {diagnosis.ai.explanation ? (
        <div className="mt-3 border-t border-[hsl(var(--hairline))] pt-3 text-xs leading-5">
          <div className="font-semibold">AI 解释</div>
          <p className="mt-1 text-muted-foreground">{diagnosis.ai.explanation.summary}</p>
          {diagnosis.ai.explanation.actions.map((action) => <div key={action} className="mt-1 text-muted-foreground">{action}</div>)}
        </div>
      ) : null}
      {diagnosis.ai.status !== 'disabled' ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => void explainWithAi()} disabled={aiState.status === 'loading'}>
            {aiState.status === 'loading' ? <Loader2 className="animate-spin" /> : <Braces />}
            {aiState.status === 'loading' ? aiState.message || 'AI 正在解释' : 'AI 解释'}
          </Button>
          {aiState.status === 'error' ? <span className="text-xs text-warn">{aiState.message}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

function deploymentRunStatusMeta({ status, phase, failure }: DeploymentRunSummary): { label: string; className: string } {
  if (status === 'running') return { label: '部署成功', className: 'border-ok/30 bg-ok-soft text-ok' };
  if (status === 'failed') return {
    label: failure?.code.startsWith('upstream.ci.') ? failure.summary
      : failure?.code === 'registry.authentication_required' ? '缺少拉取凭据'
      : failure?.code === 'registry.access_denied' ? '镜像访问被拒'
      : failure?.code === 'deployment.artifact_verification_stalled' ? '镜像核验中断'
      : failure?.code === 'deployment.artifact_conflict' ? '镜像未通过核验'
      : failure?.code === 'config.artifact_unresolved' ? '部署配置不完整'
      : phase === 'artifact-wait-ended' ? '等待部署产物超时' : '部署失败',
    className: 'border-destructive/30 bg-destructive/10 text-destructive',
  };
  if (status === 'cancelled') return { label: '已取消', className: 'border-slate-500/30 bg-slate-500/10 text-slate-600 dark:text-slate-300' };
  const labels: Record<Exclude<DeploymentRunStatus, 'running' | 'failed' | 'cancelled'>, string> = {
    pending: '已受理',
    queued: phase === 'artifact-wait' ? '等待部署产物' : phase === 'artifact-ready' ? '等待部署资源' : '等待前序部署',
    preparing: '准备中',
    building: '构建中',
    starting: '启动中',
    verifying: '验证中',
  };
  return { label: labels[status], className: 'border-info/30 bg-info-soft text-info' };
}

function deploymentRunTriggerLabel(trigger: DeploymentRunSummary['trigger']): string {
  const labels: Record<DeploymentRunSummary['trigger'], string> = {
    webhook: 'Webhook',
    manual: '手动',
    retry: '自动重试',
    scheduler: '调度器',
    system: '系统',
  };
  return labels[trigger];
}

// 保留旧版小卡片实现，供后续可能的页面引用（Week 4.7 抽屉部署 tab
// 已迁移到 ActiveDeployment + HistoryRow，不再渲染本组件）。
export function DeploymentCard({
  deployment,
  now,
  onOpenLogs,
}: {
  deployment: BranchDeploymentItem;
  now: number;
  onOpenLogs: (deployment: BranchDeploymentItem) => void;
}): JSX.Element {
  const stages = deploymentStages(deployment.log);
  const duration = formatDuration((deployment.finishedAt || now) - deployment.startedAt);
  const statusIcon = deployment.status === 'running'
    ? <Loader2 className="h-4 w-4 animate-spin" />
    : deployment.status === 'success'
      ? <CheckCircle2 className="h-4 w-4" />
      : <AlertCircle className="h-4 w-4" />;

  return (
    <div className={`overflow-hidden rounded-md border transition-colors hover:border-primary/45 ${deployment.status === 'error' ? 'border-destructive/35 bg-destructive/5' : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/70'}`}>
      <button
        type="button"
        className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-[hsl(var(--surface-raised))]/60"
        onClick={() => onOpenLogs(deployment)}
      >
        <span className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border ${deploymentStatusClass(deployment.status)}`}>
          {statusIcon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate text-sm font-semibold">{deploymentKindLabel(deployment.kind)}</span>
            {deployment.commitSha ? <span className="font-mono text-xs text-muted-foreground">{deployment.commitSha.slice(0, 7)}</span> : null}
          </span>
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">{deployment.message}</span>
        </span>
        <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
          <Clock className="h-3.5 w-3.5" />
          {duration}
        </span>
      </button>

      <div className="border-t border-[hsl(var(--hairline))] px-4 py-3">
        <div className="flex min-w-0 items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap gap-1.5">
            {stages.length > 0 ? stages.map((stage) => (
              <span key={stage} className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-base))] px-2 py-0.5 text-[0.6875rem] text-muted-foreground">
                {stage}
              </span>
            )) : (
              <span className="truncate text-xs text-muted-foreground">{deployment.lastStep || '等待部署事件'}</span>
            )}
          </div>
          <span className="shrink-0 text-xs text-primary">查看日志</span>
        </div>
        {deployment.suggestion ? (
          <div className="mt-3 rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-xs leading-5 text-warn">
            {deployment.suggestion}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function textMatchesQuery(text: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return text.toLowerCase().includes(q);
}

function filterServiceLogs(state: ServiceLogsState, query: string): ServiceLogsState {
  if (state.status !== 'ok' || !query.trim()) return state;
  const lines = (state.logs || '').split(/\r?\n/).filter((line) => textMatchesQuery(line, query));
  return { ...state, logs: lines.join('\n') };
}

// 2026-05-18: 分支系统日志（生命周期时间线）。每条带时间戳 + 事件类型徽标
// + 触发者 + 原因，最新在前。这是用户排查"分支莫名其妙停止"的主入口：
// 崩溃 / 调度器降温 / janitor 回收 / 用户手动停止 / auto-restart 都会留痕。
function systemLogTypeMeta(type: string): { label: string; cls: string } {
  switch (type) {
    case 'deploy': return { label: '部署', cls: 'border-ok/30 bg-ok-soft text-ok' };
    case 'deploy-failed': return { label: '部署失败', cls: 'border-destructive/30 bg-destructive/10 text-destructive' };
    case 'pull': return { label: '拉取', cls: 'border-info/30 bg-info-soft text-info' };
    case 'stop': return { label: '停止', cls: 'border-warn/30 bg-warn-soft text-warn' };
    case 'restart': return { label: '重启', cls: 'border-info/30 bg-info-soft text-info' };
    case 'crash': return { label: '崩溃', cls: 'border-destructive/30 bg-destructive/10 text-destructive' };
    case 'branch-created': return { label: '新建', cls: 'border-ok/30 bg-ok-soft text-ok' };
    case 'branch-deleted': return { label: '回收', cls: 'border-warn/30 bg-warn-soft text-warn' };
    default: return { label: type, cls: 'border-border bg-muted text-muted-foreground' };
  }
}

function SystemLogsPanel({ state, query }: { state: SystemLogsState; query: string }): JSX.Element {
  if (state.status === 'loading') {
    return <div>
      {state.retrying ? <p className="px-3 pt-3 text-xs text-muted-foreground" role="status">
        {state.retrying === 'timeout' ? '首次读取超时，正在重试一次…' : '未收到有效响应，正在重试一次…'}
      </p> : null}
      <ContentLoading label="加载系统日志" variant="log" />
    </div>;
  }
  if (state.status === 'error') {
    return <div className={`${DETAIL_LOG_EMPTY_CLASS} text-destructive`}>加载失败：{state.message}</div>;
  }
  if (state.status === 'idle') return <div className={DETAIL_LOG_EMPTY_CLASS}>切换到此页签后加载。</div>;
  const q = query.trim().toLowerCase();
  const rows = (q
    ? state.logs.filter((e) =>
        (e.note || '').toLowerCase().includes(q) ||
        (e.actor || '').toLowerCase().includes(q) ||
        e.type.toLowerCase().includes(q))
    : state.logs);
  if (rows.length === 0) {
    return (
      <div className={DETAIL_LOG_EMPTY_CLASS}>
        {q ? '没有匹配的系统日志。' : '本分支还没有生命周期事件记录。部署 / 停止 / 崩溃 / 回收发生后会在这里显示。'}
      </div>
    );
  }
  return (
    <div className={`${DETAIL_LOG_VIEWPORT_CLASS} divide-y divide-[hsl(var(--hairline))]`}>
      {rows.map((e) => {
        const meta = systemLogTypeMeta(e.type);
        return (
          <div key={e.id} className="px-4 py-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`rounded border px-2 py-0.5 ${meta.cls}`}>{meta.label}</span>
              <span className="text-muted-foreground">{formatDeployTimestamp(e.at)}</span>
              {e.actor ? <span className="rounded border border-[hsl(var(--hairline))] px-1.5 py-0.5 text-muted-foreground">{e.actor}</span> : null}
            </div>
            {e.note ? <div className="mt-1.5 leading-5 text-foreground">{e.note}</div> : null}
          </div>
        );
      })}
    </div>
  );
}

function dispatchActionLabel(action: GithubWebhookDelivery['dispatchAction']): string {
  switch (action) {
    case 'queued': return '已排队';
    case 'deploy': return '触发部署';
    case 'branch-created': return '新建分支';
    case 'ignored': return '已忽略';
    case 'skipped': return '已跳过';
    case 'error': return '错误';
    default: return action;
  }
}

function dispatchActionClass(action: GithubWebhookDelivery['dispatchAction']): string {
  switch (action) {
    case 'queued': return 'border-info/40 bg-info-soft text-info';
    case 'deploy':
    case 'branch-created':
      return 'border-ok/30 bg-ok-soft text-ok';
    case 'error':
      return 'border-destructive/35 bg-destructive/10 text-destructive';
    case 'ignored':
    case 'skipped':
    default:
      return 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground';
  }
}

function triggerLogSearchText(item: GithubWebhookDelivery): string {
  return [
    item.receivedAt,
    item.event,
    item.repoFullName,
    item.ref,
    item.commitSha,
    item.commitMessage,
    item.actor,
    item.branchId,
    item.dispatchAction,
    item.dispatchReason,
    item.deployDispatched ? 'deployDispatched 派发部署' : '',
    item.deployDispatchError,
    item.deployDedupSkipped ? 'deployDedupSkipped 去重跳过' : '',
    item.selfStatusBroadcast ? 'selfStatusBroadcast 左下角更新提示' : '',
    item.error,
  ].filter(Boolean).join(' ');
}

function formatDeployTimestamp(value?: string | null): string {
  if (!value) return '等待首次成功部署';
  const ts = new Date(value).getTime();
  if (!Number.isFinite(ts)) return '等待首次成功部署';
  return new Date(ts).toLocaleString();
}

function branchOriginInsight(branch: BranchDetailData): { label: string; summary: string; className: string } {
  if (branch.githubRepoFullName || branch.githubCommitSha) {
    return {
      label: 'Webhook 关联',
      summary: branch.githubRepoFullName
        ? `最近由 ${branch.githubRepoFullName} 的 GitHub 事件或关联提交驱动`
        : '该分支带有 GitHub 提交元数据，可在 Webhook 日志中追溯触发记录',
      className: 'border-info/35 bg-info-soft text-info',
    };
  }
  if ((branch.deployCount || 0) > 0 || (branch.pullCount || 0) > 0 || (branch.stopCount || 0) > 0) {
    return {
      label: '手动操作',
      summary: '该分支没有 GitHub webhook 元数据，通常来自页面按钮、API、CDS CLI 或人工重部署',
      className: 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground',
    };
  }
  return {
    label: '待配置',
    summary: '还没有部署/拉取记录，也没有 webhook 关联。建议先检查项目设置，再执行首次部署',
    className: 'border-warn/35 bg-warn-soft text-warn',
  };
}

function idleBranchExplanation(branch: BranchDetailData): string {
  if ((branch.stopCount || 0) > 0) {
    return '当前没有运行中的容器。该分支存在停止记录（手动停止 / 调度器降温 / 容器崩溃 / janitor 回收 / webhook 触发）——具体"谁停的、何时、为什么"见「日志」页签的「系统日志」。没有代码变更点「重新启动」秒级拉起；要拉新代码重建点「重新部署」。';
  }
  if ((branch.deployCount || 0) === 0) {
    return '当前没有运行中的容器，也没有成功部署记录。派发失败原因见「日志」页签的「Webhook」/「系统日志」；点击下方「重新部署」会拉取当前代码并启动首次部署。';
  }
  return '当前没有运行中的容器。最近成功部署时间以上方「最近部署」为准；停止 / 崩溃 / 回收的来源见「日志」页签的「系统日志」。没有代码变更点「重新启动」，要重建点「重新部署」。';
}

function TriggerLogsPanel({
  state,
  query,
  branch,
  onLoadMore,
}: {
  state: TriggerLogsState;
  query: string;
  branch: BranchDetailData;
  onLoadMore?: () => void;
}): JSX.Element {
  if (state.status === 'idle' || state.status === 'loading') {
    return (
      <div className={DETAIL_LOG_EMPTY_CLASS}>
        <LoadingBlock label="加载 Webhook 日志" />
      </div>
    );
  }
  if (state.status === 'error') {
    return <div className={`${DETAIL_LOG_EMPTY_CLASS} items-start py-5`}><ErrorBlock message={state.message} /></div>;
  }

  const rows = state.deliveries.filter((item) => textMatchesQuery(triggerLogSearchText(item), query));
  if (rows.length === 0) {
    const origin = branchOriginInsight(branch);
    return (
      <div className={`${DETAIL_LOG_VIEWPORT_CLASS} space-y-3 px-5 py-8 text-sm leading-6 text-muted-foreground`}>
        <div>
          {query
            ? '没有匹配的 Webhook 日志。'
            : '最近 1000 条 GitHub webhook 投递里没有命中这个分支。'}
        </div>
        {!query ? (
          <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-2 text-xs leading-5">
            <div className="font-medium text-foreground">来源判断：{origin.label}</div>
            <div className="mt-1">{origin.summary}</div>
            <div className="mt-1">
              如果你期望它由 push 自动触发，请到「项目设置 → GitHub」确认仓库已绑定且自动部署开启；
              如果它是手动创建的，切到「部署」或「日志」查看执行状态即可。
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className={`${DETAIL_LOG_VIEWPORT_CLASS} p-3`}>
      <div className="mb-3 flex flex-wrap items-center gap-2 px-1 text-xs text-muted-foreground">
        <span>匹配 {state.filteredTotal}</span>
        <span>全量 {state.total}</span>
      </div>
      <div className="space-y-2">
        {rows.map((item) => {
          const time = item.receivedAt ? new Date(item.receivedAt).toLocaleString() : '-';
          return (
            <div
              key={item.id}
              className={`rounded-md border px-3 py-2 ${
                item.dispatchAction === 'error'
                  ? 'border-destructive/35 bg-destructive/5'
                  : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45'
              }`}
            >
              <div className="mb-2 flex min-w-0 flex-wrap items-center gap-2 text-[0.6875rem] text-muted-foreground">
                <span className={`rounded border px-1.5 py-0.5 ${dispatchActionClass(item.dispatchAction)}`}>
                  {dispatchActionLabel(item.dispatchAction)}
                </span>
                <span>{item.event}</span>
                <span>{time}</span>
                <span className="font-mono">{item.durationMs}ms</span>
              </div>

              <div className="grid gap-1.5 text-xs">
                <div className="flex min-w-0 flex-wrap gap-x-3 gap-y-1">
                  {item.repoFullName ? <span className="min-w-0 truncate font-mono">{item.repoFullName}</span> : null}
                  {item.ref ? <span className="min-w-0 truncate font-mono text-muted-foreground">{item.ref}</span> : null}
                  {item.commitSha ? <span className="font-mono text-muted-foreground">{item.commitSha.slice(0, 7)}</span> : null}
                  {item.actor ? <span className="text-muted-foreground">@{item.actor}</span> : null}
                </div>

                <div className="flex min-w-0 flex-wrap gap-1.5">
                  <span className={`rounded border px-1.5 py-0.5 ${item.signatureValid ? 'border-ok/30 bg-ok-soft text-ok' : 'border-destructive/35 bg-destructive/10 text-destructive'}`}>
                    验签{item.signatureValid ? '通过' : '失败'}
                  </span>
                  {item.deployDispatched ? (
                    <span className="rounded border border-ok/30 bg-ok-soft px-1.5 py-0.5 text-ok">已派发部署</span>
                  ) : null}
                  {item.deployDispatchError ? (
                    <span className="rounded border border-destructive/35 bg-destructive/10 px-1.5 py-0.5 text-destructive">派发失败</span>
                  ) : null}
                  {item.deployDedupSkipped && item.dispatchAction !== 'queued' ? (
                    <span className="rounded border border-warn/30 bg-warn-soft px-1.5 py-0.5 text-warn">重复触发已去重</span>
                  ) : null}
                  {item.selfStatusBroadcast ? (
                    <span className="rounded border border-info/30 bg-info-soft px-1.5 py-0.5 text-info">左下角更新提示已刷新</span>
                  ) : null}
                  {item.branchId ? <span className="rounded border border-[hsl(var(--hairline))] px-1.5 py-0.5 font-mono text-muted-foreground">{item.branchId}</span> : null}
                </div>

                {item.dispatchReason ? (
                  <div className="whitespace-pre-wrap break-words text-muted-foreground">{item.dispatchReason}</div>
                ) : null}
                {item.deployDispatchError ? (
                  <div className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-destructive">
                    部署未启动：{item.deployDispatchError}
                  </div>
                ) : null}
                {item.commitMessage ? (
                  <div className="line-clamp-2 break-words text-muted-foreground">{item.commitMessage}</div>
                ) : null}
                {item.error ? (
                  <div className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-destructive">{item.error}</div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
      {/*
        2026-05-14: 分页加载更多。后端 buffer 上限 1000 条，每页 20。
        用户反复反馈"webhook 看不到历史"——这里给出累计条数 + 加载更多按钮。
      */}
      {state.hasMore || state.loadingMore ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[hsl(var(--hairline))] pt-3 text-xs text-muted-foreground">
          <span>
            已加载 {state.deliveries.length} / {state.filteredTotal} 条匹配（buffer 上限 1000）
          </span>
          <button
            type="button"
            className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-3 py-1 text-xs hover:border-[hsl(var(--hairline-strong))] disabled:opacity-60"
            onClick={() => onLoadMore?.()}
            disabled={!state.hasMore || !!state.loadingMore}
          >
            {state.loadingMore ? '加载中...' : '加载更早 20 条'}
          </button>
        </div>
      ) : state.deliveries.length > 0 ? (
        <div className="mt-3 border-t border-[hsl(var(--hairline))] pt-3 text-xs text-muted-foreground">
          已展示全部 {state.deliveries.length} 条
        </div>
      ) : null}
    </div>
  );
}

function BuildLogsPanel({ logs, query, selection }: { logs: OperationLog[]; query: string; selection: BuildLogSelection | null }): JSX.Element {
  if (selection) {
    const rows = selection.lines
      .map((line, index) => ({ key: `${selection.startedAt || selection.title}-${index}`, text: line }))
      .filter((row) => textMatchesQuery(row.text, query));
    const time = selection.startedAt ? new Date(selection.startedAt).toLocaleString() : '';

    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="shrink-0 border-b border-[hsl(var(--hairline))] px-4 py-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className={`rounded border px-2 py-0.5 text-xs font-semibold ${statusClass(selection.status)}`}>{statusLabel(selection.status)}</span>
            <span className="min-w-0 truncate text-sm font-semibold">{selection.title}</span>
            {selection.commitSha ? <span className="font-mono text-xs font-medium text-muted-foreground">{selection.commitSha.slice(0, 7)}</span> : null}
          </div>
          <div className="mt-1.5 flex min-w-0 flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {time ? <span>{time}</span> : null}
            {selection.message ? <span className="min-w-0 truncate">{selection.message}</span> : null}
          </div>
        </div>
        <div className={`${DETAIL_LOG_VIEWPORT_CLASS} bg-[hsl(var(--code-bg))]`}>
          <div className="grid grid-cols-[9.375rem_minmax(0,1fr)] border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/55 px-4 py-2 text-xs font-semibold text-foreground/80">
            <span>时间</span>
            <span>输出内容</span>
          </div>
          {rows.length === 0 ? (
            <div className={DETAIL_LOG_EMPTY_CLASS}>{query ? '没有匹配的构建日志。' : '这条部署还没有日志。'}</div>
          ) : (
            <div className="divide-y divide-[hsl(var(--hairline))]">
              {rows.map((row) => (
                <div key={row.key} className="grid grid-cols-[9.375rem_minmax(0,1fr)] gap-3 px-4 py-2 text-xs">
                  <span className="font-mono font-medium text-muted-foreground">{time || '-'}</span>
                  <pre className="min-w-0 whitespace-pre-wrap break-words font-mono text-xs font-medium leading-[1.45rem] text-[hsl(var(--code-fg))]">{row.text}</pre>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  const rows = logs
    .slice()
    .reverse()
    .flatMap((log) => {
      const timestamp = log.startedAt ? new Date(log.startedAt).toLocaleString() : '-';
      const events = (log.events || []).slice(-40).reverse();
      if (events.length === 0) {
        const line = `${timestamp} ${log.type} ${log.status}`;
        return textMatchesQuery(line, query) ? [{ key: `${log.startedAt}-${log.type}`, status: log.status, time: timestamp, text: line }] : [];
      }
      return events.map((event, index) => ({
        key: `${log.startedAt}-${log.type}-${event.timestamp || index}-${index}`,
        status: event.status,
        time: event.timestamp ? new Date(event.timestamp).toLocaleString() : timestamp,
        text: `[${event.status}] ${event.title || event.step}${event.log ? ` - ${event.log}` : ''}`,
      })).filter((row) => textMatchesQuery(`${row.time} ${row.text}`, query));
    });

  if (rows.length === 0) {
    return <div className={DETAIL_LOG_EMPTY_CLASS}>{query ? '没有匹配的构建日志。' : '还没有构建记录。'}</div>;
  }

  return (
    <div className={`${DETAIL_LOG_VIEWPORT_CLASS} p-3`}>
      <div className="space-y-2">
        {rows.map((row) => (
          <div key={row.key} className={`rounded-md border px-3 py-2 ${row.status === 'error' ? 'border-destructive/35 bg-destructive/5' : 'border-[hsl(var(--hairline))] bg-[hsl(var(--code-bg))]'}`}>
            <div className="mb-1 flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <span className={`rounded border px-1.5 py-0.5 font-semibold ${statusClass(row.status)}`}>{statusLabel(row.status)}</span>
              <span>{row.time}</span>
            </div>
            <pre className="whitespace-pre-wrap font-mono text-xs font-medium leading-[1.45rem] text-[hsl(var(--code-fg))]">{row.text}</pre>
          </div>
        ))}
      </div>
    </div>
  );
}

type ResourceAction = 'start' | 'stop' | 'restart';
type ResourcePermissionRole = 'member' | 'developer' | 'admin';
type ResourcePermissionAction =
  | 'resource-restart'
  | 'external-temporary-access'
  | 'external-policy-admin'
  | 'database-clone'
  | 'database-connect-existing'
  | 'backup-create'
  | 'backup-restore'
  | 'credentials-reset'
  | 'connection-inject'
  | 'data-clear'
  | 'data-write'
  | 'resource-delete';

interface ResourcePermissionSummary {
  role: ResourcePermissionRole;
  productionLike: boolean;
  actions: Record<ResourcePermissionAction, {
    allowed: boolean;
    requiredRole: ResourcePermissionRole;
    reason?: string;
  }>;
}

function resourcePermissionAllows(permissions: ResourcePermissionSummary | null, action: ResourcePermissionAction): boolean {
  if (!permissions) return false;
  return permissions.actions[action]?.allowed === true;
}

function resourcePermissionReason(permissions: ResourcePermissionSummary | null, action: ResourcePermissionAction): string {
  if (!permissions) return '权限信息加载中';
  return permissions.actions[action]?.reason || `需要 ${permissions.actions[action]?.requiredRole || 'developer'} 权限`;
}

export function formatResourcePermissionRoleLabel(role: ResourcePermissionRole | string | null | undefined): string {
  if (role === 'admin') return '系统管理员';
  if (role === 'developer') return '开发者权限';
  if (role === 'member') return '只读成员';
  return '权限待确认';
}

export function formatResourceChipPresentation(resource: Pick<BranchResource, 'serviceName' | 'displayName' | 'runtime' | 'port' | 'containerPort'>): {
  title: string;
  subtitle: string;
} {
  const portValue = resource.port || resource.containerPort;
  const portToken = `:${portValue || '?'}`;
  const rawName = (resource.serviceName || resource.displayName || resource.runtime || '').trim();
  const strippedName = portValue
    ? rawName.replace(new RegExp(`\\s*:${portValue}$`), '').trim()
    : rawName;
  const title = strippedName || resource.runtime;
  const runtimeTrim = (resource.runtime || '').trim();
  const hasRuntimeInTitle = runtimeTrim
    ? title.toLowerCase().includes(runtimeTrim.toLowerCase())
    : true;
  return {
    title,
    subtitle: hasRuntimeInTitle ? portToken : `${runtimeTrim} · ${portToken}`,
  };
}

export function formatResourceHeadingWithPort(resource: Pick<BranchResource, 'displayName' | 'serviceName' | 'port' | 'containerPort'>): string {
  const portValue = resource.port || resource.containerPort;
  const portToken = `:${portValue || '?'}`;
  const base = (resource.displayName || resource.serviceName || '').trim();
  if (!base) return portToken;
  if (portValue && new RegExp(`:${portValue}\\b`).test(base)) return base;
  return `${base} · ${portToken}`;
}

export function formatMongoTargetLabel(database?: string, collection?: string, loading = false): string {
  const db = (database || '').trim();
  const coll = (collection || '').trim();
  if (!db || db === '-') {
    return loading ? '正在读取数据库列表…' : '尚未选择数据库';
  }
  if (!coll || coll === '-') {
    return `${db}（请选择或暂无集合）`;
  }
  return `${db}.${coll}`;
}

function resourceInitialDetailTab(
  resource: BranchResource | null,
  requested?: BranchResourceDetailTab | null,
): BranchResourceDetailTab {
  if (!resource || !requested) return 'overview';
  if (resource.runtime === 'SQL Server' && requested === 'backups') return 'overview';
  if (resource.kind === 'app' && (requested === 'data' || requested === 'backups')) return 'overview';
  return requested;
}

function ResourceConsole({
  resources,
  readIncomplete = false,
  replicaProfileIds,
  replicaChipInfo,
  onQuickReplica,
  onDbGuard,
  dbGuardBusy,
  selectedResource,
  initialDetailTab,
  onWorkbenchDismiss,
  onOpenDbIsolationSettings,
  onOpenConfigVariables,
  serviceLogs,
  branchName,
  onSelect,
  onOpenLogs,
  onInfraAction,
  onExternalAccess,
  onCreateCloneTask,
  onResetCredentials,
  onInjectConnection,
  onCopy,
}: {
  resources: BranchResource[];
  readIncomplete?: boolean;
  /** 已复制集化（含运行成员）的 profileId 集合 —— 卡片加堆叠徽章特殊标识 */
  replicaProfileIds?: Set<string>;
  /** 芯片级复制集信息：成员数 + 是否有启动中成员（光环动画） */
  replicaChipInfo?: Record<string, { members: number; provisioning: boolean }>;
  /** Railway 式芯片「+」：一键加 N 个当前版本副本 */
  onQuickReplica?: (profileId: string, count: number) => Promise<void> | void;
  /** 数据库保护罩：锁按钮一键克隆隔离副本 */
  onDbGuard?: (infraId: string) => Promise<void> | void;
  /** 正在克隆的 infraId（芯片环绕动画依据） */
  dbGuardBusy?: Record<string, boolean>;
  selectedResource: BranchResource | null;
  initialDetailTab?: BranchResourceDetailTab | null;
  /* 直达工作台时由抽屉传入：关掉工作台 = 关掉整个抽屉，退回分支列表。 */
  onWorkbenchDismiss?: () => void;
  onOpenDbIsolationSettings?: () => void;
  onOpenConfigVariables?: () => void;
  serviceLogs: ServiceLogsState;
  branchName: string;
  onSelect: (resource: BranchResource) => void;
  onOpenLogs: (resource: BranchResource) => void;
  onInfraAction: (resource: BranchResource, action: ResourceAction) => Promise<void>;
  onExternalAccess: (resource: BranchResource, input: ResourceExternalAccessInput) => Promise<void>;
  onCreateCloneTask: (resource: BranchResource, input: ResourceCloneInput) => Promise<void>;
  onResetCredentials: (resource: BranchResource, confirmResourceName: string) => Promise<void>;
  onInjectConnection: (resource: BranchResource) => Promise<void>;
  onCopy: (value: string) => Promise<void>;
}): JSX.Element {
  const statefulResources = useMemo(
    () => resources.filter((resource) => resource.kind !== 'app'),
    [resources],
  );
  const [resourceScope, setResourceScope] = useState<'stateful' | 'all'>('stateful');
  const effectiveScope: 'stateful' | 'all' =
    statefulResources.length === 0 || selectedResource?.kind === 'app'
      ? 'all'
      : resourceScope;
  const visibleResources = effectiveScope === 'stateful' ? statefulResources : resources;
  const groups = useMemo(() => {
    const order = ['app', 'database', 'cache', 'queue', 'storage', 'service'] as const;
    return order
      .map((kind) => ({ kind, items: visibleResources.filter((resource) => resource.kind === kind) }))
      .filter((group) => group.items.length > 0);
  }, [visibleResources]);
  const [detailTab, setDetailTab] = useState<BranchResourceDetailTab>(() => resourceInitialDetailTab(selectedResource, initialDetailTab));
  // 菜单锚点带屏幕坐标：菜单经 createPortal 挂 body（验收 P1-2：渲染在
  // overflow-x-auto 芯片行内会被裁剪到肉眼不可见，frontend-modal 规则第 2 条）
  const [plusMenuFor, setPlusMenuFor] = useState<{ id: string; anchor: HTMLButtonElement } | null>(null);
  const plusAnchor = useMemo(() => ({ current: plusMenuFor?.anchor ?? null }), [plusMenuFor]);
  const [resourceMutation, setResourceMutation] = useState<string | null>(null);
  const [infraActionPrompt, setInfraActionPrompt] = useState<ResourceConfirmDialogState | null>(null);
  const [permissionState, setPermissionState] = useState<{
    status: 'idle' | 'loading' | 'ok' | 'error';
    resourceId?: string;
    permissions: ResourcePermissionSummary | null;
    message?: string;
  }>({ status: 'idle', permissions: null });

  /* chip 横条的滑动提示：只有「右边确实还有东西」时才盖那层渐变。
     常驻渐变会在资源不多、根本不需要滑的时候平白糊掉最后一个 chip。 */
  const chipScrollerRef = useRef<HTMLDivElement | null>(null);
  const [chipScrollHint, setChipScrollHint] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const updateChipScrollHint = useCallback(() => {
    const el = chipScrollerRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    setChipScrollHint({ left: el.scrollLeft > 4, right: max > 4 && el.scrollLeft < max - 4 });
  }, []);
  useEffect(() => {
    updateChipScrollHint();
    const el = chipScrollerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => updateChipScrollHint());
    ro.observe(el);
    return () => ro.disconnect();
  }, [updateChipScrollHint, resources.length]);

  useEffect(() => {
    setDetailTab(resourceInitialDetailTab(selectedResource, initialDetailTab));
  }, [initialDetailTab, selectedResource?.id]);

  useEffect(() => {
    if (!selectedResource?.branchId) {
      setPermissionState({ status: 'idle', permissions: null });
      return;
    }
    let cancelled = false;
    setPermissionState({ status: 'loading', resourceId: selectedResource.id, permissions: null });
    apiRequest<ResourcePermissionSummary>(
      `/api/branches/${encodeURIComponent(selectedResource.branchId)}/resources/${encodeURIComponent(selectedResource.id)}/permissions`,
    )
      .then((permissions) => {
        if (!cancelled) setPermissionState({ status: 'ok', resourceId: selectedResource.id, permissions });
      })
      .catch((err) => {
        if (!cancelled) {
          setPermissionState({
            status: 'error',
            resourceId: selectedResource.id,
            permissions: null,
            message: err instanceof ApiError ? err.message : String(err),
          });
        }
      });
    return () => { cancelled = true; };
  }, [selectedResource?.branchId, selectedResource?.id]);

  if (resources.length === 0) {
    return (
      <section className="cds-surface-raised cds-hairline px-5 py-8 text-sm text-muted-foreground">
        {readIncomplete ? '资源清单尚未确认，请重试读取；不能据此判断是否已部署资源。' : '当前分支还没有资源。先部署分支，CDS 会把应用容器、数据库、缓存和中间件统一展示在这里。'}
      </section>
    );
  }

  const tabs = selectedResource?.kind === 'app'
    ? [
      ['overview', '概览'],
      ['connection', '连接'],
      ['variables', '变量'],
      ['metrics', '指标'],
      ['logs', '日志'],
      ['settings', '设置'],
    ] as const
    : [
      ['overview', '概览'],
      ['connection', '连接'],
      ['data', '数据'],
      ['backups', '备份'],
      ['variables', '变量'],
      ['metrics', '指标'],
      ['logs', '日志'],
      ['settings', '设置'],
    ] as const;
  const currentPermissions = permissionState.resourceId === selectedResource?.id ? permissionState.permissions : null;
  const canRestartResource = resourcePermissionAllows(currentPermissions, 'resource-restart');

  return (
    <section className="cds-surface-raised cds-hairline overflow-hidden">
      <header className="border-b border-[hsl(var(--hairline))] px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold">数据存储（{visibleResources.length}）</h3>
            {statefulResources.length > 0 ? (
              <div className="inline-flex rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-0.5 text-[0.6875rem]">
                <button
                  type="button"
                  className={`rounded px-2 py-0.5 font-medium transition-colors ${
                    effectiveScope === 'stateful'
                      ? 'bg-[hsl(var(--surface-raised))] text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                  onClick={() => {
                    setResourceScope('stateful');
                    if (selectedResource?.kind === 'app' && statefulResources[0]) {
                      onSelect(statefulResources[0]);
                    }
                  }}
                >
                  存储与中间件 ({statefulResources.length})
                </button>
                <button
                  type="button"
                  className={`rounded px-2 py-0.5 font-medium transition-colors ${
                    effectiveScope === 'all'
                      ? 'bg-[hsl(var(--surface-raised))] text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                  onClick={() => setResourceScope('all')}
                >
                  全部含应用 ({resources.length})
                </button>
              </div>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {onOpenDbIsolationSettings ? (
              <button
                type="button"
                className="inline-flex h-6 items-center gap-1 rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/65 px-2 text-[0.6875rem] font-medium text-primary transition-colors hover:border-primary/40 hover:bg-primary/10"
                onClick={onOpenDbIsolationSettings}
              >
                <Settings className="h-3 w-3" />
                数据库隔离策略
              </button>
            ) : null}
            {selectedResource ? (
              <span className="inline-flex h-6 items-center rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 px-2 text-[0.6875rem] text-muted-foreground">
                {permissionState.status === 'loading'
                  ? '权限读取中'
                  : permissionState.status === 'error'
                    ? '权限待确认'
                    : formatResourcePermissionRoleLabel(currentPermissions?.role)}
              </span>
            ) : null}
          </div>
        </div>
      </header>

      {/* 方案 B（2026-09-01 用户选定）：底色不动，靠分层把「糊在一起」拆开——
          chip 区自成一个凹陷带、分区标题带竖分隔、chip 抬到 raised 层。
          右侧渐变是滑动提示：横向还有内容时才出现，让人知道这条能滑。 */}
      <div className="relative border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/60 px-4 py-2.5">
        {/* 纵向内边距不是装饰：overflow-x:auto 会把纵轴一并变成裁剪轴，而 chip 右上角的
            「加副本 / 保护罩」小圆钮挂在 -top-1、选中态还有 1px 外环——没有这段留白，
            它们连同 chip 的第一行文字一起被切掉（2026-09-01 用户截图）。 */}
        <div
          ref={chipScrollerRef}
          onScroll={updateChipScrollHint}
          className="flex gap-3 overflow-x-auto px-1 pb-2 pt-2 [scrollbar-width:thin]"
        >
          {groups.map((group) => (
            <div key={group.kind} className="flex shrink-0 items-center gap-2 pr-1">
              <span className="shrink-0 border-r border-[hsl(var(--hairline-strong))] pr-3 text-[0.6875rem] font-bold uppercase tracking-[0.1em] text-foreground/70">
                {resourceKindLabel(group.kind)}
              </span>
              {group.items.map((resource) => {
                const chipPresentation = formatResourceChipPresentation(resource);
                const active = selectedResource?.id === resource.id;
                const profileId = resource.source === 'app' ? ((resource.raw as ServiceState | undefined)?.profileId ?? '') : '';
                const chipInfo = profileId ? replicaChipInfo?.[profileId] : undefined;
                // 复制集特殊标识：卡片带靛蓝描边 + 堆叠图标；有启动中成员时光环脉冲
                const isReplicaSet = !!profileId && !!replicaProfileIds?.has(profileId);
                const canQuickReplica = resource.source === 'app' && resource.kind === 'app' && !!onQuickReplica;
                // 数据库保护罩入口：仅 database 类 infra 芯片；克隆中环绕脉冲动画
                const infraId = resource.source === 'infra' ? ((resource.raw as { id?: string } | undefined)?.id ?? '') : '';
                const canGuard = !!infraId && !!onDbGuard && supportsBranchDatabase(resource);
                const guarding = !!infraId && !!dbGuardBusy?.[infraId];
                return (
                  <span key={resource.id} className="relative inline-flex shrink-0">
                    <button
                      type="button"
                      className={`inline-flex min-h-[2.75rem] min-w-[8.25rem] max-w-[12.75rem] shrink-0 items-center gap-2 rounded-md border px-2.5 py-1.5 text-left leading-tight transition-colors ${
                        active
                          ? 'border-primary bg-primary/12 shadow-[0_0_0_1px_hsl(var(--primary)/.35)]'
                          : 'border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] shadow-[shadow:var(--shadow-chip)] hover:bg-[hsl(var(--accent))]'
                      } ${resource.access === 'external' ? 'ring-1 ring-info/30' : ''} ${
                        isReplicaSet ? 'ring-1 ring-indigo-500/45' : ''
                      } ${chipInfo?.provisioning ? 'animate-pulse ring-2 ring-indigo-400/60' : ''} ${
                        guarding ? 'animate-pulse ring-2 ring-ok/70' : ''
                      } ${canQuickReplica || canGuard ? 'pr-7' : ''}`}
                      onClick={() => onSelect(resource)}
                      title={`${resource.displayName}\n${resource.serviceName}${isReplicaSet ? `\n复制集：${(chipInfo?.members ?? 0) + 1} 个实例并排运行` : ''}`}
                    >
                      <ResourceIcon resource={resource} className="h-5 w-5 shrink-0" />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1 truncate text-xs font-semibold">
                          <span className="truncate">{chipPresentation.title}</span>
                          {isReplicaSet ? (
                            <span className="inline-flex items-center gap-0.5 text-indigo-500">
                              <Layers className="h-3 w-3 shrink-0" />
                              <span className="text-[0.625rem] font-bold tabular-nums">x{(chipInfo?.members ?? 0) + 1}</span>
                            </span>
                          ) : null}
                        </span>
                        <span className="block truncate font-mono text-[0.6875rem] text-muted-foreground">{chipPresentation.subtitle}</span>
                      </span>
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusRailClass(resource.status)}`} />
                    </button>
                    {canQuickReplica ? (
                      <button
                        type="button"
                        className="absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full border border-indigo-500/50 bg-indigo-500/15 text-indigo-500 transition-colors hover:bg-indigo-500 hover:text-white"
                        title="加副本（当前版本再起实例，自动均分流量）"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (plusMenuFor?.id === resource.id) { setPlusMenuFor(null); return; }
                          setPlusMenuFor({ id: resource.id, anchor: e.currentTarget });
                        }}
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    ) : null}
                    {canGuard ? (
                      <button
                        type="button"
                        disabled={guarding}
                        className="absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full border border-ok/50 bg-ok-soft text-ok transition-colors hover:bg-ok hover:text-status-ink disabled:opacity-60"
                        title={guarding ? '正在整库克隆隔离副本…' : '保护罩：一键把当前库克隆成隔离副本（保留在数据快照列表，可随时删除）'}
                        onClick={(e) => { e.stopPropagation(); void onDbGuard?.(infraId); }}
                      >
                        {guarding ? <Loader2 className="h-3 w-3 animate-spin" /> : <Lock className="h-3 w-3" />}
                      </button>
                    ) : null}
                    {plusMenuFor?.id === resource.id ? (
                      <AnchoredPopover open anchorRef={plusAnchor} widthRem={10} align="end" onDismiss={() => setPlusMenuFor(null)} role="menu" aria-label="添加副本"
                        className="z-[300] rounded-md border border-[hsl(var(--hairline))] bg-background shadow-lg"
                      >
                        <div className="border-b border-[hsl(var(--hairline))] px-3 py-1.5 text-[0.6875rem] text-muted-foreground">加几个副本？</div>
                        {[1, 2, 3].map((n) => (
                          <button
                            key={n}
                            type="button" role="menuitem"
                            className="flex w-full items-center justify-between px-3 py-2 text-left text-xs transition-colors hover:bg-indigo-500/10"
                            onClick={() => { setPlusMenuFor(null); void onQuickReplica?.(profileId, n); }}
                          >
                            <span>{n} 个副本</span>
                            <span className="text-[0.625rem] text-muted-foreground">确认</span>
                          </button>
                        ))}
                      </AnchoredPopover>
                    ) : null}
                  </span>
                );
              })}
            </div>
          ))}
        </div>
        {chipScrollHint.left ? (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-3 left-0 w-10 bg-gradient-to-r from-[hsl(var(--surface-sunken))] to-transparent"
          />
        ) : null}
        {chipScrollHint.right ? (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-3 right-0 w-12 bg-gradient-to-l from-[hsl(var(--surface-sunken))] to-transparent"
          />
        ) : null}
      </div>

      <div className="min-h-[20rem] min-w-0">
        {selectedResource ? (
          <>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-b border-[hsl(var(--hairline))] px-4 py-3">
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]">
                    <ResourceIcon resource={selectedResource} className="h-5 w-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-semibold text-foreground">{selectedResource.displayName}</span>
                      <span className={`inline-flex h-5 items-center gap-1 rounded border px-1.5 text-[0.6875rem] font-semibold ${statusClass(selectedResource.status)}`}>
                        <span className={`h-1.5 w-1.5 rounded-full ${statusRailClass(selectedResource.status)}`} />
                        {resourceStatusLabel(selectedResource.status)}
                      </span>
                    </div>
                    <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
                      <span className="truncate">{selectedResource.serviceName}</span>
                      <span>·</span>
                      <span>{selectedResource.source === 'infra' ? '共享存储 / 中间件' : '应用服务容器'}</span>
                      <span>·</span>
                      <span className="inline-flex items-center gap-1">
                        {resourceAccessIcon(selectedResource)}
                        {selectedResource.access === 'external' ? '公网直连已开' : '容器内网访问'}
                      </span>
                      {selectedResource.containerName ? (
                        <button
                          type="button"
                          onClick={() => void onCopy(selectedResource.containerName!)}
                          className="inline-flex items-center gap-1 rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/55 px-1.5 py-0.5 font-mono text-[0.6875rem] text-muted-foreground transition-colors hover:border-[hsl(var(--hairline-strong))] hover:text-foreground"
                          title="点击复制容器名称"
                        >
                          <span className="max-w-[13rem] truncate">{selectedResource.containerName}</span>
                          <Copy className="h-3 w-3 shrink-0" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap justify-end gap-1.5">
                  {selectedResource.source === 'app' ? (
                    <Button type="button" size="sm" variant="outline" onClick={() => onOpenLogs(selectedResource)}>
                      <Terminal />
                      查看日志
                    </Button>
                  ) : (
                    <>
                      {selectedResource.kind !== 'app' && detailTab !== 'data' ? (
                        <Button type="button" size="sm" variant="default" onClick={() => setDetailTab('data')}>
                          <Database />
                          数据工作台
                        </Button>
                      ) : null}
                      {selectedResource.status !== 'running' ? (
                        <Button type="button" size="sm" variant="default" disabled={!canRestartResource} title={!canRestartResource ? resourcePermissionReason(currentPermissions, 'resource-restart') : undefined} onClick={() => void onInfraAction(selectedResource, 'start')}>
                          <Play />
                          启动实例
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!canRestartResource}
                        title={!canRestartResource ? resourcePermissionReason(currentPermissions, 'resource-restart') : undefined}
                        onClick={() => {
                          if (selectedResource.source === 'infra') {
                            const expected = selectedResource.serviceName || selectedResource.displayName;
                            setInfraActionPrompt({
                              kind: 'confirm-name',
                              title: `重启项目共享底座 ${selectedResource.displayName}`,
                              description: '该实例为项目级共享存储/中间件，重启期间会短暂中断当前项目下所有共用它的运行中分支连接。请输入实例名确认重启。',
                              expectedName: expected,
                              confirmLabel: '确认重启共享实例',
                              destructive: false,
                              onConfirm: async () => { await onInfraAction(selectedResource, 'restart'); },
                            });
                          } else {
                            void onInfraAction(selectedResource, 'restart');
                          }
                        }}
                      >
                        <RefreshCw />
                        重启
                      </Button>
                      {selectedResource.status === 'running' ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={!canRestartResource}
                          title={!canRestartResource ? resourcePermissionReason(currentPermissions, 'resource-restart') : undefined}
                          onClick={() => {
                            if (selectedResource.source === 'infra') {
                              const expected = selectedResource.serviceName || selectedResource.displayName;
                              setInfraActionPrompt({
                                kind: 'confirm-name',
                                title: `停止项目共享底座 ${selectedResource.displayName}`,
                                description: '警告：该实例为项目级共享存储/中间件，停止后当前项目下所有依赖它的运行中分支均会断连报错。如仅想停止单个分支，请使用底部栏「停止运行」。确认停止共享底座请输入实例名。',
                                expectedName: expected,
                                confirmLabel: '确认停止共享实例',
                                destructive: true,
                                onConfirm: async () => { await onInfraAction(selectedResource, 'stop'); },
                              });
                            } else {
                              void onInfraAction(selectedResource, 'stop');
                            }
                          }}
                        >
                          <Square />
                          停止
                        </Button>
                      ) : null}
                    </>
                  )}
                </div>
              </div>

              <div className="flex gap-1 overflow-x-auto border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/25 px-3">
                {tabs.filter(([key]) => key !== 'backups' || selectedResource.runtime !== 'SQL Server').map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={`relative h-9 shrink-0 px-3 text-xs font-medium transition-colors ${detailTab === key ? 'font-semibold text-foreground' : 'text-foreground/75 hover:text-foreground'}`}
                    onClick={() => setDetailTab(key)}
                  >
                    {label}
                    {detailTab === key ? <span className="absolute inset-x-2 bottom-0 h-0.5 bg-primary" /> : null}
                  </button>
                ))}
              </div>

              <div className="p-4">
                {detailTab === 'overview' ? (
                  <ResourceOverview
                    resource={selectedResource}
                    branchName={branchName}
                    onSwitchTab={setDetailTab}
                    onCopy={onCopy}
                    onOpenConfigVariables={onOpenConfigVariables}
                  />
                ) : null}
                {detailTab === 'connection' ? (
                  <ResourceConnection
                    resource={selectedResource}
                    onRead={() => setDetailTab('data')}
                    permissions={currentPermissions}
                    externalBusy={resourceMutation === `${selectedResource.id}:external`}
                    resetBusy={resourceMutation === `${selectedResource.id}:credentials`}
                    injectBusy={resourceMutation === `${selectedResource.id}:inject`}
                    onCopy={onCopy}
                    onToggleExternalAccess={async (input) => {
                      setResourceMutation(`${selectedResource.id}:external`);
                      try {
                        await onExternalAccess(selectedResource, input);
                      } finally {
                        setResourceMutation(null);
                      }
                    }}
                    onResetCredentials={async (confirmResourceName) => {
                      setResourceMutation(`${selectedResource.id}:credentials`);
                      try {
                        await onResetCredentials(selectedResource, confirmResourceName);
                      } finally {
                        setResourceMutation(null);
                      }
                    }}
                    onInjectConnection={async () => {
                      setResourceMutation(`${selectedResource.id}:inject`);
                      try {
                        await onInjectConnection(selectedResource);
                      } finally {
                        setResourceMutation(null);
                      }
                    }}
                  />
                ) : null}
                {detailTab === 'data' ? <ResourceDataPanel key={`${selectedResource.branchId}:${selectedResource.id}:${selectedResource.runtime}`} resource={selectedResource} onWorkbenchDismiss={onWorkbenchDismiss} /> : null}
                {detailTab === 'backups' ? (
                  <ResourceBackupsPanel
                    resource={selectedResource}
                    permissions={currentPermissions}
                    busy={resourceMutation?.startsWith(`${selectedResource.id}:clone:`) || false}
                    onCreateCloneTask={async (input) => {
                      setResourceMutation(`${selectedResource.id}:clone:${input.mode}`);
                      try {
                        await onCreateCloneTask(selectedResource, input);
                      } finally {
                        setResourceMutation(null);
                      }
                    }}
                  />
                ) : null}
                {detailTab === 'variables' ? <ResourceVariablesPanel resource={selectedResource} onCopy={onCopy} onOpenConfigVariables={onOpenConfigVariables} /> : null}
                {detailTab === 'metrics' ? <ResourceMetricsPanel resource={selectedResource} /> : null}
                {detailTab === 'logs' ? (
                  selectedResource.source === 'app'
                    ? <ServiceLogsPanel service={selectedResource.raw as ServiceState} state={serviceLogs} />
                    : <ResourceLogsPanel resource={selectedResource} />
                ) : null}
                {detailTab === 'settings' ? <ResourceSettingsPanel resource={selectedResource} permissions={currentPermissions} /> : null}
              </div>
              <ResourcePromptDialog prompt={infraActionPrompt} onClose={() => setInfraActionPrompt(null)} />
            </>
          ) : null}
      </div>
    </section>
  );
}

export function ResourceOverview({
  resource,
  branchName,
  onSwitchTab,
  onCopy,
  onOpenConfigVariables,
}: {
  resource: BranchResource;
  branchName: string;
  onSwitchTab: (tab: BranchResourceDetailTab) => void;
  onCopy: (value: string) => Promise<void>;
  onOpenConfigVariables?: () => void;
}): JSX.Element {
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const copyWithFeedback = (key: string, value: string) => {
    void onCopy(value).then(() => {
      setCopiedField(key);
      window.setTimeout(() => setCopiedField((cur) => (cur === key ? null : cur)), 1400);
    });
  };
  const hostPortStr = resource.port ? `:${resource.port}` : null;
  const containerPortStr = resource.containerPort ? `:${resource.containerPort}` : null;
  const consumers = resource.consumers || [];
  const dependsOn = resource.dependsOn || [];

  return (
    <div className="space-y-3.5" data-testid="resource-overview-cockpit">
      {resource.errorMessage ? (
        <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-xs leading-5 text-destructive">
          {resource.errorMessage}
        </div>
      ) : null}

      {/* 高频任务直达栏：点开实例第一屏立刻能查数据、拿连接串、做克隆或看监控，告别空灰条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/50 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {resource.kind !== 'app' ? (
            <Button type="button" size="sm" variant="default" onClick={() => onSwitchTab('data')}>
              <Table2 />
              浏览与查询数据
            </Button>
          ) : null}
          <Button type="button" size="sm" variant="outline" onClick={() => onSwitchTab('connection')}>
            <ExternalLink />
            {resource.runtime === 'SQL Server' ? '连接方式' : '连接与本地通行证'}
          </Button>
          {supportsBranchDatabase(resource) ? (
            <Button type="button" size="sm" variant="outline" onClick={() => onSwitchTab('backups')}>
              <Database />
              克隆与快照备份
            </Button>
          ) : null}
          <Button type="button" size="sm" variant="ghost" onClick={() => onSwitchTab('metrics')}>
            实时指标
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => onSwitchTab('logs')}>
            容器日志
          </Button>
        </div>

        {resource.internalUrl ? (
          <button
            type="button"
            onClick={() => copyWithFeedback('internal-url', resource.internalUrl!)}
            className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-2.5 font-mono text-xs text-foreground transition-colors hover:border-primary/45"
            title={`点击复制容器内网连接地址：${resource.internalUrl}`}
          >
            <span className="max-w-[14rem] truncate">{resource.internalUrl}</span>
            {copiedField === 'internal-url' ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-ok" /> : <Copy className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
          </button>
        ) : null}
      </div>

      {/* 3×2 高密度事实矩阵：替代原先 6 根横跨全宽、不可复制的松散灰条 */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
        <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 px-3 py-2.5">
          <div className="text-[0.6875rem] font-medium text-muted-foreground">引擎与分类</div>
          <div className="mt-1 flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <span>{resourceKindLabel(resource.kind)}</span>
            <span className="text-muted-foreground">/</span>
            <span className="font-mono">{resource.runtime}</span>
          </div>
        </div>

        <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 px-3 py-2.5">
          <div className="text-[0.6875rem] font-medium text-muted-foreground">宿主机映射端口</div>
          <div className="mt-1 flex items-center justify-between gap-1.5">
            <span className="font-mono text-xs font-semibold text-foreground">{hostPortStr || '未暴露'}</span>
            {hostPortStr ? (
              <button
                type="button"
                onClick={() => copyWithFeedback('host-port', String(resource.port))}
                className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-[hsl(var(--surface-raised))] hover:text-foreground"
                title="复制宿主机端口号"
              >
                {copiedField === 'host-port' ? <CheckCircle2 className="h-3 w-3 text-ok" /> : <Copy className="h-3 w-3" />}
              </button>
            ) : null}
          </div>
        </div>

        <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 px-3 py-2.5">
          <div className="text-[0.6875rem] font-medium text-muted-foreground">容器内端口与边界</div>
          <div className="mt-1 flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <span className="font-mono">{containerPortStr || '-'}</span>
            <span className="text-muted-foreground">·</span>
            <span className={resource.access === 'external' ? 'text-warn' : 'text-muted-foreground'}>
              {resource.access === 'external' ? '公网可达' : '仅内网'}
            </span>
          </div>
        </div>

        <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 px-3 py-2.5">
          <div className="text-[0.6875rem] font-medium text-muted-foreground">运行容器标识</div>
          <div className="mt-1 flex items-center justify-between gap-1.5">
            <span className="min-w-0 truncate font-mono text-xs font-semibold text-foreground" title={resource.containerName || '-'}>
              {resource.containerName || '-'}
            </span>
            {resource.containerName ? (
              <button
                type="button"
                onClick={() => copyWithFeedback('container', resource.containerName!)}
                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-[hsl(var(--surface-raised))] hover:text-foreground"
                title="复制容器名"
              >
                {copiedField === 'container' ? <CheckCircle2 className="h-3 w-3 text-ok" /> : <Copy className="h-3 w-3" />}
              </button>
            ) : null}
          </div>
        </div>

        <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 px-3 py-2.5">
          <div className="text-[0.6875rem] font-medium text-muted-foreground">所属分支与共享域</div>
          <div className="mt-1 flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <span className="truncate font-mono">{branchName}</span>
            <span className="shrink-0 rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-1.5 py-0.5 text-[0.625rem] font-medium text-muted-foreground">
              {resource.source === 'infra' ? '项目共享底座' : '分支独立容器'}
            </span>
          </div>
        </div>

        <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 px-3 py-2.5">
          <div className="text-[0.6875rem] font-medium text-muted-foreground">关联连接环境变量</div>
          <div className="mt-1 flex items-center justify-between gap-1.5 text-xs">
            <span className="font-semibold text-foreground">
              {resource.envKeys.length > 0 ? `${resource.envKeys.length} 个注入键` : '按服务配置引用'}
            </span>
            <button
              type="button"
              onClick={() => (resource.envKeys.length > 0 ? onSwitchTab('variables') : onOpenConfigVariables?.())}
              className="font-medium text-primary hover:underline"
            >
              查看变量
            </button>
          </div>
        </div>
      </div>

      {/* 依赖拓扑胶囊卡：直观展示哪些业务容器正在消费该存储 */}
      {(consumers.length > 0 || dependsOn.length > 0) ? (
        <div className="rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/25 px-3.5 py-2.5 text-xs">
          {consumers.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-semibold text-foreground">消费此资源的分支服务（{consumers.length}）：</span>
                {consumers.map((app) => (
                  <span key={app} className="inline-flex items-center gap-1 rounded border border-primary/30 bg-primary/10 px-2 py-0.5 font-mono text-[0.6875rem] font-semibold text-foreground">
                    {app}
                  </span>
                ))}
              </div>
              <span className="text-[0.6875rem] text-muted-foreground">重置凭据或切换分支库后，重新部署上述服务即可载入新连接</span>
            </div>
          ) : null}
          {dependsOn.length > 0 ? (
            <div className={`flex flex-wrap items-center gap-1.5 ${consumers.length > 0 ? 'mt-2 border-t border-[hsl(var(--hairline))] pt-2' : ''}`}>
              <span className="font-semibold text-foreground">上游依赖资源：</span>
              {dependsOn.map((dep) => (
                <span key={dep} className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-2 py-0.5 font-mono text-[0.6875rem] text-foreground">
                  {dep}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

interface ResourceTcpCapability {
  enabled: boolean;
  host: string;
  reason?: string;
  passportEnabled?: boolean;
}

type ResourceConfirmDialogState =
  | {
      kind: 'confirm-name';
      title: string;
      description: string;
      expectedName: string;
      confirmLabel: string;
      destructive?: boolean;
      onConfirm: (typedName: string) => Promise<void> | void;
    }
  | {
      kind: 'target-database';
      title: string;
      description: string;
      defaultName: string;
      confirmLabel: string;
      onConfirm: (targetDbName: string) => Promise<void> | void;
    }
  | {
      kind: 'connect-existing';
      title: string;
      description: string;
      defaultAlias: string;
      onConfirm: (connectionString: string, aliasName: string) => Promise<void> | void;
    };

function ResourcePromptDialog({
  prompt,
  onClose,
}: {
  prompt: ResourceConfirmDialogState | null;
  onClose: () => void;
}): JSX.Element | null {
  const [primaryValue, setPrimaryValue] = useState('');
  const [secondaryValue, setSecondaryValue] = useState('');
  const [revealSecret, setRevealSecret] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!prompt) return;
    setSubmitting(false);
    setRevealSecret(false);
    if (prompt.kind === 'target-database') {
      setPrimaryValue(prompt.defaultName);
      setSecondaryValue('');
    } else if (prompt.kind === 'connect-existing') {
      setPrimaryValue('');
      setSecondaryValue(prompt.defaultAlias);
    } else {
      setPrimaryValue('');
      setSecondaryValue('');
    }
  }, [prompt]);

  if (!prompt) return null;

  const canSubmit =
    prompt.kind === 'confirm-name'
      ? primaryValue.trim() === prompt.expectedName
      : prompt.kind === 'target-database'
        ? primaryValue.trim().length > 0
        : primaryValue.trim().length > 0;

  async function handleSubmit(): Promise<void> {
    if (!prompt || !canSubmit || submitting) return;
    setSubmitting(true);
    try {
      if (prompt.kind === 'confirm-name') {
        await prompt.onConfirm(primaryValue.trim());
      } else if (prompt.kind === 'target-database') {
        await prompt.onConfirm(primaryValue.trim());
      } else {
        await prompt.onConfirm(
          primaryValue.trim(),
          secondaryValue.trim() || prompt.defaultAlias,
        );
      }
      onClose();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !submitting) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{prompt.title}</DialogTitle>
          <DialogDescription>{prompt.description}</DialogDescription>
        </DialogHeader>
        {prompt.kind === 'confirm-name' ? (
          <div className="space-y-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/60 px-3 py-2">
              <span className="text-muted-foreground">确认资源标识：</span>
              <code className="font-mono font-semibold text-foreground">{prompt.expectedName}</code>
              <button
                type="button"
                className="ml-auto rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-2 py-0.5 text-[0.6875rem] font-medium text-primary transition-colors hover:border-primary/45"
                onClick={() => setPrimaryValue(prompt.expectedName)}
              >
                一键填入
              </button>
            </div>
            <input
              type="text"
              value={primaryValue}
              onChange={(event) => setPrimaryValue(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void handleSubmit(); } }}
              placeholder={`请输入 ${prompt.expectedName} 确认`}
              className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-xs outline-none focus:border-primary"
              spellCheck={false}
              autoFocus
            />
          </div>
        ) : prompt.kind === 'target-database' ? (
          <label className="grid gap-1.5 text-xs">
            <span className="font-medium text-muted-foreground">目标分支数据库名</span>
            <input
              type="text"
              value={primaryValue}
              onChange={(event) => setPrimaryValue(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void handleSubmit(); } }}
              placeholder="例如 app_branch_copy"
              className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-xs outline-none focus:border-primary"
              spellCheck={false}
              autoFocus
            />
          </label>
        ) : (
          <div className="grid gap-3 text-xs">
            <label className="grid gap-1.5">
              <span className="font-medium text-muted-foreground">外部数据库连接串（默认掩码保护）</span>
              <div className="relative">
                <input
                  type={revealSecret ? 'text' : 'password'}
                  value={primaryValue}
                  onChange={(event) => setPrimaryValue(event.target.value)}
                  placeholder="mongodb://... 或 postgresql://... 或 mysql://..."
                  className="h-9 w-full rounded-md border border-input bg-background pl-3 pr-9 font-mono text-xs outline-none focus:border-primary"
                  spellCheck={false}
                  autoFocus
                />
                <button
                  type="button"
                  onClick={() => setRevealSecret((cur) => !cur)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground"
                  title={revealSecret ? '隐藏连接串' : '显示连接串'}
                  aria-label={revealSecret ? '隐藏连接串' : '显示连接串'}
                >
                  {revealSecret ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            </label>
            <label className="grid gap-1.5">
              <span className="font-medium text-muted-foreground">外部连接标识名称</span>
              <input
                type="text"
                value={secondaryValue}
                onChange={(event) => setSecondaryValue(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void handleSubmit(); } }}
                placeholder={prompt.defaultAlias}
                className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-xs outline-none focus:border-primary"
                spellCheck={false}
              />
            </label>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            variant={prompt.kind === 'confirm-name' && prompt.destructive ? 'destructive' : 'default'}
            size="sm"
            disabled={!canSubmit || submitting}
            onClick={() => void handleSubmit()}
          >
            {submitting ? <Loader2 className="animate-spin" /> : null}
            {prompt.kind === 'connect-existing' ? '保存并连接' : prompt.confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ResourceTcpConnectionStatus({ capability }: { capability: ResourceTcpCapability | null }): JSX.Element {
  if (!capability) return <ContentLoading label="读取实例直连配置" variant="inline" />;
  return <span>{capability.enabled
    ? `直连主机：${capability.host}；网络需能访问该主机。Cloudflare HTTPS 预览域名不承载数据库 TCP。`
    : capability.reason || TCP_DISABLED_DESCRIPTION}</span>;
}

function ResourceConnection({
  onRead,
  resource,
  permissions,
  externalBusy,
  resetBusy,
  injectBusy,
  onCopy,
  onToggleExternalAccess,
  onResetCredentials,
  onInjectConnection,
}: {
  resource: BranchResource;
  permissions: ResourcePermissionSummary | null;
  onRead: () => void;
  externalBusy: boolean;
  resetBusy: boolean;
  injectBusy: boolean;
  onCopy: (value: string) => Promise<void>;
  onToggleExternalAccess: (input: ResourceExternalAccessInput) => Promise<void>;
  onResetCredentials: (confirmResourceName: string) => Promise<void>;
  onInjectConnection: () => Promise<void>;
}): JSX.Element {
  const externalAddress = resource.externalUrl || resource.externalAccess?.address || '';
  const externalEnabled = resource.externalAccess?.enabled || resource.access === 'external';
  const dependentApps = resource.consumers || [];
  const savedAllowlist = (resource.externalAccess?.allowlist || []).join('\n');
  const [allowlistDraft, setAllowlistDraft] = useState((resource.externalAccess?.allowlist || []).join('\n'));
  const [ttlDraft, setTtlDraft] = useState(resource.externalAccess?.expiresAt ? '120' : '120');
  const [connectionBusy, setConnectionBusy] = useState<'external' | 'internal' | null>(null);
  const [connectionMessage, setConnectionMessage] = useState<string | null>(null);
  const [externalError, setExternalError] = useState('');
  const [sshTarget, setSshTarget] = useState('');
  const [sshLocalPort, setSshLocalPort] = useState('13306');
  const [sshGuide, setSshGuide] = useState<{ sshCommand: string; maskedConnectionString: string; localPort: number } | null>(null);
  const [sshBusy, setSshBusy] = useState(false);
  const [externalSectionOpen, setExternalSectionOpen] = useState(() => Boolean(externalEnabled));
  const lastExternalOpenResourceIdRef = useRef(resource.id);
  const [promptDialog, setPromptDialog] = useState<ResourceConfirmDialogState | null>(null);
  const infraLocalOnly = resource.source === 'infra';
  const sqlServer = resource.runtime === 'SQL Server';
  const [tcpCapability, setTcpCapability] = useState<ResourceTcpCapability | null>(null);
  useEffect(() => {
    setTcpCapability(null);
    if (!resource.branchId || !infraLocalOnly) return;
    let cancelled = false;
    void apiRequest<ResourceTcpCapability>(`/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/external-access`).then((data) => { if (!cancelled) setTcpCapability(data); }).catch(() => { if (!cancelled) setTcpCapability({ enabled: false, host: '', reason: '无法读取直连配置，请刷新后重试。' }); });
    return () => { cancelled = true; };
  }, [resource.branchId, resource.id, infraLocalOnly]);
  const canTemporaryExternal = resourcePermissionAllows(permissions, 'external-temporary-access');
  const canResetCredentials = resourcePermissionAllows(permissions, 'credentials-reset');
  const canInjectConnection = resourcePermissionAllows(permissions, 'connection-inject');
  const rows: Array<{
    label: string;
    value: string;
    help?: string;
    connectionScope?: 'external' | 'internal';
    copyLabel?: string;
    addressOnly?: boolean;
  }> = [
    { addressOnly: true, label: '内部地址', value: resource.internalUrl || '-', help: '仅 CDS 容器网络内可达，本地电脑不能直接使用。' },
    {
      addressOnly: true, label: '外部地址',
      value: externalEnabled ? externalAddress || '未开启' : '未开启公网访问，本地工具不可用',
      help: externalEnabled
        ? (sqlServer ? '请使用已有的 SQL Server 账号登录目标业务库。' : '用于本地 redis-cli、DataGrip、RedisInsight 等工具连接。')
        : '需要先在下方临时开启公网 TCP 访问，才能生成本地可用地址。',
    },
    {
      label: '外部连接串（本地工具）',
      value: externalEnabled ? resource.externalAccess?.connectionString || externalAddress || '-' : '未开启公网访问，本地工具不可用',
      connectionScope: externalEnabled && resource.source === 'infra' ? 'external' as const : undefined,
      copyLabel: '复制本地可用',
      help: externalEnabled
        ? '复制后应能在本地 redis-cli、DataGrip、RedisInsight 等工具中使用。'
        : '未开启公网访问时不提供复制，避免复制到本地不可用的内部地址。',
    },
    {
      label: '内部连接串（容器内）',
      value: externalEnabled ? resource.internalUrl || '-' : resource.connectionString || resource.internalUrl || '-',
      connectionScope: resource.source === 'infra' ? 'internal' as const : undefined,
      copyLabel: '复制容器内用',
      help: '只给同一 CDS 网络里的应用容器使用；本地电脑、DataGrip、redis-cli 不能直接使用。',
    },
  ].filter(row => (!sqlServer || row.addressOnly) && (!infraLocalOnly || externalEnabled || !row.label.startsWith('外部')));
  useEffect(() => {
    setExternalError('');
    setSshGuide(null);
    setConnectionMessage(null);
    setSshLocalPort(sqlServer ? '11433' : resource.runtime === 'PostgreSQL' ? '15432' : resource.runtime === 'MongoDB' ? '27018' : resource.runtime === 'Redis' ? '16379' : '13306');
    setAllowlistDraft(savedAllowlist);
    setTtlDraft(resource.externalAccess?.expiresAt ? '120' : '120');
  }, [resource.id, savedAllowlist, resource.externalAccess?.expiresAt]);
  useEffect(() => {
    if (lastExternalOpenResourceIdRef.current !== resource.id) {
      lastExternalOpenResourceIdRef.current = resource.id;
      setExternalSectionOpen(Boolean(externalEnabled));
    }
  }, [externalEnabled, resource.id]);
  async function generateSshGuide(copyString = false): Promise<void> {
    if (!resource.branchId) return;
    setSshBusy(true);
    setExternalError('');
    setConnectionMessage(null);
    try {
      const result = await apiRequest<{ sshCommand: string; maskedConnectionString: string; connectionString: string; localPort: number }>(
        `/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/connection-string?scope=ssh&localPort=${encodeURIComponent(sshLocalPort)}&sshTarget=${encodeURIComponent(sshTarget)}`,
      );
      setSshGuide({ sshCommand: result.sshCommand, maskedConnectionString: result.maskedConnectionString, localPort: result.localPort });
      if (copyString) { await onCopy(result.connectionString); setConnectionMessage('本地连接串已复制。请先在终端保持 SSH 隧道运行，再用数据库客户端连接。'); }
    } catch (err) {
      setSshGuide(null);
      setExternalError(err instanceof ApiError ? err.message : String(err));
    } finally { setSshBusy(false); }
  }
  async function toggleExternal(input: ResourceExternalAccessInput): Promise<void> {
    setExternalError('');
    setConnectionMessage(null);
    if (input.enabled && infraLocalOnly && (!input.allowlist?.length || !Number.isInteger(input.ttlMinutes) || input.ttlMinutes! < 1 || input.ttlMinutes! > 1440)) { setExternalError('请填写至少一个 IPv4/CIDR 白名单，并设置 1–1440 分钟有效期。'); return; }
    try { await onToggleExternalAccess(input); setConnectionMessage(input.enabled ? '临时直连已开启，只有白名单 IP 可以连接，到期自动断开。' : '临时直连已关闭。'); }
    catch (err) { setExternalError(err instanceof ApiError ? err.message : String(err)); }
  }
  function resetCredentials(): void {
    setPromptDialog({
      kind: 'confirm-name',
      title: `重置 ${resource.displayName} 凭据`,
      description: '重置后旧连接串将立即失效，依赖该数据库的应用需要重新部署以加载新凭据。',
      expectedName: resource.serviceName,
      confirmLabel: '确认重置凭据',
      destructive: true,
      onConfirm: async (confirmResourceName) => {
        setExternalError('');
        try {
          await onResetCredentials(confirmResourceName);
        } catch (err) {
          setExternalError(err instanceof ApiError ? err.message : String(err));
        }
      },
    });
  }
  async function copyConnectionString(scope: 'external' | 'internal'): Promise<void> {
    if (!resource.branchId) return;
    setConnectionBusy(scope);
    setConnectionMessage(null);
    try {
      const res = await apiRequest<{ connectionString: string; expiresAt?: string | null }>(
        `/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/connection-string?scope=${scope}`,
      );
      await onCopy(res.connectionString);
      setConnectionMessage(`${scope === 'external' ? '外部' : '内部'}连接串已复制${res.expiresAt ? `，有效期至 ${res.expiresAt}` : ''}。`);
    } catch (err) {
      setConnectionMessage(err instanceof ApiError ? err.message : String(err));
    } finally {
      setConnectionBusy(null);
    }
  }
  return (
    <div className="space-y-3">
      {sqlServer && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted/50 p-3 text-xs">
          <p className="max-w-prose leading-5">网页查表无需开放端口。SQL Server 暂不签发本地通行证，使用本地工具仍需已有数据库账号。</p>
          <Button size="sm" onClick={onRead}>网页临时只读</Button>
        </div>
      )}
      {infraLocalOnly && resource.branchId && supportsBranchDatabase(resource) ? <DatabasePassPanel branchId={resource.branchId} resourceId={resource.id} allowed={canTemporaryExternal} onCopy={copyTextToClipboard} /> : null}
      {rows.map((row) => (
        <div key={row.label} className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 p-3">
          <div className="mb-1 text-xs text-muted-foreground">{row.label}</div>
          <div className="flex min-w-0 items-center gap-2">
            <code className="min-w-0 flex-1 truncate font-mono text-xs">{row.value}</code>
            {row.value && row.value !== '-' && row.value !== '未开启' ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={row.connectionScope ? connectionBusy !== null || !canInjectConnection : false}
                title={row.connectionScope && !canInjectConnection ? resourcePermissionReason(permissions, 'connection-inject') : undefined}
                onClick={() => {
                  if (row.connectionScope) {
                    void copyConnectionString(row.connectionScope);
                  } else {
                    void onCopy(row.value);
                  }
                }}
              >
                {row.connectionScope && connectionBusy === row.connectionScope ? <Loader2 className="animate-spin" /> : <Copy />}
                {row.connectionScope ? row.copyLabel || '复制连接串' : '复制'}
              </Button>
            ) : null}
          </div>
          {row.help ? <div className="mt-2 text-[0.6875rem] leading-4 text-muted-foreground">{row.help}</div> : null}
        </div>
      ))}
      {connectionMessage ? <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 px-3 py-2 text-xs leading-5 text-muted-foreground">{connectionMessage}</div> : null}
      {externalError ? <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs leading-5 text-destructive">{externalError}</div> : null}
      {infraLocalOnly ? (
        <details className="group rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 text-xs leading-5">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2.5 font-semibold text-foreground">
            <span>高级连接方式 · SSH 本地端口转发（DataGrip / Navicat / 命令行）</span>
            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground transition-transform group-open:rotate-180" />
          </summary>
          <div className="space-y-3 border-t border-[hsl(var(--hairline))] px-3 py-3">
            <p className="text-muted-foreground">使用已有服务器 SSH 账号将内网存储端口安全映射到本机 `127.0.0.1`，无需暴露公网端口。</p>
            <div className="grid gap-2 md:grid-cols-[minmax(0,1fr)_10rem]">
              <label className="grid gap-1">SSH 主机或配置别名<input className="h-8 min-w-0 rounded-md border border-[hsl(var(--hairline))] bg-background px-2 font-mono" placeholder="user@server 或 SSH 别名" value={sshTarget} onChange={(event) => { setSshTarget(event.target.value); setSshGuide(null); }} /></label>
              <label className="grid gap-1">本地映射端口<input className="h-8 min-w-0 rounded-md border border-[hsl(var(--hairline))] bg-background px-2 font-mono" inputMode="numeric" value={sshLocalPort} onChange={(event) => { setSshLocalPort(event.target.value); setSshGuide(null); }} /></label>
            </div>
            <Button type="button" size="sm" variant="outline" disabled={sshBusy || !canInjectConnection} onClick={() => void generateSshGuide()}>
              {sshBusy ? <Loader2 className="animate-spin" /> : <Terminal />}{sqlServer ? '生成隧道命令' : '生成隧道命令与连接串'}
            </Button>
            {!canInjectConnection ? <p className="text-muted-foreground">{resourcePermissionReason(permissions, 'connection-inject')}</p> : null}
            {sshGuide ? <div className="space-y-2">
              <p>1. 在本机终端执行并保持运行（关闭终端即断开隧道）：</p>
              <pre className="overflow-auto rounded border border-[hsl(var(--hairline))] bg-background p-2 font-mono">{sshGuide.sshCommand}</pre>
              <Button type="button" size="sm" variant="outline" onClick={() => void onCopy(sshGuide.sshCommand)}><Copy />复制 SSH 命令</Button>
              {sqlServer ? <p>在 SSMS 中填写服务器 <code>127.0.0.1,{sshGuide.localPort}</code>，用已有账号登录并选择业务库。</p> : <>
              <p>2. 客户端连接 `127.0.0.1:{sshGuide.localPort}`，或直接复制完整连接串：</p>
              <code className="block break-all font-mono">{sshGuide.maskedConnectionString}</code>
              <Button type="button" size="sm" variant="outline" disabled={sshBusy} onClick={() => void generateSshGuide(true)}><Copy />复制本地连接串</Button>
              </>}
            </div> : null}
          </div>
        </details>
      ) : null}
      {(!tcpCapability?.passportEnabled || !supportsBranchDatabase(resource) || externalEnabled) ? (
        <details open={externalSectionOpen} onToggle={(e) => setExternalSectionOpen(e.currentTarget.open)} className="group rounded-md border border-warn/25 bg-warn-soft/75 text-xs leading-5 text-warn">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2.5 font-semibold">
            <span>临时公网 TCP 白名单直连 {externalEnabled ? '（当前已开启）' : '（按需临时开启）'}</span>
            <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" />
          </summary>
          <div className="grid gap-2.5 border-t border-warn/20 px-3 py-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div>限定 IPv4/CIDR 白名单与有效时长后开放临时直连，到期自动收回并断开连接。</div>
                {infraLocalOnly ? <div className="mt-1"><ResourceTcpConnectionStatus capability={tcpCapability} /></div> : null}
                {resource.externalAccess?.expiresAt ? <div className="mt-1 font-mono">有效期至 {resource.externalAccess.expiresAt}</div> : null}
                {resource.externalAccess?.allowlist && resource.externalAccess.allowlist.length > 0 ? (
                  <div className="mt-1 font-mono">
                    allowlist: {resource.externalAccess.allowlist.join(', ')}
                    {resource.externalAccess.allowlistEnforced ? ' · 网络层已执行' : ' · 等待网络层执行'}
                  </div>
                ) : externalEnabled && resource.externalAccess?.kind === 'tcp' ? (
                  <div className="mt-1 font-mono">allowlist: 未限制</div>
                ) : null}
                {resource.externalAccess?.proxyContainerName ? (
                  <div className="mt-1 font-mono">proxy: {resource.externalAccess.proxyContainerName}</div>
                ) : null}
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={externalBusy || !canTemporaryExternal || (!externalEnabled && infraLocalOnly && !tcpCapability?.enabled)}
                title={!canTemporaryExternal ? resourcePermissionReason(permissions, 'external-temporary-access') : undefined}
                onClick={() => {
                  const allowlist = allowlistDraft
                    .split(/[\n,]/)
                    .map((item) => item.trim())
                    .filter(Boolean);
                  const ttlMinutes = Number(ttlDraft);
                  void toggleExternal({
                    enabled: !externalEnabled,
                    ttlMinutes: !externalEnabled && Number.isFinite(ttlMinutes) && ttlMinutes > 0 ? ttlMinutes : undefined,
                    allowlist,
                  });
                }}
              >
                {externalBusy ? <Loader2 className="animate-spin" /> : externalEnabled ? <PowerOff /> : <ExternalLink />}
                {externalEnabled ? '关闭直连' : '临时开启'}
              </Button>
            </div>
            <div className="grid items-start gap-3 md:grid-cols-2">
              <label className="flex min-w-0 flex-col gap-1">
                <span className="text-[0.6875rem] text-warn/80">有效期（分钟，1–1440）</span>
                <input
                  value={ttlDraft}
                  onChange={(event) => setTtlDraft(event.target.value)}
                  className="h-9 w-full min-w-0 rounded-md border border-warn/30 bg-background px-2 font-mono text-xs outline-none focus:border-warn"
                  inputMode="numeric"
                  placeholder="120"
                  type="number" min={1} max={1440} step={1}
                />
              </label>
              <label className="flex min-w-0 flex-col gap-1">
                <span className="text-[0.6875rem] text-warn/80">IP allowlist（必填，每行一个 IPv4/CIDR）</span>
                <textarea
                  value={allowlistDraft}
                  onChange={(event) => setAllowlistDraft(event.target.value)}
                  className="h-9 min-h-9 w-full min-w-0 resize-y rounded-md border border-warn/30 bg-background px-2 py-2 font-mono text-xs outline-none focus:border-warn"
                  placeholder="203.0.113.10/32"
                  rows={1}
                  spellCheck={false}
                />
              </label>
            </div>
          </div>
        </details>
      ) : null}
      {supportsBranchDatabase(resource) ? (
        <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 px-3 py-3 text-xs leading-5">
          <div className="mb-2 flex items-center justify-between gap-3">
            <div>
              <div className="font-semibold">连接变量管理</div>
              <div className="mt-1 text-muted-foreground">
                {dependentApps.length > 0
                  ? `依赖应用：${dependentApps.join(', ')}`
                  : '还没有应用声明依赖这个数据库。'}
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap justify-end gap-2">
              <Button type="button" size="sm" variant="outline" disabled={resetBusy || !canResetCredentials} title={!canResetCredentials ? resourcePermissionReason(permissions, 'credentials-reset') : undefined} onClick={() => void resetCredentials()}>
                {resetBusy ? <Loader2 className="animate-spin" /> : <RotateCw />}
                重置凭据
              </Button>
              <Button type="button" size="sm" variant="outline" disabled={injectBusy || dependentApps.length === 0 || !canInjectConnection} title={!canInjectConnection ? resourcePermissionReason(permissions, 'connection-inject') : undefined} onClick={() => void onInjectConnection()}>
                {injectBusy ? <Loader2 className="animate-spin" /> : <Rocket />}
                注入依赖应用
              </Button>
            </div>
          </div>
          <div className="text-muted-foreground">
            注入会写入目标应用的分支级配置覆盖；需要重新部署应用后容器才能拿到新的连接变量。
          </div>
        </div>
      ) : null}
      <ResourcePromptDialog prompt={promptDialog} onClose={() => setPromptDialog(null)} />
    </div>
  );
}

interface DbTableSummary {
  schema?: string;
  name: string;
  fullName?: string;
  type?: string;
}

interface DbQueryResult {
  columns: string[];
  rows: Array<Array<string | null>>;
  rowCount: number;
  statement?: string;
  resultSets?: DbQueryResult[];
  output?: string;
  truncated?: boolean;
}

interface WorkbenchCommandResult {
  ok?: boolean;
  exitCode?: number;
  output?: string;
  error?: string | null;
  truncated?: boolean;
}

type ResourceWorkbenchRuntime = 'sql' | 'document' | 'keyValue' | 'queue' | 'unsupported';
type ResourceWorkbenchRunner = 'sql' | 'sqlserver-read' | 'mongo' | 'redis-readonly' | 'planned';
type WorkbenchResultMode = 'table' | 'json' | 'output';

interface ResourceWorkbenchAdapter {
  runtime: ResourceWorkbenchRuntime;
  runner: ResourceWorkbenchRunner;
  label: string;
  treeLabel: string;
  consoleLabel: string;
  commandLanguage: 'sql' | 'mongo' | 'redis' | 'rabbitmq' | 'text';
  resultModes: WorkbenchResultMode[];
  defaultCommand: string;
  ready: boolean;
  writeSupported: boolean;
  note: string;
  customPanels: string[];
}

function normalizeWorkbenchRuntime(runtime: string): 'mysql' | 'postgres' | 'sqlserver' | 'mongodb' | 'redis' | 'rabbitmq' | 'unknown' {
  const raw = runtime.toLowerCase();
  if (raw.includes('mysql') || raw.includes('mariadb')) return 'mysql';
  if (raw.includes('postgres')) return 'postgres';
  if (raw.includes('sql server') || raw.includes('mssql') || raw.includes('sqlserver')) return 'sqlserver';
  if (raw.includes('mongo')) return 'mongodb';
  if (raw.includes('redis')) return 'redis';
  if (raw.includes('rabbit')) return 'rabbitmq';
  return 'unknown';
}

function resourceWorkbenchAdapter(resource: BranchResource): ResourceWorkbenchAdapter {
  const runtime = normalizeWorkbenchRuntime(resource.runtime);
  if (runtime === 'mysql' || runtime === 'postgres') {
    return {
      runtime: 'sql',
      runner: 'sql',
      label: `${resource.runtime} 工作台`,
      treeLabel: '数据库 / 表',
      consoleLabel: 'SQL Console',
      commandLanguage: 'sql',
      resultModes: ['table', 'json', 'output'],
      defaultCommand: 'SELECT * FROM <table> LIMIT 50',
      ready: true,
      writeSupported: true,
      note: 'SQL 系资源共用同一套左树、命令区和结果区；DDL/DML 走写权限与审计。',
      customPanels: ['schema', 'ddl', 'backup'],
    };
  }
  if (runtime === 'sqlserver') {
    return {
      runtime: 'sql',
      runner: 'sqlserver-read',
      label: 'SQL Server 工作台',
      treeLabel: '数据库 / schema / 表',
      consoleLabel: '网页临时只读',
      commandLanguage: 'sql',
      resultModes: ['table'],
      defaultCommand: '',
      ready: true,
      writeSupported: false,
      note: '网页支持限时只读查表，不接受自由输入的 SQL。',
      customPanels: [],
    };
  }
  if (runtime === 'mongodb') {
    return {
      runtime: 'document',
      runner: 'mongo',
      label: 'MongoDB 工作台',
      treeLabel: '数据库 / collection',
      consoleLabel: 'MongoDB Console',
      commandLanguage: 'mongo',
      resultModes: ['table', 'json', 'output'],
      defaultCommand: 'db.getCollection("<collection>").find({}).limit(50);',
      ready: true,
      writeSupported: true,
      note: '文档型资源复用同一大面板；collection 选择只负责生成默认命令。',
      customPanels: ['collection', 'index', 'document'],
    };
  }
  if (runtime === 'redis') {
    return {
      runtime: 'keyValue',
      runner: 'redis-readonly',
      label: 'Redis 工作台',
      treeLabel: 'DB / key',
      consoleLabel: 'Redis Console',
      commandLanguage: 'redis',
      resultModes: ['json', 'output'],
      defaultCommand: 'GET <key>',
      ready: true,
      writeSupported: false,
      note: '第一阶段保留只读 key 浏览；后续在同一协议下补命令执行和结构化编辑。',
      customPanels: ['string', 'hash', 'list', 'set', 'zset', 'stream'],
    };
  }
  if (runtime === 'rabbitmq') {
    return {
      runtime: 'queue',
      runner: 'planned',
      label: 'RabbitMQ 工作台',
      treeLabel: 'vhost / exchange / queue / binding',
      consoleLabel: 'RabbitMQ Command',
      commandLanguage: 'rabbitmq',
      resultModes: ['table', 'json', 'output'],
      defaultCommand: 'list queues',
      ready: false,
      writeSupported: false,
      note: '队列型资源已纳入协议；后续接入 list / peek / publish / purge 等动作命令。',
      customPanels: ['queue', 'exchange', 'binding', 'message'],
    };
  }
  return {
    runtime: 'unsupported',
    runner: 'planned',
    label: `${resource.runtime} 工作台`,
    treeLabel: '资源树',
    consoleLabel: 'Command',
    commandLanguage: 'text',
    resultModes: ['json', 'output'],
    defaultCommand: '',
    ready: false,
    writeSupported: false,
    note: '该资源尚未声明数据工作台执行器，可按同一 adapter 协议扩展。',
    customPanels: [],
  };
}

export function ResourceDataPanel({ resource, onWorkbenchDismiss }: { resource: BranchResource; onWorkbenchDismiss?: () => void }): JSX.Element {
  const adapter = resourceWorkbenchAdapter(resource);
  if (adapter.runner === 'sqlserver-read') return <SqlServerWebReadPanel resource={resource} />;
  if (adapter.runner === 'redis-readonly') {
    return <RedisResourceDataPanel resource={resource} onWorkbenchDismiss={onWorkbenchDismiss} />;
  }
  if (adapter.runner === 'mongo') {
    return <MongoResourceDataPanel key={JSON.stringify([resource.branchId, resource.id])} resource={resource} onWorkbenchDismiss={onWorkbenchDismiss} />;
  }
  if (adapter.runner === 'sql') {
    return <SqlResourceDataPanel resource={resource} adapter={adapter} onWorkbenchDismiss={onWorkbenchDismiss} />;
  }
  return <PlannedResourceWorkbenchPanel resource={resource} adapter={adapter} />;
}

function PlannedResourceWorkbenchPanel({ resource, adapter }: { resource: BranchResource; adapter: ResourceWorkbenchAdapter }): JSX.Element {
  return (
    <div className="grid gap-3 text-sm">
      <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Terminal className="h-4 w-4 text-primary" />
              {adapter.label}
            </div>
            <div className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">
              {adapter.treeLabel}，右上执行 {adapter.consoleLabel}，右下查看{adapter.resultModes.map(resultModeLabel).join(' / ')}。{adapter.note}
            </div>
            <div className="mt-2 font-mono text-[0.6875rem] text-muted-foreground">
              {formatResourceHeadingWithPort(resource)}
            </div>
          </div>
          <span className="rounded-md border border-warn/30 bg-warn-soft px-2.5 py-1 text-xs text-warn">
            执行器待接入
          </span>
        </div>
        <div className="mt-4 grid gap-2 md:grid-cols-3">
          <MetricChip label="左侧资源树" value={adapter.treeLabel} />
          <MetricChip label="命令区" value={adapter.consoleLabel} />
          <MetricChip label="默认命令" value={adapter.defaultCommand || '-'} />
        </div>
        {adapter.customPanels.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-2">
            {adapter.customPanels.map((panel) => (
              <span key={panel} className="rounded border border-[hsl(var(--hairline))] bg-background/60 px-2 py-1 font-mono text-[0.6875rem] text-muted-foreground">
                {panel}
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

interface MongoDatabaseSummary {
  name: string;
  sizeOnDisk?: number;
}

interface MongoCollectionSummary {
  name: string;
  type?: string;
}

const SYSTEM_MONGO_DATABASES = new Set(['admin', 'config', 'local']);

function chooseMongoDatabase(databases: MongoDatabaseSummary[], preferredDatabase?: string, currentDatabase?: string): string {
  const names = new Set(databases.map((database) => database.name));
  if (currentDatabase && names.has(currentDatabase)) return currentDatabase;
  if (preferredDatabase && names.has(preferredDatabase)) return preferredDatabase;
  const businessDatabase = databases.find((database) => !SYSTEM_MONGO_DATABASES.has(database.name));
  return businessDatabase?.name || databases[0]?.name || preferredDatabase || '';
}

function highlightedCode(value: string, language: 'sql' | 'json' | 'mongo'): ReactNode[] {
  const pattern = language === 'sql'
    ? /\b(select|from|where|insert|into|values|update|set|delete|create|alter|drop|truncate|replace|table|index|view|limit|order|by|group|join|left|right|inner|outer|on|and|or|null|not|primary|key|default|describe|show|explain)\b|('[^']*'|"[^"]*"|`[^`]*`)|(--.*$)|(\b\d+(?:\.\d+)?\b)/gim
    : language === 'mongo'
      ? /\b(db|find|findOne|aggregate|countDocuments|insertOne|insertMany|updateOne|updateMany|deleteOne|deleteMany|createCollection|drop|createIndex|dropIndex|limit|sort|toArray)\b|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\btrue\b|\bfalse\b|\bnull\b)|(-?\b\d+(?:\.\d+)?\b)/gim
      : /("(?:\\.|[^"\\])*"(?=\s*:))|("(?:\\.|[^"\\])*")|(\btrue\b|\bfalse\b|\bnull\b)|(-?\b\d+(?:\.\d+)?\b)/gim;
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    if (match.index > lastIndex) nodes.push(value.slice(lastIndex, match.index));
    const text = match[0];
    const className = language === 'sql'
      ? match[1]
        ? 'text-info'
        : match[2]
          ? 'text-ok'
          : match[3]
            ? 'text-muted-foreground'
            : 'text-warn'
      : language === 'mongo'
        ? match[1]
          ? 'text-info'
          : match[2]
            ? 'text-ok'
            : match[3]
              ? 'text-violet-600 dark:text-violet-300'
              : 'text-warn'
      : match[1]
        ? 'text-info'
        : match[2]
          ? 'text-ok'
          : match[3]
            ? 'text-violet-600 dark:text-violet-300'
            : 'text-warn';
    nodes.push(<span key={`${match.index}-${text}`} className={className}>{text}</span>);
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < value.length) nodes.push(value.slice(lastIndex));
  return nodes;
}

function CodeEditor({
  label,
  value,
  onChange,
  language,
  minHeight = 140,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  language: 'sql' | 'json' | 'mongo';
  minHeight?: number;
  placeholder?: string;
}): JSX.Element {
  return (
    <label className="grid gap-1.5 text-xs">
      <span className="font-medium text-muted-foreground">{label}</span>
      <div className="relative overflow-hidden rounded-md border border-[hsl(var(--hairline))] bg-background focus-within:border-primary">
        <pre
          aria-hidden
          className="pointer-events-none absolute inset-0 overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-xs leading-5"
          style={{ minHeight: `${minHeight / 16}rem` }}
        >
          {value ? highlightedCode(value, language) : <span className="text-muted-foreground/55">{placeholder || ''}</span>}
        </pre>
        <textarea
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="relative z-10 w-full resize-y bg-transparent px-3 py-2 font-mono text-xs leading-5 text-transparent caret-foreground outline-none selection:bg-primary/20"
          style={{ minHeight: `${minHeight / 16}rem` }}
          spellCheck={false}
          placeholder={placeholder}
        />
      </div>
    </label>
  );
}

interface MongoCommandState {
  offset?: number;
  nextOffset?: number | null;
  limit?: number;
  capped?: boolean;
  query?: string;
  status: 'idle' | 'loading' | 'ok' | 'error';
  documents: unknown[];
  output?: unknown;
  message?: string;
}

function ResourceWorkbenchLauncher({
  resource,
  title,
  description,
  onOpen,
}: {
  resource: BranchResource;
  title: string;
  description: string;
  onOpen: () => void;
}): JSX.Element {
  return (
    <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Terminal className="h-4 w-4 text-primary" />
            {title}
          </div>
          <div className="mt-1 text-xs text-muted-foreground">{description}</div>
          <div className="mt-2 font-mono text-[0.6875rem] text-muted-foreground">
            {formatResourceHeadingWithPort(resource)}
          </div>
        </div>
        <Button type="button" onClick={onOpen}>
          <Maximize2 />
          打开工作台
        </Button>
      </div>
    </div>
  );
}

function ResourceWorkbenchModal({
  open,
  title,
  subtitle,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  subtitle: string;
  onClose: () => void;
  children: ReactNode;
}): JSX.Element | null {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[90] bg-black/65 p-0 backdrop-blur-sm sm:p-3 md:p-5" role="dialog" aria-modal="true">
      <div className="flex h-full w-full flex-col overflow-hidden border border-[hsl(var(--hairline))] bg-background shadow-2xl sm:rounded-lg">
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[hsl(var(--hairline))] px-4 py-3">
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold">{title}</div>
            <div className="mt-0.5 truncate font-mono text-[0.6875rem] text-muted-foreground">{subtitle}</div>
          </div>
          <Button type="button" size="sm" variant="ghost" className="max-lg:min-h-[var(--cds-touch-min,3.25rem)] max-lg:min-w-[var(--cds-touch-min,3.25rem)]" onClick={onClose} aria-label="关闭工作台">
            <X />
          </Button>
        </div>
        {/* Body: on phones the panes stack and the whole body scrolls vertically
            (lg:overflow-hidden keeps the desktop fill-and-scroll-internally model). */}
        <div className="min-h-0 flex-1 overflow-y-auto lg:overflow-hidden">
          {children}
        </div>
      </div>
    </div>
  );
}

function defaultMongoCommand(collection: string): string {
  return collection
    ? `db.getCollection(${JSON.stringify(collection)}).find({}).limit(50);`
    : 'db.getCollection("<collection>").find({}).limit(50);';
}

function resultModeLabel(mode: WorkbenchResultMode): string {
  if (mode === 'table') return '表';
  if (mode === 'json') return 'JSON';
  return '输出';
}

function MongoResourceDataPanel({ resource, onWorkbenchDismiss }: { resource: BranchResource; onWorkbenchDismiss?: () => void }): JSX.Element {
  const canManageConsole = useCanManageConsole();
  const [workbenchOpen, setWorkbenchOpen] = useState(() => Boolean(onWorkbenchDismiss));
  const [databasesState, setDatabasesState] = useState<{ status: 'idle' | 'loading' | 'ok' | 'error'; databases: MongoDatabaseSummary[]; currentDatabase?: string; configuredDatabase?: string; message?: string }>({ status: 'idle', databases: [] });
  const [collectionsState, setCollectionsState] = useState<{ status: 'idle' | 'loading' | 'ok' | 'error'; collections: MongoCollectionSummary[]; database?: string; message?: string }>({ status: 'idle', collections: [] });
  const [selectedDatabase, setSelectedDatabase] = useState('');
  const selectedDatabaseRef = useRef('');
  const [selectedCollection, setSelectedCollection] = useState('');
  const [mongoTreeFilter, setMongoTreeFilter] = useState('');
  // 窄屏（< 1024px）采用分段切换「查询与结果 / 库与集合」，让首屏工作区 >= 70% 直接落在查询与结果（BRD-F7D9AE 01 标杆）；桌面 lg:grid 保持双栏常驻零改动。
  const [mobilePane, setMobilePane] = useState<'console' | 'tree'>('console');
  const [command, setCommand] = useState(defaultMongoCommand(''));
  const [resultMode, setResultMode] = useState<WorkbenchResultMode>('table');
  const [commandState, setCommandState] = useState<MongoCommandState>({ status: 'idle', documents: [] });
  const [selectedDocumentIndex, setSelectedDocumentIndex] = useState(0);
  // 结构化写入面板（走 /data/mongo/write，服务端不 eval 用户文本）
  const [writeForm, setWriteForm] = useState<{ action: 'insertOne' | 'updateMany' | 'deleteMany'; collection: string; document: string; filter: string; update: string; confirm: string }>({
    action: 'updateMany', collection: '', document: '{\n  \n}', filter: '{\n  \n}', update: '{\n  "$set": {}\n}', confirm: '',
  });
  const [writeState, setWriteState] = useState<{ status: 'idle' | 'loading' | 'ok' | 'error'; result?: unknown; message?: string; failure?: DatabaseFailure }>({ status: 'idle' });
  const basePath = resource.branchId
    ? `/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/data/mongo`
    : '';

  type DocumentRead = { collection: string; query?: string; offset: number };
  const currentRead = useRef<DocumentRead | null>(null);
  const currentCollections = useRef(0);
  const editedCommand = useRef(false);
  const selectDatabase = useCallback((database: string) => {
    if (database === selectedDatabaseRef.current) return;
    selectedDatabaseRef.current = database;
    ++currentCollections.current;
    currentRead.current = null;
    editedCommand.current = false;
    setSelectedDatabase(database);
    setSelectedCollection('');
    setCollectionsState({ status: database ? 'loading' : 'idle', collections: [], database });
    setCommand('');
    setCommandState({ status: 'idle', documents: [] });
  }, []);

  const loadDatabases = useCallback(async () => {
    if (!basePath) return;
    setDatabasesState((current) => ({ ...current, status: 'loading', message: undefined }));
    try {
      const res = await apiRequest<{ currentDatabase?: string; configuredDatabase?: string; databases: MongoDatabaseSummary[] }>(`${basePath}/databases`);
      const databases = res.databases || [];
      const currentDatabase = chooseMongoDatabase(databases, res.currentDatabase, selectedDatabaseRef.current);
      setDatabasesState({ status: 'ok', databases, currentDatabase, configuredDatabase: res.configuredDatabase });
      selectDatabase(currentDatabase);
    } catch (err) {
      const f = databaseFailure(err, 'mongo');
      setDatabasesState({ status: 'error', databases: [], message: `${f.summary} ${f.recovery}`.trim() });
    }
  }, [basePath, selectDatabase]);

  const readPage = useCallback(async (database: string, collection: string, query?: string, offset = 0) => {
    if (!basePath || !database || (!collection && !query)) return;
    const version = { collection, query, offset };
    currentRead.current = version;
    setCommandState({ status: 'loading', documents: [] });
    try {
      type Result = MongoCommandState & { collection?: string; kind?: string };
      const res = query
        ? await apiRequest<Result>(basePath + '/command', { method: 'POST', body: { database, command: query, offset } })
        : await apiRequest<Result>(basePath + '/documents?' + new URLSearchParams({ database, collection, limit: '50', offset: String(offset) }));
      if (version !== currentRead.current) return;
      if (res.collection) setSelectedCollection(res.collection);
      setCommandState({ status: 'ok', documents: res.documents || [], output: res.output, query,
        offset: res.offset, limit: res.limit, nextOffset: res.nextOffset, capped: res.capped });
      setResultMode(res.kind === 'output' ? 'output' : 'table');
      setSelectedDocumentIndex(0);
    } catch (err) {
      if (version !== currentRead.current) return;
      setCommandState({ status: 'error', documents: [], message: databaseFailure(err, 'mongo').summary });
      setResultMode('output');
    }
  }, [basePath]);

  const loadCollections = useCallback(async (database: string, afterWrite?: { collection: string; view: DocumentRead | null }) => {
    if (!basePath || !database || database !== selectedDatabaseRef.current) return;
    // Refresh the tree independently. A newer page selection wins without cancelling the tree update.
    const version = ++currentCollections.current;
    const pageVersion = currentRead.current;
    setCollectionsState(current => ({ ...current, status: 'loading', message: undefined }));
    try {
      const res = await apiRequest<{ database?: string; collections: MongoCollectionSummary[] }>(`${basePath}/collections?database=${encodeURIComponent(database)}`);
      if (version !== currentCollections.current) return;
      const collections = res.collections || [];
      setCollectionsState({ status: 'ok', collections, database });
      if (pageVersion !== currentRead.current) return;
      const preferredCollection = afterWrite?.collection;
      // Returning to this database still needs a fresh tree. Keep any new selection or executed query.
      if (afterWrite && pageVersion && pageVersion !== afterWrite.view) {
        if (!pageVersion.query && pageVersion.collection === preferredCollection) {
          void readPage(database, pageVersion.collection, undefined, pageVersion.offset);
        }
        return;
      }
      const nextCollection = preferredCollection && collections.some((item) => item.name === preferredCollection)
        ? preferredCollection
        : collections[0]?.name || '';
      setSelectedCollection(nextCollection);
      if (!editedCommand.current) setCommand(defaultMongoCommand(nextCollection));
      if (nextCollection) void readPage(database, nextCollection);
    } catch (err) {
      if (version !== currentCollections.current) return;
      setCollectionsState({ status: 'error', collections: [], message: databaseFailure(err, 'mongo').summary });
    }
  }, [basePath, readPage]);

  useEffect(() => {
    void loadDatabases();
  }, [loadDatabases]);

  useEffect(() => {
    if (!selectedDatabase) return;
    void loadCollections(selectedDatabase);
  }, [loadCollections, selectedDatabase]);

  // A page always uses the executed query, even while the editor contains a new draft.
  function runMongoCommand() {
    if (command.trim()) return readPage(selectedDatabase, selectedCollection, command);
  }

  // 结构化写入：走 /data/mongo/write（固定 action + JSON 参数，服务端不 eval 用户文本），需 data-write + 资源名确认。
  async function runStructuredWrite(): Promise<void> {
    if (!basePath || !selectedDatabase) return;
    const coll = (writeForm.collection || selectedCollection).trim();
    if (!coll) { setWriteState({ status: 'error', message: '请填写目标 collection' }); return; }
    let body: Record<string, unknown> = { database: selectedDatabase, collection: coll, action: writeForm.action, confirmResourceName: writeForm.confirm };
    try {
      if (writeForm.action === 'insertOne') {
        body.document = JSON.parse(writeForm.document || '{}');
      } else if (writeForm.action === 'updateMany') {
        body.filter = JSON.parse(writeForm.filter || '{}');
        body.update = JSON.parse(writeForm.update || '{}');
      } else if (writeForm.action === 'deleteMany') {
        body.filter = JSON.parse(writeForm.filter || '{}');
      }
    } catch {
      setWriteState({ status: 'error', message: 'JSON 解析失败：请检查 document / filter / update 是否为合法 JSON' });
      return;
    }
    const view = currentRead.current;
    setWriteState({ status: 'loading' });
    try {
      const res = await apiRequest<{ action: string; result: unknown }>(`${basePath}/write`, { method: 'POST', body });
      setWriteState({ status: 'ok', result: res.result });
      void loadCollections(selectedDatabase, { collection: coll, view });
    } catch (err) {
      setWriteState({ status: 'error', failure: databaseFailure(err, 'mongo') });
    }
  }

  const databaseLabel = selectedDatabase || databasesState.currentDatabase || '';
  const mongoTargetText = formatMongoTargetLabel(databaseLabel, selectedCollection, databasesState.status === 'loading');
  const configuredDatabaseNotice = databasesState.configuredDatabase && databaseLabel && databasesState.configuredDatabase !== databaseLabel
    ? `配置默认库 ${databasesState.configuredDatabase} 暂未创建，已选中 ${databaseLabel}`
    : databasesState.configuredDatabase
      ? `默认库 ${databasesState.configuredDatabase}`
      : '';
  const trimmedMongoFilter = mongoTreeFilter.trim().toLowerCase();
  const filteredMongoDatabases = useMemo(() => {
    if (!trimmedMongoFilter) return databasesState.databases;
    return databasesState.databases.filter((db) => {
      if (db.name.toLowerCase().includes(trimmedMongoFilter)) return true;
      if (db.name === selectedDatabase && collectionsState.collections.some((c) => c.name.toLowerCase().includes(trimmedMongoFilter))) {
        return true;
      }
      return false;
    });
  }, [collectionsState.collections, databasesState.databases, selectedDatabase, trimmedMongoFilter]);

  const workbenchBody = (
        <div className="flex min-h-0 min-w-0 flex-col text-sm lg:grid lg:h-full lg:grid-cols-[20rem_minmax(0,1fr)] max-lg:[&_button]:min-h-[var(--cds-touch-min,3.25rem)] max-lg:[&_button]:min-w-[var(--cds-touch-min,3.25rem)] max-lg:[&_summary]:min-h-[var(--cds-touch-min,3.25rem)] max-lg:[&_summary]:py-3 max-lg:[&_input]:min-h-[var(--cds-touch-min,3.25rem)] max-lg:[&_select]:min-h-[var(--cds-touch-min,3.25rem)]">
          {/* 窄屏分段切换条：默认落在「查询与结果」，点击「库与集合」切换库树且点选集合后自动回切查询 */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 px-3 py-2 lg:hidden" role="tablist" aria-label="MongoDB 视图切换">
            <div className="inline-flex rounded-lg bg-[hsl(var(--surface-sunken))] p-0.5">
              <button
                type="button"
                role="tab"
                aria-selected={mobilePane === 'console'}
                onClick={() => setMobilePane('console')}
                className={`cds-touch-target inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors ${mobilePane === 'console' ? 'bg-[hsl(var(--surface-raised))] font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}
              >
                <Terminal className="h-3.5 w-3.5 shrink-0" />
                查询与结果
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mobilePane === 'tree'}
                onClick={() => setMobilePane('tree')}
                className={`cds-touch-target inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors ${mobilePane === 'tree' ? 'bg-[hsl(var(--surface-raised))] font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}
              >
                <Database className="h-3.5 w-3.5 shrink-0" />
                库与集合{databasesState.databases.length > 0 ? ` (${databasesState.databases.length})` : ''}
              </button>
            </div>
            <span className="min-w-0 truncate font-mono text-[0.6875rem] text-muted-foreground">{mongoTargetText}</span>
          </div>

          <aside className={`${mobilePane === 'tree' ? 'flex' : 'hidden'} min-h-0 min-w-0 flex-col border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/25 lg:flex lg:border-b-0 lg:border-r`}>
            <div className="border-b border-[hsl(var(--hairline))] px-3 py-3">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold">数据库 / collection</div>
                  <div className="mt-0.5 truncate font-mono text-[0.6875rem] text-muted-foreground" title={formatResourceHeadingWithPort(resource)}>{formatResourceHeadingWithPort(resource)}</div>
                </div>
                <Button type="button" size="sm" variant="outline" className="cds-touch-target" aria-label="刷新数据库列表" disabled={databasesState.status === 'loading'} onClick={() => void loadDatabases()}>
                  <RefreshCw className={databasesState.status === 'loading' ? 'animate-spin' : ''} />
                </Button>
              </div>
              <MongoMemory base={basePath} />
              {configuredDatabaseNotice ? <div className="mt-2 rounded-md border border-[hsl(var(--hairline))] bg-background/55 px-2 py-1.5 text-[0.6875rem] text-muted-foreground">{configuredDatabaseNotice}</div> : null}
              {Boolean(mongoTreeFilter) || databasesState.databases.length > 3 || collectionsState.collections.length > 5 ? (
                <div className="relative mt-2 flex h-7 items-center max-lg:h-[var(--cds-touch-min,3.25rem)] rounded-md border border-[hsl(var(--hairline))] bg-background px-2 focus-within:border-primary">
                  <Search className="mr-1.5 h-3 w-3 shrink-0 text-muted-foreground" />
                  <input
                    type="search"
                    value={mongoTreeFilter}
                    onChange={(e) => setMongoTreeFilter(e.target.value)}
                    placeholder={`过滤 ${databasesState.databases.length} 个库或当前集合…`}
                    aria-label="过滤 MongoDB 数据库或集合"
                    data-testid="mongo-collection-filter"
                    className="h-full w-full min-w-0 bg-transparent font-mono text-xs outline-none placeholder:font-sans placeholder:text-muted-foreground"
                  />
                </div>
              ) : null}
            </div>
            <div className="min-h-0 max-h-[40vh] overflow-auto p-2 lg:max-h-none lg:flex-1">
              {databasesState.status === 'error' ? (
                <div className="space-y-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2.5 text-xs leading-5 text-destructive">
                  <div>{databasesState.message}</div>
                  <Button type="button" size="sm" variant="outline" onClick={() => void loadDatabases()}>
                    <RefreshCw />
                    重试读取库列表
                  </Button>
                </div>
              ) : filteredMongoDatabases.length > 0 ? (
                <div className="space-y-1">
                  {filteredMongoDatabases.map((db) => {
                    const activeDatabase = db.name === selectedDatabase;
                    const isConfigured = db.name === databasesState.configuredDatabase;
                    const isSystem = SYSTEM_MONGO_DATABASES.has(db.name);
                    const visibleCollections = trimmedMongoFilter && !db.name.toLowerCase().includes(trimmedMongoFilter)
                      ? collectionsState.collections.filter((c) => c.name.toLowerCase().includes(trimmedMongoFilter))
                      : collectionsState.collections;
                    return (
                      <div key={db.name} className="rounded-md">
                        <button
                          type="button"
                          className={`flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-colors ${activeDatabase ? 'bg-primary/10 text-foreground' : 'text-muted-foreground hover:bg-background/70 hover:text-foreground'}`}
                          onClick={() => selectDatabase(db.name)}
                        >
                          {activeDatabase ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
                          <Database className="h-3.5 w-3.5 shrink-0 text-ok" />
                          <span className="min-w-0 flex-1 truncate font-mono">{db.name}</span>
                          {isConfigured ? <span className="rounded-sm bg-primary/10 px-1.5 py-0.5 text-[0.625rem] text-primary">默认</span> : null}
                          {isSystem ? <span className="rounded-sm bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">系统</span> : null}
                        </button>
                        {activeDatabase ? (
                          <div className="ml-6 mt-1 space-y-1 border-l border-[hsl(var(--hairline))] pl-2">
                            {collectionsState.status === 'error' ? (
                              <div className="px-2 py-2 text-[0.6875rem] leading-5 text-destructive">{collectionsState.message}</div>
                            ) : visibleCollections.length > 0 ? visibleCollections.map((collection) => {
                              const activeCollection = collection.name === selectedCollection;
                              return (
                                <button
                                  key={collection.name}
                                  type="button"
                                  className={`flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-colors ${activeCollection ? 'bg-primary/15 text-foreground ring-1 ring-primary/30' : 'text-muted-foreground hover:bg-background/70 hover:text-foreground'}`}
                                  onClick={() => {
                                    setSelectedCollection(collection.name);
                                    editedCommand.current = false;
                                    setCommand(defaultMongoCommand(collection.name));
                                    setSelectedDocumentIndex(0);
                                    setMobilePane('console');
                                    void readPage(db.name, collection.name);
                                  }}
                                >
                                  <Table2 className="h-3.5 w-3.5 shrink-0" />
                                  <span className="min-w-0 flex-1 truncate font-mono">{collection.name}</span>
                                </button>
                              );
                            }) : (
                              <div className="px-2 py-2 text-[0.6875rem] text-muted-foreground">
                                {collectionsState.status === 'loading' ? '读取 collection...' : '暂无 collection'}
                              </div>
                            )}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="px-2 py-3 text-xs text-muted-foreground">
                  {databasesState.status === 'loading'
                    ? <ContentLoading label="读取数据库列表" />
                    : trimmedMongoFilter
                      ? '没有匹配当前过滤词的库或集合。'
                      : '没有数据库信息。'}
                </div>
              )}
            </div>
          </aside>

          <main className={`${mobilePane === 'console' ? 'flex' : 'hidden'} min-h-0 min-w-0 flex-col lg:grid lg:grid-rows-[15.3125rem_auto_minmax(0,1fr)]`}>
            <section className="flex min-h-0 flex-col overflow-hidden border-b border-[hsl(var(--hairline))] bg-background/30">
              <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[hsl(var(--hairline))] px-3 py-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold">MongoDB Console<span className="ml-1.5 rounded-sm bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">只读</span></div>
                  <div className="mt-0.5 truncate font-mono text-[0.6875rem] text-muted-foreground">{mongoTargetText}</div>
                </div>
                <Button type="button" size="sm" className="cds-touch-target shrink-0" disabled={!selectedDatabase || !command.trim() || commandState.status === 'loading'} onClick={() => void runMongoCommand()}>
                  {commandState.status === 'loading' ? <Loader2 className="animate-spin" /> : <Play />}
                  执行
                </Button>
              </div>
              <div
                className="min-h-0 p-3 lg:flex-1 lg:overflow-y-auto"
                style={{ overscrollBehavior: 'contain' }}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                    event.preventDefault();
                    void runMongoCommand();
                  }
                }}
              >
                <CodeEditor
                  label="命令"
                  value={command}
                  onChange={value => { editedCommand.current = true; setCommand(value); }}
                  language="mongo"
                  minHeight={120}
                  placeholder="db.getCollection('users').find({}).limit(50);"
                />
                <div className="mt-2 text-[0.6875rem] leading-5 text-muted-foreground">
                  find 以 limit(1–100) 指定每页条数，可翻页。建议按唯一字段排序，数据变化可能影响分页。写操作请用下方「结构化写入」。
                </div>
                <MongoStructuredWritePanel
                  form={writeForm}
                  onFormChange={setWriteForm}
                  selectedCollection={selectedCollection}
                  confirmHint={resource.serviceName || resource.displayName}
                  state={writeState}
                  disabled={!selectedDatabase}
                  onSubmit={() => void runStructuredWrite()}
                />
              </div>
            </section>

            <div className="shrink-0" data-testid="mongo-write-feedback">
              {writeState.status === 'error' ? <DatabaseExecutionNotice failure={writeState.failure || { summary: writeState.message || '写入未完成。', recovery: '请修正填写内容后重试。' }} showDiagnostics={canManageConsole} /> : null}
            </div>
            <MongoDocumentsView
              state={commandState}
              onPage={offset => void readPage(selectedDatabase, selectedCollection, commandState.query, offset)}
              collection={selectedCollection}
              selectedIndex={selectedDocumentIndex}
              onSelectIndex={setSelectedDocumentIndex}
              viewMode={resultMode}
              onViewModeChange={setResultMode}
            />
          </main>
        </div>
  );

  return (
    <>
      {workbenchOpen ? (
        <ResourceWorkbenchLauncher
          resource={resource}
          title="MongoDB 工作台"
          description="工作台已在全屏弹窗中打开，关闭全屏后将自动回到内嵌数据工作区。"
          onOpen={() => setWorkbenchOpen(true)}
        />
      ) : (
        <div className="overflow-hidden rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/20" data-testid="inline-mongo-workbench">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 px-3 py-2 text-xs">
            <span className="font-mono text-muted-foreground">
              {mongoTargetText} · {formatResourceHeadingWithPort(resource)}
            </span>
            <Button type="button" size="sm" variant="outline" className="max-lg:min-h-[var(--cds-touch-min,3.25rem)]" onClick={() => setWorkbenchOpen(true)}>
              <Maximize2 />
              全屏工作台
            </Button>
          </div>
          <div className="lg:h-[36rem]">{workbenchBody}</div>
        </div>
      )}
      <ResourceWorkbenchModal
        open={workbenchOpen}
        title={formatResourceHeadingWithPort(resource)}
        subtitle={mongoTargetText}
        onClose={() => { setWorkbenchOpen(false); onWorkbenchDismiss?.(); }}
      >
        {workbenchBody}
      </ResourceWorkbenchModal>
    </>
  );
}

function MongoStructuredWritePanel({
  form,
  onFormChange,
  selectedCollection,
  confirmHint,
  state,
  disabled,
  onSubmit,
}: {
  form: { action: 'insertOne' | 'updateMany' | 'deleteMany'; collection: string; document: string; filter: string; update: string; confirm: string };
  onFormChange: (next: { action: 'insertOne' | 'updateMany' | 'deleteMany'; collection: string; document: string; filter: string; update: string; confirm: string }) => void;
  selectedCollection: string;
  confirmHint: string;
  state: { status: 'idle' | 'loading' | 'ok' | 'error'; result?: unknown; message?: string };
  disabled: boolean;
  onSubmit: () => void;
}): JSX.Element {
  const inputCls = 'w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/40 px-2 py-1.5 text-xs outline-none focus:border-primary';
  const jsonCls = `${inputCls} min-h-[4rem] font-mono leading-5`;
  const canSubmit = !disabled && state.status !== 'loading' && (form.collection || selectedCollection).trim().length > 0 && form.confirm.trim().length > 0;
  return (
    <details className="group mt-3 rounded-md border border-warn/35 bg-warn/5">
      <summary className="cds-touch-target flex cursor-pointer list-none select-none items-center gap-1.5 px-3 py-2 text-xs font-semibold text-warn [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90" />
        <span>结构化写入（insertOne / updateMany / deleteMany）</span>
      </summary>
      <div className="space-y-2 border-t border-[hsl(var(--hairline))] p-3">
        <div className="flex flex-wrap items-center gap-2">
          <select
            className={`${inputCls} h-8 w-auto`}
            value={form.action}
            onChange={(e) => onFormChange({ ...form, action: e.target.value as 'insertOne' | 'updateMany' | 'deleteMany' })}
          >
            <option value="insertOne">insertOne</option>
            <option value="updateMany">updateMany</option>
            <option value="deleteMany">deleteMany</option>
          </select>
          <input
            className={`${inputCls} h-8 w-48`}
            placeholder={`collection${selectedCollection ? `（默认 ${selectedCollection}）` : ''}`}
            value={form.collection}
            onChange={(e) => onFormChange({ ...form, collection: e.target.value })}
          />
        </div>
        {form.action === 'insertOne' ? (
          <label className="block">
            <span className="text-[0.6875rem] text-muted-foreground">document (JSON)</span>
            <textarea className={jsonCls} value={form.document} onChange={(e) => onFormChange({ ...form, document: e.target.value })} spellCheck={false} />
          </label>
        ) : (
          <label className="block">
            <span className="text-[0.6875rem] text-muted-foreground">filter (JSON){form.action === 'deleteMany' ? '（deleteMany 必须非空）' : ''}</span>
            <textarea className={jsonCls} value={form.filter} onChange={(e) => onFormChange({ ...form, filter: e.target.value })} spellCheck={false} />
          </label>
        )}
        {form.action === 'updateMany' ? (
          <label className="block">
            <span className="text-[0.6875rem] text-muted-foreground">update (JSON，含 $set 等操作符)</span>
            <textarea className={jsonCls} value={form.update} onChange={(e) => onFormChange({ ...form, update: e.target.value })} spellCheck={false} />
          </label>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <input
            className={`${inputCls} h-8 flex-1`}
            placeholder={`输入资源名确认：${confirmHint}`}
            value={form.confirm}
            onChange={(e) => onFormChange({ ...form, confirm: e.target.value })}
          />
          <Button type="button" size="sm" variant="destructive" disabled={!canSubmit} onClick={onSubmit}>
            {state.status === 'loading' ? <Loader2 className="animate-spin" /> : <Play />}
            执行写入
          </Button>
        </div>
        {state.status === 'ok' ? (
          <pre className="max-h-40 overflow-auto rounded-md border border-[hsl(var(--hairline))] bg-background/40 p-2 font-mono text-[0.6875rem] leading-5">{JSON.stringify(state.result, null, 2)}</pre>
        ) : null}
      </div>
    </details>
  );
}

function MongoDocumentsView({
  state, onPage,
  collection,
  selectedIndex,
  onSelectIndex,
  viewMode,
  onViewModeChange,
}: {
  state: MongoCommandState;
  onPage: (offset: number) => void;
  collection?: string;
  selectedIndex: number;
  onSelectIndex: (index: number) => void;
  viewMode: WorkbenchResultMode;
  onViewModeChange: (mode: WorkbenchResultMode) => void;
}): JSX.Element {
  const hasDocuments = state.documents.length > 0;
  const outputText = state.status === 'error'
    ? state.message || '执行失败'
    : state.output === undefined
      ? state.status === 'ok'
        ? '执行完成。'
        : '执行命令后在这里查看输出。'
      : typeof state.output === 'string'
        ? state.output
        : JSON.stringify(state.output, null, 2);
  const jsonText = hasDocuments
    ? JSON.stringify(state.documents, null, 2)
    : outputText;
  const activeMode: WorkbenchResultMode = viewMode === 'table' && !hasDocuments ? 'output' : viewMode;

  return (
    <div className="grid min-h-[18.75rem] min-w-0 grid-rows-[auto_minmax(0,1fr)] bg-background/20 max-lg:max-h-[65dvh] lg:min-h-0">
      <div className="flex flex-wrap items-center justify-between gap-2 bg-background/30 px-3 py-2">
        <div className="min-w-0">
          <div className="text-xs font-semibold">结果</div>
          <div className="mt-0.5 truncate font-mono text-[0.6875rem] text-muted-foreground">
            {collection || '-'} · {hasDocuments ? `第 ${(state.offset ?? 0) + 1}–${(state.offset ?? 0) + state.documents.length} 条` : state.status === 'ok' ? '没有记录' : '查询输出'}
          </div>
        </div>
        {state.limit && state.offset !== undefined && (state.offset > 0 || state.nextOffset != null || state.capped) && <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="secondary" className="max-lg:text-[0.9375rem]" disabled={!state.offset}
            onClick={() => onPage(Math.max(0, state.offset! - state.limit!))}>上一页</Button>
          <Button type="button" size="sm" variant="secondary" className="max-lg:text-[0.9375rem]" disabled={state.nextOffset == null}
            onClick={() => onPage(state.nextOffset!)}>下一页</Button>
          {state.capped && <span className="text-xs text-warn">已到翻页上限，请缩小范围。</span>}
        </div>}
        <div className="flex items-center gap-1 rounded-md bg-muted/50 p-1">
          {(['table', 'json', 'output'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              className={`cds-touch-target inline-flex h-7 items-center gap-1.5 rounded px-2 text-[0.6875rem] transition-colors ${activeMode === mode ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}
              onClick={() => onViewModeChange(mode)}
            >
              {mode === 'table' ? <Table2 className="h-3.5 w-3.5" /> : mode === 'json' ? <Braces className="h-3.5 w-3.5" /> : <Terminal className="h-3.5 w-3.5" />}
              {resultModeLabel(mode)}
            </button>
          ))}
        </div>
      </div>

      {state.status === 'loading' ? <ContentLoading label="读取文档结果" variant="table" /> : activeMode === 'table' && hasDocuments ? (
        <MongoDocumentTable offset={state.offset ?? 0} documents={state.documents} selectedIndex={selectedIndex} onSelectIndex={onSelectIndex} />
      ) : activeMode === 'json' ? (
        <pre className="min-h-0 overflow-auto p-3 font-mono text-xs leading-5">
          {highlightedCode(jsonText, 'json')}
        </pre>
      ) : (
        <pre className={`min-h-0 overflow-auto p-3 font-mono text-xs leading-5 ${state.status === 'error' ? 'text-destructive' : 'text-muted-foreground'}`}>
          {outputText}
        </pre>
      )}
    </div>
  );
}

function MongoDocumentTable({
  offset,
  documents,
  selectedIndex,
  onSelectIndex,
}: {
  offset: number;
  documents: unknown[];
  selectedIndex: number;
  onSelectIndex: (index: number) => void;
}): JSX.Element {
  const columns = mongoDocumentColumns(documents);
  return (
    <div className="min-h-0 overflow-auto">
      <table className="w-full text-left text-xs tabular-nums max-lg:text-[0.9375rem] lg:min-w-[57.5rem]">
        <thead className="sticky top-0 z-10 bg-[hsl(var(--surface-sunken))] text-muted-foreground">
          <tr>
            <th className="w-12 px-3 py-2 font-medium">#</th>
            {columns.map((column) => (
              <th key={column} className="px-3 py-2 font-medium">
                <span className="font-mono">{column}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {documents.map((doc, rowIndex) => {
            const row = mongoDocumentRecord(doc);
            const active = rowIndex === selectedIndex;
            return (
              <tr
                // eslint-disable-next-line react/no-array-index-key
                key={rowIndex}
                className={`cursor-pointer max-lg:h-[var(--cds-touch-min,3.25rem)] ${active ? 'bg-primary/10 text-foreground' : 'hover:bg-[hsl(var(--surface-sunken))]/70'}`}
                onClick={() => onSelectIndex(rowIndex)}
              >
                <td className="px-3 py-2 font-mono text-muted-foreground">{offset + rowIndex + 1}</td>
                {columns.map((column) => (
                  <td key={`${rowIndex}-${column}`} className="max-w-[17.5rem] truncate px-3 py-2 font-mono text-muted-foreground" title={mongoValuePreview(row[column])}>
                    {mongoValuePreview(row[column])}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function mongoDocumentRecord(doc: unknown): Record<string, unknown> {
  if (doc && typeof doc === 'object' && !Array.isArray(doc)) return doc as Record<string, unknown>;
  return { value: doc };
}

function mongoDocumentColumns(documents: unknown[]): string[] {
  const seen = new Set<string>();
  const columns: string[] = [];
  for (const doc of documents.slice(0, 50)) {
    const record = mongoDocumentRecord(doc);
    for (const key of Object.keys(record)) {
      if (seen.has(key)) continue;
      seen.add(key);
      columns.push(key);
      if (columns.length >= 14) return prioritizeMongoColumns(columns);
    }
  }
  return prioritizeMongoColumns(columns);
}

function prioritizeMongoColumns(columns: string[]): string[] {
  return columns.includes('_id')
    ? ['_id', ...columns.filter((column) => column !== '_id')]
    : columns;
}

function mongoValuePreview(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

interface RedisKeySummary {
  key: string;
  type: string;
  ttl: number;
  memoryBytes?: number | null;
}

interface RedisKeyDetail extends RedisKeySummary {
  preview: {
    kind: string;
    values: string[];
    truncated?: boolean;
  };
}

function RedisResourceDataPanel({ resource, onWorkbenchDismiss }: { resource: BranchResource; onWorkbenchDismiss?: () => void }): JSX.Element {
  // Redis 面板没有工作台弹窗，直达入口不适用；接住这个 prop 只为签名统一。
  void onWorkbenchDismiss;
  const [pattern, setPattern] = useState('*');
  const [cursor, setCursor] = useState('0');
  const [keysState, setKeysState] = useState<{ status: 'idle' | 'loading' | 'ok' | 'error'; keys: RedisKeySummary[]; nextCursor: string; message?: string }>({ status: 'idle', keys: [], nextCursor: '0' });
  const [selectedKey, setSelectedKey] = useState('');
  const [detailState, setDetailState] = useState<{ status: 'idle' | 'loading' | 'ok' | 'error'; detail?: RedisKeyDetail; message?: string }>({ status: 'idle' });
  const [memoryState, setMemoryState] = useState<{ status: 'idle' | 'loading' | 'ok' | 'error'; memory: Record<string, string>; message?: string }>({ status: 'idle', memory: {} });
  const basePath = resource.branchId
    ? `/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/data/redis`
    : '';

  const loadKeys = useCallback(async (nextCursor = '0') => {
    if (!basePath) return;
    setKeysState((current) => ({ ...current, status: 'loading', message: undefined }));
    try {
      const res = await apiRequest<{ cursor: string; keys: RedisKeySummary[] }>(
        `${basePath}/keys?cursor=${encodeURIComponent(nextCursor)}&pattern=${encodeURIComponent(pattern || '*')}&count=100`,
      );
      const keys = res.keys || [];
      setKeysState({ status: 'ok', keys, nextCursor: res.cursor || '0' });
      setCursor(res.cursor || '0');
      setSelectedKey((current) => current || keys[0]?.key || '');
    } catch (err) {
      setKeysState({ status: 'error', keys: [], nextCursor: '0', message: err instanceof ApiError ? err.message : String(err) });
    }
  }, [basePath, pattern]);

  const loadMemory = useCallback(async () => {
    if (!basePath) return;
    setMemoryState((current) => ({ ...current, status: 'loading', message: undefined }));
    try {
      const res = await apiRequest<{ memory: Record<string, string> }>(`${basePath}/memory`);
      setMemoryState({ status: 'ok', memory: res.memory || {} });
    } catch (err) {
      setMemoryState({ status: 'error', memory: {}, message: err instanceof ApiError ? err.message : String(err) });
    }
  }, [basePath]);

  const loadKeyDetail = useCallback(async (key: string) => {
    if (!basePath || !key) return;
    setDetailState({ status: 'loading' });
    try {
      const detail = await apiRequest<RedisKeyDetail>(`${basePath}/key?key=${encodeURIComponent(key)}`);
      setDetailState({ status: 'ok', detail });
    } catch (err) {
      setDetailState({ status: 'error', message: err instanceof ApiError ? err.message : String(err) });
    }
  }, [basePath]);

  useEffect(() => {
    void loadKeys('0');
    void loadMemory();
  }, [loadKeys, loadMemory]);

  useEffect(() => {
    if (!selectedKey) return;
    void loadKeyDetail(selectedKey);
  }, [loadKeyDetail, selectedKey]);

  return (
    <div className="grid gap-3 text-sm">
      <div className="grid min-h-[26.25rem] gap-3 lg:grid-cols-[17.5rem_minmax(0,1fr)]">
        <aside className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35">
          <div className="grid gap-2 border-b border-[hsl(var(--hairline))] px-3 py-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold">Key Browser</div>
                <div className="mt-0.5 text-[0.6875rem] text-muted-foreground">SCAN · 只读</div>
              </div>
              <Button type="button" size="sm" variant="outline" disabled={keysState.status === 'loading'} onClick={() => void loadKeys('0')}>
                <RefreshCw className={keysState.status === 'loading' ? 'animate-spin' : ''} />
              </Button>
            </div>
            <div className="flex gap-2">
              <input
                value={pattern}
                onChange={(event) => setPattern(event.target.value)}
                className="min-w-0 flex-1 rounded-md border border-[hsl(var(--hairline))] bg-background px-2 py-1.5 font-mono text-xs outline-none focus:border-primary"
                placeholder="*"
              />
              <Button type="button" size="sm" variant="outline" onClick={() => void loadKeys('0')}>过滤</Button>
            </div>
          </div>
          <div className="max-h-[21.25rem] overflow-auto p-2">
            {keysState.status === 'error' ? (
              <div className="space-y-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2.5 text-xs leading-5 text-destructive">
                <div>{keysState.message}</div>
                <Button type="button" size="sm" variant="outline" onClick={() => void loadKeys('0')}>
                  <RefreshCw />
                  重试读取
                </Button>
              </div>
            ) : keysState.keys.length > 0 ? (
              <div className="space-y-1">
                {keysState.keys.map((item) => {
                  const active = item.key === selectedKey;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={`grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-md border px-2 py-2 text-left text-xs ${active ? 'border-primary bg-primary/10 text-foreground' : 'border-transparent text-muted-foreground hover:border-[hsl(var(--hairline))] hover:text-foreground'}`}
                      onClick={() => setSelectedKey(item.key)}
                    >
                      <span className="min-w-0 truncate font-mono">{item.key}</span>
                      <span className="rounded border border-[hsl(var(--hairline))] px-1.5 py-0.5 text-[0.625rem]">{item.type}</span>
                      <span className="col-span-2 text-[0.6875rem] text-muted-foreground">
                        TTL {formatRedisTtl(item.ttl)} · {item.memoryBytes ? formatBytes(item.memoryBytes) : 'memory -'}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="px-2 py-3 text-xs text-muted-foreground">{keysState.status === 'loading' ? <ContentLoading label="读取键列表" /> : '没有匹配的 key。'}</div>
            )}
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-[hsl(var(--hairline))] px-3 py-2 text-xs text-muted-foreground">
            <span>cursor {cursor}</span>
            <Button type="button" size="sm" variant="outline" disabled={keysState.status === 'loading' || keysState.nextCursor === '0'} onClick={() => void loadKeys(keysState.nextCursor)}>
              下一批
            </Button>
          </div>
        </aside>

        <div className="grid min-w-0 gap-3">
          <section className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35">
            <div className="border-b border-[hsl(var(--hairline))] px-3 py-2 text-xs font-semibold">Key Detail</div>
            {detailState.status === 'loading' ? <ContentLoading label="读取数据详情" variant="rows" /> : detailState.status === 'error' ? (
              <div className="px-3 py-3 text-xs leading-5 text-destructive">{detailState.message}</div>
            ) : detailState.detail ? (
              <div className="grid gap-3 p-3">
                <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
                  <MetricChip label="Type" value={detailState.detail.type} />
                  <MetricChip label="TTL" value={formatRedisTtl(detailState.detail.ttl)} />
                  <MetricChip label="Memory" value={detailState.detail.memoryBytes ? formatBytes(detailState.detail.memoryBytes) : '-'} />
                  <MetricChip label="Preview" value={detailState.detail.preview.kind} />
                </div>
                <pre className="max-h-[16.25rem] overflow-auto rounded-md border border-[hsl(var(--hairline))] bg-background p-3 font-mono text-xs leading-5 text-muted-foreground">
                  {formatRedisPreview(detailState.detail.preview)}
                </pre>
              </div>
            ) : (
              <div className="px-3 py-3 text-xs text-muted-foreground">选择 key 查看 TTL、类型和值预览。</div>
            )}
          </section>

          <section className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35">
            <div className="flex items-center justify-between gap-2 border-b border-[hsl(var(--hairline))] px-3 py-2">
              <div className="text-xs font-semibold">Memory Usage</div>
              <Button type="button" size="sm" variant="outline" disabled={memoryState.status === 'loading'} onClick={() => void loadMemory()}>
                <RefreshCw className={memoryState.status === 'loading' ? 'animate-spin' : ''} />
              </Button>
            </div>
            {memoryState.status === 'error' ? (
              <div className="px-3 py-3 text-xs leading-5 text-destructive">{memoryState.message}</div>
            ) : (
              <div className="grid grid-cols-2 gap-2 p-3 lg:grid-cols-4">
                <MetricChip label="used_memory" value={formatRedisBytes(memoryState.memory.used_memory)} />
                <MetricChip label="peak" value={formatRedisBytes(memoryState.memory.used_memory_peak)} />
                <MetricChip label="rss" value={formatRedisBytes(memoryState.memory.used_memory_rss)} />
                <MetricChip label="fragmentation" value={memoryState.memory.mem_fragmentation_ratio || '-'} />
              </div>
            )}
          </section>
        </div>
      </div>

      <div className="rounded-md border border-[hsl(var(--hairline))] px-3 py-2 text-xs leading-5 text-muted-foreground">
        Redis 数据面板只执行 SCAN / TYPE / TTL / MEMORY / GET / HGETALL / LRANGE / SMEMBERS / ZRANGE 等只读命令。
      </div>
    </div>
  );
}

function MetricChip({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="rounded-md border border-[hsl(var(--hairline))] bg-background/60 px-3 py-2">
      <div className="text-[0.6875rem] text-muted-foreground">{label}</div>
      <div className="mt-1 truncate font-mono text-xs">{value}</div>
    </div>
  );
}

function formatRedisTtl(value: number): string {
  if (value === -1) return '永久';
  if (value === -2) return '不存在';
  if (!Number.isFinite(value) || value < 0) return '-';
  if (value < 60) return `${value}s`;
  if (value < 3600) return `${Math.round(value / 60)}m`;
  return `${Math.round(value / 3600)}h`;
}

function formatRedisBytes(value?: string): string {
  const n = Number(value);
  return Number.isFinite(n) ? formatBytes(n) : '-';
}

function formatRedisPreview(preview: RedisKeyDetail['preview']): string {
  if (!preview.values.length) return '(empty)';
  if (preview.kind === 'hash') {
    const lines: string[] = [];
    for (let i = 0; i < preview.values.length; i += 2) {
      lines.push(`${preview.values[i]}: ${preview.values[i + 1] || ''}`);
    }
    return lines.join('\n');
  }
  if (preview.kind === 'zset') {
    const lines: string[] = [];
    for (let i = 0; i < preview.values.length; i += 2) {
      lines.push(`${preview.values[i]}  score=${preview.values[i + 1] || ''}`);
    }
    return lines.join('\n');
  }
  return preview.values.join('\n');
}

function sqlTableKey(table: DbTableSummary): string {
  return table.schema ? `${table.schema}.${table.name}` : table.name;
}

function quoteSqlTableName(resource: BranchResource, table: DbTableSummary): string {
  if (resource.runtime === 'PostgreSQL') {
    const quote = (value: string): string => `"${value.replace(/"/g, '""')}"`;
    return table.schema ? `${quote(table.schema)}.${quote(table.name)}` : quote(table.name);
  }
  return `\`${table.name.replace(/`/g, '``')}\``;
}

type DbResultState = { status: 'idle' | 'loading' | 'ok' | 'error'; result?: DbQueryResult; message?: string; failure?: DatabaseFailure; batchWrite?: boolean };

/**
 * 只读语句头。**必须与后端 src/services/sql-statement-policy.ts 的 READ_STATEMENT_HEADS
 * 逐字一致**（守卫测试 branch-db-identity.test.ts 会比对两边）：前端据此决定走 /data/query
 * 还是 /data/query-write，两边不一致就会出现「前端当读发过去、后端当写拒绝」的死语句。
 */
const READ_STATEMENT_HEADS = ['select', 'show', 'describe', 'desc', 'explain', 'with', 'table', 'values'];

/**
 * 写关键字表。**必须与后端 sql-statement-policy.ts 的 WRITE_KEYWORDS_IN_READ_PATH
 * 逐字一致**（守卫测试比对两边源码）：两边不一致就会出现「前端当读发过去、后端当写
 * 拒绝」或反过来的死语句。
 */
const WRITE_KEYWORDS_IN_READ_PATH = /\b(insert|update|delete|drop|alter|create|truncate|replace|grant|revoke|call|lock|unlock|into)\b/i;

/**
 * 与后端 stripSqlComments(sql, { maskLiterals: true, dialect }) 同一套扫描：
 * 注释剥掉，字面量内容抹成空格。
 *
 * `hashStartsComment` 必须跟着方言走：`#` 在 MySQL 是行注释，在 PostgreSQL 是 JSON
 * 运算符（`#>>` / `#>` / `#-`）。当成注释就会把后面的代码整段吞掉，
 * `WITH x AS (SELECT payload #>> '{a}' FROM src) UPDATE target SET n = 1` 于是被判成
 * 只读、直接发去 /data/query（Codex P1，2026-09-01）。默认按「不是注释」处理。
 */
function stripSqlCommentsAndLiterals(sql: string, hashStartsComment = false): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (quote) {
      out += ch === quote ? ch : ' ';
      if (ch === '\\') { out += ' '; i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (!hashStartsComment && ch === '$' && !/[A-Za-z0-9_$\u0080-\uffff]/.test(sql[i-1] || ' ')) {
      const tag=sql.slice(i).match(/^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/)?.[0];
      if(tag){
        const close=sql.indexOf(tag,i+tag.length),end=close<0?sql.length:close+tag.length;
        out += true ? "'"+' '.repeat(end-i)+"'" : sql.slice(i,end);i=end-1;continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; out += ch; continue; }
    if (ch === '/' && next === '*') {
      let cursor=i+2,depth=1;
      while(cursor<sql.length && depth){
        if(!hashStartsComment && sql[cursor]==='/'&&sql[cursor+1]==='*'){depth++;cursor+=2;}
        else if(sql[cursor]==='*'&&sql[cursor+1]==='/'){depth--;cursor+=2;}
        else cursor++;
      }
      i=cursor-1;out+=' ';continue;
    }
    const dashComment = ch === '-' && next === '-' && (!hashStartsComment || /[\x00-\x20]/.test(sql[i + 2] ?? '\uffff'));
    if (dashComment || (ch === '#' && hashStartsComment)) {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

function sqlCommandIsReadOnly(sql: string, runtime?: string): boolean {
  const body = sql.trim().replace(/;+$/g, '').trim();
  const head = body.match(/^([a-z]+)/i)?.[1]?.toLowerCase() || '';
  if (!READ_STATEMENT_HEADS.includes(head)) return false;
  // CTE 后面可以跟 DELETE/UPDATE，头是 with 不代表只读；但字面量/注释里的那些词不算
  // ——判据看代码本身，与后端同一条。`#` 只有 MySQL 才是注释。
  if (WRITE_KEYWORDS_IN_READ_PATH.test(stripSqlCommentsAndLiterals(body, runtime === 'MySQL'))) return false;
  if (/\/\*!/.test(body)) return false;
  return stripSqlCommentsAndLiterals(body, runtime === 'MySQL').split(';').filter((part) => part.trim()).every((part) => READ_STATEMENT_HEADS.includes(part.trim().match(/^([a-z]+)/i)?.[1]?.toLowerCase() || ''));
}

function SqlResourceDataPanel({ resource, adapter, onWorkbenchDismiss }: { resource: BranchResource; adapter: ResourceWorkbenchAdapter; onWorkbenchDismiss?: () => void }): JSX.Element {
  const canManageConsole = useCanManageConsole();
  const [workbenchOpen, setWorkbenchOpen] = useState(() => Boolean(onWorkbenchDismiss));
  const [tablesState, setTablesState] = useState<{ status: 'idle' | 'loading' | 'ok' | 'error'; tables: DbTableSummary[]; database?: string; message?: string }>({ status: 'idle', tables: [] });
  const [selectedTableKey, setSelectedTableKey] = useState('');
  const [sql, setSql] = useState('SELECT 1');
  const [resultState, setResultState] = useState<DbResultState>({ status: 'idle' });
  const [resultMode, setResultMode] = useState<WorkbenchResultMode>('table');
  const [activeResult, setActiveResult] = useState(0);
  const [initSql, setInitSql] = useState('');
  const [migrationCommand, setMigrationCommand] = useState('');
  const [initBusy, setInitBusy] = useState<'init-sql' | 'migration' | null>(null);
  const [initResult, setInitResult] = useState<WorkbenchCommandResult | null>(null);
  const [initError, setInitError] = useState('');

  const basePath = resource.branchId
    ? `/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/data`
    : '';
  const selectedTable = tablesState.tables.find((table) => sqlTableKey(table) === selectedTableKey) || null;
  const sqlReadOnly = sqlCommandIsReadOnly(sql, resource.runtime);

  const loadTables = useCallback(async (autoSelect = true) => {
    if (!basePath) return;
    setTablesState((current) => ({ ...current, status: 'loading', message: undefined }));
    try {
      const res = await apiRequest<{ database?: string; tables: DbTableSummary[] }>(`${basePath}/tables`);
      const tables = res.tables || [];
      setTablesState({ status: 'ok', tables, database: res.database });
      if (autoSelect) {
        setSelectedTableKey((current) => current || (tables[0] ? sqlTableKey(tables[0]) : ''));
        setSql((current) => (!current || current === 'SELECT 1') && tables[0] ? `SELECT * FROM ${quoteSqlTableName(resource, tables[0])} LIMIT 50` : current);
      }
    } catch (err) {
      setTablesState({ status: 'error', tables: [], message: databaseFailure(err, 'sql').summary });
    }
  }, [basePath, resource]);

  const loadTablePreview = useCallback(async (table: DbTableSummary) => {
    if (!basePath || !table) return;
    setResultState({ status: 'loading' });
    try {
      const schemaQs = table.schema ? `&schema=${encodeURIComponent(table.schema)}` : '';
      const preview = await apiRequest<DbQueryResult>(`${basePath}/preview?table=${encodeURIComponent(table.name)}${schemaQs}&limit=50`);
      setResultState({ status: 'ok', result: preview });
      setActiveResult(0);
      setResultMode(preview.columns.length > 0 ? 'table' : 'output');
    } catch (err) {
      const failure = databaseFailure(err, 'sql');
      setResultState({ status: 'error', message: `${failure.summary} ${failure.recovery}`, failure });
      setResultMode('output');
    }
  }, [basePath]);

  useEffect(() => {
    void loadTables();
  }, [loadTables]);

  useEffect(() => {
    if (!selectedTable) return;
    void loadTablePreview(selectedTable);
  }, [loadTablePreview, selectedTable?.name, selectedTable?.schema]);

  async function runInitializationSql(): Promise<void> {
    if (!canManageConsole || !basePath || !initSql.trim()) return;
    setInitBusy('init-sql');
    setInitError('');
    try {
      const result = await apiRequest<WorkbenchCommandResult>(`${basePath}/init-sql`, {
        method: 'POST',
        body: { sql: initSql, confirmResourceName: resource.serviceName || resource.displayName },
      });
      setInitResult(result);
      void loadTables();
    } catch (err) {
      setInitError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setInitBusy(null);
    }
  }

  async function runMigrationCommand(): Promise<void> {
    if (!canManageConsole || !resource.branchId || !migrationCommand.trim()) return;
    setInitBusy('migration');
    setInitError('');
    try {
      const result = await apiRequest<WorkbenchCommandResult>(`/api/branches/${encodeURIComponent(resource.branchId)}/database-init/run`, {
        method: 'POST',
        body: { command: migrationCommand.trim() },
      });
      setInitResult(result);
      void loadTables();
    } catch (err) {
      setInitError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setInitBusy(null);
    }
  }

  async function runSqlCommand(): Promise<void> {
    if (!basePath || !sql.trim() || (!canManageConsole && !sqlReadOnly)) return;
    if (resultState.status === 'loading') return;
    setActiveResult(0);
    setResultState({ status: 'loading' });
    try {
      const readOnly = sqlReadOnly;
      const result = await apiRequest<DbQueryResult>(`${basePath}/${readOnly ? 'query' : 'query-write'}`, {
        method: 'POST',
        body: readOnly ? { sql } : { sql, confirmResourceName: resource.serviceName || resource.displayName },
      });
      setResultState({ status: 'ok', result });
      setResultMode(result.columns.length > 0 || result.resultSets?.length ? 'table' : 'output');
      if (!readOnly) void loadTables(false);
    } catch (err) {
      const partialResult = err instanceof ApiError ? (err.body as { partialResult?: DbQueryResult })?.partialResult : undefined;
      const failure = databaseFailure(err, 'sql');
      setResultState({ status: 'error', message: `${failure.summary} ${failure.recovery}`, failure, batchWrite: !sqlReadOnly, result: partialResult });
      setResultMode('output');
      if (!sqlReadOnly) void loadTables(false);
    }
  }

  const workbenchBody = (
        <div className="flex min-h-0 flex-col text-sm lg:grid lg:h-full lg:grid-cols-[20rem_minmax(0,1fr)]">
          <aside className="flex min-h-0 flex-col border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/25 lg:border-b-0 lg:border-r">
            <div className="border-b border-[hsl(var(--hairline))] px-3 py-3">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold">{adapter.treeLabel}</div>
                  <div className="mt-0.5 truncate font-mono text-[0.6875rem] text-muted-foreground" title={`${resource.displayName} · ${tablesState.database || '-'}`}>{resource.displayName} · {tablesState.database || '-'}</div>
                </div>
                <Button type="button" size="sm" variant="outline" disabled={tablesState.status === 'loading'} onClick={() => void loadTables()}>
                  <RefreshCw className={tablesState.status === 'loading' ? 'animate-spin' : ''} />
                </Button>
              </div>
            </div>
            <div className="min-h-0 max-h-[40vh] overflow-auto p-2 lg:max-h-none lg:flex-1">
              {tablesState.status === 'error' ? (
                <div className="px-2 py-3 text-xs leading-5 text-destructive">{tablesState.message}</div>
              ) : tablesState.tables.length > 0 ? (
                <div className="space-y-1">
                  <div className="flex h-8 items-center gap-2 rounded-md px-2 text-xs text-foreground">
                    <Database className="h-3.5 w-3.5 text-cyan-500" />
                    <span className="min-w-0 truncate font-mono">{tablesState.database || 'database'}</span>
                  </div>
                  <div className="ml-4 space-y-1 border-l border-[hsl(var(--hairline))] pl-2">
                    {tablesState.tables.map((table) => {
                      const active = sqlTableKey(table) === selectedTableKey;
                      return (
                        <button
                          key={sqlTableKey(table)}
                          type="button"
                          className={`flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-colors ${active ? 'bg-primary/15 text-foreground ring-1 ring-primary/30' : 'text-muted-foreground hover:bg-background/70 hover:text-foreground'}`}
                          onClick={() => {
                            setSelectedTableKey(sqlTableKey(table));
                            setSql(`SELECT * FROM ${quoteSqlTableName(resource, table)} LIMIT 50`);
                          }}
                        >
                          <Table2 className="h-3.5 w-3.5 shrink-0" />
                          <span className="min-w-0 flex-1 truncate font-mono">{table.schema && resource.runtime === 'PostgreSQL' ? `${table.schema}.${table.name}` : table.name}</span>
                          <span className="text-[0.625rem] text-muted-foreground">{table.type === 'VIEW' ? 'view' : 'table'}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="px-2 py-3 text-xs text-muted-foreground">{tablesState.status === 'loading' ? <ContentLoading label="读取表列表" /> : '没有表。'}</div>
              )}
            </div>
          </aside>

          <main className="flex min-h-0 min-w-0 flex-col lg:grid lg:grid-rows-[15.3125rem_minmax(0,1fr)]">
            <section className="flex min-h-0 flex-col overflow-hidden border-b border-[hsl(var(--hairline))] bg-background/30">
              <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[hsl(var(--hairline))] px-3 py-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold">{adapter.consoleLabel}</div>
                  <div className="mt-0.5 truncate font-mono text-[0.6875rem] text-muted-foreground">{selectedTable ? `${tablesState.database || '-'}.${selectedTable.schema ? `${selectedTable.schema}.` : ''}${selectedTable.name}` : tablesState.database || '-'}</div>
                </div>
                <Button type="button" size="sm" disabled={!sql.trim() || resultState.status === 'loading' || (!canManageConsole && !sqlReadOnly)} onClick={() => void runSqlCommand()}>
                  {resultState.status === 'loading' ? <Loader2 className="animate-spin" /> : <Play />}
                  执行
                </Button>
              </div>
              <p className="shrink-0 px-3 pt-2 text-[0.6875rem] text-muted-foreground">多条 SQL 使用同一连接执行；查询结果按页签展示，修改结果连续显示。遇错停止，已提交修改不会自动回滚。</p>
              <div
                className="min-h-0 flex-1 overflow-y-auto p-3"
                style={{ overscrollBehavior: 'contain' }}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                    event.preventDefault();
                    void runSqlCommand();
                  }
                }}
              >
                <CodeEditor
                  label="命令"
                  value={sql}
                  onChange={setSql}
                  language="sql"
                  minHeight={120}
                  placeholder="SELECT * FROM users LIMIT 50"
                />
              </div>
            </section>

            <div className="flex min-h-0 min-w-0 flex-col overflow-hidden">
              {resultState.result?.resultSets?.length ? (
                <div role="tablist" aria-label="SQL 查询结果" className="flex shrink-0 gap-1 overflow-x-auto border-b border-[hsl(var(--hairline))] px-3 py-1">
                  {resultState.result.resultSets.map((item, index) => (
                    <button key={index} role="tab" aria-selected={activeResult === index} title={item.statement} type="button"
                      className={`h-8 shrink-0 rounded px-3 text-xs ${activeResult === index ? 'bg-primary/15 text-foreground' : 'text-muted-foreground hover:bg-accent'}`}
                      onClick={() => { setActiveResult(index); setResultMode('table'); }}>
                      查询 {index + 1} · {item.rowCount} 行
                    </button>
                  ))}
                  <button role="tab" aria-selected={activeResult === -1} type="button"
                    className={`h-8 shrink-0 rounded px-3 text-xs ${activeResult === -1 ? 'bg-primary/15 text-foreground' : 'text-muted-foreground hover:bg-accent'}`}
                    onClick={() => { setActiveResult(-1); setResultMode('output'); }}>执行记录</button>
                </div>
              ) : null}
              {resultState.result?.truncated ? (
                <div role="status" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn">
                  <span>结果太多，已缩减显示。修改语句可能已执行，请先核对数据，避免重复提交。</span>
                  <button type="button" className="shrink-0 underline underline-offset-2" onClick={() => { setActiveResult(-1); setResultMode('output'); }}>查看已有执行记录</button>
                </div>
              ) : null}
              {resultState.status === 'error' && resultState.failure ? <DatabaseExecutionNotice failure={resultState.failure} batchWrite={resultState.batchWrite} showDiagnostics={canManageConsole} /> : null}
              <div className="grid min-h-0 flex-1">
                <DbResultTable
                  state={resultState.result?.resultSets?.[activeResult] ? { status: 'ok', result: resultState.result.resultSets[activeResult] } : resultState}
                  emptyLabel="选择表或执行 SQL 后在这里显示结果。"
                  viewMode={resultMode}
                  onViewModeChange={setResultMode}
                />
              </div>
            </div>
          </main>
          {canManageConsole ? <section className="border-t border-[hsl(var(--hairline))] bg-background/30 p-3 lg:col-span-2">
            <details className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 p-3">
              <summary className="cursor-pointer text-xs font-semibold">初始化 / 迁移 / 重试</summary>
              <div className="mt-3 grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                <div className="space-y-2">
                  <div className="text-[0.6875rem] font-medium text-muted-foreground">执行初始化 SQL</div>
                  <textarea
                    className="min-h-28 w-full resize-y rounded-md border border-[hsl(var(--hairline))] bg-background px-3 py-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    value={initSql}
                    onChange={(event) => setInitSql(event.target.value)}
                    placeholder="CREATE TABLE example (id INT PRIMARY KEY);"
                  />
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" variant="outline" disabled={!initSql.trim() || initBusy !== null || !basePath} onClick={() => void runInitializationSql()}>
                      {initBusy === 'init-sql' ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                      执行初始化 SQL
                    </Button>
                    <Button type="button" size="sm" variant="ghost" disabled={!sql.trim()} onClick={() => setInitSql(sql)}>
                      载入当前命令
                    </Button>
                  </div>
                </div>
                <div className="space-y-2">
                  <div className="text-[0.6875rem] font-medium text-muted-foreground">执行迁移命令</div>
                  <input
                    className="h-9 w-full rounded-md border border-[hsl(var(--hairline))] bg-background px-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    value={migrationCommand}
                    onChange={(event) => setMigrationCommand(event.target.value)}
                    placeholder="pnpm exec prisma migrate deploy"
                  />
                  <Button type="button" size="sm" variant="outline" disabled={!resource.branchId || !migrationCommand.trim() || initBusy !== null} onClick={() => void runMigrationCommand()}>
                    {initBusy === 'migration' ? <Loader2 className="animate-spin" /> : <Play />}
                    执行迁移命令
                  </Button>
                  {initError ? <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{initError}</div> : null}
                  {initResult ? (
                    <pre className="max-h-32 overflow-auto rounded-md border border-[hsl(var(--hairline))] bg-background p-2 font-mono text-[0.6875rem] leading-5 text-muted-foreground">
                      {(initResult.error ? `[exit ${initResult.exitCode ?? 1}]\n${initResult.error}\n\n` : '') + (initResult.output || (initResult.ok === false ? '执行失败' : '执行完成'))}
                      {initResult.truncated ? '\n...(输出已截断)' : ''}
                    </pre>
                  ) : null}
                </div>
              </div>
            </details>
          </section> : <p className="border-t border-[hsl(var(--hairline))] p-3 text-xs text-muted-foreground lg:col-span-2">普通账号仅支持只读查询；写入、初始化和迁移请联系系统管理员。</p>}
        </div>
  );

  return (
    <>
      {workbenchOpen ? (
        <ResourceWorkbenchLauncher
          resource={resource}
          title={adapter.label}
          description="工作台已在全屏弹窗中打开，关闭全屏后将自动回到内嵌数据工作区。"
          onOpen={() => setWorkbenchOpen(true)}
        />
      ) : (
        <div className="overflow-hidden rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/20" data-testid="inline-sql-workbench">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 px-3 py-2 text-xs">
            <span className="font-mono text-muted-foreground">
              {tablesState.database || '-'}{selectedTable ? `.${selectedTable.schema ? `${selectedTable.schema}.` : ''}${selectedTable.name}` : ''} · :{resource.port || resource.containerPort || '?'}
            </span>
            <Button type="button" size="sm" variant="outline" onClick={() => setWorkbenchOpen(true)}>
              <Maximize2 />
              全屏工作台
            </Button>
          </div>
          <div className="lg:h-[38rem]">{workbenchBody}</div>
        </div>
      )}
      <ResourceWorkbenchModal
        open={workbenchOpen}
        title={`${resource.runtime} :${resource.port || resource.containerPort || '?'}`}
        subtitle={`${tablesState.database || '-'}${selectedTable ? `.${selectedTable.schema ? `${selectedTable.schema}.` : ''}${selectedTable.name}` : ''} · ${resource.displayName}`}
        onClose={() => { setWorkbenchOpen(false); onWorkbenchDismiss?.(); }}
      >
        {workbenchBody}
      </ResourceWorkbenchModal>
    </>
  );
}

function DbResultTable({
  state,
  emptyLabel,
  viewMode,
  onViewModeChange,
}: {
  state: DbResultState;
  emptyLabel: string;
  viewMode: WorkbenchResultMode;
  onViewModeChange: (mode: WorkbenchResultMode) => void;
}): JSX.Element {
  const hasRows = Boolean(state.result && state.result.columns.length > 0);
  const activeMode: WorkbenchResultMode = viewMode === 'table' && !hasRows ? 'output' : viewMode;
  const jsonRows = state.result
    ? state.result.rows.map((row) => Object.fromEntries(state.result!.columns.map((column, index) => [column, row[index] ?? null])))
    : [];
  const outputText = state.status === 'error'
    ? [state.result?.output, state.message || '执行失败'].filter(Boolean).join('\n\n')
    : state.result
      ? state.result.output
        ? `${state.result.output}${state.result.truncated ? '\n输出已截断。' : ''}`
        : state.result.columns.length > 0
        ? `返回 ${state.result.rowCount} 行。`
        : `执行完成，返回 ${state.result.rowCount} 行。`
      : emptyLabel;

  return (
    <div className="grid min-h-[18.75rem] grid-rows-[auto_minmax(0,1fr)] bg-background/20 lg:min-h-0">
      <div className="flex items-center justify-between gap-3 border-b border-[hsl(var(--hairline))] bg-background/30 px-3 py-2">
        <div className="min-w-0">
          <div className="text-xs font-semibold">结果</div>
          <div className="mt-0.5 font-mono text-[0.6875rem] text-muted-foreground">
            {hasRows ? `${state.result?.rowCount || 0} rows` : 'command output'}
          </div>
        </div>
        <div className="flex items-center gap-1 rounded-md border border-[hsl(var(--hairline))] bg-background/70 p-1">
          {(['table', 'json', 'output'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              className={`cds-touch-target inline-flex h-7 items-center gap-1.5 rounded px-2 text-[0.6875rem] transition-colors ${activeMode === mode ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}
              onClick={() => onViewModeChange(mode)}
            >
              {mode === 'table' ? <Table2 className="h-3.5 w-3.5" /> : mode === 'json' ? <Braces className="h-3.5 w-3.5" /> : <Terminal className="h-3.5 w-3.5" />}
              {resultModeLabel(mode)}
            </button>
          ))}
        </div>
      </div>

      {state.status === 'loading' ? <ContentLoading label="读取查询结果" variant="table" /> : activeMode === 'table' && hasRows ? (
        <div className="min-h-0 overflow-auto">
          <table className="w-full min-w-[45rem] text-left text-xs">
            <thead className="sticky top-0 bg-[hsl(var(--surface-sunken))] text-muted-foreground">
              <tr>
                {state.result!.columns.map((column) => <th key={column} className="px-3 py-2 font-medium">{column}</th>)}
              </tr>
            </thead>
            <tbody>
              {state.result!.rows.map((row, rowIndex) => (
                <tr
                  // eslint-disable-next-line react/no-array-index-key
                  key={rowIndex}
                  className="border-t border-[hsl(var(--hairline))] hover:bg-[hsl(var(--surface-sunken))]/70"
                >
                  {state.result!.columns.map((column, columnIndex) => (
                    <td key={`${column}-${columnIndex}`} className="max-w-[16.25rem] truncate px-3 py-2 font-mono text-muted-foreground" title={row[columnIndex] || ''}>
                      {row[columnIndex] ?? 'NULL'}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : activeMode === 'json' ? (
        <pre className="min-h-0 overflow-auto p-3 font-mono text-xs leading-5">
          {highlightedCode(JSON.stringify(jsonRows, null, 2), 'json')}
        </pre>
      ) : (
        <pre className={`min-h-0 overflow-auto p-3 font-mono text-xs leading-5 ${state.status === 'error' ? 'text-destructive' : 'text-muted-foreground'}`}>
          {outputText}
        </pre>
      )}
    </div>
  );
}
interface ResourceBackupEntry {
  id: string;
  name: string;
  sizeBytes: number;
  createdAt: string;
  runtime: string;
  database?: string;
}

function ResourceBackupsPanel({
  resource,
  permissions,
  busy,
  onCreateCloneTask,
}: {
  resource: BranchResource;
  permissions: ResourcePermissionSummary | null;
  busy: boolean;
  onCreateCloneTask: (input: ResourceCloneInput) => Promise<void>;
}): JSX.Element {
  const cloneTasks = resource.cloneTasks || [];
  const canCloneDatabase = resourcePermissionAllows(permissions, 'database-clone');
  const canConnectExisting = resourcePermissionAllows(permissions, 'database-connect-existing');
  const canCreateBackup = resourcePermissionAllows(permissions, 'backup-create');
  const canRestoreBackup = resourcePermissionAllows(permissions, 'backup-restore');
  const [backupState, setBackupState] = useState<{
    status: 'idle' | 'loading' | 'ok' | 'error';
    backups: ResourceBackupEntry[];
    message?: string;
    database?: string;
    supported?: boolean;
  }>({ status: 'idle', backups: [] });
  const [backupBusy, setBackupBusy] = useState<'manual' | 'restore' | null>(null);
  const [promptDialog, setPromptDialog] = useState<ResourceConfirmDialogState | null>(null);

  const loadBackups = useCallback(async () => {
    if (!resource.branchId || resource.kind !== 'database') {
      setBackupState({ status: 'ok', backups: [], supported: false, message: '当前资源没有分支上下文，暂不能读取备份。' });
      return;
    }
    setBackupState((current) => ({ ...current, status: 'loading', message: undefined }));
    try {
      const res = await apiRequest<{
        backups: ResourceBackupEntry[];
        database?: string;
        supported?: boolean;
        message?: string;
      }>(`/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/backups`);
      setBackupState({
        status: 'ok',
        backups: res.backups || [],
        database: res.database,
        supported: res.supported !== false,
        message: res.message,
      });
    } catch (err) {
      setBackupState({ status: 'error', backups: [], message: err instanceof ApiError ? err.message : String(err) });
    }
  }, [resource.branchId, resource.id, resource.kind]);

  useEffect(() => {
    void loadBackups();
  }, [loadBackups]);

  async function createManualBackup(): Promise<void> {
    if (!resource.branchId) return;
    setBackupBusy('manual');
    try {
      await apiRequest(`/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/backups`, {
        method: 'POST',
        body: { reason: 'manual' },
      });
      await loadBackups();
    } catch (err) {
      setBackupState((current) => ({ ...current, status: 'error', message: err instanceof ApiError ? err.message : String(err) }));
    } finally {
      setBackupBusy(null);
    }
  }

  function restoreBackup(backup: ResourceBackupEntry): void {
    if (!resource.branchId) return;
    setPromptDialog({
      kind: 'confirm-name',
      title: `从备份恢复覆盖 ${resource.displayName}`,
      description: `即将使用备份 ${backup.name} 覆盖当前数据库，此操作会替换现有数据并写入审计日志。`,
      expectedName: resource.serviceName,
      confirmLabel: '确认恢复并覆盖',
      destructive: true,
      onConfirm: async (confirmResourceName) => {
        if (!resource.branchId) return;
        setBackupBusy('restore');
        try {
          await apiRequest(`/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/restore-backup`, {
            method: 'POST',
            body: { backupName: backup.name, confirmResourceName },
          });
          await loadBackups();
        } catch (err) {
          setBackupState((current) => ({ ...current, status: 'error', message: err instanceof ApiError ? err.message : String(err) }));
        } finally {
          setBackupBusy(null);
        }
      },
    });
  }

  function createDatabaseFromBackup(backup: ResourceBackupEntry): void {
    setPromptDialog({
      kind: 'target-database',
      title: '从备份派生新的分支数据库',
      description: `基于备份 ${backup.name} 创建独立分支库，不会修改原主库数据。`,
      defaultName: backup.database ? `${backup.database}_copy` : '',
      confirmLabel: '创建分支数据库',
      onConfirm: async (targetDatabase) => {
        await onCreateCloneTask({ mode: 'restore-backup', backupName: backup.name, backupId: backup.id, targetDatabase });
        await loadBackups();
      },
    });
  }

  function connectExistingDatabase(): void {
    setPromptDialog({
      kind: 'connect-existing',
      title: `连接已有 ${resource.runtime} 数据库`,
      description: '外部连接串仅写入当前分支隔离作用域，不会修改项目默认主库；保存记录进入审计。',
      defaultAlias: `${resource.serviceName}-external`,
      onConfirm: async (connectionString, externalConnectionName) => {
        await onCreateCloneTask({ mode: 'connect-existing', connectionString, externalConnectionName });
      },
    });
  }

  return (
    <div className="space-y-3 text-sm">
      {/* 三列并排隔离动作卡：替代原先三块纵向堆叠长框与内部开发术语草稿 */}
      <div className="grid gap-2.5 sm:grid-cols-3">
        <div className="flex flex-col justify-between gap-2.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/40 p-3">
          <div>
            <div className="text-xs font-semibold text-foreground">新建分支空库</div>
            <div className="mt-1 text-[0.6875rem] leading-4 text-muted-foreground">创建与主库完全隔离的空白数据库供本分支独立初始化与读写。</div>
          </div>
          <Button type="button" size="sm" variant="outline" disabled={busy || resource.kind !== 'database' || !canCloneDatabase} title={!canCloneDatabase ? resourcePermissionReason(permissions, 'database-clone') : undefined} onClick={() => void onCreateCloneTask({ mode: 'empty' })}>
            {busy ? <Loader2 className="animate-spin" /> : <Database />}
            创建空库
          </Button>
        </div>

        <div className="flex flex-col justify-between gap-2.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/40 p-3">
          <div>
            <div className="text-xs font-semibold text-foreground">克隆主库快照</div>
            <div className="mt-1 text-[0.6875rem] leading-4 text-muted-foreground">从默认主分支库复制结构与基线数据，本分支写入不影响主库。</div>
          </div>
          <Button type="button" size="sm" variant="outline" disabled={busy || resource.kind !== 'database' || !canCloneDatabase} title={!canCloneDatabase ? resourcePermissionReason(permissions, 'database-clone') : undefined} onClick={() => void onCreateCloneTask({ mode: 'clone-main' })}>
            {busy ? <Loader2 className="animate-spin" /> : <Copy />}
            克隆主库
          </Button>
        </div>

        <div className="flex flex-col justify-between gap-2.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/40 p-3">
          <div>
            <div className="text-xs font-semibold text-foreground">接入外部数据库</div>
            <div className="mt-1 text-[0.6875rem] leading-4 text-muted-foreground">将已有外部库连接串仅绑定到当前分支作用域，操作计入审计。</div>
          </div>
          <Button type="button" size="sm" variant="outline" disabled={busy || resource.kind !== 'database' || !canConnectExisting} title={!canConnectExisting ? resourcePermissionReason(permissions, 'database-connect-existing') : undefined} onClick={() => void connectExistingDatabase()}>
            {busy ? <Loader2 className="animate-spin" /> : <ExternalLink />}
            接入外部库
          </Button>
        </div>
      </div>
      <div className="rounded-md border border-[hsl(var(--hairline))] px-3 py-3">
        <div className="mb-2 flex items-center justify-between gap-3">
          <div>
            <div className="text-xs font-semibold text-muted-foreground">备份文件</div>
            {backupState.database ? <div className="mt-1 font-mono text-[0.6875rem] text-muted-foreground">{backupState.database}</div> : null}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={backupState.status === 'loading'} onClick={() => void loadBackups()}>
              <RefreshCw className={backupState.status === 'loading' ? 'animate-spin' : ''} />
              刷新
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={busy || backupBusy !== null || resource.kind !== 'database' || backupState.supported === false || !canCreateBackup} title={!canCreateBackup ? resourcePermissionReason(permissions, 'backup-create') : undefined} onClick={() => void createManualBackup()}>
              {backupBusy === 'manual' ? <Loader2 className="animate-spin" /> : <Database />}
              手动备份
            </Button>
          </div>
        </div>
        {backupState.status === 'loading' ? <ContentLoading label="读取备份列表" variant="rows" /> : backupState.status === 'error' ? (
          <div className="text-xs leading-5 text-destructive">{backupState.message}</div>
        ) : backupState.supported === false ? (
          <div className="text-xs leading-5 text-muted-foreground">{backupState.message || '当前数据库类型的资源级备份恢复待接入。'}</div>
        ) : backupState.backups.length > 0 ? (
          <div className="space-y-2">
            {backupState.backups.slice(0, 6).map((backup) => (
              <div key={backup.id} className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-2 rounded-md bg-[hsl(var(--surface-sunken))]/45 px-3 py-2 text-xs">
                <div className="min-w-0">
                  <div className="truncate font-mono" title={backup.name}>{backup.name}</div>
                  <div className="mt-0.5 text-muted-foreground">{formatBytes(backup.sizeBytes)} · {new Date(backup.createdAt).toLocaleString()}</div>
                </div>
                <span className="rounded border border-[hsl(var(--hairline))] px-2 py-0.5 text-muted-foreground">{backup.runtime}</span>
                <Button type="button" size="sm" variant="outline" disabled={busy || backupBusy !== null || !canRestoreBackup} title={!canRestoreBackup ? resourcePermissionReason(permissions, 'backup-restore') : undefined} onClick={() => void restoreBackup(backup)}>
                  {backupBusy === 'restore' ? <Loader2 className="animate-spin" /> : <RotateCw />}
                  恢复
                </Button>
                <Button type="button" size="sm" variant="outline" disabled={busy || backupBusy !== null || !canRestoreBackup} title={!canRestoreBackup ? resourcePermissionReason(permissions, 'backup-restore') : undefined} onClick={() => void createDatabaseFromBackup(backup)}>
                  <Database />
                  新库
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-xs text-muted-foreground">还没有可恢复的备份文件。</div>
        )}
      </div>
      <div className="rounded-md border border-[hsl(var(--hairline))] px-3 py-3">
        <div className="mb-2 text-xs font-semibold text-muted-foreground">最近任务</div>
        {cloneTasks.length > 0 ? (
          <div className="space-y-2">
            {cloneTasks.slice(0, 4).map((task) => (
              <div key={task.id} className="flex items-center justify-between gap-3 rounded-md bg-[hsl(var(--surface-sunken))]/45 px-3 py-2 text-xs">
                <div className="min-w-0">
                  <div className="font-medium">{task.mode} · {task.strategy}</div>
                  <div className="truncate text-muted-foreground">{task.progressMessage || task.status}</div>
                </div>
                <span className={`rounded border px-2 py-0.5 ${task.status === 'completed' ? 'border-ok/30 text-ok' : task.status === 'failed' ? 'border-destructive/30 text-destructive' : 'border-warn/30 text-warn'}`}>
                  {task.progress}%
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-xs text-muted-foreground">还没有数据库创建或克隆任务。</div>
        )}
      </div>
      <ResourcePromptDialog prompt={promptDialog} onClose={() => setPromptDialog(null)} />
    </div>
  );
}

function ResourceVariablesPanel({
  resource,
  onCopy,
  onOpenConfigVariables,
}: {
  resource: BranchResource;
  onCopy: (value: string) => Promise<void>;
  onOpenConfigVariables?: () => void;
}): JSX.Element {
  if (resource.envKeys.length === 0) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 px-4 py-3 text-xs text-muted-foreground">
        <span>该资源未单独声明固定注入键，消费服务通过项目或分支环境变量连接此实例。</span>
        {onOpenConfigVariables ? (
          <Button type="button" size="sm" variant="outline" onClick={onOpenConfigVariables}>
            查看分支生效变量
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>以下变量键供依赖服务读取连接配置（点击可复制键名）：</span>
        {onOpenConfigVariables ? (
          <button type="button" onClick={onOpenConfigVariables} className="font-medium text-primary hover:underline">
            前往「配置 → 生效变量」查看实际生效值
          </button>
        ) : null}
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {resource.envKeys.map((key) => (
          <button
            key={key}
            type="button"
            onClick={() => void onCopy(key)}
            className="flex items-center justify-between gap-2 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 px-3 py-2 text-left transition-colors hover:border-primary/40 hover:bg-[hsl(var(--surface-sunken))]"
            title={`点击复制变量名 ${key}`}
          >
            <code className="min-w-0 truncate font-mono text-xs font-semibold text-foreground">{key}</code>
            <Copy className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </button>
        ))}
      </div>
    </div>
  );
}

function ResourceMetricsPanel({ resource }: { resource: BranchResource }): JSX.Element {
  const [state, setState] = useState<ResourceMetricsState>({ status: 'idle' });

  const readMetrics = useCallback<DrawerReadTask>(async (signal, current) => {
    if (!resource.branchId) {
      setState({ status: 'error', message: '资源缺少所属分支，无法读取指标。' });
      return;
    }
    setState((current) => current.status === 'ok' ? current : { status: 'loading' });
    try {
      const data = await apiRequest<ResourceMetricsResponse>(
        `/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/metrics`, { signal },
      );
      if (current()) setState({ status: 'ok', data });
    } catch (err) {
      if (!current()) return;
      setState({ status: 'error', message: err instanceof ApiError ? err.message : String(err) });
    }
  }, [resource.branchId, resource.id]);

  const loadMetrics = useDrawerPolling(readMetrics, 5_000);

  if (state.status === 'idle' || state.status === 'loading') {
    return <ContentLoading label="读取资源指标" variant="panel" />;
  }

  if (state.status === 'error') {
    return (
      <div className="rounded-md border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
        <div className="flex items-center gap-2">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>读取指标失败：{state.message}</span>
          <Button type="button" size="sm" variant="outline" className="ml-auto" onClick={() => void loadMetrics()}>
            <RefreshCw />重试
          </Button>
        </div>
      </div>
    );
  }

  const { data } = state;
  const { stats } = data;
  if (!stats) {
    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
          <span className="truncate font-mono">{data.containerName || resource.containerName || resource.serviceName}</span>
          <Button type="button" size="sm" variant="ghost" onClick={() => void loadMetrics()}>
            <RefreshCw />刷新
          </Button>
        </div>
        <div className="rounded-md border border-dashed border-[hsl(var(--hairline))] bg-card px-5 py-8 text-center text-sm text-muted-foreground">
          当前状态为 {resourceStatusLabel(resource.status)}，没有可读的实时容器指标。
        </div>
      </div>
    );
  }

  const metrics = [
    { label: 'CPU', value: `${stats.cpuPercent.toFixed(1)}%` },
    { label: '内存', value: `${stats.memPercent.toFixed(1)}%`, sub: `${formatBytes(stats.memUsedBytes)} / ${formatBytes(stats.memLimitBytes)}` },
    { label: '网络入站', value: formatBytes(stats.netRxBytes) },
    { label: '网络出站', value: formatBytes(stats.netTxBytes) },
    { label: '磁盘读取', value: formatBytes(stats.blockReadBytes) },
    { label: '磁盘写入', value: formatBytes(stats.blockWriteBytes) },
    { label: 'PIDs', value: String(stats.pids) },
    { label: '采集时间', value: new Date(data.ts).toLocaleTimeString() },
  ];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
        <span className="truncate font-mono" title={data.containerName || undefined}>{data.containerName || resource.containerName || resource.serviceName}</span>
        <Button type="button" size="sm" variant="ghost" onClick={() => void loadMetrics()}>
          <RefreshCw />刷新
        </Button>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <MetricBar label="CPU" value={stats.cpuPercent} unit="%" max={100} />
        <MetricBar label="内存" value={stats.memPercent} unit="%" max={100} sub={`${formatBytes(stats.memUsedBytes)} / ${formatBytes(stats.memLimitBytes)}`} />
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {metrics.map((metric) => (
          <div key={metric.label} className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 px-3 py-2.5">
            <div className="text-[0.6875rem] text-muted-foreground">{metric.label}</div>
            <div className="mt-0.5 font-mono text-xs font-semibold text-foreground">{metric.value}</div>
            {'sub' in metric && metric.sub ? <div className="mt-0.5 text-[0.625rem] text-muted-foreground">{metric.sub}</div> : null}
          </div>
        ))}
      </div>
    </div>
  );
}

function ResourceLogsPanel({ resource }: { resource: BranchResource }): JSX.Element {
  const [state, setState] = useState<ResourceLogsState>({ status: 'idle' });

  const loadLogs = useCallback(async () => {
    if (!resource.branchId) {
      setState({ status: 'error', message: '资源缺少所属分支，无法读取日志。' });
      return;
    }
    setState((current) => current.status === 'ok' ? current : { status: 'loading' });
    try {
      const data = await apiRequest<ResourceLogsResponse>(
        `/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/logs?tail=200`,
      );
      setState({ status: 'ok', data });
    } catch (err) {
      setState({ status: 'error', message: err instanceof ApiError ? err.message : String(err) });
    }
  }, [resource.branchId, resource.id]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  if (state.status === 'idle' || state.status === 'loading') {
    return <ContentLoading label="读取资源日志" variant="log" />;
  }

  if (state.status === 'error') {
    return (
      <div className="rounded-md border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
        <div className="flex items-center gap-2">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>读取日志失败：{state.message}</span>
          <Button type="button" size="sm" variant="outline" className="ml-auto" onClick={() => void loadLogs()}>
            <RefreshCw />重试
          </Button>
        </div>
      </div>
    );
  }

  const logs = normalizeContainerLogsForDisplay(state.data.logs || '');
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
        <div className="min-w-0">
          <div className="truncate font-mono" title={state.data.containerName}>{state.data.containerName}</div>
          <div>最近 {state.data.tail} 行{state.data.masked ? ' · 已脱敏' : ''}</div>
        </div>
        <Button type="button" size="sm" variant="ghost" onClick={() => void loadLogs()}>
          <RefreshCw />刷新
        </Button>
      </div>
      {logs ? (
        <pre className="max-h-[26.25rem] overflow-auto rounded-md border border-[hsl(var(--hairline-strong))]/55 bg-[hsl(var(--code-bg))] px-3 py-3 font-mono text-xs font-medium leading-[1.45rem] text-[hsl(var(--code-fg))]">
          {logs}
        </pre>
      ) : (
        <div className={DETAIL_LOG_EMPTY_CLASS}>
          该资源暂时没有容器日志。
        </div>
      )}
    </div>
  );
}

interface ResourceAuditLog {
  id: string;
  at: string;
  type: string;
  actor?: string;
  note?: string;
  result?: 'success' | 'failed' | 'pending';
}

function ResourceSettingsPanel({ resource, permissions }: { resource: BranchResource; permissions: ResourcePermissionSummary | null }): JSX.Element {
  const [auditState, setAuditState] = useState<{ status: 'idle' | 'loading' | 'ok' | 'error'; logs: ResourceAuditLog[]; message?: string }>({ status: 'idle', logs: [] });
  const [dangerBusy, setDangerBusy] = useState<'clear' | 'delete' | 'write-sql' | null>(null);
  const [dangerSql, setDangerSql] = useState('');
  const [dangerMessage, setDangerMessage] = useState<string | null>(null);
  const [promptDialog, setPromptDialog] = useState<ResourceConfirmDialogState | null>(null);

  useEffect(() => {
    if (!resource.branchId) return;
    let cancelled = false;
    setAuditState({ status: 'loading', logs: [] });
    apiRequest<{ logs: ResourceAuditLog[] }>(`/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/audit`)
      .then((res) => {
        if (!cancelled) setAuditState({ status: 'ok', logs: res.logs || [] });
      })
      .catch((err) => {
        if (!cancelled) setAuditState({ status: 'error', logs: [], message: err instanceof ApiError ? err.message : String(err) });
      });
    return () => { cancelled = true; };
  }, [resource.branchId, resource.id]);

  function runDangerAction(action: 'clear' | 'delete' | 'write-sql'): void {
    if (!resource.branchId) return;
    const actionTitle =
      action === 'clear'
        ? `清空 ${resource.displayName} 数据`
        : action === 'delete'
          ? `删除分支数据库 ${resource.displayName}`
          : `在 ${resource.displayName} 执行写 SQL`;
    setPromptDialog({
      kind: 'confirm-name',
      title: actionTitle,
      description: '后端将校验管理员权限与资源名匹配，自动创建前置安全备份并记录完整审计日志。',
      expectedName: resource.serviceName,
      confirmLabel: action === 'clear' ? '确认清空数据' : action === 'delete' ? '确认删除分支库' : '确认执行写 SQL',
      destructive: true,
      onConfirm: async (confirmResourceName) => {
        if (!resource.branchId) return;
        setDangerBusy(action);
        setDangerMessage(null);
        try {
          if (action === 'clear') {
            await apiRequest(`/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/clear-data`, {
              method: 'POST',
              body: { confirmResourceName },
            });
            setDangerMessage('数据已清空，操作前备份和审计日志已记录。');
          } else if (action === 'delete') {
            await apiRequest(`/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}`, {
              method: 'DELETE',
              body: { confirmResourceName },
            });
            setDangerMessage('分支数据库已删除，连接变量已从分支 scope 移除。');
          } else {
            await apiRequest(`/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/data/query-write`, {
              method: 'POST',
              body: { sql: dangerSql, confirmResourceName },
            });
            setDangerMessage('写 SQL 已执行并记录审计日志。');
          }
          const res = await apiRequest<{ logs: ResourceAuditLog[] }>(`/api/branches/${encodeURIComponent(resource.branchId)}/resources/${encodeURIComponent(resource.id)}/audit`);
          setAuditState({ status: 'ok', logs: res.logs || [] });
        } catch (err) {
          setDangerMessage(err instanceof ApiError ? err.message : String(err));
        } finally {
          setDangerBusy(null);
        }
      },
    });
  }

  if (resource.runtime === 'SQL Server') {
    return <p className="rounded-md bg-muted/50 p-3 text-sm">SQL Server 支持在「数据」中临时查表。当前不提供清空、删除或恢复业务库的操作。</p>;
  }
  const supportsWriteSql = resource.runtime === 'MySQL' || resource.runtime === 'PostgreSQL';
  const supportsClear = supportsBranchDatabase(resource) || resource.kind === 'cache';
  const supportsDelete = supportsBranchDatabase(resource);
  const canClearData = resourcePermissionAllows(permissions, 'data-clear');
  const canDeleteResource = resourcePermissionAllows(permissions, 'resource-delete');
  const canWriteSql = resourcePermissionAllows(permissions, 'data-write');

  return (
    <div className="space-y-3 text-sm">
      <div className={`rounded-md border px-3 py-2 text-xs leading-5 ${permissions ? 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 text-muted-foreground' : 'border-warn/30 bg-warn-soft text-warn'}`}>
        当前权限：{permissions ? permissions.role : '加载中'}。生产相关资源：{permissions?.productionLike ? '是' : '否'}。
        {permissions?.role === 'member' ? '普通成员只能查看连接信息，写入类按钮会被禁用。' : null}
      </div>
      <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs leading-5 text-destructive">
        危险操作保护：删除、清空数据、恢复覆盖、写 SQL、开启生产库公网访问必须二次确认，并记录操作者、时间、资源和结果。
      </div>
      {resource.source === 'infra' ? (
        <div className="space-y-3 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-xs font-semibold text-destructive">危险操作</div>
              <div className="mt-1 text-xs leading-5 text-muted-foreground">后端会校验管理员权限、资源名确认，并先创建安全备份。</div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" disabled={!supportsClear || dangerBusy !== null || !canClearData} title={!canClearData ? resourcePermissionReason(permissions, 'data-clear') : undefined} onClick={() => void runDangerAction('clear')}>
                {dangerBusy === 'clear' ? <Loader2 className="animate-spin" /> : <RotateCw />}
                清空数据
              </Button>
              <Button type="button" size="sm" variant="destructive" disabled={!supportsDelete || dangerBusy !== null || !canDeleteResource} title={!canDeleteResource ? resourcePermissionReason(permissions, 'resource-delete') : undefined} onClick={() => void runDangerAction('delete')}>
                {dangerBusy === 'delete' ? <Loader2 className="animate-spin" /> : <Trash2 />}
                删除分支库
              </Button>
            </div>
          </div>
          {supportsWriteSql ? (
            <div className="grid gap-2">
              <textarea
                value={dangerSql}
                onChange={(event) => setDangerSql(event.target.value)}
                className="min-h-[5.25rem] resize-y rounded-md border border-destructive/25 bg-background px-3 py-2 font-mono text-xs outline-none focus:border-destructive"
                placeholder="INSERT / UPDATE / DELETE / CREATE / ALTER / DROP / TRUNCATE / REPLACE"
                spellCheck={false}
              />
              <div className="flex justify-end">
                <Button type="button" size="sm" variant="destructive" disabled={!dangerSql.trim() || dangerBusy !== null || !canWriteSql} title={!canWriteSql ? resourcePermissionReason(permissions, 'data-write') : undefined} onClick={() => void runDangerAction('write-sql')}>
                  {dangerBusy === 'write-sql' ? <Loader2 className="animate-spin" /> : <Play />}
                  执行写 SQL
                </Button>
              </div>
            </div>
          ) : null}
          {dangerMessage ? <div className="text-xs leading-5 text-muted-foreground">{dangerMessage}</div> : null}
        </div>
      ) : null}
      <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 px-3 py-2">
        权限：成员查看连接信息，开发者可重启和开启临时访问，管理员可删除资源、恢复备份和修改公网策略。
      </div>
      <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 px-3 py-2">
        审计：资源创建、删除、重启、外部访问、数据库克隆、备份恢复、凭据重置都进入审计日志。
      </div>
      <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 px-3 py-3">
        <div className="mb-2 text-xs font-semibold text-muted-foreground">最近审计</div>
        {auditState.status === 'loading' ? <ContentLoading label="读取设置审计" variant="rows" /> : auditState.status === 'error' ? (
          <div className="text-xs text-destructive">{auditState.message}</div>
        ) : auditState.logs.length > 0 ? (
          <div className="space-y-2">
            {auditState.logs.slice(0, 6).map((log) => (
              <div key={log.id} className="rounded-md border border-[hsl(var(--hairline))] px-3 py-2 text-xs">
                <div className="flex items-center justify-between gap-3">
                  <span className="font-medium">{log.type}</span>
                  <span className="font-mono text-muted-foreground">{log.at}</span>
                </div>
                <div className="mt-1 text-muted-foreground">{log.note || '-'}</div>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-xs text-muted-foreground">当前资源还没有审计事件。</div>
        )}
      </div>
      <ResourcePromptDialog prompt={promptDialog} onClose={() => setPromptDialog(null)} />
    </div>
  );
}

export function classifyServiceLogLine(line: string): 'error' | 'warn' | 'ok' | 'normal' {
  const sanitized = line
    .replace(/\b(?:no|zero|0|without)\s+(?:errors?|exceptions?|failures?|warnings?|issues?)\b/gi, ' ')
    .replace(/(?:无|未|零|没有|未见|未发现|免于)(?:任何)?(?:错误|异常|失败|崩溃|警告|超时)/g, ' ');

  if (
    /\b(?:ERROR|FATAL|PANIC|CRITICAL|SEVERE|FAILED|EXCEPTION|UNHANDLED|EACCES|EADDRINUSE|ECONNREFUSED|OOMKILLED|OOM)\b/i.test(sanitized)
    || /\blevel=(?:error|fatal|panic)\b/i.test(sanitized)
    || /[A-Za-z0-9_.$]+Exception\b/.test(sanitized)
    || /\bTraceback\s+\(most recent call last\)/i.test(sanitized)
    || /\bstatus[=:\s]+5\d{2}\b|\bHTTP\/[\d.]+"\s+5\d{2}\b/i.test(sanitized)
    || /错误|异常|失败|崩溃/.test(sanitized)
  ) {
    return 'error';
  }
  if (
    /\b(?:WARN|WARNING|DEPRECATED|TIMEOUT)\b/i.test(sanitized)
    || /\blevel=warn(?:ing)?\b/i.test(sanitized)
    || /\bstatus[=:\s]+4\d{2}\b|\bHTTP\/[\d.]+"\s+4\d{2}\b/i.test(sanitized)
    || /警告|超时/.test(sanitized)
  ) {
    return 'warn';
  }
  const readinessSanitized = sanitized
    .replace(/\b(?:not|never|un|non-?|failed\s+to|unable\s+to)\s*(?:ready|listening|started|succeeded|connected|healthy)\b/gi, ' ')
    .replace(/(?:未|尚未|没有)(?:就绪|启动|连接)/g, ' ');
  if (/\b(?:listening|ready|started|succeeded|connected|healthy)\b|启动成功|已就绪/i.test(readinessSanitized)) {
    return 'ok';
  }
  return 'normal';
}

export function ServiceLogsPanel({
  service,
  state,
  query = '',
  replica,
  issueSeed,
  onRedeployService,
  redeployBusy = false,
  onOpenServiceRuntime,
}: {
  service: ServiceState | null;
  state: ServiceLogsState;
  query?: string;
  /** 副本容器时传入：面板标题亮明身份（2026-07-26 用户反馈「没有清晰的东西证明是副本的日志」） */
  replica?: { pid: string; memberId: string };
  /** 从异常卡片或失败诊断一键跳入时，自动激活「仅看异常」 */
  issueSeed?: { nonce: number; enabled: boolean };
  /** 日志终端就地单服务重新部署，看完报错无需跨页签找按钮 */
  onRedeployService?: (profileId: string) => void;
  redeployBusy?: boolean;
  onOpenServiceRuntime?: (profileId: string) => void;
}): JSX.Element {
  const logs = state.status === 'ok' ? (state.logs || '') : '';
  const isCurrent = service && state.profileId === service.profileId;
  const displayLogs = isCurrent ? logs : '';
  const rawVisibleLogs = normalizeContainerLogsForDisplay(displayLogs);
  const trimmedQuery = query.trim();
  const serviceLogViewportClass = 'min-h-0 flex-1 overflow-auto';
  const [onlyIssues, setOnlyIssues] = useState(() => Boolean(issueSeed?.enabled));
  const lastIssueSeedNonceRef = useRef<number | undefined>(issueSeed?.nonce);
  const [wrapLines, setWrapLines] = useState(true);
  const preRef = useRef<HTMLPreElement | null>(null);

  const parsedLines = useMemo(() => {
    if (!rawVisibleLogs) return [];
    return rawVisibleLogs.split(/\r?\n/).map((text) => ({
      text,
      tone: classifyServiceLogLine(text),
    }));
  }, [rawVisibleLogs]);

  const queryFilteredLines = useMemo(
    () => (trimmedQuery ? parsedLines.filter((item) => textMatchesQuery(item.text, trimmedQuery)) : parsedLines),
    [parsedLines, trimmedQuery],
  );

  const issueLines = useMemo(
    () => queryFilteredLines.filter((item) => item.tone === 'error' || item.tone === 'warn'),
    [queryFilteredLines],
  );
  const displayedLines = onlyIssues ? issueLines : queryFilteredLines;

  const scrollToLatest = useCallback(() => {
    const el = preRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  useEffect(() => {
    if (issueSeed && issueSeed.nonce !== lastIssueSeedNonceRef.current) {
      lastIssueSeedNonceRef.current = issueSeed.nonce;
      setOnlyIssues(Boolean(issueSeed.enabled));
    }
  }, [issueSeed]);

  useEffect(() => {
    if (state.status !== 'ok' || !isCurrent || !rawVisibleLogs) return;
    scrollToLatest();
  }, [isCurrent, rawVisibleLogs, replica?.memberId, scrollToLatest, service?.profileId, state.status]);

  if (!service) {
    return <div className={DETAIL_LOG_EMPTY_CLASS}>选择一个服务查看容器日志。</div>;
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-4 pt-3">
      <div className="flex h-full min-h-0 flex-1 flex-col rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45">
        <div className="flex min-h-0 flex-1 flex-col px-4 py-3">
          <div className="mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2 text-xs text-foreground/80">
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              {replica ? (
                <>
                  <span className="shrink-0 rounded border border-indigo-500/50 bg-indigo-500/10 px-1.5 py-0.5 text-[0.625rem] font-semibold text-indigo-600 dark:text-indigo-400">复制集副本</span>
                  <span className="truncate font-medium">{replica.pid} · <b className="font-mono font-semibold text-foreground">{replica.memberId}</b> 的容器日志</span>
                </>
              ) : (
                <span className="truncate font-medium">主容器 <b className="font-mono font-semibold text-foreground">{service.profileId}</b> 的日志</span>
              )}
              {state.status === 'ok' && isCurrent && parsedLines.length > 0 ? (
                <span className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-1.5 py-0.5 font-mono text-[0.6875rem] font-medium text-muted-foreground">
                  {onlyIssues
                    ? `异常 ${displayedLines.length} / ${parsedLines.length} 行`
                    : trimmedQuery
                      ? `匹配 ${displayedLines.length} / ${parsedLines.length} 行`
                      : `共 ${parsedLines.length} 行`}
                </span>
              ) : null}
              {state.status === 'ok' && isCurrent && issueLines.length > 0 ? (
                <span className="rounded border border-warn/40 bg-warn-soft px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold text-[hsl(var(--warn-ink))]">
                  检出 {issueLines.length} 条异常/警告
                </span>
              ) : null}
            </span>
            <span className="flex shrink-0 flex-wrap items-center gap-1.5">
              {state.status === 'loading' && isCurrent ? (
                <span className="font-medium text-muted-foreground">读取中...</span>
              ) : (
                <>
                  <button
                    type="button"
                    aria-pressed={onlyIssues}
                    onClick={() => setOnlyIssues((cur) => !cur)}
                    disabled={parsedLines.length === 0}
                    className={`inline-flex h-6 items-center gap-1 rounded border px-2 text-[0.6875rem] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                      onlyIssues
                        ? 'border-warn/50 bg-warn-soft font-semibold text-[hsl(var(--warn-ink))]'
                        : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] text-foreground/75 hover:border-[hsl(var(--hairline-strong))] hover:text-foreground'
                    }`}
                    title="只保留包含 ERROR / WARN / 4xx / 5xx / Exception 的日志行"
                  >
                    <AlertCircle className="h-3 w-3" />
                    仅看异常{issueLines.length > 0 ? ` (${issueLines.length})` : ''}
                  </button>
                  <button
                    type="button"
                    aria-pressed={wrapLines}
                    onClick={() => setWrapLines((cur) => !cur)}
                    disabled={parsedLines.length === 0}
                    className={`inline-flex h-6 items-center gap-1 rounded border px-2 text-[0.6875rem] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                      wrapLines
                        ? 'border-primary/45 bg-primary/10 font-semibold text-foreground'
                        : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] text-foreground/75 hover:border-[hsl(var(--hairline-strong))] hover:text-foreground'
                    }`}
                    title={wrapLines ? '当前自动折行，点击切换为单行横向滚动' : '当前单行横向滚动，点击切换为自动折行'}
                  >
                    <WrapText className="h-3 w-3" />
                    {wrapLines ? '自动折行' : '单行横滚'}
                  </button>
                  <button
                    type="button"
                    onClick={scrollToLatest}
                    disabled={parsedLines.length === 0}
                    className="inline-flex h-6 items-center gap-1 rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-2 text-[0.6875rem] font-medium text-foreground/75 transition-colors hover:border-[hsl(var(--hairline-strong))] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
                    title="滚动到最新输出末尾"
                  >
                    <ArrowDownToLine className="h-3 w-3" />
                    跳至最新
                  </button>
                  {onRedeployService && service.profileId ? (
                    <button
                      type="button"
                      disabled={redeployBusy}
                      onClick={() => onRedeployService(service.profileId)}
                      className="inline-flex h-6 items-center gap-1 rounded border border-primary/40 bg-primary/10 px-2 text-[0.6875rem] font-semibold text-primary transition-colors hover:bg-primary/20 disabled:cursor-not-allowed disabled:opacity-50"
                      title={`就地重新部署 ${service.profileId} 容器并在完成后自动刷新当前日志`}
                      data-testid="redeploy-current-log-service"
                    >
                      {redeployBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <RotateCw className="h-3 w-3" />}
                      {redeployBusy ? '正在重部署…' : '重部署此容器'}
                    </button>
                  ) : null}
                  {onOpenServiceRuntime && service.profileId ? (
                    <button
                      type="button"
                      onClick={() => onOpenServiceRuntime(service.profileId)}
                      className="inline-flex h-6 items-center gap-1 rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-2 text-[0.6875rem] font-medium text-foreground/75 transition-colors hover:border-[hsl(var(--hairline-strong))] hover:text-foreground"
                      title={`前往架构与副本页调整 ${service.profileId} 的启动命令、端口或副本数`}
                    >
                      <Wrench className="h-3 w-3" />
                      运行参数
                    </button>
                  ) : null}
                </>
              )}
            </span>
          </div>
          {service.errorMessage ? (
            <div className="mb-2 shrink-0 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs font-medium leading-5 text-destructive">
              {service.errorMessage}
            </div>
          ) : null}
          {state.status === 'error' && isCurrent ? (
            <div className={`${serviceLogViewportClass} flex items-center justify-center rounded-md border border-destructive/30 bg-destructive/10 px-3 text-center text-xs font-medium leading-5 text-destructive`}>
              {state.message}
            </div>
          ) : state.status === 'loading' && isCurrent ? (
            <div className={`${serviceLogViewportClass} rounded-md border border-[hsl(var(--hairline-strong))]/55 bg-[hsl(var(--code-bg))] p-3`}>
              <ContentLoading label="读取服务日志" variant="log" />
            </div>
          ) : (
            <pre
              ref={preRef}
              className={`${serviceLogViewportClass} max-h-[58vh] md:max-h-none ${wrapLines ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'} rounded-md border border-[hsl(var(--hairline-strong))]/55 bg-[hsl(var(--code-bg))] p-3 font-mono text-xs font-medium leading-[1.45rem] text-[hsl(var(--code-fg))]`}
            >
              {!rawVisibleLogs
                ? '暂无容器日志。若容器不存在或已被清理，请重新部署该服务。'
                : trimmedQuery && queryFilteredLines.length === 0
                  ? '没有匹配当前搜索关键字的容器日志行。'
                  : onlyIssues && displayedLines.length === 0
                    ? (trimmedQuery
                        ? '匹配的日志行中未检出异常或警告（再次点击右上角「仅看异常」可查看该关键字的全部匹配行）。'
                        : '当前日志中未检出异常或警告行（再次点击右上角「仅看异常」可恢复全部输出）。')
                    : displayedLines.map((item, idx) => (
                      <span
                        key={idx}
                        className={
                          item.tone === 'error'
                            ? 'font-semibold text-bad'
                            : item.tone === 'warn'
                              ? 'font-semibold text-[hsl(var(--warn-ink))]'
                              : item.tone === 'ok'
                                ? 'font-semibold text-[hsl(var(--ok-ink))]'
                                : undefined
                        }
                      >
                        {item.text}
                        {idx < displayedLines.length - 1 ? '\n' : ''}
                      </span>
                    ))}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}

function CopyServiceLogsButton({
  service,
  state,
}: {
  service: ServiceState | null;
  state: ServiceLogsState;
}): JSX.Element {
  const [copied, setCopied] = useState(false);
  const isCurrent = service && state.profileId === service.profileId;
  const logs = state.status === 'ok' && isCurrent ? normalizeContainerLogsForDisplay(state.logs || '') : '';

  async function copyLogs(): Promise<void> {
    if (!service) return;
    const text = [
      `${service.profileId} ${statusLabel(service.status)} :${service.hostPort || '?'}`,
      service.containerName,
      service.errorMessage ? `error: ${service.errorMessage}` : '',
      '',
      logs,
    ].filter(Boolean).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  }

  return (
    <button
      type="button"
      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-2.5 text-xs font-medium text-foreground/80 transition-colors hover:border-[hsl(var(--hairline-strong))] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
      onClick={() => void copyLogs()}
      disabled={!service}
    >
      <Copy className="h-3.5 w-3.5" />
      {copied ? '已复制' : '复制'}
    </button>
  );
}

function HttpLogsPanel({ events, query }: { events: DrawerActivityEvent[]; query: string }): JSX.Element {
  const [filter, setFilter] = useState<'all' | 'error' | 'slow'>('all');
  const matched = events.filter((event) => textMatchesQuery([
    event.method || '',
    event.path || '',
    String(event.status || ''),
    event.label || '',
    event.profileId || '',
  ].join(' '), query));
  const errorCount = matched.filter((event) => (event.status || 0) >= 400).length;
  const slowCount = matched.filter((event) => typeof event.duration === 'number' && event.duration >= 500).length;
  const rows = matched.filter((event) => {
    if (filter === 'error') return (event.status || 0) >= 400;
    if (filter === 'slow') return typeof event.duration === 'number' && event.duration >= 500;
    return true;
  });

  if (matched.length === 0) {
    return (
      <div className={DETAIL_LOG_EMPTY_CLASS}>
        {query
          ? '没有匹配的 HTTP 访问日志。'
          : '还没有捕获到经由 CDS 预览代理转发的 HTTP 请求。打开分支预览后新产生的代理请求会实时出现在这里（直连独立业务域名或已建立长连接的流量不在此处采样）。'}
      </div>
    );
  }

  return (
    <div className={`${DETAIL_LOG_VIEWPORT_CLASS} p-3`}>
      <div className="mb-2.5 flex flex-wrap items-center gap-1.5 text-xs">
        {([
          ['all', `全部请求 (${matched.length})`],
          ['error', `异常 >=400 (${errorCount})`],
          ['slow', `慢请求 >=500ms (${slowCount})`],
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setFilter(key)}
            className={`rounded-md border px-2.5 py-1 font-medium transition-colors ${
              filter === key
                ? 'border-primary bg-primary/10 font-semibold text-foreground'
                : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/50 text-foreground/75 hover:text-foreground'
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      {rows.length === 0 ? (
        <div className="rounded-md border border-dashed border-[hsl(var(--hairline))] px-4 py-6 text-center text-xs text-muted-foreground">
          当前筛选条件下没有 HTTP 请求记录。
        </div>
      ) : (
        <div className="space-y-2">
          {rows.map((event, index) => {
            const ok = (event.status || 0) < 400;
            const duration = typeof event.duration === 'number'
              ? event.duration < 1000 ? `${event.duration}ms` : `${(event.duration / 1000).toFixed(1)}s`
              : '-';
            return (
              <div key={`${event.id || index}-${event.ts || ''}`} className="grid grid-cols-[auto_auto_minmax(0,1fr)_auto_auto] items-center gap-2 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--code-bg))] px-3 py-2 text-xs">
                <span className="font-mono font-semibold text-foreground/80">{event.method || '-'}</span>
                <span className={`rounded border px-1.5 py-0.5 font-mono font-semibold ${ok ? 'border-ok/30 bg-ok-soft text-ok' : 'border-destructive/30 bg-destructive/10 text-destructive'}`}>
                  {event.status || '-'}
                </span>
                <span className="min-w-0 truncate font-mono font-medium text-[hsl(var(--code-fg))]" title={event.path || event.label || ''}>
                  {event.label || event.path || '-'}
                </span>
                <span className="font-mono font-medium text-muted-foreground">{duration}</span>
                <span className="font-medium text-muted-foreground">{event.ts ? new Date(event.ts).toLocaleTimeString() : ''}</span>
                {!ok && (event.errorSummary || event.requestId) ? (
                  <div className="col-span-5 rounded border border-destructive/25 bg-destructive/10 px-2 py-1 font-mono text-[0.6875rem] leading-5 text-destructive">
                    {event.errorSummary || '后端未返回错误摘要'}
                    {event.requestId ? <span className="ml-2 text-destructive/75">requestId={event.requestId}</span> : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// 同 DeploymentCard：保留供后续可能的引用，Week 4.7 起本抽屉
// 通过 legacyLogToDeploymentItem 把 OperationLog 投影成 BranchDeploymentItem
// 后再走 ActiveDeployment / HistoryRow 渲染。
export function LegacyDeploymentCard({ log, onOpenLogs }: { log: OperationLog; onOpenLogs: (log: OperationLog) => void }): JSX.Element {
  const failure = logFailureReason(log);
  const latest = log.events.slice(-2).map(eventText).join('\n') || '(no log lines)';
  return (
    <button
      type="button"
      className={`block w-full rounded-md border bg-[hsl(var(--surface-sunken))]/50 px-4 py-3 text-left transition-colors hover:border-primary/45 hover:bg-[hsl(var(--surface-raised))]/45 ${log.status === 'error' ? 'border-destructive/35' : 'border-[hsl(var(--hairline))]'}`}
      onClick={() => onOpenLogs(log)}
    >
      <div className="flex items-center gap-2 text-xs">
        <span className={`rounded border px-2 py-0.5 ${statusClass(log.status)}`}>{statusLabel(log.status)}</span>
        <span className="font-mono">{log.type}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{failure || latest}</span>
        <span className="shrink-0 text-muted-foreground">{new Date(log.startedAt).toLocaleString()}</span>
        <span className="shrink-0 text-primary">查看日志</span>
      </div>
      {failure ? (
        <div className="mt-3 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs leading-5 text-destructive">
          {failure}
        </div>
      ) : null}
    </button>
  );
}

// ──────────────────────────────────────────────────────────────────────────
// Phase A — Variables panel(2026-05-04)
//
// 用户反馈:抽屉里「变量」tab 还是 placeholder。Railway / Vercel 都有这块,
// 是判断「我配的 env 有没有真的被 deploy 用上」最直接的视图。
//
// 设计选择:
//   - 只读(编辑入口仍然在「项目设置」,跳转一下不会让用户绕远)
//   - 默认 redact secret,单条「显示」按钮按需解锁(Vercel 同款)
//   - 来源 chip:project / global / mirror / cds-derived / cds-builtin
//   - 搜索框过滤 key
// ──────────────────────────────────────────────────────────────────────────

export function VariablesPanel({
  canManageConsole,
  state,
  revealedValues,
  onToggleReveal,
  onCopySecret,
  query,
  onQuery,
  onRefresh,
  branchId,
  projectId,
  editorOpen,
  onToggleEditor,
  onEnvChanged,
  onToast,
}: {
  canManageConsole: boolean;
  state: EffectiveEnvState;
  /** 已 reveal 的 secret key → 明文。未 reveal 的不在 map 里。 */
  revealedValues: Map<string, string>;
  onToggleReveal: (key: string) => void | Promise<void>;
  onCopySecret: (key: string) => void | Promise<void>;
  query: string;
  onQuery: (q: string) => void;
  onRefresh: () => void;
  branchId: string;
  projectId: string;
  editorOpen: boolean;
  onToggleEditor: () => void;
  onEnvChanged: () => void;
  onToast: (message: string) => void;
}): JSX.Element {
  const [sourceFilter, setSourceFilter] = useState<'all' | 'branch' | 'project' | 'global' | 'mirror' | 'cds'>('all');
  const [groupByPrefix, setGroupByPrefix] = useState(true);
  if (state.status === 'idle' || state.status === 'loading') {
    return <ContentLoading label="读取生效环境变量" variant="table" />;
  }
  if (state.status === 'error') {
    return (
      <section className="rounded-md border border-destructive/30 bg-destructive/10 px-5 py-4 text-sm text-destructive">
        <div className="flex items-center gap-2">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>读取失败:{state.message}</span>
          <Button type="button" size="sm" variant="outline" className="ml-auto" onClick={onRefresh}>
            <RefreshCw />重试
          </Button>
        </div>
      </section>
    );
  }
  const data = state.data;
  const branchOverrideCount = data.bySource?.branch ?? 0;
  const projectCount = data.bySource?.project ?? 0;
  const globalCount = data.bySource?.global ?? 0;
  const mirrorCount = data.bySource?.mirror ?? 0;
  const cdsCount = (data.bySource?.['cds-builtin'] ?? 0) + (data.bySource?.['cds-derived'] ?? 0);
  const sourceMatched = data.variables.filter((v) => {
    if (sourceFilter === 'all') return true;
    if (sourceFilter === 'cds') return v.source === 'cds-builtin' || v.source === 'cds-derived';
    return v.source === sourceFilter;
  });
  const filtered = query.trim()
    ? sourceMatched.filter((v) => v.key.toLowerCase().includes(query.trim().toLowerCase()))
    : sourceMatched;

  const sourcePills: Array<{ id: 'all' | 'branch' | 'project' | 'global' | 'mirror' | 'cds'; label: string; count: number; show: boolean }> = [
    { id: 'all', label: '全部', count: data.total ?? data.variables.length, show: true },
    { id: 'branch', label: '分支覆盖', count: branchOverrideCount, show: true },
    { id: 'project', label: '项目', count: projectCount, show: true },
    { id: 'global', label: '全局', count: globalCount, show: globalCount > 0 },
    { id: 'mirror', label: '镜像', count: mirrorCount, show: mirrorCount > 0 },
    { id: 'cds', label: 'CDS 内置', count: cdsCount, show: cdsCount > 0 },
  ];

  return (
    <section className="rounded-md border border-[hsl(var(--hairline))] bg-card">
      <header className="flex flex-wrap items-center gap-2 border-b border-[hsl(var(--hairline))] px-4 py-3">
        <span className="text-sm font-semibold">生效环境变量</span>
        <span className="group/help relative inline-flex">
          <button
            type="button"
            className="inline-flex h-5 w-5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-[hsl(var(--surface-sunken))] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label="环境变量作用范围说明"
          >
            <HelpCircle className="h-3.5 w-3.5" />
          </button>
          <span className="pointer-events-none absolute left-0 top-7 z-20 hidden w-72 rounded-md border border-[hsl(var(--hairline))] bg-popover p-3 text-xs leading-5 text-popover-foreground shadow-xl group-hover/help:block group-focus-within/help:block">
            {canManageConsole ? '这里显示本分支部署时最终进入容器的变量。点击“编辑本分支”只会写入当前分支覆盖，不会修改项目变量；重新部署本分支后生效。' : '这里只读展示生效变量；修改或查看密钥请联系系统管理员。'}
          </span>
        </span>
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="按变量来源筛选" data-testid="env-source-filter-pills">
          {sourcePills.filter((pill) => pill.show).map((pill) => {
            const active = sourceFilter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                aria-pressed={active}
                onClick={() => setSourceFilter((cur) => (cur === pill.id && pill.id !== 'all' ? 'all' : pill.id))}
                className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[0.6875rem] font-medium transition-colors ${
                  active
                    ? pill.id === 'branch'
                      ? 'border-warn/50 bg-warn-soft font-semibold text-warn'
                      : 'border-primary/45 bg-primary/10 font-semibold text-foreground'
                    : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/55 text-muted-foreground hover:text-foreground'
                }`}
              >
                <span>{pill.label}</span>
                <span className="font-mono">{pill.count}</span>
              </button>
            );
          })}
        </div>
        {canManageConsole ? <Button type="button" size="sm" variant={editorOpen ? 'secondary' : 'ghost'} className="ml-auto" onClick={onToggleEditor}>
          <ExternalLink />编辑本分支
        </Button> : null}
        <Button type="button" size="sm" variant="outline" onClick={onRefresh}>
          <RefreshCw />刷新
        </Button>
      </header>
      <div className="border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 px-4 py-2 text-[0.6875rem] leading-5 text-muted-foreground">
        当前编辑范围:<span className="mx-1 rounded border border-warn/35 bg-warn-soft px-1.5 py-0.5 font-medium text-warn">仅本分支</span>
        。分支覆盖优先级最高，左侧出现橙色“分支覆盖”即表示该 key 被当前分支改写。
        {canManageConsole ? <>项目级默认值仍在 <a className="text-primary underline-offset-2 hover:underline" href={`/settings/${encodeURIComponent(projectId)}?tab=env`}>项目环境变量</a> 中维护。</> : '变量仅供查看，修改或查看密钥请联系系统管理员。'}
      </div>
      {canManageConsole && editorOpen ? (
        <div className="border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/18 px-4 py-3">
          <Suspense fallback={<ContentLoading variant="panel" label="读取环境变量编辑器" />}>
            <EnvEditor
              scope={branchId}
              title="本分支环境变量覆盖"
              description="这些变量只写入当前分支，优先级高于项目和全局变量。保存后需要重新部署本分支，容器才会使用新值。"
              emptyDescription="当前分支还没有覆盖变量。新增后只影响本分支。"
              onToast={onToast}
              onChanged={onEnvChanged}
              topContent={(
                <div className="rounded-md border border-warn/25 bg-warn-soft px-3 py-2 text-xs leading-5 text-warn">
                  保存目标是分支 scope <code className="font-mono">{branchId}</code>，不会写入项目环境变量。
                </div>
              )}
            />
          </Suspense>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 border-b border-[hsl(var(--hairline))] px-4 py-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            placeholder="搜索变量名或前缀（如 LlmGateway / CDS / Connection）…"
            className="h-8 w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 pl-8 pr-3 text-xs font-medium outline-none focus:border-primary"
            spellCheck={false}
          />
        </div>
        {data.variables.length >= 10 ? (
          <div
            className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/55 p-0.5 text-xs"
            role="group"
            aria-label="环境变量分组显示模式"
            data-testid="env-group-toggle"
          >
            <button
              type="button"
              aria-pressed={groupByPrefix}
              onClick={() => setGroupByPrefix(true)}
              className={`inline-flex h-7 items-center rounded px-2.5 font-medium transition-colors ${
                groupByPrefix
                  ? 'bg-[hsl(var(--surface-raised))] font-semibold text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              按域分组
            </button>
            <button
              type="button"
              aria-pressed={!groupByPrefix}
              onClick={() => setGroupByPrefix(false)}
              className={`inline-flex h-7 items-center rounded px-2.5 font-medium transition-colors ${
                !groupByPrefix
                  ? 'bg-[hsl(var(--surface-raised))] font-semibold text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              平铺全部
            </button>
          </div>
        ) : null}
      </div>

      {filtered.length === 0 ? (
        <div className="px-4 py-6 text-center text-sm text-muted-foreground">
          {data.total === 0 ? '没有任何变量(连 CDS_HOST 都没?这不太正常,联系管理员)' : '没有匹配的 key'}
        </div>
      ) : groupByPrefix && data.variables.length >= 10 && !query.trim() && sourceFilter === 'all' ? (
        <div className="max-h-[34rem] divide-y divide-[hsl(var(--hairline))] overflow-y-auto">
          {(() => {
            const bucketMap = new Map<string, EffectiveEnvVar[]>();
            for (const v of filtered) {
              const dblIdx = v.key.indexOf('__');
              const sglIdx = v.key.indexOf('_');
              const prefix = dblIdx > 0
                ? v.key.slice(0, dblIdx)
                : sglIdx > 0
                  ? v.key.slice(0, sglIdx)
                  : '通用与根变量';
              const arr = bucketMap.get(prefix);
              if (arr) arr.push(v);
              else bucketMap.set(prefix, [v]);
            }
            // 单元素零散前缀合并进「通用与根变量」，避免碎成几十个 1 条的组（分支覆盖项除外，优先单列突出）
            const finalGroups: Array<{ prefix: string; items: EffectiveEnvVar[]; overrideCount: number }> = [];
            const miscItems: EffectiveEnvVar[] = [];
            for (const [prefix, items] of bucketMap.entries()) {
              const overrideCount = items.filter((i) => i.source === 'branch').length;
              if (prefix === '通用与根变量' || (items.length === 1 && overrideCount === 0)) {
                miscItems.push(...items);
              } else {
                finalGroups.push({ prefix, items, overrideCount });
              }
            }
            if (miscItems.length > 0) {
              finalGroups.push({
                prefix: '通用与其他变量',
                items: miscItems,
                overrideCount: miscItems.filter((i) => i.source === 'branch').length,
              });
            }
            finalGroups.sort((a, b) => {
              if ((b.overrideCount > 0 ? 1 : 0) !== (a.overrideCount > 0 ? 1 : 0)) {
                return (b.overrideCount > 0 ? 1 : 0) - (a.overrideCount > 0 ? 1 : 0);
              }
              if (a.prefix === 'CDS') return 1;
              if (b.prefix === 'CDS') return -1;
              return b.items.length - a.items.length;
            });
            return finalGroups.map((group, idx) => (
              <details key={group.prefix} open={group.overrideCount > 0 || idx < 2} className="group">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 bg-[hsl(var(--surface-sunken))]/30 px-4 py-2 text-xs transition-colors hover:bg-[hsl(var(--surface-sunken))]/60">
                  <div className="flex items-center gap-2">
                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground transition-transform -rotate-90 group-open:rotate-0" />
                    <span className="font-mono font-semibold text-foreground">{group.prefix}</span>
                    <span className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-1.5 py-0.5 font-mono text-[0.625rem] text-muted-foreground">
                      {group.items.length} 项
                    </span>
                    {group.overrideCount > 0 ? (
                      <span className="rounded border border-warn/40 bg-warn-soft px-1.5 py-0.5 text-[0.625rem] font-semibold text-warn">
                        {group.overrideCount} 项本分支覆盖
                      </span>
                    ) : null}
                  </div>
                  <span className="text-[0.6875rem] text-muted-foreground group-open:hidden">点击展开</span>
                </summary>
                <ul className="divide-y divide-[hsl(var(--hairline))]/60 border-t border-[hsl(var(--hairline))]/60">
                  {group.items.map((v) => (
                    <EnvRow
                      key={v.key}
                      canRevealSecrets={canManageConsole}
                      entry={v}
                      revealedPlain={revealedValues.get(v.key)}
                      onToggleReveal={() => { void onToggleReveal(v.key); }}
                      onCopySecret={() => { void onCopySecret(v.key); }}
                      onToast={onToast}
                    />
                  ))}
                </ul>
              </details>
            ));
          })()}
        </div>
      ) : (
        <ul className="max-h-[34rem] divide-y divide-[hsl(var(--hairline))] overflow-y-auto">
          {filtered.map((v) => (
            <EnvRow
              key={v.key}
              canRevealSecrets={canManageConsole}
              entry={v}
              revealedPlain={revealedValues.get(v.key)}
              onToggleReveal={() => { void onToggleReveal(v.key); }}
              onCopySecret={() => { void onCopySecret(v.key); }}
              onToast={onToast}
            />
          ))}
        </ul>
      )}

      <footer className="border-t border-[hsl(var(--hairline))] px-4 py-2 text-[0.6875rem] leading-5 text-muted-foreground">
        优先级:project &gt; global &gt; mirror &gt; cds-derived &gt; cds-builtin。同名 key 后写覆盖前写。
        {canManageConsole ? '敏感值默认隐藏,点眼睛图标按条解锁。' : '敏感值保持隐藏，查看请联系系统管理员。'}
      </footer>
    </section>
  );
}

function isSensitiveEnvKey(key: string): boolean {
  const normalized = key.toLowerCase();
  if (/password|secret|token|credential|private|jwt/.test(normalized)) return true;
  const parts = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  return parts.includes('pat') || parts.includes('key');
}

function maskedEnvValue(entry: EffectiveEnvVar, isSecretFromKey: boolean): string {
  if (entry.isSecret) return entry.value || '••••';
  if (!isSecretFromKey) return entry.value;
  const length = entry.valueLength ?? entry.value.length;
  return length > 0 ? `•••••••• (${length} 字符)` : '••••••••';
}

function EnvRow({
  canRevealSecrets,
  entry,
  revealedPlain,
  onToggleReveal,
  onCopySecret,
  onToast,
}: {
  canRevealSecrets: boolean;
  entry: EffectiveEnvVar;
  /** 已 reveal 的明文。undefined 表示尚未 reveal(secret)或非 secret。 */
  revealedPlain: string | undefined;
  onToggleReveal: () => void;
  onCopySecret: () => void;
  onToast?: (message: string) => void;
}): JSX.Element {
  const [justCopied, setJustCopied] = useState(false);
  const effectiveIsSecret = entry.isSecret || isSensitiveEnvKey(entry.key);
  const isRevealed = canRevealSecrets && revealedPlain !== undefined;
  // 后端 isSecret=false 但 key 看起来敏感时,列表里的 entry.value 可能是明文;
  // 未 reveal 前必须用前端 mask 兜底,避免 GITHUB_PAT 等直接暴露。
  const displayValue = effectiveIsSecret
    ? (isRevealed ? (revealedPlain as string) : entry.value)
    : entry.value;
  const safeDisplayValue = effectiveIsSecret && !isRevealed
    ? maskedEnvValue(entry, !entry.isSecret)
    : displayValue;
  return (
    <li className="flex items-center gap-2.5 px-4 py-1.5 text-sm transition-colors hover:bg-[hsl(var(--surface-sunken))]/35">
      <span className={`inline-flex h-5 shrink-0 items-center rounded-md border px-1.5 text-[0.625rem] font-medium ${envSourceClass(entry.source)}`}>
        {entry.source === 'branch' ? <AlertCircle className="mr-1 h-3 w-3" aria-hidden /> : null}
        {envSourceLabel(entry.source)}
      </span>
      <button
        type="button"
        onClick={() => {
          void copyTextToClipboard(entry.key).then(() => onToast?.(`已复制变量名 ${entry.key}`));
        }}
        className="min-w-0 max-w-[44%] shrink-0 truncate text-left font-mono text-xs font-semibold text-foreground transition-colors hover:text-primary"
        title={`点击复制变量名：${entry.key}`}
      >
        {entry.key}
      </button>
      <span
        className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground"
        title={effectiveIsSecret && !isRevealed ? (canRevealSecrets ? '点击右侧眼睛查看真实值' : '敏感值仅系统管理员可查看') : safeDisplayValue}
      >
        {safeDisplayValue}
      </span>
      {effectiveIsSecret && canRevealSecrets ? (
        <button
          type="button"
          onClick={onToggleReveal}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-[hsl(var(--surface-sunken))] hover:text-foreground"
          title={isRevealed ? '隐藏' : '显示真实值'}
          aria-label={isRevealed ? '隐藏值' : '显示值'}
        >
          {isRevealed ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </button>
      ) : null}
      {!effectiveIsSecret || canRevealSecrets ? <button
        type="button"
        onClick={() => {
          // secret 走 reveal 端点取明文再复制,non-secret 直接 entry.value
          if (effectiveIsSecret) {
            onCopySecret();
            setJustCopied(true);
            window.setTimeout(() => setJustCopied(false), 1400);
          } else {
            copyTextToClipboard(entry.value)
              .then(() => {
                setJustCopied(true);
                onToast?.(`已复制 ${entry.key}`);
                window.setTimeout(() => setJustCopied(false), 1400);
              })
              .catch(() => {});
          }
        }}
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-[hsl(var(--surface-sunken))] hover:text-foreground"
        title="复制原值"
        aria-label="复制"
      >
        {justCopied ? <CheckCircle2 className="h-4 w-4 text-ok" /> : <Copy className="h-4 w-4" />}
      </button> : null}
    </li>
  );
}

function envSourceLabel(s: EnvSource): string {
  return ({
    branch: '分支覆盖', project: '项目', global: '全局', mirror: '镜像',
    'cds-derived': 'CDS派生', 'cds-builtin': 'CDS内置',
  } as Record<EnvSource, string>)[s];
}

function envSourceClass(s: EnvSource): string {
  switch (s) {
    case 'branch':
      return 'border-warn/45 bg-warn-soft text-warn';
    case 'project':
      return 'border-ok/30 bg-ok-soft text-ok';
    case 'global':
      return 'border-info/30 bg-info-soft text-info';
    case 'mirror':
      return 'border-warn/30 bg-warn-soft text-warn';
    case 'cds-derived':
    case 'cds-builtin':
      return 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground';
  }
}

function compactProfileOverride(override: BuildProfileOverride): BuildProfileOverride {
  const next: BuildProfileOverride = {};
  if (override.dockerImage?.trim()) next.dockerImage = override.dockerImage.trim();
  if (override.command?.trim()) next.command = override.command.trim();
  if (override.containerWorkDir?.trim()) next.containerWorkDir = override.containerWorkDir.trim();
  if (typeof override.containerPort === 'number' && override.containerPort > 0) next.containerPort = override.containerPort;
  if (override.env && Object.keys(override.env).length > 0) next.env = override.env;
  if (override.pathPrefixes && override.pathPrefixes.length > 0) next.pathPrefixes = override.pathPrefixes;
  if (override.resources && Object.keys(override.resources).length > 0) next.resources = override.resources;
  if (override.activeDeployMode !== undefined) next.activeDeployMode = override.activeDeployMode.trim();
  if (override.startupSignal?.trim()) next.startupSignal = override.startupSignal.trim();
  if (override.dbScope === 'shared' || override.dbScope === 'per-branch') next.dbScope = override.dbScope;
  if (override.notes?.trim()) next.notes = override.notes.trim();
  return next;
}

function hasProfileOverrideFields(override: BuildProfileOverride): boolean {
  return Object.keys(compactProfileOverride(override)).length > 0;
}

function runtimeClass(kind?: NonNullable<BranchDetailData['deployRuntime']>['kind']): string {
  if (kind === 'release') return 'border-ok/35 bg-ok/10 text-ok';
  if (kind === 'mixed') return 'border-violet-400/35 bg-violet-400/10 text-violet-700 dark:text-violet-300';
  return 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground';
}

// ──────────────────────────────────────────────────────────────────────────
// Phase C — Settings panel(2026-05-04)
//
// 把分散在卡片 hover / kebab 菜单 / 详情页脚部的 per-branch 操作收口到
// 这一个面板。所有 endpoint 都是已存在的(POST /deploy / /pull / /stop / /reset
// + DELETE /branches/:id),不引入新 API,只重新组织。
//
// 用户场景:进入分支抽屉看完日志/服务/部署后,直接在「设置」tab 点重新部署
// 或停止 — 不再需要关抽屉回卡片找按钮。
// ──────────────────────────────────────────────────────────────────────────

export function SettingsPanel({
  canManageConsole,
  branch,
  projectId,
  busy,
  profileState,
  modeSavingProfileId,
  confirmDelete,
  onConfirmDelete,
  onRunAction,
  onSetProfileDeployMode,
  onSetProfileDbScope,
  onOpenRuntimeMaintenance,
  onToast,
}: {
  canManageConsole: boolean;
  branch: BranchDetailData | null;
  projectId: string;
  busy: 'deploy' | 'restart' | 'pull' | 'stop' | 'reset' | 'delete' | null;
  profileState: ProfileOverridesState;
  modeSavingProfileId: string | null;
  confirmDelete: boolean;
  onConfirmDelete: (next: boolean) => void;
  onRunAction: (
    action: 'deploy' | 'restart' | 'pull' | 'stop' | 'reset' | 'delete',
    label: string,
    extra?: { dbs?: BranchDbChoice[] },
  ) => void;
  onSetProfileDeployMode: (profile: ProfileRow, mode: string) => void;
  onSetProfileDbScope: (profile: ProfileRow, scope: '' | 'shared' | 'per-branch') => void;
  onOpenRuntimeMaintenance?: () => void;
  onToast?: (message: string) => void;
}): JSX.Element {
  const [dbChoices, setDbChoices] = useState<BranchDbChoice[]>([]);
  // Mount once per branch to preserve edits and in-flight monitoring when collapsed.
  const [openedDiagnostics, setOpenedDiagnostics] = useState(false);
  const [openedExtras, setOpenedExtras] = useState(false);
  if (!branch) {
    return (
      <ContentLoading label="读取分支设置" variant="rows" />
    );
  }
  const isRunning = branch.status === 'running';
  const isError = branch.status === 'error';
  const isAnyBusy = busy !== null;
  const runtime = branch.deployRuntime;
  const locked = runtime?.githubExpressLocked === true;

  return (
    <section className="space-y-4">
      <div className="rounded-md border border-[hsl(var(--hairline))] bg-card px-4 py-3">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              本分支运行模式
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
              {locked ? 'GitHub 极速版 · 已锁定。所有分支使用 GitHub Actions 构建的镜像。'
                : canManageConsole ? '这里写入当前分支的容器覆盖，不会修改项目 BuildProfile 或其它分支。'
                : '配置仅供查看，修改运行模式或数据库隔离请联系系统管理员。'}
            </div>
          </div>
          <span
            className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs font-medium ${runtimeClass(runtime?.kind)}`}
            title={runtime?.title || '当前分支使用源码热加载/默认构建模式'}
          >
            {runtime?.kind === 'release' || runtime?.kind === 'mixed' ? <Rocket className="h-3 w-3" /> : <GitBranch className="h-3 w-3" />}
            {runtime?.label || '源码'}
          </span>
        </div>
        {profileState.status === 'loading' || profileState.status === 'idle' ? <ContentLoading label="读取容器模式" variant="rows" /> : null}
        {profileState.status === 'error' ? (
          <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {profileState.message}
          </div>
        ) : null}
        {profileState.status === 'ok' ? (
          <div className="space-y-2">
            {profileState.profiles.length === 0 ? (
              <div className="text-sm text-muted-foreground">当前项目没有可切换的容器配置。</div>
            ) : null}
            {profileState.profiles.map((profile) => {
              const deployModes = profile.baseline.deployModes || profile.effective?.deployModes || {};
              const entries = Object.entries(deployModes);
              const rawModeOverride = profile.override?.activeDeployMode;
              const hasBranchModeOverride = typeof rawModeOverride === 'string';
              const activeMode = hasBranchModeOverride
                ? rawModeOverride
                : (profile.effective?.activeDeployMode || '');
              // 波1 W1c:数据库隔离档位。严格只认 'shared' | 'per-branch' 为有效覆盖，排除 JSON null / 空串，防止徽标与下拉框文案打架。
              const rawDbScope = profile.override?.dbScope;
              const dbScopeOverride: 'shared' | 'per-branch' | undefined =
                rawDbScope === 'shared' || rawDbScope === 'per-branch' ? rawDbScope : undefined;
              const inheritedDbScope = profile.baseline?.dbScope === 'per-branch' ? 'per-branch' : 'shared';
              return (
                <div key={profile.profileId} className="flex flex-wrap items-center gap-2 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/45 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium">{profile.profileName || profile.profileId}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span className="font-mono">{profile.profileId}</span>
                      <span className={`rounded border px-1.5 py-0.5 ${hasBranchModeOverride ? 'border-warn/40 bg-warn-soft text-warn' : 'border-[hsl(var(--hairline))]'}`}>
                        {locked ? '项目锁定' : hasBranchModeOverride ? '本分支覆盖' : '继承默认'}
                      </span>
                      {/* 数据库隔离来源必须一眼可辨：项目默认 vs 本分支覆盖（层级别再倒置） */}
                      <span
                        className={`rounded border px-1.5 py-0.5 ${dbScopeOverride !== undefined ? 'border-warn/40 bg-warn-soft text-warn' : 'border-[hsl(var(--hairline))]'}`}
                        title={dbScopeOverride !== undefined ? '本分支钉住了自己的数据库隔离档位，不跟随项目默认' : '跟随项目设置 → 数据库隔离 里的项目默认'}
                        data-db-scope-source={dbScopeOverride !== undefined ? 'branch-override' : 'project-default'}
                      >
                        {dbScopeOverride !== undefined
                          ? `数据库：本分支覆盖 · ${dbScopeOverride === 'per-branch' ? '分支独立库' : '共享库'}`
                          : `数据库：项目默认 · ${inheritedDbScope === 'per-branch' ? '分支独立库' : '共享库'}`}
                      </span>
                    </div>
                  </div>
                  {locked ? (
                    <span className="inline-flex h-8 items-center gap-1.5 text-xs font-medium" data-mode-lock="github">
                      <Rocket aria-hidden className="h-3 w-3" />GitHub 极速版
                    </span>
                  ) : (
                    <select
                      className="h-8 min-w-[9.5rem] rounded-md border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] px-2.5 text-xs font-medium text-foreground"
                      value={activeMode}
                      onChange={(event) => { if (canManageConsole) onSetProfileDeployMode(profile, event.target.value); }}
                      disabled={!canManageConsole || entries.length === 0 || modeSavingProfileId === profile.profileId}
                      title="只切换当前分支的这个容器"
                    >
                      <option value="">热加载 / 源码</option>
                      {entries.map(([modeId, mode]) => (
                        <option key={modeId} value={modeId}>
                          {mode.label || modeId}
                        </option>
                      ))}
                    </select>
                  )}
                  <select
                    className="h-8 min-w-[11rem] rounded-md border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] px-2.5 text-xs font-medium text-foreground"
                    value={dbScopeOverride ?? ''}
                    onChange={(event) => { if (canManageConsole) onSetProfileDbScope(profile, event.target.value as '' | 'shared' | 'per-branch'); }}
                    disabled={!canManageConsole || modeSavingProfileId === profile.profileId}
                    title="高级：只覆盖本分支的数据库隔离；项目默认在项目设置 → 数据库隔离 里改。切换后需重新部署生效"
                  >
                    <option value="">{`数据库:继承项目默认(${inheritedDbScope === 'per-branch' ? '分支独立库' : '共享库'})`}</option>
                    <option value="shared">数据库:本分支覆盖为共享库</option>
                    <option value="per-branch">数据库:本分支覆盖为分支独立库</option>
                  </select>
                  {canManageConsole && dbScopeOverride !== undefined ? (
                    <button
                      type="button"
                      className="text-xs text-primary underline-offset-2 hover:underline disabled:opacity-60"
                      disabled={modeSavingProfileId === profile.profileId}
                      onClick={() => onSetProfileDbScope(profile, '')}
                      title="删掉本分支的数据库隔离覆盖，重新跟随项目默认；重新部署后生效"
                    >
                      恢复继承
                    </button>
                  ) : null}
                  {modeSavingProfileId === profile.profileId ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /> : null}
                </div>
              );
            })}
            {canManageConsole && profileState.profiles.length > 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <div>
                  数据库隔离的项目默认在
                  <a
                    href={`/settings/${encodeURIComponent(projectId)}#db-isolation`}
                    className="mx-1 text-primary underline-offset-2 hover:underline"
                  >
                    项目设置 → 数据库隔离
                  </a>
                  里改；这里的下拉只是本分支的高级覆盖。
                </div>
                {onOpenRuntimeMaintenance ? (
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 font-medium text-primary underline-offset-2 hover:underline"
                    onClick={onOpenRuntimeMaintenance}
                  >
                    <Wrench className="h-3.5 w-3.5" />
                    覆写启动命令 / 镜像 / 端口 / 单服务重部署
                  </button>
                ) : null}
              </div>
            ) : null}
            {profileState.profiles.length > 0 ? (
              /* 收敛 0：诊断类工具折叠收纳并改为按需实测，避免一打开分支设置就堆满七层卡片及触发长耗时自动连库超时 */
              <details className="group rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/30"
                onToggle={event => { if (event.currentTarget.open) setOpenedDiagnostics(true); }}>
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-foreground">
                  <span>数据库连通实测与索引诊断（切换隔离档位并重部署后按需展开核对）</span>
                  <ChevronDown className="h-3.5 w-3.5 text-muted-foreground transition-transform group-open:rotate-180" />
                </summary>
                {openedDiagnostics ? (
                  <div className="space-y-2.5 border-t border-[hsl(var(--hairline))] p-3">
                    <DbProbePanel branchId={branch.id} autoLoad={false} key={branch.id} onToast={onToast} />
                    <Suspense fallback={<ContentLoading variant="panel" label="读取索引诊断" />}>
                      <IndexCatalogPanel branchId={branch.id} key={branch.id} onToast={onToast} />
                    </Suspense>
                  </div>
                ) : null}
              </details>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* 波1 W1b & 项目级配置跳转：收纳为渐进式折叠面板，让首屏聚焦运行模式、分支动作与关键元信息 */}
      <details className="group rounded-md border border-[hsl(var(--hairline))] bg-card"
        onToggle={event => { if (event.currentTarget.open) setOpenedExtras(true); }}>
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground hover:text-foreground">
          <span>临时额外服务与扩展中间件（如分支独立 Nacos / 调试侧车）</span>
          <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" />
        </summary>
        {openedExtras ? (
          <div className="border-t border-[hsl(var(--hairline))] p-3">
            <Suspense fallback={<ContentLoading variant="panel" label="读取额外服务" />}>
              <ExtraServicesPanel key={branch.id} branchId={branch.id} onToast={onToast} />
            </Suspense>
          </div>
        ) : null}
      </details>

      {/* 异常恢复 */}
      {isError ? (
        <div className="rounded-md border border-warn/30 bg-warn-soft px-4 py-3">
          <div className="mb-2 flex items-center gap-2 text-sm text-warn">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>分支处于异常状态。修代码后重新部署,或先重置异常清空错误标记。</span>
          </div>
          <SettingsActionButton
            icon={<RotateCw />}
            label="重置异常状态"
            onClick={() => onRunAction('reset', '重置异常')}
            busy={busy === 'reset'}
            disabled={isAnyBusy}
            inline
          />
        </div>
      ) : null}

      {/* 分支标识元信息与快捷生命周期动作整合在一张紧凑信息卡中，告别臃肿三宫格大图标块 */}
      <div className="rounded-md border border-[hsl(var(--hairline))] bg-card px-4 py-3 text-sm">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            分支元信息与动作
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <SettingsActionButton
              icon={<Play />}
              label="重新部署"
              onClick={() => onRunAction('deploy', '重新部署')}
              busy={busy === 'deploy'}
              disabled={isAnyBusy}
              primary
              inline
            />
            <SettingsActionButton
              icon={<RefreshCw />}
              label="拉取最新"
              onClick={() => onRunAction('pull', '拉取最新')}
              busy={busy === 'pull'}
              disabled={isAnyBusy}
              inline
            />
            <SettingsActionButton
              icon={<Square />}
              label="停止运行"
              onClick={() => onRunAction('stop', '停止运行')}
              busy={busy === 'stop'}
              disabled={isAnyBusy || !isRunning}
              tooltip={!isRunning ? '当前未运行' : undefined}
              inline
            />
          </div>
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 sm:grid-cols-[auto_1fr_auto_1fr]">
          <dt className="text-muted-foreground">分支名</dt>
          <dd className="truncate font-mono text-xs">{branch.branch}</dd>
          <dt className="text-muted-foreground">CDS 分支 id</dt>
          <dd className="truncate font-mono text-xs">{branch.id}</dd>
          <dt className="text-muted-foreground">所属项目</dt>
          <dd className="truncate text-xs">{projectId}</dd>
          <dt className="text-muted-foreground">服务数</dt>
          <dd className="text-xs">{Object.keys(branch.services || {}).length}</dd>
        </dl>
      </div>

      {/* 跳转 */}
      {canManageConsole ? <div className="rounded-md border border-[hsl(var(--hairline))] bg-card px-4 py-3">
        <div className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          项目级配置
        </div>
        <p className="mb-3 text-xs text-muted-foreground">以下入口修改整个项目的配置，不只影响当前分支。请在项目设置中确认生效范围与时机。</p>
        <div className="flex flex-wrap gap-2">
          <Button asChild size="sm" variant="outline">
            <MotionLink to={`/settings/${encodeURIComponent(projectId)}?fromBranch=${encodeURIComponent(branch.id)}`}>
              <Settings />
              项目设置
            </MotionLink>
          </Button>
          <Button asChild size="sm" variant="ghost" className="text-muted-foreground">
            <MotionLink to={`/settings/${encodeURIComponent(projectId)}?tab=env&fromBranch=${encodeURIComponent(branch.id)}`}>
              环境变量
            </MotionLink>
          </Button>
          <Button asChild size="sm" variant="ghost" className="text-muted-foreground">
            <MotionLink to={`/settings/${encodeURIComponent(projectId)}?tab=compose&section=services&fromBranch=${encodeURIComponent(branch.id)}`}>
              构建与启动
            </MotionLink>
          </Button>
          <Button asChild size="sm" variant="ghost" className="text-muted-foreground">
            <MotionLink to={`/settings/${encodeURIComponent(projectId)}?tab=compose&section=routing&fromBranch=${encodeURIComponent(branch.id)}`}>
              自定义路由
            </MotionLink>
          </Button>
        </div>
      </div> : null}

      {/* 危险操作 */}
      <div className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3">
        <div className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-destructive">
          <AlertCircle className="h-3.5 w-3.5" />
          危险操作
        </div>
        {confirmDelete ? (
          <div className="space-y-2">
            <div className="text-sm text-destructive">
              将停止 {Object.keys(branch.services || {}).length} 个服务并删除该分支的工作区。**git 历史不会被删**(只是 CDS 端忘记这个分支)。继续?
            </div>
            {/* 收敛 3：删之前先展示会留下什么——派生库默认保留，丢弃走门禁 */}
            <BranchDbKeepList branchId={branch.id} choices={dbChoices} onChange={setDbChoices} />
            <div className="flex gap-2">
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => onRunAction('delete', '删除分支', { dbs: dbChoices })}
                disabled={isAnyBusy}
              >
                {busy === 'delete' ? <Loader2 className="animate-spin" /> : <Trash2 />}
                确认删除
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onConfirmDelete(false)}
                disabled={isAnyBusy}
              >
                取消
              </Button>
            </div>
          </div>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
            onClick={() => onConfirmDelete(true)}
            disabled={isAnyBusy}
          >
            <Trash2 />
            删除分支
          </Button>
        )}
      </div>
    </section>
  );
}

function SettingsActionButton({
  icon,
  label,
  onClick,
  busy,
  disabled,
  primary,
  inline,
  tooltip,
}: {
  icon: JSX.Element;
  label: string;
  onClick: () => void;
  busy: boolean;
  disabled: boolean;
  primary?: boolean;
  inline?: boolean;
  tooltip?: string;
}): JSX.Element {
  return (
    <Button
      type="button"
      variant={primary ? 'default' : 'outline'}
      size={inline ? 'sm' : 'default'}
      onClick={onClick}
      disabled={disabled}
      title={tooltip}
      className={inline ? '' : 'flex h-auto flex-col items-center justify-center gap-1.5 py-3'}
    >
      {busy ? <Loader2 className="animate-spin" /> : icon}
      <span className={inline ? '' : 'text-xs'}>{label}</span>
    </Button>
  );
}

// ──────────────────────────────────────────────────────────────────────────
// Phase B — Metrics panel(2026-05-04)
//
// 5s 轮询 docker stats,每 service 一行卡片:CPU% + Mem%(条形)+
// Net rx/tx rate(数字),最右一个 60 点 SVG sparkline(过去 5 分钟 CPU 趋势)。
// 内联 SVG sparkline = 30 行,不引入 recharts(~50KB gzip)。
// 不持久化(关抽屉就丢)— 这是观测视图,不是审计。
// ──────────────────────────────────────────────────────────────────────────




function MetricBar({
  label,
  value,
  unit,
  max,
  sub,
}: {
  label: string;
  value: number;
  unit: string;
  max: number;
  sub?: string;
}): JSX.Element {
  const pct = Math.min(100, Math.max(0, (value / max) * 100));
  const colorClass =
    pct > 85 ? 'bg-destructive'
      : pct > 65 ? 'bg-warn'
        : 'bg-ok';
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono font-medium">{value.toFixed(1)}{unit}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-[hsl(var(--surface-sunken))]">
        <div className={`h-full ${colorClass} transition-[width] duration-500`} style={{ width: `${pct}%` }} />
      </div>
      {sub ? <div className="mt-0.5 text-[0.625rem] text-muted-foreground">{sub}</div> : null}
    </div>
  );
}



function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`;
}
