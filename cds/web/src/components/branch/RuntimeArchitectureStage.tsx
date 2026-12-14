/* RuntimeArchitectureStage — 分支运行分流与数据库隔离操作台（与「总览 -> 关系」视觉同源 · 无飞线版）：
 *   1. 明确职责边界：「总览 -> 关系」专管只读调用拓扑与配置体检；「运行」专管多版本灰度副本、流量权重分流、压测与统一战线数据库隔离，右上角一键跳转完整调用关系图，不再重复绘制穿卡蜘蛛网飞线或缩放画布。
 *   2. 视觉家族同源：主域名与带前缀分流的站点采用与 RelationFlowStrip 完全一致的点阵凹陷底 + 左竖线缩进树（整行铺开，长服务名零截断，有副本时行内展开权重条）；独立子域、后台 Worker（按服务端 JOB 角色自动归拢）与内网服务采用自适应宽卡分组网格，彻底消除单卡套娃虚线框。
 *   3. 基础设施按引用与项目共享诚实呈现：存在显式连线时默认聚焦已引用存储并标注「被 xxx 使用」、折叠临时无关实例；未检出单容器显式变量连线（如通过项目公共环境变量注入）时默认展示项目共享存储并如实标注运行态，不再误显为空。 */
import { useMemo, useState } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  ExternalLink,
  GitFork,
  Layers,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmAction } from '@/components/ui/confirm-action';
import { buildProjectGroups, newProjectGroupId, replicaSharePct } from '@/lib/replicaGroups';
import type {
  BranchIso,
  DraftAction,
  DraftStep,
  DraftStepEx,
  GraphNodeView,
  GraphSiteView,
  PanelInfraInfo,
  PanelServiceInfo,
  ProfileReplicaSetView,
  ReplicaCandidateView,
  ReplicaMemberView,
  ServiceGraphView,
  ServiceRoleView,
} from './ReplicaSetPanel';
import { memberDirectUrl } from './ReplicaSetPanel';

export interface RuntimeStageProps {
  branchId: string;
  previewUrl?: string;
  entries: Array<{ name: string; url: string }>;
  services?: Record<string, PanelServiceInfo>;
  infra: PanelInfraInfo[];
  replicaSets: Record<string, ProfileReplicaSetView>;
  candidates: Record<string, ReplicaCandidateView[]>;
  memberLimit: number;
  planMaxSteps: number;
  draftActions: DraftAction[];
  draftSteps: DraftStepEx[];
  onAction: (label: string, steps: DraftStep[]) => void;
  onRemoveAction: (key: string) => void;
  onToast?: (m: string) => void;
  profileIds: string[];
  graph: ServiceGraphView;
  branchIso: BranchIso;
  isolateTargets: string[];
  revertTargets: string[];
  isolateAll: () => void;
  revertAll: () => void;
  draftIsoCount: number;
  draftIsoProfiles: Set<string>;
  draftRevertCount: number;
  removeIsoDrafts: () => void;
  headerLeft: JSX.Element;
  headerRight: JSX.Element;
  onOpenLoadTest: (profileId?: string) => void;
  onRunProbe: (profileId: string) => void;
  onRunAudit: (profileId?: string) => void;
  onPickHistory: (profileId: string) => void;
  pickingFor: string | null;
  onOpenRelations?: () => void;
}

const ROLE_BADGE: Record<ServiceRoleView, string> = { web: 'WEB', api: 'API', worker: 'JOB' };
const ROLE_TOKEN: Record<ServiceRoleView, string> = { web: '--badge-web', api: '--badge-api', worker: '--badge-job' };
const tone = (token: string, alpha?: number): string =>
  alpha === undefined ? `hsl(var(${token}))` : `hsl(var(${token}) / ${alpha})`;

const DOT_LANE_STYLE = {
  backgroundImage: 'radial-gradient(hsl(var(--hairline)) 1px, transparent 1px)',
  backgroundSize: '1.625rem 1.625rem',
} as const;

function roleTitle(node: GraphNodeView | undefined): string {
  if (!node?.role) return '角色未声明（服务端未返回，按默认展示）';
  const base = `${ROLE_BADGE[node.role]} · ${node.roleReason || ''}`.trim();
  return node.roleSource === 'declared' ? base : `${base}（推断，可在 compose 用 cds.role 声明覆盖）`;
}

export function resolvePendingWeight(
  draftSteps: DraftStepEx[],
  profileId: string,
  memberId: string,
  savedWeight: number,
): { weight: number; pending: boolean } {
  let latest: number | undefined;
  for (const step of draftSteps) {
    if (
      step.profileId === profileId &&
      step.kind === 'set-weight' &&
      step.params?.memberId === memberId &&
      typeof step.params?.weight === 'number'
    ) {
      latest = step.params.weight;
    }
  }
  return latest !== undefined ? { weight: latest, pending: true } : { weight: savedWeight, pending: false };
}

export function isProjectGroupDraftAction(action: DraftAction): boolean {
  return action.steps.some((s) => s.kind === 'add-replica' && Boolean(s.params?.projectGroupId));
}

/* ── 拓扑语义与树状/分组网格解析（纯函数，保证每个 profileId 唯一落位且零遗漏） ── */
export interface SiteGroup {
  id: string;
  kind: 'main' | 'subdomain';
  subdomain?: string;
  title: string;
  subtitle: string;
  shell?: string;
  shellInferred?: boolean;
  members: Array<{ id: string; prefixes: string[]; viaConvention: boolean }>;
}

export interface GroupedServiceItem {
  id: string;
  routeLabel: string;
  inferred?: boolean;
}

export interface ParsedTopology {
  entryHost: string;
  nodeById: Map<string, GraphNodeView>;
  siteGroups: SiteGroup[];
  /** 主域名站点及带前缀成员的复合子域站点（按图 1 左竖线缩进树展示） */
  stackedSites: SiteGroup[];
  /** 单服务独立子域（合并进单层「独立子域」网格，消除套娃虚线框） */
  subsiteServices: GroupedServiceItem[];
  /** 后台 Worker 任务组（服务端 role === 'worker' 且 >=2 个或带子域时独立归拢） */
  workerServices: GroupedServiceItem[];
  /** 原始未挂站点的内网服务 ID 列表 */
  internalServices: string[];
  /** 归入「内网与后台服务」网格的展示项 */
  internalServiceItems: GroupedServiceItem[];
  svcEdges: Array<{ from: string; to: string; envKeys: string[]; dependsOn: boolean }>;
  prefixEdges: Array<{ from: string; to: string; prefixes: string[]; viaConvention: boolean }>;
  infraEdges: Array<{ from: string; to: string; envKeys: string[] }>;
  referencedInfra: PanelInfraInfo[];
  unreferencedInfra: PanelInfraInfo[];
  infraUsedBy: Map<string, string[]>;
  mainDbId: string | null;
  isolatableDbIds: Set<string>;
  isoMirrorInfra: PanelInfraInfo[];
  conflictsOf: (pid: string) => string[];
  neighborsOf: (id: string) => Set<string>;
}

export function parseTopology(
  profileIds: string[],
  graph: ServiceGraphView,
  infra: PanelInfraInfo[],
  previewUrl?: string,
): ParsedTopology {
  let entryHost = '预览入口未就绪';
  if (previewUrl) {
    try {
      entryHost = new URL(previewUrl).hostname;
    } catch {
      entryHost = previewUrl;
    }
  }
  const stripSvc = (s: string) => s.replace(/^service:/, '');
  const stripInfra = (s: string) => s.replace(/^infra:/, '');

  const nodeById = new Map<string, GraphNodeView>(
    graph.nodes
      .filter((n) => n.kind === 'service')
      .map((n) => [n.rawId ?? stripSvc(n.id), n]),
  );

  const orderedSites = [...(graph.sites ?? [])]
    .filter((site) => (site.shellId ? profileIds.includes(site.shellId) : site.members.some((m) => profileIds.includes(m.id))))
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'main' ? -1 : 1));

  const placed = new Set<string>();
  const siteGroups: SiteGroup[] = orderedSites
    .map((site: GraphSiteView) => {
      const shell =
        site.shellId && profileIds.includes(site.shellId) && !placed.has(site.shellId) ? site.shellId : undefined;
      if (shell) placed.add(shell);
      const members = site.members
        .filter((m) => profileIds.includes(m.id) && !placed.has(m.id))
        .map((m) => {
          placed.add(m.id);
          return { id: m.id, prefixes: m.prefixes ?? [], viaConvention: Boolean(m.viaConvention) };
        });
      const title =
        site.kind === 'main'
          ? entryHost !== '预览入口未就绪'
            ? `主域名 · ${entryHost}`
            : '主域名站点'
          : `子域 · ${site.subdomain}`;
      const subtitle =
        site.kind === 'main'
          ? site.shellSource === 'convention'
            ? '壳按名兜底承接 /，其余按前缀分流'
            : '壳承接 /，其余按前缀分流'
          : members.length > 0
            ? '独立子域 · 子域下按前缀分流'
            : '独立子域';
      return {
        id: site.id,
        kind: site.kind,
        subdomain: site.subdomain,
        title,
        subtitle,
        shell,
        shellInferred: site.kind === 'main' && site.shellSource === 'convention',
        members,
      };
    })
    .filter((g) => g.shell || g.members.length > 0);

  const isSimpleSubdomain = (g: SiteGroup): boolean =>
    g.kind === 'subdomain' && Boolean(g.shell) && g.members.length === 0;

  const stackedSites = siteGroups.filter((g) => !isSimpleSubdomain(g));
  const simpleSubGroups = siteGroups.filter(isSimpleSubdomain);

  const rawSvcEdges = graph.edges
    .filter((e) => e.from.startsWith('service:') && (e.to.startsWith('service:') || profileIds.includes(e.to)))
    .map((e) => ({
      from: stripSvc(e.from),
      to: stripSvc(e.to),
      envKeys: e.envKeys ?? [],
      dependsOn: Boolean(e.dependsOn),
    }))
    .filter((e) => profileIds.includes(e.from) && profileIds.includes(e.to));

  const internalServices = profileIds.filter((id) => !placed.has(id));

  const isWorkerRole = (pid: string): boolean => nodeById.get(pid)?.role === 'worker';
  const subWorkers: GroupedServiceItem[] = simpleSubGroups
    .filter((g) => isWorkerRole(g.shell!))
    .map((g) => ({ id: g.shell!, routeLabel: g.subdomain ? `子域 ${g.subdomain}` : '独立子域' }));
  const internalWorkers: GroupedServiceItem[] = internalServices
    .filter((pid) => isWorkerRole(pid))
    .map((pid) => {
      const sub = nodeById.get(pid)?.subdomain;
      return { id: pid, routeLabel: sub ? `子域 ${sub}` : '内网 · 不对外' };
    });
  const totalWorkerItems = [...subWorkers, ...internalWorkers];
  const splitWorkerBand = totalWorkerItems.length >= 2 || subWorkers.length > 0;

  const subsiteServices: GroupedServiceItem[] = simpleSubGroups
    .filter((g) => !(splitWorkerBand && isWorkerRole(g.shell!)))
    .map((g) => ({ id: g.shell!, routeLabel: g.subdomain ? `子域 ${g.subdomain}` : '独立子域' }));

  const workerServices: GroupedServiceItem[] = splitWorkerBand ? totalWorkerItems : [];

  const internalServiceItems: GroupedServiceItem[] = internalServices
    .filter((pid) => !(splitWorkerBand && isWorkerRole(pid)))
    .map((pid) => {
      const sub = nodeById.get(pid)?.subdomain;
      return { id: pid, routeLabel: sub ? `子域 ${sub}` : '内网 · 不对外' };
    });

  const prefixEdges = siteGroups.flatMap((g) =>
    g.shell
      ? g.members.map((m) => ({
          from: g.shell!,
          to: m.id,
          prefixes: m.prefixes,
          viaConvention: m.viaConvention,
        }))
      : [],
  );

  const dbInfra = infra.filter((s) => /mongo|mysql|mariadb|postgres|redis/i.test(s.dockerImage || s.id));
  const isPrimaryDbEngine = (s: PanelInfraInfo) => /mongo|mysql|mariadb|postgres/i.test(s.dockerImage || s.id);
  const infraIdSet = new Set(dbInfra.map((s) => s.id));
  const infraEdges = graph.edges
    .map((e) => ({ from: stripSvc(e.from), to: stripInfra(e.to), envKeys: e.envKeys ?? [] }))
    .filter((e) => profileIds.includes(e.from) && infraIdSet.has(e.to));

  const infraUsedBy = new Map<string, string[]>();
  for (const ie of infraEdges) {
    const list = infraUsedBy.get(ie.to) ?? [];
    if (!list.includes(ie.from)) list.push(ie.from);
    infraUsedBy.set(ie.to, list);
  }

  const referencedIds = new Set(infraEdges.map((e) => e.to));
  const referencedInfra = dbInfra.filter((s) => referencedIds.has(s.id));
  const unreferencedInfra = dbInfra.filter((s) => !referencedIds.has(s.id));
  const referencedPrimaryDbs = referencedInfra.filter(isPrimaryDbEngine);
  const primaryDb = referencedPrimaryDbs[0] ?? null;
  const isolatableDbIds = new Set(referencedPrimaryDbs.map((s) => s.id));
  const isoMirrorInfra: PanelInfraInfo[] = referencedPrimaryDbs;

  const conflictsOf = (pid: string): string[] =>
    orderedSites.flatMap((site) => site.conflicts.filter((c) => c.ids.includes(pid)).map((c) => c.prefix));

  const neighborsOf = (target: string): Set<string> => {
    const related = new Set<string>([target]);
    if (target === 'entry') {
      for (const g of siteGroups) {
        if (g.shell) related.add(g.shell);
        for (const m of g.members) related.add(m.id);
      }
      return related;
    }
    for (const g of siteGroups) {
      if (g.shell === target || g.members.some((m) => m.id === target)) related.add('entry');
    }
    for (const pe of prefixEdges) {
      if (pe.from === target) related.add(pe.to);
      if (pe.to === target) related.add(pe.from);
    }
    for (const se of rawSvcEdges) {
      if (se.from === target) related.add(se.to);
      if (se.to === target) related.add(se.from);
    }
    for (const ie of infraEdges) {
      if (ie.from === target) related.add(`infra:${ie.to}`);
      if (`infra:${ie.to}` === target) related.add(ie.from);
    }
    return related;
  };

  return {
    entryHost,
    nodeById,
    siteGroups,
    stackedSites,
    subsiteServices,
    workerServices,
    internalServices,
    internalServiceItems,
    svcEdges: rawSvcEdges,
    prefixEdges,
    infraEdges,
    referencedInfra,
    unreferencedInfra,
    infraUsedBy,
    mainDbId: primaryDb?.id ?? null,
    isolatableDbIds,
    isoMirrorInfra,
    conflictsOf,
    neighborsOf,
  };
}

/* ── 共用基础控件（纯 rem 尺寸 + 双主题语义 token，适配 80% / 85% / 100% 全站尺度） ── */
function LaneHead({
  title,
  note,
  rightSlot,
}: {
  title: string;
  note?: string;
  rightSlot?: React.ReactNode;
}): JSX.Element {
  const [head, ...rest] = title.split(' · ');
  return (
    <div className="mb-2.5 flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
      <span className="min-w-0 truncate font-semibold text-foreground" title={title}>
        {head}
        {rest.length > 0 ? (
          <>
            {' · '}
            <span className={rest[0].includes('.') ? 'font-mono font-medium text-muted-foreground' : 'font-normal text-muted-foreground'}>
              {rest.join(' · ')}
            </span>
          </>
        ) : null}
      </span>
      <div className="flex items-center gap-2">
        {note ? <span className="hidden sm:inline">{note}</span> : null}
        {rightSlot}
      </div>
    </div>
  );
}

function WeightInput({
  value,
  onChange,
  onCommit,
  onCancel,
}: {
  value: string;
  onChange: (v: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}): JSX.Element {
  return (
    <input
      autoFocus
      type="number"
      min={0}
      max={100}
      value={value}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onCommit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onCommit();
        if (e.key === 'Escape') onCancel();
      }}
      aria-label="实例分流权重"
      className="h-6 w-14 shrink-0 rounded border border-primary bg-background px-1.5 text-center font-mono text-xs text-foreground outline-none"
    />
  );
}

function ReplicaRow({
  dotToken,
  mono,
  sub,
  weight,
  weightPending,
  onWeightClick,
  weightInput,
  actions,
  danger,
  boot,
  ghost,
  dim,
}: {
  dotToken: string;
  mono: string;
  sub?: string;
  weight?: string;
  weightPending?: boolean;
  onWeightClick?: () => void;
  weightInput?: JSX.Element;
  actions?: JSX.Element;
  danger?: boolean;
  boot?: boolean;
  ghost?: boolean;
  dim?: boolean;
}): JSX.Element {
  return (
    <div
      className={`flex min-h-[1.875rem] items-center gap-2 border-t border-[hsl(var(--hairline))] px-3 py-1 text-xs ${
        danger ? 'bg-bad-soft text-destructive' : ghost ? 'bg-warn-soft text-[hsl(var(--warn-ink))]' : 'bg-[hsl(var(--surface-sunken))]/35'
      } ${dim ? 'opacity-55' : ''}`}
    >
      {boot ? (
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[hsl(var(--warn-ink))]" />
      ) : (
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ background: danger ? 'hsl(var(--bad))' : ghost ? 'hsl(var(--warn))' : tone(dotToken) }}
        />
      )}
      <span className="min-w-0 flex-1 truncate font-mono" title={sub ? `${mono} · ${sub}` : mono}>
        {mono}
        {sub ? <span className="ml-1.5 font-sans text-muted-foreground">{sub}</span> : null}
      </span>
      {weightInput}
      {weight !== undefined && !weightInput ? (
        <button
          type="button"
          disabled={!onWeightClick}
          onClick={(e) => {
            e.stopPropagation();
            onWeightClick?.();
          }}
          title={
            weightPending
              ? '待保存分流权重预览（点击继续调整）'
              : onWeightClick
                ? '点击调整分流权重（进变更清单）'
                : undefined
          }
          className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-xs font-semibold ${
            weightPending
              ? 'border-warn/65 bg-warn-soft text-[hsl(var(--warn-ink))]'
              : 'border-info/50 bg-info-soft text-info'
          } ${onWeightClick ? 'cursor-pointer hover:border-primary' : ''}`}
        >
          {weight}
        </button>
      ) : null}
      {actions}
    </div>
  );
}

export type FocusRelation = 'none' | 'self' | 'upstream' | 'downstream' | 'dim';

export function computeFocusRelation(
  topo: ParsedTopology,
  selected: string | null,
  key: string,
): FocusRelation {
  if (!selected) return 'none';
  if (key === selected) return 'self';
  const related = topo.neighborsOf(selected);
  if (selected === 'entry') {
    return related.has(key) ? 'downstream' : 'dim';
  }
  if (!selected.startsWith('infra:')) {
    if (
      topo.prefixEdges.some((e) => e.from === selected && e.to === key) ||
      topo.svcEdges.some((e) => e.from === selected && e.to === key) ||
      topo.infraEdges.some((e) => e.from === selected && `infra:${e.to}` === key)
    ) {
      return 'downstream';
    }
    if (
      topo.prefixEdges.some((e) => e.to === selected && e.from === key) ||
      topo.svcEdges.some((e) => e.to === selected && e.from === key) ||
      (key === 'entry' && related.has('entry'))
    ) {
      return 'upstream';
    }
    return 'dim';
  }
  if (related.has(key)) return 'upstream';
  return 'dim';
}

function ServiceRuntimeCard({
  pid,
  node,
  hostPort,
  serviceStatus,
  rs,
  candidates,
  memberLimit,
  previewUrl,
  conflicts,
  draftSteps,
  relation,
  picking,
  routeTag,
  routeInferred,
  onSelect,
  onAction,
  onRemoveAction,
  onPickHistory,
  onRunProbe,
}: {
  pid: string;
  node: GraphNodeView | undefined;
  hostPort?: number;
  serviceStatus?: string;
  rs: ProfileReplicaSetView | undefined;
  candidates: ReplicaCandidateView[];
  memberLimit: number;
  previewUrl?: string;
  conflicts: string[];
  draftSteps: DraftStepEx[];
  relation: FocusRelation;
  picking: boolean;
  routeTag?: string;
  routeInferred?: boolean;
  onSelect: () => void;
  onAction: (label: string, steps: DraftStep[]) => void;
  onRemoveAction: (key: string) => void;
  onPickHistory: () => void;
  onRunProbe: () => void;
}): JSX.Element {
  const [weightFor, setWeightFor] = useState<string | null>(null);
  const [weightDraft, setWeightDraft] = useState('');

  // 角色严格取自服务端 service-graph SSOT（禁止前端按服务名正则猜测）
  const role: ServiceRoleView = node?.role ?? 'api';
  const roleInferred = !node?.role || node.roleSource !== 'declared';
  const badgeToken = ROLE_TOKEN[role];
  const members = rs?.enabled ? rs.members : [];
  const draftAdds = draftSteps.filter((d) => d.profileId === pid && d.kind === 'add-replica');
  const draftRemovals = new Set(
    draftSteps
      .filter((d) => d.profileId === pid && d.kind === 'remove-member')
      .map((d) => d.params?.memberId ?? ''),
  );

  const runningMembers = members.filter((m) => m.status === 'running');
  const primaryWeightState = resolvePendingWeight(draftSteps, pid, 'primary', rs?.primaryWeight ?? 100);
  const memberWeightStates = new Map(
    members.map((m) => [m.id, resolvePendingWeight(draftSteps, pid, m.id, m.weight)]),
  );
  const tw =
    primaryWeightState.weight +
    runningMembers.reduce((s, m) => s + (memberWeightStates.get(m.id)?.weight ?? m.weight), 0);

  const primaryFailed = serviceStatus === 'error' || rs?.primaryReachable === false;
  const primaryStarting =
    serviceStatus === 'building' || serviceStatus === 'starting' || serviceStatus === 'restarting';
  const primaryStopped =
    serviceStatus === 'stopped' || serviceStatus === 'idle' || serviceStatus === 'stopping';
  const hasBadMember =
    primaryFailed || members.some((m) => m.status === 'error' || (m.status === 'running' && m.reachable === false));
  const canAdd = members.length + draftAdds.length < memberLimit;
  const hasCurrent = candidates.some((c) => c.isCurrent);
  const hasHistorical = candidates.some(
    (c) => !c.isCurrent && !members.some((m) => m.versionId === c.versionId && m.status !== 'error'),
  );

  const commitWeight = (targetId: string) => {
    const v = Math.max(0, Math.min(100, Math.round(Number(weightDraft))));
    setWeightFor(null);
    if (!Number.isFinite(v)) return;
    onAction(`${pid} · ${targetId === 'primary' ? '主实例' : targetId} 权重 → ${v}`, [
      { kind: 'set-weight', profileId: pid, params: { memberId: targetId, weight: v } },
    ]);
  };

  const borderColor =
    relation === 'self'
      ? 'hsl(var(--primary))'
      : relation === 'upstream'
        ? 'hsl(var(--warn))'
        : relation === 'downstream'
          ? 'hsl(var(--ok))'
          : hasBadMember
            ? 'hsl(var(--bad) / 0.72)'
            : conflicts.length > 0 || draftAdds.length > 0
              ? 'hsl(var(--warn) / 0.72)'
              : members.length > 0
                ? 'hsl(var(--info) / 0.55)'
                : 'hsl(var(--hairline))';

  const statusText =
    serviceStatus === 'error'
      ? '主实例异常'
      : rs?.primaryReachable === false
        ? '主实例不可达'
        : primaryStarting
          ? '主实例启动中'
          : primaryStopped
            ? '主实例已停止'
            : members.some((m) => m.status === 'provisioning')
              ? '副本创建中'
              : members.length > 0
                ? '按权重分流'
                : '单实例';

  const portText = hostPort ? `:${hostPort}` : node?.containerPort ? `:${node.containerPort}` : '';

  return (
    <div
      data-service-card={pid}
      onClick={onSelect}
      style={{
        opacity: relation === 'dim' ? 0.38 : 1,
        borderColor,
        borderStyle: routeInferred ? 'dashed' : 'solid',
        boxShadow: relation === 'self' ? '0 0 0 2px hsl(var(--primary) / 0.22)' : 'var(--shadow-chip)',
      }}
      className="relative flex min-w-0 cursor-pointer flex-col overflow-hidden rounded-[0.75rem] border-[1.5px] bg-background text-xs transition-[opacity,border-color,box-shadow] duration-150"
    >
      <div className="flex flex-col gap-1.5 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={`inline-flex h-[1.5rem] min-w-[2.125rem] shrink-0 items-center justify-center rounded-[0.375rem] px-1.5 text-xs font-extrabold tracking-wide ${
              roleInferred ? 'border border-dashed' : ''
            }`}
            style={{
              background: tone(badgeToken),
              color: 'hsl(var(--badge-ink))',
              borderColor: roleInferred ? 'hsl(var(--badge-ink) / 0.65)' : undefined,
            }}
            title={roleTitle(node)}
            data-role={role}
            data-role-source={node?.roleSource ?? ''}
          >
            {ROLE_BADGE[role]}
          </span>

          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="truncate text-sm font-bold leading-tight text-foreground" title={node?.name || pid}>
              {node?.name || pid}
            </span>
            {members.length > 0 ? (
              <span
                className="inline-flex h-[1.125rem] shrink-0 items-center rounded-full bg-info-soft px-1.5 font-mono text-xs font-bold text-info"
                title={`1 主实例 + ${members.length} 副本`}
              >
                x{1 + members.length}
              </span>
            ) : null}
            {conflicts.length > 0 ? (
              <span
                className="inline-flex h-[1.125rem] shrink-0 items-center rounded-full border border-warn/60 bg-warn-soft px-1.5 text-xs font-semibold text-[hsl(var(--warn-ink))]"
                title={`前缀冲突：${conflicts.join('、')}`}
              >
                冲突
              </span>
            ) : null}
            {relation === 'upstream' ? (
              <span className="inline-flex h-[1.125rem] shrink-0 items-center rounded-full border border-warn/60 bg-warn-soft px-1.5 text-xs font-semibold text-[hsl(var(--warn-ink))]">
                上游
              </span>
            ) : relation === 'downstream' ? (
              <span className="inline-flex h-[1.125rem] shrink-0 items-center rounded-full border border-ok/55 bg-ok-soft px-1.5 text-xs font-semibold text-[hsl(var(--ok-ink))]">
                下游
              </span>
            ) : null}
          </div>

          {/* 右侧操作区：纯图标按钮严格保持 28x28 + 16x16 图标 = 57.1% >= 55% */}
          <div className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
            {canAdd ? (
              <button
                type="button"
                data-testid={`add-replica-${pid}`}
                aria-label={`为 ${pid} 新增当前版本副本`}
                disabled={!hasCurrent}
                title={hasCurrent ? '新增当前版本副本（进变更清单）' : '缺少当前版本可复用镜像快照'}
                onClick={() => onAction(`${pid} · 新增当前版本副本`, [{ kind: 'add-replica', profileId: pid }])}
                className="inline-flex h-7 items-center justify-center gap-0.5 rounded-md border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] px-2 text-xs font-semibold text-foreground transition-colors hover:border-primary hover:text-primary disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5 shrink-0" />
                <span>副本</span>
              </button>
            ) : null}
            {canAdd && hasHistorical ? (
              <button
                type="button"
                aria-label={`为 ${pid} 选择历史版本副本`}
                title="选择历史快照版本起副本"
                onClick={onPickHistory}
                className={`inline-flex h-7 w-7 items-center justify-center rounded-md border transition-colors ${
                  picking
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] text-muted-foreground hover:text-foreground'
                }`}
              >
                <ChevronDown className="h-4 w-4" />
              </button>
            ) : null}
            <button
              type="button"
              aria-label={`${pid} 分流实测`}
              title="发 20 次真实探针验证分流落点"
              onClick={onRunProbe}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground transition-colors hover:border-info hover:text-info"
            >
              <RefreshCw className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div
          className={`flex min-w-0 items-center justify-between gap-2 text-xs leading-tight ${
            hasBadMember ? 'font-semibold text-destructive' : 'text-muted-foreground'
          }`}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {primaryStarting ? (
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[hsl(var(--warn-ink))]" />
            ) : (
              <span
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{
                  background: hasBadMember
                    ? 'hsl(var(--bad))'
                    : primaryStopped
                      ? 'hsl(var(--muted-foreground))'
                      : 'hsl(var(--ok))',
                }}
              />
            )}
            <span className="min-w-0 truncate" title={`${statusText}${routeTag ? ` · ${routeTag}` : ''}`}>
              {statusText}
              {routeTag ? <span className="ml-1 font-mono text-foreground/85">· {routeTag}</span> : null}
            </span>
          </div>
          {portText ? <span className="shrink-0 font-mono text-muted-foreground">{portText}</span> : null}
        </div>
      </div>

      {members.length > 0 ? (
        <ReplicaRow
          dotToken={badgeToken}
          mono="主实例"
          sub={rs?.isolated ? '共享库' : undefined}
          weight={weightFor === 'primary' ? undefined : `${replicaSharePct(primaryWeightState.weight, tw, true)}%`}
          weightPending={primaryWeightState.pending}
          onWeightClick={() => {
            setWeightFor('primary');
            setWeightDraft(String(primaryWeightState.weight));
          }}
          weightInput={
            weightFor === 'primary' ? (
              <WeightInput
                value={weightDraft}
                onChange={setWeightDraft}
                onCommit={() => commitWeight('primary')}
                onCancel={() => setWeightFor(null)}
              />
            ) : undefined
          }
        />
      ) : null}

      {members.map((m) => {
        const removal = draftRemovals.has(m.id);
        const url = memberDirectUrl(previewUrl, pid, m.id);
        const mw = memberWeightStates.get(m.id);
        return (
          <ReplicaRow
            key={m.id}
            dotToken={badgeToken}
            mono={m.label || m.id}
            sub={
              m.status === 'provisioning'
                ? '创建中'
                : m.status === 'error'
                  ? '失败'
                  : removal
                    ? '待下线'
                    : m.reachable === false
                      ? '不可达'
                      : m.dbMode === 'isolated'
                        ? '隔离库'
                        : undefined
            }
            danger={m.status === 'error' || (m.status === 'running' && m.reachable === false)}
            boot={m.status === 'provisioning'}
            dim={removal}
            weight={
              m.status === 'running' && weightFor !== m.id
                ? `${replicaSharePct(mw?.weight ?? m.weight, tw, false)}%`
                : undefined
            }
            weightPending={mw?.pending}
            onWeightClick={
              m.status === 'running'
                ? () => {
                    setWeightFor(m.id);
                    setWeightDraft(String(mw?.weight ?? m.weight));
                  }
                : undefined
            }
            weightInput={
              weightFor === m.id ? (
                <WeightInput
                  value={weightDraft}
                  onChange={setWeightDraft}
                  onCommit={() => commitWeight(m.id)}
                  onCancel={() => setWeightFor(null)}
                />
              ) : undefined
            }
            actions={
              !removal ? (
                <span className="inline-flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                  {url && m.status === 'running' ? (
                    <a
                      href={url}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`直达预览 ${m.id}`}
                      className="inline-flex h-6 w-6 items-center justify-center rounded border border-[hsl(var(--hairline))] bg-background text-muted-foreground hover:text-foreground"
                      title={`打开该副本专属直达预览：${url}`}
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  ) : null}
                  <button
                    type="button"
                    aria-label={`下线副本 ${m.id}`}
                    className="inline-flex h-6 w-6 items-center justify-center rounded border border-[hsl(var(--hairline))] bg-background text-muted-foreground hover:text-destructive"
                    title="下线该副本（进变更清单）"
                    onClick={() =>
                      onAction(`${pid} · 下线 ${m.id}`, [
                        { kind: 'remove-member', profileId: pid, params: { memberId: m.id } },
                      ])
                    }
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </span>
              ) : undefined
            }
          />
        );
      })}

      {draftAdds.map((d, i) => (
        <ReplicaRow
          key={`${d.actionKey}-${i}`}
          dotToken="--warn"
          mono={`副本草稿 #${i + 1}`}
          sub={d.params?.versionId ? '历史版' : '待保存'}
          ghost
          actions={
            <button
              type="button"
              aria-label="撤销副本草稿"
              className="inline-flex h-6 w-6 items-center justify-center rounded border border-warn/60 bg-background text-[hsl(var(--warn-ink))] hover:text-destructive"
              title="撤销这条副本草稿"
              onClick={(e) => {
                e.stopPropagation();
                onRemoveAction(d.actionKey);
              }}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          }
        />
      ))}
    </div>
  );
}

function InfraStoreCard({
  item,
  isMainDb,
  referenced,
  projectSharedFallback,
  usedBy,
  locked,
  lockPending,
  draftMirror,
  relation,
  onClick,
  onRemoveDraft,
}: {
  item: PanelInfraInfo;
  isMainDb?: boolean;
  referenced: boolean;
  projectSharedFallback?: boolean;
  usedBy?: string[];
  locked?: boolean;
  lockPending?: boolean;
  draftMirror?: boolean;
  relation?: FocusRelation;
  onClick?: () => void;
  onRemoveDraft?: () => void;
}): JSX.Element {
  const isRedis = /redis/i.test(item.dockerImage || item.id);
  const badgeToken = isRedis ? '--badge-r' : '--badge-db';
  const st = item.status ?? 'running';
  const isBad = st === 'error' || st === 'failed';
  const isStarting = st === 'starting' || st === 'building' || st === 'restarting' || st === 'provisioning';
  const isStopped = st === 'stopped' || st === 'idle' || st === 'stopping';
  const connLabel = isBad ? '异常' : isStarting ? '启动中' : isStopped ? '未运行' : referenced ? '已连接' : '运行中';
  const dotColor = draftMirror
    ? 'hsl(var(--warn))'
    : isBad
      ? 'hsl(var(--bad))'
      : isStarting
        ? 'hsl(var(--warn))'
        : isStopped || (!referenced && !projectSharedFallback)
          ? 'hsl(var(--muted-foreground))'
          : 'hsl(var(--ok))';

  const subtitle = draftMirror
    ? isMainDb
      ? '隔离副本库 · 待保存'
      : '隔离副本 · 待保存'
    : locked
      ? lockPending
        ? '保存后上锁'
        : '已上锁 · 流量已隔离'
      : referenced
        ? isMainDb
          ? `主库 · ${connLabel}`
          : `共享实例 · ${connLabel}`
        : projectSharedFallback
          ? `项目共享实例 · ${connLabel}`
          : isBad
            ? '本分支未引用 · 异常'
            : isStopped
              ? '本分支未引用 · 未运行'
              : '本分支未引用';

  const usedText = draftMirror
    ? `${item.id}-iso`
    : usedBy && usedBy.length > 0
      ? `被 ${usedBy.join('、')} 使用`
      : projectSharedFallback
        ? '所有分支共用（未检出单容器显式变量连线）'
        : `${item.id}-vol`;

  return (
    <div
      data-infra-card={draftMirror ? `iso-${item.id}` : item.id}
      onClick={onClick}
      style={{
        opacity: relation === 'dim' ? 0.38 : locked ? 0.72 : 1,
        filter: locked ? 'grayscale(0.85)' : undefined,
        borderColor: draftMirror
          ? 'hsl(var(--warn) / 0.7)'
          : relation === 'self'
            ? 'hsl(var(--primary))'
            : relation === 'downstream'
              ? 'hsl(var(--ok))'
              : isBad && (referenced || projectSharedFallback)
                ? 'hsl(var(--bad) / 0.65)'
                : referenced || projectSharedFallback
                  ? 'hsl(var(--hairline-strong))'
                  : 'hsl(var(--hairline))',
      }}
      className={`relative flex min-w-0 flex-col overflow-hidden rounded-[0.75rem] border bg-background text-xs transition-[opacity,border-color] ${
        draftMirror ? 'border-[1.5px] border-dashed bg-warn-soft/50' : ''
      } ${onClick ? 'cursor-pointer' : ''}`}
    >
      {locked ? (
        <span
          className="absolute right-2.5 top-2.5 inline-flex h-5 w-5 items-center justify-center rounded-full border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground"
          title={lockPending ? '保存变更后写流量将切换至右侧专用隔离库' : '写流量已切换至右侧专用隔离库'}
        >
          <Lock className="h-3 w-3" />
        </span>
      ) : null}
      {draftMirror && onRemoveDraft ? (
        <button
          type="button"
          aria-label="撤销隔离草稿"
          onClick={(e) => {
            e.stopPropagation();
            onRemoveDraft();
          }}
          className="absolute right-2 top-2 inline-flex h-6 w-6 items-center justify-center rounded-md border border-warn/60 bg-background text-[hsl(var(--warn-ink))] hover:text-destructive"
          title="撤销复制隔离草稿"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      ) : null}
      <div className="flex items-center gap-2 px-3 pt-2.5">
        <span
          className="inline-flex h-[1.5rem] min-w-[1.625rem] shrink-0 items-center justify-center rounded-[0.375rem] px-1 text-xs font-extrabold"
          style={{ background: tone(badgeToken), color: 'hsl(var(--badge-ink))' }}
        >
          {isRedis ? 'R' : 'DB'}
        </span>
        <span
          className={`min-w-0 flex-1 truncate pr-5 text-sm font-bold leading-tight ${
            draftMirror ? 'text-[hsl(var(--warn-ink))]' : 'text-foreground'
          }`}
          title={item.name || item.id}
        >
          {item.name || item.id}
        </span>
      </div>
      <div className="flex items-center gap-1.5 px-3 pb-2 pt-1 text-xs text-muted-foreground">
        {!draftMirror && isStarting ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[hsl(var(--warn-ink))]" />
        ) : (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: dotColor }} />
        )}
        <span className={`truncate ${!draftMirror && isBad && (referenced || projectSharedFallback) ? 'font-semibold text-destructive' : ''}`}>
          {subtitle}
        </span>
      </div>
      <div
        className="truncate border-t border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-1.5 text-xs text-muted-foreground"
        title={usedText}
      >
        {usedText}
      </div>
    </div>
  );
}

function IsolationZoneContent({
  branchIso,
  previewIso,
  draftRevertCount,
  isoMirrorList,
  mainDbId,
  isolateTargets,
  revertTargets,
  isolateAll,
  revertAll,
  removeIsoDrafts,
  onRunAudit,
}: {
  branchIso: BranchIso;
  previewIso: boolean;
  draftRevertCount: number;
  isoMirrorList: PanelInfraInfo[];
  mainDbId: string | null;
  isolateTargets: string[];
  revertTargets: string[];
  isolateAll: () => void;
  revertAll: () => void;
  removeIsoDrafts: () => void;
  onRunAudit: () => void;
}): JSX.Element {
  if (previewIso) {
    if (isoMirrorList.length === 0) {
      return (
        <div className="relative rounded-[0.75rem] border-[1.5px] border-dashed border-warn/70 bg-warn-soft/45 p-3 pr-9 text-xs text-[hsl(var(--warn-ink))]">
          <div className="font-bold">复制隔离草稿 · 待保存</div>
          <div className="mt-1 text-xs text-muted-foreground">保存后按服务端数据库配置克隆专用隔离库</div>
          <button
            type="button"
            aria-label="撤销隔离草稿"
            onClick={removeIsoDrafts}
            className="absolute right-2 top-2 inline-flex h-6 w-6 items-center justify-center rounded-md border border-warn/60 bg-background text-[hsl(var(--warn-ink))] hover:text-destructive"
            title="撤销复制隔离草稿"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      );
    }
    return (
      <div className="flex flex-col gap-2.5">
        {isoMirrorList.map((inf) => (
          <InfraStoreCard
            key={`iso-${inf.id}`}
            item={inf}
            referenced
            isMainDb={inf.id === mainDbId}
            draftMirror
            onRemoveDraft={removeIsoDrafts}
          />
        ))}
      </div>
    );
  }
  if (branchIso.state === 'idle') {
    return (
      <button
        type="button"
        data-testid="isolate-db-btn"
        onClick={isolateAll}
        className="flex min-h-[5.5rem] w-full flex-col items-center justify-center gap-1 rounded-[0.75rem] border-2 border-dashed border-ok/55 bg-background/90 px-3 py-2.5 text-xs font-semibold text-[hsl(var(--ok-ink))] transition-colors hover:border-ok hover:bg-ok-soft"
      >
        <span className="inline-flex items-center gap-1.5">
          <Copy className="h-4 w-4" />
          一键复制隔离数据库
        </span>
        <span className="text-xs font-normal text-muted-foreground">
          {isolateTargets.length > 0
            ? `克隆当前库并切换 ${isolateTargets.length} 个有状态服务的副本写流量`
            : '为实验副本创建独立数据库沙箱，保护共享主库'}
        </span>
      </button>
    );
  }
  if (branchIso.state === 'cloning' || branchIso.state === 'switching') {
    return (
      <div className="rounded-[0.75rem] border border-warn/60 bg-warn-soft/35 p-3 text-xs">
        <div className="flex items-center gap-1.5 font-bold text-[hsl(var(--warn-ink))]">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
          <span>{branchIso.state === 'cloning' ? '正在克隆专用隔离库' : '正在切换副本连接至隔离库'}</span>
        </div>
        <div className="mt-1 truncate font-mono text-xs text-muted-foreground">
          {branchIso.dbNames.join(' · ') || '进度见下方变更清单'}
        </div>
      </div>
    );
  }
  if (branchIso.state === 'partial') {
    return (
      <div className="rounded-[0.75rem] border border-warn/60 bg-warn-soft/35 p-3 text-xs">
        <div className="font-bold text-[hsl(var(--warn-ink))]">
          部分服务已隔离（{branchIso.isolatedProfiles.length}/{branchIso.effectiveProfiles.length}）
        </div>
        <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
          {branchIso.dbNames.join(' · ') || 'isolated-db'}
        </div>
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {isolateTargets.length > 0 ? (
            <button
              type="button"
              onClick={isolateAll}
              className="rounded border border-warn/60 bg-background px-2.5 py-1 text-xs font-semibold text-[hsl(var(--warn-ink))]"
            >
              补齐隔离
            </button>
          ) : null}
          <button
            type="button"
            onClick={onRunAudit}
            className="rounded border border-info/50 bg-info-soft px-2.5 py-1 text-xs font-semibold text-info"
          >
            隔离审计
          </button>
          {revertTargets.length > 0 ? (
            <button
              type="button"
              onClick={revertAll}
              className="rounded border border-ok/50 bg-ok-soft px-2.5 py-1 text-xs font-semibold text-[hsl(var(--ok-ink))]"
            >
              回切主库
            </button>
          ) : null}
        </div>
      </div>
    );
  }
  return (
    <div
      className={`rounded-[0.75rem] border bg-background p-3 text-xs ${
        draftRevertCount > 0 ? 'border-dashed border-warn/65 bg-warn-soft/30' : 'border-ok/50'
      }`}
    >
      <div className="font-bold text-foreground">
        {draftRevertCount > 0 ? '专用隔离库 · 待保存回切主库' : '专用隔离库已生效'}
      </div>
      <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
        {branchIso.dbNames.join(' · ') || 'isolated-db'}
      </div>
      <div className="mt-2.5 flex flex-wrap gap-1.5">
        <button
          type="button"
          onClick={onRunAudit}
          className="rounded border border-info/50 bg-info-soft px-2.5 py-1 text-xs font-semibold text-info"
        >
          隔离审计
        </button>
        {revertTargets.length > 0 ? (
          <button
            type="button"
            onClick={revertAll}
            className="rounded border border-ok/50 bg-ok-soft px-2.5 py-1 text-xs font-semibold text-[hsl(var(--ok-ink))]"
          >
            回切主库
          </button>
        ) : null}
      </div>
    </div>
  );
}

/* ── 页头与页脚公共外框（明确与「总览 -> 关系」的职责分工） ── */
function StageChrome({
  props,
  badgeText,
  footerHint,
  children,
}: {
  props: RuntimeStageProps;
  badgeText: string;
  footerHint: string;
  children: React.ReactNode;
}): JSX.Element {
  const {
    headerLeft,
    headerRight,
    branchIso,
    draftActions,
    profileIds,
    replicaSets,
    onRunAudit,
    onOpenLoadTest,
    onOpenRelations,
  } = props;
  return (
    <section className="cds-surface-raised cds-hairline overflow-hidden">
      <div className="flex flex-wrap items-center gap-2.5 border-b border-[hsl(var(--hairline))] px-4 py-2.5 sm:px-5">
        {headerLeft}
        <span className="inline-flex max-w-full items-center gap-1.5 truncate rounded-md border border-info/45 bg-info-soft px-2 py-0.5 text-xs font-semibold text-info">
          <Layers className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{badgeText}</span>
        </span>
        {branchIso.state === 'done' ? (
          <span className="rounded-md border border-ok/50 bg-ok-soft px-2 py-0.5 text-xs font-semibold text-[hsl(var(--ok-ink))]">
            已隔离 · 统一战线
          </span>
        ) : null}
        {branchIso.state === 'partial' ? (
          <span className="rounded-md border border-warn/60 bg-warn-soft px-2 py-0.5 text-xs font-semibold text-[hsl(var(--warn-ink))]">
            部分隔离 {branchIso.isolatedProfiles.length}/{branchIso.effectiveProfiles.length}
          </span>
        ) : null}
        {draftActions.length > 0 ? (
          <span
            data-testid="draft-count-badge"
            className="rounded-md border border-warn/60 bg-warn-soft px-2 py-0.5 text-xs font-semibold text-[hsl(var(--warn-ink))]"
          >
            {draftActions.length} 项变更待保存
          </span>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {onOpenRelations ? (
            draftActions.length > 0 ? (
              <ConfirmAction
                title="放弃未保存变更并前往关系图"
                description={`当前有 ${draftActions.length} 项待执行变更尚未保存，离开运行操作台将清空这些草稿。确认继续？`}
                confirmLabel="放弃并前往"
                destructive
                scopeKey={`${props.branchId}:open-relations:${draftActions.length}`}
                trigger={
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="open-relations-btn"
                    title="跳转到完整服务调用关系图与配置体检"
                  >
                    <GitFork />
                    调用关系图
                  </Button>
                }
                onConfirm={onOpenRelations}
              />
            ) : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="open-relations-btn"
                onClick={onOpenRelations}
                title="跳转到完整服务调用关系图与配置体检"
              >
                <GitFork />
                调用关系图
              </Button>
            )
          ) : null}
          {headerRight}
        </div>
      </div>

      <div className="p-3 sm:p-4">{children}</div>

      <div className="flex flex-wrap items-center gap-2 border-t border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/55 px-4 py-2.5 text-xs sm:px-5">
        <Button type="button" size="sm" variant="outline" onClick={() => onRunAudit()}>
          <Database />
          隔离审计
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() =>
            onOpenLoadTest(
              profileIds.find((pid) => replicaSets[pid]?.enabled && replicaSets[pid].members.length > 0) ||
                profileIds[0],
            )
          }
        >
          <Activity />
          压测
        </Button>
        <span className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">{footerHint}</span>
      </div>
    </section>
  );
}

/* ── 公共基础设施与统一战线隔离双栏 ── */
function SharedInfraAndIsolationSection({
  topo,
  branchIso,
  previewIso,
  draftRevertCount,
  isolateTargets,
  revertTargets,
  isolateAll,
  revertAll,
  removeIsoDrafts,
  onRunAudit,
  expandUnref,
  onToggleExpandUnref,
  relationOf,
  onSelectInfra,
}: {
  topo: ParsedTopology;
  branchIso: BranchIso;
  previewIso: boolean;
  draftRevertCount: number;
  isolateTargets: string[];
  revertTargets: string[];
  isolateAll: () => void;
  revertAll: () => void;
  removeIsoDrafts: () => void;
  onRunAudit: () => void;
  expandUnref: boolean;
  onToggleExpandUnref: () => void;
  relationOf?: (nodeKey: string) => FocusRelation;
  onSelectInfra?: (infraId: string) => void;
}): JSX.Element {
  const hasExplicitRefs = topo.referencedInfra.length > 0;
  const projectSharedFallback = !hasExplicitRefs && topo.unreferencedInfra.length > 0;

  const shownInfra = hasExplicitRefs
    ? expandUnref
      ? [...topo.referencedInfra, ...topo.unreferencedInfra]
      : topo.referencedInfra
    : projectSharedFallback
      ? expandUnref
        ? topo.unreferencedInfra
        : topo.unreferencedInfra.slice(0, 4)
      : [];

  const hiddenCount = hasExplicitRefs
    ? topo.unreferencedInfra.length
    : projectSharedFallback
      ? Math.max(0, topo.unreferencedInfra.length - 4)
      : 0;

  const infraTitle = hasExplicitRefs
    ? `共享基础设施 · 已引用 ${topo.referencedInfra.length} 个`
    : projectSharedFallback
      ? `共享基础设施 · 项目共享 ${topo.unreferencedInfra.length} 个`
      : '共享基础设施';

  return (
    <div className="flex flex-col gap-3 lg:grid lg:grid-cols-[minmax(0,1.45fr)_minmax(15rem,0.85fr)]">
      <div className="rounded-[0.75rem] border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3.5 py-3 sm:px-4">
        <LaneHead
          title={infraTitle}
          note={hasExplicitRefs ? '同项目所有分支共用实例' : undefined}
          rightSlot={
            hiddenCount > 0 ? (
              <button
                type="button"
                data-testid="toggle-unref-infra"
                onClick={onToggleExpandUnref}
                title={topo.unreferencedInfra.map((u) => u.name || u.id).join('、')}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-[hsl(var(--hairline-strong))] bg-background px-2 text-xs font-medium text-foreground transition-colors hover:border-primary"
              >
                {expandUnref ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
                <span>
                  {expandUnref
                    ? `收起 (${hiddenCount})`
                    : hasExplicitRefs
                      ? `+${hiddenCount} 未引用实例`
                      : `+${hiddenCount} 更多实例`}
                </span>
              </button>
            ) : null
          }
        />

        {shownInfra.length === 0 ? (
          <div className="rounded-[0.75rem] border border-dashed border-[hsl(var(--hairline))] bg-background/60 px-3 py-4 text-center text-xs text-muted-foreground">
            本项目未配置共享数据库或缓存
          </div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,13.5rem),1fr))] gap-2.5">
            {shownInfra.map((inf) => {
              const isRef = topo.referencedInfra.some((r) => r.id === inf.id);
              const isTargetDb = topo.isolatableDbIds.has(inf.id);
              return (
                <InfraStoreCard
                  key={inf.id}
                  item={inf}
                  referenced={isRef}
                  projectSharedFallback={projectSharedFallback}
                  usedBy={topo.infraUsedBy.get(inf.id)}
                  isMainDb={inf.id === topo.mainDbId}
                  locked={isTargetDb && (branchIso.state === 'done' || previewIso)}
                  lockPending={previewIso}
                  relation={relationOf ? relationOf(`infra:${inf.id}`) : 'none'}
                  onClick={onSelectInfra ? () => onSelectInfra(inf.id) : undefined}
                />
              );
            })}
          </div>
        )}
      </div>

      <div
        className={`flex flex-col justify-between rounded-[0.75rem] border border-dashed px-3.5 py-3 sm:px-4 ${
          previewIso || branchIso.state === 'cloning' || branchIso.state === 'switching' || branchIso.state === 'partial'
            ? 'border-warn/70 bg-warn-soft/25'
            : 'border-ok/55 bg-ok-soft/20'
        }`}
      >
        <LaneHead title="统一战线数据库隔离" note="实验副本写独立库" />
        <IsolationZoneContent
          branchIso={branchIso}
          previewIso={previewIso}
          draftRevertCount={draftRevertCount}
          isoMirrorList={topo.isoMirrorInfra}
          mainDbId={topo.mainDbId}
          isolateTargets={isolateTargets}
          revertTargets={revertTargets}
          isolateAll={isolateAll}
          revertAll={revertAll}
          removeIsoDrafts={removeIsoDrafts}
          onRunAudit={onRunAudit}
        />
      </div>
    </div>
  );
}

/* ============================================================================
 * 容器级分流与数据库隔离操作台（与图 1 RelationFlowStrip 同款树状 + 分组网格版式）
 * ============================================================================ */
export function ContainerSpatialZoomStage(props: RuntimeStageProps): JSX.Element {
  const {
    profileIds,
    graph,
    infra,
    previewUrl,
    entries,
    services,
    replicaSets,
    candidates,
    memberLimit,
    draftSteps,
    branchIso,
    draftIsoCount,
    draftRevertCount,
    isolateTargets,
    revertTargets,
    isolateAll,
    revertAll,
    removeIsoDrafts,
    onAction,
    onRemoveAction,
    onPickHistory,
    pickingFor,
    onRunProbe,
    onRunAudit,
  } = props;

  const topo = useMemo(
    () => parseTopology(profileIds, graph, infra, previewUrl),
    [profileIds, graph, infra, previewUrl],
  );
  const [selected, setSelected] = useState<string | null>(null);
  const [expandUnref, setExpandUnref] = useState(false);

  const toggleSelect = (id: string) => setSelected((cur) => (cur === id ? null : id));
  const previewIso = branchIso.state === 'idle' && draftIsoCount > 0;

  const relationOf = useMemo(
    () => (key: string): FocusRelation => computeFocusRelation(topo, selected, key),
    [selected, topo],
  );

  const renderCard = (pid: string, routeTag?: string, routeInferred?: boolean) => (
    <ServiceRuntimeCard
      key={pid}
      pid={pid}
      node={topo.nodeById.get(pid)}
      hostPort={services?.[pid]?.hostPort}
      serviceStatus={services?.[pid]?.status}
      rs={replicaSets[pid]}
      candidates={candidates[pid] ?? []}
      memberLimit={memberLimit}
      previewUrl={previewUrl}
      conflicts={topo.conflictsOf(pid)}
      draftSteps={draftSteps}
      relation={relationOf(pid)}
      picking={pickingFor === pid}
      routeTag={routeTag}
      routeInferred={routeInferred}
      onSelect={() => toggleSelect(pid)}
      onAction={onAction}
      onRemoveAction={onRemoveAction}
      onPickHistory={() => onPickHistory(pid)}
      onRunProbe={() => onRunProbe(pid)}
    />
  );

  const entryRow = (
    <div
      data-node="entry"
      onClick={() => toggleSelect('entry')}
      style={{
        opacity: relationOf('entry') === 'dim' ? 0.38 : 1,
        borderColor:
          relationOf('entry') === 'self'
            ? 'hsl(var(--primary))'
            : relationOf('entry') === 'upstream'
              ? 'hsl(var(--warn))'
              : 'hsl(var(--hairline))',
      }}
      className="flex min-h-[3.25rem] cursor-pointer flex-wrap items-center justify-between gap-2.5 rounded-[0.75rem] border-[1.5px] bg-background px-3 py-2 shadow-[var(--shadow-chip)] transition-colors"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <span
          className="inline-flex h-[1.625rem] min-w-[2.125rem] shrink-0 items-center justify-center rounded-[0.4rem] px-1.5 text-xs font-extrabold tracking-wide"
          style={{ background: tone('--badge-gw'), color: 'hsl(var(--badge-ink))' }}
        >
          GW
        </span>
        <div className="flex min-w-0 flex-col justify-center">
          <div className="truncate font-mono text-sm font-bold leading-tight text-foreground" title={topo.entryHost}>
            {topo.entryHost}
          </div>
          <div className="mt-0.5 truncate text-xs leading-tight text-muted-foreground">
            入口 · 按域名与路径前缀分流
          </div>
        </div>
      </div>

      {entries.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          {entries.slice(0, 4).map((e) => (
            <a
              key={e.url}
              href={e.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 max-w-[11rem] items-center gap-1 rounded-md border border-ok/45 bg-ok-soft px-2.5 text-xs font-medium text-[hsl(var(--ok-ink))] transition-colors hover:border-ok"
              title={`${e.name}：${e.url}`}
            >
              <span className="truncate">{e.name}</span>
              <ExternalLink className="h-3.5 w-3.5 shrink-0" />
            </a>
          ))}
        </div>
      ) : null}
    </div>
  );

  const activeReplicaServices = profileIds.filter((pid) => (replicaSets[pid]?.members.length ?? 0) > 0).length;

  return (
    <StageChrome
      props={props}
      badgeText={`${profileIds.length} 容器 · 流量分流与数据库隔离${
        activeReplicaServices > 0 ? `（${activeReplicaServices} 服务已启用多版本分流）` : ''
      }`}
      footerHint="专注运行时版本分流与数据库隔离：点击「+ 副本」并排启动当前或历史版本并按百分比调权；需要查看跨服务调用线与配置体检可点右上角「调用关系图」。"
    >
      <div data-testid="runtime-zoom-stage" data-layout-mode="tree-grid" className="flex min-w-0 flex-col gap-3">
        {selected ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/40 bg-[hsl(var(--primary-soft))] px-3 py-1.5 text-xs">
            <span className="min-w-0 truncate text-foreground">
              当前聚焦：<b className="font-mono">{selected.replace(/^infra:/, '')}</b>（已高亮直接关联的上下游服务与存储，再次点击卡片可取消）
            </span>
            <button
              type="button"
              onClick={() => setSelected(null)}
              className="shrink-0 rounded border border-[hsl(var(--hairline-strong))] bg-background px-2 py-0.5 text-xs font-medium text-foreground hover:border-primary"
            >
              取消聚焦
            </button>
          </div>
        ) : null}

        {/* 1. 主域名及带前缀成员的站点：与「总览 -> 关系」完全同款的点阵底 + 左竖线缩进树 */}
        {topo.stackedSites.length > 0 ? (
          topo.stackedSites.map((site, siteIdx) => {
            const lineCls = 'bg-[hsl(var(--hairline-strong))]';
            return (
              <div
                key={site.id}
                style={DOT_LANE_STYLE}
                className="rounded-[0.75rem] border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3.5 pb-3.5 pt-3 sm:px-4"
                data-testid={`runtime-site-lane-${site.id}`}
              >
                <LaneHead title={site.title} note={site.subtitle} />
                <div className="flex min-w-0 flex-col">
                  {siteIdx === 0 ? entryRow : null}
                  {site.shell ? (
                    <div className="flex min-w-0 flex-col">
                      {siteIdx === 0 ? <span aria-hidden className={`ml-[1.375rem] h-3 w-px ${lineCls}`} /> : null}
                      {renderCard(
                        site.shell,
                        site.kind === 'main'
                          ? site.shellInferred
                            ? '壳 · 按名兜底承接 /'
                            : '壳 · 承接 /'
                          : `子域 ${site.subdomain ?? ''} · 壳`,
                        site.shellInferred,
                      )}
                      {site.members.length > 0 ? (
                        <div className="flex min-w-0 flex-col pt-2.5">
                          {site.members.map((m, idx) => {
                            const last = idx === site.members.length - 1;
                            const pfx = m.prefixes.join(' · ') || '/';
                            return (
                              <div key={m.id} className="relative pb-2.5 pl-9 last:pb-0 sm:pl-10" data-tree-member={m.id}>
                                <span
                                  aria-hidden
                                  className={`absolute left-[1.375rem] top-[-0.625rem] w-px ${lineCls}`}
                                  style={{ height: last ? 'calc(1.625rem + 0.625rem)' : 'calc(100% + 0.625rem)' }}
                                />
                                <span
                                  aria-hidden
                                  className={`absolute left-[1.375rem] top-[1.625rem] h-px w-[1.125rem] ${lineCls} ${
                                    m.viaConvention ? 'opacity-60' : ''
                                  }`}
                                />
                                {renderCard(m.id, m.viaConvention ? `${pfx} · 按名推断` : pfx, m.viaConvention)}
                              </div>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <div className="mt-2.5 flex min-w-0 flex-col gap-2.5">
                      {site.members.map((m) =>
                        renderCard(
                          m.id,
                          m.viaConvention ? `${m.prefixes.join(' · ') || '/'} · 按名推断` : m.prefixes.join(' · ') || '/',
                          m.viaConvention,
                        ),
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        ) : (
          <div className="rounded-[0.75rem] border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3.5 py-3 sm:px-4">
            {entryRow}
          </div>
        )}

        {/* 2. 单服务独立子域：合为一框规整宽卡网格，消除多子域套娃虚线框 */}
        {topo.subsiteServices.length > 0 ? (
          <div
            className="rounded-[0.75rem] border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3.5 py-3 sm:px-4"
            data-testid="runtime-subsites-lane"
          >
            <LaneHead title={`独立子域服务 · ${topo.subsiteServices.length} 个`} note="每个子域整站归一个服务" />
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-2.5">
              {topo.subsiteServices.map((item) => renderCard(item.id, item.routeLabel, item.inferred))}
            </div>
          </div>
        ) : null}

        {/* 3. 后台 Worker 任务组：按服务端 JOB 角色自动聚拢展示 */}
        {topo.workerServices.length > 0 ? (
          <div
            className="rounded-[0.75rem] border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3.5 py-3 sm:px-4"
            data-testid="runtime-workers-lane"
          >
            <LaneHead title={`后台 Worker 任务 · ${topo.workerServices.length} 个`} note="异步任务与队列处理容器" />
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-2.5">
              {topo.workerServices.map((item) => renderCard(item.id, item.routeLabel, item.inferred))}
            </div>
          </div>
        ) : null}

        {/* 4. 其它内网与后台服务：不直接挂在站点壳下的内部服务 */}
        {topo.internalServiceItems.length > 0 ? (
          <div
            className="rounded-[0.75rem] border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3.5 py-3 sm:px-4"
            data-testid="runtime-internal-lane"
          >
            <LaneHead
              title={`内网与其它服务 · ${topo.internalServiceItems.length} 个`}
              note="容器网络内部调用，或没有挂在任何壳下"
            />
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-2.5">
              {topo.internalServiceItems.map((item) => renderCard(item.id, item.routeLabel, item.inferred))}
            </div>
          </div>
        ) : null}

        {/* 5. 共享基础设施与统一战线数据库隔离 */}
        <SharedInfraAndIsolationSection
          topo={topo}
          branchIso={branchIso}
          previewIso={previewIso}
          draftRevertCount={draftRevertCount}
          isolateTargets={isolateTargets}
          revertTargets={revertTargets}
          isolateAll={isolateAll}
          revertAll={revertAll}
          removeIsoDrafts={removeIsoDrafts}
          onRunAudit={() => onRunAudit()}
          expandUnref={expandUnref}
          onToggleExpandUnref={() => setExpandUnref((v) => !v)}
          relationOf={relationOf}
          onSelectInfra={(id) => toggleSelect(`infra:${id}`)}
        />
      </div>
    </StageChrome>
  );
}

/* ============================================================================
 * 项目级整组复制集视图（与容器级共用同一套基础设施与统一战线隔离底栏）
 * ============================================================================ */
export function ResponsiveProjectStage(props: RuntimeStageProps): JSX.Element {
  const {
    profileIds,
    graph,
    infra,
    previewUrl,
    entries,
    services,
    replicaSets,
    candidates,
    memberLimit,
    planMaxSteps,
    draftActions,
    draftSteps,
    branchIso,
    draftIsoCount,
    draftRevertCount,
    isolateTargets,
    revertTargets,
    isolateAll,
    revertAll,
    removeIsoDrafts,
    onAction,
    onRemoveAction,
    onToast,
    onRunProbe,
    onRunAudit,
  } = props;

  const topo = useMemo(
    () => parseTopology(profileIds, graph, infra, previewUrl),
    [profileIds, graph, infra, previewUrl],
  );
  const [expandUnref, setExpandUnref] = useState(false);
  const [weightFor, setWeightFor] = useState<number | null>(null);
  const [weightDraft, setWeightDraft] = useState('');

  const membersOf = (pid: string): ReplicaMemberView[] => (replicaSets[pid]?.enabled ? replicaSets[pid].members : []);
  const groups = buildProjectGroups(profileIds, membersOf);
  const groupCount = groups.length;
  const counts = profileIds.map((pid) => membersOf(pid).length);
  const uneven = counts.length > 1 && new Set(counts).size > 1;
  const missingSnap = profileIds.filter((p) => !(candidates[p] ?? []).some((r) => r.isCurrent));
  const addable = profileIds.filter((p) => {
    const adds = draftSteps.filter((d) => d.profileId === p && d.kind === 'add-replica').length;
    return membersOf(p).length + adds < memberLimit;
  });
  const limitBlocked = profileIds.filter((p) => !addable.includes(p));
  const ghostGroupActions = draftActions.filter(isProjectGroupDraftAction);
  const previewIso = branchIso.state === 'idle' && draftIsoCount > 0;
  const primaryOnlineCount = profileIds.filter((pid) => (services?.[pid]?.status ?? 'running') === 'running').length;
  const primaryFailedCount = profileIds.filter((pid) => services?.[pid]?.status === 'error').length;
  const primaryStartingCount = profileIds.filter((pid) =>
    ['building', 'starting', 'restarting'].includes(services?.[pid]?.status ?? ''),
  ).length;

  const groupStatus = (
    k: number,
  ): { ok: number; boot: number; bad: number; missing: number; weightPct: number; weightPending: boolean } => {
    let ok = 0;
    let boot = 0;
    let bad = 0;
    let missing = 0;
    let pct = 0;
    let pctN = 0;
    let weightPending = false;
    for (const pid of profileIds) {
      const m = groups[k]?.[pid];
      if (!m) {
        missing += 1;
        continue;
      }
      if (m.status === 'running' && m.reachable !== false) ok += 1;
      else if (m.status === 'provisioning') boot += 1;
      else bad += 1;
      const rs = replicaSets[pid];
      if (rs && m.status === 'running') {
        const pw = resolvePendingWeight(draftSteps, pid, 'primary', rs.primaryWeight);
        const mw = resolvePendingWeight(draftSteps, pid, m.id, m.weight);
        if (pw.pending || mw.pending) weightPending = true;
        const tw =
          pw.weight +
          rs.members
            .filter((x) => x.status === 'running')
            .reduce((s, x) => s + resolvePendingWeight(draftSteps, pid, x.id, x.weight).weight, 0);
        if (tw > 0) {
          pct += (mw.weight / tw) * 100;
          pctN += 1;
        }
      }
    }
    return { ok, boot, bad, missing, weightPct: pctN ? Math.round(pct / pctN) : 0, weightPending };
  };

  const addGroup = (): void => {
    if (missingSnap.length > 0) {
      onToast?.(`无法新增整组副本：${missingSnap.join('、')} 缺少可复用当前版本快照`);
      return;
    }
    if (limitBlocked.length > 0) {
      onToast?.(`无法新增整组副本：${limitBlocked.join('、')} 已达副本上限 ${memberLimit}`);
      return;
    }
    if (draftSteps.length + profileIds.length > planMaxSteps) {
      onToast?.(`无法新增整组副本：将超出单计划步数上限 ${planMaxSteps}`);
      return;
    }
    const projectGroupId = newProjectGroupId();
    onAction(
      `整组副本（${profileIds.length} 容器各新增 1 个当前版本副本）`,
      profileIds.map((p) => ({ kind: 'add-replica' as const, profileId: p, params: { projectGroupId } })),
    );
    onToast?.('整组副本草稿已加入变更清单');
  };

  const removeGroup = (k: number): void => {
    const steps: DraftStep[] = [];
    for (const pid of profileIds) {
      const m = groups[k]?.[pid];
      if (m) steps.push({ kind: 'remove-member', profileId: pid, params: { memberId: m.id } });
    }
    if (steps.length) onAction(`下线整组副本 ${k + 1}（${steps.length} 容器）`, steps);
  };

  const commitGroupWeight = (k: number): void => {
    const v = Math.max(0, Math.min(100, Math.round(Number(weightDraft))));
    setWeightFor(null);
    if (!Number.isFinite(v)) return;
    const steps: DraftStep[] = [];
    for (const pid of profileIds) {
      const m = groups[k]?.[pid];
      if (m) steps.push({ kind: 'set-weight', profileId: pid, params: { memberId: m.id, weight: v } });
    }
    if (steps.length) onAction(`整组副本 ${k + 1} 权重 → ${v}`, steps);
  };

  return (
    <StageChrome
      props={props}
      badgeText={`项目整组 (${profileIds.length} 容器)${groupCount > 0 ? ` · 整组副本 x${groupCount}` : ''}${
        uneven ? ' · 各容器副本数不齐' : ''
      }`}
      footerHint="项目级模式：以整套项目为单位同步新增或下线全部容器的副本并统一调整分流占比。"
    >
      <div data-testid="runtime-project-stage" className="flex flex-col gap-3">
        <div className="rounded-[0.75rem] border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-3.5 sm:p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 rounded-[0.75rem] border-[1.5px] border-[hsl(var(--hairline))] bg-background px-3 py-2 shadow-[var(--shadow-chip)]">
              <span
                className="inline-flex h-[1.625rem] min-w-[2.125rem] items-center justify-center rounded-[0.4rem] px-1.5 text-xs font-extrabold"
                style={{ background: tone('--badge-gw'), color: 'hsl(var(--badge-ink))' }}
              >
                GW
              </span>
              <div>
                <div className="font-mono text-sm font-bold leading-tight text-foreground">{topo.entryHost}</div>
                <div className="text-xs text-muted-foreground">入口 · 整组分流</div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {entries.slice(0, 3).map((e) => (
                <a
                  key={e.url}
                  href={e.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-ok/45 bg-ok-soft px-2.5 text-xs font-medium text-[hsl(var(--ok-ink))]"
                >
                  <span>{e.name}</span>
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              ))}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  const rep =
                    profileIds.find((pid) => replicaSets[pid]?.enabled && replicaSets[pid].members.length > 0) ||
                    profileIds[0];
                  if (rep) onRunProbe(rep);
                }}
              >
                <RefreshCw />
                分流实测
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,17.5rem),1fr))] gap-3">
            <div className="rounded-[0.75rem] border-[1.5px] border-[hsl(var(--hairline-strong))] bg-background p-3 text-xs shadow-[var(--shadow-chip)]">
              <div className="flex items-center gap-2 text-sm font-bold">
                <span
                  className="inline-flex h-[1.5rem] min-w-[2.125rem] items-center justify-center rounded-[0.375rem] px-1.5 text-xs font-extrabold"
                  style={{ background: tone('--badge-web'), color: 'hsl(var(--badge-ink))' }}
                >
                  PRJ
                </span>
                <span>项目主实例组</span>
              </div>
              <div
                className={`mt-1 flex items-center gap-1.5 text-xs ${
                  primaryFailedCount > 0 ? 'font-semibold text-destructive' : 'text-muted-foreground'
                }`}
              >
                {primaryStartingCount > 0 ? (
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[hsl(var(--warn-ink))]" />
                ) : (
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      primaryFailedCount > 0
                        ? 'bg-destructive'
                        : primaryOnlineCount === profileIds.length && profileIds.length > 0
                          ? 'bg-ok'
                          : 'bg-muted-foreground/65'
                    }`}
                  />
                )}
                {primaryFailedCount > 0
                  ? `${primaryFailedCount} 容器异常 · 在线 ${primaryOnlineCount}/${profileIds.length}`
                  : primaryStartingCount > 0
                    ? `${primaryStartingCount} 容器启动中 · 在线 ${primaryOnlineCount}/${profileIds.length}`
                    : primaryOnlineCount === profileIds.length
                      ? `${profileIds.length} 容器全部在线`
                      : `在线 ${primaryOnlineCount}/${profileIds.length} 容器`}
              </div>
              <div className="mt-2.5 flex flex-col gap-1">
                {profileIds.map((pid) => {
                  const st = services?.[pid]?.status ?? 'running';
                  const dotCls =
                    st === 'error'
                      ? 'bg-destructive'
                      : st === 'building' || st === 'starting' || st === 'restarting'
                        ? 'bg-warn'
                        : st === 'running'
                          ? 'bg-ok'
                          : 'bg-muted-foreground/55';
                  return (
                    <div
                      key={pid}
                      className="flex h-6 items-center gap-1.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/55 px-2 text-xs"
                    >
                      <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />
                      <span className="min-w-0 flex-1 truncate font-mono">{pid}</span>
                      {services?.[pid]?.hostPort ? (
                        <span className="font-mono text-xs text-muted-foreground">:{services[pid].hostPort}</span>
                      ) : st !== 'running' ? (
                        <span className="font-mono text-xs text-muted-foreground">{st}</span>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>

            {Array.from({ length: groupCount }, (_, k) => {
              const firstMember = Object.values(groups[k] ?? {}).find(Boolean);
              const st = groupStatus(k);
              const danger = st.bad > 0;
              return (
                <div
                  key={`grp-${k}`}
                  className={`rounded-[0.75rem] border-[1.5px] bg-background p-3 text-xs shadow-[var(--shadow-chip)] ${
                    danger ? 'border-destructive/65' : 'border-info/55'
                  }`}
                >
                  <div className="flex items-center gap-2 text-sm font-bold">
                    <span
                      className="inline-flex h-[1.5rem] min-w-[2.125rem] items-center justify-center rounded-[0.375rem] px-1.5 text-xs font-extrabold"
                      style={{ background: tone('--badge-api'), color: 'hsl(var(--badge-ink))' }}
                    >
                      PRJ
                    </span>
                    <span className="min-w-0 flex-1 truncate">整组副本 #{k + 1}</span>
                    {weightFor === k ? (
                      <WeightInput
                        value={weightDraft}
                        onChange={setWeightDraft}
                        onCommit={() => commitGroupWeight(k)}
                        onCancel={() => setWeightFor(null)}
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          const curW = firstMember
                            ? resolvePendingWeight(
                                draftSteps,
                                profileIds.find((p) => groups[k]?.[p]?.id === firstMember.id) ?? profileIds[0] ?? '',
                                firstMember.id,
                                firstMember.weight,
                              ).weight
                            : 50;
                          setWeightFor(k);
                          setWeightDraft(String(curW));
                        }}
                        className={`rounded border px-1.5 py-0.5 font-mono text-xs font-semibold ${
                          st.weightPending
                            ? 'border-warn/65 bg-warn-soft text-[hsl(var(--warn-ink))]'
                            : 'border-info/50 bg-info-soft text-info'
                        }`}
                        title="点击调整这一组的整组统一权重（进变更清单）"
                      >
                        {st.ok > 0 ? `${st.weightPct}%` : `权重 ${firstMember?.weight ?? 50}`}
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={`下线整组副本 ${k + 1}`}
                      onClick={() => removeGroup(k)}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                  <div
                    className={`mt-1 flex items-center gap-1.5 text-xs ${
                      danger ? 'font-semibold text-destructive' : 'text-muted-foreground'
                    }`}
                  >
                    {st.boot > 0 ? (
                      <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[hsl(var(--warn-ink))]" />
                    ) : (
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ background: danger ? 'hsl(var(--bad))' : 'hsl(var(--ok))' }}
                      />
                    )}
                    <span className="truncate">
                      {st.boot > 0
                        ? '创建中'
                        : danger
                          ? `${st.bad} 个容器副本异常`
                          : st.missing > 0
                            ? `覆盖 ${profileIds.length - st.missing}/${profileIds.length} 容器`
                            : '复制集成员 · 已负载'}
                    </span>
                  </div>
                  <div className="mt-2.5 flex flex-col gap-1">
                    {profileIds.map((pid) => {
                      const m = groups[k]?.[pid];
                      const dotCls = !m
                        ? 'bg-muted-foreground/45'
                        : m.status === 'error' || (m.status === 'running' && m.reachable === false)
                          ? 'bg-destructive'
                          : m.status === 'provisioning'
                            ? 'bg-warn'
                            : m.status === 'running'
                              ? 'bg-ok'
                              : 'bg-muted-foreground/55';
                      return (
                        <div
                          key={pid}
                          className="flex h-6 items-center gap-1.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/55 px-2 text-xs"
                        >
                          <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />
                          <span className="min-w-0 flex-1 truncate font-mono">{pid}</span>
                          <span className="font-mono text-xs text-muted-foreground">
                            {m?.hostPort ? `:${m.hostPort}` : m?.id ?? '缺'}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}

            {ghostGroupActions.map((a, gi) => (
              <div
                key={a.key}
                className="rounded-[0.75rem] border-[1.5px] border-dashed border-warn/70 bg-warn-soft/30 p-3 text-xs"
              >
                <div className="flex items-center gap-2 text-sm font-bold text-[hsl(var(--warn-ink))]">
                  <span
                    className="inline-flex h-[1.5rem] min-w-[2.125rem] items-center justify-center rounded-[0.375rem] px-1.5 text-xs font-extrabold"
                    style={{ background: 'hsl(var(--warn))', color: 'hsl(var(--status-ink))' }}
                  >
                    PRJ
                  </span>
                  <span className="min-w-0 flex-1 truncate">整组副本 #{groupCount + gi + 1}（待保存）</span>
                  <button
                    type="button"
                    aria-label="撤销整组副本草稿"
                    onClick={() => onRemoveAction(a.key)}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-warn/60 bg-background text-[hsl(var(--warn-ink))] hover:text-destructive"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
                <div className="mt-2.5 flex flex-col gap-1">
                  {profileIds.map((pid) => (
                    <div
                      key={pid}
                      className="flex h-6 items-center gap-1.5 rounded-md border border-warn/40 bg-background/70 px-2 text-xs text-[hsl(var(--warn-ink))]"
                    >
                      <span className="h-1.5 w-1.5 rounded-full bg-warn" />
                      <span className="min-w-0 flex-1 truncate font-mono">{pid}</span>
                      <span className="font-mono text-xs">待创建</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}

            <button
              type="button"
              data-testid="add-project-group-btn"
              onClick={addGroup}
              className="flex min-h-[10.5rem] flex-col items-center justify-center gap-1.5 rounded-[0.75rem] border-2 border-dashed border-info/50 bg-info-soft/40 p-4 text-xs font-semibold text-info transition-colors hover:border-info hover:bg-info-soft"
            >
              <Plus className="h-5 w-5" />
              <span>新增整组副本</span>
              <span className="text-xs font-normal text-muted-foreground">
                {profileIds.length} 个容器同步各起 1 个副本（进变更清单）
              </span>
            </button>
          </div>
        </div>

        <SharedInfraAndIsolationSection
          topo={topo}
          branchIso={branchIso}
          previewIso={previewIso}
          draftRevertCount={draftRevertCount}
          isolateTargets={isolateTargets}
          revertTargets={revertTargets}
          isolateAll={isolateAll}
          revertAll={revertAll}
          removeIsoDrafts={removeIsoDrafts}
          onRunAudit={() => onRunAudit()}
          expandUnref={expandUnref}
          onToggleExpandUnref={() => setExpandUnref((v) => !v)}
        />
      </div>
    </StageChrome>
  );
}
