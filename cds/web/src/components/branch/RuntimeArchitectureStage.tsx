/* RuntimeArchitectureStage — 分支运行架构自适应缩放导览画布（方案 B 深化定稿版）：
 *   1. 屏幕比例自适应排布：根据当前容器宽度动态决定站点与服务每行列数（常规抽屉 2 列均衡排布、宽屏/大屏最多 3 列封顶、手机 375px 单列纵向拓扑流），彻底消除超宽一字长蛇阵。
 *   2. 基础设施按引用聚焦：默认仅展开与当前分支有连线引用的存储实例，未引用的项目临时实例收纳为「+N 未引用实例」折叠胶囊；展开与复制隔离草稿均向纵向多行生长，永不横向撑爆画布。
 *   3. 缩放、平移与缩略导览：专属画布顶栏承载公开入口直达胶囊、单一缩放选择菜单（支持 Ctrl/Cmd + 滚轮缩放）、归中、可开关缩略导览图（Minimap）与大屏弹窗，所有浮层与节点零遮挡。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  ExternalLink,
  Layers,
  Loader2,
  Lock,
  Map as MapIcon,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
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
}

const ROLE_BADGE: Record<ServiceRoleView, string> = { web: 'WEB', api: 'API', worker: 'JOB' };
const UNREF_TOGGLE_W = 124;
const CANVAS_UNIT_REM = 16;
const ROLE_TOKEN: Record<ServiceRoleView, string> = { web: '--badge-web', api: '--badge-api', worker: '--badge-job' };
const tone = (token: string, alpha?: number): string =>
  alpha === undefined ? `hsl(var(${token}))` : `hsl(var(${token}) / ${alpha})`;

function roleTitle(node: GraphNodeView | undefined): string {
  if (!node?.role) return '角色未声明（服务端未返回，按默认展示）';
  const base = `${ROLE_BADGE[node.role]} · ${node.roleReason || ''}`.trim();
  return node.roleSource === 'declared' ? base : `${base}（推断，可在 compose 用 cds.role 声明覆盖）`;
}

function useMeasuredBox(defaultW = 780): [(node: HTMLDivElement | null) => void, { w: number; h: number }] {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: defaultW, h: 560 });
  useEffect(() => {
    if (!el) return undefined;
    const measure = () => {
      if (el.clientWidth > 0) {
        setSize({ w: el.clientWidth, h: Math.max(240, el.clientHeight || 560) });
      }
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [el]);
  return [setEl, size];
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

export function computeNextWheelScale(currentScale: number, fitScale: number, deltaY: number): number {
  const safeCurrent = Number.isFinite(currentScale) && currentScale > 0 ? currentScale : 1;
  const safeFit = Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 0.75;
  if (deltaY < 0) {
    const next = Math.round(safeCurrent * 1.08 * 100) / 100;
    return Math.min(Math.max(1.5, safeCurrent), Math.max(safeCurrent, next));
  }
  const fitFloor = Math.max(0.02, Math.floor(safeFit * 85) / 100);
  const minScale = Math.min(0.75, safeCurrent, fitFloor);
  const next = Math.round(safeCurrent * 0.92 * 100) / 100;
  return Math.min(safeCurrent, Math.max(minScale, next));
}

export function mapMinimapClickToCanvas(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  naturalW: number,
  naturalH: number,
): { x: number; y: number } {
  if (rect.width <= 0 || rect.height <= 0 || naturalW <= 0 || naturalH <= 0) {
    return { x: naturalW / 2, y: naturalH / 2 };
  }
  const fit = Math.min(rect.width / naturalW, rect.height / naturalH);
  const padX = (rect.width - naturalW * fit) / 2;
  const padY = (rect.height - naturalH * fit) / 2;
  const rawX = (clientX - rect.left - padX) / fit;
  const rawY = (clientY - rect.top - padY) / fit;
  return {
    x: Math.max(0, Math.min(naturalW, rawX)),
    y: Math.max(0, Math.min(naturalH, rawY)),
  };
}

/* ── 拓扑语义解析 ── */
interface SiteGroup {
  id: string;
  kind: 'main' | 'subdomain';
  subdomain?: string;
  title: string;
  subtitle: string;
  shell?: string;
  members: Array<{ id: string; prefixes: string[]; viaConvention: boolean }>;
}

interface ParsedTopology {
  entryHost: string;
  nodeById: Map<string, GraphNodeView>;
  siteGroups: SiteGroup[];
  internalServices: string[];
  svcEdges: Array<{ from: string; to: string; envKeys: string[]; dependsOn: boolean }>;
  prefixEdges: Array<{ from: string; to: string; prefixes: string[]; viaConvention: boolean }>;
  infraEdges: Array<{ from: string; to: string; envKeys: string[] }>;
  referencedInfra: PanelInfraInfo[];
  unreferencedInfra: PanelInfraInfo[];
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

  const sites = (graph.sites ?? []).filter((site) =>
    site.shellId ? profileIds.includes(site.shellId) : site.members.some((m) => profileIds.includes(m.id)),
  );
  const placed = new Set<string>();
  const siteGroups: SiteGroup[] = sites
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
      const title = site.kind === 'main' ? '主域名站点' : `子域 · ${site.subdomain}`;
      const subtitle =
        site.kind === 'main'
          ? site.shellSource === 'convention'
            ? '按名兜底 · 前缀分流'
            : '壳承载 / · 前缀分流'
          : '独立子域';
      return {
        id: site.id,
        kind: site.kind,
        subdomain: site.subdomain,
        title,
        subtitle,
        shell,
        members,
      };
    })
    .filter((g) => g.shell || g.members.length > 0);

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

  const referencedIds = new Set(infraEdges.map((e) => e.to));
  const referencedInfra = dbInfra.filter((s) => referencedIds.has(s.id));
  const unreferencedInfra = dbInfra.filter((s) => !referencedIds.has(s.id));
  const referencedPrimaryDbs = referencedInfra.filter(isPrimaryDbEngine);
  const primaryDb = referencedPrimaryDbs[0] ?? null;
  const isolatableDbIds = new Set(referencedPrimaryDbs.map((s) => s.id));
  const isoMirrorInfra: PanelInfraInfo[] = referencedPrimaryDbs;

  const conflictsOf = (pid: string): string[] =>
    sites.flatMap((site) => site.conflicts.filter((c) => c.ids.includes(pid)).map((c) => c.prefix));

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
    internalServices,
    svcEdges: rawSvcEdges,
    prefixEdges,
    infraEdges,
    referencedInfra,
    unreferencedInfra,
    mainDbId: primaryDb?.id ?? null,
    isolatableDbIds,
    isoMirrorInfra,
    conflictsOf,
    neighborsOf,
  };
}

/* ── 共用卡片组件（字号走 --stage-rem：常规流随整站尺度缩放，缩放画布内锚定 16 画布单位避免根字号与 transform 双重缩小，保证 84%+ 缩放时实测 >= 9.6px） ── */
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
      onChange={(e) => onChange(e.target.value)}
      onBlur={onCommit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onCommit();
        if (e.key === 'Escape') onCancel();
      }}
      aria-label="实例分流权重"
      className="cds-stage-input shrink-0 rounded border border-primary bg-background px-1 text-center font-mono cds-stage-text-sm text-foreground outline-none"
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
      className={`flex cds-stage-row items-center gap-1.5 border-t border-[hsl(var(--hairline))] px-2.5 cds-stage-text-sm ${
        danger ? 'bg-bad-soft text-destructive' : ghost ? 'bg-warn-soft text-[hsl(var(--warn-ink))]' : ''
      } ${dim ? 'opacity-55' : ''}`}
    >
      {boot ? (
        <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[hsl(var(--warn-ink))]" />
      ) : (
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ background: danger ? 'hsl(var(--bad))' : ghost ? 'hsl(var(--warn))' : tone(dotToken) }}
        />
      )}
      <span className="min-w-0 flex-1 truncate font-mono" title={sub ? `${mono} · ${sub}` : mono}>
        {mono}
        {sub ? <span className="ml-1 font-sans opacity-80">{sub}</span> : null}
      </span>
      {weightInput}
      {weight !== undefined && !weightInput ? (
        <button
          type="button"
          disabled={!onWeightClick}
          onClick={onWeightClick}
          title={
            weightPending
              ? '待保存分流权重预览（点击继续调整）'
              : onWeightClick
                ? '点击调整分流权重（进变更清单）'
                : undefined
          }
          className={`shrink-0 rounded border px-1.5 py-0.5 font-mono cds-stage-text-sm font-semibold ${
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
  selected,
  dimmed,
  picking,
  routeTag,
  onSelect,
  onAction,
  onRemoveAction,
  onPickHistory,
  onRunProbe,
}: {
  pid: string;
  node?: GraphNodeView;
  hostPort?: number;
  serviceStatus?: string;
  rs?: ProfileReplicaSetView;
  candidates: ReplicaCandidateView[];
  memberLimit: number;
  previewUrl?: string;
  conflicts: string[];
  draftSteps: DraftStepEx[];
  selected: boolean;
  dimmed: boolean;
  picking: boolean;
  routeTag?: string;
  onSelect: () => void;
  onAction: (label: string, steps: DraftStep[]) => void;
  onRemoveAction: (key: string) => void;
  onPickHistory: () => void;
  onRunProbe: () => void;
}): JSX.Element {
  const [weightFor, setWeightFor] = useState<string | null>(null);
  const [weightDraft, setWeightDraft] = useState('');

  const role: ServiceRoleView = node?.role ?? 'api';
  const roleInferred = !node?.role || (Boolean(node.roleSource) && node.roleSource !== 'declared');
  const badgeToken = ROLE_TOKEN[role];
  const members = rs?.enabled ? rs.members : [];
  const running = members.filter((m) => m.status === 'running');
  const primaryWeightState = resolvePendingWeight(draftSteps, pid, 'primary', rs?.primaryWeight ?? 100);
  const memberWeightStates = new Map(
    running.map((m) => [m.id, resolvePendingWeight(draftSteps, pid, m.id, m.weight)]),
  );
  const tw =
    primaryWeightState.weight +
    running.reduce((s, m) => s + (memberWeightStates.get(m.id)?.weight ?? m.weight), 0);
  const myDraft = draftSteps.filter((d) => d.profileId === pid);
  const draftAdds = myDraft.filter((d) => d.kind === 'add-replica');
  const draftRemovals = new Set(myDraft.filter((d) => d.kind === 'remove-member').map((d) => d.params?.memberId));
  const canAdd = members.length + draftAdds.length < memberLimit;
  const primaryStopped = serviceStatus === 'stopped' || serviceStatus === 'idle' || serviceStatus === 'stopping';
  const primaryStarting = serviceStatus === 'building' || serviceStatus === 'starting' || serviceStatus === 'restarting';
  const primaryFailed = serviceStatus === 'error' || rs?.primaryReachable === false;
  const danger = primaryFailed || members.some((m) => m.status === 'error');
  const availOld = candidates.filter(
    (row) => !row.isCurrent && !members.some((m) => m.versionId === row.versionId && m.status !== 'error'),
  );

  const commitWeight = (memberId: string): void => {
    const v = Math.max(0, Math.min(100, Math.round(Number(weightDraft))));
    setWeightFor(null);
    if (!Number.isFinite(v)) return;
    onAction(`${pid} · ${memberId === 'primary' ? '主实例' : memberId} 权重 → ${v}`, [
      { kind: 'set-weight', profileId: pid, params: { memberId, weight: v } },
    ]);
  };

  return (
    <div
      data-service-card={pid}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button,a,input,select')) return;
        onSelect();
      }}
      style={{
        opacity: dimmed ? 0.32 : 1,
        borderColor: danger
          ? 'hsl(var(--bad) / 0.7)'
          : selected
            ? 'hsl(var(--primary))'
            : 'hsl(var(--hairline-strong))',
        boxShadow: selected ? '0 0 0 2px hsl(var(--primary) / 0.25)' : 'var(--shadow-chip)',
      }}
      className="relative flex cursor-pointer flex-col overflow-hidden rounded-xl border-[1.5px] bg-background cds-stage-text-base transition-[opacity,border-color,box-shadow] duration-150"
    >
      <div className="flex items-center gap-2 px-2.5 pt-2">
        <span
          className={`inline-flex cds-stage-badge shrink-0 items-center justify-center rounded-md cds-stage-text-sm font-extrabold tracking-tight ${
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
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate cds-stage-text-lg font-bold text-foreground" title={pid}>
              {node?.name || pid}
            </span>
            {members.length > 0 ? (
              <span
                className="inline-flex cds-stage-pill shrink-0 items-center rounded-full bg-info-soft px-1.5 font-mono cds-stage-text-sm font-bold text-info"
                title={`1 主实例 + ${members.length} 副本`}
              >
                x{1 + members.length}
              </span>
            ) : null}
            {conflicts.length > 0 ? (
              <span
                className="inline-flex cds-stage-pill shrink-0 items-center rounded-full border border-warn/60 bg-warn-soft px-1.5 cds-stage-text-sm font-semibold text-[hsl(var(--warn-ink))]"
                title={`前缀冲突：${conflicts.join('、')}`}
              >
                冲突
              </span>
            ) : null}
          </div>
        </div>
        {/* 28x28 按钮 + 16x16 图标 = 57.1% >= 55% 硬规则 */}
        <div className="flex shrink-0 items-center gap-1">
          {canAdd ? (
            <button
              type="button"
              data-testid={`add-replica-${pid}`}
              aria-label={`${pid} 新增副本`}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] text-foreground transition-colors hover:border-primary hover:bg-primary hover:text-primary-foreground"
              title="新增当前版本副本（进变更清单）"
              onClick={(e) => {
                e.stopPropagation();
                onAction(`${pid} · 新增当前版本副本`, [{ kind: 'add-replica', profileId: pid }]);
              }}
            >
              <Plus className="h-4 w-4" />
            </button>
          ) : null}
          {canAdd && availOld.length > 0 ? (
            <button
              type="button"
              aria-label={`${pid} 历史版本副本`}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-md border transition-colors ${
                picking
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground hover:border-primary hover:text-foreground'
              }`}
              title="从历史构建镜像挑一个版本并排运行"
              onClick={(e) => {
                e.stopPropagation();
                onPickHistory();
              }}
            >
              <Layers className="h-4 w-4" />
            </button>
          ) : null}
          <button
            type="button"
            aria-label={`${pid} 分流实测`}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground transition-colors hover:border-primary hover:text-foreground"
            title="分流实测：向真实入口发请求统计落点分布"
            onClick={(e) => {
              e.stopPropagation();
              onRunProbe();
            }}
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div
        className={`flex items-center gap-1.5 px-2.5 pb-2 pt-1 cds-stage-text-sm ${
          danger ? 'font-semibold text-destructive' : 'text-muted-foreground'
        }`}
      >
        {primaryStarting ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[hsl(var(--warn-ink))]" />
        ) : (
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{
              background: danger
                ? 'hsl(var(--bad))'
                : primaryStopped
                  ? 'hsl(var(--muted-foreground))'
                  : 'hsl(var(--ok))',
            }}
          />
        )}
        <span className="min-w-0 flex-1 truncate">
          {serviceStatus === 'error'
            ? '主实例异常'
            : rs?.primaryReachable === false
              ? '主实例不可达'
              : primaryStarting
                ? '主实例启动中'
                : primaryStopped
                  ? '主实例已停止'
                  : members.some((m) => m.status === 'provisioning')
                    ? '创建中'
                    : members.length > 0
                      ? '按权重分流'
                      : '单实例'}
          {routeTag ? <span className="ml-1 font-mono text-foreground/85">· {routeTag}</span> : null}
        </span>
        <span className="shrink-0 font-mono cds-stage-text-sm">
          {hostPort ? `:${hostPort}` : node?.containerPort ? `:${node.containerPort}` : ''}
        </span>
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
                <span className="flex items-center gap-1">
                  {url && m.status === 'running' ? (
                    <a
                      aria-label={`直达副本 ${m.id}`}
                      className="inline-flex h-6 w-6 items-center justify-center rounded border border-[hsl(var(--hairline))] bg-background text-muted-foreground hover:text-primary"
                      title="新窗口直达该副本"
                      href={url}
                      target="_blank"
                      rel="noreferrer"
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
              onClick={() => onRemoveAction(d.actionKey)}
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
  locked,
  lockPending,
  draftMirror,
  selected,
  dimmed,
  onClick,
  onRemoveDraft,
}: {
  item: PanelInfraInfo;
  isMainDb?: boolean;
  referenced: boolean;
  locked?: boolean;
  lockPending?: boolean;
  draftMirror?: boolean;
  selected?: boolean;
  dimmed?: boolean;
  onClick?: () => void;
  onRemoveDraft?: () => void;
}): JSX.Element {
  const isRedis = /redis/i.test(item.dockerImage || item.id);
  const badgeToken = isRedis ? '--badge-r' : '--badge-db';
  const st = item.status ?? 'running';
  const isBad = st === 'error' || st === 'failed';
  const isStarting = st === 'starting' || st === 'building' || st === 'restarting' || st === 'provisioning';
  const isStopped = st === 'stopped' || st === 'idle' || st === 'stopping';
  const connLabel = isBad ? '异常' : isStarting ? '启动中' : isStopped ? '未运行' : '已连接';
  const dotColor = draftMirror
    ? 'hsl(var(--warn))'
    : isBad
      ? 'hsl(var(--bad))'
      : isStarting
        ? 'hsl(var(--warn))'
        : isStopped || !referenced
          ? 'hsl(var(--muted-foreground))'
          : 'hsl(var(--ok))';
  return (
    <div
      data-infra-card={draftMirror ? `iso-${item.id}` : item.id}
      onClick={onClick}
      style={{
        opacity: dimmed ? 0.32 : locked ? 0.72 : 1,
        filter: locked ? 'grayscale(0.85)' : undefined,
        borderColor: draftMirror
          ? 'hsl(var(--warn) / 0.7)'
          : selected
            ? 'hsl(var(--primary))'
            : isBad && referenced
              ? 'hsl(var(--bad) / 0.65)'
              : referenced
                ? 'hsl(var(--hairline-strong))'
                : 'hsl(var(--hairline))',
      }}
      className={`relative flex min-w-0 flex-col overflow-hidden rounded-xl border bg-background cds-stage-text-base transition-[opacity,border-color] ${
        draftMirror ? 'border-[1.5px] border-dashed bg-warn-soft/50' : ''
      } ${onClick ? 'cursor-pointer' : ''}`}
    >
      {locked ? (
        <span
          className="absolute right-2 top-2 inline-flex h-5 w-5 items-center justify-center rounded-full border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground"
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
      <div className="flex items-center gap-2 px-2.5 pt-2">
        <span
          className="inline-flex cds-stage-badge-sq shrink-0 items-center justify-center rounded-md cds-stage-text-sm font-extrabold"
          style={{ background: tone(badgeToken), color: 'hsl(var(--badge-ink))' }}
        >
          {isRedis ? 'R' : 'DB'}
        </span>
        <span
          className={`min-w-0 flex-1 truncate pr-5 cds-stage-text-md font-bold ${
            draftMirror ? 'text-[hsl(var(--warn-ink))]' : 'text-foreground'
          }`}
          title={item.name || item.id}
        >
          {item.name || item.id}
        </span>
      </div>
      <div className="flex items-center gap-1.5 px-2.5 pb-1.5 pt-1 cds-stage-text-sm text-muted-foreground">
        {!draftMirror && isStarting ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[hsl(var(--warn-ink))]" />
        ) : (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: dotColor }} />
        )}
        <span className={`truncate ${!draftMirror && isBad && referenced ? 'font-semibold text-destructive' : ''}`}>
          {draftMirror
            ? isMainDb
              ? '隔离副本库 · 待保存'
              : '隔离副本 · 待保存'
            : locked
              ? lockPending
                ? '保存后上锁'
                : '已上锁 · 流量已隔离'
              : !referenced
                ? isBad
                  ? '本分支未引用 · 异常'
                  : isStopped
                    ? '本分支未引用 · 未运行'
                    : '本分支未引用'
                : isMainDb
                  ? `主库 · ${connLabel}`
                  : `共享实例 · ${connLabel}`}
        </span>
      </div>
      <div className="truncate border-t border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2.5 py-1 font-mono cds-stage-text-sm text-muted-foreground">
        {draftMirror ? `${item.id}-iso` : `${item.id}-vol`}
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
        <div className="relative rounded-xl border-[1.5px] border-dashed border-warn/70 bg-warn-soft/45 p-2.5 pr-9 cds-stage-text-base text-[hsl(var(--warn-ink))]">
          <div className="font-bold">复制隔离草稿 · 待保存</div>
          <div className="mt-0.5 cds-stage-text-sm text-muted-foreground">保存后按服务端数据库配置克隆隔离库</div>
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
        className="flex min-h-[5.25rem] w-full flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed border-ok/55 bg-background/90 px-2 py-2 cds-stage-text-base font-semibold text-[hsl(var(--ok-ink))] transition-colors hover:border-ok hover:bg-ok-soft"
      >
        <span className="inline-flex items-center gap-1">
          <Copy className="h-4 w-4" />
          复制隔离到此
        </span>
        <span className="cds-stage-text-sm font-normal text-muted-foreground">
          覆盖 {isolateTargets.length} 个有状态服务
        </span>
      </button>
    );
  }
  if (branchIso.state === 'cloning' || branchIso.state === 'switching') {
    return (
      <div className="rounded-xl border border-warn/60 bg-warn-soft/35 p-2.5 cds-stage-text-base">
        <div className="flex items-center gap-1.5 font-bold text-[hsl(var(--warn-ink))]">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
          <span>{branchIso.state === 'cloning' ? '正在克隆专用隔离库' : '正在切换连接至隔离库'}</span>
        </div>
        <div className="mt-1 truncate font-mono cds-stage-text-sm text-muted-foreground">
          {branchIso.dbNames.join(' · ') || '进度见下方变更清单'}
        </div>
      </div>
    );
  }
  if (branchIso.state === 'partial') {
    return (
      <div className="rounded-xl border border-warn/60 bg-warn-soft/35 p-2.5 cds-stage-text-base">
        <div className="font-bold text-[hsl(var(--warn-ink))]">
          部分服务已隔离（{branchIso.isolatedProfiles.length}/{branchIso.effectiveProfiles.length}）
        </div>
        <div className="mt-0.5 truncate font-mono cds-stage-text-sm text-muted-foreground">
          {branchIso.dbNames.join(' · ') || 'isolated-db'}
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {isolateTargets.length > 0 ? (
            <button
              type="button"
              onClick={isolateAll}
              className="rounded border border-warn/60 bg-background px-2 py-0.5 cds-stage-text-sm font-semibold text-[hsl(var(--warn-ink))]"
            >
              补齐隔离
            </button>
          ) : null}
          <button
            type="button"
            onClick={onRunAudit}
            className="rounded border border-info/50 bg-info-soft px-2 py-0.5 cds-stage-text-sm font-semibold text-info"
          >
            隔离审计
          </button>
          {revertTargets.length > 0 ? (
            <button
              type="button"
              onClick={revertAll}
              className="rounded border border-ok/50 bg-ok-soft px-2 py-0.5 cds-stage-text-sm font-semibold text-[hsl(var(--ok-ink))]"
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
      className={`rounded-xl border bg-background p-2.5 cds-stage-text-base ${
        draftRevertCount > 0 ? 'border-dashed border-warn/65 bg-warn-soft/30' : 'border-ok/50'
      }`}
    >
      <div className="font-bold text-foreground">
        {draftRevertCount > 0 ? '专用隔离库 · 待保存回切主库' : '专用隔离库已生效'}
      </div>
      <div className="mt-0.5 truncate font-mono cds-stage-text-sm text-muted-foreground">
        {branchIso.dbNames.join(' · ') || 'isolated-db'}
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        <button
          type="button"
          onClick={onRunAudit}
          className="rounded border border-info/50 bg-info-soft px-2 py-0.5 cds-stage-text-sm font-semibold text-info"
        >
          隔离审计
        </button>
        {revertTargets.length > 0 ? (
          <button
            type="button"
            onClick={revertAll}
            className="rounded border border-ok/50 bg-ok-soft px-2 py-0.5 cds-stage-text-sm font-semibold text-[hsl(var(--ok-ink))]"
          >
            回切主库
          </button>
        ) : null}
      </div>
    </div>
  );
}

/* ── 全屏弹窗外壳 ── */
function FullscreenStageModal({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}): JSX.Element | null {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!open) return null;
  return createPortal(
    <div
      className="fixed inset-0 z-[260] flex items-center justify-center bg-[hsl(var(--scrim)/0.58)] p-2 backdrop-blur-xs sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="fullscreen-stage-dialog"
        onClick={(e) => e.stopPropagation()}
        className="flex h-[calc(100dvh-1rem)] w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-xl border border-[hsl(var(--hairline-strong))] bg-background shadow-2xl sm:h-[calc(100dvh-2.5rem)] sm:w-[calc(100vw-2.5rem)]"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-4 py-2.5">
          <span className="truncate text-sm font-bold text-foreground">{title}</span>
          <Button type="button" size="sm" variant="outline" data-testid="exit-fullscreen-btn" onClick={onClose}>
            <Minimize2 />
            退出大屏
          </Button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-3 sm:p-4">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

/* ── 页头与页脚公共外框 ── */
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
  const { headerLeft, headerRight, branchIso, draftActions, profileIds, replicaSets, onRunAudit, onOpenLoadTest } = props;
  return (
    <section className="cds-surface-raised cds-hairline">
      <div className="flex flex-wrap items-center gap-2.5 border-b border-[hsl(var(--hairline))] px-4 py-2.5 sm:px-5">
        {headerLeft}
        <span className="inline-flex max-w-full items-center gap-1 truncate rounded-md border border-info/45 bg-info-soft px-2 py-0.5 cds-stage-text-sm font-semibold text-info">
          <Layers className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{badgeText}</span>
        </span>
        {branchIso.state === 'done' ? (
          <span className="rounded-md border border-ok/50 bg-ok-soft px-2 py-0.5 cds-stage-text-sm font-semibold text-[hsl(var(--ok-ink))]">
            已隔离 · 统一战线
          </span>
        ) : null}
        {branchIso.state === 'partial' ? (
          <span className="rounded-md border border-warn/60 bg-warn-soft px-2 py-0.5 cds-stage-text-sm font-semibold text-[hsl(var(--warn-ink))]">
            部分隔离 {branchIso.isolatedProfiles.length}/{branchIso.effectiveProfiles.length}
          </span>
        ) : null}
        {draftActions.length > 0 ? (
          <span
            data-testid="draft-count-badge"
            className="rounded-md border border-warn/60 bg-warn-soft px-2 py-0.5 cds-stage-text-sm font-semibold text-[hsl(var(--warn-ink))]"
          >
            {draftActions.length} 项变更待保存
          </span>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-2">{headerRight}</div>
      </div>

      <div className="p-2.5 sm:p-3">{children}</div>

      <div className="flex flex-wrap items-center gap-2 border-t border-[hsl(var(--hairline))] px-4 py-2.5 sm:px-5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          title="隔离审计（MECE 实测）：逐容器核对真实连接配置与双向金丝雀验证"
          onClick={() => onRunAudit()}
        >
          <Database />
          隔离审计
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          title="压测：对主实例与各副本同时加压对比 QPS 与延迟曲线"
          onClick={() =>
            onOpenLoadTest(profileIds.find((pid) => (replicaSets[pid]?.members.length ?? 0) > 0) || profileIds[0])
          }
        >
          <Activity />
          压测
        </Button>
        <span className="min-w-0 flex-1 cds-stage-text-sm leading-4 text-muted-foreground">{footerHint}</span>
      </div>
    </section>
  );
}

/* ============================================================================
 * 屏幕比例自适应缩放导览画布（ContainerSpatialZoomStage）
 * ============================================================================ */
interface SpatialBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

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

  const topo = useMemo(() => parseTopology(profileIds, graph, infra, previewUrl), [profileIds, graph, infra, previewUrl]);
  const [inlineRef, inlineSize] = useMeasuredBox(760);
  const [modalRef, modalSize] = useMeasuredBox(1240);
  const [selected, setSelected] = useState<string | null>(null);
  const [expandUnref, setExpandUnref] = useState(false);
  const [zoomMode, setZoomMode] = useState<'fit' | '85' | '100' | '115' | '130'>('fit');
  const [wheelScale, setWheelScale] = useState<number | null>(null);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [showMinimap, setShowMinimap] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const hostSize = fullscreen ? modalSize : inlineSize;
  const dragOrigin = useRef<{ mx: number; my: number; px: number; py: number } | null>(null);
  const [inlinePanEl, setInlinePanEl] = useState<HTMLDivElement | null>(null);
  const [modalPanEl, setModalPanEl] = useState<HTMLDivElement | null>(null);
  const bindModalViewport = useCallback(
    (node: HTMLDivElement | null) => {
      modalRef(node);
      setModalPanEl(node);
    },
    [modalRef],
  );
  const [inlineIsoEl, setInlineIsoEl] = useState<HTMLDivElement | null>(null);
  const [modalIsoEl, setModalIsoEl] = useState<HTMLDivElement | null>(null);
  const activeIsoEl = fullscreen ? modalIsoEl : inlineIsoEl;
  const [isoZoneH, setIsoZoneH] = useState(0);

  useEffect(() => {
    if (!activeIsoEl) return undefined;
    const sync = () => {
      const h = Math.ceil(activeIsoEl.offsetHeight);
      if (h > 0) setIsoZoneH((prev) => (Math.abs(prev - h) > 1 ? h : prev));
    };
    const ro = new ResizeObserver(sync);
    ro.observe(activeIsoEl);
    sync();
    return () => ro.disconnect();
  }, [activeIsoEl]);

  const neighbors = useMemo(() => (selected ? topo.neighborsOf(selected) : new Set<string>()), [selected, topo]);
  const toggleSelect = (id: string) => setSelected((cur) => (cur === id ? null : id));

  const isPhoneFlow = !fullscreen && hostSize.w > 0 && hostSize.w < 520;

  const cardHeightOf = (pid: string): number => {
    const members = replicaSets[pid]?.enabled ? replicaSets[pid].members : [];
    const adds = draftSteps.filter((d) => d.profileId === pid && d.kind === 'add-replica').length;
    const rows = (members.length > 0 ? 1 : 0) + members.length + adds;
    return 70 + rows * 28;
  };

  /* ── 核心：根据当前容器宽度 hostSize.w 动态决定列数，避免超宽一字长蛇阵 ── */
  const layout = useMemo(() => {
    const targetW = Math.max(500, (fullscreen ? Math.min(1320, hostSize.w) : hostSize.w) - 24);
    const wideScreen = targetW >= 830;
    const compactCols = targetW < 590;

    const CARD_W = compactCols ? 214 : 232;
    const GAP_X = compactCols ? 14 : 16;
    const SITE_PAD = compactCols ? 11 : 12;
    const SITE_GAP = compactCols ? 14 : 18;
    const SINGLE_SITE_W = CARD_W + SITE_PAD * 2;

    // 常规抽屉宽度（540~829px）采用 2 列均衡比例；宽屏/大屏（>=830px）最多 3 列封顶，绝不无限横铺
    const maxSiteCols = wideScreen ? Math.min(3, Math.max(2, Math.floor((targetW + SITE_GAP) / (SINGLE_SITE_W + SITE_GAP)))) : 2;

    const siteFrames: Array<{ group: SiteGroup; x: number; y: number; w: number; h: number }> = [];
    const serviceBoxes = new Map<string, SpatialBox>();

    const buildSiteSpec = (g: SiteGroup) => {
      const maxInnerCols = Math.min(maxSiteCols, Math.max(1, g.members.length || 1));
      const cols = g.kind === 'main' && !wideScreen ? 1 : Math.min(2, maxInnerCols);
      const innerW = cols * CARD_W + (cols - 1) * GAP_X;
      const shellH = g.shell ? cardHeightOf(g.shell) : 0;
      const memberRows: string[][] = [];
      for (let i = 0; i < g.members.length; i += cols) {
        memberRows.push(g.members.slice(i, i + cols).map((m) => m.id));
      }
      const memberTotalH = memberRows.reduce(
        (acc, r, idx) => acc + Math.max(...r.map(cardHeightOf)) + (idx > 0 ? 14 : 0),
        0,
      );
      const h = 28 + shellH + (shellH > 0 && memberTotalH > 0 ? 32 : 0) + memberTotalH + SITE_PAD;
      return { group: g, w: innerW + SITE_PAD * 2, h, cols, memberRows };
    };

    const mainSpecs = topo.siteGroups.filter((g) => g.kind === 'main').map(buildSiteSpec);
    const subSpecs = topo.siteGroups.filter((g) => g.kind === 'subdomain').map(buildSiteSpec);

    // 站点层排版：
    //   - 2 列均衡模式（常规抽屉）：左列放主域名站点（admin -> api 纵向双层），右列将两个单卡独立子域上下紧凑叠放，左右高度对齐、总宽仅 ~530px！
    //   - 3 列宽屏模式（大屏/超宽抽屉）：按 maxSiteCols 自动网格折行，超过 3 个子域自动换到下一排。
    type PlacedSite = { spec: ReturnType<typeof buildSiteSpec>; rx: number; ry: number };
    const placedSites: PlacedSite[] = [];
    let sitesBlockW = 0;
    let sitesBlockH = 0;

    if (maxSiteCols === 2 && mainSpecs.length === 1 && subSpecs.length >= 1) {
      const leftSpec = mainSpecs[0];
      placedSites.push({ spec: leftSpec, rx: 0, ry: 0 });
      const rightColX = leftSpec.w + SITE_GAP;
      let rightY = 0;
      const firstTwoSubs = subSpecs.slice(0, 2);
      for (const sub of firstTwoSubs) {
        placedSites.push({ spec: sub, rx: rightColX, ry: rightY });
        rightY += sub.h + 14;
      }
      const topPairH = Math.max(leftSpec.h, Math.max(0, rightY - 14));
      sitesBlockW = leftSpec.w + SITE_GAP + Math.max(...firstTwoSubs.map((s) => s.w));
      let extraY = topPairH + SITE_GAP;
      const restSubs = subSpecs.slice(2);
      for (let i = 0; i < restSubs.length; i += 2) {
        const row = restSubs.slice(i, i + 2);
        let rx = 0;
        let rowH = 0;
        for (const item of row) {
          placedSites.push({ spec: item, rx, ry: extraY });
          rx += item.w + SITE_GAP;
          rowH = Math.max(rowH, item.h);
        }
        sitesBlockW = Math.max(sitesBlockW, rx - SITE_GAP);
        extraY += rowH + SITE_GAP;
      }
      sitesBlockH = restSubs.length > 0 ? extraY - SITE_GAP : topPairH;
    } else {
      const allSpecs = [...mainSpecs, ...subSpecs];
      let curX = 0;
      let curY = 0;
      let rowH = 0;
      let colCount = 0;
      for (const sp of allSpecs) {
        if (colCount > 0 && (colCount >= maxSiteCols || curX + sp.w > targetW)) {
          sitesBlockW = Math.max(sitesBlockW, curX - SITE_GAP);
          curY += rowH + SITE_GAP;
          curX = 0;
          rowH = 0;
          colCount = 0;
        }
        placedSites.push({ spec: sp, rx: curX, ry: curY });
        curX += sp.w + SITE_GAP;
        rowH = Math.max(rowH, sp.h);
        colCount += 1;
      }
      sitesBlockW = Math.max(sitesBlockW, Math.max(0, curX - SITE_GAP));
      sitesBlockH = curY + rowH;
    }

    // 内网与后台服务层：按当前容器宽度自动折行（2 列或 3 列）
    const internalCols = Math.max(
      1,
      Math.min(maxSiteCols, Math.min(topo.internalServices.length || 1, Math.floor((targetW - 24 + GAP_X) / (CARD_W + GAP_X)))),
    );
    const internalBlockW =
      topo.internalServices.length > 0
        ? internalCols * CARD_W + (internalCols - 1) * GAP_X + SITE_PAD * 2
        : 0;

    // 数据与统一战线隔离层：左框 2 列网格（展开未引用实例时向下增行，绝不横向撑爆！）+ 右框单列（草稿镜像也向下叠放）
    const shownInfra = expandUnref ? [...topo.referencedInfra, ...topo.unreferencedInfra] : topo.referencedInfra;
    const INFRA_W = compactCols ? 138 : 166;
    const INFRA_GAP = compactCols ? 10 : 12;
    const infraCols = Math.min(wideScreen ? 3 : 2, Math.max(1, shownInfra.length));
    const leftDataW = Math.max(296, infraCols * INFRA_W + (infraCols - 1) * INFRA_GAP + 24);
    const rightDataW = compactCols ? 176 : 208;
    const dataBlockW = leftDataW + SITE_GAP + rightDataW;

    const naturalW = Math.max(compactCols ? 510 : 548, sitesBlockW + 24, internalBlockW + 24, dataBlockW + 24);
    const entryBox: SpatialBox = { id: 'entry', x: (naturalW - 260) / 2, y: 12, w: 260, h: 58 };

    const siteOriginX = (naturalW - sitesBlockW) / 2;
    const siteOriginY = 92;

    for (const ps of placedSites) {
      const fx = siteOriginX + ps.rx;
      const fy = siteOriginY + ps.ry;
      siteFrames.push({ group: ps.spec.group, x: fx, y: fy, w: ps.spec.w, h: ps.spec.h });
      let cy = fy + 28;
      if (ps.spec.group.shell) {
        const sh = cardHeightOf(ps.spec.group.shell);
        serviceBoxes.set(ps.spec.group.shell, {
          id: ps.spec.group.shell,
          x: fx + (ps.spec.w - CARD_W) / 2,
          y: cy,
          w: CARD_W,
          h: sh,
        });
        cy += sh + (ps.spec.memberRows.length > 0 ? 32 : 0);
      }
      for (const row of ps.spec.memberRows) {
        const rw = row.length * CARD_W + (row.length - 1) * GAP_X;
        const startX = fx + (ps.spec.w - rw) / 2;
        const rh = Math.max(...row.map(cardHeightOf));
        row.forEach((id, idx) => {
          serviceBoxes.set(id, {
            id,
            x: startX + idx * (CARD_W + GAP_X),
            y: cy,
            w: CARD_W,
            h: cardHeightOf(id),
          });
        });
        cy += rh + 14;
      }
    }

    let cursorY = siteOriginY + sitesBlockH + 26;
    let internalFrame: { x: number; y: number; w: number; h: number } | null = null;
    if (topo.internalServices.length > 0) {
      const ix = (naturalW - internalBlockW) / 2;
      const intRows: string[][] = [];
      for (let i = 0; i < topo.internalServices.length; i += internalCols) {
        intRows.push(topo.internalServices.slice(i, i + internalCols));
      }
      let iy = cursorY + 26;
      for (const r of intRows) {
        const rw = r.length * CARD_W + (r.length - 1) * GAP_X;
        const startX = ix + (internalBlockW - rw) / 2;
        const rh = Math.max(...r.map(cardHeightOf));
        r.forEach((id, idx) => {
          serviceBoxes.set(id, { id, x: startX + idx * (CARD_W + GAP_X), y: iy, w: CARD_W, h: cardHeightOf(id) });
        });
        iy += rh + 12;
      }
      internalFrame = { x: ix, y: cursorY, w: internalBlockW, h: iy - 12 + SITE_PAD - cursorY };
      cursorY = internalFrame.y + internalFrame.h + 26;
    }

    const INFRA_H = 88;
    const infraRowCount = Math.max(1, Math.ceil(shownInfra.length / infraCols));
    const previewIso = branchIso.state === 'idle' && draftIsoCount > 0;
    const isoMirrorList = topo.isoMirrorInfra;
    const estIsoContentH = previewIso
      ? Math.max(1, isoMirrorList.length) * INFRA_H + Math.max(0, isoMirrorList.length - 1) * 10
      : branchIso.state === 'partial'
        ? 156
        : branchIso.state === 'done'
          ? 142
          : branchIso.state === 'cloning' || branchIso.state === 'switching'
            ? 104
            : INFRA_H;
    const rightContentH = Math.max(estIsoContentH, isoZoneH);
    const leftDataH = Math.max(132, 34 + infraRowCount * INFRA_H + (infraRowCount - 1) * 10 + 14);
    const rightDataH = Math.max(132, 32 + rightContentH + 16);

    const dataStartX = (naturalW - dataBlockW) / 2;
    const leftDataFrame = { x: dataStartX, y: cursorY, w: leftDataW, h: leftDataH };
    const rightDataFrame = { x: dataStartX + leftDataW + SITE_GAP, y: cursorY, w: rightDataW, h: rightDataH };

    const infraBoxes = new Map<string, SpatialBox>();
    shownInfra.forEach((inf, idx) => {
      const r = Math.floor(idx / infraCols);
      const c = idx % infraCols;
      infraBoxes.set(inf.id, {
        id: inf.id,
        x: leftDataFrame.x + 12 + c * (INFRA_W + INFRA_GAP),
        y: leftDataFrame.y + 32 + r * (INFRA_H + 10),
        w: INFRA_W,
        h: INFRA_H,
      });
    });

    // 当右侧留白足够放下 124px 缩略图时无需额外纵向留空；仅在窄屏右框贴近右缘时向下留出安全边距
    const approxScale = Math.min(1, Math.max(320, hostSize.w - 20) / naturalW);
    const rightMarginPx = (hostSize.w - dataBlockW * approxScale) / 2;
    const minimapOverlapsRightBox = showMinimap && rightMarginPx < 138;
    const rightBottomWithMinimap = rightDataFrame.h + (minimapOverlapsRightBox ? 84 : 16);
    const naturalH = cursorY + Math.max(leftDataFrame.h + 16, rightBottomWithMinimap);

    return {
      naturalW,
      naturalH,
      maxSiteCols,
      entryBox,
      siteFrames,
      internalFrame,
      serviceBoxes,
      leftDataFrame,
      rightDataFrame,
      infraBoxes,
      shownInfra,
      isoMirrorList,
      INFRA_W,
      INFRA_H,
    };
  }, [
    topo,
    hostSize.w,
    fullscreen,
    replicaSets,
    draftSteps,
    expandUnref,
    branchIso.state,
    draftIsoCount,
    showMinimap,
    isoZoneH,
  ]);

  const availW = Math.max(320, hostSize.w - 20);
  const widthFitScale = Math.min(1, availW / layout.naturalW);
  // 容器高度随纵向展开内容平滑自适应（480~1080px）；全屏弹窗中直接采用受限 flex 视口实测高度，避免工具栏折行引起测高反馈循环
  const viewportH = fullscreen
    ? Math.max(320, hostSize.h)
    : Math.min(1080, Math.max(480, Math.ceil(layout.naturalH * widthFitScale) + 20));
  const fitScale = useMemo(() => {
    const hScale = (viewportH - 16) / layout.naturalH;
    return Math.min(1, Math.min(widthFitScale, hScale));
  }, [widthFitScale, viewportH, layout.naturalH]);

  const scale = wheelScale ?? (zoomMode === 'fit' ? fitScale : Number(zoomMode) / 100);
  const activePanEl = fullscreen ? modalPanEl : inlinePanEl;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const fitScaleRef = useRef(fitScale);
  fitScaleRef.current = fitScale;

  useEffect(() => {
    if (!activePanEl) return undefined;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setWheelScale((cur) => computeNextWheelScale(cur ?? scaleRef.current, fitScaleRef.current, e.deltaY));
    };
    activePanEl.addEventListener('wheel', onWheel, { passive: false });
    return () => activePanEl.removeEventListener('wheel', onWheel);
  }, [activePanEl]);
  const centeredOffset = useMemo(
    () => ({
      x: Math.max(10, (hostSize.w - layout.naturalW * scale) / 2),
      y: Math.max(10, (viewportH - layout.naturalH * scale) / 2),
    }),
    [hostSize.w, viewportH, layout.naturalW, layout.naturalH, scale],
  );

  useEffect(() => {
    setPan({ x: 0, y: 0 });
    setWheelScale(null);
  }, [zoomMode]);

  const tx = centeredOffset.x + pan.x;
  const ty = centeredOffset.y + pan.y;
  const previewIso = branchIso.state === 'idle' && draftIsoCount > 0;

  const smoothCurve = (x1: number, y1: number, x2: number, y2: number) => {
    const dy = Math.max(26, Math.abs(y2 - y1) * 0.48);
    return `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
  };

  /* ── 手机 375px 窄屏回退：1:1 原生单列纵向拓扑流（遵守 mobile-layout-fallback 规则） ── */
  const renderPhoneFlow = () => (
    <div
      ref={inlineRef}
      data-testid="runtime-zoom-stage"
      data-layout-mode="phone-flow"
      className="flex flex-col gap-2.5 rounded-xl border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-3"
    >
      <div className="flex items-center gap-2.5 rounded-xl border-[1.5px] border-[hsl(var(--hairline-strong))] bg-background px-3 py-2">
        <span
          className="inline-flex cds-stage-badge-gw shrink-0 items-center justify-center rounded-md cds-stage-text-sm font-extrabold"
          style={{ background: tone('--badge-gw'), color: 'hsl(var(--badge-ink))' }}
        >
          GW
        </span>
        <div className="min-w-0 flex-1">
          <div className="cds-stage-text-lg font-bold text-foreground">公网入口网关</div>
          <div className="truncate font-mono cds-stage-text-sm text-muted-foreground">{topo.entryHost}</div>
        </div>
      </div>

      {entries.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {entries.slice(0, 3).map((e) => (
            <a
              key={e.url}
              href={e.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 max-w-full items-center gap-1 rounded-md border border-ok/45 bg-ok-soft px-2.5 cds-stage-text-sm font-medium text-[hsl(var(--ok-ink))]"
            >
              <span className="truncate">{e.name}</span>
              <ExternalLink className="h-3.5 w-3.5 shrink-0" />
            </a>
          ))}
        </div>
      ) : null}

      {topo.siteGroups.map((site) => (
        <div
          key={site.id}
          className="flex flex-col gap-2 rounded-xl border border-dashed border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))]/45 p-2.5"
        >
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-bold text-foreground">{site.title}</span>
            <span className="cds-stage-text-sm text-muted-foreground">{site.subtitle}</span>
          </div>
          {site.shell ? (
            <ServiceRuntimeCard
              pid={site.shell}
              node={topo.nodeById.get(site.shell)}
              hostPort={services?.[site.shell]?.hostPort}
              serviceStatus={services?.[site.shell]?.status}
              rs={replicaSets[site.shell]}
              candidates={candidates[site.shell] ?? []}
              memberLimit={memberLimit}
              previewUrl={previewUrl}
              conflicts={topo.conflictsOf(site.shell)}
              draftSteps={draftSteps}
              selected={selected === site.shell}
              dimmed={selected !== null && !neighbors.has(site.shell)}
              picking={pickingFor === site.shell}
              routeTag={site.kind === 'main' ? '/' : `${site.subdomain}.*`}
              onSelect={() => toggleSelect(site.shell!)}
              onAction={onAction}
              onRemoveAction={onRemoveAction}
              onPickHistory={() => onPickHistory(site.shell!)}
              onRunProbe={() => onRunProbe(site.shell!)}
            />
          ) : null}
          {site.members.map((m) => (
            <ServiceRuntimeCard
              key={m.id}
              pid={m.id}
              node={topo.nodeById.get(m.id)}
              hostPort={services?.[m.id]?.hostPort}
              serviceStatus={services?.[m.id]?.status}
              rs={replicaSets[m.id]}
              candidates={candidates[m.id] ?? []}
              memberLimit={memberLimit}
              previewUrl={previewUrl}
              conflicts={topo.conflictsOf(m.id)}
              draftSteps={draftSteps}
              selected={selected === m.id}
              dimmed={selected !== null && !neighbors.has(m.id)}
              picking={pickingFor === m.id}
              routeTag={m.prefixes.join(' ') || '/api/'}
              onSelect={() => toggleSelect(m.id)}
              onAction={onAction}
              onRemoveAction={onRemoveAction}
              onPickHistory={() => onPickHistory(m.id)}
              onRunProbe={() => onRunProbe(m.id)}
            />
          ))}
        </div>
      ))}

      {topo.internalServices.length > 0 ? (
        <div className="flex flex-col gap-2 rounded-xl border border-dashed border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))]/45 p-2.5">
          <div className="text-xs font-bold text-foreground">内网与后台服务</div>
          {topo.internalServices.map((pid) => (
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
              selected={selected === pid}
              dimmed={selected !== null && !neighbors.has(pid)}
              picking={pickingFor === pid}
              routeTag="内网"
              onSelect={() => toggleSelect(pid)}
              onAction={onAction}
              onRemoveAction={onRemoveAction}
              onPickHistory={() => onPickHistory(pid)}
              onRunProbe={() => onRunProbe(pid)}
            />
          ))}
        </div>
      ) : null}

      <div className="flex flex-col gap-2 rounded-xl border border-dashed border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))]/45 p-2.5">
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="font-bold text-foreground">共享基础设施（已引用 {topo.referencedInfra.length}）</span>
          {topo.unreferencedInfra.length > 0 ? (
            <button
              type="button"
              data-testid="toggle-unref-infra"
              onClick={() => setExpandUnref((v) => !v)}
              className="rounded border border-[hsl(var(--hairline-strong))] bg-background px-2 py-0.5 cds-stage-text-sm font-medium text-foreground"
            >
              {expandUnref ? `收起未引用 (${topo.unreferencedInfra.length})` : `+${topo.unreferencedInfra.length} 未引用实例`}
            </button>
          ) : null}
        </div>
        {(expandUnref ? [...topo.referencedInfra, ...topo.unreferencedInfra] : topo.referencedInfra).length === 0 ? (
          <div className="rounded-lg border border-dashed border-[hsl(var(--hairline))] bg-background/60 px-3 py-3 text-center cds-stage-text-sm text-muted-foreground">
            本分支未引用共享基础设施
          </div>
        ) : (
          (expandUnref ? [...topo.referencedInfra, ...topo.unreferencedInfra] : topo.referencedInfra).map((inf) => {
            const isTargetDb = topo.isolatableDbIds.has(inf.id);
            return (
              <InfraStoreCard
                key={inf.id}
                item={inf}
                referenced={topo.referencedInfra.some((r) => r.id === inf.id)}
                isMainDb={inf.id === topo.mainDbId}
                locked={isTargetDb && (branchIso.state === 'done' || previewIso)}
                lockPending={previewIso}
              />
            );
          })
        )}
      </div>

      <div className="rounded-xl border border-dashed border-ok/55 bg-ok-soft/20 p-2.5">
        <div className="mb-2 text-xs font-bold text-foreground">统一战线隔离区</div>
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
          onRunAudit={() => onRunAudit()}
        />
      </div>
    </div>
  );

  /* ── 桌面/平板空间缩放导览画布（专属顶栏不压节点 + 屏幕自适应多列排布） ── */
  const renderDesktopZoomCanvas = (inModal = false) => (
    <div
      ref={inModal ? undefined : inlineRef}
      data-testid={inModal ? 'runtime-zoom-stage-modal' : 'runtime-zoom-stage'}
      data-layout-mode={`cols-${layout.maxSiteCols}`}
      className={`overflow-hidden rounded-xl border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] ${
        inModal ? 'flex min-h-0 flex-1 flex-col' : ''
      }`}
    >
      {/* 专属画布工具栏（独立于画布区上方，绝不遮挡任何拓扑节点） */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))]/90 px-3 py-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {entries.slice(0, 3).map((e) => (
            <a
              key={e.url}
              href={e.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 max-w-[10rem] items-center gap-1 rounded-md border border-ok/45 bg-ok-soft px-2.5 cds-stage-text-sm font-medium text-[hsl(var(--ok-ink))] transition-colors hover:border-ok"
              title={`${e.name}：${e.url}`}
            >
              <span className="truncate">{e.name}</span>
              <ExternalLink className="h-3.5 w-3.5 shrink-0" />
            </a>
          ))}
        </div>

        {/* 严格遵守导航规则：缩放只用一个下拉菜单，不摆「- 适应 +」三个散装按钮 */}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <select
            data-testid="zoom-select"
            aria-label="画布缩放比例"
            value={wheelScale ? 'custom' : zoomMode}
            onChange={(e) => {
              const val = e.target.value;
              if (val !== 'custom') {
                setWheelScale(null);
                setZoomMode(val as typeof zoomMode);
              }
            }}
            className="h-7 rounded-md border border-[hsl(var(--hairline-strong))] bg-background px-2 text-xs font-medium text-foreground outline-none focus:border-primary"
          >
            <option value="fit">适应屏幕 ({Math.round(fitScale * 100)}%)</option>
            <option value="100">100% 标准</option>
            <option value="115">115% 放大</option>
            <option value="130">130% 特大</option>
            <option value="85">85% 全景</option>
            {wheelScale ? <option value="custom">自定义 ({Math.round(wheelScale * 100)}%)</option> : null}
          </select>

          {pan.x !== 0 || pan.y !== 0 || wheelScale !== null ? (
            <button
              type="button"
              data-testid="reset-viewport-btn"
              onClick={() => {
                setPan({ x: 0, y: 0 });
                setWheelScale(null);
                setZoomMode('fit');
              }}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-[hsl(var(--hairline))] bg-background px-2 text-xs text-muted-foreground hover:text-foreground"
              title="重置缩放与居中位置"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              归中
            </button>
          ) : null}

          <button
            type="button"
            data-testid="toggle-minimap-btn"
            aria-label="切换缩略导览图"
            aria-pressed={showMinimap}
            onClick={() => setShowMinimap((v) => !v)}
            className={`inline-flex h-7 w-7 items-center justify-center rounded-md border transition-colors ${
              showMinimap
                ? 'border-primary/60 bg-primary/10 text-primary'
                : 'border-[hsl(var(--hairline))] bg-background text-muted-foreground hover:text-foreground'
            }`}
            title={showMinimap ? '隐藏右下角缩略导览图' : '显示右下角缩略导览图'}
          >
            <MapIcon className="h-4 w-4" />
          </button>

          {!fullscreen ? (
            <button
              type="button"
              data-testid="open-fullscreen-btn"
              aria-label="大屏查看画布"
              onClick={() => setFullscreen(true)}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[hsl(var(--hairline))] bg-background text-muted-foreground transition-colors hover:text-foreground"
              title="在全视口弹窗中展开画布"
            >
              <Maximize2 className="h-4 w-4" />
            </button>
          ) : null}
        </div>
      </div>

      {/* 可缩放与拖拽平移视口（带 data-pannable 标记，与 states.mjs 漫游画布规范对齐） */}
      <div
        ref={inModal ? bindModalViewport : setInlinePanEl}
        data-pannable="true"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest('[data-canvas-interactive]')) return;
          setDragging(true);
          dragOrigin.current = { mx: e.clientX, my: e.clientY, px: pan.x, py: pan.y };
        }}
        onPointerMove={(e) => {
          if (!dragging || !dragOrigin.current) return;
          setPan({
            x: dragOrigin.current.px + (e.clientX - dragOrigin.current.mx),
            y: dragOrigin.current.py + (e.clientY - dragOrigin.current.my),
          });
        }}
        onPointerUp={() => {
          setDragging(false);
          dragOrigin.current = null;
        }}
        onPointerLeave={() => {
          setDragging(false);
          dragOrigin.current = null;
        }}
        style={{
          height: inModal ? undefined : `${viewportH}px`,
          backgroundImage: 'radial-gradient(hsl(var(--hairline)) 1px, transparent 1px)',
          backgroundSize: '1.375rem 1.375rem',
          cursor: dragging ? 'grabbing' : 'grab',
        }}
        className={`relative w-full select-none overflow-hidden ${inModal ? 'min-h-0 flex-1' : ''}`}
      >
        <div
          data-canvas-stage="true"
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            width: layout.naturalW,
            height: layout.naturalH,
            transform: `translate(${tx}px, ${ty}px) scale(${scale})`,
            transformOrigin: '0 0',
            ['--stage-rem' as string]: `${CANVAS_UNIT_REM}px`,
          }}
        >
          <svg width={layout.naturalW} height={layout.naturalH} className="pointer-events-none absolute inset-0">
            <defs>
              <marker id="rtArr" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto">
                <path d="M0,0 L8,4 L0,8 z" fill="hsl(var(--hairline-strong))" />
              </marker>
              <marker id="rtArrCall" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto">
                <path d="M0,0 L8,4 L0,8 z" fill="hsl(var(--graph-call))" />
              </marker>
              <marker id="rtArrOk" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto">
                <path d="M0,0 L8,4 L0,8 z" fill="hsl(var(--ok))" />
              </marker>
            </defs>

            {/* 站点虚线框 */}
            {layout.siteFrames.map((sf) => (
              <g key={sf.group.id}>
                <rect
                  x={sf.x}
                  y={sf.y}
                  width={sf.w}
                  height={sf.h}
                  rx={14}
                  fill="hsl(var(--surface-raised))"
                  fillOpacity={0.44}
                  stroke="hsl(var(--hairline-strong))"
                  strokeWidth={1.2}
                  strokeDasharray="6 5"
                />
                <text x={sf.x + 12} y={sf.y + 18} fontSize="11.5" fontWeight="700" fill="hsl(var(--foreground))">
                  {sf.group.title}
                </text>
                <text
                  x={sf.x + sf.w - 12}
                  y={sf.y + 18}
                  fontSize="11"
                  textAnchor="end"
                  fill="hsl(var(--muted-foreground))"
                >
                  {sf.group.subtitle}
                </text>
              </g>
            ))}

            {/* 内网与后台服务框 */}
            {layout.internalFrame ? (
              <g>
                <rect
                  x={layout.internalFrame.x}
                  y={layout.internalFrame.y}
                  width={layout.internalFrame.w}
                  height={layout.internalFrame.h}
                  rx={14}
                  fill="hsl(var(--surface-raised))"
                  fillOpacity={0.44}
                  stroke="hsl(var(--hairline-strong))"
                  strokeWidth={1.2}
                  strokeDasharray="6 5"
                />
                <text
                  x={layout.internalFrame.x + 12}
                  y={layout.internalFrame.y + 18}
                  fontSize="11.5"
                  fontWeight="700"
                  fill="hsl(var(--foreground))"
                >
                  内网与后台服务
                </text>
                <text
                  x={layout.internalFrame.x + layout.internalFrame.w - 12}
                  y={layout.internalFrame.y + 18}
                  fontSize="11"
                  textAnchor="end"
                  fill="hsl(var(--muted-foreground))"
                >
                  容器网络内部调用
                </text>
              </g>
            ) : null}

            {/* 数据层左框与右框 */}
            <rect
              x={layout.leftDataFrame.x}
              y={layout.leftDataFrame.y}
              width={layout.leftDataFrame.w}
              height={layout.leftDataFrame.h}
              rx={14}
              fill="hsl(var(--surface-raised))"
              fillOpacity={0.44}
              stroke="hsl(var(--hairline-strong))"
              strokeWidth={1.3}
              strokeDasharray="6 5"
            />
            <text
              x={layout.leftDataFrame.x + 12}
              y={layout.leftDataFrame.y + 20}
              fontSize="11.5"
              fontWeight="700"
              fill="hsl(var(--foreground))"
            >
              共享基础设施（已引用 {topo.referencedInfra.length}）
            </text>

            <rect
              x={layout.rightDataFrame.x}
              y={layout.rightDataFrame.y}
              width={layout.rightDataFrame.w}
              height={layout.rightDataFrame.h}
              rx={14}
              fill="hsl(var(--surface-raised))"
              fillOpacity={0.44}
              stroke={previewIso ? 'hsl(var(--warn))' : 'hsl(var(--ok))'}
              strokeWidth={1.5}
              strokeDasharray="6 5"
            />
            <text
              x={layout.rightDataFrame.x + 12}
              y={layout.rightDataFrame.y + 20}
              fontSize="11.5"
              fontWeight="700"
              fill="hsl(var(--foreground))"
            >
              统一战线隔离区
            </text>

            {/* 入口 → 各站点壳连线 */}
            {topo.siteGroups.map((g) => {
              const targetId = g.shell ?? g.members[0]?.id;
              const tb = targetId ? layout.serviceBoxes.get(targetId) : undefined;
              if (!tb) return null;
              const active = selected === null || selected === 'entry' || selected === targetId;
              return (
                <path
                  key={`ent-${g.id}`}
                  d={smoothCurve(
                    layout.entryBox.x + layout.entryBox.w / 2,
                    layout.entryBox.y + layout.entryBox.h,
                    tb.x + tb.w / 2,
                    tb.y,
                  )}
                  fill="none"
                  stroke="hsl(var(--hairline-strong))"
                  strokeWidth={1.5}
                  opacity={active ? 0.85 : 0.16}
                  markerEnd="url(#rtArr)"
                />
              );
            })}

            {/* 壳 → 前缀成员连线 */}
            {topo.prefixEdges.map((pe) => {
              const a = layout.serviceBoxes.get(pe.from);
              const b = layout.serviceBoxes.get(pe.to);
              if (!a || !b) return null;
              const active = selected === null || selected === pe.from || selected === pe.to;
              return (
                <path
                  key={`pfx-${pe.from}-${pe.to}`}
                  d={smoothCurve(a.x + a.w / 2, a.y + a.h, b.x + b.w / 2, b.y)}
                  fill="none"
                  stroke="hsl(var(--hairline-strong))"
                  strokeWidth={1.6}
                  strokeDasharray={pe.viaConvention ? '4 4' : undefined}
                  opacity={active ? 0.9 : 0.16}
                  markerEnd="url(#rtArr)"
                />
              );
            })}

            {/* 服务间调用连线 */}
            {topo.svcEdges.map((se) => {
              const a = layout.serviceBoxes.get(se.from);
              const b = layout.serviceBoxes.get(se.to);
              if (!a || !b) return null;
              const active = selected === null || selected === se.from || selected === se.to;
              return (
                <path
                  key={`svc-${se.from}-${se.to}`}
                  d={smoothCurve(a.x + a.w / 2, a.y + a.h, b.x + b.w / 2, b.y)}
                  fill="none"
                  stroke="hsl(var(--graph-call))"
                  strokeWidth={1.6}
                  strokeDasharray="5 4"
                  opacity={active ? 0.82 : 0.14}
                  markerEnd="url(#rtArrCall)"
                />
              );
            })}

            {/* 服务 → 已引用存储连线 */}
            {topo.infraEdges.map((ie) => {
              const a = layout.serviceBoxes.get(ie.from);
              const ib = layout.infraBoxes.get(ie.to);
              if (!a || !ib) return null;
              const toIso = Boolean(replicaSets[ie.from]?.isolated) && topo.isolatableDbIds.has(ie.to);
              const targetX = toIso
                ? layout.rightDataFrame.x + layout.rightDataFrame.w / 2
                : ib.x + ib.w / 2;
              const targetY = toIso ? layout.rightDataFrame.y + 34 : ib.y;
              const active = selected === null || selected === ie.from || selected === `infra:${ie.to}`;
              return (
                <path
                  key={`inf-${ie.from}-${ie.to}`}
                  d={smoothCurve(a.x + a.w / 2, a.y + a.h, targetX, targetY)}
                  fill="none"
                  stroke={toIso ? 'hsl(var(--ok))' : 'hsl(var(--hairline-strong))'}
                  strokeWidth={toIso ? 1.8 : 1.3}
                  strokeDasharray="4 4"
                  opacity={active ? (toIso ? 0.88 : 0.48) : 0.12}
                  markerEnd={toIso ? 'url(#rtArrOk)' : undefined}
                />
              );
            })}
          </svg>

          {/* 入口网关卡片 */}
          <div
            data-canvas-interactive
            data-node="entry"
            onClick={() => toggleSelect('entry')}
            style={{
              position: 'absolute',
              left: layout.entryBox.x,
              top: layout.entryBox.y,
              width: layout.entryBox.w,
              height: layout.entryBox.h,
              opacity: selected !== null && !neighbors.has('entry') ? 0.32 : 1,
              borderColor: selected === 'entry' ? 'hsl(var(--primary))' : 'hsl(var(--hairline-strong))',
            }}
            className="flex cursor-pointer items-center gap-2.5 rounded-xl border-[1.5px] bg-background px-3 shadow-sm"
          >
            <span
              className="inline-flex cds-stage-badge-gw shrink-0 items-center justify-center rounded-md cds-stage-text-sm font-extrabold"
              style={{ background: tone('--badge-gw'), color: 'hsl(var(--badge-ink))' }}
            >
              GW
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="cds-stage-text-lg font-bold text-foreground">公网入口网关</span>
                <span className="h-1.5 w-1.5 rounded-full bg-ok" />
              </div>
              <div className="truncate font-mono cds-stage-text-sm text-muted-foreground" title={topo.entryHost}>
                {topo.entryHost}
              </div>
            </div>
          </div>

          {/* 服务运行卡片 */}
          {Array.from(layout.serviceBoxes.entries()).map(([pid, box]) => {
            const site = topo.siteGroups.find((g) => g.shell === pid || g.members.some((m) => m.id === pid));
            const memberInfo = site?.members.find((m) => m.id === pid);
            const routeTag = memberInfo
              ? memberInfo.prefixes.join(' ')
              : site?.kind === 'main'
                ? '/'
                : site?.subdomain
                  ? `${site.subdomain}.*`
                  : '内网';
            return (
              <div
                key={pid}
                data-canvas-interactive
                style={{ position: 'absolute', left: box.x, top: box.y, width: box.w }}
              >
                <ServiceRuntimeCard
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
                  selected={selected === pid}
                  dimmed={selected !== null && !neighbors.has(pid)}
                  picking={pickingFor === pid}
                  routeTag={routeTag}
                  onSelect={() => toggleSelect(pid)}
                  onAction={onAction}
                  onRemoveAction={onRemoveAction}
                  onPickHistory={() => onPickHistory(pid)}
                  onRunProbe={() => onRunProbe(pid)}
                />
              </div>
            );
          })}

          {/* 左框右上角「+N 未引用实例」折叠按钮（展开时向下增行，不加宽画布） */}
          {topo.unreferencedInfra.length > 0 ? (
            <button
              type="button"
              data-canvas-interactive
              data-testid="toggle-unref-infra"
              onClick={() => setExpandUnref((v) => !v)}
              style={{
                position: 'absolute',
                left: layout.leftDataFrame.x + layout.leftDataFrame.w - (UNREF_TOGGLE_W + 10),
                top: layout.leftDataFrame.y + 5,
                width: UNREF_TOGGLE_W,
              }}
              className="inline-flex cds-stage-btn-sm items-center justify-center gap-1 rounded-md border border-[hsl(var(--hairline-strong))] bg-background px-2 cds-stage-text-sm font-medium text-foreground transition-colors hover:border-primary"
              title={topo.unreferencedInfra.map((u) => u.name || u.id).join('、')}
            >
              {expandUnref ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
              <span className="truncate">
                {expandUnref ? `收起未引用 (${topo.unreferencedInfra.length})` : `+${topo.unreferencedInfra.length} 未引用实例`}
              </span>
            </button>
          ) : null}

          {/* 左侧基础设施卡片 */}
          {layout.shownInfra.length === 0 ? (
            <div
              style={{
                position: 'absolute',
                left: layout.leftDataFrame.x + 12,
                top: layout.leftDataFrame.y + 38,
                width: layout.leftDataFrame.w - 24,
              }}
              className="rounded-lg border border-dashed border-[hsl(var(--hairline))] bg-background/60 px-3 py-3.5 text-center cds-stage-text-sm text-muted-foreground"
            >
              本分支未引用共享基础设施
            </div>
          ) : (
            layout.shownInfra.map((inf) => {
              const box = layout.infraBoxes.get(inf.id);
              if (!box) return null;
              const isRef = topo.referencedInfra.some((r) => r.id === inf.id);
              const isTargetDb = topo.isolatableDbIds.has(inf.id);
              const isMain = inf.id === topo.mainDbId;
              return (
                <div
                  key={inf.id}
                  data-canvas-interactive
                  style={{ position: 'absolute', left: box.x, top: box.y, width: box.w }}
                >
                  <InfraStoreCard
                    item={inf}
                    referenced={isRef}
                    isMainDb={isMain}
                    locked={isTargetDb && (branchIso.state === 'done' || previewIso)}
                    lockPending={previewIso}
                    selected={selected === `infra:${inf.id}`}
                    dimmed={selected !== null && !neighbors.has(`infra:${inf.id}`)}
                    onClick={() => toggleSelect(`infra:${inf.id}`)}
                  />
                </div>
              );
            })
          )}

          {/* 右侧统一战线隔离区（单列紧凑排布，草稿镜像向下堆叠，永不横向撑宽画布） */}
          <div
            ref={inModal ? setModalIsoEl : setInlineIsoEl}
            data-canvas-interactive
            style={{
              position: 'absolute',
              left: layout.rightDataFrame.x + 12,
              top: layout.rightDataFrame.y + 32,
              width: layout.rightDataFrame.w - 24,
            }}
          >
            <IsolationZoneContent
              branchIso={branchIso}
              previewIso={previewIso}
              draftRevertCount={draftRevertCount}
              isoMirrorList={layout.isoMirrorList}
              mainDbId={topo.mainDbId}
              isolateTargets={isolateTargets}
              revertTargets={revertTargets}
              isolateAll={isolateAll}
              revertAll={revertAll}
              removeIsoDrafts={removeIsoDrafts}
              onRunAudit={() => onRunAudit()}
            />
          </div>
        </div>

        {/* 右下角紧凑缩略导览图（底部已预留 minimapClearance 安全区，不遮挡任何节点） */}
        {showMinimap ? (
          <div
            data-canvas-interactive
            data-testid="arch-minimap"
            onClick={(e) => {
              const svgEl = e.currentTarget.querySelector('svg');
              const rect = (svgEl ?? e.currentTarget).getBoundingClientRect();
              const { x: targetCanvasX, y: targetCanvasY } = mapMinimapClickToCanvas(
                e.clientX,
                e.clientY,
                rect,
                layout.naturalW,
                layout.naturalH,
              );
              const desiredTx = hostSize.w / 2 - targetCanvasX * scale;
              const desiredTy = viewportH / 2 - targetCanvasY * scale;
              setPan({ x: desiredTx - centeredOffset.x, y: desiredTy - centeredOffset.y });
            }}
            title="缩略导览图：点击任意位置快速居中视口"
            className="absolute bottom-2.5 right-2.5 z-20 hidden h-[4.5rem] w-[7.75rem] cursor-pointer overflow-hidden rounded-lg border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))]/92 shadow-md backdrop-blur sm:block"
          >
            <svg viewBox={`0 0 ${layout.naturalW} ${layout.naturalH}`} className="h-full w-full">
              <rect
                x={layout.entryBox.x}
                y={layout.entryBox.y}
                width={layout.entryBox.w}
                height={layout.entryBox.h}
                rx={10}
                fill="hsl(var(--badge-gw))"
              />
              {layout.siteFrames.map((sf) => (
                <rect
                  key={sf.group.id}
                  x={sf.x}
                  y={sf.y}
                  width={sf.w}
                  height={sf.h}
                  rx={12}
                  fill="hsl(var(--surface-sunken))"
                  stroke="hsl(var(--hairline-strong))"
                  strokeWidth={8}
                />
              ))}
              {Array.from(layout.serviceBoxes.values()).map((b) => (
                <rect
                  key={b.id}
                  x={b.x}
                  y={b.y}
                  width={b.w}
                  height={b.h}
                  rx={8}
                  fill="hsl(var(--info))"
                  fillOpacity={0.78}
                />
              ))}
              <rect
                x={layout.leftDataFrame.x}
                y={layout.leftDataFrame.y}
                width={layout.leftDataFrame.w}
                height={layout.leftDataFrame.h}
                rx={12}
                fill="hsl(var(--ok))"
                fillOpacity={0.35}
              />
              <rect
                x={layout.rightDataFrame.x}
                y={layout.rightDataFrame.y}
                width={layout.rightDataFrame.w}
                height={layout.rightDataFrame.h}
                rx={12}
                fill="hsl(var(--warn))"
                fillOpacity={0.3}
              />
              <rect
                x={Math.max(0, -tx / scale)}
                y={Math.max(0, -ty / scale)}
                width={Math.min(layout.naturalW, hostSize.w / scale)}
                height={Math.min(layout.naturalH, viewportH / scale)}
                fill="hsl(var(--primary) / 0.14)"
                stroke="hsl(var(--primary))"
                strokeWidth={12}
                rx={10}
              />
            </svg>
          </div>
        ) : null}
      </div>
    </div>
  );

  return (
    <>
      <StageChrome
        props={props}
        badgeText={`${profileIds.length} 容器 · 屏幕比例自适应画布（已引用 ${topo.referencedInfra.length} 存储${
          topo.unreferencedInfra.length > 0 ? ` · 折叠 ${topo.unreferencedInfra.length} 无关实例` : ''
        }）`}
        footerHint="按当前视口比例自动分列排布，避免超宽横条；支持缩放菜单、Ctrl+滚轮无级缩放、拖拽平移、点击节点高亮链路与右下角缩略导览。"
      >
        {isPhoneFlow ? renderPhoneFlow() : renderDesktopZoomCanvas()}
      </StageChrome>
      <FullscreenStageModal open={fullscreen} title="分支运行架构 · 全屏缩放导览画布" onClose={() => setFullscreen(false)}>
        {renderDesktopZoomCanvas(true)}
      </FullscreenStageModal>
    </>
  );
}

/* ============================================================================
 * 项目级整组复制集视图（同步采用屏幕自适应网格 + 引用聚焦数据层，消除原版 2788px 横铺）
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

  const topo = useMemo(() => parseTopology(profileIds, graph, infra, previewUrl), [profileIds, graph, infra, previewUrl]);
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

  const shownInfra = expandUnref ? [...topo.referencedInfra, ...topo.unreferencedInfra] : topo.referencedInfra;

  return (
    <StageChrome
      props={props}
      badgeText={`入口 → 项目整组 (${profileIds.length} 容器) → 基础设施${groupCount > 0 ? ` · 整组副本 x${groupCount}` : ''}${uneven ? ' · 各容器副本数不齐' : ''}`}
      footerHint="项目级模式：以整套项目为单位一键横向复制全部容器，底部数据层按本分支真实引用收敛排布，零超宽溢出。"
    >
      <div
        data-testid="runtime-project-stage"
        className="flex flex-col gap-3 rounded-xl border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-3 sm:p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 rounded-xl border-[1.5px] border-[hsl(var(--hairline-strong))] bg-background px-3.5 py-2 shadow-sm">
            <span
              className="inline-flex cds-stage-badge-gw items-center justify-center rounded-md cds-stage-text-sm font-extrabold"
              style={{ background: tone('--badge-gw'), color: 'hsl(var(--badge-ink))' }}
            >
              GW
            </span>
            <div>
              <div className="cds-stage-text-lg font-bold text-foreground">公网入口网关</div>
              <div className="font-mono cds-stage-text-sm text-muted-foreground">{topo.entryHost}</div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {entries.slice(0, 3).map((e) => (
              <a
                key={e.url}
                href={e.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-7 items-center gap-1 rounded-md border border-ok/45 bg-ok-soft px-2.5 cds-stage-text-sm font-medium text-[hsl(var(--ok-ink))]"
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

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          <div className="rounded-xl border-[1.5px] border-[hsl(var(--hairline-strong))] bg-background p-3 text-xs shadow-sm">
            <div className="flex items-center gap-2 cds-stage-text-lg font-bold">
              <span
                className="inline-flex cds-stage-badge items-center justify-center rounded-md cds-stage-text-sm font-extrabold"
                style={{ background: tone('--badge-web'), color: 'hsl(var(--badge-ink))' }}
              >
                PRJ
              </span>
              <span>项目主实例组</span>
            </div>
            <div
              className={`mt-1 flex items-center gap-1.5 cds-stage-text-sm ${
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
                    className="flex h-6 items-center gap-1.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/55 px-2 cds-stage-text-sm"
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />
                    <span className="min-w-0 flex-1 truncate font-mono">{pid}</span>
                    {services?.[pid]?.hostPort ? (
                      <span className="font-mono cds-stage-text-sm text-muted-foreground">:{services[pid].hostPort}</span>
                    ) : st !== 'running' ? (
                      <span className="font-mono cds-stage-text-sm text-muted-foreground">{st}</span>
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
                className={`rounded-xl border-[1.5px] bg-background p-3 text-xs shadow-sm ${
                  danger ? 'border-destructive/65' : 'border-info/55'
                }`}
              >
                <div className="flex items-center gap-2 cds-stage-text-lg font-bold">
                  <span
                    className="inline-flex cds-stage-badge items-center justify-center rounded-md cds-stage-text-sm font-extrabold"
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
                      className={`rounded border px-1.5 py-0.5 font-mono cds-stage-text-sm font-semibold ${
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
                <div className={`mt-1 flex items-center gap-1.5 cds-stage-text-sm ${danger ? 'font-semibold text-destructive' : 'text-muted-foreground'}`}>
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
                        className="flex h-6 items-center gap-1.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/55 px-2 cds-stage-text-sm"
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />
                        <span className="min-w-0 flex-1 truncate font-mono">{pid}</span>
                        <span className="font-mono cds-stage-text-sm text-muted-foreground">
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
              className="rounded-xl border-[1.5px] border-dashed border-warn/70 bg-warn-soft/30 p-3 text-xs"
            >
              <div className="flex items-center gap-2 cds-stage-text-lg font-bold text-[hsl(var(--warn-ink))]">
                <span
                  className="inline-flex cds-stage-badge items-center justify-center rounded-md cds-stage-text-sm font-extrabold"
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
                    className="flex h-6 items-center gap-1.5 rounded-md border border-warn/40 bg-background/70 px-2 cds-stage-text-sm text-[hsl(var(--warn-ink))]"
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-warn" />
                    <span className="min-w-0 flex-1 truncate font-mono">{pid}</span>
                    <span className="font-mono cds-stage-text-sm">待创建</span>
                  </div>
                ))}
              </div>
            </div>
          ))}

          <button
            type="button"
            data-testid="add-project-group-btn"
            onClick={addGroup}
            className="flex min-h-[10.5rem] flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed border-info/50 bg-info-soft/40 p-4 text-xs font-semibold text-info transition-colors hover:border-info hover:bg-info-soft"
          >
            <Plus className="h-5 w-5" />
            <span>新增整组副本</span>
            <span className="cds-stage-text-sm font-normal text-muted-foreground">
              {profileIds.length} 个容器同步各起 1 个副本（进变更清单）
            </span>
          </button>
        </div>

        {/* 数据与统一战线隔离双栏 */}
        <div className="flex flex-col gap-3 lg:grid lg:grid-cols-[minmax(0,1.35fr)_minmax(13.75rem,0.85fr)]">
          <div className="rounded-xl border border-dashed border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))]/45 p-3">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-bold text-foreground">
                共享基础设施（已引用 {topo.referencedInfra.length}）
              </span>
              {topo.unreferencedInfra.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setExpandUnref((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-md border border-[hsl(var(--hairline-strong))] bg-background px-2 py-1 cds-stage-text-sm font-medium text-foreground"
                >
                  {expandUnref ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  {expandUnref ? `收起未引用 (${topo.unreferencedInfra.length})` : `+${topo.unreferencedInfra.length} 未引用实例`}
                </button>
              ) : null}
            </div>
            {shownInfra.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[hsl(var(--hairline))] bg-background/60 px-3 py-3.5 text-center cds-stage-text-sm text-muted-foreground">
                本分支未引用共享基础设施
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {shownInfra.map((inf) => {
                  const isTargetDb = topo.isolatableDbIds.has(inf.id);
                  return (
                    <InfraStoreCard
                      key={inf.id}
                      item={inf}
                      referenced={topo.referencedInfra.some((r) => r.id === inf.id)}
                      isMainDb={inf.id === topo.mainDbId}
                      locked={isTargetDb && (branchIso.state === 'done' || previewIso)}
                      lockPending={previewIso}
                    />
                  );
                })}
              </div>
            )}
          </div>

          <div
            className={`flex flex-col justify-between rounded-xl border border-dashed p-3 ${
              previewIso || branchIso.state === 'cloning' || branchIso.state === 'switching' || branchIso.state === 'partial'
                ? 'border-warn/70 bg-warn-soft/30'
                : 'border-ok/55 bg-ok-soft/25'
            }`}
          >
            <div className="mb-2 text-xs font-bold text-foreground">统一战线隔离区</div>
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
              onRunAudit={() => onRunAudit()}
            />
          </div>
        </div>
      </div>
    </StageChrome>
  );
}
