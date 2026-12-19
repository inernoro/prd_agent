import { useCdsDialog } from '@/components/ui/cds-dialog';
import { createLatestWinsGate } from '@/lib/latest-wins';
import { partialRead } from '@/lib/partialRead';
import { MotionLink as Link } from '@/components/layout/RouteMotion';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  Code2,
  Copy,
  ExternalLink,
  Router as RouterIcon,
  FileText,
  GitCommitHorizontal,
  Layers,
  Loader2,
  Network,
  Play,
  RefreshCw,
  Settings,
  ShieldCheck,
  TerminalSquare,
  Trash2,
  Wrench,
} from 'lucide-react';

import { AppShell, Crumb, TopBar, Workspace, useCanManageConsole, canUseConsolePreview, MEMBER_PREVIEW_MODE_NOTICE } from '@/components/layout/AppShell';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownItem, DropdownLabel, DropdownDivider } from '@/components/ui/dropdown-menu';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DisclosurePanel } from '@/components/ui/disclosure-panel';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { apiRequest, ApiError, apiUrl } from '@/lib/api';
import { postSse } from '@/lib/sse';
import { multiPreviewUrl, resolveWebEntryPresentation, resolveWebEntryUrl, simplePreviewUrl, type PreviewMode } from '@/lib/previewUrl';
import {
  BRANCH_DETAIL_COLUMN_CLASS, BRANCH_DETAIL_GRID_CLASS, BRANCH_DETAIL_HEADER_CLASS, BRANCH_DIAGNOSTIC_TABS_CLASS,
  BRANCH_SELECTOR_GRID_CLASS, BranchDetailLoadingSkeleton, CodePill, ErrorBlock, LoadingBlock, MetricTile,
} from '@/pages/cds-settings/components';
import { ExtraServicesPanel } from '@/components/branch/ExtraServicesPanel';
import { EffectiveConfigPanel } from '@/components/branch/EffectiveConfigPanel';
import { bottomRightToastStyle } from '@/lib/overlayOffsets';

interface ProjectSummary {
  id: string;
  slug: string;
  name: string;
  aliasName?: string;
}

interface ServiceState {
  profileId: string;
  containerName: string;
  hostPort: number;
  status: 'idle' | 'building' | 'starting' | 'running' | 'restarting' | 'stopping' | 'stopped' | 'error';
  errorMessage?: string;
}

interface BranchSummary {
  id: string;
  projectId: string;
  branch: string;
  status: 'idle' | 'building' | 'starting' | 'running' | 'restarting' | 'stopping' | 'error';
  services: Record<string, ServiceState>;
  createdAt: string;
  lastPushAt?: string;
  lastAccessedAt?: string;
  lastDeployAt?: string;
  lastStoppedAt?: string;
  lastStopReason?: string;
  lastStopSource?: 'user' | 'scheduler' | 'executor' | 'crash' | 'oom' | 'external' | 'cds' | 'webhook' | 'ai' | 'system';
  errorMessage?: string;
  commitSha?: string;
  runningCommitSha?: string;
  targetCommitSha?: string;
  subject?: string;
  previewSlug?: string;
  deployCount?: number;
  pinnedCommit?: string;
  githubCommitSha?: string;
  githubRepoFullName?: string;
}

interface BranchesResponse {
  branches: BranchSummary[];
}

interface PreviewModeResponse {
  mode: PreviewMode;
}

interface CdsConfigResponse {
  workerPort?: number;
  mainDomain?: string;
  previewDomain?: string;
  rootDomains?: string[];
}

interface OperationLogEvent {
  step: string;
  status: string;
  title?: string;
  log?: string;
  chunk?: string;
  detail?: Record<string, unknown>;
  timestamp?: string;
}

interface OperationLog {
  type: 'build' | 'run' | 'auto-build';
  startedAt: string;
  finishedAt?: string;
  status: 'running' | 'completed' | 'error';
  events: OperationLogEvent[];
}

interface LogsResponse {
  logs: OperationLog[];
}

interface ContainerLogsResponse {
  logs: string;
}

interface GitCommit {
  hash: string;
  subject: string;
  author: string;
  date: string;
}

interface GitLogResponse {
  commits: GitCommit[];
}

interface ProfileRow {
  profileId: string;
  profileName: string;
  hasOverride: boolean;
  override?: BuildProfileOverride | null;
  effective?: {
    dockerImage?: string;
    command?: string;
    containerPort?: number;
    pathPrefixes?: string[];
    startupSignal?: string;
  };
}

interface BuildProfileOverride {
  dockerImage?: string;
  command?: string;
  containerWorkDir?: string;
  containerPort?: number;
  env?: Record<string, string>;
  pathPrefixes?: string[];
  activeDeployMode?: string;
  startupSignal?: string;
  dbScope?: 'shared' | 'per-branch';
  notes?: string;
}

interface ProfileOverridesResponse {
  profiles: ProfileRow[];
}

interface WebEntryUrl {
  subdomain?: string;
  serviceId?: string;
  name: string;
  url: string;
  primary: boolean;
}

interface AliasResponse {
  aliases: string[];
  defaultUrl?: string;
  previewUrls?: string[];
  primaryEntry?: WebEntryUrl;
  webEntries?: WebEntryUrl[];
  /** 一版兼容字段；内容已经是 Web 页面，不再是健康或网关地址。 */
  gatewayUrls?: WebEntryUrl[];
  rootDomain?: string;
}

interface ProxyLogEvent {
  id: number;
  ts: string;
  method: string;
  host: string;
  url: string;
  branchSlug: string | null;
  profileId: string | null;
  upstream: string | null;
  status: number;
  durationMs: number;
  outcome: 'ok' | 'client-error' | 'upstream-error' | 'no-branch-match' | 'branch-not-running' | 'timeout';
  errorCode?: string;
  errorMessage?: string;
  hint?: string;
}

interface ProxyLogResponse {
  events: ProxyLogEvent[];
}

interface BridgeConnection {
  branchId: string;
  url: string;
  connectedAt: string;
}

interface ForceRebuildResponse {
  message: string;
  steps?: Array<{ step: string; ok: boolean; detail?: string }>;
}

interface RuntimeVerifyResponse {
  branch: string;
  profile: string;
  container: string;
  processStart?: string;
  latestDll?: { ts: number | null; path: string };
  latestSource?: { ts: number | null; path: string };
  recentLogs?: string;
  warnings?: string[];
}

interface DiagnosticIssue {
  id: string;
  profileId?: string;
  severity: 'error' | 'warning';
  title: string;
  message: string;
  action?: 'command' | 'image' | 'port' | 'logs' | 'diagnose' | 'deploy';
}

/** 错误码 → 用户可读文案（guided-exploration：异常状态必须有人话 + 出路）。 */
function branchDetailErrorText(message: string): string {
  if (message === 'branch_not_found') return '该分支不存在或已被回收（可能在合并/删除后被清理）';
  if (message === 'missing_branch_id') return '链接缺少分支参数，无法定位分支';
  return message;
}

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string; projectId?: string }
  | {
      status: 'select';
      project: ProjectSummary;
      branches: BranchSummary[];
    }
  | {
      status: 'ok';
      project?: ProjectSummary;
      branch: BranchSummary;
      operationLogs: OperationLog[];
      commits: GitCommit[];
      profiles: ProfileRow[];
      aliases: AliasResponse;
      proxyLogs: ProxyLogEvent[];
      bridgeActive: boolean;
      bridgeConnection?: BridgeConnection;
      bridgeState?: unknown;
      previewMode: 'simple' | 'port' | 'multi' | undefined;
      readFailures: Record<string, string>;
      config: CdsConfigResponse;
    };

type ActionState = {
  label: string;
  log: string[];
  status?: 'running' | 'done' | 'error';
};

type ContainerLogState =
  | { status: 'idle' }
  | { status: 'loading'; profileId: string }
  | { status: 'error'; profileId: string; message: string }
  | { status: 'ok'; profileId: string; logs: string };

function queryValue(name: string): string {
  return new URLSearchParams(window.location.search).get(name) || '';
}

function parseSseJson<T>(event: Event): T | null {
  try {
    return JSON.parse((event as MessageEvent).data) as T;
  } catch {
    return null;
  }
}

function displayName(project?: ProjectSummary): string {
  if (!project) return '';
  return project.aliasName || project.name || project.slug || project.id;
}

function formatDate(value?: string | null): string {
  if (!value) return '暂无';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '暂无';
  return date.toLocaleString();
}

function shortCommit(value?: string | null): string {
  return (value || '').trim().slice(0, 7);
}

function sameCommit(a?: string | null, b?: string | null): boolean {
  const left = (a || '').trim().toLowerCase();
  const right = (b || '').trim().toLowerCase();
  if (!left || !right) return false;
  return left === right || left.startsWith(right) || right.startsWith(left);
}

function latestPullInfo(logs: OperationLog[]): { before?: string; after?: string; head?: string; at?: string } | null {
  for (const log of logs.slice().reverse()) {
    for (const event of log.events.slice().reverse()) {
      if (event.step !== 'pull' || !event.detail) continue;
      const detail = event.detail;
      const before = typeof detail.before === 'string' ? detail.before : undefined;
      const after = typeof detail.after === 'string' ? detail.after : undefined;
      const head = typeof detail.head === 'string' ? detail.head : undefined;
      if (before || after || head) {
        return { before, after, head, at: event.timestamp || log.finishedAt || log.startedAt };
      }
    }
  }
  return null;
}

function statusLabel(status: BranchSummary['status'] | ServiceState['status'] | OperationLog['status']): string {
  const labels: Record<string, string> = {
    idle: '未运行',
    building: '构建中',
    starting: '启动中',
    running: '运行中',
    restarting: '重启中',
    stopping: '停止中',
    stopped: '已停止',
    error: '异常',
    completed: '完成',
  };
  return labels[status] || status;
}

function statusClass(status: string): string {
  if (status === 'running' || status === 'completed' || status === 'done') {
    return 'border-ok/30 bg-ok-soft text-ok';
  }
  if (status === 'building' || status === 'starting' || status === 'running' || status === 'restarting') {
    return 'border-info/30 bg-info-soft text-info';
  }
  if (status === 'error') return 'border-destructive/30 bg-destructive/10 text-destructive';
  if (status === 'warning' || status === 'stopping') return 'border-warn/30 bg-warn-soft text-warn';
  return 'border-border bg-muted text-muted-foreground';
}

function proxyOutcomeClass(outcome: ProxyLogEvent['outcome']): string {
  if (outcome === 'ok') return 'border-ok/30 bg-ok-soft text-ok';
  if (outcome === 'client-error' || outcome === 'branch-not-running') return 'border-warn/30 bg-warn-soft text-warn';
  return 'border-destructive/30 bg-destructive/10 text-destructive';
}

function httpStatusClass(status: number): string {
  if (status >= 500) return 'border-destructive/30 bg-destructive/10 text-destructive';
  if (status >= 400) return 'border-warn/30 bg-warn-soft text-warn';
  if (status >= 200) return 'border-ok/30 bg-ok-soft text-ok';
  return 'border-border bg-muted text-muted-foreground';
}

function formatDurationMs(value: number): string {
  if (!Number.isFinite(value)) return '-';
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${(value / 1000).toFixed(1)}s`;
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

function branchProxyLabels(branch: BranchSummary, aliases: AliasResponse): Set<string> {
  return new Set(
    [branch.id, branch.previewSlug || '', ...(aliases.aliases || [])]
      .filter(Boolean)
      .map((value) => value.toLowerCase()),
  );
}

function filterProxyLogsForBranch(events: ProxyLogEvent[], branch: BranchSummary, aliases: AliasResponse): ProxyLogEvent[] {
  const labels = branchProxyLabels(branch, aliases);
  return events
    .filter((event) => event.branchSlug && labels.has(event.branchSlug.toLowerCase()))
    .sort((left, right) => right.id - left.id)
    .slice(0, 40);
}

function compactOverride(override: BuildProfileOverride): BuildProfileOverride {
  const next: BuildProfileOverride = {};
  if (override.dockerImage?.trim()) next.dockerImage = override.dockerImage.trim();
  if (override.command?.trim()) next.command = override.command.trim();
  if (override.containerWorkDir?.trim()) next.containerWorkDir = override.containerWorkDir.trim();
  if (typeof override.containerPort === 'number' && override.containerPort > 0) next.containerPort = override.containerPort;
  if (override.env && Object.keys(override.env).length > 0) next.env = override.env;
  if (override.pathPrefixes && override.pathPrefixes.length > 0) next.pathPrefixes = override.pathPrefixes;
  if (override.activeDeployMode !== undefined) next.activeDeployMode = override.activeDeployMode.trim();
  if (override.startupSignal?.trim()) next.startupSignal = override.startupSignal.trim();
  if (override.notes?.trim()) next.notes = override.notes.trim();
  return next;
}

function overrideHasFields(override: BuildProfileOverride): boolean {
  return Object.keys(compactOverride(override)).length > 0;
}

function latestErrorEvents(logs: OperationLog[]): OperationLogEvent[] {
  return logs
    .flatMap((log) => log.events || [])
    .filter((event) => {
      const text = `${event.title || ''} ${event.log || ''} ${event.chunk || ''}`.toLowerCase();
      return event.status === 'error' || text.includes('失败') || text.includes('缺少') || text.includes('error');
    })
    .slice(-5)
    .reverse();
}

function buildDiagnosticIssues(
  branch: BranchSummary,
  services: ServiceState[],
  profiles: ProfileRow[],
  logs: OperationLog[],
): DiagnosticIssue[] {
  if (branch.status !== 'error' && !branch.errorMessage && !services.some((service) => service.status === 'error')) {
    return [];
  }

  const issues: DiagnosticIssue[] = [];
  const errorEvents = latestErrorEvents(logs);
  for (const service of services.filter((item) => item.status === 'error')) {
    const profile = profiles.find((item) => item.profileId === service.profileId);
    const relatedText = [
      service.errorMessage || '',
      branch.errorMessage || '',
      ...errorEvents
        .filter((event) => {
          const text = `${event.title || ''} ${event.log || ''} ${event.chunk || ''} ${event.step || ''}`;
          return text.includes(service.profileId) || !event.step;
        })
        .map((event) => `${event.title || ''} ${event.log || ''} ${event.chunk || ''} ${event.step || ''}`),
    ].join(' ').toLowerCase();
    const mentionsCommand = relatedText.includes('command') || relatedText.includes('命令');
    const mentionsImage = relatedText.includes('image') || relatedText.includes('镜像') || relatedText.includes('docker');
    const mentionsPort = relatedText.includes('port') || relatedText.includes('端口');
    const noSpecificConfigHint = !mentionsCommand && !mentionsImage && !mentionsPort && !service.errorMessage;

    if (!profile?.effective?.command && (mentionsCommand || noSpecificConfigHint)) {
      issues.push({
        id: `${service.profileId}:command`,
        profileId: service.profileId,
        severity: 'error',
        title: '缺少启动命令',
        message: `${service.profileId} 没有有效 command，容器无法启动。补充命令后重部署该服务。`,
        action: 'command',
      });
    }
    if (!profile?.effective?.dockerImage && (mentionsImage || noSpecificConfigHint)) {
      issues.push({
        id: `${service.profileId}:image`,
        profileId: service.profileId,
        severity: 'error',
        title: '缺少镜像',
        message: `${service.profileId} 没有有效 Docker 镜像。补充镜像后重部署该服务。`,
        action: 'image',
      });
    }
    if (!profile?.effective?.containerPort && mentionsPort) {
      issues.push({
        id: `${service.profileId}:port`,
        profileId: service.profileId,
        severity: 'warning',
        title: '端口未配置',
        message: `${service.profileId} 没有有效容器端口，预览代理可能无法转发。`,
        action: 'port',
      });
    }
    if (service.errorMessage) {
      issues.push({
        id: `${service.profileId}:service-error`,
        profileId: service.profileId,
        severity: 'error',
        title: `${service.profileId} 启动失败`,
        message: service.errorMessage,
        action: 'logs',
      });
    }
  }

  if (branch.errorMessage) {
    issues.push({
      id: 'branch:error',
      severity: 'error',
      title: '分支处于异常状态',
      message: branch.errorMessage,
      action: 'diagnose',
    });
  }

  for (const event of errorEvents) {
    const message = event.log || event.title || event.chunk || event.step;
    if (!message) continue;
    issues.push({
      id: `log:${event.timestamp || event.step}:${message}`,
      severity: 'warning',
      title: event.title || event.step || '最近错误步骤',
      message,
      action: 'diagnose',
    });
  }

  const unique = new Map<string, DiagnosticIssue>();
  for (const issue of issues) {
    const key = `${issue.profileId || 'branch'}:${issue.title}:${issue.message}`;
    if (!unique.has(key)) unique.set(key, issue);
  }
  return Array.from(unique.values()).slice(0, 8);
}

function cleanRuntimeWarning(value: string): string {
  return value
    .replace(/^⚠\s*/u, 'warning: ')
    .replace(/^✓\s*/u, 'ok: ')
    .replace(/「💥\s*/gu, '「')
    .trim();
}

function formatRuntimeVerifyResult(result: RuntimeVerifyResponse): string[] {
  const lines = [
    `profile: ${result.profile}`,
    `container: ${result.container}`,
    `process start: ${result.processStart || 'unknown'}`,
    `latest dll: ${result.latestDll?.path || 'not found'}`,
    `latest source: ${result.latestSource?.path || 'not found'}`,
  ];
  const warnings = result.warnings || [];
  if (warnings.length > 0) {
    lines.push('diagnosis:');
    for (const warning of warnings) lines.push(`- ${cleanRuntimeWarning(warning)}`);
  }
  const recentLogs = (result.recentLogs || '').trim().split('\n').filter(Boolean).slice(-8);
  if (recentLogs.length > 0) {
    lines.push('recent logs:');
    lines.push(...recentLogs);
  }
  return lines;
}

export function BranchDetailPage(): JSX.Element {
  const { branchId: branchIdParam } = useParams();
  const branchId = branchIdParam || queryValue('branch') || queryValue('id');
  const projectId = queryValue('project');
  return <BranchWorkspace key={`${projectId}:${branchId}`} branchId={branchId} projectId={projectId} />;
}

function BranchWorkspace({ branchId, projectId }: { branchId: string; projectId: string }): JSX.Element {
  const canManageConsole = useCanManageConsole();
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const loadGate = useRef(createLatestWinsGate());
  const containerLogGate = useRef(createLatestWinsGate());
  const canOpenPreview = state.status === 'ok' && !!state.previewMode && canUseConsolePreview(state.previewMode, canManageConsole);
  const previewUnavailableNotice = state.status === 'ok' && !state.previewMode ? '预览模式尚未确认，请重试读取后再打开预览。' : MEMBER_PREVIEW_MODE_NOTICE;
  const [action, setAction] = useState<ActionState | null>(null);
  const [toast, setToast] = useState('');
  const [detailTab, setDetailTab] = useState<'logs' | 'config' | 'history' | 'bridge'>('logs');
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [containerLogs, setContainerLogs] = useState<ContainerLogState>({ status: 'idle' });
  const [commitQuery, setCommitQuery] = useState('');
  const [proxyLogQuery, setProxyLogQuery] = useState('');
  const actionRef = useRef<ActionState | null>(null);

  const updateAction = useCallback((next: ActionState | null) => {
    actionRef.current = next;
    setAction(next);
  }, []);

  const appendActionLog = useCallback((line: string) => {
    if (!line || !actionRef.current) return;
    updateAction({
      ...actionRef.current,
      log: [...actionRef.current.log.slice(-80), line],
    });
  }, [updateAction]);

  const load = useCallback(async (showLoading = false, forceLive = false) => {
    const ticket = loadGate.current.begin();
    if (showLoading) setState({ status: 'loading' });
    try {
      if (!branchId) {
        if (!projectId) {
          setState({ status: 'error', message: 'missing_branch_id' });
          return;
        }
        const [project, branchesRes] = await Promise.all([
          apiRequest<ProjectSummary>(`/api/projects/${encodeURIComponent(projectId)}`),
          apiRequest<BranchesResponse>(`/api/branches?project=${encodeURIComponent(projectId)}&live=${forceLive ? 'true' : 'false'}`),
        ]);
        if (loadGate.current.accept(ticket)) setState({ status: 'select', project, branches: branchesRes.branches || [] });
        return;
      }

      const query = new URLSearchParams({ branch: branchId, live: String(forceLive) });
      if (projectId) query.set('project', projectId);
      const branchesPath = `/api/branches?${query}`;
      const branchesRes = await apiRequest<BranchesResponse>(branchesPath);
      const branch = (branchesRes.branches || []).find((item) => item.id === branchId);
      if (!branch) {
        if (loadGate.current.accept(ticket)) setState({ status: 'error', message: 'branch_not_found', projectId });
        return;
      }

      const realProjectId = branch.projectId || projectId;
      const readFailures: Record<string, string> = {};
      const read = <T,>(source: string, request: Promise<T>) => partialRead(source, request, readFailures);
      const [project, operationLogs, commits, profiles, aliases, proxyLogs, previewMode, config] = await Promise.all([
        realProjectId
          ? apiRequest<ProjectSummary>(`/api/projects/${encodeURIComponent(realProjectId)}`).catch(() => undefined)
          : Promise.resolve(undefined),
        read('部署日志', apiRequest<LogsResponse>(`/api/branches/${encodeURIComponent(branch.id)}/logs`)),
        read('提交历史', apiRequest<GitLogResponse>(`/api/branches/${encodeURIComponent(branch.id)}/git-log?count=15`)),
        read('分支配置', apiRequest<ProfileOverridesResponse>(`/api/branches/${encodeURIComponent(branch.id)}/profile-overrides`)),
        read('预览入口', apiRequest<AliasResponse>(`/api/branches/${encodeURIComponent(branch.id)}/subdomain-aliases`)),
        read('请求日志', canManageConsole ? apiRequest<ProxyLogResponse>('/api/proxy-log?order=desc') : Promise.resolve({ events: [] })),
        realProjectId
          ? read('预览模式', apiRequest<PreviewModeResponse>(`/api/projects/${encodeURIComponent(realProjectId)}/preview-mode`))
          : Promise.resolve(undefined),
        read('实例配置', apiRequest<CdsConfigResponse>('/api/config?view=preview-address')),
      ]);
      if (!loadGate.current.accept(ticket)) return;
      setState(previous => {
        const known = previous.status === 'ok' && previous.branch.id === branch.id ? previous : undefined;
        const knownAliases = aliases ?? known?.aliases ?? { aliases: [] };
        return {
        status: 'ok',
        project,
        branch,
        operationLogs: operationLogs?.logs ?? known?.operationLogs ?? [],
        commits: commits?.commits ?? known?.commits ?? [],
        profiles: profiles?.profiles ?? known?.profiles ?? [],
        aliases: knownAliases,
        proxyLogs: proxyLogs ? filterProxyLogsForBranch(proxyLogs.events || [], branch, knownAliases) : known?.proxyLogs ?? [],
        bridgeActive: false,
        bridgeConnection: undefined,
        previewMode: previewMode?.mode,
        readFailures,
        config: config ?? known?.config ?? {},
      }; });
      const firstService = Object.keys(branch.services || {})[0] || profiles?.profiles?.[0]?.profileId || '';
      setSelectedProfileId((current) => current || firstService);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      if (loadGate.current.accept(ticket)) setState(previous => previous.status === 'ok' ? { ...previous, readFailures: { ...previous.readFailures, '分支状态': message } } : { status: 'error', message, projectId });
    }
  }, [branchId, projectId, canManageConsole]);

  useEffect(() => {
    void load(true);
  }, [load]);

  const branchStreamProjectId = state.status === 'ok' ? state.branch.projectId : '';
  const branchStreamBranchId = state.status === 'ok' ? state.branch.id : '';

  useEffect(() => {
    if (!branchStreamProjectId || !branchStreamBranchId) return;
    const source = new EventSource(`/api/branches/stream?project=${encodeURIComponent(branchStreamProjectId)}&branch=${encodeURIComponent(branchStreamBranchId)}`);
    // 2026-05-28 阻断浏览器原生 3s 重试,避免 Cloudflare 边缘 400 风暴
    source.onerror = () => { try { source.close(); } catch { /* tolerate */ } };
    source.addEventListener('branch.status', (ev) => {
      const data = parseSseJson<{ branchId?: string; projectId?: string; status?: BranchSummary['status'] }>(ev);
      if (!data || data.branchId !== branchStreamBranchId || !data.status) return;
      if (data.projectId && data.projectId !== branchStreamProjectId) return;
      setState((current) => (
        current.status === 'ok'
          ? { ...current, branch: { ...current.branch, status: data.status as BranchSummary['status'] } }
          : current
      ));
    });
    source.addEventListener('branch.updated', (ev) => {
      const data = parseSseJson<{ branch?: BranchSummary }>(ev);
      if (!data?.branch || data.branch.id !== branchStreamBranchId || data.branch.projectId !== branchStreamProjectId) return;
      setState((current) => (current.status === 'ok' ? { ...current, branch: { ...current.branch, ...data.branch } } : current));
    });
    return () => source.close();
  }, [branchStreamBranchId, branchStreamProjectId]);

  const proxyStreamKey = state.status === 'ok'
    ? `${state.branch.id}|${state.branch.previewSlug || ''}|${state.aliases.aliases.join(',')}`
    : '';

  useEffect(() => {
    if (state.status !== 'ok' || !canManageConsole) return;
    const labels = branchProxyLabels(state.branch, state.aliases);
    const source = new EventSource(apiUrl('/api/proxy-log/stream'));
    // 2026-05-28 阻断浏览器原生 3s 重试,避免 Cloudflare 边缘 400 风暴
    source.onerror = () => { try { source.close(); } catch { /* tolerate */ } };
    source.onmessage = (ev) => {
      try {
        const event = JSON.parse(ev.data) as ProxyLogEvent;
        if (!event.branchSlug || !labels.has(event.branchSlug.toLowerCase())) return;
        setState((currentState) => {
          if (currentState.status !== 'ok') return currentState;
          const next = [event, ...currentState.proxyLogs.filter((item) => item.id !== event.id)].slice(0, 40);
          return { ...currentState, proxyLogs: next };
        });
      } catch {
        // Ignore malformed stream frames; the next refresh can recover.
      }
    };
    return () => source.close();
  }, [proxyStreamKey, canManageConsole]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(''), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const services = state.status === 'ok' ? Object.values(state.branch.services || {}) : [];
  const diagnosticIssues = useMemo(() => (
    state.status === 'ok' ? buildDiagnosticIssues(state.branch, services, state.profiles, state.operationLogs) : []
  ), [services, state]);
  const filteredCommits = useMemo(() => {
    if (state.status !== 'ok') return [];
    const query = commitQuery.trim().toLowerCase();
    if (!query) return state.commits;
    return state.commits.filter((commit) => (
      commit.hash.toLowerCase().includes(query)
      || commit.subject.toLowerCase().includes(query)
      || commit.author.toLowerCase().includes(query)
      || commit.date.toLowerCase().includes(query)
    ));
  }, [commitQuery, state]);
  const filteredProxyLogs = useMemo(() => {
    if (state.status !== 'ok') return [];
    const query = proxyLogQuery.trim().toLowerCase();
    if (!query) return state.proxyLogs;
    return state.proxyLogs.filter((event) => (
      event.method.toLowerCase().includes(query)
      || event.host.toLowerCase().includes(query)
      || event.url.toLowerCase().includes(query)
      || (event.profileId || '').toLowerCase().includes(query)
      || event.outcome.toLowerCase().includes(query)
      || String(event.status).includes(query)
      || (event.errorCode || '').toLowerCase().includes(query)
      || (event.errorMessage || '').toLowerCase().includes(query)
      || (event.hint || '').toLowerCase().includes(query)
    ));
  }, [proxyLogQuery, state]);
  const proxyLogStats = useMemo(() => {
    if (state.status !== 'ok') return { total: 0, issues: 0, slow: 0 };
    return {
      total: state.proxyLogs.length,
      issues: state.proxyLogs.filter((event) => event.outcome !== 'ok' || event.status >= 400).length,
      slow: state.proxyLogs.filter((event) => event.durationMs >= 1000).length,
    };
  }, [state]);
  const deploymentTrace = useMemo(() => (
    state.status === 'ok' ? latestPullInfo(state.operationLogs) : null
  ), [state]);
  const selectedService = services.find((svc) => svc.profileId === selectedProfileId) || services[0];
  const selectedProfile = useMemo(() => {
    if (state.status !== 'ok') return undefined;
    return state.profiles.find((profile) => profile.profileId === selectedProfileId) || state.profiles[0];
  }, [selectedProfileId, state]);
  const { primaryEntry, primaryEntryUrl, webEntries } = useMemo(() => {
    if (state.status !== 'ok' || !canOpenPreview) {
      return { primaryEntry: null, primaryEntryUrl: '', webEntries: [] as WebEntryUrl[] };
    }
    const baseUrl = state.previewMode === 'simple'
      ? simplePreviewUrl(state.config)
      : (state.aliases.defaultUrl || multiPreviewUrl(state.branch, state.config));
    return resolveWebEntryPresentation(state.previewMode!, baseUrl, state.aliases);
  }, [canOpenPreview, state]);

  const dialogs = useCdsDialog(branchId);
  const saveAliases = useCallback(async () => {
    if (state.status !== 'ok') return;
    const current = (state.aliases.aliases || []).join(', ');
    const input = await dialogs.input({
      title: '预览别名', description: '多个别名用逗号分隔，留空则清除别名。', initial: current,
      validate: value => value.trim() && value.split(/[,，]/).some(part => !part.trim())
        ? '请补全别名，或去掉多余的逗号。' : undefined,
    });
    if (input === null) return;
    const aliases = Array.from(
      new Set(
        input
          .split(/[,，]/)
          .map((item) => item.trim().toLowerCase())
          .filter(Boolean),
      ),
    );
    try {
      const next = await apiRequest<AliasResponse>(`/api/branches/${encodeURIComponent(state.branch.id)}/subdomain-aliases`, {
        method: 'PUT',
        body: { aliases },
      });
      setState((currentState) => (currentState.status === 'ok' ? { ...currentState, aliases: next } : currentState));
      setToast('预览别名已保存');
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setToast(message);
    }
  }, [dialogs, state]);

  const refreshProxyLogs = useCallback(async () => {
    if (state.status !== 'ok') return;
    try {
      const proxyLogs = await apiRequest<ProxyLogResponse>('/api/proxy-log?order=desc');
      setState((currentState) => (
        currentState.status === 'ok'
          ? { ...currentState, proxyLogs: filterProxyLogsForBranch(proxyLogs.events || [], currentState.branch, currentState.aliases) }
          : currentState
      ));
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setToast(message);
    }
  }, [state]);

  const checkoutCommit = useCallback(async (commit: GitCommit) => {
    if (state.status !== 'ok') return;
    const ok = await dialogs.confirm({
      title: '固定到历史提交？', detail: commit.hash, accept: '固定版本',
      description: '分支工作区将切换到这次提交，通常需要重新部署。',
    });
    if (!ok) return;
    updateAction({ label: `正在固定 ${commit.hash}`, log: [], status: 'running' });
    try {
      const res = await apiRequest<{ message?: string; pinnedCommit?: string }>(
        `/api/branches/${encodeURIComponent(state.branch.id)}/checkout/${encodeURIComponent(commit.hash)}`,
        { method: 'POST' },
      );
      updateAction(null);
      setToast(res.message || `已固定 ${commit.hash}`);
      await load(false);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      updateAction({ label: message, log: actionRef.current?.log || [], status: 'error' });
      setToast(message);
    }
  }, [dialogs, load, state, updateAction]);

  const unpinCommit = useCallback(async () => {
    if (state.status !== 'ok') return;
    const ok = await dialogs.confirm({
      title: '恢复到最新提交？', description: '将切回远程分支最新版本，通常需要重新部署。',
      detail: state.branch.branch, accept: '恢复版本',
    });
    if (!ok) return;
    updateAction({ label: '正在恢复到最新提交', log: [], status: 'running' });
    try {
      const res = await apiRequest<{ message?: string }>(`/api/branches/${encodeURIComponent(state.branch.id)}/unpin`, {
        method: 'POST',
      });
      updateAction(null);
      setToast(res.message || '已恢复到最新提交');
      await load(false);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      updateAction({ label: message, log: actionRef.current?.log || [], status: 'error' });
      setToast(message);
    }
  }, [dialogs, load, state, updateAction]);

  const saveProfileOverride = useCallback(async (profile: ProfileRow, override: BuildProfileOverride) => {
    if (state.status !== 'ok' || !canManageConsole) return;
    const next = compactOverride(override);
    try {
      if (!overrideHasFields(next)) {
        await apiRequest(`/api/branches/${encodeURIComponent(state.branch.id)}/profile-overrides/${encodeURIComponent(profile.profileId)}`, {
          method: 'DELETE',
        });
      } else {
        await apiRequest(`/api/branches/${encodeURIComponent(state.branch.id)}/profile-overrides/${encodeURIComponent(profile.profileId)}`, {
          method: 'PUT',
          body: next,
        });
      }
      setToast('分支覆盖已保存，重新部署后生效');
      await load(false);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setToast(message);
    }
  }, [load, state, canManageConsole]);

  const editProfileTextOverride = useCallback(async (profile: ProfileRow, field: 'command' | 'dockerImage') => {
    const label = field === 'command' ? '启动命令' : 'Docker 镜像';
    const current = (profile.override?.[field] || profile.effective?.[field] || '') as string;
    const input = await dialogs.input({ title: label, description: '仅覆盖当前分支，留空则继承公共配置。', initial: current });
    if (input === null) return;
    const next = { ...(profile.override || {}) };
    if (input.trim()) next[field] = input.trim();
    else delete next[field];
    await saveProfileOverride(profile, next);
  }, [dialogs, saveProfileOverride]);

  const editProfilePortOverride = useCallback(async (profile: ProfileRow) => {
    const current = profile.override?.containerPort || profile.effective?.containerPort || '';
    const input = await dialogs.input({
      title: '容器端口', description: '填写 1 到 65535 的端口号，留空则继承公共配置。', initial: String(current),
      validate: value => !value.trim() || (/^\d+$/.test(value.trim()) && +value > 0 && +value <= 65535)
        ? undefined : '请输入 1 到 65535 之间的整数。',
    });
    if (input === null) return;
    const next = { ...(profile.override || {}) };
    if (input.trim()) {
      next.containerPort = Number(input.trim());
    } else {
      delete next.containerPort;
    }
    await saveProfileOverride(profile, next);
  }, [dialogs, saveProfileOverride]);

  // 用户反馈 2026-05-06:"启动标志"功能丢了 — 实际上后端 startupSignal 一直在,
  // 只是前端 UI 没暴露入口。补上这个 prompt:输入 stdout 子串(如 "Listening on")
  // 或正则,容器只要在日志里出现这串就被判为 ready,不必等 readiness HTTP 探针。
  // 参考默认值:vite 走 "➜  Network:"(branches.ts:4922 已用此 pattern 自动检测)。
  const editProfileStartupSignalOverride = useCallback(async (profile: ProfileRow) => {
    const current = profile.override?.startupSignal || profile.effective?.startupSignal || '';
    const input = await dialogs.input({
      title: '启动信号', description: '日志出现指定内容（如 Listening on）即视为就绪，留空则使用默认就绪检查。',
      initial: current,
    });
    if (input === null) return;
    const next = { ...(profile.override || {}) };
    if (input.trim()) next.startupSignal = input.trim();
    else delete next.startupSignal;
    await saveProfileOverride(profile, next);
  }, [dialogs, saveProfileOverride]);

  const editProfilePathPrefixesOverride = useCallback(async (profile: ProfileRow) => {
    const current = profile.override?.pathPrefixes || profile.effective?.pathPrefixes || [];
    const input = await dialogs.input({
      title: '路径前缀', description: '多个前缀用逗号分隔，留空则继承公共配置。', initial: current.join(', '),
    });
    if (input === null) return;
    const next = { ...(profile.override || {}) };
    const pathPrefixes = input
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (pathPrefixes.length > 0) next.pathPrefixes = pathPrefixes;
    else delete next.pathPrefixes;
    await saveProfileOverride(profile, next);
  }, [dialogs, saveProfileOverride]);

  const clearProfileOverride = useCallback(async (profile: ProfileRow) => {
    if (state.status !== 'ok' || !canManageConsole) return;
    const ok = await dialogs.confirm({
      title: '恢复公共配置？', description: '将清除当前服务的分支覆盖，重新部署后生效。',
      detail: profile.profileName || profile.profileId, accept: '恢复配置', danger: true,
    });
    if (!ok) return;
    try {
      await apiRequest(`/api/branches/${encodeURIComponent(state.branch.id)}/profile-overrides/${encodeURIComponent(profile.profileId)}`, {
        method: 'DELETE',
      });
      setToast('已恢复公共配置，重新部署后生效');
      await load(false);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setToast(message);
    }
  }, [dialogs, load, state, canManageConsole]);

  const startBridgeSession = useCallback(async () => {
    if (state.status !== 'ok') return;
    try {
      const res = await apiRequest<{ message?: string }>('/api/bridge/start-session', {
        method: 'POST',
        body: { branchId: state.branch.id },
      });
      setToast(res.message || 'Bridge 会话已激活');
      await load(false);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setToast(message);
    }
  }, [load, state]);

  const endBridgeSession = useCallback(async () => {
    if (state.status !== 'ok') return;
    try {
      await apiRequest('/api/bridge/end-session', {
        method: 'POST',
        body: { branchId: state.branch.id, summary: '从 CDS 分支详情页结束 Bridge 会话' },
      });
      setToast('Bridge 会话已结束');
      await load(false);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setToast(message);
    }
  }, [load, state]);

  const readBridgeState = useCallback(async () => {
    if (state.status !== 'ok') return;
    try {
      const bridgeState = await apiRequest<unknown>(`/api/bridge/state/${encodeURIComponent(state.branch.id)}`);
      setState((currentState) => (currentState.status === 'ok' ? { ...currentState, bridgeState } : currentState));
      setToast('Bridge 状态已读取');
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setToast(message);
    }
  }, [state]);

  const deploy = useCallback(async (profileId?: string) => {
    if (state.status !== 'ok') return;
    const label = profileId ? `正在重部署 ${profileId}` : '正在部署全部服务';
    updateAction({ label, log: [], status: 'running' });
    try {
      const path = profileId
        ? `/api/branches/${encodeURIComponent(state.branch.id)}/deploy/${encodeURIComponent(profileId)}`
        : `/api/branches/${encodeURIComponent(state.branch.id)}/deploy`;
      // 同分支已有在途操作时部署请求会被合并（SSE complete 带 operationStatus='merged'）：
      // 只是排进待部署队列，不能报「已部署」（Codex P2，2026-07-16）。
      // 2026-09-08 另加 joined：同一提交已在部署中，本次并入在途操作，同样不能报「已部署」。
      let acceptedStatus: 'merged' | 'joined' | null = null;
      await postSse(path, {}, (event, data) => {
        appendActionLog(eventMessage(event, data));
        if (event === 'complete' && typeof data === 'object' && data !== null) {
          const status = (data as { operationStatus?: unknown }).operationStatus;
          if (status === 'merged' || status === 'joined') acceptedStatus = status;
        }
      });
      updateAction(null);
      setToast(acceptedStatus === 'joined'
        ? '同一提交的部署已在进行中，本次请求已并入在途部署'
        : acceptedStatus === 'merged'
          ? '部署请求已合并，当前部署完成后自动执行'
          : (profileId ? `${profileId} 已部署` : '分支已部署'));
      await load(false);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      updateAction({ label: message, log: actionRef.current?.log || [], status: 'error' });
      setToast(message);
    }
  }, [appendActionLog, load, state, updateAction]);

  const loadContainerLogs = useCallback(async (profileId: string) => {
    if (state.status !== 'ok') return;
    const ticket = containerLogGate.current.begin();
    setContainerLogs({ status: 'loading', profileId });
    try {
      const res = await apiRequest<ContainerLogsResponse>(`/api/branches/${encodeURIComponent(state.branch.id)}/container-logs`, {
        method: 'POST',
        body: { profileId },
      });
      if (containerLogGate.current.accept(ticket)) setContainerLogs({ status: 'ok', profileId, logs: res.logs || '' });
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      if (containerLogGate.current.accept(ticket)) setContainerLogs({ status: 'error', profileId, message });
    }
  }, [state]);

  useEffect(() => {
    if (detailTab === 'logs' && selectedService?.profileId && containerLogs.status === 'idle') void loadContainerLogs(selectedService.profileId);
  }, [detailTab, selectedService?.profileId, containerLogs.status, loadContainerLogs]);

  const forceRebuild = useCallback(async (profileId: string) => {
    if (state.status !== 'ok') return;
    const ok = await dialogs.confirm({
      title: '强制重新构建？', detail: profileId, danger: true, accept: '清理并重建',
      description: '将停止该服务的容器，清除工作区中的 bin 和 obj 构建缓存，然后重新部署。',
    });
    if (!ok) return;
    updateAction({ label: `正在清理 ${profileId}`, log: [], status: 'running' });
    try {
      const res = await apiRequest<ForceRebuildResponse>(
        `/api/branches/${encodeURIComponent(state.branch.id)}/force-rebuild/${encodeURIComponent(profileId)}?reserveDeploy=1`,
        { method: 'POST' },
      );
      const steps = res.steps || [];
      const failed = steps.some((step) => !step.ok);
      updateAction({
        label: failed ? `${profileId} 清理部分失败` : `${profileId} 已清理，正在重新部署`,
        log: [
          ...steps.map((step) => `${step.ok ? 'ok' : 'fail'} ${step.step}${step.detail ? ` - ${step.detail}` : ''}`),
          ...(failed ? ['suggestion: 检查失败步骤后重试；如果只是容器已不存在，可直接重新部署该服务。'] : []),
        ],
        status: failed ? 'error' : 'done',
      });
      if (failed) setToast('清理部分失败，查看构建日志中的失败步骤');
      if (!failed) {
        setToast(`${profileId} 已清理构建缓存，正在重新部署`);
        await deploy(profileId);
        return;
      }
      await load(false);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      updateAction({ label: message, log: actionRef.current?.log || [], status: 'error' });
      setToast(message);
    }
  }, [dialogs, load, state, updateAction]);

  const verifyRuntime = useCallback(async (profileId: string) => {
    if (state.status !== 'ok') return;
    updateAction({ label: `正在诊断 ${profileId}`, log: [], status: 'running' });
    try {
      const res = await apiRequest<RuntimeVerifyResponse>(
        `/api/branches/${encodeURIComponent(state.branch.id)}/verify-runtime/${encodeURIComponent(profileId)}`,
        { method: 'POST' },
      );
      updateAction({ label: `${profileId} 运行时诊断完成`, log: formatRuntimeVerifyResult(res), status: 'done' });
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      updateAction({ label: message, log: actionRef.current?.log || [], status: 'error' });
      setToast(message);
    }
  }, [state, updateAction]);

  const openPreview = useCallback(async () => {
    if (state.status !== 'ok') return;
    if (!canOpenPreview) {
      setToast(previewUnavailableNotice);
      return;
    }
    if (state.branch.status !== 'running') {
      setToast('分支未运行，先部署后再打开预览');
      return;
    }
    try {
      let url = '';
      if (state.previewMode === 'port') {
        const result = await apiRequest<{ port: number }>(`/api/branches/${encodeURIComponent(state.branch.id)}/preview-port`, {
          method: 'POST',
        });
        url = `${window.location.protocol}//${window.location.hostname}:${result.port}`;
      } else if (state.previewMode === 'simple') {
        await apiRequest(`/api/branches/${encodeURIComponent(state.branch.id)}/set-default`, { method: 'POST' });
        url = simplePreviewUrl(state.config);
      } else {
        url = multiPreviewUrl(state.branch, state.config);
      }
      url = resolveWebEntryUrl(state.previewMode!, url, primaryEntry);
      if (!url) throw new Error('缺少预览域名配置');
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setToast(message);
    }
  }, [canOpenPreview, deploy, load, state, previewUnavailableNotice]);

  if (!branchId && !projectId) return <Navigate to="/project-list" replace />;

  const heading =
    state.status === 'ok'
      ? state.branch.branch
      : state.status === 'select'
        ? displayName(state.project)
        : branchId || projectId || '分支详情';
  const listHref =
    state.status === 'ok'
      ? `/branches/${encodeURIComponent(state.branch.projectId)}`
      : projectId
        ? `/branches/${encodeURIComponent(projectId)}`
        : '/project-list';

  /*
   * Render — Week 4.6 visual rebuild. Uses AppShell + TopBar; the inner
   * status / log / config sections are kept as-is (Week 4.5 收口). The
   * "reduce to main path + 4 secondary tabs" reorganization is the next
   * follow-up slice once the surface tokens are unified.
   */
  return (
    <AppShell
      active="projects"
      wide
      topbar={
        <TopBar
          left={
            <>
              <Crumb
                items={[
                  { label: 'CDS', href: '/project-list' },
                  { label: '分支', href: listHref },
                  { label: heading },
                ]}
              />
              {state.status === 'ok' ? (
                <div className="hidden items-center gap-4 border-l border-[hsl(var(--hairline))] pl-4 md:flex">
                  <span className="cds-stat">
                    <span className="cds-stat-value">{statusLabel(state.branch.status)}</span>
                    <span className="cds-stat-label">状态</span>
                  </span>
                  {state.project ? (
                    <span className="cds-stat">
                      <span className="cds-stat-value truncate max-w-[11.25rem]">{displayName(state.project)}</span>
                      <span className="cds-stat-label">项目</span>
                    </span>
                  ) : null}
                </div>
              ) : null}
            </>
          }
          right={
            <>
              <Button asChild variant="ghost" size="sm" title="分支列表">
                <a href={listHref}>
                  <ArrowLeft />
                  分支
                </a>
              </Button>
              {state.status === 'ok' && state.branch.status === 'running' && canOpenPreview ? (
                webEntries.length > 0 ? (
                  <DropdownMenu
                    align="end"
                    width={280}
                    trigger={
                      <Button variant="ghost" size="sm" title="打开主应用入口或其他 Web 页面">
                        <ExternalLink />
                        新标签
                        <ChevronDown className="ml-0.5 opacity-70" />
                      </Button>
                    }
                  >
                    <DropdownItem onSelect={() => void openPreview()}>
                      <ExternalLink />
                      打开 {primaryEntry?.name || '主应用入口'}
                    </DropdownItem>
                    <DropdownDivider />
                    <DropdownLabel>其他 Web 页面</DropdownLabel>
                    {webEntries.map((entry) => (
                      <DropdownItem
                        key={entry.serviceId || entry.subdomain || entry.url}
                        onSelect={() => window.open(entry.url, '_blank', 'noopener,noreferrer')}
                      >
                        <RouterIcon />
                        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                        {entry.subdomain || entry.serviceId ? (
                          <span className="shrink-0 font-mono text-xs text-muted-foreground">{entry.subdomain || entry.serviceId}</span>
                        ) : null}
                      </DropdownItem>
                    ))}
                  </DropdownMenu>
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    title="在新标签页打开预览"
                    onClick={() => void openPreview()}
                  >
                    <ExternalLink />
                    新标签
                  </Button>
                )
              ) : null}
              {state.status === 'ok' && canManageConsole ? (
                <Button asChild variant="ghost" size="sm" title="项目设置">
                  <a href={`/settings/${encodeURIComponent(state.branch.projectId)}`}>
                    <Settings />
                    <span className="md:hidden">项目设置</span>
                  </a>
                </Button>
              ) : null}
              {state.status === 'ok' && canManageConsole ? (
                <Button asChild variant="ghost" size="sm" title="服务拓扑">
                  <a href={`/branch-topology?project=${encodeURIComponent(state.branch.projectId)}`}>
                    <Network />
                    <span className="md:hidden">服务拓扑</span>
                  </a>
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="icon"
                onClick={() => void load(false, true)}
                aria-label="刷新"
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
      <Workspace fluid>
        {state.status === 'loading' ? <BranchDetailLoadingSkeleton selectBranch={!branchId && Boolean(projectId)} canManage={canManageConsole} /> : null}
        {state.status === 'error' ? (
          // 2026-07-09：错误码翻译成人话 + 给出路（旧版把 branch_not_found 机器码
          // 裸展示且无任何按钮——从旧链接/收藏进来的用户看不懂也走不出去）。
          <div className="space-y-3">
            <ErrorBlock message={branchDetailErrorText(state.message)} />
            <div className="flex flex-wrap gap-2">
              <Button asChild variant="outline" size="sm">
                <Link to={state.projectId ? `/branch-list?project=${encodeURIComponent(state.projectId)}` : '/project-list'}>
                  返回分支列表
                </Link>
              </Button>
              <Button variant="outline" size="sm" onClick={() => void load(true)}>
                重试
              </Button>
            </div>
          </div>
        ) : null}
        {state.status === 'select' ? (
          <BranchSelect project={state.project} branches={state.branches} />
        ) : null}

        {state.status === 'ok' ? (
          <div className={BRANCH_DETAIL_GRID_CLASS}>
            <section className={BRANCH_DETAIL_COLUMN_CLASS}>
              {!canOpenPreview ? <p role="status" className="text-sm text-muted-foreground">{!state.previewMode ? '预览模式尚未确认，请重试读取后再打开预览。' : MEMBER_PREVIEW_MODE_NOTICE}</p> : null}
              {Object.keys(state.readFailures).length > 0 ? <div role="alert" className="rounded-md border border-warn/35 bg-warn-soft p-3 text-sm">{Object.keys(state.readFailures).join('、')}读取失败，当前结果不完整；未读取到的内容不能视为不存在。<Button className="ml-2" size="sm" variant="outline" onClick={() => void load()}>重试读取</Button><details className="mt-2"><summary className="cursor-pointer">查看读取错误</summary><ul className="mt-2 space-y-1">{Object.entries(state.readFailures).map(([source, message]) => <li key={source}>{source}：{message}</li>)}</ul></details></div> : null}
              <Card className="rounded-md">
                <CardHeader className="p-5">
                  <div className={BRANCH_DETAIL_HEADER_CLASS}>
                    <div className="min-w-0">
                      <CardTitle className="break-all text-lg">{state.branch.branch}</CardTitle>
                      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                        <CodePill>{state.branch.id}</CodePill>
                        <span className={`rounded border px-2 py-0.5 ${statusClass(state.branch.status)}`}>
                          {statusLabel(state.branch.status)}
                        </span>
                        <span className="text-sm text-muted-foreground">运行 <code className="font-mono text-foreground" title={state.branch.runningCommitSha}>{state.branch.runningCommitSha?.slice(0, 8) || '版本未确认'}</code></span>
                        {state.branch.targetCommitSha && state.branch.targetCommitSha !== state.branch.runningCommitSha ? <span className="text-sm text-muted-foreground">待部署 <code className="font-mono" title={state.branch.targetCommitSha}>{state.branch.targetCommitSha.slice(0, 8)}</code></span> : null}
                        {state.branch.pinnedCommit ? <CodePill>pinned {state.branch.pinnedCommit}</CodePill> : null}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {canOpenPreview && state.branch.status === 'running' && webEntries.length > 0 ? (
                        <DropdownMenu
                          align="start"
                          width={280}
                          trigger={
                            <Button title="打开主应用入口或其他 Web 页面">
                              <ExternalLink />
                              打开预览
                              <ChevronDown className="ml-0.5 opacity-70" />
                            </Button>
                          }
                        >
                          <DropdownItem onSelect={() => void openPreview()}>
                            <ExternalLink />
                            打开 {primaryEntry?.name || '主应用入口'}
                          </DropdownItem>
                          <DropdownDivider />
                          <DropdownLabel>其他 Web 页面</DropdownLabel>
                          {webEntries.map((entry) => (
                            <DropdownItem
                              key={entry.serviceId || entry.subdomain || entry.url}
                              onSelect={() => window.open(entry.url, '_blank', 'noopener,noreferrer')}
                            >
                              <RouterIcon />
                              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                              {entry.subdomain || entry.serviceId ? (
                                <span className="shrink-0 font-mono text-xs text-muted-foreground">{entry.subdomain || entry.serviceId}</span>
                              ) : null}
                            </DropdownItem>
                          ))}
                        </DropdownMenu>
                      ) : (
                        <Button onClick={openPreview} disabled={state.branch.status !== 'running' || !canOpenPreview} title={!canOpenPreview ? previewUnavailableNotice : undefined}>
                          <ExternalLink />
                          打开预览
                        </Button>
                      )}
                      <Button variant="outline" onClick={() => void deploy()}>
                        <Play />
                        部署全部
                      </Button>
                      {state.branch.pinnedCommit ? (
                        <Button variant="outline" onClick={() => void unpinCommit()}>
                          <RefreshCw />
                          恢复最新
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="space-y-4 p-5 pt-0">
                  <p className="text-sm leading-6 text-muted-foreground">{state.branch.subject || '暂无提交摘要'}</p>
                  <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
                    <div className="flex gap-2"><dt className="text-muted-foreground">服务</dt><dd>{services.length}</dd></div>
                    <div className="flex gap-2"><dt className="text-muted-foreground">部署次数</dt><dd>{state.branch.deployCount || 0}</dd></div>
                    <div className="flex gap-2"><dt className="text-muted-foreground">最近推送</dt><dd>{formatDate(state.branch.lastPushAt)}</dd></div>
                    <div className="flex gap-2"><dt className="text-muted-foreground">最近部署</dt><dd>{formatDate(state.branch.lastDeployAt)}</dd></div>
                  </dl>
                  {/*
                    2026-05-14 Cursor Bugbot Medium：lastStoppedAt 为历史戳，
                    stop 后又被 deploy/auto-build/调度器唤醒重新 running 时
                    该戳仍在。只看 lastStoppedAt 会在正在运行的分支上误报
                    "上次停止"。仅当分支当前确实非活跃时才显示。
                  */}
                  {state.branch.lastStoppedAt &&
                  !['running', 'building', 'starting', 'restarting'].includes(state.branch.status) ? (
                    <div
                      className="rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-xs text-warn "
                      title="分支变灰 = 容器已停止。下面这条来自 lastStoppedAt / lastStopReason 字段，2026-05-14 起记录。"
                    >
                      <div className="mb-1 flex items-center gap-2">
                        <span className="font-medium">上次停止</span>
                        <span className="opacity-80">{formatDate(state.branch.lastStoppedAt)}</span>
                        {state.branch.lastStopSource ? (
                          <span className="rounded border border-warn/40 px-1.5 py-0.5 opacity-90">
                            {state.branch.lastStopSource === 'user' ? '用户'
                              : state.branch.lastStopSource === 'scheduler' ? '调度器'
                              : state.branch.lastStopSource === 'executor' ? '执行器'
                              : state.branch.lastStopSource === 'cds' ? 'CDS'
                              : state.branch.lastStopSource === 'webhook' ? 'Webhook'
                              : state.branch.lastStopSource === 'ai' ? 'AI'
                              : state.branch.lastStopSource === 'oom' ? 'OOM'
                              : state.branch.lastStopSource === 'external' ? '外部'
                              : state.branch.lastStopSource === 'crash' ? '崩溃'
                              : '系统'}
                          </span>
                        ) : null}
                      </div>
                      <div className="opacity-95">{state.branch.lastStopReason || '原因未记录'}</div>
                    </div>
                  ) : null}
                  <details className="rounded-md border border-border bg-muted/30 p-3">
                    <summary className="cursor-pointer text-sm font-medium text-muted-foreground">部署版本与拉取记录</summary>
                    <div className="mt-3 grid gap-2 text-xs md:grid-cols-2">
                      <div className="min-w-0">
                        <div className="text-muted-foreground">当前运行</div>
                        <code className="mt-1 block truncate font-mono text-foreground" title={state.branch.runningCommitSha || ''}>
                          {state.branch.runningCommitSha || '未知'}
                        </code>
                      </div>
                      <div className="min-w-0">
                        <div className="text-muted-foreground">GitHub 目标</div>
                        <code className="mt-1 block truncate font-mono text-foreground" title={state.branch.githubCommitSha || ''}>
                          {state.branch.githubCommitSha || '未知'}
                        </code>
                      </div>
                      <div className="min-w-0">
                        <div className="text-muted-foreground">最近拉取前</div>
                        <code className="mt-1 block truncate font-mono text-foreground" title={deploymentTrace?.before || ''}>
                          {deploymentTrace?.before || '暂无记录'}
                        </code>
                      </div>
                      <div className="min-w-0">
                        <div className="text-muted-foreground">最近拉取后</div>
                        <code className="mt-1 block truncate font-mono text-foreground" title={deploymentTrace?.after || deploymentTrace?.head || ''}>
                          {deploymentTrace?.after || deploymentTrace?.head || '暂无记录'}
                        </code>
                      </div>
                    </div>
                    {state.branch.githubCommitSha && state.branch.runningCommitSha && !sameCommit(state.branch.githubCommitSha, state.branch.runningCommitSha) ? (
                      <div className="mt-3 rounded border border-warn/30 bg-warn-soft px-2 py-1 text-xs text-warn">
                        当前运行提交与 GitHub 目标提交不一致，请重新部署并观察构建日志中的拉取前后版本。
                      </div>
                    ) : null}
                  </details>
                  {state.branch.errorMessage ? (
                    <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                      {state.branch.errorMessage}
                    </div>
                  ) : null}
                </CardContent>
              </Card>

              {diagnosticIssues.length > 0 ? (
                <FailureDiagnosticPanel
                  issues={diagnosticIssues}
                  canManageConsole={canManageConsole}
                  onAction={(issue) => {
                    if (issue.profileId) setSelectedProfileId(issue.profileId);
                    const profile = issue.profileId
                      ? state.profiles.find((item) => item.profileId === issue.profileId)
                      : selectedProfile;
                    if (issue.action === 'command' && profile) {
                      void editProfileTextOverride(profile, 'command');
                    } else if (issue.action === 'image' && profile) {
                      void editProfileTextOverride(profile, 'dockerImage');
                    } else if (issue.action === 'port' && profile) {
                      void editProfilePortOverride(profile);
                    } else if (issue.action === 'logs' && issue.profileId) {
                      void loadContainerLogs(issue.profileId);
                    } else if (issue.profileId) {
                      void verifyRuntime(issue.profileId);
                    } else if (services[0]) {
                      void verifyRuntime(services[0].profileId);
                    }
                  }}
                  onDeploy={(profileId) => void deploy(profileId)}
                />
              ) : null}

              <Card className="rounded-md">
                <CardHeader className="p-5">
                  <CardTitle className="text-base">服务</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3 p-5 pt-0">
                  {services.length === 0 ? (
                    <div className="rounded-md border border-dashed border-border px-4 py-6 text-sm text-muted-foreground">
                      还没有服务。先部署全部服务，CDS 会根据项目 BuildProfile 启动容器。
                    </div>
                  ) : null}
                  {services.map((service) => {
                    const profile = state.profiles.find((item) => item.profileId === service.profileId);
                    return (
                      <button
                        key={service.profileId}
                        type="button"
                        onClick={() => {
                          setSelectedProfileId(service.profileId);
                          void loadContainerLogs(service.profileId);
                        }}
                        className={`w-full rounded-md border p-4 text-left transition-colors ${
                          selectedProfileId === service.profileId ? 'border-primary bg-primary/5' : 'border-border bg-card hover:bg-accent/50'
                        }`}
                      >
                        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              {service.status === 'running' ? <CheckCircle2 className="h-4 w-4 text-ok" /> : <Code2 className="h-4 w-4 text-muted-foreground" />}
                              <span className="font-medium">{profile?.profileName || service.profileId}</span>
                            </div>
                            <div className="mt-2 flex flex-wrap gap-2 text-xs">
                              <CodePill>{service.profileId}</CodePill>
                              <span className={`rounded border px-2 py-0.5 ${statusClass(service.status)}`}>
                                {statusLabel(service.status)}
                              </span>
                              <CodePill>:{service.hostPort}</CodePill>
                              {profile?.hasOverride ? <CodePill>branch override</CodePill> : null}
                            </div>
                          </div>
                          <div className="flex flex-wrap gap-2">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={(event) => {
                                event.stopPropagation();
                                void deploy(service.profileId);
                              }}
                            >
                              <Play />
                              重部署
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={(event) => {
                                event.stopPropagation();
                                void verifyRuntime(service.profileId);
                              }}
                            >
                              <ShieldCheck />
                              诊断
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={(event) => {
                                event.stopPropagation();
                                void forceRebuild(service.profileId);
                              }}
                            >
                              <Trash2 />
                              干净重建
                            </Button>
                          </div>
                        </div>
                        {service.errorMessage ? (
                          <div className="mt-3 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                            {service.errorMessage}
                          </div>
                        ) : null}
                      </button>
                    );
                  })}
              {/* 波1 W1b:分支级临时额外服务(只作用于本分支的实验容器,如 Nacos)。 */}
              <ExtraServicesPanel
                branchId={state.branch.id}
                compactWhenEmpty
                onToast={setToast}
                onChanged={() => void load(false)}
              />

                </CardContent>
              </Card>

              {/* 选中服务后直接进入诊断工作区；不让低频空态挡在日志与配置之前。 */}
              <Tabs orientation="horizontal" value={detailTab} onValueChange={(value) => setDetailTab(value as typeof detailTab)}>
                <TabsList aria-label="分支诊断分区" className={BRANCH_DIAGNOSTIC_TABS_CLASS}>
                  <TabsTrigger value="logs" className="min-w-0 justify-center gap-1 px-1">
                    <FileText className="h-4 w-4 shrink-0" />
                    日志
                  </TabsTrigger>
                  <TabsTrigger value="config" className="min-w-0 justify-center gap-1 px-1">
                    <Wrench className="h-4 w-4 shrink-0" />
                    配置
                  </TabsTrigger>
                  <TabsTrigger value="history" className="min-w-0 justify-center gap-1 px-1">
                    <GitCommitHorizontal className="h-4 w-4 shrink-0" />
                    历史
                  </TabsTrigger>
                  <TabsTrigger value="bridge" className="min-w-0 justify-center gap-1 px-1">
                    <ShieldCheck className="h-4 w-4 shrink-0" />
                    Bridge
                  </TabsTrigger>
                </TabsList>

                <TabsContent value="logs" className="space-y-4">
              <DisclosurePanel
                icon={<TerminalSquare className="h-4 w-4" />}
                title="容器日志"
                defaultOpen
                subtitle={selectedService?.profileId || '选择服务后查看'}
                contentClassName="p-5"
              >
                  {selectedService ? (
                    <div className="mb-3 flex justify-end">
                      <Button size="sm" variant="outline" onClick={() => void loadContainerLogs(selectedService.profileId)}>
                        <RefreshCw />
                        刷新
                      </Button>
                    </div>
                  ) : null}
                  {selectedService ? (
                    <div className="mb-3 flex flex-wrap gap-2 text-xs">
                      <CodePill>{selectedService.profileId}</CodePill>
                      <CodePill>{selectedService.containerName}</CodePill>
                    </div>
                  ) : null}
                  {containerLogs.status === 'loading' ? <LoadingBlock label="加载容器日志" /> : null}
                  {containerLogs.status === 'error' ? <ErrorBlock message={containerLogs.message} /> : null}
                  {containerLogs.status === 'ok' ? (
                    <pre className="max-h-[26.25rem] overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 font-mono text-xs leading-5">
                      {containerLogs.logs.trim() || '还没有日志输出'}
                    </pre>
                  ) : null}
                  {containerLogs.status === 'idle' ? (
                    <div className="rounded-md border border-dashed border-border px-4 py-6 text-sm text-muted-foreground">
                      选择一个服务后显示最近容器日志。
                    </div>
                  ) : null}
              </DisclosurePanel>

{canManageConsole ? <DisclosurePanel
                icon={<ExternalLink className="h-4 w-4" />}
                title="HTTP 转发日志"
                subtitle={`${state.proxyLogs.length} 条，实时订阅`}
                contentClassName="space-y-3 p-5"
              >
                  <div className="flex gap-2">
                    <input
                      value={proxyLogQuery}
                      onChange={(event) => setProxyLogQuery(event.target.value)}
                      className="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-sm outline-none ring-offset-background placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
                      placeholder="筛 host / path / 状态"
                    />
                    <Button size="sm" variant="outline" onClick={() => void refreshProxyLogs()}>
                      <RefreshCw />
                      刷新
                    </Button>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-xs">
                    <MetricTile label="总数" value={proxyLogStats.total} />
                    <MetricTile label="异常" value={proxyLogStats.issues} />
                    <MetricTile label="慢请求" value={proxyLogStats.slow} />
                  </div>
                  {state.proxyLogs.length === 0 ? (
                    <div className="rounded-md border border-dashed border-border px-3 py-4 text-sm text-muted-foreground">
                      {state.readFailures['请求日志'] ? '转发记录尚未确认，请重试读取。' : '暂无该分支的 worker 转发记录。打开预览或访问接口后这里会自动出现。'}
                    </div>
                  ) : null}
                  {state.proxyLogs.length > 0 && filteredProxyLogs.length === 0 ? (
                    <div className="rounded-md border border-dashed border-border px-3 py-4 text-sm text-muted-foreground">
                      没有匹配的转发记录。
                    </div>
                  ) : null}
                  {filteredProxyLogs.map((event) => (
                    <div key={event.id} className="rounded-md border border-border p-3 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`rounded border px-2 py-0.5 ${httpStatusClass(event.status)}`}>{event.status}</span>
                        <span className={`rounded border px-2 py-0.5 ${proxyOutcomeClass(event.outcome)}`}>{event.outcome}</span>
                        <CodePill>{event.method}</CodePill>
                        {event.profileId ? <CodePill>{event.profileId}</CodePill> : null}
                        <span className="text-muted-foreground">{formatDurationMs(event.durationMs)}</span>
                      </div>
                      <div className="mt-2 break-all text-sm">{event.host}{event.url}</div>
                      <div className="mt-1 text-muted-foreground">{formatDate(event.ts)}{event.upstream ? ` -> ${event.upstream}` : ''}</div>
                      {event.hint || event.errorMessage ? (
                        <div className="mt-2 text-muted-foreground">{event.hint || event.errorMessage}</div>
                      ) : null}
                    </div>
                  ))}
              </DisclosurePanel> : <p className="text-sm text-muted-foreground">HTTP 转发日志仅系统所有者可用；分支构建和容器日志仍可查看。</p>}

                </TabsContent>

                <TabsContent value="config" className="space-y-4">
              <DisclosurePanel
                icon={<Settings className="h-4 w-4" />}
                title="有效配置"
                defaultOpen
                subtitle="命令 / 镜像 / 端口"
                contentClassName="space-y-3 p-5 text-sm"
              >
                  {selectedProfile ? (
                    <>
                      {canManageConsole ? <div className="flex flex-wrap gap-2">
                        <Button size="sm" variant="outline" onClick={() => void editProfileTextOverride(selectedProfile, 'command')}>
                          <TerminalSquare />
                          覆写命令
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => void editProfileTextOverride(selectedProfile, 'dockerImage')}>
                          <Code2 />
                          覆写镜像
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => void editProfilePortOverride(selectedProfile)}>
                          <Settings />
                          覆写端口
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => void editProfilePathPrefixesOverride(selectedProfile)}>
                          <ExternalLink />
                          路径前缀
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => void editProfileStartupSignalOverride(selectedProfile)}>
                          <TerminalSquare />
                          启动信号
                        </Button>
                        {selectedProfile.hasOverride ? (
                          <Button size="sm" variant="outline" onClick={() => void clearProfileOverride(selectedProfile)}>
                            <RefreshCw />
                            恢复公共配置
                          </Button>
                        ) : null}
                      </div> : <p className="text-muted-foreground">配置仅供查看，修改请联系系统所有者。</p>}
                      <Field label="镜像" value={selectedProfile.effective?.dockerImage || '未设置'} />
                      <Field label="端口" value={selectedProfile.effective?.containerPort || '未设置'} />
                      <Field label="路径前缀" value={(selectedProfile.effective?.pathPrefixes || []).join(', ') || '默认'} />
                      <Field
                        label="启动信号"
                        value={selectedProfile.effective?.startupSignal || '未设置(走默认 readiness 探针)'}
                      />
                      <div>
                        <div className="mb-1 text-xs font-semibold uppercase tracking-normal text-muted-foreground">命令</div>
                        <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 font-mono text-xs leading-5">
                          {selectedProfile.effective?.command || '未设置'}
                        </pre>
                      </div>
                    </>
                  ) : (
                    <div className="text-muted-foreground">{state.readFailures['分支配置'] ? '分支配置尚未确认，请重试读取。' : '暂无 profile 信息。'}</div>
                  )}
              </DisclosurePanel>

                </TabsContent>

                <TabsContent value="bridge" className="space-y-4">
              <DisclosurePanel
                icon={<ShieldCheck className="h-4 w-4" />}
                title="Bridge 操作"
                defaultOpen
                subtitle="paused"
                contentClassName="space-y-3 p-5 text-sm"
              >
                  <div className="flex flex-wrap gap-2 text-xs">
                    <span className={`rounded border px-2 py-0.5 ${statusClass('idle')}`}>
                      bridge paused
                    </span>
                  </div>
                  <div className="rounded-md border border-dashed border-border px-3 py-3 text-muted-foreground">
                    Page Agent Bridge HTTP 轮询已暂停。预览页不会建立 Bridge 连接，也不会静默轮询控制面。
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" onClick={() => void startBridgeSession()} disabled>
                      <Play />
                      激活
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => void readBridgeState()} disabled={!state.bridgeConnection}>
                      <ShieldCheck />
                      读取状态
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => void endBridgeSession()} disabled={!state.bridgeActive && !state.bridgeConnection}>
                      <RefreshCw />
                      结束
                    </Button>
                  </div>
                  {state.bridgeState ? (
                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 font-mono text-xs leading-5">
                      {JSON.stringify(state.bridgeState, null, 2)}
                    </pre>
                  ) : null}
              </DisclosurePanel>

                </TabsContent>

                <TabsContent value="history" className="space-y-4">
              <DisclosurePanel
                icon={<GitCommitHorizontal className="h-4 w-4" />}
                title="最近提交"
                defaultOpen
                subtitle={state.readFailures['提交历史'] ? '读取未完成' : `${state.commits.length} 条`}
                contentClassName="space-y-3 p-5"
              >
                  <input
                    value={commitQuery}
                    onChange={(event) => setCommitQuery(event.target.value)}
                    className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none ring-offset-background placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    placeholder="搜索提交"
                  />
                  {state.branch.pinnedCommit ? (
                    <div className="rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-xs text-warn">
                      当前固定在 {shortCommit(state.branch.pinnedCommit)}。下次部署会恢复到分支最新提交；也可以直接点最新提交旁的“恢复最新”。
                    </div>
                  ) : null}
                  {state.commits.length === 0 ? (
                    <div className="text-sm text-muted-foreground">{state.readFailures['提交历史'] ? '提交历史尚未确认，请重试读取。' : '暂无 git log。'}</div>
                  ) : null}
                  {state.commits.length > 0 && filteredCommits.length === 0 ? (
                    <div className="rounded-md border border-dashed border-border px-4 py-6 text-sm text-muted-foreground">
                      没有匹配的提交。
                    </div>
                  ) : null}
                  {filteredCommits.map((commit) => {
                    const latestHash = state.commits[0]?.hash;
                    const isActuallyLatest = sameCommit(commit.hash, latestHash);
                    const isPinned = sameCommit(commit.hash, state.branch.pinnedCommit);
                    const isCurrent = sameCommit(commit.hash, state.branch.runningCommitSha);
                    return (
                      <div key={commit.hash} className={`rounded-md border p-3 text-sm ${isCurrent ? 'border-primary/50 bg-primary/5' : 'border-border'}`}>
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              {isCurrent ? <CheckCircle2 className="h-4 w-4 text-ok" /> : <GitCommitHorizontal className="h-4 w-4 text-muted-foreground" />}
                              <CodePill>{commit.hash}</CodePill>
                              {isActuallyLatest ? <span className="rounded border border-ok/40 bg-ok-soft px-2 py-0.5 text-xs text-ok">最新</span> : null}
                              {isCurrent ? <span className="rounded border border-primary/40 bg-primary/10 px-2 py-0.5 text-xs text-primary">当前</span> : null}
                              {isPinned ? <span className="rounded border border-warn/40 bg-warn-soft px-2 py-0.5 text-xs text-warn">已固定</span> : null}
                              <span className="text-xs text-muted-foreground">{commit.date}</span>
                            </div>
                            <div className="mt-2 line-clamp-2">{commit.subject}</div>
                            <div className="mt-1 text-xs text-muted-foreground">{commit.author}</div>
                          </div>
                          {isActuallyLatest && state.branch.pinnedCommit ? (
                            <Button size="sm" variant="outline" onClick={() => void unpinCommit()}>
                              <RefreshCw />
                              恢复最新
                            </Button>
                          ) : (
                            <Button size="sm" variant="outline" disabled={isPinned} onClick={() => void checkoutCommit(commit)}>
                              <GitCommitHorizontal />
                              {isPinned ? '已固定' : '固定'}
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
              </DisclosurePanel>

                </TabsContent>
              </Tabs>

              {/* 波2:配置检查器(逐 key 溯源 + 部署计划预览)。 */}
              <DisclosurePanel
                icon={<Layers className="h-4 w-4" />}
                title="生效配置"
                subtitle="每项配置从哪继承、被谁覆盖、部署时 CDS 会做什么"
                contentClassName="p-5"
              >
                <EffectiveConfigPanel branchId={state.branch.id} onToast={setToast} />
              </DisclosurePanel>

              <DisclosurePanel
                icon={<FileText className="h-4 w-4" />}
                title="构建日志"
                subtitle="部署过程和最近构建记录"
                contentClassName="space-y-3 p-5"
              >
                  {action ? (
                    <LogPanel title={action.label} lines={action.log} status={action.status} />
                  ) : state.operationLogs.length === 0 ? (
                    <div className="rounded-md border border-dashed border-border px-4 py-6 text-sm text-muted-foreground">
                      {state.readFailures['部署日志'] ? '部署日志尚未确认，请重试读取。' : '还没有构建记录。'}
                    </div>
                  ) : (
                    state.operationLogs.slice().reverse().slice(0, 5).map((log) => (
                      <div key={`${log.startedAt}-${log.type}`} className="rounded-md border border-border p-3">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className={`rounded border px-2 py-0.5 ${statusClass(log.status)}`}>{statusLabel(log.status)}</span>
                          <CodePill>{log.type}</CodePill>
                          <span className="text-muted-foreground">{formatDate(log.startedAt)}</span>
                        </div>
                        <pre className="mt-3 max-h-44 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 font-mono text-xs leading-5">
                          {log.events.slice(-18).map((event) => `[${event.status}] ${event.title || event.step}${event.log ? ` - ${event.log}` : ''}`).join('\n') || '(no log lines)'}
                        </pre>
                      </div>
                    ))
                  )}
              </DisclosurePanel>
            </section>

            <aside className={BRANCH_DETAIL_COLUMN_CLASS}>
              <Card className="rounded-md">
                <CardHeader className="p-5">
                  <div className="flex items-center justify-between gap-3">
                    <CardTitle className="text-base">预览别名</CardTitle>
                    {canManageConsole ? <Button size="sm" variant="outline" onClick={() => void saveAliases()}>
                      <Settings />
                      编辑
                    </Button> : null}
                  </div>
                </CardHeader>
                <CardContent className="space-y-3 p-5 pt-0 text-sm">
                  <Field label={primaryEntry?.name || '主应用入口'} value={primaryEntryUrl || (state.readFailures['预览入口'] || !state.previewMode ? '尚未确认' : '未配置')} />
                  {state.aliases.aliases.length > 0 ? (
                    <div className="space-y-2">
                      <div className="text-xs font-semibold uppercase tracking-normal text-muted-foreground">别名</div>
                      {(state.aliases.previewUrls || state.aliases.aliases).map((url) => (
                        <div key={url} className="break-all cds-surface-sunken cds-hairline px-3 py-2">
                          {url}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="rounded-md border border-dashed border-border px-3 py-3 text-muted-foreground">
                      暂无别名。别名保存后立即在代理层生效，不需要重部署。
                    </div>
                  )}

                  {/* 用户页面由 cds.web-entry-* 显式声明。readiness/health 地址只供机器探测，
                      不得出现在这里；cds.subdomain 只负责发布路由，不自动创造用户入口。 */}
                  <div className="space-y-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-normal text-muted-foreground">
                      <RouterIcon className="h-3.5 w-3.5" />
                      其他 Web 页面
                    </div>
                    {webEntries.length > 0 ? (
                      webEntries.map((entry) => (
                        <a
                          key={entry.serviceId || entry.subdomain || entry.url}
                          href={entry.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center gap-2 break-all cds-surface-sunken cds-hairline px-3 py-2 transition-colors hover:bg-[hsl(var(--surface-raised))]"
                          title={`打开 ${entry.name}`}
                        >
                          <span className="min-w-0 flex-1 break-all">{entry.url}</span>
                          <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 font-mono text-xs text-foreground">{entry.name}</span>
                        </a>
                      ))
                    ) : (
                      <div className="rounded-md border border-dashed border-border px-3 py-3 text-muted-foreground">
                        暂无其他 Web 页面。需要展示时，请在 compose 中为对应服务声明 <code className="font-mono">cds.web-entry-name</code> 和页面路径。
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>


            </aside>
          </div>
        ) : null}

        {toast ? (
          <div className="fixed z-50 max-w-sm rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-4 py-3 text-sm shadow-lg" style={bottomRightToastStyle} role="status">
            {toast}
          </div>
        ) : null}
      </Workspace>
    </AppShell>
  );
}

function BranchSelect({ project, branches }: { project: ProjectSummary; branches: BranchSummary[] }): JSX.Element {
  return (
    <div className="max-w-5xl space-y-4">
      <div className="cds-surface-raised cds-hairline px-5 py-4">
        <h2 className="font-semibold">{displayName(project)}</h2>
        <p className="mt-2 text-sm text-muted-foreground">选择一个分支进入详情面板。</p>
      </div>
      {branches.length === 0 ? (
        <div className="rounded-md border border-dashed border-border px-5 py-8 text-sm text-muted-foreground">
          这个项目还没有跟踪分支。先到分支列表从远程分支创建并部署。
        </div>
      ) : (
        <div className={BRANCH_SELECTOR_GRID_CLASS}>
          {branches.map((branch) => (
            <a key={branch.id} href={`/branch-panel/${encodeURIComponent(branch.id)}?project=${encodeURIComponent(project.id)}`} className="cds-surface-raised cds-hairline p-4 hover:bg-accent/50">
              <div className="font-medium">{branch.branch}</div>
              <div className="mt-2 flex flex-wrap gap-2 text-xs">
                <CodePill>{branch.id}</CodePill>
                <span className={`rounded border px-2 py-0.5 ${statusClass(branch.status)}`}>{statusLabel(branch.status)}</span>
              </div>
            </a>
          ))}
        </div>
      )}
      <Button asChild>
        <a href={`/branches/${encodeURIComponent(project.id)}`}>返回分支列表</a>
      </Button>
    </div>
  );
}

function diagnosticActionLabel(issue: DiagnosticIssue): string {
  if (issue.action === 'command') return '补命令';
  if (issue.action === 'image') return '补镜像';
  if (issue.action === 'port') return '补端口';
  if (issue.action === 'logs') return '看日志';
  if (issue.action === 'deploy') return '重部署';
  return '运行诊断';
}

function FailureDiagnosticPanel({
  issues,
  canManageConsole,
  onAction,
  onDeploy,
}: {
  issues: DiagnosticIssue[];
  canManageConsole: boolean;
  onAction: (issue: DiagnosticIssue) => void;
  onDeploy: (profileId?: string) => void;
}): JSX.Element {
  const primaryProfileId = issues.find((issue) => issue.profileId)?.profileId;
  return (
    <Card className="rounded-md border-destructive/30">
      <CardHeader className="p-5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2 text-base text-destructive">
              <AlertTriangle className="h-4 w-4" />
              失败诊断
            </CardTitle>
            <p className="mt-2 text-sm leading-6 text-muted-foreground">
              先修配置，再重部署失败服务；日志和运行时诊断作为第二层排查。
            </p>
          </div>
          <Button variant="outline" onClick={() => onDeploy(primaryProfileId)}>
            <Play />
            {primaryProfileId ? `重部署 ${primaryProfileId}` : '重部署全部'}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 p-5 pt-0">
        {issues.map((issue) => (
          <div key={issue.id} className="cds-surface-raised cds-hairline px-3 py-3">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`rounded border px-2 py-0.5 text-xs ${issue.severity === 'error' ? statusClass('error') : statusClass('warning')}`}>
                    {issue.severity === 'error' ? 'error' : 'warning'}
                  </span>
                  {issue.profileId ? <CodePill>{issue.profileId}</CodePill> : null}
                  <span className="font-medium">{issue.title}</span>
                </div>
                <div className="mt-2 text-sm leading-6 text-muted-foreground">{issue.message}</div>
              </div>
              {canManageConsole || !['command', 'image', 'port'].includes(issue.action || '') ? <Button size="sm" variant={issue.action === 'command' || issue.action === 'image' || issue.action === 'port' ? 'default' : 'outline'} onClick={() => onAction(issue)}>
                <Wrench />
                {diagnosticActionLabel(issue)}
              </Button> : <span className="text-sm text-muted-foreground">配置修改请联系系统所有者。</span>}
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function Field({ label, value }: { label: string; value: string | number }): JSX.Element {
  return (
    <div>
      <div className="text-xs font-semibold uppercase tracking-normal text-muted-foreground">{label}</div>
      <div className="mt-1 break-all">{value}</div>
    </div>
  );
}

function LogPanel({ title, lines, status = 'running' }: { title: string; lines: string[]; status?: ActionState['status'] }): JSX.Element {
  const [copied, setCopied] = useState(false);
  const icon = status === 'done'
    ? <CheckCircle2 className="h-3.5 w-3.5 text-ok" />
    : status === 'error'
      ? <AlertTriangle className="h-3.5 w-3.5 text-destructive" />
      : <Loader2 className="h-3.5 w-3.5 animate-spin" />;
  const text = [title, ...lines].join('\n');
  const suggestion = status === 'error' ? actionLogSuggestion(title, lines) : '';
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="cds-surface-sunken cds-hairline px-3 py-2 text-xs">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
          {icon}
          <span className="truncate">{title}</span>
        </div>
        <Button size="sm" variant="ghost" className="h-7 shrink-0 px-2 text-xs" onClick={() => void copy()}>
          <Copy />
          {copied ? '已复制' : '复制'}
        </Button>
      </div>
      {suggestion ? (
        <div className="mt-2 rounded-md border border-warn/30 bg-warn-soft px-2 py-1.5 text-warn">
          下一步：{suggestion}
        </div>
      ) : null}
      <pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap font-mono text-[0.6875rem] leading-5 text-muted-foreground">
        {lines.slice(-24).join('\n') || '等待日志输出...'}
      </pre>
    </div>
  );
}

function actionLogSuggestion(title: string, lines: string[]): string {
  const text = [title, ...lines].join('\n').toLowerCase();
  if (/command|启动命令|no command|missing command|缺少.*命令/.test(text)) {
    return '在“有效配置”里补 command，保存后重部署失败服务。';
  }
  if (/image|pull access denied|manifest|镜像|not found/.test(text)) {
    return '检查 Docker 镜像名和拉取权限；修正镜像后重部署。';
  }
  if (/mongoconfigurationexception|mongodb:\/\/[^/\s]+:\s|cds_mongodb_port|mongodb.*connection string/.test(text)) {
    return 'MongoDB 连接串缺少端口。检查项目环境变量中的 CDS_MONGODB_PORT / MongoDB__ConnectionString，或先启动/注册项目的 MongoDB 基础设施。';
  }
  if (/eaddrinuse|bind|port|端口|address already in use/.test(text)) {
    return '检查端口冲突或 containerPort 配置，修正后重部署。';
  }
  if (/clone|checkout|worktree|fetch|pull|repository|git/.test(text)) {
    return '确认仓库 clone、分支和凭证状态；必要时回项目页重新克隆。';
  }
  if (/capacity|no space|memory|disk|内存|容量/.test(text)) {
    return '先在分支列表右侧运维面板释放容量，再重试部署。';
  }
  return '先看失败服务的构建日志和容器日志；配置无误时重置异常后重部署。';
}
