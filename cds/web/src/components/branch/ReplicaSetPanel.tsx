/* ReplicaSetPanel — 分支运行架构与复制集管理面板（DSN-40C9BC57 V1 落地版）：
 *   1. 容器级采用屏幕比例自适应缩放导览画布（ContainerSpatialZoomStage）：宽屏最多 3 列封顶、分屏窄抽屉 2 列均衡叠放、手机 375px 自动回退单列纵向拓扑流，默认 100% 适应屏幕居中呈现完整架构，彻底消除 2400px+ 超宽截断与左上留白。
 *   2. 共享基础设施按本分支真实连线引用聚焦，未引用的项目临时实例折叠进「+N 未引用实例」并在展开时纵向增行；统一战线复制隔离草稿同样纵向紧凑预览。
 *   3. 完整保留管理模式二选一、按用户手势聚合变更草稿、活跃计划 3s 状态轮询、步骤调序/跳过/回滚日志、分流实测环形仪表盘、MECE 五面隔离审计与压测能力。 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Loader2,
  Lock,
  Play,
  RefreshCw,
  RotateCcw,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { Button } from '@/components/ui/button';
import { ConfirmAction } from '@/components/ui/confirm-action';
import { apiRequest, ApiError } from '@/lib/api';
import { REPLICA_PLAN_MAX_STEPS } from '@/lib/replicaGroups';
import { ReplicaLoadTestPanel, type LoadTestMemberOption } from '@/components/branch/ReplicaLoadTestPanel';
import {
  ContainerSpatialZoomStage,
  ResponsiveProjectStage,
  type RuntimeStageProps,
} from '@/components/branch/RuntimeArchitectureStage';

export interface ReplicaMemberView {
  id: string;
  versionId: string;
  label?: string;
  weight: number;
  image: string;
  commitSha?: string;
  containerName?: string;
  hostPort?: number;
  status: 'provisioning' | 'running' | 'stopped' | 'error';
  statusMessage?: string;
  dbMode: 'shared' | 'isolated';
  isolatedDbName?: string;
  /** 项目级整组身份：整组手势创建的成员共享，按 id join 成组 */
  projectGroupId?: string;
  createdAt: string;
  reachable?: boolean;
}

export interface ReplicaDbSnapshotView {
  id: string;
  profileId: string;
  memberId: string;
  engine: 'mongo' | 'mysql' | 'postgres';
  sourceDb: string;
  dbName: string;
  dedicatedContainer?: string;
  clonedAt: string;
}

export interface ProfileReplicaSetView {
  profileId: string;
  enabled: boolean;
  primaryWeight: number;
  members: ReplicaMemberView[];
  isolated?: { dbName: string; snapshotId: string; isolatedAt: string };
  primaryReachable?: boolean;
  updatedAt: string;
}

export interface ReplicaCandidateView {
  versionId: string;
  commitSha: string;
  image: string;
  createdAt: string;
  isCurrent: boolean;
}

export type ServiceRoleView = 'web' | 'api' | 'worker';
export interface GraphNodeView {
  id: string;
  rawId?: string;
  name: string;
  kind: 'service' | 'infra';
  pathPrefixes?: string[];
  subdomain?: string;
  containerPort?: number;
  dockerImage?: string;
  /** 角色由服务端判定（声明 > 路由事实 > 服务名 > 默认），前端只消费，不再自己按名字猜。 */
  role?: ServiceRoleView;
  roleSource?: 'declared' | 'route' | 'name' | 'default';
  roleReason?: string;
}
export interface GraphEdgeView {
  from: string;
  to: string;
  envKeys: string[];
  dependsOn: boolean;
}
export interface GraphSiteMemberView {
  id: string;
  prefixes: string[];
  viaConvention?: boolean;
}
/** 站点 = 一个公网 host：壳（承载根路径的静态站）+ 按前缀挂在它下面的成员。与 forwarder 发布规则同源。 */
export interface GraphSiteView {
  id: string;
  kind: 'main' | 'subdomain';
  subdomain?: string;
  shellId?: string;
  shellSource?: 'declared' | 'convention';
  members: GraphSiteMemberView[];
  conflicts: Array<{ prefix: string; ids: string[] }>;
}
export interface ServiceGraphView {
  nodes: GraphNodeView[];
  edges: GraphEdgeView[];
  layers: string[][];
  sites?: GraphSiteView[];
  internal?: string[];
}

type ReplicaMode = 'container' | 'project';

interface ReplicaSetsResponse {
  replicaSets: Record<string, ProfileReplicaSetView>;
  candidates: Record<string, ReplicaCandidateView[]>;
  snapshots?: ReplicaDbSnapshotView[];
  memberLimit: number;
  planMaxSteps?: number;
  dbIsolatable?: Record<string, { ok: boolean; reason?: string }>;
  graph?: ServiceGraphView;
  replicaMode?: ReplicaMode | null;
}

type PlanStepKind = 'add-replica' | 'remove-member' | 'set-weight' | 'isolate-db' | 'revert-db' | 'dissolve';
interface PlanStep {
  id: string;
  kind: PlanStepKind;
  profileId: string;
  params?: {
    memberId?: string;
    versionId?: string;
    weight?: number;
    dbMode?: 'shared' | 'isolated';
    projectGroupId?: string;
  };
  status: 'pending' | 'running' | 'done' | 'error' | 'skipped' | 'cancelled' | 'rolled-back';
  error?: string;
  startedAt?: string;
  endedAt?: string;
}
interface Plan {
  id: string;
  status: 'running' | 'done' | 'error' | 'cancelled' | 'rolled-back';
  onFailure: 'stop' | 'rollback';
  steps: PlanStep[];
  rollbackLog?: string[];
  createdAt: string;
  endedAt?: string;
}

/** 一次用户操作 = 一条草稿（预期管理：清单按手势聚合，撤销以手势为单位；保存时才展开为步骤） */
export interface DraftStep {
  kind: PlanStepKind;
  profileId: string;
  params?: PlanStep['params'];
}
export interface DraftAction {
  key: string;
  label: string;
  steps: DraftStep[];
}
export interface DraftStepEx extends DraftStep {
  actionKey: string;
}

interface ProbeHit {
  seq: number;
  servedBy: string;
  status: number;
}
interface ProbeResult {
  tally: Record<string, number>;
  hits: ProbeHit[];
  count: number;
  path: string;
}

export interface PanelServiceInfo {
  hostPort?: number;
  status?: string;
}
export interface PanelInfraInfo {
  id: string;
  name?: string;
  dockerImage?: string;
  status?: string;
}

export interface BranchIso {
  state: 'idle' | 'cloning' | 'switching' | 'partial' | 'done';
  isolatedProfiles: string[];
  effectiveProfiles: string[];
  dbNames: string[];
}

/**
 * 成员直达链：`<slug>-<profile清洗段>-<memberId>.<root>`。
 * 与 forwarder-route-publisher 的 dnsSafeProfile 保持完全同款算法。
 */
export function memberDirectUrl(previewUrl: string | undefined, profileId: string, memberId: string): string | null {
  if (!previewUrl) return null;
  const cleaned = profileId.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || 'svc';
  let safeProfile = cleaned;
  if (cleaned !== profileId) {
    let h = 5381;
    for (let i = 0; i < profileId.length; i += 1) h = ((h * 33) ^ profileId.charCodeAt(i)) >>> 0;
    safeProfile = `${cleaned}-${h.toString(36)}`;
  }
  try {
    const url = new URL(previewUrl);
    const [first, ...rest] = url.hostname.split('.');
    if (!first || rest.length === 0) return null;
    const label = `${first}-${safeProfile}-${memberId}`;
    if (label.length > 63) {
      url.searchParams.set('__rs', `${profileId}:${memberId}`);
      return url.toString();
    }
    url.hostname = [label, ...rest].join('.');
    return url.toString();
  } catch {
    return null;
  }
}

const KIND_LABEL: Record<PlanStepKind, string> = {
  'add-replica': '新增副本',
  'remove-member': '下线副本',
  'set-weight': '调整权重',
  'isolate-db': '复制隔离数据库',
  'revert-db': '回切主库',
  dissolve: '关闭复制集',
};
const STEP_STATUS_META: Record<PlanStep['status'], { text: string; cls: string }> = {
  pending: { text: '待执行', cls: 'text-muted-foreground' },
  running: { text: '执行中', cls: 'text-[hsl(var(--warn-ink))]' },
  done: { text: '完成', cls: 'text-[hsl(var(--ok-ink))]' },
  error: { text: '失败', cls: 'text-destructive' },
  skipped: { text: '已跳过', cls: 'text-muted-foreground' },
  cancelled: { text: '已取消', cls: 'text-muted-foreground' },
  'rolled-back': { text: '已回滚', cls: 'text-info' },
};
const PLAN_STATUS_LABEL: Record<Plan['status'], string> = {
  running: '执行中',
  done: '全部完成',
  error: '有失败(已停止)',
  cancelled: '已取消',
  'rolled-back': '失败并已回滚',
};

function computeBranchIso(
  replicaSets: Record<string, ProfileReplicaSetView>,
  effectiveProfileIds: string[],
): BranchIso {
  const entries = Object.values(replicaSets);
  const isolated = entries.filter((rs) => rs.isolated);
  const cloning = entries.some((rs) =>
    rs.members.some((m) => m.status === 'provisioning' && m.statusMessage?.includes('第1步')),
  );
  const switching =
    isolated.length > 0 && entries.some((rs) => rs.members.some((m) => m.status === 'provisioning'));
  const allIsolated =
    effectiveProfileIds.length > 0 && effectiveProfileIds.every((pid) => Boolean(replicaSets[pid]?.isolated));
  let state: BranchIso['state'] = 'idle';
  if (cloning) state = 'cloning';
  else if (switching) state = 'switching';
  else if (isolated.length === 0) state = 'idle';
  else if (allIsolated) state = 'done';
  else state = 'partial';
  return {
    state,
    isolatedProfiles: isolated.map((rs) => rs.profileId),
    effectiveProfiles: effectiveProfileIds,
    dbNames: isolated.map((rs) => rs.isolated!.dbName),
  };
}

function readInitialReplicaMode(): ReplicaMode {
  if (typeof window === 'undefined') return 'container';
  const search = new URLSearchParams(window.location.search);
  const hashQueryIdx = window.location.hash.indexOf('?');
  const hashParams = hashQueryIdx >= 0 ? new URLSearchParams(window.location.hash.slice(hashQueryIdx)) : null;
  const raw = (hashParams?.get('mode') || search.get('mode') || '').toLowerCase();
  return raw === 'project' ? 'project' : 'container';
}

export function ReplicaSetPanel({
  branchId,
  previewUrl,
  services,
  infra,
  entries,
  onToast,
  onOpenRelations,
  onSelectService,
}: {
  branchId: string;
  previewUrl?: string;
  services?: Record<string, PanelServiceInfo>;
  infra?: PanelInfraInfo[];
  entries?: Array<{ name: string; url: string }>;
  onToast?: (message: string) => void;
  onOpenRelations?: () => void;
  onSelectService?: (profileId: string) => void;
}): JSX.Element {
  const [state, setState] = useState<
    { status: 'loading' } | { status: 'ok'; data: ReplicaSetsResponse } | { status: 'error'; message: string }
  >({ status: 'loading' });
  const [plans, setPlans] = useState<Plan[]>([]);
  const [draft, setDraft] = useState<DraftAction[]>([]);
  const [onFailure, setOnFailure] = useState<'stop' | 'rollback'>('stop');
  const [tab, setTab] = useState<ReplicaMode>(readInitialReplicaMode);
  const tabInitRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [loadTestFor, setLoadTestFor] = useState<string | null>(null);
  const [pickFor, setPickFor] = useState<string | null>(null);
  const draftSeq = useRef(0);

  const probe = useProbe(branchId, previewUrl, onToast);
  const audit = useIsolationAudit(branchId, onToast);

  const load = useCallback(
    async (silent = false): Promise<void> => {
      if (!silent) setState({ status: 'loading' });
      try {
        const [data, planRes] = await Promise.all([
          apiRequest<ReplicaSetsResponse>(`/api/branches/${encodeURIComponent(branchId)}/replica-sets`),
          apiRequest<{ plans: Plan[] }>(`/api/branches/${encodeURIComponent(branchId)}/replica-plans`).catch(() => ({
            plans: [],
          })),
        ]);
        setState({ status: 'ok', data });
        setPlans(planRes.plans || []);
        if (!tabInitRef.current) {
          tabInitRef.current = true;
          if (data.replicaMode === 'container' || data.replicaMode === 'project') setTab(data.replicaMode);
        }
      } catch (err) {
        setState({ status: 'error', message: err instanceof ApiError ? err.message : String(err) });
      }
    },
    [branchId],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const activePlan = plans.find((p) => p.status === 'running') || null;

  // 活跃计划 / provisioning：3s 轮询（结束即停，避免空转）
  useEffect(() => {
    if (state.status !== 'ok') return undefined;
    const busyNow =
      Boolean(activePlan) ||
      Object.values(state.data.replicaSets ?? {}).some((rs) => (rs.members ?? []).some((m) => m.status === 'provisioning'));
    if (!busyNow) return undefined;
    const t = setInterval(() => {
      void load(true);
    }, 3000);
    return () => clearInterval(t);
  }, [state, activePlan, load]);

  // 成员转 error 即 toast（失败不静默）
  const toastedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (state.status !== 'ok') return;
    for (const [pid, rs] of Object.entries(state.data.replicaSets ?? {})) {
      for (const m of rs.members ?? []) {
        const key = `${pid}:${m.id}:${m.statusMessage ?? ''}`;
        if (m.status === 'error' && !toastedRef.current.has(key)) {
          toastedRef.current.add(key);
          onToast?.(`${pid} 的副本 ${m.id} 失败：${m.statusMessage || '未知原因'}`);
        }
      }
    }
  }, [state, onToast]);

  const onAction = useCallback((label: string, steps: DraftStep[]) => {
    if (!steps.length) return;
    draftSeq.current += 1;
    setDraft((prev) => [...prev, { key: `a${draftSeq.current}`, label, steps }]);
  }, []);
  const onRemoveAction = useCallback((key: string) => {
    setDraft((prev) => prev.filter((a) => a.key !== key));
  }, []);
  const undoLast = useCallback(() => {
    setDraft((prev) => {
      if (!prev.length) return prev;
      onToast?.(`已撤销：${prev[prev.length - 1].label}`);
      return prev.slice(0, -1);
    });
  }, [onToast]);

  const call = useCallback(
    async (fn: () => Promise<unknown>, done?: string) => {
      setBusy(true);
      try {
        await fn();
        if (done) onToast?.(done);
        await load(true);
      } catch (err) {
        onToast?.(err instanceof ApiError ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [load, onToast],
  );

  const savePlan = useCallback(
    () =>
      call(async () => {
        await apiRequest(`/api/branches/${encodeURIComponent(branchId)}/replica-plans`, {
          method: 'POST',
          body: { onFailure, mode: tab, steps: draft.flatMap((a) => a.steps) },
        });
        setDraft([]);
      }, '变更计划已保存，开始按序执行'),
    [branchId, draft, onFailure, tab, call],
  );

  if (state.status === 'loading') {
    return <ContentLoading label="加载复制集与运行架构" variant="rows" />;
  }
  if (state.status === 'error') {
    return (
      <section className="cds-surface-raised cds-hairline px-5 py-8 text-sm">
        <p className="text-destructive">{state.message}</p>
        <Button type="button" size="sm" variant="outline" className="mt-3" onClick={() => void load()}>
          <RefreshCw />
          重试
        </Button>
      </section>
    );
  }

  const replicaSets = state.data.replicaSets ?? {};
  const candidates = state.data.candidates ?? {};
  const memberLimit = state.data.memberLimit ?? 5;
  const snapshots = state.data.snapshots ?? [];
  const profileIds = Array.from(
    new Set([...Object.keys(services ?? {}), ...Object.keys(replicaSets), ...Object.keys(candidates)]),
  ).sort();
  const graph: ServiceGraphView = state.data.graph ?? { nodes: [], edges: [], layers: [profileIds] };
  const dbIsolatable = state.data.dbIsolatable;
  const isolatableProfileIds = dbIsolatable
    ? profileIds.filter((p) => dbIsolatable[p]?.ok !== false)
    : profileIds;
  const planMaxSteps = state.data.planMaxSteps ?? REPLICA_PLAN_MAX_STEPS;
  const branchIso = computeBranchIso(replicaSets, isolatableProfileIds);
  const totalMembers = Object.values(replicaSets).reduce((s, rs) => s + (rs.enabled ? rs.members.length : 0), 0);
  const pinnedMode = state.data.replicaMode ?? null;
  const lockedOther = pinnedMode !== null && totalMembers > 0;
  const activeMode: ReplicaMode = lockedOther ? pinnedMode : tab;
  const viewingLocked = lockedOther && tab !== pinnedMode;

  const draftSteps: DraftStepEx[] = draft.flatMap((a) => a.steps.map((s) => ({ ...s, actionKey: a.key })));
  const isolateTargets = isolatableProfileIds.filter((p) => {
    const rs = replicaSets[p];
    return !rs?.isolated && !draftSteps.some((d) => d.profileId === p && d.kind === 'isolate-db');
  });
  const revertTargets = profileIds.filter(
    (p) => Boolean(replicaSets[p]?.isolated) && !draftSteps.some((d) => d.profileId === p && d.kind === 'revert-db'),
  );
  const wouldExceedPlanLimit = (addCount: number, what: string): boolean => {
    if (draftSteps.length + addCount <= planMaxSteps) return false;
    onToast?.(`无法加入${what}：超出单计划步数上限 ${planMaxSteps}`);
    return true;
  };
  const isolateAll = (): void => {
    if (isolateTargets.length === 0) {
      onToast?.('全部有状态服务已隔离或已有隔离草稿');
      return;
    }
    if (wouldExceedPlanLimit(isolateTargets.length, '统一战线隔离')) return;
    onAction(
      `复制隔离 · 统一战线（${isolateTargets.length} 服务切专用隔离库，可回切）`,
      isolateTargets.map((p) => ({ kind: 'isolate-db' as const, profileId: p })),
    );
    onToast?.(`统一战线隔离草稿已加入（覆盖 ${isolateTargets.length} 个服务）`);
  };
  const revertAll = (): void => {
    if (!revertTargets.length) return;
    if (wouldExceedPlanLimit(revertTargets.length, '统一回切')) return;
    onAction(
      `回切主库（${revertTargets.length} 服务，隔离库转快照保留）`,
      revertTargets.map((p) => ({ kind: 'revert-db' as const, profileId: p })),
    );
    onToast?.(`回切草稿已加入（${revertTargets.length} 个服务）`);
  };
  const draftIsoCount = draftSteps.filter((d) => d.kind === 'isolate-db').length;
  const draftIsoProfiles = new Set(draftSteps.filter((d) => d.kind === 'isolate-db').map((d) => d.profileId));
  const draftRevertCount = draftSteps.filter((d) => d.kind === 'revert-db').length;
  const removeIsoDrafts = (): void => {
    setDraft((prev) => prev.filter((a) => !a.steps.some((s) => s.kind === 'isolate-db')));
    onToast?.('已撤销复制隔离草稿');
  };

  const modeLabel = (m: ReplicaMode): string => (m === 'container' ? '容器级' : '项目级');
  const modeToggle = (
    <div className="inline-flex shrink-0 gap-0.5 rounded-md border border-[hsl(var(--hairline-strong))] p-0.5">
      {(['container', 'project'] as const).map((m) => (
        <button
          key={m}
          type="button"
          data-testid={`mode-${m}-btn`}
          aria-pressed={tab === m}
          onClick={() => setTab(m)}
          className={`inline-flex items-center gap-1 rounded-[5px] px-3 py-1 text-xs ${
            tab === m
              ? 'bg-primary font-semibold text-primary-foreground'
              : 'text-muted-foreground hover:bg-[hsl(var(--surface-sunken))]'
          }`}
          title={
            lockedOther && pinnedMode !== m
              ? `该分支已按${modeLabel(pinnedMode!)}管理，关闭全部复制集后可切换`
              : undefined
          }
        >
          {lockedOther && pinnedMode !== m ? <Lock className="h-3 w-3" /> : null}
          {modeLabel(m)}
        </button>
      ))}
    </div>
  );

  const execArea = (
    <span className="flex flex-wrap items-center gap-2">
      {totalMembers > 0 && !activePlan ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            const targets = profileIds.filter((p) => {
              const rs = replicaSets[p];
              return (
                rs?.enabled &&
                rs.members.length > 0 &&
                !draftSteps.some((d) => d.profileId === p && d.kind === 'dissolve')
              );
            });
            if (!targets.length) return;
            onAction(
              `一键还原（${targets.length} 容器关闭复制集，回普通模式）`,
              targets.map((p) => ({ kind: 'dissolve' as const, profileId: p })),
            );
            onToast?.('一键还原草稿已加入，点「保存执行」生效');
          }}
        >
          <Undo2 />
          一键还原
        </Button>
      ) : null}
      {draft.length > 0 && !activePlan ? (
        <>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            title={`撤销上一步：${draft[draft.length - 1]?.label ?? ''}`}
            onClick={undoLast}
          >
            <RotateCcw />
            撤销上一步
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            title="放弃本页累积的全部草稿，不执行任何操作"
            onClick={() => {
              setDraft([]);
              onToast?.('已放弃全部未保存的变更，未执行任何操作');
            }}
          >
            <X />
            放弃变更
          </Button>
        </>
      ) : null}
      {activePlan ? (
        <span className="inline-flex items-center gap-1.5 rounded-md border border-warn/60 bg-warn-soft px-3 py-1.5 text-xs font-semibold text-[hsl(var(--warn-ink))]">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          执行中 {activePlan.steps.filter((s) => s.status === 'done').length}/{activePlan.steps.length}
        </span>
      ) : draft.length > 0 ? (
        <Button
          type="button"
          size="sm"
          disabled={busy}
          title="保存并按序执行变更清单（草稿转正式）"
          onClick={() => void savePlan()}
        >
          <Play />
          保存执行（{draft.length} 项）
        </Button>
      ) : null}
    </span>
  );

  const runAuditRep = (pid?: string): void => {
    const rep = pid || branchIso.isolatedProfiles[0] || profileIds[0];
    if (rep) void audit.run(rep);
  };

  const stageProps: RuntimeStageProps = {
    branchId,
    previewUrl,
    entries: entries ?? [],
    services,
    infra: infra ?? [],
    replicaSets,
    candidates,
    memberLimit,
    planMaxSteps,
    draftActions: draft,
    draftSteps,
    onAction,
    onRemoveAction,
    onToast,
    profileIds,
    graph,
    branchIso,
    isolateTargets,
    revertTargets,
    isolateAll,
    revertAll,
    draftIsoCount,
    draftIsoProfiles,
    draftRevertCount,
    removeIsoDrafts,
    headerLeft: modeToggle,
    headerRight: execArea,
    onOpenLoadTest: (pid) => setLoadTestFor(pid ?? profileIds[0] ?? ''),
    onRunProbe: (pid) => void probe.runProbe(pid),
    onRunAudit: runAuditRep,
    onPickHistory: (pid) => setPickFor((cur) => (cur === pid ? null : pid)),
    pickingFor: pickFor,
    onOpenRelations,
    onSelectService,
  };

  const loadTestMembers = (profileId: string): LoadTestMemberOption[] => {
    const rows: LoadTestMemberOption[] = [
      {
        memberId: 'primary',
        label: '主实例',
        running: services?.[profileId]?.status === 'running',
      },
    ];
    for (const m of replicaSets[profileId]?.members ?? []) {
      rows.push({ memberId: m.id, label: m.label || m.id, running: m.status === 'running' });
    }
    return rows;
  };

  const pickRows = pickFor
    ? (candidates[pickFor] ?? []).filter(
        (row) =>
          !row.isCurrent &&
          !(replicaSets[pickFor]?.members ?? []).some((m) => m.versionId === row.versionId && m.status !== 'error'),
      )
    : [];

  return (
    <div className="grid gap-3.5" data-testid="replica-set-panel">
      {viewingLocked ? (
        <section className="cds-surface-raised cds-hairline px-5 py-4">
          <div className="flex flex-wrap items-center gap-3">
            {modeToggle}
            {execArea}
          </div>
          <div className="mt-6 flex flex-col items-center gap-3 pb-6 text-center">
            <span className="inline-flex h-12 w-12 items-center justify-center rounded-full border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground">
              <Lock className="h-5 w-5" />
            </span>
            <p className="text-sm font-semibold">{modeLabel(tab)}暂不可用 — 管理模式二选一</p>
            <p className="max-w-md text-xs leading-5 text-muted-foreground">
              该分支当前由「{modeLabel(pinnedMode!)}」管理（还有 {totalMembers} 个副本在运行）。为避免两种视角互相踩踏，同一时间只能启用一种。回到
              {modeLabel(pinnedMode!)}关闭全部复制集后，这里会自动解锁。
            </p>
            <Button type="button" size="sm" variant="outline" onClick={() => setTab(pinnedMode!)}>
              回到{modeLabel(pinnedMode!)}
            </Button>
          </div>
        </section>
      ) : activeMode === 'project' ? (
        <ResponsiveProjectStage {...stageProps} />
      ) : (
        <ContainerSpatialZoomStage {...stageProps} />
      )}

      {pickFor ? (
        <CanvasModal title={`${pickFor} · 选择历史版本作为副本`} onClose={() => setPickFor(null)}>
          {pickRows.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">
              没有可用的历史版本（需要至少一次可复用镜像快照）
            </p>
          ) : (
            <div className="grid gap-1.5">
              {pickRows.slice(0, 12).map((row) => (
                <button
                  key={row.versionId}
                  type="button"
                  onClick={() => {
                    const targetPid = pickFor;
                    setPickFor(null);
                    onAction(`${targetPid} · 新增历史版本副本 ${row.commitSha.slice(0, 7)}`, [
                      { kind: 'add-replica', profileId: targetPid, params: { versionId: row.versionId } },
                    ]);
                  }}
                  className="flex items-center gap-3 rounded-md border border-[hsl(var(--hairline))] bg-background px-3 py-2 text-left text-xs transition-colors hover:border-primary"
                >
                  <span className="font-mono font-semibold text-foreground">{row.commitSha.slice(0, 7)}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
                    {row.image}
                  </span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    {new Date(row.createdAt).toLocaleString()}
                  </span>
                </button>
              ))}
            </div>
          )}
        </CanvasModal>
      ) : null}

      <ProbeModal probe={probe} />
      <IsolationAuditModal audit={audit} />

      {loadTestFor !== null ? (
        <ReplicaLoadTestPanel
          branchId={branchId}
          profileIds={profileIds}
          defaultProfileId={loadTestFor || undefined}
          membersOf={loadTestMembers}
          onToast={onToast}
          onClose={() => setLoadTestFor(null)}
        />
      ) : null}

      <PlanBoard
        branchId={branchId}
        draft={draft}
        setDraft={setDraft}
        onFailure={onFailure}
        setOnFailure={setOnFailure}
        activePlan={activePlan}
        plans={plans}
        busy={busy}
        onSave={() => void savePlan()}
        onCall={call}
      />

      {snapshots.length > 0 ? (
        <section className="cds-surface-raised cds-hairline px-5 py-4">
          <div className="text-sm font-semibold">隔离库数据快照（{snapshots.length}）</div>
          <p className="mt-1 text-xs text-muted-foreground">回切或下线后隔离库保留在此处，手动删除才会真正清理。</p>
          <div className="mt-3 grid gap-2">
            {snapshots.map((s) => (
              <div
                key={s.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/50 px-3 py-2 text-xs"
              >
                <span className="min-w-0">
                  <span className="block font-mono font-semibold">{s.dbName}</span>
                  <span className="mt-0.5 block text-[11px] text-muted-foreground">
                    {s.engine} · 来源 {s.sourceDb}
                    {s.dedicatedContainer ? ' · 专用隔离实例' : ''} · {new Date(s.clonedAt).toLocaleString()}
                  </span>
                </span>
                <ConfirmAction
                  title="删除隔离库"
                  description={`将移除隔离库 ${s.dbName}（专用实例整容器删除），数据不可恢复。确认？`}
                  confirmLabel="删除"
                  trigger={
                    <Button type="button" size="sm" variant="ghost" disabled={busy}>
                      <Trash2 />
                      删除
                    </Button>
                  }
                  onConfirm={() =>
                    call(async () => {
                      await apiRequest(
                        `/api/branches/${encodeURIComponent(branchId)}/replica-db-snapshots/${encodeURIComponent(s.id)}`,
                        { method: 'DELETE' },
                      );
                    }, `隔离库 ${s.dbName} 已删除`)
                  }
                />
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

/* ── 变更清单（按用户操作聚合）+ 执行实况 + 执行记录 ── */
function PlanBoard({
  branchId,
  draft,
  setDraft,
  onFailure,
  setOnFailure,
  activePlan,
  plans,
  busy,
  onSave,
  onCall,
}: {
  branchId: string;
  draft: DraftAction[];
  setDraft: (next: DraftAction[] | ((prev: DraftAction[]) => DraftAction[])) => void;
  onFailure: 'stop' | 'rollback';
  setOnFailure: (v: 'stop' | 'rollback') => void;
  activePlan: Plan | null;
  plans: Plan[];
  busy: boolean;
  onSave: () => void;
  onCall: (fn: () => Promise<unknown>, done?: string) => Promise<void>;
}): JSX.Element {
  const [historyOpen, setHistoryOpen] = useState(false);
  const history = plans.filter((p) => p.status !== 'running');
  const move = (idx: number, dir: -1 | 1) =>
    setDraft((prev) => {
      const next = [...prev];
      const j = idx + dir;
      if (j < 0 || j >= next.length) return prev;
      [next[idx], next[j]] = [next[j], next[idx]];
      return next;
    });
  const api = (p: string) => `/api/branches/${encodeURIComponent(branchId)}/replica-plans${p}`;
  const movePending = (plan: Plan, stepId: string, dir: -1 | 1) => {
    const pending = plan.steps.filter((s) => s.status === 'pending').map((s) => s.id);
    const i = pending.indexOf(stepId);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= pending.length) return;
    [pending[i], pending[j]] = [pending[j], pending[i]];
    void onCall(async () => {
      await apiRequest(api(`/${encodeURIComponent(plan.id)}`), { method: 'PATCH', body: { order: pending } });
    });
  };
  const actionKinds = (a: DraftAction): string => {
    const kinds = Array.from(new Set(a.steps.map((s) => s.kind)));
    return kinds.length === 1 ? KIND_LABEL[kinds[0]] : '组合操作';
  };

  return (
    <section data-testid="plan-board" className="cds-surface-raised cds-hairline px-4 py-3.5 sm:px-5 sm:py-4">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="text-sm font-semibold">变更清单</span>
        <span className="text-[11px] text-muted-foreground">
          一次操作记为一条草稿（黄色 = 待保存预期）；点击「保存执行」后按序生效，执行中可调序 / 跳过 / 取消
        </span>
      </div>

      {activePlan ? (
        <div className="mt-3 grid gap-1.5">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[hsl(var(--warn-ink))]" />
            <b>执行中</b>
            <span className="text-muted-foreground">
              失败策略：{activePlan.onFailure === 'rollback' ? '停止并回滚' : '仅停止'}
            </span>
            <ConfirmAction
              scopeKey={`${branchId}:${activePlan.id}`}
              title="取消剩余步骤"
              description="当前执行中的步骤会跑完，其余待执行步骤取消。确认？"
              confirmLabel="取消剩余"
              trigger={
                <Button type="button" size="sm" variant="ghost" disabled={busy}>
                  <X />
                  取消剩余
                </Button>
              }
              onConfirm={() =>
                onCall(async () => {
                  await apiRequest(api(`/${encodeURIComponent(activePlan.id)}/cancel`), { method: 'POST' });
                }, '剩余步骤已取消')
              }
            />
          </div>
          {activePlan.steps.map((s) => (
            <StepLine
              key={s.id}
              step={s}
              controls={
                s.status === 'pending' ? (
                  <span className="flex items-center gap-0.5">
                    <button
                      type="button"
                      aria-label="上移待执行步骤"
                      className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:text-primary"
                      title="上移"
                      onClick={() => movePending(activePlan, s.id, -1)}
                    >
                      <ArrowUp className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label="下移待执行步骤"
                      className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:text-primary"
                      title="下移"
                      onClick={() => movePending(activePlan, s.id, 1)}
                    >
                      <ArrowDown className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label="跳过待执行步骤"
                      className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:text-destructive"
                      title="跳过"
                      onClick={() =>
                        void onCall(async () => {
                          await apiRequest(
                            api(`/${encodeURIComponent(activePlan.id)}/steps/${encodeURIComponent(s.id)}/skip`),
                            { method: 'POST' },
                          );
                        })
                      }
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </span>
                ) : undefined
              }
            />
          ))}
        </div>
      ) : draft.length > 0 ? (
        <div className="mt-3 grid gap-1.5">
          {draft.map((a, i) => (
            <div
              key={a.key}
              data-testid="plan-draft-item"
              className="flex items-center gap-2 rounded-md border border-dashed border-warn/60 bg-warn-soft/45 px-2.5 py-1.5 text-xs"
            >
              <span className="w-5 text-right font-mono text-[11px] text-muted-foreground">{i + 1}.</span>
              <span className="rounded border border-warn/60 px-1.5 text-[11px] font-semibold text-[hsl(var(--warn-ink))]">
                {actionKinds(a)}
              </span>
              <span className="min-w-0 flex-1 truncate">{a.label}</span>
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{a.steps.length} 步</span>
              <button
                type="button"
                aria-label="上移"
                className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:text-primary"
                onClick={() => move(i, -1)}
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label="下移"
                className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:text-primary"
                onClick={() => move(i, 1)}
              >
                <ArrowDown className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-label="移除该条草稿"
                className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:text-destructive"
                onClick={() => setDraft((prev) => prev.filter((x) => x.key !== a.key))}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" data-testid="save-plan-btn" disabled={busy} onClick={onSave}>
              <Play />
              保存执行（{draft.length} 项）
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setDraft([])}>
              放弃变更
            </Button>
            <label className="ml-1 flex items-center gap-1.5 text-xs text-muted-foreground">
              失败策略
              <select
                value={onFailure}
                onChange={(e) => setOnFailure(e.target.value as 'stop' | 'rollback')}
                className="h-7 rounded-md border border-[hsl(var(--hairline))] bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
              >
                <option value="stop">仅停止剩余步骤</option>
                <option value="rollback">停止并回滚已完成步骤</option>
              </select>
            </label>
          </div>
        </div>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">
          暂无待保存变更。在上方架构视图中点击任意服务的「+」或底部「复制隔离到此」即可加入草稿并实时预览预期形态。
        </p>
      )}

      {history.length > 0 ? (
        <div className="mt-3.5 border-t border-dashed border-[hsl(var(--hairline))] pt-3">
          <button
            type="button"
            className="flex items-center gap-1 text-xs font-semibold text-muted-foreground hover:text-foreground"
            onClick={() => setHistoryOpen(!historyOpen)}
          >
            {historyOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            执行记录（{history.length}）
          </button>
          {historyOpen ? (
            <div className="mt-2 grid gap-2">
              {history.map((p) => (
                <PlanRecord key={p.id} plan={p} />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function StepLine({ step, controls }: { step: PlanStep; controls?: JSX.Element }): JSX.Element {
  const meta = STEP_STATUS_META[step.status];
  return (
    <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/40 px-2.5 py-1.5 text-xs">
      <div className="flex items-center gap-2">
        {step.status === 'running' ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[hsl(var(--warn-ink))]" />
        ) : (
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              step.status === 'done'
                ? 'bg-ok'
                : step.status === 'error'
                  ? 'bg-destructive'
                  : step.status === 'rolled-back'
                    ? 'bg-info'
                    : 'bg-[hsl(var(--muted-foreground))]/50'
            }`}
          />
        )}
        <span className="rounded border border-[hsl(var(--hairline))] px-1.5 text-[11px] font-semibold">
          {KIND_LABEL[step.kind]}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
          {step.profileId}
          {step.params?.memberId ? ` · ${step.params.memberId}` : ''}
          {typeof step.params?.weight === 'number' ? ` · 权重 ${step.params.weight}` : ''}
        </span>
        <b className={`text-[11px] ${meta.cls}`}>{meta.text}</b>
        {controls}
      </div>
      {step.error ? <p className="mt-1 whitespace-pre-wrap break-all pl-5 text-[11px] text-destructive">{step.error}</p> : null}
    </div>
  );
}

function PlanRecord({ plan }: { plan: Plan }): JSX.Element {
  const [open, setOpen] = useState(false);
  const bad = plan.status === 'error' || plan.status === 'rolled-back';
  return (
    <div
      className={`rounded-md border px-3 py-2 text-xs ${
        bad ? 'border-destructive/40 bg-bad-soft/45' : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/40'
      }`}
    >
      <button type="button" className="flex w-full items-center gap-2 text-left" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
        <b className={bad ? 'text-destructive' : 'text-[hsl(var(--ok-ink))]'}>{PLAN_STATUS_LABEL[plan.status]}</b>
        <span className="text-muted-foreground">
          {plan.steps.length} 步 · {new Date(plan.createdAt).toLocaleString()}
        </span>
        {bad ? (
          <span className="min-w-0 flex-1 truncate text-destructive">{plan.steps.find((s) => s.error)?.error}</span>
        ) : null}
      </button>
      {open ? (
        <div className="mt-2 grid gap-1">
          {plan.steps.map((s) => (
            <StepLine key={s.id} step={s} />
          ))}
          {plan.rollbackLog?.length ? (
            <div className="mt-1 rounded-md border border-info/35 bg-info-soft/45 px-2.5 py-1.5 text-[11px]">
              <b className="text-info">回滚日志</b>
              {plan.rollbackLog.map((line, i) => (
                <p key={i} className="mt-0.5 text-muted-foreground">
                  {line}
                </p>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function CanvasModal({
  title,
  onClose,
  children,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  wide?: boolean;
}): JSX.Element {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return createPortal(
    <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        className="flex w-full flex-col overflow-hidden rounded-xl border border-[hsl(var(--hairline-strong))] bg-background shadow-2xl"
        style={{ maxWidth: wide ? 760 : 560, maxHeight: '82vh' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-[hsl(var(--hairline))] px-4 py-2.5">
          <b className="text-sm">{title}</b>
          <button
            type="button"
            aria-label="关闭弹窗"
            className="ml-auto inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:text-foreground"
            onClick={onClose}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 overflow-y-auto px-4 py-3" style={{ overscrollBehavior: 'contain' }}>
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

const PROBE_WHO_LABEL: Record<string, string> = { primary: '主实例', untagged: '未标记响应', error: '连接失败' };
const PROBE_SERIES_TOKENS = ['--badge-api', '--badge-web', '--badge-job'];
function probeWhoStroke(who: string, i: number): string {
  if (who === 'primary') return 'hsl(var(--ok))';
  if (who === 'untagged') return 'hsl(var(--muted-foreground))';
  if (who === 'error') return 'hsl(var(--bad))';
  return `hsl(var(${PROBE_SERIES_TOKENS[i % PROBE_SERIES_TOKENS.length]}))`;
}

function ProbeDashboard({ result }: { result: ProbeResult }): JSX.Element {
  const entries = Object.entries(result.tally).sort((x, y) => y[1] - x[1]);
  const circumference = 2 * Math.PI * 20;
  const nonOkTagged = result.hits.filter(
    (h) => h.servedBy !== 'untagged' && h.servedBy !== 'error' && (h.status < 200 || h.status >= 300),
  ).length;
  return (
    <div className="flex flex-wrap items-center gap-6 rounded-md border border-[hsl(var(--hairline))] bg-background px-4 py-3">
      <span className="text-xs text-muted-foreground">
        分流仪表盘
        <br />
        <span className="font-mono text-[11px]">
          {result.count} 请求 · 串流 · {result.path}
        </span>
      </span>
      {entries.map(([who, n], i) => {
        const pct = result.count > 0 ? n / result.count : 0;
        return (
          <span key={who} className="flex items-center gap-2.5">
            <svg width="52" height="52">
              <circle cx="26" cy="26" r="20" fill="none" stroke="hsl(var(--hairline))" strokeWidth="6" />
              <circle
                cx="26"
                cy="26"
                r="20"
                fill="none"
                stroke={probeWhoStroke(who, i)}
                strokeWidth="6"
                strokeDasharray={circumference}
                strokeDashoffset={circumference * (1 - pct)}
                strokeLinecap="round"
                transform="rotate(-90 26 26)"
              />
              <text x="26" y="30" textAnchor="middle" fontSize="12" fontWeight="700" fill="currentColor">
                {Math.round(pct * 100)}%
              </text>
            </svg>
            <span className="text-xs">
              <b className="block">{PROBE_WHO_LABEL[who] ?? who}</b>
              <span className="font-mono text-[11px] text-muted-foreground">
                {n} / {result.count} 次
              </span>
            </span>
          </span>
        );
      })}
      {nonOkTagged > 0 ? (
        <span className="basis-full text-[11px] text-muted-foreground">
          {nonOkTagged} 个请求返回非 2xx（业务路由无此路径）——落点以 X-CDS-Replica 响应头为准，分流统计不受影响。
        </span>
      ) : null}
    </div>
  );
}

function useProbe(branchId: string, previewUrl: string | undefined, onToast?: (m: string) => void) {
  const [probeFor, setProbeFor] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [probeRes, setProbeRes] = useState<ProbeResult | null>(null);
  const probing = useRef(false);
  const runProbe = async (profileId: string): Promise<void> => {
    if (probing.current) return;
    if (!previewUrl) {
      onToast?.('该分支还没有预览入口，无法实测');
      return;
    }
    probing.current = true;
    setProbeFor(profileId);
    setLog([`分流实测 ${profileId} — 串流模式：每个请求等上一个响应返回才发出——`]);
    setProbeRes(null);
    try {
      const res = await apiRequest<ProbeResult>(
        `/api/branches/${encodeURIComponent(branchId)}/replica-sets/${encodeURIComponent(profileId)}/probe`,
        {
          method: 'POST',
          body: { host: new URL(previewUrl).hostname, count: 12 },
        },
      );
      for (let i = 0; i < res.hits.length; i += 1) {
        const hit = res.hits[i];
        const missed = hit.servedBy === 'untagged' || hit.servedBy === 'error';
        const line = missed
          ? `#${String(hit.seq).padStart(2, '0')} 入口 → ${hit.servedBy === 'error' ? '连接失败' : '未命中复制集路由'}  HTTP ${hit.status}`
          : `#${String(hit.seq).padStart(2, '0')} 入口 → ${hit.servedBy === 'primary' ? '主实例' : hit.servedBy}  X-CDS-Replica: ${hit.servedBy}  HTTP ${hit.status}${hit.status >= 200 && hit.status < 300 ? ' OK' : ' · 业务路由响应，落点已验证'}`;
        setLog((prev) => [...prev, line]);
        await new Promise((r) => setTimeout(r, 80));
      }
      setProbeRes(res);
    } catch (err) {
      onToast?.(err instanceof ApiError ? err.message : String(err));
    }
    probing.current = false;
  };
  const close = (): void => {
    if (!probing.current) {
      setProbeFor(null);
      setLog([]);
      setProbeRes(null);
    }
  };
  return { probeFor, log, probeRes, probing, runProbe, close };
}

function ProbeModal({ probe }: { probe: ReturnType<typeof useProbe> }): JSX.Element | null {
  if (!probe.probeFor) return null;
  return (
    <CanvasModal wide title={`分流实测 · ${probe.probeFor}`} onClose={probe.close}>
      <div
        className="max-h-52 overflow-y-auto rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-2 font-mono text-[11px] text-muted-foreground"
        style={{ overscrollBehavior: 'contain' }}
      >
        {probe.log.map((line, i) => (
          <div key={i}>{line}</div>
        ))}
        {probe.probing.current ? (
          <div className="mt-1 flex items-center gap-1.5">
            <Loader2 className="h-3 w-3 animate-spin text-[hsl(var(--warn-ink))]" />
            请求进行中…
          </div>
        ) : null}
      </div>
      {probe.probeRes ? (
        <div className="mt-3">
          <ProbeDashboard result={probe.probeRes} />
        </div>
      ) : null}
      {probe.probeRes ? (
        <div className="mt-3 flex justify-end">
          <Button type="button" size="sm" variant="outline" onClick={probe.close}>
            关闭
          </Button>
        </div>
      ) : null}
    </CanvasModal>
  );
}

interface AuditCheck {
  id: string;
  group: string;
  title: string;
  verdict: 'pass' | 'fail' | 'skip' | 'boundary' | 'info';
  evidence: string;
}
interface AuditReport {
  branchId: string;
  profileId: string;
  overall: 'effective' | 'broken' | 'not-isolated';
  checks: AuditCheck[];
  ranAt: string;
}

const AUDIT_VERDICT_STYLE: Record<AuditCheck['verdict'], string> = {
  pass: 'border-ok/50 bg-ok-soft text-[hsl(var(--ok-ink))]',
  fail: 'border-bad/60 bg-bad-soft text-destructive',
  boundary: 'border-warn/60 bg-warn-soft text-[hsl(var(--warn-ink))]',
  skip: 'border-[hsl(var(--hairline))] bg-muted/40 text-muted-foreground',
  info: 'border-info/45 bg-info-soft text-info',
};
const AUDIT_VERDICT_LABEL: Record<AuditCheck['verdict'], string> = {
  pass: '通过',
  fail: '失效',
  boundary: '已知边界',
  skip: '不适用',
  info: '观测',
};

function useIsolationAudit(branchId: string, onToast?: (m: string) => void) {
  const [auditFor, setAuditFor] = useState<string | null>(null);
  const [report, setReport] = useState<AuditReport | null>(null);
  const running = useRef(false);
  const run = async (profileId: string): Promise<void> => {
    if (running.current) return;
    running.current = true;
    setAuditFor(profileId);
    setReport(null);
    try {
      const res = await apiRequest<{ report: AuditReport }>(
        `/api/branches/${encodeURIComponent(branchId)}/replica-sets/${encodeURIComponent(profileId)}/isolation-audit`,
        { method: 'POST', body: {} },
      );
      setReport(res.report);
    } catch (err) {
      onToast?.(err instanceof ApiError ? err.message : String(err));
      setAuditFor(null);
    }
    running.current = false;
  };
  const close = (): void => {
    if (!running.current) {
      setAuditFor(null);
      setReport(null);
    }
  };
  return { auditFor, report, running, run, close };
}

function IsolationAuditModal({ audit }: { audit: ReturnType<typeof useIsolationAudit> }): JSX.Element | null {
  if (!audit.auditFor) return null;
  const r = audit.report;
  const groups = r ? [...new Set(r.checks.map((c) => c.group))] : [];
  return (
    <CanvasModal wide title={`隔离审计（MECE 实测）· ${audit.auditFor}`} onClose={audit.close}>
      {!r ? (
        <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin text-[hsl(var(--warn-ink))]" />
          正在实测：逐容器核对真实连接配置、专用实例活性与双向金丝雀写入验证…
        </div>
      ) : (
        <div className="space-y-3 text-xs">
          <div
            className={`rounded-md border px-3 py-2 text-xs font-semibold ${
              r.overall === 'effective'
                ? AUDIT_VERDICT_STYLE.pass
                : r.overall === 'broken'
                  ? AUDIT_VERDICT_STYLE.fail
                  : AUDIT_VERDICT_STYLE.info
            }`}
          >
            {r.overall === 'effective'
              ? '隔离有效：核心检查全部实测通过（配置面 + 实例面 + 双向数据面）'
              : r.overall === 'broken'
                ? '隔离失效：存在未通过的核心检查，见下方高亮项'
                : '该服务当前未启用复制隔离——以下为逐容器真实连接观测'}
          </div>
          {groups.map((g) => (
            <div key={g}>
              <div className="mb-1 text-xs font-semibold text-muted-foreground">{g}</div>
              <div className="space-y-1.5">
                {r.checks
                  .filter((c) => c.group === g)
                  .map((c) => (
                    <div key={c.id} className="rounded-md border border-[hsl(var(--hairline))] px-2.5 py-2">
                      <div className="flex items-center gap-2">
                        <span
                          className={`shrink-0 rounded border px-1.5 py-0.5 text-[11px] font-semibold ${
                            AUDIT_VERDICT_STYLE[c.verdict]
                          }`}
                        >
                          {AUDIT_VERDICT_LABEL[c.verdict]}
                        </span>
                        <span className="text-xs font-medium text-foreground">{c.title}</span>
                        <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground">{c.id}</span>
                      </div>
                      <div className="mt-1 break-all font-mono text-[11px] leading-relaxed text-muted-foreground">
                        {c.evidence}
                      </div>
                    </div>
                  ))}
              </div>
            </div>
          ))}
          <div className="flex justify-end">
            <Button type="button" size="sm" variant="outline" onClick={audit.close}>
              关闭
            </Button>
          </div>
        </div>
      )}
    </CanvasModal>
  );
}
