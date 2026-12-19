import { useCdsDialog } from '@/components/ui/cds-dialog';
import {
  TOPOLOGY_BAND_CLASS, TOPOLOGY_BODY_GRID_CLASS, TOPOLOGY_CONTROLS_CLASS,
  TOPOLOGY_CONTROL_HEIGHT, TOPOLOGY_FILTER_GRID_CLASS, TOPOLOGY_NODE_GRID_CLASS, TopologyPageSkeleton,
} from '@/components/skeletons/WorkspaceSkeletons';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate } from 'react-router-dom';
import {
  AlertCircle,
  ArrowLeft,
  Boxes,
  CheckCircle2,
  ChevronRight,
  Clock3,
  Cloud,
  Copy,
  Database,
  ExternalLink,
  FileText,
  GitBranch,
  GitCommitHorizontal,
  Layers3,
  Loader2,
  Maximize2,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Square,
  TerminalSquare,
} from 'lucide-react';

import { AppShell, Crumb, TopBar, Workspace } from '@/components/layout/AppShell';
import { Button } from '@/components/ui/button';
import { DisclosurePanel } from '@/components/ui/disclosure-panel';
import {
  Dialog,
  DialogContent,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { apiRequest, ApiError } from '@/lib/api';
import { createLatestWinsGate } from '@/lib/latest-wins';
import { userErrorMessage } from '@/lib/userErrorMessage';
import { useInfraCatalog } from '@/lib/infraCatalog';
import {
  branchSnapshotEmpty,
  reduceBranchListState,
  type BranchSnapshotFrame,
  type BranchListAction,
  type BranchListSlice,
} from '@/lib/branch-list-state';
import { CodePill, ErrorBlock } from '@/pages/cds-settings/components';
import { bottomRightToastStyle } from '@/lib/overlayOffsets';

interface ProjectSummary {
  id: string;
  slug: string;
  name: string;
  aliasName?: string;
  gitRepoUrl?: string;
  githubRepoFullName?: string;
  branchCount?: number;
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
  lastDeployAt?: string;
  previewSlug?: string;
}

interface BranchesResponse {
  branches: BranchSummary[];
}

interface BuildProfile {
  id: string;
  projectId: string;
  name: string;
  dockerImage: string;
  workDir: string;
  containerWorkDir?: string;
  command?: string;
  containerPort: number;
  pathPrefixes?: string[];
  dependsOn?: string[];
  activeDeployMode?: string;
  env?: Record<string, string>;
}

interface BuildProfilesResponse {
  profiles: BuildProfile[];
}

interface InfraService {
  id: string;
  projectId: string;
  name: string;
  dockerImage: string;
  containerPort: number;
  hostPort: number;
  containerName: string;
  status: 'running' | 'stopped' | 'error';
  errorMessage?: string;
  env?: Record<string, string>;
  dbName?: string;
  initSql?: string;
}

interface InfraResponse {
  services: InfraService[];
}

interface PreviewModeResponse {
  mode: 'simple' | 'port' | 'multi';
}

interface RoutingRule {
  id: string;
  projectId: string;
  name: string;
  type: 'header' | 'domain' | 'pattern';
  match: string;
  branch: string;
  priority: number;
  enabled: boolean;
}

interface RoutingRulesResponse {
  rules: RoutingRule[];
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

interface InfraLogsResponse {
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

type SelectedNode =
  | { kind: 'profile'; id: string }
  | { kind: 'infra'; id: string }
  | null;

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | {
      status: 'ok';
      project: ProjectSummary;
      branches: BranchSummary[];
      lastKnownGoodBranches: BranchSummary[];
      profiles: BuildProfile[];
      infra: InfraService[];
      routingRules: RoutingRule[];
      previewMode: 'simple' | 'port' | 'multi' | null;
      config: CdsConfigResponse;
      projectWarning?: string;
    };

type OkLoadState = Extract<LoadState, { status: 'ok' }>;

function applyTopologyBranchAction(
  current: OkLoadState,
  action: BranchListAction<BranchSummary>,
): { state: OkLoadState; needsEmptyRecheck: boolean } {
  const slice: BranchListSlice<BranchSummary> = {
    branches: current.branches,
    lastKnownGoodBranches: current.lastKnownGoodBranches,
    projectWarning: current.projectWarning,
  };
  const result = reduceBranchListState(slice, action);
  return {
    state: {
      ...current,
      branches: result.state.branches,
      lastKnownGoodBranches: result.state.lastKnownGoodBranches,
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

function projectIdFromQuery(): string {
  return new URLSearchParams(window.location.search).get('project') || '';
}

function branchIdFromQuery(): string {
  return new URLSearchParams(window.location.search).get('branch') || '';
}

function displayName(project: ProjectSummary): string {
  return project.aliasName || project.name || project.slug || project.id;
}

function cleanHost(host?: string): string {
  if (!host) return '';
  return host.replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim();
}

function isLocalHost(host: string): boolean {
  const clean = host.split(':')[0];
  return clean === 'localhost' || clean.endsWith('.localhost') || clean === '127.0.0.1' || clean === '::1';
}

function hostWithPort(host: string, port?: number): string {
  if (!port || host.includes(':')) return host;
  if (!isLocalHost(host)) return host;
  return `${host}:${port}`;
}

function multiPreviewUrl(branch: BranchSummary, config: CdsConfigResponse): string {
  const host = cleanHost(config.previewDomain || config.rootDomains?.[0]);
  if (!host) return '';
  const slug = branch.previewSlug || branch.id;
  return `${window.location.protocol}//${slug}.${hostWithPort(host, config.workerPort || 5500)}`;
}

function simplePreviewUrl(config: CdsConfigResponse): string {
  const configured = cleanHost(config.mainDomain);
  if (configured) return `${window.location.protocol}//${hostWithPort(configured, config.workerPort || 5500)}`;
  return `${window.location.protocol}//${window.location.hostname}:${config.workerPort || 5500}`;
}

function statusLabel(status: BranchSummary['status'] | ServiceState['status'] | InfraService['status']): string {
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

function statusTone(status: BranchSummary['status'] | ServiceState['status'] | InfraService['status']): string {
  if (status === 'running') return 'border-ok/30 bg-ok-soft text-ok';
  if (status === 'building' || status === 'starting' || status === 'restarting') {
    return 'border-info/30 bg-info-soft text-info';
  }
  if (status === 'stopping') return 'border-warn/30 bg-warn-soft text-warn';
  if (status === 'error') return 'border-destructive/30 bg-destructive/10 text-destructive';
  return 'border-border bg-muted text-muted-foreground';
}

function serviceForProfile(branch: BranchSummary | null, profileId: string): ServiceState | null {
  if (!branch) return null;
  return Object.values(branch.services || {}).find((service) => service.profileId === profileId) || null;
}

function deployedBranchCount(branches: BranchSummary[], profileId: string): number {
  return branches.filter((branch) => serviceForProfile(branch, profileId)).length;
}

function runningBranchCount(branches: BranchSummary[], profileId: string): number {
  return branches.filter((branch) => serviceForProfile(branch, profileId)?.status === 'running').length;
}

function profilePreviewUrl(
  branch: BranchSummary | null,
  previewMode: 'simple' | 'port' | 'multi' | null,
  config: CdsConfigResponse,
): string {
  if (!branch || branch.status !== 'running') return '';
  if (previewMode === 'multi') return multiPreviewUrl(branch, config);
  if (previewMode === 'simple') return simplePreviewUrl(config);
  return '';
}

function ruleTargetsBranch(rule: RoutingRule, branch: BranchSummary): boolean {
  return rule.branch === branch.id || rule.branch === branch.branch || rule.branch === branch.previewSlug;
}

function serviceCount(branch: BranchSummary | null): number {
  if (!branch) return 0;
  return Object.keys(branch.services || {}).length;
}

function runningServiceCount(branch: BranchSummary | null): number {
  if (!branch) return 0;
  return Object.values(branch.services || {}).filter((service) => service.status === 'running').length;
}

function parseEnvText(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .forEach((line) => {
      const index = line.indexOf('=');
      if (index <= 0) return;
      const key = line.slice(0, index).trim();
      const value = line.slice(index + 1).trim();
      if (key) env[key] = value;
    });
  return env;
}

export function BranchTopologyPage(): JSX.Element {
  const projectId = projectIdFromQuery();
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [refreshError, setRefreshError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const readGate = useRef(createLatestWinsGate());
  const confirmGate = useRef(createLatestWinsGate());
  const [selectedBranchId, setSelectedBranchId] = useState(branchIdFromQuery());
  const [selectedNode, setSelectedNode] = useState<SelectedNode>(null);
  const [mobileDetailsOpen, setMobileDetailsOpen] = useState(false);
  const [desktopDetails, setDesktopDetails] = useState(() => window.matchMedia('(min-width: 1280px)').matches);
  const [mobileSelection, setMobileSelection] = useState<{ node: Exclude<SelectedNode, null>; projectId: string; branchId: string; label: string } | null>(null);
  const serviceWorkspace = useRef<HTMLElement>(null);
  const readErrorTarget = useRef<HTMLButtonElement>(null);
  const nodeOrigin = useRef<HTMLElement | null>(null);
  const mobileContainer = useRef<HTMLElement | null>(null);
  const focusWorkspaceOnClose = useRef(false);
  useEffect(() => {
    const query = window.matchMedia('(min-width: 1280px)');
    const update = () => setDesktopDetails(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  const [branchFilter, setBranchFilter] = useState('');
  const [quickBranchName, setQuickBranchName] = useState('');
  const [infraDialogOpen, setInfraDialogOpen] = useState(false);
  const [toast, setToast] = useState('');

  const confirmEmptyBranchList = useCallback(async (source: string) => {
    if (!projectId) return;
    const ticket = confirmGate.current.begin();
    try {
      const [project, branchesRes] = await Promise.all([
        apiRequest<ProjectSummary>(`/api/projects/${encodeURIComponent(projectId)}`),
        apiRequest<BranchesResponse>(`/api/branches?project=${encodeURIComponent(projectId)}&live=false`),
      ]);
      if (!confirmGate.current.accept(ticket)) return;
      setState((current) => {
        if (current.status !== 'ok' || current.project.id !== projectId) return current;
        return applyTopologyBranchAction(current, {
          type: 'authoritativeLoaded',
          branches: branchesRes.branches || [],
          source,
          confirmedEmpty: true,
          projectBranchCount: project.branchCount ?? null,
        }).state;
      });
    } catch (err) {
      if (!confirmGate.current.accept(ticket)) return;
      setState((current) => {
        if (current.status !== 'ok' || current.project.id !== projectId) return current;
        return applyTopologyBranchAction(current, {
          type: 'refreshFailed',
          message: err instanceof ApiError ? err.message : String(err),
        }).state;
      });
    }
  }, [projectId]);

  const refresh = useCallback(async (showLoading = false, forceLive = false) => {
    if (!projectId) return;
    const ticket = readGate.current.begin();
    // 新的完整读取已承接核查；旧空列表确认不能在其失败后冒充最新结果。
    confirmGate.current.newSession();
    setRefreshing(true);
    if (showLoading) { setState({ status: 'loading' }); setRefreshError(''); }
    try {
      const [project, branchesRes, profilesRes, infraRes, routingRulesRes, previewModeRes, config] = await Promise.all([
        apiRequest<ProjectSummary>(`/api/projects/${encodeURIComponent(projectId)}`),
        apiRequest<BranchesResponse>(`/api/branches?project=${encodeURIComponent(projectId)}&live=${forceLive ? 'true' : 'false'}`),
        apiRequest<BuildProfilesResponse>(`/api/build-profiles?project=${encodeURIComponent(projectId)}`),
        apiRequest<InfraResponse>(`/api/infra?project=${encodeURIComponent(projectId)}&live=${forceLive ? 'true' : 'false'}`),
        apiRequest<RoutingRulesResponse>(`/api/routing-rules?project=${encodeURIComponent(projectId)}`),
        apiRequest<PreviewModeResponse>(`/api/projects/${encodeURIComponent(projectId)}/preview-mode`).catch(() => ({ mode: null })),
        apiRequest<CdsConfigResponse>('/api/config').catch(() => ({})),
      ]);
      if (!readGate.current.accept(ticket)) return;
      confirmGate.current.newSession();
      setRefreshError(''); setRefreshing(false);
      let needsEmptyRecheck = false;
      setState((current) => {
        const nextBase: OkLoadState = {
          status: 'ok',
          project,
          branches: current.status === 'ok' ? current.branches : [],
          lastKnownGoodBranches: current.status === 'ok' ? current.lastKnownGoodBranches : [],
          profiles: profilesRes.profiles || [],
          infra: infraRes.services || [],
          routingRules: routingRulesRes.rules || [],
          previewMode: ['simple', 'port', 'multi'].includes(previewModeRes.mode || '') ? previewModeRes.mode as 'simple' | 'port' | 'multi' : null,
          config,
          projectWarning: current.status === 'ok' ? current.projectWarning : undefined,
        };
        const applied = applyTopologyBranchAction(nextBase, {
          type: 'authoritativeLoaded',
          branches: branchesRes.branches || [],
          source: forceLive ? '拓扑实时刷新' : '拓扑分支刷新',
          projectBranchCount: project.branchCount ?? null,
        });
        needsEmptyRecheck = applied.needsEmptyRecheck;
        return applied.state;
      });
      if (needsEmptyRecheck) void confirmEmptyBranchList('拓扑分支复核');
    } catch (err) {
      if (!readGate.current.accept(ticket)) return;
      const denied = err instanceof ApiError && (err.status === 401 || err.status === 403);
      const reason = userErrorMessage(err);
      const message = denied ? `访问状态需重新确认：${reason}` : reason;
      setRefreshError(message); setRefreshing(false);
      setState(current => !denied && current.status === 'ok' && current.project.id === projectId ? applyTopologyBranchAction(current, { type: 'refreshFailed', message }).state : { status: 'error', message });
    }
  }, [confirmEmptyBranchList, projectId]);

  useEffect(() => {
    void refresh(true);
    return () => { readGate.current.newSession(); confirmGate.current.newSession(); };
  }, [refresh]);

  useEffect(() => {
    if (!projectId) return;
    const source = new EventSource(`/api/branches/stream?project=${encodeURIComponent(projectId)}&snapshot=hint`);
    // 2026-05-28 阻断浏览器原生 3s 重试,避免 Cloudflare 边缘 400 风暴
    source.onerror = () => { try { source.close(); } catch { /* tolerate */ } };
    const applySseAction = (action: BranchListAction<BranchSummary>) => {
      let needsEmptyRecheck = false;
      setState((current) => {
        if (current.status !== 'ok') return current;
        const applied = applyTopologyBranchAction(current, action);
        needsEmptyRecheck = needsEmptyRecheck || applied.needsEmptyRecheck;
        return applied.state;
      });
      if (needsEmptyRecheck) void confirmEmptyBranchList(action.type === 'sseSnapshot' ? action.source : '拓扑实时事件');
    };
    source.addEventListener('snapshot', (ev) => {
      const data = parseSseJson<BranchSnapshotFrame>(ev);
      if (!data) {
        applySseAction({ type: 'sseMalformed', source: '拓扑实时快照' });
        return;
      }
      const empty = branchSnapshotEmpty(data, projectId);
      if (empty === undefined) return;
      if (empty) applySseAction({ type: 'sseSnapshot', empty, source: '拓扑实时快照' });
    });
    source.addEventListener('branch.created', (ev) => {
      const data = parseSseJson<{ branch?: BranchSummary }>(ev);
      if (!data) {
        applySseAction({ type: 'sseMalformed', source: 'branch.created' });
        return;
      }
      if (!data.branch || data.branch.projectId !== projectId) return;
      applySseAction({ type: 'sseBranchUpsert', branch: data.branch, projectId });
    });
    source.addEventListener('branch.updated', (ev) => {
      const data = parseSseJson<{ branch?: BranchSummary }>(ev);
      if (!data) {
        applySseAction({ type: 'sseMalformed', source: 'branch.updated' });
        return;
      }
      if (!data.branch || data.branch.projectId !== projectId) return;
      applySseAction({ type: 'sseBranchUpsert', branch: data.branch, projectId });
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
          branch: { ...data.branch, status: data.status },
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
      applySseAction({ type: 'sseBranchRemove', branchId: data.branchId, projectId });
    });
    return () => source.close();
  }, [confirmEmptyBranchList, projectId]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(''), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!projectId) return;
    const params = new URLSearchParams(window.location.search);
    const current = params.get('branch') || '';
    if (current === selectedBranchId) return;
    if (selectedBranchId) params.set('branch', selectedBranchId);
    else params.delete('branch');
    window.history.replaceState(null, '', `${window.location.pathname}?${params.toString()}`);
  }, [projectId, selectedBranchId]);

  const activeBranch = useMemo(() => {
    if (state.status !== 'ok' || !selectedBranchId) return null;
    return state.branches.find((branch) => branch.id === selectedBranchId) || null;
  }, [selectedBranchId, state]);
  const branchOptions = useMemo(() => {
    if (state.status !== 'ok') return [];
    const query = branchFilter.trim().toLowerCase();
    const matches = query
      ? state.branches.filter((branch) => (
        branch.branch.toLowerCase().includes(query)
        || branch.id.toLowerCase().includes(query)
        || branch.status.toLowerCase().includes(query)
      ))
      : state.branches;
    if (!selectedBranchId || matches.some((branch) => branch.id === selectedBranchId)) return matches;
    const selected = state.branches.find((branch) => branch.id === selectedBranchId);
    return selected ? [selected, ...matches] : matches;
  }, [branchFilter, selectedBranchId, state]);
  const branchFilterHasMatches = useMemo(() => {
    if (state.status !== 'ok') return false;
    const query = branchFilter.trim().toLowerCase();
    if (!query) return true;
    return state.branches.some((branch) => (
      branch.branch.toLowerCase().includes(query)
      || branch.id.toLowerCase().includes(query)
      || branch.status.toLowerCase().includes(query)
    ));
  }, [branchFilter, state]);

  const chooseNode = (node: Exclude<SelectedNode, null>, label: string, source: HTMLButtonElement) => {
    nodeOrigin.current = source; focusWorkspaceOnClose.current = false;
    setSelectedNode(node);
    if (!desktopDetails) { setMobileSelection({ node, projectId, branchId: selectedBranchId, label }); setMobileDetailsOpen(true); }
  };
  const mobileObjectAvailable = Boolean(mobileSelection && state.status === 'ok'
    && projectId === mobileSelection.projectId && state.project.id === mobileSelection.projectId
    && (!mobileSelection.branchId || state.branches.some(branch => branch.id === mobileSelection.branchId))
    && (mobileSelection.node.kind === 'profile' ? state.profiles.some(profile => profile.id === mobileSelection.node.id) : state.infra.some(service => service.id === mobileSelection.node.id)));
  useEffect(() => {
    if (!mobileSelection || !mobileDetailsOpen) return;
    if (desktopDetails) { setMobileDetailsOpen(false); return; }
    if (mobileSelection.projectId !== projectId) { setMobileDetailsOpen(false); setToast('当前项目已变更，已关闭原服务详情。'); return; }
    if (state.status === 'ok' && !mobileObjectAvailable) {
      focusWorkspaceOnClose.current = true;
      setMobileDetailsOpen(false);
      setToast('原选中对象已不在当前拓扑中，已返回服务列表。');
    }
  }, [desktopDetails, mobileDetailsOpen, mobileSelection, mobileObjectAvailable, projectId, state.status]);

  useEffect(() => {
    if (state.status !== 'ok') return;
    if (
      selectedNode
      && (
        (selectedNode.kind === 'profile' && state.profiles.some((profile) => profile.id === selectedNode.id))
        || (selectedNode.kind === 'infra' && state.infra.some((service) => service.id === selectedNode.id))
      )
    ) {
      return;
    }
    const firstProfile = state.profiles[0];
    if (firstProfile) {
      setSelectedNode({ kind: 'profile', id: firstProfile.id });
      return;
    }
    const firstInfra = state.infra[0];
    if (firstInfra) setSelectedNode({ kind: 'infra', id: firstInfra.id });
  }, [selectedNode, state]);

  if (!projectId) return <Navigate to="/project-list" replace />;

  const projectTitle = state.status === 'ok' ? displayName(state.project) : projectId;
  const totalProfiles = state.status === 'ok' ? state.profiles.length : 0;
  const totalInfra = state.status === 'ok' ? state.infra.length : 0;
  const runningBranches = state.status === 'ok' ? state.branches.filter((branch) => branch.status === 'running').length : 0;
  const totalBranches = state.status === 'ok' ? state.branches.length : 0;
  const errorBranches = state.status === 'ok' ? state.branches.filter((branch) => branch.status === 'error').length : 0;
  const runningServices = state.status === 'ok'
    ? state.branches.reduce((sum, branch) => (
      sum + Object.values(branch.services || {}).filter((service) => service.status === 'running').length
    ), 0)
    : 0;
  const activeBranchServiceTotal = serviceCount(activeBranch);
  const activeBranchRunningServices = runningServiceCount(activeBranch);
  const activePreviewUrl = state.status === 'ok' ? profilePreviewUrl(activeBranch, state.previewMode, state.config) : '';
  const nodeDetails = (node: SelectedNode, branch: BranchSummary | null) => state.status === 'ok' ? (
    <NodeDetails
      key={`${projectId}:${node?.kind}:${node?.id}:${branch?.id || 'shared'}`}
      selectedProfile={node?.kind === 'profile' ? state.profiles.find(profile => profile.id === node.id) || null : null}
      selectedInfra={node?.kind === 'infra' ? state.infra.find(service => service.id === node.id) || null : null}
      branches={state.branches} activeBranch={branch} infra={state.infra} routingRules={state.routingRules}
      previewMode={state.previewMode} config={state.config} projectId={projectId} snapshotStale={Boolean(refreshError)} onToast={setToast}
    />
  ) : null;
  const openQuickPreview = (branchName: string): void => {
    const next = branchName.trim();
    if (!next) return;
    window.location.href = `/branches/${encodeURIComponent(projectId)}?preview=${encodeURIComponent(next)}`;
  };

  /*
   * Render — Week 4.6 visual rebuild. AppShell + TopBar; inner canvas/aside
   * stays as-is in this slice. React Flow upgrade still pending user confirmation.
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
                  { label: projectTitle, href: `/branches/${encodeURIComponent(projectId)}` },
                  { label: '服务拓扑' },
                ]}
              />
              {state.status === 'ok' ? (
                <div className="hidden items-center gap-4 border-l border-[hsl(var(--hairline))] pl-4 md:flex">
                  <span className="cds-stat">
                    <span className="cds-stat-value">{totalProfiles}</span>
                    <span className="cds-stat-label">服务</span>
                  </span>
                  <span className="cds-stat">
                    <span className="cds-stat-value">
                      {runningBranches}/{totalBranches}
                    </span>
                    <span className="cds-stat-label">分支</span>
                  </span>
                  {errorBranches > 0 ? (
                    <span className="cds-stat">
                      <span className="cds-stat-value text-destructive">{errorBranches}</span>
                      <span className="cds-stat-label">异常</span>
                    </span>
                  ) : null}
                </div>
              ) : null}
            </>
          }
          right={
            <>
              <Button asChild variant="ghost" size="sm" title="分支列表">
                <a href={`/branches/${encodeURIComponent(projectId)}`}>
                  <ArrowLeft />
                  分支
                </a>
              </Button>
              <Button asChild variant="ghost" size="sm" title="项目设置">
                <a href={`/settings/${encodeURIComponent(projectId)}`}>
                  <Settings />
                  <span className="md:hidden">项目设置</span>
                </a>
              </Button>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => void refresh(false, true)}
                disabled={refreshing}
                aria-label="刷新"
                title="刷新"
              >
                <RefreshCw />
                <span className="md:hidden">刷新</span>
              </Button>
              {/* 2026-05-07 wave 2.1:全屏 toggle — 拓扑视图沉浸观察 */}
              <Button
                variant="ghost"
                size="icon"
                onClick={() => {
                  const el = document.documentElement;
                  if (document.fullscreenElement) {
                    void document.exitFullscreen();
                  } else if (el.requestFullscreen) {
                    void el.requestFullscreen();
                  }
                }}
                aria-label="全屏"
                title="全屏(再点退出)"
              >
                <Maximize2 />
                <span className="md:hidden">全屏</span>
              </Button>
            </>
          }
        />
      }
    >
      <Workspace fluid>
        {state.status === 'loading' ? <TopologyPageSkeleton /> : <>
        {state.status === 'ok' && refreshError ? <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-sm text-warn"><p className="min-w-0 flex-1">拓扑读取失败：{refreshError}；当前显示上次成功读取的快照。</p><Button variant="outline" style={{ minHeight: 44 }} disabled={refreshing} onClick={() => void refresh()}>重试读取</Button></div> : null}
        {state.status === 'ok' ? <div className={TOPOLOGY_CONTROLS_CLASS}>
          <div className="space-y-2 px-4 py-3" aria-label="拓扑概况">
            {refreshError ? <p className="text-sm text-muted-foreground">上次拓扑快照</p> : null}
            <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-2 text-sm">
              <div className="flex flex-wrap items-baseline gap-x-2"><dt className="text-muted-foreground">应用服务</dt><dd><strong>{totalProfiles}</strong><span className="ml-2 text-muted-foreground">{runningServices} 个运行实例</span></dd></div>
              <div className="flex items-baseline gap-2"><dt className="text-muted-foreground">基础设施</dt><dd><strong>{totalInfra}</strong><span className="ml-2 text-muted-foreground">项目共享</span></dd></div>
              <div className="flex flex-wrap items-baseline gap-x-2"><dt className="text-muted-foreground">运行分支</dt><dd><strong>{runningBranches}/{totalBranches}</strong>{errorBranches ? <span className="ml-2 text-warn">{errorBranches} 个异常</span> : <span className="ml-2 text-muted-foreground">{totalBranches ? '未记录异常' : '尚无跟踪分支'}</span>}</dd></div>
            </dl>
            <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">视图模式：{activeBranch ? '单分支' : '共享'} · 预览模式：{state.previewMode ?? '未确认'} · {state.config.previewDomain || state.config.mainDomain || '域名未配置或未读取'}</p>
            {!state.previewMode ? <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-warn"><p className="min-w-0 flex-1">预览模式未确认，暂不生成预览入口；服务与关系仍可查看。</p><Button variant="outline" size="sm" className="min-h-11" disabled={refreshing} onClick={() => void refresh()}>重试读取</Button></div> : null}
          </div>

          {state.status === 'ok' && state.projectWarning && !refreshError ? (
            <div className="border-t border-warn/20 bg-warn-soft px-4 py-2 text-sm text-warn">
              {state.projectWarning}
            </div>
          ) : null}

          {state.status === 'ok' ? (
            <div className="border-t border-border px-4 py-3">
              <div className="space-y-3">
                <div className={TOPOLOGY_FILTER_GRID_CLASS}>
                  <label className="relative block">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                    <input
                      value={branchFilter}
                      onChange={(event) => setBranchFilter(event.target.value)}
                      className="h-11 w-full rounded-md border border-input bg-background pl-9 pr-3 text-sm outline-none ring-offset-background placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
                      placeholder="搜索分支"
                      style={{ height: TOPOLOGY_CONTROL_HEIGHT }}
                    />
                  </label>
                  <label className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-[3.25rem_minmax(0,1fr)] sm:items-center">
                    <span>分支</span>
                    <select
                      className="h-11 min-w-0 rounded-md border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      style={{ height: TOPOLOGY_CONTROL_HEIGHT }}
                      value={selectedBranchId}
                      onChange={(event) => setSelectedBranchId(event.target.value)}
                    >
                      <option value="">共享视图</option>
                      {branchOptions.map((branch) => (
                        <option key={branch.id} value={branch.id}>
                          {branch.branch || branch.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <details className="group min-w-0">
                    <summary style={{ minHeight: TOPOLOGY_CONTROL_HEIGHT }} className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground hover:text-foreground"><ChevronRight className="h-4 w-4 transition-transform group-open:rotate-90" />按分支名打开预览</summary>
                  <form
                    className="mt-2 grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]"
                    onSubmit={(event) => {
                      event.preventDefault();
                      openQuickPreview(quickBranchName);
                    }}
                  >
                    <label className="sr-only" htmlFor="topology-quick-branch">预览分支</label>
                    <div className="flex min-w-0 items-center gap-2 rounded-md border border-input bg-background px-3">
                      <GitBranch className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <input
                        id="topology-quick-branch"
                        value={quickBranchName}
                        onChange={(event) => setQuickBranchName(event.target.value)}
                        className="h-11 min-w-0 flex-1 border-0 bg-transparent font-mono text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-0"
                        placeholder="粘贴分支并预览"
                      />
                    </div>
                    <Button type="submit" variant="outline" disabled={!quickBranchName.trim()}>
                      <ExternalLink />
                      预览
                    </Button>
                  </form>
                  </details>
                  {branchFilter.trim() && !branchFilterHasMatches ? (
                    <div className="text-xs text-muted-foreground lg:col-start-2 lg:col-span-2">
                      没有匹配的已跟踪分支，可直接粘贴分支名预览，或回分支列表处理批量运维。
                    </div>
                  ) : null}
                </div>
                <TopologyContextBar
                  projectId={projectId}
                  activeBranch={activeBranch}
                  previewUrl={activePreviewUrl}
                  runningServices={activeBranchRunningServices}
                  totalServices={activeBranchServiceTotal}
                  totalBranches={totalBranches}
                  stale={Boolean(refreshError)}
                />
              </div>
            </div>
          ) : null}
        </div> : null}

        {state.status === 'error' ? (
          <div className="w-full">
            <ErrorBlock message={state.message} />
            <Button ref={readErrorTarget} variant="outline" style={{ minHeight: 44 }} disabled={refreshing} onClick={() => void refresh()}>重试读取</Button>
          </div>
        ) : null}

        {state.status === 'ok' ? (
          <div className={`grid gap-4 ${state.profiles.length || state.infra.length ? TOPOLOGY_BODY_GRID_CLASS : ''}`}>
            <section ref={serviceWorkspace} tabIndex={-1} aria-label="服务与基础设施" className={`cds-surface-raised cds-hairline p-4 ${state.profiles.length || state.infra.length ? 'min-h-[38.75rem]' : ''}`}>
              {state.profiles.length === 0 && state.infra.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-3 py-8 text-center text-sm text-muted-foreground">
                  <Layers3 className="h-10 w-10" />
                  <div className="text-base font-medium text-foreground">还没有服务节点</div>
                  <div>先完成 clone 自动识别，或直接在拓扑页添加数据库、缓存等基础设施。</div>
                  <div className="mt-2 flex flex-wrap justify-center gap-2">
                    <Button type="button" onClick={() => setInfraDialogOpen(true)}>
                      <Plus />
                      新增基础设施
                    </Button>
                    <Button asChild variant="outline">
                      <a href={`/settings/${encodeURIComponent(projectId)}?tab=compose&section=services`}>配置应用服务</a>
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="space-y-8">
                  <TopologyBand
                    title="应用服务"
                    description={activeBranch ? `当前分支：${activeBranch.branch}` : '共享视图：聚合所有已跟踪分支'}
                    icon={<Cloud className="h-4 w-4" />}
                  >
                    <div className={TOPOLOGY_NODE_GRID_CLASS}>
                      {state.profiles.map((profile) => (
                        <ProfileNode
                          key={profile.id}
                          profile={profile}
                          branches={state.branches}
                          activeBranch={activeBranch}
                          selected={selectedNode?.kind === 'profile' && selectedNode.id === profile.id}
                          onClick={source => chooseNode({ kind: 'profile', id: profile.id }, profile.name || profile.id, source)}
                        />
                      ))}
                    </div>
                  </TopologyBand>

                  <TopologyBand
                    title="基础设施"
                    description="项目级数据库、缓存和其他共享容器"
                    icon={<Database className="h-4 w-4" />}
                    action={(
                      <Button type="button" size="sm" variant="outline" onClick={() => setInfraDialogOpen(true)}>
                        <Plus />
                        新增基础设施
                      </Button>
                    )}
                  >
                    {state.infra.length === 0 ? (
                      <div className="flex flex-col items-start gap-3 rounded-md border border-dashed border-border px-4 py-8 text-sm text-muted-foreground">
                        <div>当前项目没有基础设施服务。</div>
                        <Button type="button" size="sm" onClick={() => setInfraDialogOpen(true)}>
                          <Plus />
                          添加 MongoDB / PostgreSQL / Redis
                        </Button>
                      </div>
                    ) : (
                      <div className={TOPOLOGY_NODE_GRID_CLASS}>
                        {state.infra.map((service) => (
                          <InfraNode
                            key={service.id}
                            service={service}
                            selected={selectedNode?.kind === 'infra' && selectedNode.id === service.id}
                            onClick={source => chooseNode({ kind: 'infra', id: service.id }, service.name || service.id, source)}
                          />
                        ))}
                      </div>
                    )}
                  </TopologyBand>
                </div>
              )}
            </section>

            {desktopDetails && (state.profiles.length || state.infra.length) ? <aside className="min-h-[38.75rem] cds-surface-raised cds-hairline p-4 xl:sticky xl:top-5 xl:max-h-[calc(100vh-2.5rem)] xl:overflow-auto">
              {nodeDetails(selectedNode, activeBranch)}
            </aside> : null}
          </div>
        ) : null}

        <Dialog open={mobileDetailsOpen && !desktopDetails} onOpenChange={setMobileDetailsOpen}>
          <DialogContent ref={node => { if (node) mobileContainer.current = node; }} frame className="max-w-3xl" onCloseAutoFocus={event => {
            const needsFallback = focusWorkspaceOnClose.current || !nodeOrigin.current?.isConnected;
            focusWorkspaceOnClose.current = false;
            if (!needsFallback) return;
            const active = document.activeElement;
            if (active instanceof HTMLElement && active !== document.body && active !== document.documentElement && !mobileContainer.current?.contains(active)) return;
            const target = serviceWorkspace.current || readErrorTarget.current;
            if (target?.isConnected) { event.preventDefault(); target.focus({ preventScroll: true }); }
          }}>
            <DialogTitle className="sr-only">{mobileSelection?.label || '所选对象'} · 服务详情</DialogTitle>
            <DialogDescription className="sr-only">查看所选服务的运行状态与配置；关闭后返回原节点和列表位置。</DialogDescription>
            <DialogBody className="pt-8">
              {refreshError ? <div role="alert" className="mb-4 space-y-2 text-sm text-warn"><p>拓扑读取失败：{refreshError}；{mobileObjectAvailable ? '保留原对象的上次快照。' : '原对象当前暂时无法重新确认。'}</p><Button variant="outline" style={{ minHeight: 44 }} disabled={refreshing} onClick={() => void refresh()}>重试读取</Button></div> : null}
              {mobileSelection && mobileObjectAvailable && state.status === 'ok'
                ? nodeDetails(mobileSelection.node, mobileSelection.branchId ? state.branches.find(branch => branch.id === mobileSelection.branchId) || null : null)
                : <p role="alert" className="text-sm text-muted-foreground">暂时无法显示该服务详情，请重新读取或返回拓扑。</p>}
            </DialogBody>
            <DialogFooter className="shrink-0 border-t border-border px-5 py-3"><Button variant="outline" style={{ minHeight: 44 }} onClick={() => setMobileDetailsOpen(false)}>返回拓扑</Button></DialogFooter>
          </DialogContent>
        </Dialog>

        <CreateInfraDialog
          projectId={projectId}
          open={infraDialogOpen}
          onOpenChange={setInfraDialogOpen}
          onCreated={async (serviceId) => {
            await refresh(false);
            setSelectedNode({ kind: 'infra', id: serviceId });
            setToast(`基础设施 ${serviceId} 已创建`);
          }}
          onToast={setToast}
        />

        {toast ? (
          <div
            className="fixed z-50 max-w-sm rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-4 py-3 text-sm shadow-lg"
            style={bottomRightToastStyle}
            role="status"
          >
            {toast}
          </div>
        ) : null}
        </>}
      </Workspace>
    </AppShell>
  );
}

function TopologyBand({
  title,
  description,
  icon,
  action,
  children,
}: {
  title: string;
  description: string;
  icon: JSX.Element;
  action?: JSX.Element;
  children: JSX.Element;
}): JSX.Element {
  return (
    <section className={TOPOLOGY_BAND_CLASS}>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div className="flex h-8 w-8 items-center justify-center rounded-md border border-border bg-background text-muted-foreground">
          {icon}
        </div>
        <div>
          <h2 className="text-sm font-semibold">{title}</h2>
          <div className="text-xs text-muted-foreground">{description}</div>
        </div>
        {action ? <div className="ml-auto">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

function CreateInfraDialog({
  projectId,
  open,
  onOpenChange,
  onCreated,
  onToast,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (serviceId: string) => Promise<void>;
  onToast: (message: string) => void;
}): JSX.Element {
  const dialogs = useCdsDialog(open ? projectId : undefined);
  const [presetId, setPresetId] = useState('mongodb');
  const [id, setId] = useState('mongodb');
  const [name, setName] = useState('MongoDB');
  const [image, setImage] = useState('mongo:7');
  const [port, setPort] = useState(27017);
  const [envText, setEnvText] = useState('MONGO_INITDB_ROOT_USERNAME=app\nMONGO_INITDB_ROOT_PASSWORD=change-me');
  const [startAfterCreate, setStartAfterCreate] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const { items: catalogItems } = useInfraCatalog();
  const isCustom = presetId === 'custom';
  const selectedCatalog = catalogItems.find((item) => item.id === presetId) || null;

  function applyPreset(next: string): void {
    setPresetId(next);
    if (next === 'custom') {
      setId('');
      setName('');
      setImage('');
      setPort(8080);
      setEnvText('');
      return;
    }
    const preset = catalogItems.find((item) => item.id === next);
    if (preset) {
      setId(preset.id);
      setName(preset.name);
      setImage(preset.dockerImage);
      setPort(preset.containerPort);
      setEnvText('');
    }
  }

  useEffect(() => {
    if (!open) {
      setError('');
      setSubmitting(false);
      return;
    }
    applyPreset('mongodb');
  }, [open]);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      let serviceId: string;
      if (isCustom) {
        serviceId = id.trim();
        const dockerImage = image.trim();
        if (!serviceId || !dockerImage || !port) {
          setError('服务 ID、Docker 镜像和容器端口为必填项');
          setSubmitting(false);
          return;
        }
        const imageBase = (value: string) => (value.toLowerCase().split('/').pop() || '').split(':')[0];
        const freshStorage = catalogItems.some(item => item.hasPersistence && imageBase(dockerImage).startsWith(imageBase(item.dockerImage)));
        if (freshStorage && !await dialogs.confirm({
          title: '创建独立数据卷？', detail: serviceId, accept: '创建服务',
          description: '将为该服务新建空数据卷，不会复用或改动现有数据卷。',
        })) return;
        await apiRequest(`/api/infra?project=${encodeURIComponent(projectId)}`, {
          method: 'POST',
          body: {
            id: serviceId,
            name: name.trim() || serviceId,
            dockerImage,
            ...(freshStorage ? { initializeStorage: 'new-only' } : {}),
            containerPort: port,
            env: parseEnvText(envText),
          },
        });
      } else {
        // 目录预设：走 applyInfraPresets（真随机密码 + 自动连接变量），不手填 change-me 占位。
        // 同类型已存在时后端会创建 postgres-2 等新实例并在 applied 里返回真实 id——必须用它,
        // 否则"立即启动"会去启动已有的 postgres，新实例反而停着且不被选中。applied 为空(单例
        // 预设重复添加被守卫跳过)时回退 presetId(选中已有的那个)。
        const res = await apiRequest<{ applied?: string[] }>(`/api/projects/${encodeURIComponent(projectId)}/infra-presets`, {
          method: 'POST',
          body: { presetIds: [presetId] },
        });
        serviceId = res.applied?.[0] || presetId;
      }
      if (startAfterCreate) {
        await apiRequest(`/api/infra/${encodeURIComponent(serviceId)}/start?project=${encodeURIComponent(projectId)}`, {
          method: 'POST',
        });
      }
      onOpenChange(false);
      await onCreated(serviceId);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setError(message);
      onToast(message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>新增基础设施</DialogTitle>
          <DialogDescription>
            像 Railway 一样为当前项目添加数据库、缓存或自定义容器；创建后会出现在拓扑图里，可继续启动和查看日志。
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(event) => void submit(event)}>
          <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-5">
            {[...catalogItems.map((c) => ({ id: c.id, label: c.name })), { id: 'custom', label: '自定义' }].map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => applyPreset(preset.id)}
                className={[
                  'rounded-md border px-3 py-2 text-left text-sm transition-colors',
                  presetId === preset.id ? 'border-primary bg-primary/10' : 'border-border bg-background hover:border-primary/60',
                ].join(' ')}
              >
                {preset.label}
              </button>
            ))}
          </div>
          {isCustom ? (
            <>
              <div className="grid gap-3 md:grid-cols-2">
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">服务 ID</span>
                  <input
                    className="h-10 w-full rounded-md border border-input bg-background px-3 font-mono text-sm outline-none ring-offset-background focus-visible:ring-2 focus-visible:ring-ring"
                    value={id}
                    onChange={(event) => setId(event.target.value)}
                    placeholder="mongodb"
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">显示名称</span>
                  <input
                    className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none ring-offset-background focus-visible:ring-2 focus-visible:ring-ring"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="MongoDB"
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">Docker 镜像</span>
                  <input
                    className="h-10 w-full rounded-md border border-input bg-background px-3 font-mono text-sm outline-none ring-offset-background focus-visible:ring-2 focus-visible:ring-ring"
                    value={image}
                    onChange={(event) => setImage(event.target.value)}
                    placeholder="postgres:16-alpine"
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">容器端口</span>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    className="h-10 w-full rounded-md border border-input bg-background px-3 font-mono text-sm outline-none ring-offset-background focus-visible:ring-2 focus-visible:ring-ring"
                    value={port}
                    onChange={(event) => setPort(Number(event.target.value) || 0)}
                  />
                </label>
              </div>
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">环境变量</span>
                <textarea
                  className="min-h-28 w-full resize-y rounded-md border border-input bg-background px-3 py-2 font-mono text-sm outline-none ring-offset-background focus-visible:ring-2 focus-visible:ring-ring"
                  value={envText}
                  onChange={(event) => setEnvText(event.target.value)}
                  placeholder="KEY=value，每行一个"
                />
              </label>
            </>
          ) : (
            <div className="space-y-1.5 rounded-md border border-border bg-muted/30 px-3 py-3 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{selectedCatalog?.name || presetId}</span>
                <span className="font-mono text-xs text-muted-foreground">{image || '—'} · :{port}</span>
              </div>
              <div className="text-xs leading-5 text-muted-foreground">
                CDS 会自动生成随机密码与持久化卷，并注入连接环境变量
                {selectedCatalog && selectedCatalog.connectionEnvKeys.length > 0
                  ? `：${selectedCatalog.connectionEnvKeys.join(' / ')}`
                  : '。'}
              </div>
            </div>
          )}
          <label className="flex items-start gap-3 rounded-md border border-border bg-muted/30 px-3 py-3 text-sm">
            <input
              type="checkbox"
              className="mt-1 h-4 w-4 rounded border-input"
              checked={startAfterCreate}
              onChange={(event) => setStartAfterCreate(event.target.checked)}
            />
            <span>
              <span className="block font-medium">创建后立即启动</span>
              <span className="mt-1 block text-xs text-muted-foreground">需要本机 Docker 可用；失败时拓扑详情会显示错误原因。</span>
            </span>
          </label>
          {error ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? <Loader2 className="animate-spin" /> : <Plus />}
              创建基础设施
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function TopologyContextBar({
  projectId,
  activeBranch,
  previewUrl,
  runningServices,
  totalServices,
  totalBranches,
  stale = false,
}: {
  projectId: string;
  activeBranch: BranchSummary | null;
  previewUrl: string;
  runningServices: number;
  totalServices: number;
  totalBranches: number;
  stale?: boolean;
}): JSX.Element {
  if (!activeBranch) {
    return (
      <div className="flex flex-col gap-2 text-sm sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="text-sm text-muted-foreground">
            聚合 {totalBranches} 个分支的部署覆盖，适合检查服务与基础设施关系。
          </div>
        </div>
        <Button asChild variant="outline" size="sm">
          <a href={`/branches/${encodeURIComponent(projectId)}`}>
            <GitBranch />
            管理分支
          </a>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 text-sm xl:flex-row xl:items-center xl:justify-between">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-medium">{activeBranch.branch}</span>
        <span className={`rounded-md border px-2 py-1 text-xs ${statusTone(activeBranch.status)}`}>
          {statusLabel(activeBranch.status)}
        </span>
        <CodePill>{runningServices}/{totalServices || 0} 服务运行</CodePill>
        {activeBranch.previewSlug ? <CodePill>{activeBranch.previewSlug}</CodePill> : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {previewUrl ? (
          <Button asChild size="sm">
            <a href={previewUrl} target="_blank" rel="noreferrer">
              <ExternalLink />
              {stale ? '打开上次入口' : '打开预览'}
            </a>
          </Button>
        ) : null}
        <Button asChild variant={previewUrl ? 'outline' : 'default'} size="sm">
          <a href={`/branch-panel/${encodeURIComponent(activeBranch.id)}?project=${encodeURIComponent(projectId)}`}>
            <TerminalSquare />
            分支详情
          </a>
        </Button>
      </div>
    </div>
  );
}

function ProfileNode({
  profile,
  branches,
  activeBranch,
  selected,
  onClick,
}: {
  profile: BuildProfile;
  branches: BranchSummary[];
  activeBranch: BranchSummary | null;
  selected: boolean;
  onClick: (source: HTMLButtonElement) => void;
}): JSX.Element {
  const activeService = serviceForProfile(activeBranch, profile.id);
  const status = activeBranch ? activeService?.status || 'stopped' : runningBranchCount(branches, profile.id) > 0 ? 'running' : 'stopped';
  const deployed = deployedBranchCount(branches, profile.id);
  const running = runningBranchCount(branches, profile.id);
  const pathPreview = profile.pathPrefixes?.slice(0, 2) || [];
  const coverage = deployed > 0 ? Math.round((running / deployed) * 100) : 0;

  return (
    <button
      type="button"
      onClick={event => onClick(event.currentTarget)}
      className={[
        'group min-h-40 rounded-md border bg-background px-4 py-3 text-left transition-colors hover:border-primary/60 hover:bg-accent/20',
        selected ? 'border-primary ring-2 ring-primary/20' : 'border-border',
      ].join(' ')}
    >
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <StatusGlyph status={status} />
          <div className="min-w-0">
            <div className="font-semibold [overflow-wrap:anywhere]">{profile.name || profile.id}</div>
            <div className="mt-1 truncate font-mono text-xs text-muted-foreground">{profile.id}</div>
          </div>
        </div>
        <span className={`rounded-md border px-2 py-1 text-xs ${statusTone(status)}`}>
          {statusLabel(status)}
        </span>
      </div>

      <div className="grid grid-cols-3 gap-2 text-xs">
        <NodeMiniStat label="端口" value={profile.containerPort} />
        <NodeMiniStat label="运行" value={activeBranch ? (activeService ? '1' : '0') : `${running}/${deployed}`} />
        <NodeMiniStat label="依赖" value={profile.dependsOn?.length || 0} />
      </div>

      <div className="mt-3 space-y-1.5 text-xs text-muted-foreground">
        <div className="truncate">镜像：{profile.dockerImage}</div>
        <div className="flex flex-wrap gap-1.5">
          {pathPreview.length ? pathPreview.map((path) => <CodePill key={path}>{path}</CodePill>) : <CodePill>默认路由</CodePill>}
          {(profile.pathPrefixes?.length || 0) > 2 ? <CodePill>+{(profile.pathPrefixes?.length || 0) - 2}</CodePill> : null}
        </div>
      </div>

      <div className="mt-3">
        <div className="h-1.5 rounded-full bg-muted">
          <div
            className={status === 'error' ? 'h-1.5 rounded-full bg-destructive' : 'h-1.5 rounded-full bg-primary'}
            style={{ width: `${activeBranch ? (activeService?.status === 'running' ? 100 : 0) : coverage}%` }}
          />
        </div>
      </div>

      <div className="mt-3 flex flex-wrap gap-1.5">
        {activeBranch ? (
          <CodePill>{activeService ? `端口 ${activeService.hostPort}` : '未部署'}</CodePill>
        ) : (
          <CodePill>{deployed} 分支部署过</CodePill>
        )}
      </div>
    </button>
  );
}

function InfraNode({
  service,
  selected,
  onClick,
}: {
  service: InfraService;
  selected: boolean;
  onClick: (source: HTMLButtonElement) => void;
}): JSX.Element {
  return (
    <button
      type="button"
      onClick={event => onClick(event.currentTarget)}
      className={[
        'group min-h-36 rounded-md border bg-background px-4 py-3 text-left transition-colors hover:border-primary/60 hover:bg-accent/20',
        selected ? 'border-primary ring-2 ring-primary/20' : 'border-border',
      ].join(' ')}
    >
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <StatusGlyph status={service.status} />
          <div className="min-w-0">
            <div className="font-semibold [overflow-wrap:anywhere]">{service.name || service.id}</div>
            <div className="mt-1 truncate font-mono text-xs text-muted-foreground">{service.id}</div>
          </div>
        </div>
        <span className={`rounded-md border px-2 py-1 text-xs ${statusTone(service.status)}`}>
          {statusLabel(service.status)}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2 text-xs">
        <NodeMiniStat label="宿主端口" value={service.hostPort} />
        <NodeMiniStat label="容器端口" value={service.containerPort} />
      </div>
      <div className="mt-3 space-y-1.5 text-xs text-muted-foreground">
        <div className="truncate">镜像：{service.dockerImage}</div>
        <div className="truncate">容器：{service.containerName}</div>
      </div>
    </button>
  );
}

function StatusGlyph({ status }: { status: BranchSummary['status'] | ServiceState['status'] | InfraService['status'] }): JSX.Element {
  if (status === 'running') {
    return (
      <span className="mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-ok/30 bg-ok-soft text-ok">
        <CheckCircle2 className="h-4 w-4" />
      </span>
    );
  }
  if (status === 'error') {
    return (
      <span className="mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-destructive/30 bg-destructive/10 text-destructive">
        <AlertCircle className="h-4 w-4" />
      </span>
    );
  }
  if (status === 'building' || status === 'starting' || status === 'restarting' || status === 'stopping') {
    return (
      <span className="mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-info/30 bg-info-soft text-info">
        <Clock3 className="h-4 w-4" />
      </span>
    );
  }
  return (
    <span className="mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center cds-surface-sunken cds-hairline text-muted-foreground">
      <TerminalSquare className="h-4 w-4" />
    </span>
  );
}

function NodeMiniStat({ label, value }: { label: string; value: string | number }): JSX.Element {
  return (
    <div className="cds-surface-sunken cds-hairline px-2 py-2">
      <div className="text-[0.6875rem] text-muted-foreground">{label}</div>
      <div className="mt-0.5 truncate text-xs font-medium">{value}</div>
    </div>
  );
}

type RuntimeState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | {
      status: 'ok';
      operationLogs: OperationLog[];
      containerLogs: string;
      commits: GitCommit[];
    };

function eventText(event: OperationLogEvent): string {
  return event.title || event.log || event.chunk || event.step || event.status;
}

function profileLogEvents(logs: OperationLog[], profileId: string): OperationLogEvent[] {
  return logs
    .flatMap((log) => log.events || [])
    .filter((event) => {
      const haystack = [event.step, event.title, event.log, event.chunk].filter(Boolean).join(' ');
      return haystack.includes(profileId);
    })
    .slice(-8)
    .reverse();
}

function lastLines(value: string, count = 18): string {
  return value
    .split('\n')
    .filter((line) => line.trim())
    .slice(-count)
    .join('\n');
}

function resourceConsoleHref(projectId: string, branchId: string, infraId: string): string {
  const params = new URLSearchParams({
    openBranch: branchId,
    resource: `infra:${infraId}`,
    resourceTab: 'data',
  });
  return `/branches/${encodeURIComponent(projectId)}?${params.toString()}`;
}

function NodeDetails({
  selectedProfile,
  selectedInfra,
  branches,
  activeBranch,
  infra,
  routingRules,
  previewMode,
  config,
  projectId,
  onToast,
  snapshotStale = false,
}: {
  selectedProfile: BuildProfile | null;
  snapshotStale?: boolean;
  selectedInfra: InfraService | null;
  branches: BranchSummary[];
  activeBranch: BranchSummary | null;
  infra: InfraService[];
  routingRules: RoutingRule[];
  previewMode: 'simple' | 'port' | 'multi' | null;
  config: CdsConfigResponse;
  projectId: string;
  onToast: (message: string) => void;
}): JSX.Element {
  const [runtimeState, setRuntimeState] = useState<RuntimeState>({ status: 'idle' });
  const runtimeBranchId = activeBranch?.id || '';
  const runtimeProfileId = selectedProfile?.id || '';

  useEffect(() => {
    if (!runtimeBranchId || !runtimeProfileId) {
      setRuntimeState({ status: 'idle' });
      return;
    }
    const ctrl = new AbortController();
    setRuntimeState({ status: 'loading' });
    Promise.all([
      apiRequest<LogsResponse>(`/api/branches/${encodeURIComponent(runtimeBranchId)}/logs`, { signal: ctrl.signal }).catch(() => ({ logs: [] })),
      apiRequest<ContainerLogsResponse>(`/api/branches/${encodeURIComponent(runtimeBranchId)}/container-logs`, {
        method: 'POST',
        body: { profileId: runtimeProfileId },
        signal: ctrl.signal,
      }).catch(() => ({ logs: '' })),
      apiRequest<GitLogResponse>(`/api/branches/${encodeURIComponent(runtimeBranchId)}/git-log?count=8`, { signal: ctrl.signal }).catch(() => ({ commits: [] })),
    ])
      .then(([operationLogs, containerLogs, commits]) => {
        setRuntimeState({
          status: 'ok',
          operationLogs: operationLogs.logs || [],
          containerLogs: containerLogs.logs || '',
          commits: commits.commits || [],
        });
      })
      .catch((err: unknown) => {
        if ((err as DOMException)?.name === 'AbortError') return;
        setRuntimeState({ status: 'error', message: err instanceof ApiError ? err.message : String(err) });
      });
    return () => ctrl.abort();
  }, [runtimeBranchId, runtimeProfileId]);

  if (!selectedProfile && !selectedInfra) {
    return (
      <div className="flex h-full min-h-[33.75rem] flex-col items-center justify-center gap-3 text-center text-sm text-muted-foreground">
        <Boxes className="h-10 w-10" />
        <div className="text-base font-medium text-foreground">选择一个节点</div>
        <div>点击左侧应用服务或基础设施节点查看运行状态、依赖和跳转入口。</div>
      </div>
    );
  }

  if (selectedInfra) {
    return (
      <InfraDetails
        selectedInfra={selectedInfra}
        projectId={projectId}
        branchId={activeBranch?.id}
        onToast={onToast}
        readOnly={snapshotStale}
      />
    );
  }

  const profile = selectedProfile!;
  const previewUrl = profilePreviewUrl(activeBranch, previewMode, config);
  const branchesUsingProfile = branches.filter((branch) => serviceForProfile(branch, profile.id));
  const envEntries = Object.entries(profile.env || {});
  const profileRules = routingRules
    .filter((rule) => branchesUsingProfile.some((branch) => ruleTargetsBranch(rule, branch)))
    .sort((a, b) => a.priority - b.priority);
  const dependencyNames = (profile.dependsOn || []).map((dep) => {
    const infraMatch = infra.find((service) => service.id === dep);
    return infraMatch ? `${infraMatch.name || infraMatch.id} (${dep})` : dep;
  });
  const activeService = activeBranch ? serviceForProfile(activeBranch, profile.id) : null;
  const routeLabel = profile.pathPrefixes?.join(', ') || '默认路由';
  const serviceStateLabel = activeService ? statusLabel(activeService.status) : branchesUsingProfile.length ? '已部署' : '未部署';

  return (
    <div className="space-y-5">
      <DetailHeader icon={<TerminalSquare className="h-5 w-5" />} title={profile.name || profile.id} subtitle={`${activeBranch ? `应用服务 · ${activeBranch.branch}` : '应用服务 · 共享视图'}${snapshotStale ? ' · 上次快照' : ''}`} />

      <DetailRows columns={2} rows={[
        ['状态', serviceStateLabel], ['配置分支', String(branchesUsingProfile.length)],
        ['容器端口', String(profile.containerPort || '-')], ['路由', routeLabel],
      ]} />

      <div className="border-t border-border pt-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <CodePill>{profile.id}</CodePill>
          {activeService ? <CodePill>:{activeService.hostPort}</CodePill> : null}
          {previewUrl ? <CodePill>{snapshotStale ? '上次入口已记录' : '可预览'}</CodePill> : null}
        </div>
        <div className="mt-2 break-words text-muted-foreground">
          {profile.dockerImage || '未配置镜像'}{!profile.command ? ' · 未配置启动命令' : ''}
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {activeBranch ? (
          <Button asChild style={{ minHeight: 44 }}>
            <a href={`/branch-panel/${encodeURIComponent(activeBranch.id)}?project=${encodeURIComponent(projectId)}`}>
              打开分支详情
            </a>
          </Button>
        ) : null}
        {previewUrl ? (
          <Button asChild variant="outline" style={{ minHeight: 44 }}>
            <a href={previewUrl} target="_blank" rel="noreferrer">
              {snapshotStale ? '打开上次入口' : '打开预览'}
            </a>
          </Button>
        ) : null}
        {!previewUrl && activeBranch ? (
          <p className="basis-full text-sm text-muted-foreground">{previewMode ? '预览请从分支详情进入。' : '预览模式未确认；请重试读取，或打开分支详情核对。'}</p>
        ) : null}
      </div>

      <DisclosurePanel icon={<Settings className="h-4 w-4" />} title="配置与依赖" subtitle="镜像、目录、命令和依赖">
        <div className="space-y-5">
          <DetailRows
            rows={[
              ['配置 ID', profile.id],
              ['镜像', profile.dockerImage],
              ['工作目录', profile.workDir || '.'],
              ['容器目录', profile.containerWorkDir || '/app'],
              ['容器端口', String(profile.containerPort)],
              ['路径前缀', routeLabel],
              ['部署模式', profile.activeDeployMode || '默认'],
            ]}
          />
          {profile.command ? (
            <div>
              <div className="mb-2 text-xs font-semibold uppercase tracking-normal text-muted-foreground">启动命令</div>
              <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words cds-surface-sunken cds-hairline p-3 font-mono text-xs leading-6">
                {profile.command}
              </pre>
            </div>
          ) : null}
          <div>
            <div className="mb-2 text-xs font-semibold uppercase tracking-normal text-muted-foreground">依赖</div>
            <div className="flex flex-wrap gap-1.5">
              {dependencyNames.length === 0 ? <span className="text-sm text-muted-foreground">无</span> : dependencyNames.map((dep) => <CodePill key={dep}>{dep}</CodePill>)}
            </div>
          </div>
        </div>
      </DisclosurePanel>

      <DisclosurePanel icon={<GitBranch className="h-4 w-4" />} title="分支与路由" subtitle={`${branchesUsingProfile.length} 个分支，${profileRules.length} 条规则`}>
        <div className="space-y-4">
          <section className="space-y-3">
            <div className="text-xs font-semibold uppercase tracking-normal text-muted-foreground">分支</div>
          {branchesUsingProfile.length === 0 ? (
            <div className="rounded-md border border-dashed border-border px-3 py-3 text-sm text-muted-foreground">
              还没有分支部署过该服务。
            </div>
          ) : (
            branchesUsingProfile.map((branch) => {
              const service = serviceForProfile(branch, profile.id);
              return (
                <a
                  key={branch.id}
                  href={`/branch-panel/${encodeURIComponent(branch.id)}?project=${encodeURIComponent(projectId)}`}
                  className="block rounded-md border border-border px-3 py-2 text-sm transition-colors hover:bg-accent hover:text-accent-foreground"
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="truncate">{branch.branch || branch.id}</span>
                    <span className={`shrink-0 rounded-md border px-2 py-1 text-xs ${statusTone(service?.status || branch.status)}`}>
                      {statusLabel(service?.status || branch.status)}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-2 text-xs text-muted-foreground">
                    {service ? <span>:{service.hostPort}</span> : <span>未部署</span>}
                    {branch.lastDeployAt ? <span>{new Date(branch.lastDeployAt).toLocaleString()}</span> : null}
                  </div>
                </a>
              );
            })
          )}
          </section>

          <section className="space-y-3">
            <div className="text-xs font-semibold uppercase tracking-normal text-muted-foreground">路由</div>
          <div className="cds-surface-sunken cds-hairline px-3 py-2 text-xs">
            <div className="font-medium text-foreground">路径前缀</div>
            <div className="mt-1 break-words text-muted-foreground">{routeLabel}</div>
          </div>
          {profileRules.length === 0 ? (
            <div className="rounded-md border border-dashed border-border px-3 py-3 text-sm text-muted-foreground">
              暂无指向该服务所在分支的项目路由规则。
            </div>
          ) : (
            profileRules.map((rule) => (
              <div key={rule.id} className="rounded-md border border-border px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <CodePill>{rule.type}</CodePill>
                  <span className={`rounded border px-2 py-0.5 ${rule.enabled ? statusTone('running') : statusTone('stopped')}`}>
                    {rule.enabled ? 'enabled' : 'disabled'}
                  </span>
                  <span className="text-muted-foreground">priority {rule.priority}</span>
                </div>
                <div className="mt-2 break-all text-sm">{rule.name || rule.id}</div>
                <div className="mt-1 break-all text-muted-foreground">{rule.match} {'->'} {rule.branch}</div>
              </div>
            ))
          )}
          </section>
        </div>
      </DisclosurePanel>

      <DisclosurePanel icon={<FileText className="h-4 w-4" />} title="环境变量" subtitle={envEntries.length ? `${envEntries.length} 项显式变量` : '未配置显式变量'}>
        <div className="space-y-3">
          {envEntries.length === 0 ? (
            <div className="rounded-md border border-dashed border-border px-3 py-3 text-sm text-muted-foreground">
              该 BuildProfile 没有显式环境变量。容器运行时合并变量可在分支详情页查看。
            </div>
          ) : (
            envEntries.map(([key, value]) => (
              <div key={key} className="rounded-md border border-border px-3 py-2 text-xs">
                <div className="break-all font-mono font-medium">{key}</div>
                <div className="mt-1 break-all font-mono text-muted-foreground">{value || '(empty)'}</div>
              </div>
            ))
          )}
        </div>
      </DisclosurePanel>

      <DisclosurePanel icon={<GitCommitHorizontal className="h-4 w-4" />} title="日志与提交" subtitle={activeBranch ? '当前分支运行记录' : '选择分支后可用'}>
        <div className="space-y-5">
          <section className="space-y-3">
            <div className="text-xs font-semibold uppercase tracking-normal text-muted-foreground">日志</div>
          {!activeBranch ? (
            <RuntimeEmpty
              icon={<FileText className="h-4 w-4" />}
              title="选择分支后查看运行日志"
              description="共享视图只展示拓扑关系；切到单分支视图后会读取该服务的构建事件和容器日志。"
              actionHref={`/branches/${encodeURIComponent(projectId)}`}
              actionLabel="回到分支列表"
            />
          ) : runtimeState.status === 'loading' ? <ContentLoading label="加载服务日志" variant="log" /> : runtimeState.status === 'error' ? (
            <ErrorBlock message={runtimeState.message} />
          ) : runtimeState.status === 'ok' ? (
            <RuntimeLogs
              branch={activeBranch}
              profile={profile}
              state={runtimeState}
              projectId={projectId}
              onToast={onToast}
            />
          ) : null}
          </section>

          <section className="space-y-3">
            <div className="text-xs font-semibold uppercase tracking-normal text-muted-foreground">提交</div>
          {!activeBranch ? (
            <RuntimeEmpty
              icon={<GitCommitHorizontal className="h-4 w-4" />}
              title="选择分支后查看提交"
              description="提交历史与固定/恢复操作仍由分支详情页承接，拓扑页只做快速定位。"
              actionHref={`/branches/${encodeURIComponent(projectId)}`}
              actionLabel="回到分支列表"
            />
          ) : runtimeState.status === 'loading' ? <ContentLoading label="加载提交历史" variant="rows" /> : runtimeState.status === 'error' ? (
            <ErrorBlock message={runtimeState.message} />
          ) : runtimeState.status === 'ok' ? (
            <RuntimeCommits
              branch={activeBranch}
              commits={runtimeState.commits}
              projectId={projectId}
            />
          ) : null}
          </section>
        </div>
      </DisclosurePanel>
    </div>
  );
}

function InfraDetails({
  selectedInfra,
  projectId,
  branchId,
  onToast,
  readOnly = false,
}: {
  selectedInfra: InfraService;
  readOnly?: boolean;
  projectId: string;
  branchId?: string;
  onToast: (message: string) => void;
}): JSX.Element {
  const [logsState, setLogsState] = useState<
    { status: 'idle' } | { status: 'loading' } | { status: 'ok'; logs: string } | { status: 'error'; message: string }
  >({ status: 'idle' });
  const [action, setAction] = useState<'start' | 'stop' | 'restart' | null>(null);

  async function loadLogs(): Promise<void> {
    setLogsState({ status: 'loading' });
    try {
      const res = await apiRequest<InfraLogsResponse>(
        `/api/infra/${encodeURIComponent(selectedInfra.id)}/logs?project=${encodeURIComponent(projectId)}`,
      );
      setLogsState({ status: 'ok', logs: res.logs || '' });
    } catch (err) {
      setLogsState({ status: 'error', message: err instanceof ApiError ? err.message : String(err) });
    }
  }

  async function runInfraAction(next: 'start' | 'stop' | 'restart'): Promise<void> {
    if (readOnly) return;
    setAction(next);
    try {
      await apiRequest(`/api/infra/${encodeURIComponent(selectedInfra.id)}/${next}?project=${encodeURIComponent(projectId)}`, {
        method: 'POST',
      });
      onToast(next === 'start' ? '启动请求已发送' : next === 'stop' ? '停止请求已发送' : '重启请求已发送');
      await loadLogs();
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : String(err));
    } finally {
      setAction(null);
    }
  }

  return (
    <div className="space-y-5">
      <DetailHeader icon={<Database className="h-5 w-5" />} title={selectedInfra.name || selectedInfra.id} subtitle={`基础设施 · 项目共享${readOnly ? ' · 上次快照' : ''}`} />
      <DetailRows columns={2}
        rows={[
          ['状态', statusLabel(selectedInfra.status)],
          ['镜像', selectedInfra.dockerImage],
          ['容器', selectedInfra.containerName],
          ['宿主端口', String(selectedInfra.hostPort)],
          ['容器端口', String(selectedInfra.containerPort)],
        ]}
      />
      {selectedInfra.errorMessage ? <ErrorBlock message={selectedInfra.errorMessage} /> : null}
      {readOnly ? <p className="text-sm text-warn">拓扑尚未重新确认，维护操作暂不可用；请先重试读取。</p> : null}
      <div className="grid gap-2 sm:grid-cols-2">
        <Button type="button" variant="outline" style={{ minHeight: 44 }} onClick={() => void runInfraAction('start')} disabled={action !== null || readOnly}>
          {action === 'start' ? <Loader2 className="animate-spin" /> : <Play />}
          启动
        </Button>
        <Button type="button" variant="outline" style={{ minHeight: 44 }} onClick={() => void runInfraAction('restart')} disabled={action !== null || readOnly}>
          {action === 'restart' ? <Loader2 className="animate-spin" /> : <RefreshCw />}
          重启
        </Button>
        <Button type="button" variant="outline" style={{ minHeight: 44 }} onClick={() => void runInfraAction('stop')} disabled={action !== null || readOnly}>
          {action === 'stop' ? <Loader2 className="animate-spin" /> : <Square />}
          停止
        </Button>
        <Button type="button" variant="outline" style={{ minHeight: 44 }} onClick={() => void loadLogs()} disabled={logsState.status === 'loading'}>
          {logsState.status === 'loading' ? <Loader2 className="animate-spin" /> : <FileText />}
          查看日志
        </Button>
      </div>
      <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <TerminalSquare className="h-4 w-4 text-primary" />
              独立资源控制台
            </div>
            <div className="mt-1 text-xs leading-5 text-muted-foreground">
              数据查询、初始化、DDL、备份和权限操作统一在资源控制台完成，避免在拓扑侧栏挤压操作窗口。
            </div>
          </div>
          {branchId ? (
            <Button type="button" asChild>
              <a href={resourceConsoleHref(projectId, branchId, selectedInfra.id)}>
                <Maximize2 />
                打开控制台
              </a>
            </Button>
          ) : (
            <Button type="button" disabled title="先在顶部选择分支，资源控制台需要分支上下文">
              <Maximize2 />
              打开控制台
            </Button>
          )}
        </div>
      </div>
      <DisclosurePanel icon={<FileText className="h-4 w-4" />} title="容器日志" subtitle="最近 docker logs 输出">
        {logsState.status === 'idle' ? (
          <RuntimeEmpty
            icon={<FileText className="h-4 w-4" />}
            title="点击查看日志"
            description="不需要离开拓扑页即可确认数据库、缓存或对象存储是否启动成功。"
          />
        ) : logsState.status === 'loading' ? <ContentLoading label="加载基础设施日志" variant="log" /> : logsState.status === 'error' ? (
          <ErrorBlock message={logsState.message} />
        ) : (
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words cds-surface-sunken cds-hairline p-3 font-mono text-xs leading-6">
            {lastLines(logsState.logs, 80) || '暂无日志。'}
          </pre>
        )}
      </DisclosurePanel>
      <Button asChild variant="outline" style={{ minHeight: 44 }}>
        <a href={`/settings/${encodeURIComponent(projectId)}#cache`}>打开项目设置</a>
      </Button>
    </div>
  );
}

function DetailHeader({
  icon,
  title,
  subtitle,
}: {
  icon: JSX.Element;
  title: string;
  subtitle: string;
}): JSX.Element {
  return (
    <div className="flex items-start gap-3">
      <div className="flex h-10 w-10 items-center justify-center rounded-md border border-border bg-background text-muted-foreground">
        {icon}
      </div>
      <div className="min-w-0">
        <h2 className="text-base font-semibold [overflow-wrap:anywhere]">{title}</h2>
        <div className="mt-1 text-sm text-muted-foreground">{subtitle}</div>
      </div>
    </div>
  );
}

function DetailRows({ rows, columns = 1 }: { rows: Array<[string, string]>; columns?: 1 | 2 }): JSX.Element {
  return (
    <dl className={columns === 2 ? 'grid grid-cols-2 gap-x-4 gap-y-3' : 'space-y-3'}>
      {rows.map(([label, value]) => (
        <div key={label} className="min-w-0">
          <dt className="text-xs font-semibold uppercase tracking-normal text-muted-foreground">{label}</dt>
          <dd className="mt-1 text-sm [overflow-wrap:anywhere]">{value || '-'}</dd>
        </div>
      ))}
    </dl>
  );
}

function RuntimeEmpty({
  icon,
  title,
  description,
  actionHref,
  actionLabel,
}: {
  icon: JSX.Element;
  title: string;
  description: string;
  actionHref?: string;
  actionLabel?: string;
}): JSX.Element {
  return (
    <div className="rounded-md border border-dashed border-border px-3 py-4">
      <div className="flex items-start gap-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center cds-surface-sunken cds-hairline text-muted-foreground">
          {icon}
        </div>
        <div className="min-w-0">
          <div className="text-sm font-semibold">{title}</div>
          <div className="mt-1 text-xs leading-5 text-muted-foreground">{description}</div>
          {actionHref && actionLabel ? (
            <Button asChild variant="outline" size="sm" className="mt-3">
              <a href={actionHref}>{actionLabel}</a>
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function RuntimeLogs({
  branch,
  profile,
  state,
  projectId,
  onToast,
}: {
  branch: BranchSummary;
  profile: BuildProfile;
  state: Extract<RuntimeState, { status: 'ok' }>;
  projectId: string;
  onToast: (message: string) => void;
}): JSX.Element {
  const profileEvents = profileLogEvents(state.operationLogs, profile.id);
  const containerLog = lastLines(state.containerLogs);
  const copyText = [
    `branch=${branch.branch}`,
    `profile=${profile.id}`,
    '',
    '[operation events]',
    profileEvents.map((event) => `${event.timestamp || ''} ${event.status} ${eventText(event)}`).join('\n') || '(empty)',
    '',
    '[container logs]',
    containerLog || '(empty)',
  ].join('\n');

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-muted-foreground">
          {branch.branch} · {profile.id}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void navigator.clipboard.writeText(copyText).then(() => onToast('拓扑节点日志已复制'))}
        >
          <Copy />
          复制
        </Button>
      </div>

      <section className="cds-surface-sunken cds-hairline px-3 py-3">
        <div className="mb-2 text-xs font-semibold uppercase tracking-normal text-muted-foreground">构建事件</div>
        {profileEvents.length === 0 ? (
          <div className="text-sm text-muted-foreground">暂无该服务相关事件。</div>
        ) : (
          <div className="space-y-2">
            {profileEvents.map((event, index) => (
              <div key={`${event.step}-${index}`} className="rounded-md border border-border bg-background px-2 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <CodePill>{event.status || 'event'}</CodePill>
                  {event.timestamp ? <span className="text-muted-foreground">{new Date(event.timestamp).toLocaleString()}</span> : null}
                </div>
                <div className="mt-1 break-words text-sm">{eventText(event)}</div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="cds-surface-sunken cds-hairline px-3 py-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="text-xs font-semibold uppercase tracking-normal text-muted-foreground">容器日志</div>
          <a
            className="text-xs text-primary hover:underline"
            href={`/branch-panel/${encodeURIComponent(branch.id)}?project=${encodeURIComponent(projectId)}`}
          >
            详情页
          </a>
        </div>
        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background p-3 font-mono text-[0.6875rem] leading-5 text-muted-foreground">
          {containerLog || '还没有日志输出'}
        </pre>
      </section>
    </div>
  );
}

function RuntimeCommits({
  branch,
  commits,
  projectId,
}: {
  branch: BranchSummary;
  commits: GitCommit[];
  projectId: string;
}): JSX.Element {
  if (commits.length === 0) {
    return (
      <div className="rounded-md border border-dashed border-border px-3 py-4 text-sm text-muted-foreground">
        暂无提交历史。可到分支详情页刷新或重新拉取代码。
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-muted-foreground">{branch.branch} · 最近 {commits.length} 条提交</div>
        <Button asChild variant="outline" size="sm">
          <a href={`/branch-panel/${encodeURIComponent(branch.id)}?project=${encodeURIComponent(projectId)}`}>
            分支详情
          </a>
        </Button>
      </div>
      {commits.map((commit, index) => (
        <div key={commit.hash} className="rounded-md border border-border px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <CodePill>{commit.hash.slice(0, 8)}</CodePill>
            {index === 0 ? <CodePill>最新</CodePill> : null}
            <span className="text-muted-foreground">{commit.author}</span>
          </div>
          <div className="mt-2 break-words text-sm">{commit.subject}</div>
          <div className="mt-1 text-muted-foreground">{commit.date}</div>
        </div>
      ))}
    </div>
  );
}
