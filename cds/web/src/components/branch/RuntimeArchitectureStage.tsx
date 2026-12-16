/* RuntimeArchitectureStage — 分支运行全景有向架构画布（子系统归拢 + 局部压缩 + 正交总线收敛版）：
 *   1. 排列方式（一眼分清什么是一个整体）：按服务端 service-graph 的站点与独占调用链，将「对外站点壳 + 前缀接口 + 专属内网跟班」自动聚合成独立业务集群框（如 PRD Agent 主站框、LLM Gateway 子站框），单服务子域合入「独立子域站点组」，后台 JOB 容器合入「后台 Worker 集群」，跨站共用容器入「共享内网服务」，底部整合「数据底座与统一战线隔离」。
 *   2. 局部压缩（全景一屏尽收眼底）：单实例卡片紧凑定高且保证 24 字符长服务名零截断，仅在存在多版本副本或变更草稿时按需纵向展开权重行；>=3 容器的集群框支持一键局部折叠为摘要胶囊；未引用临时存储默认折叠进「+N 未引用」。
 *   3. 线条收敛（正交圆角汇聚总线 · 零穿卡）：废除跨屏斜向穿卡贝塞尔曲线，全部有向流向线收敛为走专用通道槽的正交圆角主干总线（网关分发 T 型总线、框内中央走廊前缀树、层间跨集群调用槽、底部数据读写汇聚主干与隔离副本库分流线），支持适应屏幕自适应缩放、Ctrl/Cmd+滚轮无级缩放、缩略导览图、大屏弹窗及单点点击追流高亮。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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
  onSelectService?: (profileId: string) => void;
}

const ROLE_BADGE: Record<ServiceRoleView, string> = { web: 'WEB', api: 'API', worker: 'JOB' };
const ROLE_TOKEN: Record<ServiceRoleView, string> = { web: '--badge-web', api: '--badge-api', worker: '--badge-job' };
const tone = (token: string, alpha?: number): string =>
  alpha === undefined ? `hsl(var(${token}))` : `hsl(var(${token}) / ${alpha})`;

/** 画布设计单位转 rem（16 单位 = 1rem）：SVG viewBox 与 DOM 卡片在 80%/85%/100% 全站尺度下 0 误差同步缩放 */
const toRem = (u: number): string => `${(u / 16).toFixed(4)}rem`;

const DOT_CANVAS_STYLE = {
  backgroundImage: 'radial-gradient(hsl(var(--hairline-strong) / 0.65) 1px, transparent 1px)',
  backgroundSize: '1.5rem 1.5rem',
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

/** 单调滚轮缩放步进：缩小手势上界受当前比例约束，低 fitScale 大拓扑下不会反向跳大 */
export function computeNextWheelScale(currentScale: number, fitScale: number, deltaY: number): number {
  const safeCurrent = Number.isFinite(currentScale) && currentScale > 0 ? currentScale : 1;
  const safeFit = Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 1;
  const fitFloor = Math.max(0.08, Math.floor(safeFit * 85) / 100);
  const minScale = Math.min(0.75, safeCurrent, fitFloor);
  const maxScale = Math.max(1.85, safeCurrent);
  const step = deltaY < 0 ? 0.08 : -0.08;
  const raw = Math.round((safeCurrent + step) * 100) / 100;
  if (step < 0) return Math.min(safeCurrent, Math.max(minScale, raw));
  return Math.max(safeCurrent, Math.min(maxScale, raw));
}

/** 缩略导览图 xMidYMid meet 等比留白坐标换算 */
export function mapMinimapClickToCanvas(
  offsetX: number,
  offsetY: number,
  boxW: number,
  boxH: number,
  canvasW: number,
  canvasH: number,
): { x: number; y: number } {
  if (boxW <= 0 || boxH <= 0 || canvasW <= 0 || canvasH <= 0) return { x: 0, y: 0 };
  const scale = Math.min(boxW / canvasW, boxH / canvasH);
  const drawnW = canvasW * scale;
  const drawnH = canvasH * scale;
  const padX = (boxW - drawnW) / 2;
  const padY = (boxH - drawnH) / 2;
  const x = Math.max(0, Math.min(canvasW, (offsetX - padX) / scale));
  const y = Math.max(0, Math.min(canvasH, (offsetY - padY) / scale));
  return { x, y };
}

/** 缩略图点击居中换算：transformOrigin 为 'top center'，按实测可见视口中线计算 panX / panY */
export function computeMinimapPanOffset(params: {
  ptX: number;
  ptY: number;
  canvasW: number;
  visibleCenterY: number;
  stageTopOffsetPx: number;
  rootRemPx: number;
  effectiveScale: number;
}): { x: number; y: number } {
  const { ptX, ptY, canvasW, visibleCenterY, stageTopOffsetPx, rootRemPx, effectiveScale } = params;
  const x = Math.round(((canvasW / 2 - ptX) / 16) * rootRemPx * effectiveScale);
  const y = Math.round(visibleCenterY - stageTopOffsetPx - (ptY / 16) * rootRemPx * effectiveScale);
  return { x, y };
}

/* ============================================================================
 * 1. 拓扑解析与业务整体归拢（纯函数，保证全量 profileId 唯一落位且零遗漏）
 * ============================================================================ */
export interface AttachedInternalItem {
  id: string;
  calledBy: string[];
}

export interface SiteGroup {
  id: string;
  kind: 'main' | 'subdomain';
  subdomain?: string;
  title: string;
  subtitle: string;
  shell?: string;
  shellInferred?: boolean;
  members: Array<{ id: string; prefixes: string[]; viaConvention: boolean }>;
  /** 仅被该站点内部独占调用的内网服务（同框纵向串联成一个业务整体） */
  attached: AttachedInternalItem[];
}

export interface GroupedServiceItem {
  id: string;
  routeLabel: string;
  inferred?: boolean;
}

export type ClusterKind = 'composite-site' | 'subsite-grid' | 'worker-grid' | 'internal-grid';

export interface ArchitectureCluster {
  id: string;
  kind: ClusterKind;
  band: 1 | 2;
  isPublicEntry: boolean;
  subdomain?: string;
  title: string;
  subtitle: string;
  site?: SiteGroup;
  items: GroupedServiceItem[];
  allServiceIds: string[];
}

export interface ParsedTopology {
  entryHost: string;
  nodeById: Map<string, GraphNodeView>;
  siteGroups: SiteGroup[];
  /** 主域名及带前缀成员或带专属内网跟班的完整业务站点 */
  stackedSites: SiteGroup[];
  /** 单服务非 Worker 独立子域 */
  subsiteServices: GroupedServiceItem[];
  /** 后台 Worker 任务组 */
  workerServices: GroupedServiceItem[];
  /** 原始未挂站点的内网服务 ID（兼容既有字段） */
  internalServices: string[];
  /** 未被单一站点独占的公共/游离内网服务 */
  internalServiceItems: GroupedServiceItem[];
  /** 全景架构图按业务整体归拢后的集群框列表（MECE 覆盖全部 profileIds） */
  clusters: ArchitectureCluster[];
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
    .filter((site) =>
      site.shellId ? profileIds.includes(site.shellId) : site.members.some((m) => profileIds.includes(m.id)),
    )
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
      const title = site.kind === 'main' ? '主站' : `子站 · ${site.subdomain}`;
      const subtitle =
        site.kind === 'main'
          ? site.shellSource === 'convention'
            ? '壳按名兜底 / · 前缀分流'
            : '壳承接 / · 前缀分流'
          : '独立子域站点';
      return {
        id: site.id,
        kind: site.kind,
        subdomain: site.subdomain,
        title,
        subtitle,
        shell,
        shellInferred: site.kind === 'main' && site.shellSource === 'convention',
        members,
        attached: [],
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
    .filter((e) => profileIds.includes(e.from) && profileIds.includes(e.to) && e.from !== e.to);

  const internalServices = profileIds.filter((id) => !placed.has(id));
  const isWorkerRole = (pid: string): boolean => nodeById.get(pid)?.role === 'worker';

  // 图可达性不动点归拢：支持站点独占的子系统环路（如 api -> A <-> B），只要可达源唯一且属于某站点即整组归入该站点
  const unroutedPool = new Set(internalServices.filter((id) => !isWorkerRole(id)));
  const siteById = new Map(siteGroups.map((g) => [g.id, g]));
  const reachSources = new Map<string, Set<string>>();
  const bfsDist = new Map<string, number>();
  const bfsQueue: string[] = [];

  const routedNodeIds = new Set<string>();
  for (const g of siteGroups) {
    if (g.shell) {
      routedNodeIds.add(g.shell);
      reachSources.set(g.shell, new Set([g.id]));
      bfsDist.set(g.shell, 0);
      bfsQueue.push(g.shell);
    }
    for (const m of g.members) {
      routedNodeIds.add(m.id);
      reachSources.set(m.id, new Set([g.id]));
      bfsDist.set(m.id, 0);
      bfsQueue.push(m.id);
    }
  }
  for (const pid of internalServices) {
    if (isWorkerRole(pid)) {
      reachSources.set(pid, new Set(['__worker__']));
    } else {
      const hasCaller = rawSvcEdges.some((e) => e.to === pid);
      reachSources.set(pid, hasCaller ? new Set() : new Set(['__root__']));
    }
  }

  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift()!;
    const d = bfsDist.get(cur) ?? 0;
    for (const e of rawSvcEdges) {
      if (e.from === cur && !bfsDist.has(e.to)) {
        bfsDist.set(e.to, d + 1);
        bfsQueue.push(e.to);
      }
    }
  }

  const propagateReach = () => {
    let reachChanged = true;
    while (reachChanged) {
      reachChanged = false;
      for (const e of rawSvcEdges) {
        if (routedNodeIds.has(e.to)) continue;
        const fromTags = reachSources.get(e.from);
        const toTags = reachSources.get(e.to);
        if (!fromTags || !toTags) continue;
        for (const tag of fromTags) {
          if (!toTags.has(tag)) {
            toTags.add(tag);
            reachChanged = true;
          }
        }
      }
    }
  };
  propagateReach();

  // 无外部根的内网孤立环路（第一轮传播后标签仍为空）打上独立环路源标记并二次传播，防止其下游共享服务被单一站点误吞并
  let taggedDisconnectedCycle = false;
  for (const pid of internalServices) {
    const tags = reachSources.get(pid);
    if (tags && tags.size === 0) {
      tags.add('__unrouted_cycle__');
      taggedDisconnectedCycle = true;
    }
  }
  if (taggedDisconnectedCycle) propagateReach();

  const attachCandidates = Array.from(unroutedPool)
    .filter((cand) => {
      const tags = reachSources.get(cand);
      if (!tags || tags.size !== 1) return false;
      const onlyTag = Array.from(tags)[0];
      return siteById.has(onlyTag);
    })
    .sort((a, b) => (bfsDist.get(a) ?? 999) - (bfsDist.get(b) ?? 999));

  const attachedSet = new Set(attachCandidates);
  for (const cand of attachCandidates) {
    const onlyTag = Array.from(reachSources.get(cand)!)[0];
    const ownerSite = siteById.get(onlyTag)!;
    const myDist = bfsDist.get(cand) ?? 999;
    const allCallers = Array.from(
      new Set(
        rawSvcEdges
          .filter((e) => e.to === cand)
          .map((e) => e.from)
          .filter(
            (c) =>
              ownerSite.shell === c ||
              ownerSite.members.some((m) => m.id === c) ||
              attachedSet.has(c),
          ),
      ),
    );
    const upstreamCallers = allCallers.filter((c) => (bfsDist.get(c) ?? 999) < myDist);
    ownerSite.attached.push({
      id: cand,
      calledBy: upstreamCallers.length > 0 ? upstreamCallers : allCallers,
    });
    unroutedPool.delete(cand);
    placed.add(cand);
  }

  const isSimpleSubdomain = (g: SiteGroup): boolean =>
    g.kind === 'subdomain' && Boolean(g.shell) && g.members.length === 0 && g.attached.length === 0;

  const stackedSites = siteGroups.filter((g) => !isSimpleSubdomain(g));
  const simpleSubGroups = siteGroups.filter(isSimpleSubdomain);

  const subWorkers: GroupedServiceItem[] = simpleSubGroups
    .filter((g) => isWorkerRole(g.shell!))
    .map((g) => ({ id: g.shell!, routeLabel: g.subdomain ? `子域 ${g.subdomain}` : '独立子域' }));
  const remainingInternal = profileIds.filter((id) => !placed.has(id));
  const internalWorkers: GroupedServiceItem[] = remainingInternal
    .filter((pid) => isWorkerRole(pid))
    .map((pid) => {
      const sub = nodeById.get(pid)?.subdomain;
      return { id: pid, routeLabel: sub ? `子域 ${sub}` : '异步任务' };
    });
  const totalWorkerItems = [...subWorkers, ...internalWorkers];
  const splitWorkerBand = totalWorkerItems.length >= 2 || subWorkers.length > 0;

  const subsiteServices: GroupedServiceItem[] = simpleSubGroups
    .filter((g) => !(splitWorkerBand && isWorkerRole(g.shell!)))
    .map((g) => ({ id: g.shell!, routeLabel: g.subdomain ? `子域 ${g.subdomain}` : '独立子域' }));

  const workerServices: GroupedServiceItem[] = splitWorkerBand ? totalWorkerItems : [];

  const internalServiceItems: GroupedServiceItem[] = remainingInternal
    .filter((pid) => !(splitWorkerBand && isWorkerRole(pid)))
    .map((pid) => {
      const sub = nodeById.get(pid)?.subdomain;
      return { id: pid, routeLabel: sub ? `子域 ${sub}` : '内网服务' };
    });

  const clusters: ArchitectureCluster[] = [];
  for (const s of stackedSites) {
    const ids = [
      ...(s.shell ? [s.shell] : []),
      ...s.members.map((m) => m.id),
      ...s.attached.map((a) => a.id),
    ];
    clusters.push({
      id: `site:${s.id}`,
      kind: 'composite-site',
      band: 1,
      isPublicEntry: true,
      subdomain: s.subdomain,
      title: s.title,
      subtitle: s.subtitle,
      site: s,
      items: [],
      allServiceIds: ids,
    });
  }
  if (subsiteServices.length > 0) {
    clusters.push({
      id: 'cluster:subsites',
      kind: 'subsite-grid',
      band: 1,
      isPublicEntry: true,
      title: `独立子域站点组 · ${subsiteServices.length}`,
      subtitle: '单服务独占子域',
      items: subsiteServices,
      allServiceIds: subsiteServices.map((x) => x.id),
    });
  }
  if (workerServices.length > 0) {
    clusters.push({
      id: 'cluster:workers',
      kind: 'worker-grid',
      band: clusters.length > 0 ? 2 : 1,
      isPublicEntry: false,
      title: `后台 Worker 集群 · ${workerServices.length}`,
      subtitle: '异步队列与批处理容器',
      items: workerServices,
      allServiceIds: workerServices.map((x) => x.id),
    });
  }
  if (internalServiceItems.length > 0) {
    clusters.push({
      id: 'cluster:internal',
      kind: 'internal-grid',
      band: clusters.length > 0 ? 2 : 1,
      isPublicEntry: false,
      title:
        stackedSites.length > 1
          ? `公共内网服务 · ${internalServiceItems.length}`
          : `内网服务 · ${internalServiceItems.length}`,
      subtitle: '容器网络内部调用',
      items: internalServiceItems,
      allServiceIds: internalServiceItems.map((x) => x.id),
    });
  }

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

  const publicEntryServiceIds = new Set<string>();
  for (const s of stackedSites) {
    if (s.shell) publicEntryServiceIds.add(s.shell);
    for (const m of s.members) publicEntryServiceIds.add(m.id);
  }
  for (const it of subsiteServices) publicEntryServiceIds.add(it.id);

  const neighborsOf = (target: string): Set<string> => {
    const related = new Set<string>([target]);
    if (target === 'entry') {
      if (publicEntryServiceIds.size > 0) {
        for (const sid of publicEntryServiceIds) related.add(sid);
      } else {
        for (const c of clusters) {
          for (const sid of c.allServiceIds) related.add(sid);
        }
      }
      return related;
    }
    if (publicEntryServiceIds.size > 0) {
      if (publicEntryServiceIds.has(target)) related.add('entry');
    } else if (clusters.some((c) => c.allServiceIds.includes(target))) {
      related.add('entry');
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
    clusters,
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

/* ============================================================================
 * 2. 全景有向架构图几何与正交圆角总线引擎（零穿卡保证，纯函数可单测）
 * ============================================================================ */
export interface LayoutRect {
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
  right: number;
  bottom: number;
}

export interface AxisSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** 允许在端点处接触的节点 key（如 'entry'、profileId、'infra:xxx'、'cluster:xxx'、'iso-zone'） */
  endpoints: string[];
}

export interface DirectedBusPath {
  key: string;
  kind: 'entry' | 'prefix' | 'call' | 'data' | 'iso';
  d: string;
  dashed?: boolean;
  subtleAtRest?: boolean;
  hiddenAtRest?: boolean;
  animated?: boolean;
  markerEnd?: 'arrow-neutral' | 'arrow-call' | 'arrow-ok' | 'arrow-warn';
  touchNodes: string[];
  tooltip?: string;
  segments: AxisSegment[];
}

export interface BusJunction {
  x: number;
  y: number;
  kind: 'entry' | 'prefix' | 'call' | 'data' | 'iso';
  touchNodes: string[];
}

export interface BusPillLabel {
  key: string;
  x: number;
  y: number;
  text: string;
  tone: 'neutral' | 'warn' | 'call' | 'ok';
  touchNodes: string[];
}

export interface ClusterFrameLayout {
  id: string;
  kind: ClusterKind;
  band: 1 | 2;
  rect: LayoutRect;
  headerRect: LayoutRect;
  showSubtitle: boolean;
  title: string;
  subtitle: string;
  totalCount: number;
  collapsible: boolean;
  collapsed: boolean;
  collapsedRect?: LayoutRect;
  allServiceIds: string[];
  entryLink?: { name: string; url: string };
  entryLinks: Array<{ name: string; url: string }>;
}

export interface ServiceCardLayout {
  pid: string;
  clusterId: string;
  rect: LayoutRect;
  routeTag?: string;
  routeTitle?: string;
  routeInferred?: boolean;
  entryLink?: { name: string; url: string };
  rowIdx: number;
  rowMinTop: number;
  rowMaxBottom: number;
  isBottomRowInCluster: boolean;
}

export interface StoreCardLayout {
  item: PanelInfraInfo;
  rect: LayoutRect;
  referenced: boolean;
  isMainDb: boolean;
}

export interface DataFrameLayout {
  rect: LayoutRect;
  leftHeaderRect: LayoutRect;
  isoHeaderRect: LayoutRect;
  leftZoneW: number;
  leftTitle: string;
  leftNote?: string;
  projectSharedFallback: boolean;
  hiddenUnrefCount: number;
  storeCards: StoreCardLayout[];
  isoZoneRect: LayoutRect;
}

export interface DirectedArchitectureLayout {
  width: number;
  height: number;
  entryBox: LayoutRect;
  stackGwEntriesBelow: boolean;
  gwEntries: Array<{ name: string; url: string }>;
  clusterFrames: ClusterFrameLayout[];
  serviceCards: Map<string, ServiceCardLayout>;
  dataFrame: DataFrameLayout;
  buses: DirectedBusPath[];
  junctions: BusJunction[];
  pills: BusPillLabel[];
}

function makeRect(x: number, y: number, w: number, h: number): LayoutRect {
  return { x, y, w, h, cx: x + w / 2, cy: y + h / 2, right: x + w, bottom: y + h };
}

/** 将正交折线顶点转为圆角 SVG path（M / L / Q），同时生成精确轴对齐线段供零穿卡单测断言 */
export function buildOrthoPath(
  pts: Array<[number, number]>,
  endpoints: string[],
  cornerRadius = 7,
): { d: string; segments: AxisSegment[] } {
  const clean: Array<[number, number]> = [];
  for (const p of pts) {
    const prev = clean[clean.length - 1];
    if (!prev || Math.abs(prev[0] - p[0]) > 0.5 || Math.abs(prev[1] - p[1]) > 0.5) {
      clean.push([Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10]);
    }
  }
  if (clean.length < 2) return { d: '', segments: [] };

  const segments: AxisSegment[] = [];
  for (let i = 0; i < clean.length - 1; i += 1) {
    segments.push({
      x1: clean[i][0],
      y1: clean[i][1],
      x2: clean[i + 1][0],
      y2: clean[i + 1][1],
      endpoints,
    });
  }

  let d = `M${clean[0][0]} ${clean[0][1]}`;
  for (let i = 1; i < clean.length - 1; i += 1) {
    const [px, py] = clean[i - 1];
    const [cx, cy] = clean[i];
    const [nx, ny] = clean[i + 1];
    const dx1 = cx - px;
    const dy1 = cy - py;
    const dx2 = nx - cx;
    const dy2 = ny - cy;
    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);
    const colinear = Math.abs(dx1 * dy2 - dy1 * dx2) < 0.5;
    if (colinear || len1 < 2 || len2 < 2) {
      d += ` L${cx} ${cy}`;
      continue;
    }
    const r = Math.min(cornerRadius, len1 / 2, len2 / 2);
    const inX = Math.round((cx - (dx1 / len1) * r) * 10) / 10;
    const inY = Math.round((cy - (dy1 / len1) * r) * 10) / 10;
    const outX = Math.round((cx + (dx2 / len2) * r) * 10) / 10;
    const outY = Math.round((cy + (dy2 / len2) * r) * 10) / 10;
    d += ` L${inX} ${inY} Q${cx} ${cy} ${outX} ${outY}`;
  }
  const last = clean[clean.length - 1];
  d += ` L${last[0]} ${last[1]}`;
  return { d, segments };
}

/** 生成从左到右（或反向）跨泳道平滑水平三次贝塞尔曲线（端点切线严格水平，确保宽翼箭头水平端正落位），并附带空隙中轴包络线段供 G6/G7 几何守卫校验 */
function buildLaneCurvePath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  endpoints: string[],
  midGapX?: number,
): { d: string; segments: AxisSegment[] } {
  const rx1 = Math.round(x1 * 10) / 10;
  const ry1 = Math.round(y1 * 10) / 10;
  const rx2 = Math.round(x2 * 10) / 10;
  const ry2 = Math.round(y2 * 10) / 10;
  const span = Math.abs(rx2 - rx1);
  const dir = rx2 >= rx1 ? 1 : -1;
  const dx = Math.max(18, Math.round(span * 0.48 * 10) / 10);
  const d =
    Math.abs(ry2 - ry1) <= 1
      ? `M${rx1} ${ry1} L${rx2} ${ry2}`
      : `M${rx1} ${ry1} C${Math.round((rx1 + dir * dx) * 10) / 10} ${ry1}, ${Math.round((rx2 - dir * dx) * 10) / 10} ${ry2}, ${rx2} ${ry2}`;
  const mx =
    midGapX !== undefined
      ? Math.round(midGapX * 10) / 10
      : Math.round(((rx1 + rx2) / 2) * 10) / 10;
  const polyPts: Array<[number, number]> =
    Math.abs(ry2 - ry1) <= 1
      ? [
          [rx1, ry1],
          [rx2, ry2],
        ]
      : [
          [rx1, ry1],
          [mx, ry1],
          [mx, ry2],
          [rx2, ry2],
        ];
  return { d, segments: buildOrthoPath(polyPts, endpoints).segments };
}

const ARCH_GEO = {
  outerMarginX: 24,
  outerTop: 14,
  outerBottom: 18,
  entryW: 340,
  entryH: 58,
  entryGapY: 44, // 留足 44 单位层间开阔通道，确保宽大箭头完整舒展不被遮挡
  cardW: 256, // 基础最小卡宽，实际每集群按最长服务名与副标题动态放宽（上限 368）以消除省略号截断
  cardMaxW: 368,
  cardBaseH: 58,
  replicaRowH: 31,
  cardGapX: 26, // 双列中间留足 26 单位中央走线巷道
  cardGapY: 26, // 行间留足 26 单位开阔箭头与走线空间
  tierBusGapY: 36, // 壳 -> 前缀成员 / 专属内网服务之间留足 36 单位垂直箭头空间
  framePadX: 18,
  frameHeaderH: 40, // 标题栏 24 单位高 + 下方 12 单位净空隔离带，零穿字
  framePadB: 18,
  frameGapX: 26, // 并排集群之间留足 26 单位中央垂直走线走廊
  bandGapY: 44, // 上下业务层之间留足 44 单位开阔走廊，突出宽箭头流向
  dataBusGapY: 48, // 服务层与底部数据底座之间留足 48 单位汇聚走廊
  storeCardW: 236,
  storeCardH: 84,
  storeGap: 14,
  isoZoneMinW: 270,
} as const;

/** 按自托管 Inter（比例字体 0.585em）与 JetBrains Mono（等宽 0.615em）及中文（1.02em）估算文本宽度（画布内统一采用 14u = 0.875rem 字号保障缩放后 >= 9px 可读） */
function estimateTextUnits(text: string, fontSizeUnits = 14, mono = false): number {
  const asciiFactor = mono ? 0.615 : 0.585;
  let units = 0;
  for (const ch of text) {
    units += ch.charCodeAt(0) > 0x7f ? fontSizeUnits * 1.02 : fontSizeUnits * asciiFactor;
  }
  return Math.ceil(units);
}

export interface LayoutArchitectureOptions {
  availWidthUnits?: number;
  cardExtraRowsOf?: (pid: string) => number;
  collapsedClusters?: ReadonlySet<string>;
  expandUnrefInfra?: boolean;
  hasIsoFlow?: boolean;
  isoPreview?: boolean;
  isoExtraHeight?: number;
  entries?: Array<{ name: string; url: string }>;
  previewUrl?: string;
}

function allocateEntryLinks(
  topo: ParsedTopology,
  entries: Array<{ name: string; url: string }>,
  previewUrl?: string,
  collapsedSet: ReadonlySet<string> = new Set<string>(),
): {
  clusterEntryLink: Map<string, { name: string; url: string }>;
  serviceEntryLink: Map<string, { name: string; url: string }>;
  unclaimedGwEntries: Array<{ name: string; url: string }>;
} {
  const clusterEntryLink = new Map<string, { name: string; url: string }>();
  const serviceEntryLink = new Map<string, { name: string; url: string }>();
  if (entries.length === 0) {
    return { clusterEntryLink, serviceEntryLink, unclaimedGwEntries: [] };
  }

  const matchedUrls = new Set<string>();
  const assignedNonGwUrls = new Set<string>();
  const baseHost = topo.entryHost !== '预览入口未就绪' ? topo.entryHost.toLowerCase() : '';

  // 1. 主站优先匹配 previewUrl 或与主域名完全一致的入口
  const mainCluster = topo.clusters.find((c) => c.kind === 'composite-site' && c.site?.kind === 'main');
  if (mainCluster) {
    const exactMain =
      (previewUrl ? entries.find((e) => e.url === previewUrl) : undefined) ??
      (baseHost
        ? entries.find((e) => {
            try {
              return new URL(e.url).hostname.toLowerCase() === baseHost;
            } catch {
              return false;
            }
          })
        : entries[0]);
    if (exactMain) {
      clusterEntryLink.set(mainCluster.id, exactMain);
      matchedUrls.add(exactMain.url);
      assignedNonGwUrls.add(exactMain.url);
    }
  }

  // 2. 收集所有子域归属目标（复合子站归到集群框标题，单服务子域归到各自服务卡），按子域名长度降序匹配防止短前缀抢长子域链接
  // 当独立子域站点组处于折叠态时，仍参与长子域优先占位（matchedUrls）以防止短前缀复合站点错抢，但跳过服务卡分配使其安全回退到 GW
  const subTargets: Array<{
    subdomain: string;
    kind: 'cluster' | 'service';
    targetId: string;
    collapsedFallback?: boolean;
  }> = [];
  for (const c of topo.clusters) {
    if (c.kind === 'composite-site' && c.site?.kind === 'subdomain' && c.site.subdomain) {
      subTargets.push({ subdomain: c.site.subdomain, kind: 'cluster', targetId: c.id });
    } else if (c.kind === 'subsite-grid') {
      const isCollapsedSubsiteGrid = c.allServiceIds.length >= 3 && collapsedSet.has(c.id);
      for (const item of c.items) {
        const sub =
          topo.nodeById.get(item.id)?.subdomain ||
          topo.siteGroups.find((g) => g.shell === item.id)?.subdomain;
        if (sub) {
          subTargets.push({
            subdomain: sub,
            kind: 'service',
            targetId: item.id,
            collapsedFallback: isCollapsedSubsiteGrid,
          });
        }
      }
    }
  }
  subTargets.sort((a, b) => b.subdomain.length - a.subdomain.length);

  const assignMatchedEntry = (
    t: (typeof subTargets)[number],
    hit: { name: string; url: string },
  ): void => {
    matchedUrls.add(hit.url);
    if (!t.collapsedFallback) {
      assignedNonGwUrls.add(hit.url);
      if (t.kind === 'cluster') clusterEntryLink.set(t.targetId, hit);
      else serviceEntryLink.set(t.targetId, hit);
    }
  };

  // 第一遍：全部子域先执行 baseHost 精确后缀匹配，确保任何前缀回退绝不抢占其他子站的精确域名（例如 sub-feat 前缀不得抢 sub 的 sub-feat.example.com）
  const pendingTargets: typeof subTargets = [];
  for (const t of subTargets) {
    const needle = t.subdomain.toLowerCase();
    const exactHit = baseHost
      ? entries.find((e) => {
          if (matchedUrls.has(e.url)) return false;
          try {
            const h = new URL(e.url).hostname.toLowerCase();
            return h === `${needle}.${baseHost}` || h === `${needle}-${baseHost}`;
          } catch {
            return false;
          }
        })
      : undefined;
    if (exactHit) assignMatchedEntry(t, exactHit);
    else pendingTargets.push(t);
  }

  // 第二遍：仅对未命中精确后缀的子域按长度降序执行前缀回退匹配
  for (const t of pendingTargets) {
    const needle = t.subdomain.toLowerCase();
    const fallbackHit = entries.find((e) => {
      if (matchedUrls.has(e.url)) return false;
      try {
        const h = new URL(e.url).hostname.toLowerCase();
        return h.startsWith(`${needle}.`) || h.startsWith(`${needle}-`);
      } catch {
        return false;
      }
    });
    if (fallbackHit) assignMatchedEntry(t, fallbackHit);
  }

  const unclaimedGwEntries = entries.filter((e) => !assignedNonGwUrls.has(e.url));
  return { clusterEntryLink, serviceEntryLink, unclaimedGwEntries };
}

export function layoutDirectedArchitecture(
  topo: ParsedTopology,
  options: LayoutArchitectureOptions = {},
): DirectedArchitectureLayout {
  const G = ARCH_GEO;
  const extraRowsOf = options.cardExtraRowsOf ?? (() => 0);
  const collapsedSet = options.collapsedClusters ?? new Set<string>();
  const expandUnref = Boolean(options.expandUnrefInfra);
  const hasIsoFlow = Boolean(options.hasIsoFlow);
  const isoPreview = Boolean(options.isoPreview);
  const entries = options.entries ?? [];
  const availUnits = options.availWidthUnits && options.availWidthUnits > 0 ? options.availWidthUnits : 1020;

  // 先分配全部公开入口链接，以便在测量每个集群与每张服务卡宽度时将入口按钮文本一并计入，彻底消除省略号截断
  const allocatedLinks = allocateEntryLinks(topo, entries, options.previewUrl, collapsedSet);

  const measureCardNeed = (
    pid: string,
    routeTag?: string,
  ): {
    needW: number;
    row1FixedW: number;
    row1TextW: number;
    row2FixedW: number;
    row2TextW: number;
  } => {
    const name = topo.nodeById.get(pid)?.name || pid;
    const link = allocatedLinks.serviceEntryLink.get(pid);
    const tagText = link ? routeTag || link.name : routeTag || '';
    const extraReplicas = extraRowsOf(pid);
    const hasExtraReplicas = extraReplicas > 0;
    const replicaPillW = hasExtraReplicas
      ? estimateTextUnits(`x${Math.max(2, extraReplicas)}`, 14, true) + 18
      : 0;
    const actionAreaW = (hasExtraReplicas ? 78 : 52) + replicaPillW;
    const row1FixedW = 20 + 30 + 6 + 6 + actionAreaW;
    const row1TextW = estimateTextUnits(name, 14, false);
    const row2FixedW =
      20 +
      10 +
      estimateTextUnits('单实例', 14, false) +
      6 +
      (tagText ? (link ? 18 : 10) : 0) +
      estimateTextUnits(':49999', 14, true) +
      6;
    const row2TextW = tagText ? estimateTextUnits(tagText, 14, true) : 0;
    return {
      needW: Math.max(G.cardW, row1FixedW + row1TextW, row2FixedW + row2TextW),
      row1FixedW,
      row1TextW,
      row2FixedW,
      row2TextW,
    };
  };

  const cardH = (pid: string, colW: number, routeTag?: string): number => {
    const m = measureCardNeed(pid, routeTag);
    const availRow1TextW = Math.max(48, colW - m.row1FixedW);
    const availRow2TextW = Math.max(48, colW - m.row2FixedW);
    const row1ExtraLines = Math.max(0, Math.ceil((m.row1TextW * 1.01) / availRow1TextW) - 1);
    const row2ExtraLines =
      m.row2TextW > 0 ? Math.max(0, Math.ceil((m.row2TextW * 1.01) / availRow2TextW) - 1) : 0;
    return G.cardBaseH + (row1ExtraLines + row2ExtraLines) * 19 + Math.max(0, extraRowsOf(pid)) * G.replicaRowH;
  };

  const capClusterColW = (desiredColW: number, cols: number): number => {
    const maxInnerForAvail = availUnits - G.outerMarginX * 2 - G.framePadX * 2;
    const fitPerCol =
      cols >= 2
        ? Math.floor((maxInnerForAvail - (cols - 1) * G.cardGapX) / cols)
        : maxInnerForAvail;
    const upper = availUnits < 760 ? Math.max(242, Math.min(G.cardMaxW, fitPerCol)) : G.cardMaxW;
    return Math.min(upper, Math.max(availUnits < 760 ? Math.min(G.cardW, upper) : G.cardW, desiredColW));
  };

  // 第一步：在局部坐标系 (0,0) 按真实文案测量并摆放每个集群框的卡片与标题栏
  interface PreparedCluster {
    cluster: ArchitectureCluster;
    w: number;
    h: number;
    colCardW: number;
    showSubtitle: boolean;
    collapsible: boolean;
    collapsed: boolean;
    entryLocalX: number;
    entryTargetId: string;
    entryLandsOnShell: boolean;
    localCards: Array<{
      pid: string;
      lx: number;
      ly: number;
      w: number;
      h: number;
      routeTag?: string;
      routeTitle?: string;
      routeInferred?: boolean;
      rowIdx: number;
      isBottomRow: boolean;
    }>;
    prefixSpec?: {
      shellId: string;
      rows: Array<Array<{ pid: string; prefixes: string[]; viaConvention: boolean }>>;
    };
    attachSpec?: Array<{ pid: string; calledBy: string[] }>;
  }

  const measureHeaderNeed = (c: ArchitectureCluster, collapsible: boolean): { minHdrW: number; fullHdrW: number } => {
    const cLink = allocatedLinks.clusterEntryLink.get(c.id);
    const minHdrW =
      28 +
      estimateTextUnits(c.title, 14.5) +
      (cLink ? estimateTextUnits(cLink.name, 14) + 38 : 0) +
      (collapsible ? 78 : 0) +
      18;
    const fullHdrW = minHdrW + (c.subtitle ? estimateTextUnits(`· ${c.subtitle}`, 14) + 14 : 0);
    return { minHdrW, fullHdrW };
  };

  const prepareCluster = (c: ArchitectureCluster): PreparedCluster => {
    const collapsible = c.allServiceIds.length >= 3;
    const collapsed = collapsible && collapsedSet.has(c.id);
    const { minHdrW, fullHdrW } = measureHeaderNeed(c, collapsible);

    if (collapsed) {
      const colCardW = capClusterColW(Math.max(G.cardW, minHdrW - G.framePadX * 2), 1);
      const w = Math.max(colCardW + G.framePadX * 2, minHdrW);
      const h = G.frameHeaderH + 48 + G.framePadB;
      return {
        cluster: c,
        w,
        h,
        colCardW,
        showSubtitle: w >= fullHdrW,
        collapsible,
        collapsed: true,
        entryLocalX: w / 2,
        entryTargetId: c.id,
        entryLandsOnShell: false,
        localCards: [],
      };
    }

    if (c.kind === 'composite-site' && c.site) {
      const s = c.site;
      const maxCols = Math.max(1, s.members.length >= 2 || s.attached.length >= 2 ? 2 : 1);
      const shellTag =
        s.kind === 'main' ? (s.shellInferred ? '壳 · 兜底 /' : '壳 · 承接 /') : `子域 ${s.subdomain ?? ''}`;
      const memberTagOf = (prefixes: string[]): string =>
        prefixes.length === 0
          ? '/'
          : prefixes.length === 1
            ? prefixes[0]
            : `${prefixes[0]} +${prefixes.length - 1}`;

      const cardNeeds: number[] = [];
      if (s.shell) cardNeeds.push(measureCardNeed(s.shell, shellTag).needW);
      for (const m of s.members) cardNeeds.push(measureCardNeed(m.id, memberTagOf(m.prefixes)).needW);
      for (const a of s.attached) cardNeeds.push(measureCardNeed(a.id, '专属内网').needW);

      const colCardW = capClusterColW(Math.max(G.cardW, ...cardNeeds), maxCols);
      const innerW = maxCols * colCardW + (maxCols - 1) * G.cardGapX;
      const w = Math.max(innerW + G.framePadX * 2, minHdrW);
      let cy = G.frameHeaderH;
      const localCards: PreparedCluster['localCards'] = [];
      let rowCounter = 0;

      if (s.shell) {
        const sh = cardH(s.shell, colCardW, shellTag);
        localCards.push({
          pid: s.shell,
          lx: (w - colCardW) / 2,
          ly: cy,
          w: colCardW,
          h: sh,
          routeTag: shellTag,
          routeTitle: shellTag,
          routeInferred: s.shellInferred,
          rowIdx: rowCounter,
          isBottomRow: false,
        });
        cy += sh;
        rowCounter += 1;
      }

      const memberRows: Array<Array<{ pid: string; prefixes: string[]; viaConvention: boolean }>> = [];
      if (s.members.length > 0) {
        if (s.shell) cy += G.tierBusGapY;
        const cols = s.members.length >= 2 ? 2 : 1;
        for (let i = 0; i < s.members.length; i += cols) {
          const slice = s.members.slice(i, i + cols);
          memberRows.push(slice.map((m) => ({ pid: m.id, prefixes: m.prefixes, viaConvention: m.viaConvention })));
          if (i > 0) cy += 30; // 多排前缀成员留足 30 单位中央走廊分叉横槽与宽箭头空间
          const rowW = slice.length * colCardW + (slice.length - 1) * G.cardGapX;
          const startX = (w - rowW) / 2;
          let rowMaxH = 0;
          slice.forEach((m, j) => {
            const pfxTag = memberTagOf(m.prefixes);
            const mh = cardH(m.id, colCardW, pfxTag);
            rowMaxH = Math.max(rowMaxH, mh);
            localCards.push({
              pid: m.id,
              lx: startX + j * (colCardW + G.cardGapX),
              ly: cy,
              w: colCardW,
              h: mh,
              routeTag: pfxTag,
              routeTitle: m.prefixes.join('、') || '/',
              routeInferred: m.viaConvention,
              rowIdx: rowCounter,
              isBottomRow: false,
            });
          });
          cy += rowMaxH;
          rowCounter += 1;
        }
      }

      if (s.attached.length > 0) {
        if (s.shell || s.members.length > 0) cy += G.tierBusGapY;
        const cols = s.attached.length >= 2 ? 2 : 1;
        for (let i = 0; i < s.attached.length; i += cols) {
          const slice = s.attached.slice(i, i + cols);
          if (i > 0) cy += G.cardGapY;
          const rowW = slice.length * colCardW + (slice.length - 1) * G.cardGapX;
          const startX = (w - rowW) / 2;
          let rowMaxH = 0;
          slice.forEach((a, j) => {
            const ah = cardH(a.id, colCardW, '专属内网');
            rowMaxH = Math.max(rowMaxH, ah);
            localCards.push({
              pid: a.id,
              lx: startX + j * (colCardW + G.cardGapX),
              ly: cy,
              w: colCardW,
              h: ah,
              routeTag: '专属内网',
              routeTitle: a.calledBy.length > 0 ? `专属内网 · 由 ${a.calledBy.join('、')} 调用` : '专属内网',
              rowIdx: rowCounter,
              isBottomRow: false,
            });
          });
          cy += rowMaxH;
          rowCounter += 1;
        }
      }

      const maxRow = localCards.reduce((mx, c0) => Math.max(mx, c0.rowIdx), 0);
      for (const lc of localCards) lc.isBottomRow = lc.rowIdx === maxRow;

      const h = cy + G.framePadB;
      return {
        cluster: c,
        w,
        h,
        colCardW,
        showSubtitle: w >= fullHdrW,
        collapsible,
        collapsed: false,
        entryLocalX: w / 2,
        entryTargetId: s.shell ?? c.id,
        entryLandsOnShell: Boolean(s.shell),
        localCards,
        prefixSpec: s.shell && memberRows.length > 0 ? { shellId: s.shell, rows: memberRows } : undefined,
        attachSpec: s.attached.length > 0 ? s.attached.map((a) => ({ pid: a.id, calledBy: a.calledBy })) : undefined,
      };
    }

    // 网格型集群（独立子域组 / 后台 Worker 组 / 公共内网组）
    const preferSingleColSidecar =
      c.kind === 'subsite-grid' &&
      c.items.length <= 3 &&
      topo.clusters.some((other) => other.kind === 'composite-site' && (other.site?.members.length ?? 0) >= 2);
    const cols = !preferSingleColSidecar && c.items.length >= 2 ? 2 : 1;
    const maxNeed = Math.max(G.cardW, ...c.items.map((it) => measureCardNeed(it.id, it.routeLabel).needW));
    const colCardW = capClusterColW(maxNeed, cols);
    const innerW = cols * colCardW + (cols - 1) * G.cardGapX;
    const w = Math.max(innerW + G.framePadX * 2, minHdrW);
    let cy = G.frameHeaderH;
    const localCards: PreparedCluster['localCards'] = [];
    let rowCounter = 0;

    for (let i = 0; i < c.items.length; i += cols) {
      const slice = c.items.slice(i, i + cols);
      if (i > 0) cy += G.cardGapY;
      const rowW = slice.length * colCardW + (slice.length - 1) * G.cardGapX;
      const startX = (w - rowW) / 2;
      let rowMaxH = 0;
      slice.forEach((item, j) => {
        const ih = cardH(item.id, colCardW, item.routeLabel);
        rowMaxH = Math.max(rowMaxH, ih);
        localCards.push({
          pid: item.id,
          lx: startX + j * (colCardW + G.cardGapX),
          ly: cy,
          w: colCardW,
          h: ih,
          routeTag: item.routeLabel,
          routeTitle: item.routeLabel,
          routeInferred: item.inferred,
          rowIdx: rowCounter,
          isBottomRow: false,
        });
      });
      cy += rowMaxH;
      rowCounter += 1;
    }
    const maxRow = localCards.reduce((mx, c0) => Math.max(mx, c0.rowIdx), 0);
    for (const lc of localCards) lc.isBottomRow = lc.rowIdx === maxRow;

    return {
      cluster: c,
      w,
      h: cy + G.framePadB,
      colCardW,
      showSubtitle: w >= fullHdrW,
      collapsible,
      collapsed: false,
      entryLocalX: w / 2,
      entryTargetId: c.id,
      entryLandsOnShell: false,
      localCards,
    };
  };

  const prepared = topo.clusters.map(prepareCluster);
  const band1List = prepared.filter((p) => p.cluster.band === 1);
  const band2List = prepared.filter((p) => p.cluster.band === 2);

  const maxFramesPerRow = availUnits < 820 ? 1 : 2;

  const packRows = (list: PreparedCluster[]): PreparedCluster[][] => {
    const out: PreparedCluster[][] = [];
    for (let i = 0; i < list.length; i += maxFramesPerRow) {
      out.push(list.slice(i, i + maxFramesPerRow));
    }
    return out;
  };
  const band1Rows = packRows(band1List);
  const band2Rows = packRows(band2List);

  // 数据底座层尺寸预算（窄分屏下存储区与隔离沙箱上下叠放，宽屏左右并排）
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
  const hiddenUnrefCount = hasExplicitRefs
    ? topo.unreferencedInfra.length
    : projectSharedFallback
      ? Math.max(0, topo.unreferencedInfra.length - 4)
      : 0;

  const stackDataVertical = availUnits < 820;
  const storeCols = Math.max(1, Math.min(2, shownInfra.length || 1));
  const minStoreCardW = availUnits < 700 ? 216 : G.storeCardW;
  const minLeftDataW =
    shownInfra.length === 0 ? 260 : storeCols * minStoreCardW + (storeCols - 1) * G.storeGap + 32;
  const minDataFrameW = stackDataVertical
    ? Math.max(minLeftDataW, G.isoZoneMinW + 32)
    : minLeftDataW + 18 + G.isoZoneMinW + 32;

  const rowTotalW = (row: PreparedCluster[]): number =>
    row.reduce((s, p) => s + p.w, 0) + Math.max(0, row.length - 1) * G.frameGapX;

  const measureFlexWrapHeight = (
    items: Array<{ w: number; h: number }>,
    maxRowW: number,
    gapX: number,
    gapY: number,
  ): number => {
    if (items.length === 0) return 0;
    let totalH = 0;
    let curW = 0;
    let rowMaxH = 0;
    for (const it of items) {
      const w = Math.min(maxRowW, it.w);
      if (curW === 0) {
        curW = w;
        rowMaxH = it.h;
      } else if (curW + gapX + w <= maxRowW) {
        curW += gapX + w;
        rowMaxH = Math.max(rowMaxH, it.h);
      } else {
        totalH += rowMaxH + gapY;
        curW = w;
        rowMaxH = it.h;
      }
    }
    totalH += rowMaxH;
    return totalH;
  };

  const unclaimedGwEntries = allocatedLinks.unclaimedGwEntries;
  const unclaimedGwCount = unclaimedGwEntries.length;

  // 宽屏与抽屉全景模式（availUnits >= 820）：采用借鉴 Kiali / Datadog 的均衡宽列从左到右四泳道有向图（网关 -> 站点入口 -> 业务 API / Worker -> 数据底座），消除纵向 5 层高塔裁切与瘦长空柱
  if (availUnits >= 820) {
    const LANE_PAD_X = 12;
    const LANE_GAP_12 = 28;
    const LANE_GAP_23 = 30;
    const LANE_GAP_DATA = 46;
    const FRAME_STACK_GAP_Y = 12;
    const LANE_CARD_GAP_Y = 10;
    const LANE_CONNECTED_CARD_GAP_Y = 19;
    const LANE_FRAME_PAD_L = 12;
    const LANE_FRAME_PAD_B = 12;
    const LANE_HEADER_H = 38;
    const MIN_BALANCED_CARD_W = 260;
    const LANE_MAX_CARD_W = 306;

    const adjacentEdgePairs = new Set<string>();
    for (const pe of topo.prefixEdges) {
      adjacentEdgePairs.add(`${pe.from}<->${pe.to}`);
      adjacentEdgePairs.add(`${pe.to}<->${pe.from}`);
    }
    for (const se of topo.svcEdges) {
      adjacentEdgePairs.add(`${se.from}<->${se.to}`);
      adjacentEdgePairs.add(`${se.to}<->${se.from}`);
    }

    interface LaneSpec {
      id: string;
      semanticSiteId: string;
      lane: 2 | 3;
      kind: ClusterKind;
      band: 1 | 2;
      isPublicEntry: boolean;
      shellInferred: boolean;
      shellPid?: string;
      title: string;
      subtitle: string;
      collapsible: boolean;
      collapsed: boolean;
      totalCount: number;
      allServiceIds: string[];
      entryLink?: { name: string; url: string };
      cards: Array<{
        pid: string;
        routeTag?: string;
        routeTitle?: string;
        routeInferred?: boolean;
      }>;
    }

    const memberTagOf = (prefixes: string[]): string =>
      prefixes.length === 0
        ? '/'
        : prefixes.length === 1
          ? prefixes[0]
          : `${prefixes[0]} +${prefixes.length - 1}`;

    const lane2Specs: LaneSpec[] = [];
    const lane3Specs: LaneSpec[] = [];

    for (const c of topo.clusters) {
      const cLink = allocatedLinks.clusterEntryLink.get(c.id);
      if (c.kind === 'composite-site' && c.site) {
        const s = c.site;
        const shellTag =
          s.kind === 'main' ? (s.shellInferred ? '壳 · 兜底 /' : '壳 · 承接 /') : `子域 ${s.subdomain ?? ''}`;

        const frontendCards: LaneSpec['cards'] = [];
        const backendCards: LaneSpec['cards'] = [];

        if (s.shell) {
          frontendCards.push({
            pid: s.shell,
            routeTag: shellTag,
            routeTitle: shellTag,
            routeInferred: s.shellInferred,
          });
          for (const m of s.members) {
            const pfxTag = memberTagOf(m.prefixes);
            const cardItem = {
              pid: m.id,
              routeTag: pfxTag,
              routeTitle: m.prefixes.join('、') || '/',
              routeInferred: m.viaConvention,
            };
            if (topo.nodeById.get(m.id)?.role === 'web') {
              frontendCards.push(cardItem);
            } else {
              backendCards.push(cardItem);
            }
          }
        } else {
          for (const m of s.members) {
            const pfxTag = memberTagOf(m.prefixes);
            frontendCards.push({
              pid: m.id,
              routeTag: pfxTag,
              routeTitle: m.prefixes.join('、') || '/',
              routeInferred: m.viaConvention,
            });
          }
        }

        for (const a of s.attached) {
          backendCards.push({
            pid: a.id,
            routeTag: '专属内网',
            routeTitle: a.calledBy.length > 0 ? `专属内网 · 由 ${a.calledBy.join('、')} 调用` : '专属内网',
          });
        }

        if (frontendCards.length > 0) {
          const fCollapsible = frontendCards.length >= 3;
          const fCollapsed = fCollapsible && collapsedSet.has(c.id);
          lane2Specs.push({
            id: c.id,
            semanticSiteId: c.id,
            lane: 2,
            kind: c.kind,
            band: 1,
            isPublicEntry: true,
            shellInferred: Boolean(s.shellInferred),
            shellPid: s.shell,
            title: c.title,
            subtitle: backendCards.length > 0 ? '站点入口' : c.subtitle,
            collapsible: fCollapsible,
            collapsed: fCollapsed,
            totalCount: frontendCards.length,
            allServiceIds: frontendCards.map((x) => x.pid),
            entryLink: cLink,
            cards: fCollapsed ? [] : frontendCards,
          });
        }

        if (backendCards.length > 0) {
          const bId = frontendCards.length > 0 ? `backend:${c.id}` : c.id;
          const bCollapsible = backendCards.length >= 3;
          const bCollapsed = bCollapsible && collapsedSet.has(bId);
          lane3Specs.push({
            id: bId,
            semanticSiteId: c.id,
            lane: 3,
            kind: c.kind,
            band: 2,
            isPublicEntry: false,
            shellInferred: false,
            title: frontendCards.length > 0 ? `${c.title} · 后端服务` : c.title,
            subtitle: s.members.length > 0 ? '前缀与专属 API' : '专属内网服务',
            collapsible: bCollapsible,
            collapsed: bCollapsed,
            totalCount: backendCards.length,
            allServiceIds: backendCards.map((x) => x.pid),
            cards: bCollapsed ? [] : backendCards,
          });
        }
      } else if (c.kind === 'subsite-grid') {
        const collapsible = c.allServiceIds.length >= 3;
        const collapsed = collapsible && collapsedSet.has(c.id);
        lane2Specs.push({
          id: c.id,
          semanticSiteId: c.id,
          lane: 2,
          kind: c.kind,
          band: 1,
          isPublicEntry: true,
          shellInferred: false,
          title: c.title,
          subtitle: c.subtitle,
          collapsible,
          collapsed,
          totalCount: c.allServiceIds.length,
          allServiceIds: c.allServiceIds,
          entryLink: cLink,
          cards: collapsed
            ? []
            : c.items.map((it) => ({
                pid: it.id,
                routeTag: it.routeLabel,
                routeTitle: it.routeLabel,
                routeInferred: it.inferred,
              })),
        });
      } else {
        const collapsible = c.allServiceIds.length >= 3;
        const collapsed = collapsible && collapsedSet.has(c.id);
        lane3Specs.push({
          id: c.id,
          semanticSiteId: c.id,
          lane: 3,
          kind: c.kind,
          band: 2,
          isPublicEntry: false,
          shellInferred: false,
          title: c.title,
          subtitle: c.subtitle,
          collapsible,
          collapsed,
          totalCount: c.allServiceIds.length,
          allServiceIds: c.allServiceIds,
          entryLink: cLink,
          cards: collapsed
            ? []
            : c.items.map((it) => ({
                pid: it.id,
                routeTag: it.routeLabel,
                routeTitle: it.routeLabel,
                routeInferred: it.inferred,
              })),
        });
      }
    }

    const specHasNonAdjacentIntraEdge = (sp: LaneSpec): boolean => {
      if (sp.collapsed || sp.cards.length < 3) return false;
      for (let i = 0; i < sp.cards.length; i += 1) {
        for (let j = i + 2; j < sp.cards.length; j += 1) {
          if (adjacentEdgePairs.has(`${sp.cards[i].pid}<->${sp.cards[j].pid}`)) return true;
        }
      }
      return false;
    };
    const lane2PadR = lane2Specs.some(specHasNonAdjacentIntraEdge) ? 22 : 12;
    const lane3PadR = lane3Specs.some(specHasNonAdjacentIntraEdge) ? 22 : 12;

    const measureSpecMinW = (sp: LaneSpec, padR: number): { frameW: number; fullHdrW: number } => {
      const minHdrW =
        26 +
        estimateTextUnits(sp.title, 14.2) +
        (sp.entryLink ? estimateTextUnits(sp.entryLink.name, 13.8) + 36 : 0) +
        (sp.collapsible ? 74 : 0) +
        14;
      const fullHdrW = minHdrW + (sp.subtitle ? estimateTextUnits(`· ${sp.subtitle}`, 13.8) + 12 : 0);
      const maxCardW =
        sp.cards.length > 0
          ? Math.max(
              MIN_BALANCED_CARD_W,
              ...sp.cards.map((item) => Math.min(LANE_MAX_CARD_W, measureCardNeed(item.pid, item.routeTag).needW)),
            )
          : MIN_BALANCED_CARD_W;
      return {
        frameW: Math.min(336, Math.max(maxCardW + LANE_FRAME_PAD_L + padR, Math.min(336, minHdrW))),
        fullHdrW,
      };
    };

    // 1) 第 1 泳道（公网入口网关）：宽实饱满的横向网关枢纽卡片（宽 274..290），贴合内容高度并垂直居中锚定
    const hostTextW = Math.max(
      estimateTextUnits(topo.entryHost, 14.2, true),
      estimateTextUnits('公网入口网关 · 域名与前缀总分发', 13.8),
    );
    const gwPillTextWidths = unclaimedGwEntries.map((e) =>
      Math.ceil(estimateTextUnits(e.name, 13.8) * 1.05),
    );
    const maxRawGwPillW = gwPillTextWidths.length > 0 ? Math.max(...gwPillTextWidths.map((w) => w + 36)) : 0;
    const lane1W = Math.min(
      290,
      Math.max(274, 68 + hostTextW + 18, Math.min(290, maxRawGwPillW + 24)),
    );
    const stackGwEntriesBelow = unclaimedGwCount > 0;
    const entryLeftTextAvailW = Math.max(120, lane1W - 80);
    const entryHostExtraLines = Math.max(
      0,
      Math.ceil((estimateTextUnits(topo.entryHost, 14.2, true) * 1.06) / entryLeftTextAvailW) - 1,
    );
    const entrySubExtraLines = Math.max(
      0,
      Math.ceil((estimateTextUnits('公网入口网关 · 域名与前缀总分发', 13.8, false) * 1.05) / entryLeftTextAvailW) - 1,
    );
    const entryTextWrapH = (entryHostExtraLines + entrySubExtraLines) * 19;
    const pillContainerAvailW = Math.max(140, lane1W - 24);
    const gwPillItems = gwPillTextWidths.map((tw) => {
      const pillTextAvailW = Math.max(48, pillContainerAvailW - 36);
      const pillExtraLines = Math.max(0, Math.ceil((tw * 1.05) / pillTextAvailW) - 1);
      return {
        w: Math.min(pillContainerAvailW, tw + 36),
        h: 26 + pillExtraLines * 19,
      };
    });
    const gwPillsTotalH = measureFlexWrapHeight(gwPillItems, pillContainerAvailW, 4, 4);
    const lane1EntryH = stackGwEntriesBelow
      ? G.entryH + entryTextWrapH + gwPillsTotalH + 14
      : G.entryH + entryTextWrapH;

    // 2) 第 2 泳道（站点与子域入口）与第 3 泳道（业务 API / 公共内网 / Worker）：列宽上限与 measureSpecMinW 一致对齐（284..336），超长标题自动多行增高绝不截断
    const lane2Measured = lane2Specs.map((sp) => measureSpecMinW(sp, lane2PadR));
    const lane3Measured = lane3Specs.map((sp) => measureSpecMinW(sp, lane3PadR));
    const lane2W =
      lane2Specs.length > 0
        ? Math.min(336, Math.max(284, ...lane2Measured.map((m) => m.frameW)))
        : 0;
    const lane3W =
      lane3Specs.length > 0
        ? Math.min(336, Math.max(292, ...lane3Measured.map((m) => m.frameW)))
        : 0;

    // 3) 第 4 泳道（共享数据底座 + 统一战线数据库隔离）：饱满单列卡片盒，贴合内容高度垂直居中
    const leftTitle = hasExplicitRefs
      ? `共享基础设施 · 已引用 ${topo.referencedInfra.length}`
      : projectSharedFallback
        ? `共享基础设施 · 项目共享 ${topo.unreferencedInfra.length}`
        : '共享基础设施';
    const rawLeftNote = hasExplicitRefs
      ? '同项目所有分支共用实例'
      : projectSharedFallback
        ? '项目公共环境变量共享'
        : undefined;
    const minDataHdrW =
      estimateTextUnits(leftTitle, 14.2) + (hiddenUnrefCount > 0 ? 96 : 0) + 28;
    const lane4W = Math.min(324, Math.max(284, G.isoZoneMinW + 22, minDataHdrW));
    const dataBtnLabel =
      hiddenUnrefCount > 0
        ? expandUnref
          ? `收起 (${hiddenUnrefCount})`
          : `+${hiddenUnrefCount} 未引用`
        : '';
    const dataBtnW = dataBtnLabel ? estimateTextUnits(dataBtnLabel, 13.8) + 28 : 0;
    const dataTitleAvailW = Math.max(84, lane4W - 24 - (dataBtnW > 0 ? dataBtnW + 8 : 0));
    const dataHdrExtraLines = Math.max(
      0,
      Math.ceil((estimateTextUnits(leftTitle, 14.2) * 1.05) / dataTitleAvailW) - 1,
    );
    const dataHdrExtraH = dataHdrExtraLines * 18;
    const effectiveStoreW = lane4W - 24;

    const storeUsedTextOf = (inf: PanelInfraInfo): string => {
      const usedBy = topo.infraUsedBy.get(inf.id);
      if (usedBy && usedBy.length > 0) return `被 ${usedBy.join('、')} 使用`;
      if (projectSharedFallback) return '所有分支共用（公共环境变量）';
      return `${inf.id}-vol`;
    };

    const storeRowHeights = shownInfra.map((inf) => {
      const innerTextW = Math.max(110, effectiveStoreW - 22);
      const nameAvailW = Math.max(84, effectiveStoreW - 72);
      const nameW = estimateTextUnits(inf.name || inf.id, 14, false);
      const nameExtra = Math.max(0, Math.ceil((nameW * 1.06) / nameAvailW) - 1);
      const txtW = estimateTextUnits(storeUsedTextOf(inf), 14, false);
      const usedExtra = Math.max(0, Math.ceil((txtW * 1.06) / innerTextW) - 1);
      return G.storeCardH + (nameExtra + usedExtra) * 19;
    });
    const storesTotalH =
      shownInfra.length === 0
        ? 64
        : storeRowHeights.reduce((s, h) => s + h, 0) + (shownInfra.length - 1) * 12;

    const isoW = lane4W - 24;
    const computedIsoPreviewH =
      isoPreview && topo.isoMirrorInfra.length > 0
        ? topo.isoMirrorInfra.reduce((sum, inf, idx) => {
            const isoNameAvailW = Math.max(84, isoW - 72);
            const isoInnerTextW = Math.max(110, isoW - 22);
            const nameW = estimateTextUnits(inf.name || inf.id, 14, false);
            const nameExtra = Math.max(0, Math.ceil((nameW * 1.06) / isoNameAvailW) - 1);
            const usedW = estimateTextUnits(`${inf.id}-iso`, 14, false);
            const usedExtra = Math.max(0, Math.ceil((usedW * 1.06) / isoInnerTextW) - 1);
            return sum + G.storeCardH + (nameExtra + usedExtra) * 19 + (idx > 0 ? 8 : 0);
          }, 0) + 8
        : 0;
    const minIsoH = Math.max(98, 90 + (options.isoExtraHeight ?? 0), computedIsoPreviewH);
    const lane4DataFrameH = 42 + dataHdrExtraH + storesTotalH + 58 + minIsoH + 16;

    // 计算四条泳道的 X 坐标
    let curLaneX = LANE_PAD_X;
    const lane1X = curLaneX;
    curLaneX += lane1W;

    let lane2X = 0;
    if (lane2W > 0) {
      curLaneX += LANE_GAP_12;
      lane2X = curLaneX;
      curLaneX += lane2W;
    }

    let lane3X = 0;
    if (lane3W > 0) {
      curLaneX += lane2W > 0 ? LANE_GAP_23 : LANE_GAP_12;
      lane3X = curLaneX;
      curLaneX += lane3W;
    }

    curLaneX += LANE_GAP_DATA;
    const lane4X = curLaneX;
    const canvasW = lane4X + lane4W + LANE_PAD_X;

    // 预算第 2、3 泳道各集群框精确高度并垂直居中对齐，使四列在视觉上重心齐平、浑然一体
    const cardGapAfter = (cards: LaneSpec['cards'], rIdx: number): number => {
      if (rIdx >= cards.length - 1) return 0;
      return adjacentEdgePairs.has(`${cards[rIdx].pid}<->${cards[rIdx + 1].pid}`)
        ? LANE_CONNECTED_CARD_GAP_Y
        : LANE_CARD_GAP_Y;
    };

    const measureLaneStack = (
      specs: LaneSpec[],
      laneWidth: number,
      padR: number,
      measured: Array<{ frameW: number; fullHdrW: number }>,
    ) => {
      const colW = laneWidth - LANE_FRAME_PAD_L - padR;
      const items = specs.map((sp, idx) => {
        const hdrInnerW = Math.max(140, laneWidth - 24);
        const collapseBtnText = sp.collapsible
          ? sp.collapsed
            ? `展开 (${sp.totalCount})`
            : '压缩'
          : '';
        const collapseBtnW = collapseBtnText
          ? estimateTextUnits(collapseBtnText, 13.8) + 30
          : 0;
        const entryPillTextW = sp.entryLink ? estimateTextUnits(sp.entryLink.name, 13.8) : 0;
        const entryPillW = sp.entryLink
          ? Math.min(hdrInnerW, Math.ceil(entryPillTextW * 1.05) + 30)
          : 0;
        const entryPillExtraLines = sp.entryLink
          ? Math.max(0, Math.ceil((entryPillTextW * 1.05) / Math.max(48, hdrInnerW - 30)) - 1)
          : 0;
        const titleTextW = Math.ceil(estimateTextUnits(sp.title, 14.2) * 1.05);
        const titleExtraLines = Math.max(0, Math.ceil(titleTextW / hdrInnerW) - 1);
        const titleBlock = {
          w: Math.min(hdrInnerW, titleTextW),
          h: 22 + titleExtraLines * 18,
        };
        const controlSubItems: Array<{ w: number; h: number }> = [];
        if (sp.entryLink) {
          controlSubItems.push({ w: entryPillW, h: 22 + entryPillExtraLines * 18 });
        }
        if (collapseBtnW > 0) {
          controlSubItems.push({ w: Math.min(hdrInnerW, collapseBtnW), h: 22 });
        }
        const hdrItems: Array<{ w: number; h: number }> = [titleBlock];
        if (controlSubItems.length > 0) {
          const controlsRawW =
            controlSubItems.reduce((s, it) => s + it.w, 0) +
            Math.max(0, controlSubItems.length - 1) * 4;
          hdrItems.push({
            w: Math.min(hdrInnerW, controlsRawW),
            h: measureFlexWrapHeight(controlSubItems, hdrInnerW, 4, 4),
          });
        }
        const hdrH = Math.max(24, measureFlexWrapHeight(hdrItems, hdrInnerW, 6, 4));
        const hdrExtraH = Math.max(0, hdrH - 24);
        const headerOffset = LANE_HEADER_H + hdrExtraH;
        if (sp.collapsed) {
          return {
            sp,
            colW,
            hdrH,
            headerOffset,
            showSubtitle: hdrExtraH === 0 && laneWidth >= measured[idx].fullHdrW,
            h: headerOffset + 50 + LANE_FRAME_PAD_B,
            cardHeights: [] as number[],
          };
        }
        const cardHeights = sp.cards.map((c0) => cardH(c0.pid, colW, c0.routeTag));
        const gapsSum = sp.cards.reduce((sum, _, rIdx) => sum + cardGapAfter(sp.cards, rIdx), 0);
        const bodyH = cardHeights.reduce((s, h) => s + h, 0) + gapsSum;
        return {
          sp,
          colW,
          hdrH,
          headerOffset,
          showSubtitle: hdrExtraH === 0 && laneWidth >= measured[idx].fullHdrW,
          h: headerOffset + bodyH + LANE_FRAME_PAD_B,
          cardHeights,
        };
      });
      const totalH =
        items.reduce((s, it) => s + it.h, 0) +
        Math.max(0, items.length - 1) * FRAME_STACK_GAP_Y;
      return { items, totalH };
    };

    const stack2 = lane2W > 0 ? measureLaneStack(lane2Specs, lane2W, lane2PadR, lane2Measured) : { items: [], totalH: 0 };
    const stack3 = lane3W > 0 ? measureLaneStack(lane3Specs, lane3W, lane3PadR, lane3Measured) : { items: [], totalH: 0 };

    const maxInnerH = Math.max(lane1EntryH, stack2.totalH, stack3.totalH, lane4DataFrameH);
    const totalHeight = G.outerTop + maxInnerH + G.outerBottom;
    const centerYOffset = (colH: number): number => G.outerTop + Math.round((maxInnerH - colH) / 2);

    const entryBox = makeRect(lane1X, centerYOffset(lane1EntryH), lane1W, lane1EntryH);

    const clusterFrames: ClusterFrameLayout[] = [];
    const serviceCards = new Map<string, ServiceCardLayout>();
    const laneOfCluster = new Map<string, 2 | 3>();
    const specById = new Map<string, LaneSpec>();

    const placeLaneStack = (
      stack: ReturnType<typeof measureLaneStack>,
      lx: number,
      lw: number,
    ) => {
      let fy = centerYOffset(stack.totalH);
      for (const it of stack.items) {
        const { sp, colW, hdrH, headerOffset, showSubtitle, h, cardHeights } = it;
        const rect = makeRect(lx, fy, lw, h);
        const headerRect = makeRect(lx + 12, fy + 6, lw - 24, hdrH);
        const collapsedRect = sp.collapsed
          ? makeRect(lx + LANE_FRAME_PAD_L, fy + headerOffset, colW, 50)
          : undefined;
        const frame: ClusterFrameLayout = {
          id: sp.id,
          kind: sp.kind,
          band: sp.band,
          rect,
          headerRect,
          showSubtitle,
          title: sp.title,
          subtitle: sp.subtitle,
          totalCount: sp.totalCount,
          collapsible: sp.collapsible,
          collapsed: sp.collapsed,
          collapsedRect,
          allServiceIds: sp.allServiceIds,
          entryLink: sp.entryLink,
          entryLinks: sp.entryLink ? [sp.entryLink] : [],
        };
        clusterFrames.push(frame);
        laneOfCluster.set(sp.id, sp.lane);
        specById.set(sp.id, sp);

        let cy = fy + headerOffset;
        sp.cards.forEach((c0, rIdx) => {
          const ch = cardHeights[rIdx];
          const crect = makeRect(lx + LANE_FRAME_PAD_L, cy, colW, ch);
          serviceCards.set(c0.pid, {
            pid: c0.pid,
            clusterId: sp.id,
            rect: crect,
            routeTag: c0.routeTag,
            routeTitle: c0.routeTitle,
            routeInferred: c0.routeInferred,
            entryLink: allocatedLinks.serviceEntryLink.get(c0.pid),
            rowIdx: rIdx,
            rowMinTop: crect.y,
            rowMaxBottom: crect.bottom,
            isBottomRowInCluster: rIdx === sp.cards.length - 1,
          });
          cy += ch + cardGapAfter(sp.cards, rIdx);
        });

        fy += h + FRAME_STACK_GAP_Y;
      }
    };

    if (lane2W > 0) placeLaneStack(stack2, lane2X, lane2W);
    if (lane3W > 0) placeLaneStack(stack3, lane3X, lane3W);

    // 放置第 4 泳道（数据底座 + 隔离区上下分块）
    const dataFrameTop = centerYOffset(lane4DataFrameH);
    const dataFrameRect = makeRect(lane4X, dataFrameTop, lane4W, lane4DataFrameH);
    const storeCards: StoreCardLayout[] = [];
    let storeCurY = dataFrameTop + 42 + dataHdrExtraH;
    shownInfra.forEach((inf, idx) => {
      const sh = storeRowHeights[idx];
      const srect = makeRect(lane4X + 12, storeCurY, effectiveStoreW, sh);
      storeCards.push({
        item: inf,
        rect: srect,
        referenced: topo.referencedInfra.some((r) => r.id === inf.id),
        isMainDb: inf.id === topo.mainDbId,
      });
      storeCurY += sh + 12;
    });
    const storesBottomY =
      shownInfra.length === 0 ? dataFrameTop + 42 + dataHdrExtraH + 64 : storeCurY - 12;
    const isoZoneY = storesBottomY + 58;
    const isoZoneRect = makeRect(lane4X + 12, isoZoneY, isoW, minIsoH);
    const leftHeaderRect = makeRect(lane4X + 12, dataFrameTop + 8, lane4W - 24, 24 + dataHdrExtraH);
    const isoHeaderRect = makeRect(isoZoneRect.x, isoZoneRect.y - 28, isoZoneRect.w, 24);
    const leftHdrNeedWithNote =
      estimateTextUnits(leftTitle, 14.2) +
      (rawLeftNote ? estimateTextUnits(`· ${rawLeftNote}`, 13.8) + 14 : 0) +
      (hiddenUnrefCount > 0 ? 104 : 0) +
      24;

    const dataFrame: DataFrameLayout = {
      rect: dataFrameRect,
      leftHeaderRect,
      isoHeaderRect,
      leftZoneW: lane4W - 10,
      leftTitle,
      leftNote: lane4W - 28 >= leftHdrNeedWithNote ? rawLeftNote : undefined,
      projectSharedFallback,
      hiddenUnrefCount,
      storeCards,
      isoZoneRect,
    };

    // ── 生成从左到右平滑贝塞尔流向线与同列就近直连线（端口排序防交叉、端口错位防箭头碰撞） ──
    const buses: DirectedBusPath[] = [];
    const junctions: BusJunction[] = [];
    const pills: BusPillLabel[] = [];

    const calcPortY = (rect: LayoutRect, idx: number, total: number, step = 7): number => {
      if (total <= 1) return Math.round(rect.cy * 10) / 10;
      const offset = (idx - (total - 1) / 2) * step;
      return Math.round(Math.max(rect.y + 10, Math.min(rect.bottom - 10, rect.cy + offset)) * 10) / 10;
    };

    // A) 网关 (Lane 1) -> 全部公网站点框 (Lane 2)；纯内网/Worker 分支无公网站点时兜底连向第 3 泳道框，防止网关悬空断联
    const pubFrames = clusterFrames.filter((f) => specById.get(f.id)?.isPublicEntry);
    const entryTargetFrames = (
      pubFrames.length > 0
        ? pubFrames
        : clusterFrames.filter((f) => laneOfCluster.get(f.id) === 3)
    ).sort((a, b) => a.rect.cy - b.rect.cy);
    if (entryTargetFrames.length > 0) {
      const midGapEntry = Math.round((entryBox.right + entryTargetFrames[0].rect.x) / 2);
      const fallbackToBackend = pubFrames.length === 0;
      entryTargetFrames.forEach((f, idx) => {
        const sp = specById.get(f.id)!;
        const shellCard = sp.shellPid ? serviceCards.get(sp.shellPid) : undefined;
        const firstCard =
          shellCard ?? (f.allServiceIds.length > 0 ? serviceCards.get(f.allServiceIds[0]) : undefined);
        const targetY =
          f.collapsed && f.collapsedRect
            ? f.collapsedRect.cy
            : firstCard
              ? firstCard.rect.cy
              : f.headerRect.bottom + 36;
        const sy = calcPortY(entryBox, idx, entryTargetFrames.length, 7);
        const touch =
          sp.shellPid && !f.collapsed
            ? ['entry', sp.shellPid]
            : ['entry', ...f.allServiceIds];
        const curve = buildLaneCurvePath(
          entryBox.right,
          sy,
          f.rect.x - 2,
          targetY,
          ['entry', f.id],
          midGapEntry,
        );
        buses.push({
          key: `entry-drop-${idx}`,
          kind: 'entry',
          d: curve.d,
          dashed: fallbackToBackend || sp.shellInferred,
          markerEnd: 'arrow-neutral',
          touchNodes: touch,
          tooltip: fallbackToBackend ? '无公网壳服务 · 网关兜底路由关联' : '公网域名与路由分发',
          segments: curve.segments,
        });
      });
    }

    // 建立服务 -> 所属框索引
    const clusterOfService = new Map<string, ClusterFrameLayout>();
    for (const cf of clusterFrames) {
      for (const sid of cf.allServiceIds) clusterOfService.set(sid, cf);
    }

    // 收集全部跨泳道（Lane 2 <-> Lane 3）边与同泳道（Lane 2 内部 / Lane 3 内部）边，统一按 Sugiyama 端口排序避免交叉与箭头撞车
    interface CrossLaneEdgeTask {
      key: string;
      kind: 'prefix' | 'call';
      fromKey: string;
      toKey: string;
      fromRect: LayoutRect;
      toRect: LayoutRect;
      forward: boolean; // true: Lane 2 -> Lane 3; false: Lane 3 -> Lane 2
      dashed: boolean;
      markerEnd: 'arrow-neutral' | 'arrow-warn' | 'arrow-call';
      touchNodes: string[];
      tooltip: string;
      endpoints: string[];
    }

    const crossLaneTasks: CrossLaneEdgeTask[] = [];
    const crossTaskByKey = new Map<string, CrossLaneEdgeTask>();
    const prefixPairSet = new Set(topo.prefixEdges.map((pe) => `${pe.from}->${pe.to}`));

    interface SameLaneEdgeTask {
      key: string;
      kind: 'prefix' | 'call';
      lane: 2 | 3;
      cFrom: ClusterFrameLayout;
      cTo: ClusterFrameLayout;
      fromKey: string;
      toKey: string;
      fromRect: LayoutRect;
      toRect: LayoutRect;
      dashed: boolean;
      markerEnd: 'arrow-neutral' | 'arrow-warn' | 'arrow-call';
      touchNodes: string[];
      tooltip: string;
      endpoints: string[];
    }

    const sameLaneTasks: SameLaneEdgeTask[] = [];
    const sameTaskByKey = new Map<string, SameLaneEdgeTask>();

    // B1) 前缀分流边（shell -> member，兼容子框或整站局部压缩态）
    const pfxCrossByKey = new Map<string, CrossLaneEdgeTask>();
    const pfxSameByKey = new Map<string, SameLaneEdgeTask>();
    for (const pe of topo.prefixEdges) {
      const cFrom = clusterOfService.get(pe.from);
      const cTo = clusterOfService.get(pe.to);
      if (!cFrom || !cTo) continue;
      const shellCard = serviceCards.get(pe.from);
      const memberCard = serviceCards.get(pe.to);
      if (cFrom.id === cTo.id && (cFrom.collapsed || !shellCard || !memberCard)) continue;
      const fromEndpointKey = cFrom.collapsed || !shellCard ? cFrom.id : pe.from;
      const toEndpointKey = cTo.collapsed || !memberCard ? cTo.id : pe.to;
      const pfxBusKey = `pfx-${fromEndpointKey}-${toEndpointKey}`;
      const tooltip = `${pe.from} → ${pe.to}（前缀：${pe.prefixes.join('、') || '/'}）`;

      const existingPfxCross = pfxCrossByKey.get(pfxBusKey);
      if (existingPfxCross) {
        if (!existingPfxCross.touchNodes.includes(pe.from)) existingPfxCross.touchNodes.push(pe.from);
        if (!existingPfxCross.touchNodes.includes(pe.to)) existingPfxCross.touchNodes.push(pe.to);
        if (!existingPfxCross.tooltip.includes(tooltip)) existingPfxCross.tooltip = `${existingPfxCross.tooltip}；${tooltip}`;
        if (pe.viaConvention) {
          existingPfxCross.dashed = true;
          existingPfxCross.markerEnd = 'arrow-warn';
        }
        continue;
      }
      const existingPfxSame = pfxSameByKey.get(pfxBusKey);
      if (existingPfxSame) {
        if (!existingPfxSame.touchNodes.includes(pe.from)) existingPfxSame.touchNodes.push(pe.from);
        if (!existingPfxSame.touchNodes.includes(pe.to)) existingPfxSame.touchNodes.push(pe.to);
        if (!existingPfxSame.tooltip.includes(tooltip)) existingPfxSame.tooltip = `${existingPfxSame.tooltip}；${tooltip}`;
        if (pe.viaConvention) {
          existingPfxSame.dashed = true;
          existingPfxSame.markerEnd = 'arrow-warn';
        }
        continue;
      }

      const fromRect =
        cFrom.collapsed || !shellCard ? (cFrom.collapsedRect ?? cFrom.rect) : shellCard.rect;
      const toRect =
        cTo.collapsed || !memberCard ? (cTo.collapsedRect ?? cTo.rect) : memberCard.rect;
      const lFrom = laneOfCluster.get(cFrom.id)!;
      const lTo = laneOfCluster.get(cTo.id)!;
      const markerEnd = pe.viaConvention ? 'arrow-warn' : 'arrow-neutral';
      const endpoints = [
        fromEndpointKey,
        toEndpointKey,
        cFrom.id,
        cTo.id,
        ...(cFrom.collapsedRect ? [`collapsed:${cFrom.id}`] : []),
        ...(cTo.collapsedRect ? [`collapsed:${cTo.id}`] : []),
      ];

      if (lFrom !== lTo) {
        const task: CrossLaneEdgeTask = {
          key: pfxBusKey,
          kind: 'prefix',
          fromKey: fromEndpointKey,
          toKey: toEndpointKey,
          fromRect,
          toRect,
          forward: lFrom < lTo,
          dashed: pe.viaConvention,
          markerEnd,
          touchNodes: [pe.from, pe.to],
          tooltip,
          endpoints,
        };
        crossLaneTasks.push(task);
        pfxCrossByKey.set(pfxBusKey, task);
      } else {
        const task: SameLaneEdgeTask = {
          key: pfxBusKey,
          kind: 'prefix',
          lane: lFrom,
          cFrom,
          cTo,
          fromKey: fromEndpointKey,
          toKey: toEndpointKey,
          fromRect,
          toRect,
          dashed: pe.viaConvention,
          markerEnd,
          touchNodes: [pe.from, pe.to],
          tooltip,
          endpoints,
        };
        sameLaneTasks.push(task);
        pfxSameByKey.set(pfxBusKey, task);
      }
    }

    // B2) 服务间调用边（svcEdges）
    const seenIntraCallPairs = new Set<string>();
    for (const se of topo.svcEdges) {
      const directKey = `${se.from}->${se.to}`;
      if (prefixPairSet.has(directKey)) continue;
      const cFrom = clusterOfService.get(se.from);
      const cTo = clusterOfService.get(se.to);
      if (!cFrom || !cTo) continue;

      if (cFrom.id === cTo.id) {
        if (cFrom.collapsed || seenIntraCallPairs.has(directKey)) continue;
        seenIntraCallPairs.add(directKey);
        const fromCard = serviceCards.get(se.from);
        const toCard = serviceCards.get(se.to);
        if (!fromCard || !toCard) continue;
        sameLaneTasks.push({
          key: `same-cluster-call-${directKey}`,
          kind: 'call',
          lane: laneOfCluster.get(cFrom.id)!,
          cFrom,
          cTo,
          fromKey: se.from,
          toKey: se.to,
          fromRect: fromCard.rect,
          toRect: toCard.rect,
          dashed: false,
          markerEnd: 'arrow-call',
          touchNodes: [se.from, se.to],
          tooltip: `${se.from} → ${se.to}${se.envKeys.length ? `（${se.envKeys.join('、')}）` : ''}`,
          endpoints: [se.from, se.to, cFrom.id],
        });
        continue;
      }

      const fromCard = serviceCards.get(se.from);
      const toCard = serviceCards.get(se.to);
      const fromEndpointKey = cFrom.collapsed || !fromCard ? cFrom.id : se.from;
      const toEndpointKey = cTo.collapsed || !toCard ? cTo.id : se.to;
      const pairKey = `${fromEndpointKey}->${toEndpointKey}`;
      const busKey = `cross-call-${pairKey}`;
      const nextCallDesc = `${se.from} → ${se.to}${se.envKeys.length ? `（${se.envKeys.join('、')}）` : ''}`;

      const existingCross = crossTaskByKey.get(busKey);
      if (existingCross) {
        if (!existingCross.touchNodes.includes(se.from)) existingCross.touchNodes.push(se.from);
        if (!existingCross.touchNodes.includes(se.to)) existingCross.touchNodes.push(se.to);
        if (!existingCross.tooltip.includes(nextCallDesc)) {
          existingCross.tooltip = `${existingCross.tooltip}；${nextCallDesc}`;
        }
        continue;
      }
      const existingSame = sameTaskByKey.get(busKey);
      if (existingSame) {
        if (!existingSame.touchNodes.includes(se.from)) existingSame.touchNodes.push(se.from);
        if (!existingSame.touchNodes.includes(se.to)) existingSame.touchNodes.push(se.to);
        if (!existingSame.tooltip.includes(nextCallDesc)) {
          existingSame.tooltip = `${existingSame.tooltip}；${nextCallDesc}`;
        }
        continue;
      }

      const fromRect =
        cFrom.collapsed || !fromCard ? (cFrom.collapsedRect ?? cFrom.rect) : fromCard.rect;
      const toRect =
        cTo.collapsed || !toCard ? (cTo.collapsedRect ?? cTo.rect) : toCard.rect;
      const lFrom = laneOfCluster.get(cFrom.id)!;
      const lTo = laneOfCluster.get(cTo.id)!;
      const isWorkerCallback = cFrom.kind === 'worker-grid' && cTo.kind !== 'worker-grid';
      const endpoints = [
        fromEndpointKey,
        toEndpointKey,
        cFrom.id,
        cTo.id,
        ...(cFrom.collapsedRect ? [`collapsed:${cFrom.id}`] : []),
        ...(cTo.collapsedRect ? [`collapsed:${cTo.id}`] : []),
      ];

      if (lFrom !== lTo) {
        const task: CrossLaneEdgeTask = {
          key: busKey,
          kind: 'call',
          fromKey: fromEndpointKey,
          toKey: toEndpointKey,
          fromRect,
          toRect,
          forward: lFrom < lTo,
          dashed: isWorkerCallback,
          markerEnd: 'arrow-call',
          touchNodes: [se.from, se.to],
          tooltip: nextCallDesc,
          endpoints,
        };
        crossLaneTasks.push(task);
        crossTaskByKey.set(busKey, task);
      } else {
        const task: SameLaneEdgeTask = {
          key: busKey,
          kind: 'call',
          lane: lFrom,
          cFrom,
          cTo,
          fromKey: fromEndpointKey,
          toKey: toEndpointKey,
          fromRect,
          toRect,
          dashed: isWorkerCallback,
          markerEnd: 'arrow-call',
          touchNodes: [se.from, se.to],
          tooltip: nextCallDesc,
          endpoints,
        };
        sameLaneTasks.push(task);
        sameTaskByKey.set(busKey, task);
      }
    }

    // 统一规划第 2/3 泳道卡片的全部右侧端口（跨泳道边 + 同泳道受阻绕右通道边共享同一套 Sugiyama 端口表，彻底杜绝第 2 泳道右边框端口重叠）
    const laneObstacles = (ln: 2 | 3): Array<{ key: string; rect: LayoutRect }> => {
      const obs: Array<{ key: string; rect: LayoutRect }> = [];
      for (const cf of clusterFrames) {
        if (laneOfCluster.get(cf.id) !== ln) continue;
        obs.push({ key: `hdr:${cf.id}`, rect: cf.headerRect });
        if (cf.collapsed && cf.collapsedRect) {
          obs.push({ key: cf.id, rect: cf.collapsedRect });
        } else {
          for (const sid of cf.allServiceIds) {
            const sc = serviceCards.get(sid);
            if (sc) obs.push({ key: sid, rect: sc.rect });
          }
        }
      }
      return obs;
    };
    const obsByLane = { 2: laneObstacles(2), 3: laneObstacles(3) };

    const preparedSameTasks = sameLaneTasks.map((t) => {
      const minY = Math.min(t.fromRect.bottom, t.toRect.bottom);
      const maxY = Math.max(t.fromRect.y, t.toRect.y);
      const midX = Math.round((t.fromRect.cx + t.toRect.cx) / 2);
      const blockedVertically = obsByLane[t.lane].some((ob) => {
        if (ob.key === t.fromKey || ob.key === t.toKey) return false;
        return (
          ob.rect.bottom > minY + 1 &&
          ob.rect.y < maxY - 1 &&
          midX > ob.rect.x - 6 &&
          midX < ob.rect.right + 6
        );
      });
      return { t, midX, blockedVertically };
    });

    interface UnifiedPortEntry {
      portId: string;
      peerY: number;
    }
    const unifiedRightPorts = new Map<string, UnifiedPortEntry[]>();
    const pushRightPort = (ownerKey: string, portId: string, peerY: number) => {
      const list = unifiedRightPorts.get(ownerKey) ?? [];
      list.push({ portId, peerY });
      unifiedRightPorts.set(ownerKey, list);
    };

    const leftPortMap = new Map<string, CrossLaneEdgeTask[]>();
    for (const t of crossLaneTasks) {
      const rOwner = t.forward ? t.fromKey : t.toKey;
      const lOwner = t.forward ? t.toKey : t.fromKey;
      pushRightPort(rOwner, `cross:${t.key}`, t.forward ? t.toRect.cy : t.fromRect.cy);
      const lList = leftPortMap.get(lOwner) ?? [];
      lList.push(t);
      leftPortMap.set(lOwner, lList);
    }
    for (const { t, blockedVertically } of preparedSameTasks) {
      if (!blockedVertically) continue;
      pushRightPort(t.fromKey, `same-out:${t.key}`, t.toRect.cy);
      pushRightPort(t.toKey, `same-in:${t.key}`, t.fromRect.cy);
    }

    for (const list of unifiedRightPorts.values()) {
      list.sort((a, b) => a.peerY - b.peerY || a.portId.localeCompare(b.portId));
    }
    for (const list of leftPortMap.values()) {
      list.sort((a, b) => (a.forward ? a.fromRect.cy : a.toRect.cy) - (b.forward ? b.fromRect.cy : b.toRect.cy));
    }

    const resolveRightPortY = (ownerKey: string, portId: string, rect: LayoutRect, step = 6): number => {
      const list = unifiedRightPorts.get(ownerKey);
      if (!list || list.length <= 1) return Math.round(rect.cy * 10) / 10;
      const idx = Math.max(0, list.findIndex((p) => p.portId === portId));
      return calcPortY(rect, idx, list.length, step);
    };

    // 渲染跨泳道（Lane 2 <-> Lane 3）平滑 S 曲线，按对端 Y 排序分配独立端口避免箭头碰撞
    if (crossLaneTasks.length > 0) {
      const midGap23 = Math.round((lane2X + lane2W + lane3X) / 2);
      for (const t of crossLaneTasks) {
        if (t.forward) {
          const inList = leftPortMap.get(t.toKey)!;
          const sy = resolveRightPortY(t.fromKey, `cross:${t.key}`, t.fromRect, 6);
          const ty = calcPortY(t.toRect, inList.indexOf(t), inList.length, 7);
          const curve = buildLaneCurvePath(
            t.fromRect.right,
            sy,
            t.toRect.x - 2,
            ty,
            t.endpoints,
            midGap23,
          );
          buses.push({
            key: t.key,
            kind: t.kind,
            d: curve.d,
            dashed: t.dashed,
            markerEnd: t.markerEnd,
            touchNodes: t.touchNodes,
            tooltip: t.tooltip,
            segments: curve.segments,
          });
        } else {
          const outList = leftPortMap.get(t.fromKey)!;
          const sy = calcPortY(t.fromRect, outList.indexOf(t), outList.length, 6);
          const ty = resolveRightPortY(t.toKey, `cross:${t.key}`, t.toRect, 7);
          const curve = buildLaneCurvePath(
            t.fromRect.x,
            sy,
            t.toRect.right + 2,
            ty,
            t.endpoints,
            midGap23,
          );
          buses.push({
            key: t.key,
            kind: t.kind,
            d: curve.d,
            dashed: t.dashed,
            markerEnd: t.markerEnd,
            touchNodes: t.touchNodes,
            tooltip: t.tooltip,
            segments: curve.segments,
          });
        }
      }
    }

    // 渲染同泳道调用线：相邻无障碍直接垂直一步直指（19u），跨卡/跨框走右侧独立净空槽（与跨泳道边共享右侧端口表，绝不碰撞）
    if (preparedSameTasks.length > 0) {
      const intraSlotCountByFrame = new Map<string, number>();
      let interLane2Slot = 0;
      let interLane3Slot = 0;

      for (const { t, midX, blockedVertically } of preparedSameTasks) {
        let pts: Array<[number, number]>;
        if (!blockedVertically) {
          const hasReverse = sameLaneTasks.some(
            (other) => other.fromKey === t.toKey && other.toKey === t.fromKey,
          );
          const goingDown = t.toRect.cy >= t.fromRect.cy;
          const lineX = midX + (hasReverse ? (goingDown ? -6 : 6) : 0);
          pts = goingDown
            ? [
                [lineX, t.fromRect.bottom],
                [lineX, t.toRect.y - 2],
              ]
            : [
                [lineX, t.fromRect.y],
                [lineX, t.toRect.bottom + 2],
              ];
        } else if (t.cFrom.id === t.cTo.id) {
          const slot = intraSlotCountByFrame.get(t.cFrom.id) ?? 0;
          intraSlotCountByFrame.set(t.cFrom.id, slot + 1);
          const gx = t.cFrom.rect.right - 6 - (slot % 3) * 4;
          const sy = resolveRightPortY(t.fromKey, `same-out:${t.key}`, t.fromRect, 7);
          const ty = resolveRightPortY(t.toKey, `same-in:${t.key}`, t.toRect, 7);
          pts = [
            [t.fromRect.right, sy],
            [gx, sy],
            [gx, ty],
            [t.toRect.right + 2, ty],
          ];
        } else {
          const laneRight = t.lane === 3 ? lane3X + lane3W : lane2X + lane2W;
          const slot = t.lane === 3 ? interLane3Slot++ : interLane2Slot++;
          const gx = laneRight + 8 + (slot % 4) * 4;
          const sy = resolveRightPortY(t.fromKey, `same-out:${t.key}`, t.fromRect, 7);
          const ty = resolveRightPortY(t.toKey, `same-in:${t.key}`, t.toRect, 7);
          pts = [
            [t.fromRect.right, sy],
            [gx, sy],
            [gx, ty],
            [t.toRect.right + 2, ty],
          ];
        }

        const op = buildOrthoPath(pts, t.endpoints);
        buses.push({
          key: t.key,
          kind: t.kind,
          d: op.d,
          dashed: t.dashed,
          markerEnd: t.markerEnd,
          touchNodes: t.touchNodes,
          tooltip: t.tooltip,
          segments: op.segments,
        });
      }
    }

    // C) 服务泳道 (Lane 3 / Lane 2) -> 数据底座与数据库隔离泳道 (Lane 4)
    const dbAccessingFrames = clusterFrames.filter((cf) => {
      if (hasExplicitRefs) {
        return topo.infraEdges.some((ie) => cf.allServiceIds.includes(ie.from));
      }
      if (projectSharedFallback) {
        return cf.allServiceIds.some(
          (pid) => topo.nodeById.get(pid)?.role !== 'web' || clusterFrames.length === 1,
        );
      }
      return false;
    });

    if (dbAccessingFrames.length > 0 && (storeCards.length > 0 || hasIsoFlow)) {
      const allDbServiceTouch = hasExplicitRefs
        ? Array.from(new Set(topo.infraEdges.map((e) => e.from)))
        : dbAccessingFrames.flatMap((c) => c.allServiceIds);
      const allActiveStores = storeCards.filter((sc) => sc.referenced || projectSharedFallback);
      const allInfraTouch = [
        ...allDbServiceTouch,
        ...allActiveStores.map((s) => `infra:${s.item.id}`),
      ];

      const sharedInletY =
        storeCards.length > 0
          ? Math.round((storeCards[0].rect.y + storeCards[storeCards.length - 1].rect.bottom) / 2)
          : dataFrameRect.y + 68;
      const isoInletY = Math.round(isoZoneRect.cy);
      const frontLane: 2 | 3 = lane3W > 0 ? 3 : 2;
      const frontLaneRight = lane3W > 0 ? lane3X + lane3W : lane2X + lane2W;
      const hasRightInterCalls = sameLaneTasks.some(
        (t) => t.lane === frontLane && t.cFrom.id !== t.cTo.id,
      );
      const dataRailX = hasRightInterCalls
        ? lane4X - 16
        : Math.round((frontLaneRight + lane4X) / 2);
      const frontDbFrames = dbAccessingFrames.filter((cf) => laneOfCluster.get(cf.id) === frontLane);
      const backDbFrames = dbAccessingFrames.filter((cf) => laneOfCluster.get(cf.id) !== frontLane);
      const usedFeederKeys = new Set<string>();

      const nextFeederKey = (cf: ClusterFrameLayout): string => {
        const semId = specById.get(cf.id)?.semanticSiteId ?? cf.id;
        const preferred = `data-feeder-${semId}`;
        if (!usedFeederKeys.has(preferred)) {
          usedFeederKeys.add(preferred);
          return preferred;
        }
        const direct = `data-feeder-${cf.id}`;
        if (!usedFeederKeys.has(direct)) {
          usedFeederKeys.add(direct);
          return direct;
        }
        const laneScoped = `data-feeder-lane${laneOfCluster.get(cf.id) ?? 2}:${cf.id}`;
        usedFeederKeys.add(laneScoped);
        return laneScoped;
      };

      const feederTouchOf = (cf: ClusterFrameLayout): string[] => {
        const svcs = hasExplicitRefs
          ? cf.allServiceIds.filter((pid) => topo.infraEdges.some((e) => e.from === pid))
          : cf.allServiceIds;
        const stores = hasExplicitRefs
          ? Array.from(
              new Set(
                topo.infraEdges
                  .filter((e) => svcs.includes(e.from))
                  .map((e) => `infra:${e.to}`),
              ),
            )
          : allActiveStores.map((s) => `infra:${s.item.id}`);
        return [...svcs, ...stores];
      };

      for (const cf of frontDbFrames) {
        const targetInY = allActiveStores.length > 0 ? sharedInletY : isoInletY;
        const ortho = buildOrthoPath(
          [
            [cf.rect.right, cf.rect.cy],
            [dataRailX, cf.rect.cy],
            [dataRailX, targetInY],
          ],
          [cf.id, 'data-foundation'],
        );
        buses.push({
          key: nextFeederKey(cf),
          kind: 'data',
          d: ortho.d,
          dashed: projectSharedFallback,
          touchNodes: feederTouchOf(cf),
          tooltip: `${cf.title} → 共享数据底座`,
          segments: ortho.segments,
        });
      }

      if (backDbFrames.length > 0) {
        const lane3Frames = clusterFrames.filter((f) => laneOfCluster.get(f.id) === 3);
        const topClearY =
          lane3Frames.length > 0
            ? Math.max(6, Math.min(...lane3Frames.map((f) => f.rect.y)) - 12)
            : G.outerTop;
        const botClearY =
          lane3Frames.length > 0
            ? Math.max(...lane3Frames.map((f) => f.rect.bottom)) + 12
            : totalHeight - 6;
        const midGap23 = Math.round((lane2X + lane2W + lane3X) / 2);

        for (const cf of backDbFrames) {
          const corridorY =
            Math.abs(cf.rect.cy - topClearY) <= Math.abs(cf.rect.cy - botClearY)
              ? topClearY
              : botClearY;
          const targetInY = allActiveStores.length > 0 ? sharedInletY : isoInletY;
          const hideBypass = frontDbFrames.length > 0;
          const tail: Array<[number, number]> = hideBypass
            ? [[lane4X - 2, targetInY]]
            : [];
          const bp = buildOrthoPath(
            [
              [cf.rect.right, cf.rect.cy],
              [midGap23, cf.rect.cy],
              [midGap23, corridorY],
              [dataRailX, corridorY],
              [dataRailX, targetInY],
              ...tail,
            ],
            [cf.id, 'data-foundation'],
          );
          buses.push({
            key: nextFeederKey(cf),
            kind: 'data',
            d: bp.d,
            dashed: projectSharedFallback,
            hiddenAtRest: hideBypass,
            markerEnd: hideBypass ? 'arrow-call' : undefined,
            touchNodes: feederTouchOf(cf),
            tooltip: `${cf.title} → 共享数据底座`,
            segments: bp.segments,
          });
        }
      }

      if (allActiveStores.length > 0) {
        if (
          frontDbFrames.length >= 2 ||
          hasIsoFlow ||
          (frontDbFrames.length === 0 && backDbFrames.length >= 2)
        ) {
          junctions.push({
            x: dataRailX,
            y: sharedInletY,
            kind: 'data',
            touchNodes: allInfraTouch,
          });
        }
        const storeInlet = buildOrthoPath(
          [
            [dataRailX, sharedInletY],
            [lane4X - 2, sharedInletY],
          ],
          ['data-foundation'],
        );
        buses.push({
          key: 'data-inlet-shared',
          kind: 'data',
          d: storeInlet.d,
          dashed: projectSharedFallback,
          markerEnd: 'arrow-call',
          touchNodes: allInfraTouch,
          tooltip: hasExplicitRefs
            ? `${allDbServiceTouch.length} 个服务读写共享基础设施`
            : '通过项目公共环境变量共享连接',
          segments: storeInlet.segments,
        });
      }

      if (hasIsoFlow) {
        const isoPts: Array<[number, number]> =
          allActiveStores.length > 0
            ? [
                [dataRailX, sharedInletY],
                [dataRailX, isoInletY],
                [lane4X - 2, isoInletY],
              ]
            : [
                [dataRailX, isoInletY],
                [lane4X - 2, isoInletY],
              ];
        const isoBranch = buildOrthoPath(isoPts, ['iso-zone', 'data-foundation']);
        buses.push({
          key: 'iso-split-trunk',
          kind: 'iso',
          d: isoBranch.d,
          dashed: isoPreview,
          animated: true,
          markerEnd: isoPreview ? 'arrow-warn' : 'arrow-ok',
          touchNodes: allDbServiceTouch,
          tooltip: isoPreview
            ? '待保存预览：保存后实验副本写流量将分流至独立克隆隔离库'
            : '统一战线已生效：实验副本写流量已定向至右侧独立隔离库',
          segments: isoBranch.segments,
        });
      }
    }

    const finalHeight = Math.max(
      totalHeight,
      ...buses.flatMap((b) => b.segments.map((s) => Math.max(s.y1, s.y2) + 12)),
    );

    return {
      width: canvasW,
      height: finalHeight,
      entryBox,
      stackGwEntriesBelow,
      gwEntries: unclaimedGwEntries,
      clusterFrames,
      serviceCards,
      dataFrame,
      buses,
      junctions,
      pills,
    };
  }
  const hostTextW = Math.max(
    estimateTextUnits(topo.entryHost, 14.2, true),
    estimateTextUnits('公网入口网关 · 域名与前缀总分发', 13.8),
  );
  const gwPillTextWidths = unclaimedGwEntries.map((e) =>
    Math.ceil(estimateTextUnits(e.name, 13.8) * 1.05),
  );
  const gwPillWidths = gwPillTextWidths.map((tw) => tw + 36);
  const hasOversizedGwPill = gwPillWidths.some((w) => w > 352);
  const totalGwPillsSingleRowW =
    gwPillWidths.reduce((s, w) => s + w, 0) + Math.max(0, gwPillWidths.length - 1) * 4;
  const rightGwMaxW = 352; // 对应 JSX max-w-[22rem]
  const rightGwNeed = unclaimedGwCount === 0 ? 0 : Math.min(rightGwMaxW, totalGwPillsSingleRowW);
  const maxSingleGwPillW = gwPillWidths.length > 0 ? Math.max(...gwPillWidths) : 0;
  const desiredEntryW = Math.min(
    720,
    Math.max(
      G.entryW,
      68 + hostTextW + (unclaimedGwCount > 0 && !hasOversizedGwPill ? rightGwNeed + 12 : 0) + 12,
      hasOversizedGwPill ? maxSingleGwPillW + 24 : 0,
    ),
  );
  const maxClustersW = Math.max(
    Math.min(desiredEntryW, availUnits - G.outerMarginX * 2),
    minDataFrameW,
    ...band1Rows.map(rowTotalW),
    ...band2Rows.map(rowTotalW),
  );
  const canvasW = maxClustersW + G.outerMarginX * 2;
  const actualEntryW = Math.min(maxClustersW, desiredEntryW);
  const stackGwEntriesBelow =
    unclaimedGwCount > 0 &&
    (hasOversizedGwPill || actualEntryW < 68 + hostTextW + rightGwNeed + 24);
  const entryLeftTextAvailW = Math.max(
    96,
    actualEntryW - 68 - (stackGwEntriesBelow ? 12 : unclaimedGwCount > 0 ? rightGwNeed + 12 : 12),
  );
  const entryHostExtraLines = Math.max(
    0,
    Math.ceil((estimateTextUnits(topo.entryHost, 14.2, true) * 1.06) / entryLeftTextAvailW) - 1,
  );
  const entrySubExtraLines = Math.max(
    0,
    Math.ceil((estimateTextUnits('公网入口网关 · 域名与前缀总分发', 13.8, false) * 1.05) / entryLeftTextAvailW) - 1,
  );
  const entryTextWrapH = (entryHostExtraLines + entrySubExtraLines) * 19;
  const pillContainerAvailW = stackGwEntriesBelow
    ? Math.max(120, actualEntryW - 24)
    : rightGwMaxW;
  const gwPillItems = gwPillTextWidths.map((tw) => {
    const pillTextAvailW = Math.max(48, pillContainerAvailW - 36);
    const pillExtraLines = Math.max(0, Math.ceil((tw * 1.05) / pillTextAvailW) - 1);
    return {
      w: Math.min(pillContainerAvailW, tw + 36),
      h: 26 + pillExtraLines * 19,
    };
  });
  const gwPillsTotalH = measureFlexWrapHeight(gwPillItems, pillContainerAvailW, 4, 4);
  const dynamicEntryH = stackGwEntriesBelow
    ? G.entryH + entryTextWrapH + gwPillsTotalH + 14
    : G.entryH + Math.max(entryTextWrapH, Math.max(0, gwPillsTotalH - 26));

  const entryBox = makeRect((canvasW - actualEntryW) / 2, G.outerTop, actualEntryW, dynamicEntryH);

  const clusterFrames: ClusterFrameLayout[] = [];
  const serviceCards = new Map<string, ServiceCardLayout>();
  const preparedById = new Map<string, { prep: PreparedCluster; frame: ClusterFrameLayout; bandRowGlobalIdx: number }>();

  let cursorY = entryBox.bottom + (band1Rows.length > 0 ? G.entryGapY : 24);
  let globalBandRowIdx = 0;
  const bandRowYBounds: Array<{ top: number; bottom: number; frames: ClusterFrameLayout[] }> = [];

  const placeBandRows = (rows: PreparedCluster[][]) => {
    rows.forEach((row, rIdx) => {
      if (rIdx > 0) cursorY += G.bandGapY;
      const rw = rowTotalW(row);
      let fx = (canvasW - rw) / 2;
      const rowHeight = Math.max(...row.map((p) => p.h));
      const placedInRow: ClusterFrameLayout[] = [];

      for (const p of row) {
        const rect = makeRect(fx, cursorY, p.w, p.h);
        const headerRect = makeRect(fx + 14, cursorY + 6, p.w - 28, 22);
        const collapsedRect = p.collapsed
          ? makeRect(fx + G.framePadX, cursorY + G.frameHeaderH, p.w - G.framePadX * 2, 48)
          : undefined;
        const singleClusterLink = allocatedLinks.clusterEntryLink.get(p.cluster.id);
        const frame: ClusterFrameLayout = {
          id: p.cluster.id,
          kind: p.cluster.kind,
          band: p.cluster.band,
          rect,
          headerRect,
          showSubtitle: p.showSubtitle,
          title: p.cluster.title,
          subtitle: p.cluster.subtitle,
          totalCount: p.cluster.allServiceIds.length,
          collapsible: p.collapsible,
          collapsed: p.collapsed,
          collapsedRect,
          allServiceIds: p.cluster.allServiceIds,
          entryLink: singleClusterLink,
          entryLinks: singleClusterLink ? [singleClusterLink] : [],
        };
        clusterFrames.push(frame);
        placedInRow.push(frame);
        preparedById.set(p.cluster.id, { prep: p, frame, bandRowGlobalIdx: globalBandRowIdx });

        const rowBoundsInCluster = new Map<number, { minTop: number; maxBottom: number }>();
        for (const lc of p.localCards) {
          const topY = cursorY + lc.ly;
          const botY = topY + lc.h;
          const curB = rowBoundsInCluster.get(lc.rowIdx);
          if (!curB) rowBoundsInCluster.set(lc.rowIdx, { minTop: topY, maxBottom: botY });
          else {
            curB.minTop = Math.min(curB.minTop, topY);
            curB.maxBottom = Math.max(curB.maxBottom, botY);
          }
        }

        for (const lc of p.localCards) {
          const rb = rowBoundsInCluster.get(lc.rowIdx)!;
          serviceCards.set(lc.pid, {
            pid: lc.pid,
            clusterId: p.cluster.id,
            rect: makeRect(fx + lc.lx, cursorY + lc.ly, lc.w, lc.h),
            routeTag: lc.routeTag,
            routeTitle: lc.routeTitle,
            routeInferred: lc.routeInferred,
            entryLink: allocatedLinks.serviceEntryLink.get(lc.pid),
            rowIdx: lc.rowIdx,
            rowMinTop: rb.minTop,
            rowMaxBottom: rb.maxBottom,
            isBottomRowInCluster: lc.isBottomRow,
          });
        }
        fx += p.w + G.frameGapX;
      }

      bandRowYBounds.push({ top: cursorY, bottom: cursorY + rowHeight, frames: placedInRow });
      cursorY += rowHeight;
      globalBandRowIdx += 1;
    });
  };

  placeBandRows(band1Rows);
  if (band2Rows.length > 0) {
    if (band1Rows.length > 0) cursorY += G.bandGapY;
    placeBandRows(band2Rows);
  }

  const servicesBottomY = cursorY;
  const dataFrameTop = servicesBottomY + G.dataBusGapY;
  const dataFrameW = canvasW - G.outerMarginX * 2;
  const dataFrameX = G.outerMarginX;
  const isoW = stackDataVertical ? dataFrameW - 28 : Math.max(G.isoZoneMinW, Math.round(dataFrameW * 0.35));
  const leftZoneW = stackDataVertical ? dataFrameW - 28 : dataFrameW - isoW - 28;

  const availStoreInnerW = stackDataVertical ? leftZoneW : leftZoneW - 20;
  const actualStoreCols = Math.max(
    1,
    Math.min(2, Math.floor((availStoreInnerW + G.storeGap) / (minStoreCardW + G.storeGap))),
  );
  // 让存储卡片充分利用左侧数据区宽度（单列最高 340，双列均分最高 310），并按真实调用者文案折行增高，彻底消除截断
  const effectiveStoreW =
    shownInfra.length === 0
      ? minStoreCardW
      : Math.min(
          actualStoreCols === 1 ? 340 : 310,
          Math.max(
            minStoreCardW,
            Math.floor((availStoreInnerW - (Math.min(actualStoreCols, shownInfra.length) - 1) * G.storeGap) / Math.min(actualStoreCols, shownInfra.length)),
          ),
        );

  const storeUsedTextOf = (inf: PanelInfraInfo): string => {
    const usedBy = topo.infraUsedBy.get(inf.id);
    if (usedBy && usedBy.length > 0) return `被 ${usedBy.join('、')} 使用`;
    if (projectSharedFallback) return '所有分支共用（公共环境变量）';
    return `${inf.id}-vol`;
  };

  const storeCards: StoreCardLayout[] = [];
  const storeStartY = dataFrameTop + 40;
  let storeCursorY = storeStartY;
  let storeBottom = storeStartY + 58;

  if (shownInfra.length > 0) {
    for (let i = 0; i < shownInfra.length; i += actualStoreCols) {
      const slice = shownInfra.slice(i, i + actualStoreCols);
      if (i > 0) storeCursorY += 14;
      const innerTextW = Math.max(110, effectiveStoreW - 22);
      const nameAvailW = Math.max(84, effectiveStoreW - 72);
      const maxExtraLines = Math.max(
        0,
        ...slice.map((inf) => {
          const nameW = estimateTextUnits(inf.name || inf.id, 14, false);
          const nameExtra = Math.max(0, Math.ceil((nameW * 1.06) / nameAvailW) - 1);
          const txtW = estimateTextUnits(storeUsedTextOf(inf), 14, false);
          const usedExtra = Math.max(0, Math.ceil((txtW * 1.06) / innerTextW) - 1);
          return nameExtra + usedExtra;
        }),
      );
      const rowStoreH = G.storeCardH + maxExtraLines * 19;
      const rw = slice.length * effectiveStoreW + (slice.length - 1) * G.storeGap;
      const sx = dataFrameX + 14 + Math.max(0, (availStoreInnerW - rw) / 2);
      slice.forEach((inf, j) => {
        const rect = makeRect(sx + j * (effectiveStoreW + G.storeGap), storeCursorY, effectiveStoreW, rowStoreH);
        storeCards.push({
          item: inf,
          rect,
          referenced: topo.referencedInfra.some((r) => r.id === inf.id),
          isMainDb: inf.id === topo.mainDbId,
        });
        storeBottom = Math.max(storeBottom, rect.bottom);
      });
      storeCursorY += rowStoreH;
    }
  }

  const computedIsoPreviewH =
    isoPreview && topo.isoMirrorInfra.length > 0
      ? topo.isoMirrorInfra.reduce((sum, inf, idx) => {
          const isoNameAvailW = Math.max(84, isoW - 72);
          const isoInnerTextW = Math.max(110, isoW - 22);
          const nameW = estimateTextUnits(inf.name || inf.id, 14, false);
          const nameExtra = Math.max(0, Math.ceil((nameW * 1.06) / isoNameAvailW) - 1);
          const usedW = estimateTextUnits(`${inf.id}-iso`, 14, false);
          const usedExtra = Math.max(0, Math.ceil((usedW * 1.06) / isoInnerTextW) - 1);
          return sum + G.storeCardH + (nameExtra + usedExtra) * 19 + (idx > 0 ? 8 : 0);
        }, 0) + 8
      : 0;
  const minIsoH = Math.max(98, 90 + (options.isoExtraHeight ?? 0), computedIsoPreviewH);
  const isoZoneY = stackDataVertical ? storeBottom + 60 : dataFrameTop + 40;
  const dataInnerBottom = stackDataVertical
    ? isoZoneY + minIsoH
    : Math.max(storeBottom, isoZoneY + minIsoH);
  const dataFrameH = dataInnerBottom - dataFrameTop + 16;
  const dataFrameRect = makeRect(dataFrameX, dataFrameTop, dataFrameW, dataFrameH);
  const isoZoneRect = makeRect(
    stackDataVertical ? dataFrameX + 14 : dataFrameRect.right - isoW - 14,
    isoZoneY,
    isoW,
    stackDataVertical ? minIsoH : dataFrameH - 56,
  );

  const leftTitle = hasExplicitRefs
    ? `共享基础设施 · 已引用 ${topo.referencedInfra.length}`
    : projectSharedFallback
      ? `共享基础设施 · 项目共享 ${topo.unreferencedInfra.length}`
      : '共享基础设施';
  const rawLeftNote = hasExplicitRefs
    ? '同项目所有分支共用实例'
    : projectSharedFallback
      ? '项目公共环境变量共享'
      : undefined;
  const leftHdrNeedWithNote =
    estimateTextUnits(leftTitle, 14.2) +
    (rawLeftNote ? estimateTextUnits(`· ${rawLeftNote}`, 13.8) + 14 : 0) +
    (hiddenUnrefCount > 0 ? 104 : 0) +
    24;

  const leftHeaderRect = makeRect(dataFrameX + 14, dataFrameTop + 8, leftZoneW - 8, 22);
  const isoHeaderRect = makeRect(isoZoneRect.x, isoZoneRect.y - 26, isoZoneRect.w, 22);

  const dataFrame: DataFrameLayout = {
    rect: dataFrameRect,
    leftHeaderRect,
    isoHeaderRect,
    leftZoneW,
    leftTitle,
    leftNote: leftZoneW >= leftHdrNeedWithNote ? rawLeftNote : undefined,
    projectSharedFallback,
    hiddenUnrefCount,
    storeCards,
    isoZoneRect,
  };

  /* ── 第三步：生成极简中轴有向总线（宽箭头直指边框外缘 -2 单位，零贴墙绕圈、零穿卡、零穿标题文字、线上零悬浮胶囊） ── */
  const buses: DirectedBusPath[] = [];
  const junctions: BusJunction[] = [];
  const pills: BusPillLabel[] = [];

  // 辅助：在中间若干排集群框之间寻找垂直无遮挡的中轴巷道，优先走中轴而非外墙
  const findClearVerticalChannel = (startRow: number, endRowExclusive: number, preferredX: number): number => {
    const intermediateFrames: ClusterFrameLayout[] = [];
    for (let r = startRow; r < endRowExclusive; r += 1) {
      if (bandRowYBounds[r]) intermediateFrames.push(...bandRowYBounds[r].frames);
    }
    const isClear = (x: number): boolean =>
      intermediateFrames.every((f) => x <= f.rect.x - 9 || x >= f.rect.right + 9);

    if (isClear(preferredX)) return preferredX;

    // 尝试各排并排集群之间的中央间隙
    const alleyCandidates: number[] = [];
    for (let r = startRow; r < endRowExclusive; r += 1) {
      const fs = bandRowYBounds[r]?.frames ?? [];
      for (let k = 0; k < fs.length - 1; k += 1) {
        alleyCandidates.push(Math.round((fs[k].rect.right + fs[k + 1].rect.x) / 2));
      }
    }
    alleyCandidates.sort((a, b) => Math.abs(a - preferredX) - Math.abs(b - preferredX));
    for (const cand of alleyCandidates) {
      if (isClear(cand)) return cand;
    }

    // 单列窄屏或跨宽层兜底：紧贴中间排最窄外侧 13 单位走线，左右择近而不横跨整张画布
    const minLeft = Math.min(...intermediateFrames.map((f) => f.rect.x));
    const maxRight = Math.max(...intermediateFrames.map((f) => f.rect.right));
    const leftCand = Math.max(11, minLeft - 13);
    const rightCand = Math.min(canvasW - 11, maxRight + 13);
    return Math.abs(leftCand - preferredX) <= Math.abs(rightCand - preferredX) ? leftCand : rightCand;
  };

  // 3A. 网关入口分发 T 型主干线（直指公网集群框顶边外缘，绝不穿过集群标题文字！）
  const publicFirstRowFrames = (bandRowYBounds[0]?.frames ?? []).filter((f) => {
    const p = preparedById.get(f.id);
    return p?.prep.cluster.isPublicEntry;
  });

  const lowerPubEntries: Array<{
    frame: ClusterFrameLayout;
    chanX: number;
    corridorY: number;
    inferred: boolean;
    touch: string[];
  }> = [];
  for (let rIdx = 1; rIdx < bandRowYBounds.length; rIdx += 1) {
    const pubFrames = bandRowYBounds[rIdx].frames.filter((f) => preparedById.get(f.id)?.prep.cluster.isPublicEntry);
    if (pubFrames.length === 0) continue;
    const corridorY = Math.round((bandRowYBounds[rIdx - 1].bottom + bandRowYBounds[rIdx].top) / 2);
    for (const f of pubFrames) {
      const p = preparedById.get(f.id)!;
      const chanX = findClearVerticalChannel(0, rIdx, entryBox.cx);
      const touch = p.prep.entryLandsOnShell ? ['entry', p.prep.entryTargetId] : ['entry', ...f.allServiceIds];
      lowerPubEntries.push({
        frame: f,
        chanX,
        corridorY,
        inferred: Boolean(p.prep.cluster.site?.shellInferred),
        touch,
      });
    }
  }

  if (publicFirstRowFrames.length > 0 || lowerPubEntries.length > 0) {
    const yEntryBus = entryBox.bottom + 18;
    const dropTargets = publicFirstRowFrames.map((f) => {
      const p = preparedById.get(f.id)!;
      return {
        x: f.rect.cx,
        y: f.rect.y - 2,
        endpoints: ['entry', f.id],
        touch: p.prep.entryLandsOnShell ? ['entry', p.prep.entryTargetId] : ['entry', ...f.allServiceIds],
        inferred: Boolean(p.prep.cluster.site?.shellInferred),
      };
    });

    const allTouch = Array.from(
      new Set([
        'entry',
        ...dropTargets.flatMap((t) => t.touch),
        ...lowerPubEntries.flatMap((l) => l.touch),
      ]),
    );

    const xs = [entryBox.cx, ...dropTargets.map((t) => t.x), ...lowerPubEntries.map((l) => l.chanX)];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const stem = buildOrthoPath(
      [
        [entryBox.cx, entryBox.bottom],
        [entryBox.cx, yEntryBus],
      ],
      ['entry'],
    );
    buses.push({
      key: 'entry-stem',
      kind: 'entry',
      d: stem.d,
      touchNodes: allTouch,
      tooltip: '公网入口流量分发主干',
      segments: stem.segments,
    });
    if (maxX - minX > 1) {
      const rail = buildOrthoPath(
        [
          [minX, yEntryBus],
          [maxX, yEntryBus],
        ],
        ['entry'],
      );
      buses.push({
        key: 'entry-rail',
        kind: 'entry',
        d: rail.d,
        touchNodes: allTouch,
        segments: rail.segments,
      });
      junctions.push({ x: entryBox.cx, y: yEntryBus, kind: 'entry', touchNodes: allTouch });
    }
    dropTargets.forEach((t, idx) => {
      const drop = buildOrthoPath(
        [
          [t.x, yEntryBus],
          [t.x, t.y],
        ],
        t.endpoints,
      );
      buses.push({
        key: `entry-drop-${idx}`,
        kind: 'entry',
        d: drop.d,
        dashed: t.inferred,
        markerEnd: 'arrow-neutral',
        touchNodes: t.touch,
        tooltip: '公网域名与路由分发',
        segments: drop.segments,
      });
      if (xs.length > 2) {
        junctions.push({ x: t.x, y: yEntryBus, kind: 'entry', touchNodes: t.touch });
      }
    });

    for (const lp of lowerPubEntries) {
      const lowerDrop = buildOrthoPath(
        [
          [lp.chanX, yEntryBus],
          [lp.chanX, lp.corridorY],
          [lp.frame.rect.cx, lp.corridorY],
          [lp.frame.rect.cx, lp.frame.rect.y - 2],
        ],
        ['entry', lp.frame.id],
      );
      buses.push({
        key: `entry-lower-${lp.frame.id}`,
        kind: 'entry',
        d: lowerDrop.d,
        dashed: lp.inferred,
        markerEnd: 'arrow-neutral',
        touchNodes: lp.touch,
        tooltip: '公网域名与路由分发',
        segments: lowerDrop.segments,
      });
    }
  }

  // 3B. 各复合业务集群框内：前缀分流树（线上不挂胶囊遮挡箭头，前缀已在卡片内清晰呈现）
  for (const { prep, frame } of preparedById.values()) {
    if (frame.collapsed) continue;

    if (prep.prefixSpec) {
      const shellCard = serviceCards.get(prep.prefixSpec.shellId);
      if (shellCard) {
        const firstMemberRow = prep.prefixSpec.rows[0] ?? [];
        const firstRowTop = Math.min(
          ...firstMemberRow.map((m) => serviceCards.get(m.pid)?.rect.y ?? shellCard.rect.bottom + G.tierBusGapY),
        );
        const yPrefixBus = Math.round((shellCard.rect.bottom + firstRowTop) / 2) - 2;
        const allMemberIds = prep.prefixSpec.rows.flatMap((r) => r.map((m) => m.pid));

        // 单列单成员（如 admin -> api）：直接一根干净利落的垂直宽箭头直连！
        if (prep.prefixSpec.rows.length === 1 && firstMemberRow.length === 1) {
          const m = firstMemberRow[0];
          const mc = serviceCards.get(m.pid);
          if (mc) {
            const directDrop = buildOrthoPath(
              [
                [shellCard.rect.cx, shellCard.rect.bottom],
                [shellCard.rect.cx, yPrefixBus],
                [mc.rect.cx, yPrefixBus],
                [mc.rect.cx, mc.rect.y - 2],
              ],
              [shellCard.pid, m.pid],
            );
            buses.push({
              key: `pfx-${shellCard.pid}-${m.pid}`,
              kind: 'prefix',
              d: directDrop.d,
              dashed: m.viaConvention,
              markerEnd: m.viaConvention ? 'arrow-warn' : 'arrow-neutral',
              touchNodes: [shellCard.pid, m.pid],
              tooltip: `${shellCard.pid} → ${m.pid}（前缀：${m.prefixes.join('、') || '/'}）`,
              segments: directDrop.segments,
            });
          }
        } else {
          const stem = buildOrthoPath(
            [
              [shellCard.rect.cx, shellCard.rect.bottom],
              [shellCard.rect.cx, yPrefixBus],
            ],
            [shellCard.pid],
          );
          buses.push({
            key: `pfx-stem-${frame.id}`,
            kind: 'prefix',
            d: stem.d,
            touchNodes: [shellCard.pid, ...allMemberIds],
            segments: stem.segments,
          });

          const row0Xs = [
            shellCard.rect.cx,
            ...firstMemberRow.map((m) => serviceCards.get(m.pid)!.rect.cx),
            ...(prep.prefixSpec.rows.length > 1 ? [frame.rect.cx] : []),
          ];
          const rMinX = Math.min(...row0Xs);
          const rMaxX = Math.max(...row0Xs);
          if (rMaxX - rMinX > 1) {
            const rail = buildOrthoPath(
              [
                [rMinX, yPrefixBus],
                [rMaxX, yPrefixBus],
              ],
              [shellCard.pid],
            );
            buses.push({
              key: `pfx-rail-${frame.id}`,
              kind: 'prefix',
              d: rail.d,
              touchNodes: [shellCard.pid, ...allMemberIds],
              segments: rail.segments,
            });
            junctions.push({ x: shellCard.rect.cx, y: yPrefixBus, kind: 'prefix', touchNodes: [shellCard.pid, ...allMemberIds] });
          }

          for (const m of firstMemberRow) {
            const mc = serviceCards.get(m.pid);
            if (!mc) continue;
            const drop = buildOrthoPath(
              [
                [mc.rect.cx, yPrefixBus],
                [mc.rect.cx, mc.rect.y - 2],
              ],
              [shellCard.pid, m.pid],
            );
            buses.push({
              key: `pfx-${shellCard.pid}-${m.pid}`,
              kind: 'prefix',
              d: drop.d,
              dashed: m.viaConvention,
              markerEnd: m.viaConvention ? 'arrow-warn' : 'arrow-neutral',
              touchNodes: [shellCard.pid, m.pid],
              tooltip: `${shellCard.pid} → ${m.pid}（前缀：${m.prefixes.join('、') || '/'}）`,
              segments: drop.segments,
            });
          }

          if (prep.prefixSpec.rows.length > 1) {
            const alleyX = frame.rect.cx;
            for (let rIdx = 1; rIdx < prep.prefixSpec.rows.length; rIdx += 1) {
              const row = prep.prefixSpec.rows[rIdx];
              const rowTop = Math.min(...row.map((m) => serviceCards.get(m.pid)!.rect.y));
              const yRowRail = rowTop - 15;
              for (const m of row) {
                const mc = serviceCards.get(m.pid)!;
                const branch = buildOrthoPath(
                  [
                    [alleyX, yPrefixBus],
                    [alleyX, yRowRail],
                    [mc.rect.cx, yRowRail],
                    [mc.rect.cx, mc.rect.y - 2],
                  ],
                  [shellCard.pid, m.pid],
                );
                buses.push({
                  key: `pfx-${shellCard.pid}-${m.pid}`,
                  kind: 'prefix',
                  d: branch.d,
                  dashed: m.viaConvention,
                  markerEnd: m.viaConvention ? 'arrow-warn' : 'arrow-neutral',
                  touchNodes: [shellCard.pid, m.pid],
                  tooltip: `${shellCard.pid} → ${m.pid}（前缀：${m.prefixes.join('、') || '/'}）`,
                  segments: branch.segments,
                });
              }
            }
          }
        }
      }
    }
  }

  // 3C. 集群内服务调用与跨集群调用（相邻排直连或中轴走廊分流，告别框内侧墙盘绕飞线）
  const clusterOfService = new Map<string, ClusterFrameLayout>();
  for (const cf of clusterFrames) {
    for (const sid of cf.allServiceIds) clusterOfService.set(sid, cf);
  }
  const prefixPairSet = new Set(topo.prefixEdges.map((pe) => `${pe.from}->${pe.to}`));
  const seenClusterCallPairs = new Set<string>();
  const crossBusByPairKey = new Map<string, DirectedBusPath>();

  for (const se of topo.svcEdges) {
    const cFrom = clusterOfService.get(se.from);
    const cTo = clusterOfService.get(se.to);
    if (!cFrom || !cTo) continue;

    if (cFrom.id === cTo.id) {
      if (cFrom.collapsed) continue;
      const directKey = `${se.from}->${se.to}`;
      if (prefixPairSet.has(directKey) || seenClusterCallPairs.has(directKey)) {
        continue;
      }
      seenClusterCallPairs.add(directKey);
      const fromCard = serviceCards.get(se.from);
      const toCard = serviceCards.get(se.to);
      if (!fromCard || !toCard) continue;

      const pts: Array<[number, number]> = (() => {
        // 1) 同框同排调用（如公共内网服务内 design-opendesign -> llmgw-serve）：相邻卡直接水平最短直连，彻底告别下潜绕远墙再回顶的盘绕圈
        if (toCard.rowIdx === fromCard.rowIdx) {
          const minCx = Math.min(fromCard.rect.cx, toCard.rect.cx);
          const maxCx = Math.max(fromCard.rect.cx, toCard.rect.cx);
          const hasBetweenOnRow = Array.from(serviceCards.values()).some(
            (other) =>
              other.clusterId === cFrom.id &&
              other.pid !== fromCard.pid &&
              other.pid !== toCard.pid &&
              other.rowIdx === fromCard.rowIdx &&
              other.rect.cx > minCx &&
              other.rect.cx < maxCx,
          );
          const hasReverseSameRow = topo.svcEdges.some(
            (rev) => rev.from === se.to && rev.to === se.from,
          );
          const goingRight = toCard.rect.cx > fromCard.rect.cx;
          if (!hasBetweenOnRow) {
            const overlapTop = Math.max(fromCard.rect.y + 10, toCard.rect.y + 10);
            const overlapBottom = Math.min(fromCard.rect.bottom - 10, toCard.rect.bottom - 10);
            const baseMidY = Math.round((overlapTop + overlapBottom) / 2);
            const lineY = hasReverseSameRow ? baseMidY + (goingRight ? -5 : 5) : baseMidY;
            return goingRight
              ? [
                  [fromCard.rect.right, lineY],
                  [toCard.rect.x - 2, lineY],
                ]
              : [
                  [fromCard.rect.x, lineY],
                  [toCard.rect.right + 2, lineY],
                ];
          }
          const yUnder = fromCard.rowMaxBottom + (hasReverseSameRow && !goingRight ? 12 : 8);
          return [
            [fromCard.rect.cx, fromCard.rect.bottom],
            [fromCard.rect.cx, yUnder],
            [toCard.rect.cx, yUnder],
            [toCard.rect.cx, toCard.rect.bottom + 2],
          ];
        }

        // 2) 同框相邻下一排调用：直接经两排行间中线垂直落入
        if (toCard.rowIdx === fromCard.rowIdx + 1 && toCard.rowMinTop - fromCard.rowMaxBottom >= 14) {
          const yMid = Math.round((fromCard.rowMaxBottom + toCard.rowMinTop) / 2) - 1;
          return [
            [fromCard.rect.cx, fromCard.rect.bottom],
            [fromCard.rect.cx, yMid],
            [toCard.rect.cx, yMid],
            [toCard.rect.cx, toCard.rect.y - 2],
          ];
        }

        // 3) 同框跨多排或上行回跳：优先走框内无卡中轴巷道，其次选离起止点水平总路程最短的一侧净空槽
        const minR = Math.min(fromCard.rowIdx, toCard.rowIdx);
        const maxR = Math.max(fromCard.rowIdx, toCard.rowIdx);
        const traversedCards = Array.from(serviceCards.values()).filter(
          (other) =>
            other.clusterId === cFrom.id &&
            (toCard.rowIdx > fromCard.rowIdx
              ? other.rowIdx > minR && other.rowIdx < maxR
              : other.rowIdx >= minR && other.rowIdx <= maxR),
        );
        const candXs = [cFrom.rect.cx, cFrom.rect.x + 7, cFrom.rect.right - 7];
        const clearXs = candXs.filter((x) =>
          traversedCards.every((other) => x <= other.rect.x - 6 || x >= other.rect.right + 6),
        );
        const bestGx = (clearXs.length > 0 ? clearXs : [cFrom.rect.right - 7]).sort(
          (a, b) =>
            Math.abs(a - fromCard.rect.cx) +
            Math.abs(a - toCard.rect.cx) -
            (Math.abs(b - fromCard.rect.cx) + Math.abs(b - toCard.rect.cx)),
        )[0];
        const yOut = fromCard.rowMaxBottom + 8;
        const yIn = toCard.rowMinTop - 7;
        return [
          [fromCard.rect.cx, fromCard.rect.bottom],
          [fromCard.rect.cx, yOut],
          [bestGx, yOut],
          [bestGx, yIn],
          [toCard.rect.cx, yIn],
          [toCard.rect.cx, toCard.rect.y - 2],
        ];
      })();
      const sp = buildOrthoPath(pts, [se.from, se.to]);
      buses.push({
        key: `same-cluster-call-${directKey}`,
        kind: 'call',
        d: sp.d,
        markerEnd: 'arrow-call',
        touchNodes: [se.from, se.to],
        tooltip: `${se.from} → ${se.to}${se.envKeys.length ? `（${se.envKeys.join('、')}）` : ''}`,
        segments: sp.segments,
      });
      continue;
    }

    const fromMeta = preparedById.get(cFrom.id)!;
    const toMeta = preparedById.get(cTo.id)!;
    const fromCard = serviceCards.get(se.from);
    const toCard = serviceCards.get(se.to);
    const fromEndpointKey = cFrom.collapsed || !fromCard ? cFrom.id : se.from;
    const toEndpointKey = cTo.collapsed || !toCard ? cTo.id : se.to;
    const pairKey = `${fromEndpointKey}->${toEndpointKey}`;
    const nextCallDesc = `${se.from} → ${se.to}${se.envKeys.length ? `（${se.envKeys.join('、')}）` : ''}`;
    const existingCrossBus = crossBusByPairKey.get(pairKey);
    if (existingCrossBus) {
      if (!existingCrossBus.touchNodes.includes(se.from)) existingCrossBus.touchNodes.push(se.from);
      if (!existingCrossBus.touchNodes.includes(se.to)) existingCrossBus.touchNodes.push(se.to);
      if (existingCrossBus.tooltip && !existingCrossBus.tooltip.includes(nextCallDesc)) {
        existingCrossBus.tooltip = `${existingCrossBus.tooltip}；${nextCallDesc}`;
      }
      continue;
    }

    const fromRowIdx = fromMeta.bandRowGlobalIdx;
    const toRowIdx = toMeta.bandRowGlobalIdx;
    const preferredTargetX = toCard && !cTo.collapsed ? toCard.rect.cx : cTo.rect.cx;
    const rowFramesOfFrom = bandRowYBounds[fromRowIdx]?.frames ?? [];

    const canExitCardSide = (side: 'left' | 'right'): boolean => {
      if (!fromCard || cFrom.collapsed) return false;
      return Array.from(serviceCards.values()).every((other) => {
        if (other.clusterId !== cFrom.id || other.pid === fromCard.pid) return true;
        const sameRowOrOverlapsY =
          other.rowIdx === fromCard.rowIdx ||
          (other.rect.bottom > fromCard.rect.cy - 8 && other.rect.y < fromCard.rect.cy + 8);
        if (!sameRowOrOverlapsY) return true;
        return side === 'right'
          ? other.rect.right <= fromCard.rect.right + 1
          : other.rect.x >= fromCard.rect.x - 1;
      });
    };

    const sideAlleyOfFrom = (
      side: 'left' | 'right',
    ): { alleyX: number; isInterior: boolean } => {
      if (side === 'right') {
        const rightNeighbors = rowFramesOfFrom
          .filter((f) => f.id !== cFrom.id && f.rect.x >= cFrom.rect.right)
          .sort((a, b) => a.rect.x - b.rect.x);
        if (rightNeighbors.length > 0) {
          return {
            alleyX: Math.round((cFrom.rect.right + rightNeighbors[0].rect.x) / 2),
            isInterior: true,
          };
        }
        return { alleyX: Math.min(canvasW - 11, cFrom.rect.right + 13), isInterior: false };
      }
      const leftNeighbors = rowFramesOfFrom
        .filter((f) => f.id !== cFrom.id && f.rect.right <= cFrom.rect.x)
        .sort((a, b) => b.rect.right - a.rect.right);
      if (leftNeighbors.length > 0) {
        return {
          alleyX: Math.round((leftNeighbors[0].rect.right + cFrom.rect.x) / 2),
          isInterior: true,
        };
      }
      return { alleyX: Math.max(11, cFrom.rect.x - 13), isInterior: false };
    };

    // 出线端口：无遮挡直接从卡片底边垂直落下；若下方有同框卡片遮挡，优先直接侧出至并排集群之间的中央净空巷道或框内双列中轴，彻底消除反方向绕远路再折返
    const buildExitToY = (
      targetCorridorY: number,
      aimX: number,
      allowSideAlley = true,
    ): Array<[number, number]> => {
      if (!fromCard || cFrom.collapsed) {
        return [
          [cFrom.rect.cx, cFrom.rect.bottom],
          [cFrom.rect.cx, targetCorridorY],
        ];
      }
      const lowerCardsInCluster = Array.from(serviceCards.values()).filter(
        (other) => other.clusterId === cFrom.id && other.rowIdx > fromCard.rowIdx,
      );
      const blockedDirect = lowerCardsInCluster.some(
        (other) => fromCard.rect.cx > other.rect.x - 6 && fromCard.rect.cx < other.rect.right + 6,
      );
      if (!blockedDirect) {
        return [
          [fromCard.rect.cx, fromCard.rect.bottom],
          [fromCard.rect.cx, targetCorridorY],
        ];
      }

      const candidates: Array<{ cost: number; pts: Array<[number, number]> }> = [];
      const ySafe = fromCard.rowMaxBottom + 8;

      if (allowSideAlley) {
        if (canExitCardSide('right')) {
          const { alleyX, isInterior } = sideAlleyOfFrom('right');
          candidates.push({
            cost:
              (alleyX - fromCard.rect.right) +
              Math.abs(aimX - alleyX) +
              (isInterior ? 0 : 80),
            pts: [
              [fromCard.rect.right, fromCard.rect.cy],
              [alleyX, fromCard.rect.cy],
              [alleyX, targetCorridorY],
            ],
          });
        }
        if (canExitCardSide('left')) {
          const { alleyX, isInterior } = sideAlleyOfFrom('left');
          candidates.push({
            cost:
              (fromCard.rect.x - alleyX) +
              Math.abs(aimX - alleyX) +
              (isInterior ? 0 : 80),
            pts: [
              [fromCard.rect.x, fromCard.rect.cy],
              [alleyX, fromCard.rect.cy],
              [alleyX, targetCorridorY],
            ],
          });
        }
      }

      const centerAlleyClear = lowerCardsInCluster.every(
        (other) => cFrom.rect.cx <= other.rect.x - 6 || cFrom.rect.cx >= other.rect.right + 6,
      );
      if (centerAlleyClear) {
        candidates.push({
          cost:
            Math.abs(cFrom.rect.cx - fromCard.rect.cx) +
            Math.abs(aimX - cFrom.rect.cx) +
            12,
          pts: [
            [fromCard.rect.cx, fromCard.rect.bottom],
            [fromCard.rect.cx, ySafe],
            [cFrom.rect.cx, ySafe],
            [cFrom.rect.cx, targetCorridorY],
          ],
        });
      }

      for (const escapeX of [cFrom.rect.x + 7, cFrom.rect.right - 7]) {
        candidates.push({
          cost:
            Math.abs(escapeX - fromCard.rect.cx) +
            Math.abs(aimX - escapeX) +
            55,
          pts: [
            [fromCard.rect.cx, fromCard.rect.bottom],
            [fromCard.rect.cx, ySafe],
            [escapeX, ySafe],
            [escapeX, targetCorridorY],
          ],
        });
      }

      candidates.sort((a, b) => a.cost - b.cost);
      return candidates[0].pts;
    };

    let fullPts: Array<[number, number]>;
    if (fromRowIdx === toRowIdx) {
      // 同排并排集群互调：相邻且无侧向遮挡时直接跨中间巷道水平接入，无需下潜绕底；否则走最近净空走廊
      const goingLeft = cTo.rect.cx < cFrom.rect.cx;
      const facingSide: 'left' | 'right' = goingLeft ? 'left' : 'right';
      const targetWallX = goingLeft ? cTo.rect.right + 2 : cTo.rect.x - 2;
      const alleyOffset = Math.max(12, Math.round(G.frameGapX / 2));
      const alleyX = goingLeft ? cTo.rect.right + alleyOffset : cTo.rect.x - alleyOffset;
      const rawTargetY = toCard && !cTo.collapsed ? toCard.rect.cy : cTo.rect.cy;
      const targetY = Math.max(
        cTo.rect.y + G.frameHeaderH + 12,
        Math.min(cTo.rect.bottom - 12, rawTargetY),
      );
      const minBetweenX = Math.min(cFrom.rect.right, cTo.rect.right);
      const maxBetweenX = Math.max(cFrom.rect.x, cTo.rect.x);
      const intermediateBetweenFrames = rowFramesOfFrom.filter(
        (f) =>
          f.id !== cFrom.id &&
          f.id !== cTo.id &&
          f.rect.right > minBetweenX + 2 &&
          f.rect.x < maxBetweenX - 2,
      );

      if (intermediateBetweenFrames.length === 0 && fromCard && !cFrom.collapsed && canExitCardSide(facingSide)) {
        const startX = goingLeft ? fromCard.rect.x : fromCard.rect.right;
        const startY = fromCard.rect.cy;
        const midGapX = goingLeft
          ? Math.round((cTo.rect.right + cFrom.rect.x) / 2)
          : Math.round((cFrom.rect.right + cTo.rect.x) / 2);
        fullPts =
          Math.abs(startY - targetY) <= 2
            ? [
                [startX, targetY],
                [targetWallX, targetY],
              ]
            : [
                [startX, startY],
                [midGapX, startY],
                [midGapX, targetY],
                [targetWallX, targetY],
              ];
      } else {
        const maxSpanBottom = Math.max(
          cFrom.rect.bottom,
          ...intermediateBetweenFrames.map((f) => f.rect.bottom),
        );
        const nextRowTop = bandRowYBounds[fromRowIdx + 1]?.top ?? Number.POSITIVE_INFINITY;

        if (targetY >= maxSpanBottom + 8 && targetY <= nextRowTop - 8) {
          fullPts = [...buildExitToY(targetY, targetWallX, false), [targetWallX, targetY]];
        } else {
          const sameRowUnderY = Math.min(nextRowTop - 10, maxSpanBottom + 10);
          fullPts = [
            ...buildExitToY(sameRowUnderY, alleyX, false),
            [alleyX, sameRowUnderY],
            [alleyX, targetY],
            [targetWallX, targetY],
          ];
        }
      }
    } else {
      const exitCorridorY =
        bandRowYBounds[fromRowIdx] && bandRowYBounds[fromRowIdx + 1]
          ? Math.round((bandRowYBounds[fromRowIdx].bottom + bandRowYBounds[fromRowIdx + 1].top) / 2)
          : (bandRowYBounds[fromRowIdx]?.bottom ?? cFrom.rect.bottom) + 12;
      const enterCorridorY =
        toRowIdx > 0 && bandRowYBounds[toRowIdx - 1]
          ? Math.round((bandRowYBounds[toRowIdx - 1].bottom + bandRowYBounds[toRowIdx].top) / 2)
          : bandRowYBounds[0]
            ? bandRowYBounds[0].top - 10
            : exitCorridorY;

      const exitPts = buildExitToY(exitCorridorY, preferredTargetX, toRowIdx > fromRowIdx);

      const bridgePts: Array<[number, number]> = (() => {
        if (Math.abs(exitCorridorY - enterCorridorY) <= 2) return [];
        const exitEndX = exitPts[exitPts.length - 1][0];
        if (toRowIdx > fromRowIdx + 1) {
          const midX = findClearVerticalChannel(
            fromRowIdx + 1,
            toRowIdx,
            Math.round((exitEndX + preferredTargetX) / 2),
          );
          if (midX > 10 && midX < canvasW - 10) {
            return [
              [midX, exitCorridorY],
              [midX, enterCorridorY],
            ];
          }
        }
        const minR = Math.min(fromRowIdx, toRowIdx);
        const maxR = Math.max(fromRowIdx, toRowIdx);
        let minLeft = canvasW;
        let maxRight = 0;
        for (let r = minR; r <= maxR; r += 1) {
          for (const f of bandRowYBounds[r]?.frames ?? []) {
            minLeft = Math.min(minLeft, f.rect.x);
            maxRight = Math.max(maxRight, f.rect.right);
          }
        }
        const tightLeftX = Math.max(11, minLeft - 13);
        const tightRightX = Math.min(canvasW - 11, maxRight + 13);
        const preferSideX =
          Math.abs(tightLeftX - exitEndX) + Math.abs(preferredTargetX - tightLeftX) <
          Math.abs(tightRightX - exitEndX) + Math.abs(preferredTargetX - tightRightX)
            ? tightLeftX
            : tightRightX;
        return [
          [preferSideX, exitCorridorY],
          [preferSideX, enterCorridorY],
        ];
      })();

      // 入线端口：目标位于首排时直指目标集群顶边外缘（对齐目标列中线）；目标在框内下层时选最近净空槽直达，不硬编码绕左墙
      const enterPts: Array<[number, number]> = (() => {
        if (!toCard || cTo.collapsed) {
          return [
            [cTo.rect.cx, enterCorridorY],
            [cTo.rect.cx, cTo.rect.y - 2],
          ];
        }
        if (toRowIdx > fromRowIdx && toCard.rowIdx === 0) {
          return [
            [toCard.rect.cx, enterCorridorY],
            [toCard.rect.cx, cTo.rect.y - 2],
          ];
        }
        const incomingX =
          bridgePts.length > 0 ? bridgePts[bridgePts.length - 1][0] : exitPts[exitPts.length - 1][0];
        const upperCardsInTarget = Array.from(serviceCards.values()).filter(
          (other) => other.clusterId === cTo.id && other.rowIdx < toCard.rowIdx,
        );
        // 框内下层目标入线：仅从左右 6 单位侧边净空槽进入（避开顶部标题区 headerRect [x+14..right-14]），并选水平总路程最短的一侧
        const candInXs = [cTo.rect.x + 6, cTo.rect.right - 6].filter((x) =>
          upperCardsInTarget.every((other) => x <= other.rect.x - 5 || x >= other.rect.right + 5),
        );
        const gx = (candInXs.length > 0 ? candInXs : [cTo.rect.x + 6]).sort(
          (a, b) =>
            Math.abs(a - incomingX) +
            2.5 * Math.abs(toCard.rect.cx - a) -
            (Math.abs(b - incomingX) + 2.5 * Math.abs(toCard.rect.cx - b)),
        )[0];
        return [
          [gx, enterCorridorY],
          [gx, toCard.rowMinTop - 7],
          [toCard.rect.cx, toCard.rowMinTop - 7],
          [toCard.rect.cx, toCard.rect.y - 2],
        ];
      })();

      fullPts = [...exitPts, ...bridgePts, ...enterPts];
    }

    const endpoints = [
      fromCard && !cFrom.collapsed ? se.from : cFrom.id,
      toCard && !cTo.collapsed ? se.to : cTo.id,
      cFrom.id,
      cTo.id,
      ...(cFrom.collapsedRect ? [`collapsed:${cFrom.id}`] : []),
      ...(cTo.collapsedRect ? [`collapsed:${cTo.id}`] : []),
    ];
    const cp = buildOrthoPath(fullPts, endpoints);
    const crossBus: DirectedBusPath = {
      key: `cross-call-${pairKey}`,
      kind: 'call',
      d: cp.d,
      dashed: toRowIdx < fromRowIdx,
      markerEnd: 'arrow-call',
      touchNodes: [se.from, se.to],
      tooltip: nextCallDesc,
      segments: cp.segments,
    };
    buses.push(crossBus);
    crossBusByPairKey.set(pairKey, crossBus);
  }

  // 3D. 底部数据底座极简中轴汇聚主干（直指数据底座与隔离区顶边外缘，零贴左墙绕圈、零穿标题文字、零压线胶囊）
  const yDataBus = servicesBottomY + 20;
  const lastRowIdx = bandRowYBounds.length - 1;

  const dbAccessingClusters = clusterFrames.filter((cf) => {
    if (hasExplicitRefs) {
      return topo.infraEdges.some((ie) => cf.allServiceIds.includes(ie.from));
    }
    if (projectSharedFallback) {
      return cf.allServiceIds.some((pid) => topo.nodeById.get(pid)?.role !== 'web' || clusterFrames.length === 1);
    }
    return false;
  });

  if (dbAccessingClusters.length > 0 && (storeCards.length > 0 || hasIsoFlow)) {
    const allDbServiceTouch = hasExplicitRefs
      ? Array.from(new Set(topo.infraEdges.map((e) => e.from)))
      : dbAccessingClusters.flatMap((c) => c.allServiceIds);
    const allActiveStores = storeCards.filter((sc) => sc.referenced || projectSharedFallback);
    const allInfraTouch = [
      ...allDbServiceTouch,
      ...allActiveStores.map((s) => `infra:${s.item.id}`),
    ];

    const sharedInletX = stackDataVertical
      ? dataFrameRect.cx
      : dataFrameRect.x + Math.round(leftZoneW / 2);
    const isoInletX = stackDataVertical ? dataFrameRect.right - 6 : isoZoneRect.cx;

    const bottomRowDbClusters = dbAccessingClusters.filter(
      (cf) => preparedById.get(cf.id)?.bandRowGlobalIdx === lastRowIdx,
    );
    const upperRowDbClusters = dbAccessingClusters.filter(
      (cf) => (preparedById.get(cf.id)?.bandRowGlobalIdx ?? 0) < lastRowIdx,
    );
    const hasBottomRowDbFeeder = bottomRowDbClusters.length > 0;
    const feederXPoints: number[] = [];

    for (const cf of upperRowDbClusters) {
      const meta = preparedById.get(cf.id)!;
      const clusterDbServices = hasExplicitRefs
        ? cf.allServiceIds.filter((pid) => topo.infraEdges.some((e) => e.from === pid))
        : cf.allServiceIds;
      const clusterStoreIds = hasExplicitRefs
        ? Array.from(
            new Set(
              topo.infraEdges
                .filter((e) => clusterDbServices.includes(e.from))
                .map((e) => `infra:${e.to}`),
            ),
          )
        : allActiveStores.map((s) => `infra:${s.item.id}`);
      const feederTouch = [...clusterDbServices, ...clusterStoreIds];

      const chanX = findClearVerticalChannel(meta.bandRowGlobalIdx + 1, lastRowIdx + 1, cf.rect.cx);
      const interY = Math.round(
        (bandRowYBounds[meta.bandRowGlobalIdx].bottom + bandRowYBounds[meta.bandRowGlobalIdx + 1].top) / 2,
      );
      const isBypassDetour = hasBottomRowDbFeeder && Math.abs(chanX - cf.rect.cx) > 28;

      if (isBypassDetour) {
        // 当底层服务集群已汇聚接入数据底座、且上排集群被中间层阻挡需绕外侧走廊时，默认全景隐藏该绕行线以保持画面直爽，点击关联服务或存储时完整高亮追流
        const landingTail: Array<[number, number]> =
          allActiveStores.length > 0
            ? [
                [sharedInletX, yDataBus],
                [sharedInletX, dataFrameRect.y - 2],
              ]
            : stackDataVertical
              ? [
                  [isoInletX, yDataBus],
                  [isoInletX, isoZoneRect.y - 40],
                  [isoZoneRect.cx, isoZoneRect.y - 40],
                  [isoZoneRect.cx, isoHeaderRect.y - 2],
                ]
              : [
                  [isoInletX, yDataBus],
                  [isoInletX, dataFrameRect.y - 2],
                ];
        const fp = buildOrthoPath(
          [
            [cf.rect.cx, cf.rect.bottom],
            [cf.rect.cx, interY],
            [chanX, interY],
            [chanX, yDataBus],
            ...landingTail,
          ],
          [cf.id, 'data-foundation', 'iso-zone'],
        );
        buses.push({
          key: `data-feeder-${cf.id}`,
          kind: 'data',
          d: fp.d,
          dashed: projectSharedFallback,
          hiddenAtRest: true,
          markerEnd: 'arrow-call',
          touchNodes: feederTouch,
          tooltip: `${cf.title} → 共享数据底座`,
          segments: fp.segments,
        });
      } else {
        const pts: Array<[number, number]> =
          Math.abs(chanX - cf.rect.cx) <= 2
            ? [
                [cf.rect.cx, cf.rect.bottom],
                [cf.rect.cx, yDataBus],
              ]
            : [
                [cf.rect.cx, cf.rect.bottom],
                [cf.rect.cx, interY],
                [chanX, interY],
                [chanX, yDataBus],
              ];
        const fp = buildOrthoPath(pts, [cf.id]);
        buses.push({
          key: `data-feeder-${cf.id}`,
          kind: 'data',
          d: fp.d,
          dashed: projectSharedFallback,
          touchNodes: feederTouch,
          tooltip: `${cf.title} → 共享数据底座`,
          segments: fp.segments,
        });
        feederXPoints.push(chanX);
      }
    }

    // 单一底层汇聚且与下方共享基础设施入口直接水平重叠时，直接对齐入口 X 垂直一条直线落下，消除无谓的左右折弯
    const singleDirectDrop =
      bottomRowDbClusters.length === 1 &&
      feederXPoints.length === 0 &&
      !hasIsoFlow &&
      allActiveStores.length > 0 &&
      sharedInletX >= bottomRowDbClusters[0].rect.x + 24 &&
      sharedInletX <= bottomRowDbClusters[0].rect.right - 24;

    for (const cf of bottomRowDbClusters) {
      const clusterDbServices = hasExplicitRefs
        ? cf.allServiceIds.filter((pid) => topo.infraEdges.some((e) => e.from === pid))
        : cf.allServiceIds;
      const clusterStoreIds = hasExplicitRefs
        ? Array.from(
            new Set(
              topo.infraEdges
                .filter((e) => clusterDbServices.includes(e.from))
                .map((e) => `infra:${e.to}`),
            ),
          )
        : allActiveStores.map((s) => `infra:${s.item.id}`);
      const dropX = singleDirectDrop ? sharedInletX : cf.rect.cx;
      const fp = buildOrthoPath(
        [
          [dropX, cf.rect.bottom],
          [dropX, yDataBus],
        ],
        [cf.id],
      );
      buses.push({
        key: `data-feeder-${cf.id}`,
        kind: 'data',
        d: fp.d,
        dashed: projectSharedFallback,
        touchNodes: [...clusterDbServices, ...clusterStoreIds],
        tooltip: `${cf.title} → 共享数据底座`,
        segments: fp.segments,
      });
      feederXPoints.push(dropX);
    }

    const railXPoints = [...feederXPoints];
    if (allActiveStores.length > 0) railXPoints.push(sharedInletX);
    if (hasIsoFlow) railXPoints.push(isoInletX);

    const busMinX = Math.min(...railXPoints);
    const busMaxX = Math.max(...railXPoints);
    if (busMaxX - busMinX > 1) {
      const mainBus = buildOrthoPath(
        [
          [busMinX, yDataBus],
          [busMaxX, yDataBus],
        ],
        [],
      );
      buses.push({
        key: 'data-main-rail',
        kind: 'data',
        d: mainBus.d,
        dashed: projectSharedFallback,
        touchNodes: allInfraTouch,
        tooltip: '数据层读写汇聚总线',
        segments: mainBus.segments,
      });
      for (const fxPt of feederXPoints) {
        if (railXPoints.length > 2) {
          junctions.push({ x: fxPt, y: yDataBus, kind: 'data', touchNodes: allInfraTouch });
        }
      }
    }

    if (allActiveStores.length > 0) {
      const storeInlet = buildOrthoPath(
        [
          [sharedInletX, yDataBus],
          [sharedInletX, dataFrameRect.y - 2],
        ],
        ['data-foundation'],
      );
      buses.push({
        key: 'data-inlet-shared',
        kind: 'data',
        d: storeInlet.d,
        dashed: projectSharedFallback,
        markerEnd: 'arrow-call',
        touchNodes: allInfraTouch,
        tooltip: hasExplicitRefs
          ? `${allDbServiceTouch.length} 个服务读写共享基础设施`
          : '通过项目公共环境变量共享连接',
        segments: storeInlet.segments,
      });
    }

    if (hasIsoFlow) {
      const isoPts: Array<[number, number]> = stackDataVertical
        ? [
            [isoInletX, yDataBus],
            [isoInletX, isoZoneRect.y - 40],
            [isoZoneRect.cx, isoZoneRect.y - 40],
            [isoZoneRect.cx, isoHeaderRect.y - 2],
          ]
        : [
            [isoInletX, yDataBus],
            [isoInletX, dataFrameRect.y - 2],
          ];
      const isoDrop = buildOrthoPath(isoPts, ['iso-zone']);
      buses.push({
        key: 'iso-split-trunk',
        kind: 'iso',
        d: isoDrop.d,
        dashed: isoPreview,
        animated: true,
        markerEnd: isoPreview ? 'arrow-warn' : 'arrow-ok',
        touchNodes: allDbServiceTouch,
        tooltip: isoPreview
          ? '待保存预览：保存后实验副本写流量将分流至独立克隆隔离库'
          : '统一战线已生效：实验副本写流量已定向至右侧独立隔离库',
        segments: isoDrop.segments,
      });
    }
  }

  const totalHeight = dataFrameRect.bottom + G.outerBottom;

  return {
    width: canvasW,
    height: totalHeight,
    entryBox,
    stackGwEntriesBelow,
    gwEntries: allocatedLinks.unclaimedGwEntries,
    clusterFrames,
    serviceCards,
    dataFrame,
    buses,
    junctions,
    pills,
  };
}

/* ============================================================================
 * 3. 画布节点与控件组件（纯 rem + 语义 token，无 >3px 字面量）
 * ============================================================================ */
function useMeasuredBox(): {
  ref: (node: HTMLDivElement | null) => void;
  node: HTMLDivElement | null;
  width: number;
  height: number;
  rootRemPx: number;
} {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0, rootRemPx: 13.6 });

  useEffect(() => {
    if (!node) return undefined;
    const readRootRem = () => {
      if (typeof window === 'undefined') return 13.6;
      const v = parseFloat(window.getComputedStyle(document.documentElement).fontSize);
      return Number.isFinite(v) && v > 0 ? v : 13.6;
    };
    const update = () => {
      const nextW = node.clientWidth;
      const nextH = node.clientHeight;
      const nextRem = readRootRem();
      setSize((prev) =>
        prev.width === nextW && prev.height === nextH && Math.abs(prev.rootRemPx - nextRem) < 0.05
          ? prev
          : { width: nextW, height: nextH, rootRemPx: nextRem },
      );
    };
    update();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(update);
    ro.observe(node);
    ro.observe(document.documentElement);
    return () => ro.disconnect();
  }, [node]);

  return { ref: setNode, node, width: size.width, height: size.height, rootRemPx: size.rootRemPx };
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
      className="h-5 w-12 shrink-0 rounded border border-primary bg-background px-1 text-center font-mono text-xs text-foreground outline-none"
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
      className={`flex h-[1.8125rem] items-center gap-1.5 border-t border-[hsl(var(--hairline))] px-2.5 text-xs ${
        danger ? 'bg-bad-soft text-destructive' : ghost ? 'bg-warn-soft text-[hsl(var(--warn-ink))]' : 'bg-[hsl(var(--surface-sunken))]/40'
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
      <span className="min-w-0 flex-1 truncate font-mono text-xs" title={sub ? `${mono} · ${sub}` : mono}>
        {mono}
        {sub ? <span className="ml-1 font-sans text-muted-foreground">{sub}</span> : null}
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
          className={`shrink-0 rounded border px-1.5 py-0 font-mono text-xs font-semibold leading-5 ${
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

function ServiceCanvasNode({
  pid,
  node,
  rect,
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
  routeTitle,
  routeInferred,
  entryLink,
  onSelect,
  onAction,
  onRemoveAction,
  onPickHistory,
  onRunProbe,
}: {
  pid: string;
  node: GraphNodeView | undefined;
  rect?: LayoutRect;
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
  routeTitle?: string;
  routeInferred?: boolean;
  entryLink?: { name: string; url: string };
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
            ? 'hsl(var(--bad) / 0.78)'
            : conflicts.length > 0 || draftAdds.length > 0
              ? 'hsl(var(--warn) / 0.75)'
              : members.length > 0
                ? 'hsl(var(--info) / 0.65)'
                : 'hsl(var(--hairline-strong))';

  const statusText =
    serviceStatus === 'error'
      ? '异常'
      : rs?.primaryReachable === false
        ? '不可达'
        : primaryStarting
          ? '启动中'
          : primaryStopped
            ? '已停止'
            : members.some((m) => m.status === 'provisioning')
              ? '扩容中'
              : members.length > 0
                ? '分流中'
                : '单实例';

  const portText = hostPort ? `:${hostPort}` : node?.containerPort ? `:${node.containerPort}` : '';

  return (
    <div
      data-service-card={pid}
      onClick={onSelect}
      style={{
        ...(rect
          ? {
              position: 'absolute',
              left: toRem(rect.x),
              top: toRem(rect.y),
              width: toRem(rect.w),
              minHeight: toRem(rect.h),
            }
          : undefined),
        opacity: relation === 'dim' ? 0.32 : 1,
        borderColor,
        borderStyle: routeInferred ? 'dashed' : 'solid',
        boxShadow: relation === 'self' ? '0 0 0 2px hsl(var(--primary) / 0.25)' : 'var(--shadow-chip)',
      }}
      className="group flex min-w-0 cursor-pointer flex-col overflow-hidden rounded-[0.6875rem] border-[1.5px] bg-background text-xs transition-[opacity,border-color,box-shadow] duration-150"
    >
      <div className="flex min-h-[3.375rem] flex-col justify-center gap-1 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={`inline-flex h-[1.25rem] min-w-[1.875rem] shrink-0 items-center justify-center rounded-[0.3125rem] px-1 text-xs font-extrabold tracking-wide ${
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

          <span className="min-w-0 flex-1 break-all text-xs font-bold leading-snug text-foreground" title={node?.name || pid}>
            {node?.name || pid}
          </span>

          {members.length > 0 ? (
            <span
              className="inline-flex h-5 shrink-0 items-center rounded-full bg-info-soft px-1.5 font-mono text-xs font-bold text-info"
              title={`1 主实例 + ${members.length} 副本`}
            >
              x{1 + members.length}
            </span>
          ) : null}

          {/* 紧凑操作区：单实例保持清爽低噪，纯图标按钮 24x24 + 14x14 = 58.3% >= 55%；独立子域链接下移至次行以保障 24 字符服务名完整可读 */}
          <div className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
            {canAdd ? (
              <button
                type="button"
                data-testid={`add-replica-${pid}`}
                aria-label={`为 ${pid} 新增当前版本副本`}
                disabled={!hasCurrent}
                title={hasCurrent ? '新增当前版本副本（进变更清单）' : '缺少当前版本可复用镜像快照'}
                onClick={() => onAction(`${pid} · 新增当前版本副本`, [{ kind: 'add-replica', profileId: pid }])}
                className="inline-flex h-6 w-6 items-center justify-center rounded border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] text-foreground transition-colors hover:border-primary hover:text-primary disabled:opacity-35"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            ) : null}
            {canAdd && hasHistorical ? (
              <button
                type="button"
                aria-label={`为 ${pid} 选择历史版本副本`}
                title="选择历史快照版本起副本"
                onClick={onPickHistory}
                className={`inline-flex h-6 w-6 items-center justify-center rounded border transition-colors ${
                  picking
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground hover:text-foreground'
                }`}
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
            ) : null}
            {members.length > 0 || relation === 'self' ? (
              <button
                type="button"
                aria-label={`${pid} 分流实测`}
                title="发 20 次真实探针验证分流落点"
                onClick={onRunProbe}
                className="inline-flex h-6 w-6 items-center justify-center rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground transition-colors hover:border-info hover:text-info"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>
        </div>

        <div
          className={`flex min-w-0 items-center justify-between gap-1.5 text-xs leading-tight ${
            hasBadMember ? 'font-semibold text-destructive' : 'text-muted-foreground'
          }`}
        >
          <div className="flex min-w-0 items-center gap-1">
            {primaryStarting ? (
              <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin text-[hsl(var(--warn-ink))]" />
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
            <span className="shrink-0" title={statusText}>
              {statusText}
            </span>
            {entryLink ? (
              <a
                href={entryLink.url}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => e.stopPropagation()}
                aria-label={`打开 ${entryLink.name}`}
                title={`打开 ${entryLink.name}：${entryLink.url}`}
                className="inline-flex min-w-0 items-center gap-0.5 rounded px-1 font-mono text-xs font-semibold leading-snug text-[hsl(var(--ok-ink))] underline decoration-ok/50 outline-none transition-colors hover:bg-ok-soft focus-visible:ring-1 focus-visible:ring-primary"
              >
                <span className="min-w-0 [overflow-wrap:anywhere]">{routeTag || entryLink.name}</span>
                <ExternalLink className="h-2.5 w-2.5 shrink-0" />
              </a>
            ) : routeTag ? (
              <span className="min-w-0 [overflow-wrap:anywhere] font-mono leading-snug text-foreground/80" title={routeTitle || routeTag}>
                · {routeTag}
              </span>
            ) : null}
          </div>
          {conflicts.length > 0 ? (
            <span className="shrink-0 font-semibold text-[hsl(var(--warn-ink))]" title={`前缀冲突：${conflicts.join('、')}`}>
              冲突
            </span>
          ) : relation === 'upstream' ? (
            <span className="shrink-0 font-semibold text-[hsl(var(--warn-ink))]">上游</span>
          ) : relation === 'downstream' ? (
            <span className="shrink-0 font-semibold text-[hsl(var(--ok-ink))]">下游</span>
          ) : portText ? (
            <span className="shrink-0 font-mono text-muted-foreground">{portText}</span>
          ) : null}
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
  rect,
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
  rect?: LayoutRect;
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
            ? '未引用 · 异常'
            : isStopped
              ? '未引用 · 未运行'
              : '本分支未引用';

  const usedText = draftMirror
    ? `${item.id}-iso`
    : usedBy && usedBy.length > 0
      ? `被 ${usedBy.join('、')} 使用`
      : projectSharedFallback
        ? '所有分支共用（公共环境变量）'
        : `${item.id}-vol`;

  return (
    <div
      data-infra-card={draftMirror ? `iso-${item.id}` : item.id}
      onClick={onClick}
      style={{
        ...(rect
          ? {
              position: 'absolute',
              left: toRem(rect.x),
              top: toRem(rect.y),
              width: toRem(rect.w),
              minHeight: toRem(rect.h),
            }
          : undefined),
        opacity: relation === 'dim' ? 0.32 : locked ? 0.72 : 1,
        filter: locked ? 'grayscale(0.85)' : undefined,
        borderColor: draftMirror
          ? 'hsl(var(--warn) / 0.72)'
          : relation === 'self'
            ? 'hsl(var(--primary))'
            : relation === 'downstream'
              ? 'hsl(var(--ok))'
              : isBad && (referenced || projectSharedFallback)
                ? 'hsl(var(--bad) / 0.7)'
                : referenced || projectSharedFallback
                  ? 'hsl(var(--hairline-strong))'
                  : 'hsl(var(--hairline))',
      }}
      className={`relative flex min-w-0 flex-col justify-between overflow-hidden rounded-[0.6875rem] border-[1.5px] bg-background text-xs shadow-[var(--shadow-chip)] transition-[opacity,border-color] ${
        draftMirror ? 'border-dashed bg-warn-soft/50' : ''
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
          className="absolute right-1.5 top-1.5 inline-flex h-6 w-6 items-center justify-center rounded border border-warn/60 bg-background text-[hsl(var(--warn-ink))] hover:text-destructive"
          title="撤销复制隔离草稿"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      ) : null}
      <div className="px-2.5 pt-1.5">
        <div className="flex items-center gap-1.5">
          <span
            className="inline-flex h-[1.25rem] min-w-[1.5rem] shrink-0 items-center justify-center rounded-[0.3125rem] px-1 text-xs font-extrabold"
            style={{ background: tone(badgeToken), color: 'hsl(var(--badge-ink))' }}
          >
            {isRedis ? 'R' : 'DB'}
          </span>
          <span
            className={`min-w-0 flex-1 break-words pr-5 text-xs font-bold leading-snug ${
              draftMirror ? 'text-[hsl(var(--warn-ink))]' : 'text-foreground'
            }`}
            title={item.name || item.id}
          >
            {item.name || item.id}
          </span>
        </div>
        <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
          {!draftMirror && isStarting ? (
            <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin text-[hsl(var(--warn-ink))]" />
          ) : (
            <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: dotColor }} />
          )}
          <span className={`leading-snug ${!draftMirror && isBad && (referenced || projectSharedFallback) ? 'font-semibold text-destructive' : ''}`}>
            {subtitle}
          </span>
        </div>
      </div>
      <div
        className="whitespace-normal break-words border-t border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2.5 py-1.5 text-xs leading-snug text-muted-foreground"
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
        <div className="relative flex h-full flex-col justify-center rounded-[0.6875rem] border-[1.5px] border-dashed border-warn/70 bg-warn-soft/50 p-2.5 pr-8 text-xs text-[hsl(var(--warn-ink))]">
          <div className="font-bold">复制隔离草稿 · 待保存</div>
          <div className="mt-0.5 text-xs text-muted-foreground">保存后克隆专用隔离库</div>
          <button
            type="button"
            aria-label="撤销隔离草稿"
            onClick={removeIsoDrafts}
            className="absolute right-1.5 top-1.5 inline-flex h-6 w-6 items-center justify-center rounded border border-warn/60 bg-background text-[hsl(var(--warn-ink))] hover:text-destructive"
            title="撤销复制隔离草稿"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      );
    }
    return (
      <div className="flex flex-col gap-2">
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
        className="flex h-full min-h-[4.75rem] w-full flex-col items-center justify-center gap-1 rounded-[0.6875rem] border-[1.5px] border-dashed border-ok/60 bg-background/90 px-2.5 py-2 text-xs font-semibold text-[hsl(var(--ok-ink))] transition-colors hover:border-ok hover:bg-ok-soft"
      >
        <span className="inline-flex items-center gap-1.5">
          <Copy className="h-3.5 w-3.5 shrink-0" />
          一键复制隔离数据库
        </span>
        <span className="text-center text-xs font-normal leading-tight text-muted-foreground">
          {isolateTargets.length > 0
            ? `克隆主库并切换 ${isolateTargets.length} 个有状态服务的副本写流量`
            : '为实验副本创建独立数据库沙箱'}
        </span>
      </button>
    );
  }
  if (branchIso.state === 'cloning' || branchIso.state === 'switching') {
    return (
      <div className="flex h-full flex-col justify-center rounded-[0.6875rem] border border-warn/60 bg-warn-soft/35 p-2.5 text-xs">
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
      <div className="flex h-full flex-col justify-center rounded-[0.6875rem] border border-warn/60 bg-warn-soft/35 p-2.5 text-xs">
        <div className="font-bold text-[hsl(var(--warn-ink))]">
          部分已隔离（{branchIso.isolatedProfiles.length}/{branchIso.effectiveProfiles.length}）
        </div>
        <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
          {branchIso.dbNames.join(' · ') || 'isolated-db'}
        </div>
        <div className="mt-2 flex flex-wrap gap-1">
          {isolateTargets.length > 0 ? (
            <button
              type="button"
              onClick={isolateAll}
              className="rounded border border-warn/60 bg-background px-2 py-0.5 text-xs font-semibold text-[hsl(var(--warn-ink))]"
            >
              补齐隔离
            </button>
          ) : null}
          <button
            type="button"
            onClick={onRunAudit}
            className="rounded border border-info/50 bg-info-soft px-2 py-0.5 text-xs font-semibold text-info"
          >
            隔离审计
          </button>
          {revertTargets.length > 0 ? (
            <button
              type="button"
              onClick={revertAll}
              className="rounded border border-ok/50 bg-ok-soft px-2 py-0.5 text-xs font-semibold text-[hsl(var(--ok-ink))]"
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
      className={`flex h-full flex-col justify-center rounded-[0.6875rem] border bg-background p-2.5 text-xs ${
        draftRevertCount > 0 ? 'border-dashed border-warn/65 bg-warn-soft/30' : 'border-ok/55'
      }`}
    >
      <div className="font-bold text-foreground">
        {draftRevertCount > 0 ? '专用隔离库 · 待回切' : '专用隔离库已生效'}
      </div>
      <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
        {branchIso.dbNames.join(' · ') || 'isolated-db'}
      </div>
      <div className="mt-2 flex flex-wrap gap-1">
        <button
          type="button"
          onClick={onRunAudit}
          className="rounded border border-info/50 bg-info-soft px-2 py-0.5 text-xs font-semibold text-info"
        >
          隔离审计
        </button>
        {revertTargets.length > 0 ? (
          <button
            type="button"
            onClick={revertAll}
            className="rounded border border-ok/50 bg-ok-soft px-2 py-0.5 text-xs font-semibold text-[hsl(var(--ok-ink))]"
          >
            回切主库
          </button>
        ) : null}
      </div>
    </div>
  );
}

/* ── 页头与页脚外框 ── */
function StageChrome({
  props,
  badgeText,
  toolbarExtras,
  footerHint,
  children,
}: {
  props: RuntimeStageProps;
  badgeText: string;
  toolbarExtras?: JSX.Element;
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
      <div className="flex flex-wrap items-center gap-2 border-b border-[hsl(var(--hairline))] px-4 py-2.5 sm:px-5">
        {headerLeft}
        <span className="inline-flex items-center gap-1 rounded-md border border-info/45 bg-info-soft px-2 py-0.5 text-xs font-semibold text-info">
          <Layers className="h-3.5 w-3.5 shrink-0" />
          <span>{badgeText}</span>
        </span>
        {branchIso.state === 'done' ? (
          <span className="rounded-md border border-ok/50 bg-ok-soft px-2 py-0.5 text-xs font-semibold text-[hsl(var(--ok-ink))]">
            数据库已隔离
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
            {draftActions.length} 项待保存
          </span>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {toolbarExtras}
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

      <div className="relative">{children}</div>

      <div className="mb-px flex flex-wrap items-center gap-2 rounded-b-[inherit] border-t border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/55 px-4 py-2 text-xs sm:px-5">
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

/* ── 全屏大画布模态弹窗（使用语义遮罩 --scrim） ── */
function FullscreenStageModal({
  title,
  toolbar,
  onClose,
  children,
}: {
  title: string;
  toolbar: JSX.Element;
  onClose: () => void;
  children: React.ReactNode;
}): JSX.Element {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return createPortal(
    <div
      className="fixed inset-0 z-[280] flex items-center justify-center bg-[hsl(var(--scrim)/0.58)] p-3 sm:p-5"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="flex h-[90vh] w-[96vw] flex-col overflow-hidden rounded-xl border border-[hsl(var(--hairline-strong))] bg-background shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-4 py-2.5">
          <span className="text-sm font-bold text-foreground">{title}</span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {toolbar}
            <button
              type="button"
              aria-label="退出全屏架构图"
              onClick={onClose}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

/* ============================================================================
 * 4. 容器级全景有向架构画布（桌面自适应缩放有向图 + 窄屏 <520px 纵向有向流兜底）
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
  const [collapsedClusters, setCollapsedClusters] = useState<Set<string>>(() => {
    // 超过 5 个同类无副本后台 Worker 时默认局部折叠，确保超大规模项目首屏一目了然
    const init = new Set<string>();
    for (const c of topo.clusters) {
      if ((c.kind === 'worker-grid' || c.kind === 'subsite-grid') && c.allServiceIds.length >= 6) {
        init.add(c.id);
      }
    }
    return init;
  });
  const [zoomPreset, setZoomPreset] = useState<'fit' | number>('fit');
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [showMinimap, setShowMinimap] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  const inlineBox = useMeasuredBox();
  const modalBox = useMeasuredBox();
  const activeBox = fullscreen ? modalBox : inlineBox;
  const isPhoneFlow = !fullscreen && inlineBox.width > 0 && inlineBox.width < 520;

  const previewIso = branchIso.state === 'idle' && draftIsoCount > 0;
  const hasIsoFlow = branchIso.state !== 'idle' || previewIso;

  const cardExtraRowsOf = useCallback(
    (pid: string): number => {
      const members = replicaSets[pid]?.enabled ? replicaSets[pid].members : [];
      const adds = draftSteps.filter((d) => d.profileId === pid && d.kind === 'add-replica').length;
      return (members.length > 0 ? 1 + members.length : 0) + adds;
    },
    [replicaSets, draftSteps],
  );

  const isoExtraHeight =
    previewIso && topo.isoMirrorInfra.length > 1 ? (topo.isoMirrorInfra.length - 1) * 84 : 0;

  const availWidthUnits =
    activeBox.width > 0 && activeBox.rootRemPx > 0
      ? Math.floor(((activeBox.width - 16) / activeBox.rootRemPx) * 16)
      : 960;

  const layout = useMemo(
    () =>
      layoutDirectedArchitecture(topo, {
        availWidthUnits,
        cardExtraRowsOf,
        collapsedClusters,
        expandUnrefInfra: expandUnref,
        hasIsoFlow,
        isoPreview: previewIso,
        isoExtraHeight,
        entries,
        previewUrl,
      }),
    [topo, availWidthUnits, cardExtraRowsOf, collapsedClusters, expandUnref, hasIsoFlow, previewIso, isoExtraHeight, entries, previewUrl],
  );

  // 自然像素尺寸 = (画布单位 / 16) * 当前根字号像素（85% 下 1rem = 13.6px）
  const naturalW = (layout.width / 16) * activeBox.rootRemPx;
  const naturalH = (layout.height / 16) * activeBox.rootRemPx;
  const fitScale = useMemo(() => {
    if (activeBox.width <= 0 || naturalW <= 0) return 1;
    const availW = Math.max(260, activeBox.width - 16);
    if (fullscreen && activeBox.height > 0 && naturalH > 0) {
      const availH = Math.max(260, activeBox.height - 16);
      return Math.min(1.15, availW / naturalW, availH / naturalH);
    }
    const byW = Math.min(1, availW / naturalW);
    if (availWidthUnits >= 820 && naturalH > 0) {
      const winH = typeof window !== 'undefined' ? window.innerHeight : 860;
      const inlineTargetH = Math.max(380, Math.min(540, winH * 0.54));
      const byH = Math.max(0.76, inlineTargetH / naturalH);
      return Math.min(byW, byH);
    }
    return byW;
  }, [activeBox.width, activeBox.height, availWidthUnits, naturalW, naturalH, fullscreen]);

  const effectiveScale = zoomPreset === 'fit' ? fitScale : zoomPreset;

  // 非被动 Ctrl/Cmd + 滚轮无级缩放
  useEffect(() => {
    const el = activeBox.node;
    if (!el || isPhoneFlow) return undefined;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoomPreset((prev) => {
        const cur = prev === 'fit' ? fitScale : prev;
        return computeNextWheelScale(cur, fitScale, e.deltaY);
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [activeBox.node, isPhoneFlow, fitScale]);

  const toggleSelect = (id: string) => {
    const next = selected === id ? null : id;
    setSelected(next);
    if (next && profileIds.includes(next)) {
      props.onSelectService?.(next);
    }
  };
  const toggleClusterCollapse = (clusterId: string) => {
    setCollapsedClusters((prev) => {
      const next = new Set(prev);
      if (next.has(clusterId)) next.delete(clusterId);
      else next.add(clusterId);
      return next;
    });
  };

  const relationOf = useMemo(
    () => (key: string): FocusRelation => computeFocusRelation(topo, selected, key),
    [topo, selected],
  );

  const busTouchesSelected = (touchNodes: string[]): boolean => {
    if (!selected) return true;
    const cleanSel = selected;
    if (touchNodes.includes(cleanSel)) return true;
    const neighbors = topo.neighborsOf(cleanSel);
    return touchNodes.includes(cleanSel) || (touchNodes.length === 2 && touchNodes.every((n) => neighbors.has(n)));
  };

  // 未被任何站点集群标题或独立子域卡认领的入口按钮，全量保留在顶部 GW 卡片上
  const gwEntries = layout.gwEntries;

  const pctText = `${Math.round(effectiveScale * 100)}%`;

  const zoomControls = !isPhoneFlow ? (
    <div className="flex items-center gap-1">
      <select
        aria-label="架构图缩放比例"
        value={zoomPreset === 'fit' ? 'fit' : String(zoomPreset)}
        onChange={(e) => {
          const v = e.target.value;
          setPan({ x: 0, y: 0 });
          setZoomPreset(v === 'fit' ? 'fit' : Number(v));
        }}
        className="h-7 rounded-md border border-[hsl(var(--hairline-strong))] bg-background px-2 text-xs font-medium text-foreground outline-none hover:border-primary"
      >
        <option value="fit">适应屏幕 ({Math.round(fitScale * 100)}%)</option>
        {typeof zoomPreset === 'number' && zoomPreset !== 0.75 && zoomPreset !== 1 && zoomPreset !== 1.25 ? (
          <option value={String(zoomPreset)}>自定义 ({Math.round(zoomPreset * 100)}%)</option>
        ) : null}
        <option value="0.75">75%</option>
        <option value="1">100%</option>
        <option value="1.25">125%</option>
      </select>
      {zoomPreset !== 'fit' || pan.x !== 0 || pan.y !== 0 ? (
        <button
          type="button"
          aria-label="重置视图居中"
          title="重置为适应屏幕居中"
          onClick={() => {
            setZoomPreset('fit');
            setPan({ x: 0, y: 0 });
          }}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground hover:text-foreground"
        >
          <RotateCcw className="h-4 w-4" />
        </button>
      ) : null}
      <button
        type="button"
        aria-label="切换缩略导览图"
        title={showMinimap ? '隐藏缩略导览图' : '显示缩略导览图'}
        onClick={() => setShowMinimap((v) => !v)}
        className={`inline-flex h-7 w-7 items-center justify-center rounded-md border transition-colors ${
          showMinimap
            ? 'border-primary bg-[hsl(var(--primary-soft))] text-primary'
            : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground hover:text-foreground'
        }`}
      >
        <MapIcon className="h-4 w-4" />
      </button>
      {!fullscreen ? (
        <button
          type="button"
          aria-label="全屏查看架构图"
          title="全屏查看全景有向架构图"
          onClick={() => {
            setPan({ x: 0, y: 0 });
            setFullscreen(true);
          }}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] text-muted-foreground hover:text-foreground"
        >
          <Maximize2 className="h-4 w-4" />
        </button>
      ) : null}
    </div>
  ) : undefined;

  const renderDirectedCanvas = (boxRef: (node: HTMLDivElement | null) => void, isModal: boolean) => {
    const scaledH = Math.ceil(naturalH * effectiveScale) + 20 + (selected ? 54 : 0);

    return (
      <div
        ref={boxRef}
        data-testid={isModal ? 'runtime-zoom-stage-modal' : 'runtime-zoom-stage'}
        data-layout-mode="converged-directed-graph"
        data-effective-scale={pctText}
        style={{
          ...DOT_CANVAS_STYLE,
          minHeight: isModal ? undefined : toRem(Math.round((scaledH / activeBox.rootRemPx) * 16)),
        }}
        onMouseDown={(e) => {
          if ((e.target as HTMLElement).closest('button, a, input, select, [data-service-card], [data-infra-card], [data-node]')) {
            return;
          }
          dragRef.current = { startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y };
        }}
        onMouseMove={(e) => {
          if (!dragRef.current) return;
          setPan({
            x: dragRef.current.origX + (e.clientX - dragRef.current.startX),
            y: dragRef.current.origY + (e.clientY - dragRef.current.startY),
          });
        }}
        onMouseUp={() => {
          dragRef.current = null;
        }}
        onMouseLeave={() => {
          dragRef.current = null;
        }}
        className={`relative w-full select-none overflow-hidden bg-[hsl(var(--surface-sunken))]/75 ${
          isModal ? 'flex-1' : ''
        }`}
      >
        {/* 单点追流提示浮条 */}
        {selected ? (
          <div className=" relative z-20 mx-3 mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/45 bg-background/95 px-3 py-1.5 text-xs shadow-sm">
            <span className="min-w-0 truncate text-foreground">
              正在追流：<b className="font-mono">{selected === 'entry' ? topo.entryHost : selected.replace(/^infra:/, '')}</b>
              <span className="ml-1.5 text-muted-foreground">（已点亮关联上下游总线，再次点击节点恢复全貌）</span>
            </span>
            <button
              type="button"
              onClick={() => setSelected(null)}
              className="shrink-0 rounded border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] px-2 py-0.5 text-xs font-medium text-foreground hover:border-primary"
            >
              恢复全景
            </button>
          </div>
        ) : null}

        <div className="flex w-full justify-center py-2">
          <div
            data-canvas-inner="true"
            style={{
              width: toRem(layout.width),
              height: toRem(layout.height),
              transform: `translate(${toRem((pan.x / activeBox.rootRemPx) * 16)}, ${toRem((pan.y / activeBox.rootRemPx) * 16)}) scale(${effectiveScale})`,
              transformOrigin: 'top center',
              marginBottom:
                effectiveScale < 1 ? toRem(-Math.round(layout.height * (1 - effectiveScale))) : undefined,
            }}
            className="relative shrink-0 text-sm [&_.text-xs]:text-sm"
          >
            {/* ── SVG 层：集群整体外框 + 数据底座外框 + 正交圆角汇聚有向总线 ── */}
            <svg
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              className="pointer-events-none absolute inset-0 h-full w-full"
              aria-hidden
            >
              <defs>
                <marker
                  id="archArrNeutral"
                  viewBox="0 0 12 11"
                  markerWidth="11.5"
                  markerHeight="10.5"
                  refX="9.8"
                  refY="5.5"
                  orient="auto"
                  markerUnits="userSpaceOnUse"
                >
                  <path d="M 1,1 L 11,5.5 L 1,10 L 3.3,5.5 Z" fill="hsl(var(--foreground-muted))" />
                </marker>
                <marker
                  id="archArrCall"
                  viewBox="0 0 12 11"
                  markerWidth="11.5"
                  markerHeight="10.5"
                  refX="9.8"
                  refY="5.5"
                  orient="auto"
                  markerUnits="userSpaceOnUse"
                >
                  <path d="M 1,1 L 11,5.5 L 1,10 L 3.3,5.5 Z" fill="hsl(var(--graph-call))" />
                </marker>
                <marker
                  id="archArrOk"
                  viewBox="0 0 12 11"
                  markerWidth="11.5"
                  markerHeight="10.5"
                  refX="9.8"
                  refY="5.5"
                  orient="auto"
                  markerUnits="userSpaceOnUse"
                >
                  <path d="M 1,1 L 11,5.5 L 1,10 L 3.3,5.5 Z" fill="hsl(var(--ok))" />
                </marker>
                <marker
                  id="archArrWarn"
                  viewBox="0 0 12 11"
                  markerWidth="11.5"
                  markerHeight="10.5"
                  refX="9.8"
                  refY="5.5"
                  orient="auto"
                  markerUnits="userSpaceOnUse"
                >
                  <path d="M 1,1 L 11,5.5 L 1,10 L 3.3,5.5 Z" fill="hsl(var(--warn))" />
                </marker>
              </defs>

              {/* 1. 各业务子系统集群外框（实底色块区分，一眼分清什么是一个整体） */}
              {layout.clusterFrames.map((cf) => {
                const accentStroke =
                  cf.kind === 'composite-site'
                    ? 'hsl(var(--info) / 0.45)'
                    : cf.kind === 'worker-grid'
                      ? 'hsl(var(--badge-job) / 0.45)'
                      : 'hsl(var(--hairline-strong))';
                const anyLit = !selected || cf.allServiceIds.some((id) => relationOf(id) !== 'dim');
                return (
                  <g key={cf.id} opacity={anyLit ? 1 : 0.42} data-cluster-frame={cf.id}>
                    <rect
                      x={cf.rect.x}
                      y={cf.rect.y}
                      width={cf.rect.w}
                      height={cf.rect.h}
                      rx={14}
                      fill="hsl(var(--surface-raised))"
                      fillOpacity={0.86}
                      stroke={accentStroke}
                      strokeWidth={1.5}
                    />
                  </g>
                );
              })}

              {/* 2. 底部数据底座与统一战线隔离整体外框 */}
              <g data-cluster-frame="data-foundation">
                <rect
                  x={layout.dataFrame.rect.x}
                  y={layout.dataFrame.rect.y}
                  width={layout.dataFrame.rect.w}
                  height={layout.dataFrame.rect.h}
                  rx={14}
                  fill="hsl(var(--surface-raised))"
                  fillOpacity={0.9}
                  stroke="hsl(var(--hairline-strong))"
                  strokeWidth={1.5}
                />
                {/* 分区柔和分隔线：宽屏竖隔线，窄屏横隔线 */}
                {layout.dataFrame.isoZoneRect.y > layout.dataFrame.rect.y + 60 ? (
                  <line
                    x1={layout.dataFrame.rect.x + 14}
                    y1={layout.dataFrame.isoZoneRect.y - 48}
                    x2={layout.dataFrame.rect.right - 14}
                    y2={layout.dataFrame.isoZoneRect.y - 48}
                    stroke="hsl(var(--hairline))"
                    strokeDasharray="4 4"
                    strokeWidth={1.2}
                  />
                ) : (
                  <line
                    x1={layout.dataFrame.isoZoneRect.x - 10}
                    y1={layout.dataFrame.rect.y + 12}
                    x2={layout.dataFrame.isoZoneRect.x - 10}
                    y2={layout.dataFrame.rect.bottom - 12}
                    stroke="hsl(var(--hairline))"
                    strokeDasharray="4 4"
                    strokeWidth={1.2}
                  />
                )}
              </g>

              {/* 3. 正交圆角汇聚有向总线 */}
              {layout.buses.map((b) => {
                const active = busTouchesSelected(b.touchNodes);
                const stroke =
                  b.kind === 'iso'
                    ? previewIso
                      ? 'hsl(var(--warn))'
                      : 'hsl(var(--ok))'
                    : b.kind === 'call' || b.kind === 'data'
                      ? 'hsl(var(--graph-call))'
                      : 'hsl(var(--foreground-muted))';
                const marker =
                  b.markerEnd === 'arrow-call'
                    ? 'url(#archArrCall)'
                    : b.markerEnd === 'arrow-ok'
                      ? 'url(#archArrOk)'
                      : b.markerEnd === 'arrow-warn'
                        ? 'url(#archArrWarn)'
                        : b.markerEnd === 'arrow-neutral'
                          ? 'url(#archArrNeutral)'
                          : undefined;
                const dash = b.dashed ? '4 4' : b.animated ? '6 4' : undefined;
                const isHiddenOnDemand = (b.dashed && b.kind === 'call') || Boolean(b.hiddenAtRest);
                const busOpacity = isHiddenOnDemand
                  ? selected
                    ? active
                      ? 0.95
                      : 0
                    : 0
                  : selected
                    ? active
                      ? 1
                      : 0.16
                    : b.subtleAtRest
                      ? 0.34
                      : 0.92;
                return (
                  <g
                    key={b.key}
                    opacity={busOpacity}
                    style={{ pointerEvents: busOpacity === 0 ? 'none' : undefined }}
                    data-bus-key={b.key}
                    data-bus-kind={b.kind}
                  >
                    {b.tooltip ? <title>{b.tooltip}</title> : null}
                    <path
                      d={b.d}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={selected && active ? 2.6 : b.kind === 'iso' ? 2.4 : 2.1}
                      strokeDasharray={dash}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      markerEnd={marker}
                      className={b.animated ? 'cds-arch-flow pointer-events-stroke' : undefined}
                    />
                  </g>
                );
              })}

              {/* 4. 总线汇聚节点圆点 */}
              {layout.junctions.map((j, idx) => {
                const active = busTouchesSelected(j.touchNodes);
                const fill =
                  j.kind === 'call' || j.kind === 'data' ? 'hsl(var(--graph-call))' : 'hsl(var(--foreground-muted))';
                return (
                  <circle
                    key={`j-${idx}`}
                    cx={j.x}
                    cy={j.y}
                    r={3.1}
                    fill={fill}
                    opacity={selected ? (active ? 1 : 0.16) : 0.9}
                  />
                );
              })}

              {/* 5. 收敛胶囊微标签（前缀与数据汇聚摘要） */}
              {layout.pills.map((p) => {
                const active = busTouchesSelected(p.touchNodes);
                const estW = Math.max(38, Math.min(138, p.text.length * 7.2 + 12));
                const stroke =
                  p.tone === 'ok'
                    ? 'hsl(var(--ok) / 0.6)'
                    : p.tone === 'warn'
                      ? 'hsl(var(--warn) / 0.65)'
                      : p.tone === 'call'
                        ? 'hsl(var(--graph-call) / 0.5)'
                        : 'hsl(var(--hairline-strong))';
                const textFill =
                  p.tone === 'ok'
                    ? 'hsl(var(--ok-ink))'
                    : p.tone === 'warn'
                      ? 'hsl(var(--warn-ink))'
                      : 'hsl(var(--foreground-muted))';
                return (
                  <g key={p.key} opacity={selected ? (active ? 1 : 0.14) : 0.94}>
                    <rect
                      x={p.x - estW / 2}
                      y={p.y - 7.5}
                      width={estW}
                      height={15}
                      rx={7.5}
                      fill="hsl(var(--background))"
                      stroke={stroke}
                      strokeWidth={1}
                    />
                    <text
                      x={p.x}
                      y={p.y + 3.2}
                      textAnchor="middle"
                      fontSize="11.5"
                      fontWeight="600"
                      fill={textFill}
                      className="font-mono"
                    >
                      {p.text}
                    </text>
                  </g>
                );
              })}
            </svg>

            {/* ── DOM 交互层：网关入口卡 + 集群标题栏/局部压缩开关 + 服务卡 + 数据底座 ── */}

            {/* 1. 顶部公网入口网关 GW */}
            <div
              data-node="entry"
              onClick={() => toggleSelect('entry')}
              style={{
                position: 'absolute',
                left: toRem(layout.entryBox.x),
                top: toRem(layout.entryBox.y),
                width: toRem(layout.entryBox.w),
                minHeight: toRem(layout.entryBox.h),
                opacity: relationOf('entry') === 'dim' ? 0.32 : 1,
                borderColor:
                  relationOf('entry') === 'self'
                    ? 'hsl(var(--primary))'
                    : relationOf('entry') === 'upstream'
                      ? 'hsl(var(--warn))'
                      : 'hsl(var(--hairline-strong))',
              }}
              className={`flex cursor-pointer rounded-[0.75rem] border-[1.5px] bg-background px-3 shadow-[var(--shadow-chip)] transition-[opacity,border-color] ${
                gwEntries.length > 0 && layout.stackGwEntriesBelow
                  ? 'flex-col justify-center gap-1.5 py-2'
                  : 'items-center justify-between gap-2'
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className="inline-flex h-[1.5rem] min-w-[2rem] shrink-0 items-center justify-center rounded-[0.375rem] px-1.5 text-xs font-extrabold"
                  style={{ background: tone('--badge-gw'), color: 'hsl(var(--badge-ink))' }}
                >
                  GW
                </span>
                <div className="min-w-0">
                  <div className="min-w-0 [overflow-wrap:anywhere] font-mono text-xs font-bold leading-snug text-foreground" title={topo.entryHost}>
                    {topo.entryHost}
                  </div>
                  <div className="text-xs leading-snug text-muted-foreground">
                    公网入口网关 · 域名与前缀总分发
                  </div>
                </div>
              </div>
              {gwEntries.length > 0 ? (
                <div
                  className={`flex min-w-0 max-w-full flex-wrap items-center gap-1 ${
                    layout.stackGwEntriesBelow ? 'w-full justify-start' : 'max-w-[22rem] justify-end'
                  }`}
                  onClick={(e) => e.stopPropagation()}
                >
                  {gwEntries.map((e) => (
                    <a
                      key={e.url}
                      href={e.url}
                      target="_blank"
                      rel="noreferrer"
                      title={`${e.name}：${e.url}`}
                      className="inline-flex min-h-[1.5rem] max-w-full items-center gap-1 rounded border border-ok/50 bg-ok-soft px-2 py-0.5 text-xs font-semibold leading-snug text-[hsl(var(--ok-ink))] hover:border-ok"
                    >
                      <span className="min-w-0 break-all">{e.name}</span>
                      <ExternalLink className="h-3 w-3 shrink-0" />
                    </a>
                  ))}
                </div>
              ) : null}
            </div>

            {/* 2. 各业务集群框标题栏（含对应站点直达按钮 + 局部压缩/展开按钮）与压缩态胶囊 */}
            {layout.clusterFrames.map((cf) => {
              const activeReplicasInCluster = cf.allServiceIds.filter(
                (id) => (replicaSets[id]?.members.length ?? 0) > 0,
              ).length;
              return (
                <div key={`hdr-${cf.id}`}>
                  <div
                    style={{
                      position: 'absolute',
                      left: toRem(cf.headerRect.x),
                      top: toRem(cf.headerRect.y),
                      width: toRem(cf.headerRect.w),
                      minHeight: toRem(cf.headerRect.h),
                    }}
                    className="flex flex-wrap items-start justify-between gap-x-1.5 gap-y-1 text-xs"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                      <span className="min-w-0 [overflow-wrap:anywhere] text-xs font-bold leading-snug text-foreground" title={`${cf.title} · ${cf.subtitle}`}>
                        {cf.title}
                      </span>
                      {cf.showSubtitle ? (
                        <span className="whitespace-nowrap text-xs leading-snug text-muted-foreground">· {cf.subtitle}</span>
                      ) : null}
                    </div>
                    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
                      {cf.entryLinks.map((lnk) => (
                        <a
                          key={lnk.url}
                          href={lnk.url}
                          target="_blank"
                          rel="noreferrer"
                          title={`打开该业务入口：${lnk.url}`}
                          className="inline-flex min-h-[1.25rem] max-w-full items-center gap-1 rounded border border-ok/50 bg-ok-soft px-1.5 py-0.5 text-xs font-semibold leading-snug text-[hsl(var(--ok-ink))] hover:border-ok"
                        >
                          <span className="min-w-0 [overflow-wrap:anywhere]">{lnk.name}</span>
                          <ExternalLink className="h-2.5 w-2.5 shrink-0" />
                        </a>
                      ))}
                      {cf.collapsible ? (
                        <button
                          type="button"
                          data-testid={`toggle-cluster-${cf.id}`}
                          onClick={() => toggleClusterCollapse(cf.id)}
                          title={cf.collapsed ? '展开该集群内的全部容器节点' : '局部压缩该集群为单枚摘要胶囊'}
                          className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-primary hover:text-foreground"
                        >
                          {cf.collapsed ? (
                            <>
                              <Maximize2 className="h-2.5 w-2.5 shrink-0" />
                              <span>展开 ({cf.totalCount})</span>
                            </>
                          ) : (
                            <>
                              <Minimize2 className="h-2.5 w-2.5 shrink-0" />
                              <span>压缩</span>
                            </>
                          )}
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {cf.collapsed && cf.collapsedRect ? (
                    <button
                      type="button"
                      data-collapsed-cluster={cf.id}
                      onClick={() => toggleClusterCollapse(cf.id)}
                      style={{
                        position: 'absolute',
                        left: toRem(cf.collapsedRect.x),
                        top: toRem(cf.collapsedRect.y),
                        width: toRem(cf.collapsedRect.w),
                        height: toRem(cf.collapsedRect.h),
                      }}
                      className="flex items-center justify-between gap-2 rounded-[0.6875rem] border-[1.5px] border-dashed border-[hsl(var(--hairline-strong))] bg-background px-3 text-left text-xs shadow-[var(--shadow-chip)] transition-colors hover:border-primary"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-bold text-foreground">
                          已折叠 {cf.totalCount} 个容器
                          {activeReplicasInCluster > 0 ? `（${activeReplicasInCluster} 个分流中）` : ''}
                        </div>
                        <div className="truncate text-xs text-muted-foreground">
                          {cf.allServiceIds.slice(0, 3).join('、')}
                          {cf.allServiceIds.length > 3 ? '…' : ''}
                        </div>
                      </div>
                      <span className="shrink-0 rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 text-xs font-semibold text-foreground">
                        展开
                      </span>
                    </button>
                  ) : null}
                </div>
              );
            })}

            {/* 3. 各服务实例操作节点 */}
            {Array.from(layout.serviceCards.values()).map((sc) => (
              <ServiceCanvasNode
                key={sc.pid}
                pid={sc.pid}
                node={topo.nodeById.get(sc.pid)}
                rect={sc.rect}
                hostPort={services?.[sc.pid]?.hostPort}
                serviceStatus={services?.[sc.pid]?.status}
                rs={replicaSets[sc.pid]}
                candidates={candidates[sc.pid] ?? []}
                memberLimit={memberLimit}
                previewUrl={previewUrl}
                conflicts={topo.conflictsOf(sc.pid)}
                draftSteps={draftSteps}
                relation={relationOf(sc.pid)}
                picking={pickingFor === sc.pid}
                routeTag={sc.routeTag}
                routeTitle={sc.routeTitle}
                routeInferred={sc.routeInferred}
                entryLink={sc.entryLink}
                onSelect={() => toggleSelect(sc.pid)}
                onAction={onAction}
                onRemoveAction={onRemoveAction}
                onPickHistory={() => onPickHistory(sc.pid)}
                onRunProbe={() => onRunProbe(sc.pid)}
              />
            ))}

            {/* 4. 底部数据底座标题栏、存储卡片与右侧统一战线隔离沙箱 */}
            <div
              style={{
                position: 'absolute',
                left: toRem(layout.dataFrame.leftHeaderRect.x),
                top: toRem(layout.dataFrame.leftHeaderRect.y),
                width: toRem(layout.dataFrame.leftHeaderRect.w),
                minHeight: toRem(layout.dataFrame.leftHeaderRect.h),
              }}
              className="flex items-start justify-between gap-2 text-xs"
            >
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                <span className="min-w-0 [overflow-wrap:anywhere] font-bold leading-snug text-foreground" title={layout.dataFrame.leftTitle}>
                  {layout.dataFrame.leftTitle}
                </span>
                {layout.dataFrame.leftNote ? (
                  <span className="hidden whitespace-nowrap text-xs leading-snug text-muted-foreground sm:inline">
                    · {layout.dataFrame.leftNote}
                  </span>
                ) : null}
              </div>
              {layout.dataFrame.hiddenUnrefCount > 0 ? (
                <button
                  type="button"
                  data-testid="toggle-unref-infra"
                  onClick={() => setExpandUnref((v) => !v)}
                  title={topo.unreferencedInfra.map((u) => u.name || u.id).join('、')}
                  className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] px-1.5 text-xs font-medium text-foreground hover:border-primary"
                >
                  {expandUnref ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                  <span>
                    {expandUnref
                      ? `收起 (${layout.dataFrame.hiddenUnrefCount})`
                      : `+${layout.dataFrame.hiddenUnrefCount} 未引用`}
                  </span>
                </button>
              ) : null}
            </div>

            {layout.dataFrame.storeCards.length === 0 ? (
              <div
                style={{
                  position: 'absolute',
                  left: toRem(layout.dataFrame.rect.x + 14),
                  top: toRem(layout.dataFrame.rect.y + 40),
                  width: toRem(layout.dataFrame.leftZoneW - 14),
                  height: toRem(62),
                }}
                className="flex items-center justify-center rounded-[0.6875rem] border border-dashed border-[hsl(var(--hairline))] bg-background/60 px-3 text-xs text-muted-foreground"
              >
                本项目未配置共享数据库或缓存
              </div>
            ) : (
              layout.dataFrame.storeCards.map((sc) => (
                <InfraStoreCard
                  key={sc.item.id}
                  item={sc.item}
                  rect={sc.rect}
                  referenced={sc.referenced}
                  projectSharedFallback={layout.dataFrame.projectSharedFallback}
                  usedBy={topo.infraUsedBy.get(sc.item.id)}
                  isMainDb={sc.isMainDb}
                  locked={topo.isolatableDbIds.has(sc.item.id) && (branchIso.state === 'done' || previewIso)}
                  lockPending={previewIso}
                  relation={relationOf(`infra:${sc.item.id}`)}
                  onClick={() => toggleSelect(`infra:${sc.item.id}`)}
                />
              ))
            )}

            {/* 统一战线数据库隔离沙箱 */}
            <div
              style={{
                position: 'absolute',
                left: toRem(layout.dataFrame.isoHeaderRect.x),
                top: toRem(layout.dataFrame.isoHeaderRect.y),
                width: toRem(layout.dataFrame.isoHeaderRect.w),
                height: toRem(layout.dataFrame.isoHeaderRect.h),
              }}
              className="flex items-center justify-between text-xs"
            >
              <span className="font-bold text-foreground">统一战线数据库隔离</span>
              <span className="text-xs text-muted-foreground">副本写独立库</span>
            </div>
            <div
              style={{
                position: 'absolute',
                left: toRem(layout.dataFrame.isoZoneRect.x),
                top: toRem(layout.dataFrame.isoZoneRect.y),
                width: toRem(layout.dataFrame.isoZoneRect.w),
                minHeight: toRem(layout.dataFrame.isoZoneRect.h),
              }}
            >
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

        {/* 右下角交互缩略导览图（支持留白校准点击跳转） */}
        {showMinimap ? (
          <div
            data-testid="runtime-minimap"
            onClick={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              const pt = mapMinimapClickToCanvas(
                e.clientX - box.left,
                e.clientY - box.top,
                box.width,
                box.height,
                layout.width,
                layout.height,
              );
              const stageEl = activeBox.node;
              const stageRect = stageEl?.getBoundingClientRect();
              const winH = typeof window !== 'undefined' ? window.innerHeight : 900;
              let visTop = stageRect ? Math.max(0, stageRect.top) : 0;
              let visBot = stageRect ? Math.min(winH, stageRect.bottom) : activeBox.height || 600;
              // 向上遍历祖先滚动/裁剪容器（如抽屉滚动区），取真实可见视口交集
              let anc = stageEl?.parentElement ?? null;
              while (anc && anc !== document.body && typeof window !== 'undefined') {
                const cs = window.getComputedStyle(anc);
                if (/(auto|scroll|hidden|clip)/.test(`${cs.overflow}${cs.overflowY}`)) {
                  const ar = anc.getBoundingClientRect();
                  visTop = Math.max(visTop, ar.top);
                  visBot = Math.min(visBot, ar.bottom);
                }
                anc = anc.parentElement;
              }
              const visibleCenterY =
                stageRect && visBot > visTop
                  ? (visTop + visBot) / 2 - stageRect.top
                  : (activeBox.height || 520) / 2;
              const innerEl = stageEl?.querySelector<HTMLElement>('[data-canvas-inner="true"]');
              const stageTopOffsetPx = innerEl ? innerEl.offsetTop : 0;
              setPan(
                computeMinimapPanOffset({
                  ptX: pt.x,
                  ptY: pt.y,
                  canvasW: layout.width,
                  visibleCenterY,
                  stageTopOffsetPx,
                  rootRemPx: activeBox.rootRemPx,
                  effectiveScale,
                }),
              );
            }}
            className="absolute bottom-3 right-3 z-20 h-[6.5rem] w-[10.5rem] cursor-crosshair overflow-hidden rounded-lg border border-[hsl(var(--hairline-strong))] bg-background/95 p-1 shadow-lg"
            title="点击缩略图定位视野"
          >
            <svg viewBox={`0 0 ${layout.width} ${layout.height}`} preserveAspectRatio="xMidYMid meet" className="h-full w-full">
              <rect
                x={layout.entryBox.x}
                y={layout.entryBox.y}
                width={layout.entryBox.w}
                height={layout.entryBox.h}
                rx={8}
                fill="hsl(var(--badge-gw) / 0.55)"
              />
              {layout.clusterFrames.map((cf) => (
                <rect
                  key={cf.id}
                  x={cf.rect.x}
                  y={cf.rect.y}
                  width={cf.rect.w}
                  height={cf.rect.h}
                  rx={10}
                  fill="hsl(var(--surface-sunken))"
                  stroke="hsl(var(--hairline-strong))"
                  strokeWidth={3}
                />
              ))}
              {Array.from(layout.serviceCards.values()).map((sc) => (
                <rect
                  key={sc.pid}
                  x={sc.rect.x}
                  y={sc.rect.y}
                  width={sc.rect.w}
                  height={sc.rect.h}
                  rx={6}
                  fill="hsl(var(--primary) / 0.55)"
                />
              ))}
              <rect
                x={layout.dataFrame.rect.x}
                y={layout.dataFrame.rect.y}
                width={layout.dataFrame.rect.w}
                height={layout.dataFrame.rect.h}
                rx={10}
                fill="hsl(var(--ok-soft))"
                stroke="hsl(var(--ok) / 0.6)"
                strokeWidth={3}
              />
            </svg>
          </div>
        ) : null}
      </div>
    );
  };

  // 窄屏 (<520px) 手机纵向有向流兜底：保证 375x812 视口零横向溢出且完整保留主站/子域预览入口链接
  const renderPhoneDirectedFlow = () => {
    const phoneExpandedLayout = layoutDirectedArchitecture(topo, { entries, previewUrl });
    const phoneClusterById = new Map(phoneExpandedLayout.clusterFrames.map((f) => [f.id, f]));
    return (
      <div
        ref={inlineBox.ref}
        data-testid="runtime-zoom-stage"
        data-layout-mode="phone-directed-flow"
        className="flex flex-col gap-2.5 p-3"
      >
        <div className="rounded-[0.75rem] border-[1.5px] border-[hsl(var(--hairline-strong))] bg-background px-3 py-2">
          <div className="flex items-center gap-2">
            <span
              className="inline-flex h-6 min-w-[2rem] items-center justify-center rounded px-1.5 text-xs font-extrabold"
              style={{ background: tone('--badge-gw'), color: 'hsl(var(--badge-ink))' }}
            >
              GW
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate font-mono text-xs font-bold">{topo.entryHost}</div>
              <div className="text-xs text-muted-foreground">公网入口网关 · 自上而下有向流</div>
            </div>
          </div>
          {phoneExpandedLayout.gwEntries.length > 0 ? (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {phoneExpandedLayout.gwEntries.map((e) => (
                <a
                  key={e.url}
                  href={e.url}
                  target="_blank"
                  rel="noreferrer"
                  title={`${e.name}：${e.url}`}
                  className="inline-flex h-6 max-w-[11rem] items-center gap-1 rounded border border-ok/50 bg-ok-soft px-2 text-xs font-semibold text-[hsl(var(--ok-ink))] hover:border-ok"
                >
                  <span className="truncate">{e.name}</span>
                  <ExternalLink className="h-3 w-3 shrink-0" />
                </a>
              ))}
            </div>
          ) : null}
        </div>

        {topo.clusters.map((c) => {
          const clusterLink = phoneClusterById.get(c.id)?.entryLink;
          return (
            <div
              key={c.id}
              className="rounded-[0.75rem] border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] p-2.5"
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5 text-xs">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-bold text-foreground">{c.title}</span>
                  <span className="truncate text-xs text-muted-foreground">· {c.subtitle}</span>
                </div>
                {clusterLink ? (
                  <a
                    href={clusterLink.url}
                    target="_blank"
                    rel="noreferrer"
                    title={`打开 ${clusterLink.name}：${clusterLink.url}`}
                    className="inline-flex h-6 max-w-[10rem] shrink-0 items-center gap-1 rounded border border-ok/50 bg-ok-soft px-2 text-xs font-semibold text-[hsl(var(--ok-ink))] hover:border-ok"
                  >
                    <span className="truncate">{clusterLink.name}</span>
                    <ExternalLink className="h-3 w-3 shrink-0" />
                  </a>
                ) : null}
              </div>
              <div className="flex flex-col gap-2">
                {c.allServiceIds.map((pid) => {
                  const phoneSc = phoneExpandedLayout.serviceCards.get(pid);
                  return (
                    <ServiceCanvasNode
                      key={pid}
                      pid={pid}
                      node={topo.nodeById.get(pid)}
                      routeTag={phoneSc?.routeTag}
                      routeInferred={phoneSc?.routeInferred}
                      entryLink={phoneSc?.entryLink}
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
                      onSelect={() => toggleSelect(pid)}
                      onAction={onAction}
                      onRemoveAction={onRemoveAction}
                      onPickHistory={() => onPickHistory(pid)}
                      onRunProbe={() => onRunProbe(pid)}
                    />
                  );
                })}
              </div>
            </div>
          );
        })}

      <div className="rounded-[0.75rem] border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] p-2.5">
        <div className="mb-2 flex items-center justify-between gap-2 text-xs">
          <span className="font-bold text-foreground">{layout.dataFrame.leftTitle}</span>
          {layout.dataFrame.hiddenUnrefCount > 0 ? (
            <button
              type="button"
              data-testid="toggle-unref-infra"
              onClick={() => setExpandUnref((v) => !v)}
              className="inline-flex h-6 shrink-0 items-center gap-0.5 rounded border border-[hsl(var(--hairline-strong))] bg-background px-2 text-xs font-medium text-foreground"
            >
              {expandUnref ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
              <span>
                {expandUnref
                  ? `收起 (${layout.dataFrame.hiddenUnrefCount})`
                  : `+${layout.dataFrame.hiddenUnrefCount} 未引用`}
              </span>
            </button>
          ) : null}
        </div>
        <div className="flex flex-col gap-2">
          {layout.dataFrame.storeCards.map((sc) => (
            <InfraStoreCard
              key={sc.item.id}
              item={sc.item}
              referenced={sc.referenced}
              projectSharedFallback={layout.dataFrame.projectSharedFallback}
              usedBy={topo.infraUsedBy.get(sc.item.id)}
              isMainDb={sc.isMainDb}
              locked={topo.isolatableDbIds.has(sc.item.id) && (branchIso.state === 'done' || previewIso)}
              lockPending={previewIso}
            />
          ))}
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
  );
  };

  const activeReplicaServices = profileIds.filter((pid) => (replicaSets[pid]?.members.length ?? 0) > 0).length;

  return (
    <>
      <StageChrome
        props={props}
        badgeText={`${profileIds.length} 容器 · 全景有向架构${
          activeReplicaServices > 0 ? `（${activeReplicaServices} 服务分流中）` : ''
        }`}
        toolbarExtras={zoomControls}
        footerHint={
          selected && profileIds.includes(selected)
            ? `已聚焦服务 ${selected}（上下游流向已高亮，并已联动切换下方「单服务精细操控」面板；再次点击节点可取消高亮）。`
            : '全景有向流向图：外框即一套独立业务集群，总线汇聚数据流向；点击任意节点追流上下游并同步下方单服务操控栏，点击集群右上角「压缩」可局部收起次要容器组。'
        }
      >
        {isPhoneFlow ? renderPhoneDirectedFlow() : renderDirectedCanvas(inlineBox.ref, false)}
      </StageChrome>

      {fullscreen ? (
        <FullscreenStageModal
          title={`全景有向运行架构图 · ${topo.entryHost}`}
          toolbar={zoomControls ?? <span />}
          onClose={() => {
            setPan({ x: 0, y: 0 });
            setFullscreen(false);
          }}
        >
          {renderDirectedCanvas(modalBox.ref, true)}
        </FullscreenStageModal>
      ) : null}
    </>
  );
}

/* ============================================================================
 * 5. 项目级整组复制集视图（保持整组分流与底部数据底座能力）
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
  ): {
    ok: number;
    boot: number;
    bad: number;
    missing: number;
    weightPct: number;
    rawWeight: number;
    weightPending: boolean;
  } => {
    let ok = 0;
    let boot = 0;
    let bad = 0;
    let missing = 0;
    let pct = 0;
    let pctN = 0;
    let rawSum = 0;
    let rawN = 0;
    let weightPending = false;
    for (const pid of profileIds) {
      const m = groups[k]?.[pid];
      if (!m) {
        missing += 1;
        continue;
      }
      const mwAll = resolvePendingWeight(draftSteps, pid, m.id, m.weight);
      rawSum += mwAll.weight;
      rawN += 1;
      if (mwAll.pending) weightPending = true;
      if (m.status === 'running' && m.reachable !== false) ok += 1;
      else if (m.status === 'provisioning') boot += 1;
      else bad += 1;
      const rs = replicaSets[pid];
      if (rs && m.status === 'running') {
        const pw = resolvePendingWeight(draftSteps, pid, 'primary', rs.primaryWeight);
        if (pw.pending || mwAll.pending) weightPending = true;
        const tw =
          pw.weight +
          rs.members
            .filter((x) => x.status === 'running')
            .reduce((s, x) => s + resolvePendingWeight(draftSteps, pid, x.id, x.weight).weight, 0);
        if (tw > 0) {
          pct += (mwAll.weight / tw) * 100;
          pctN += 1;
        }
      }
    }
    return {
      ok,
      boot,
      bad,
      missing,
      weightPct: pctN ? Math.round(pct / pctN) : 0,
      rawWeight: rawN ? Math.round(rawSum / rawN) : 100,
      weightPending,
    };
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

  return (
    <StageChrome
      props={props}
      badgeText={`项目整组 (${profileIds.length} 容器)${groupCount > 0 ? ` · 整组副本 x${groupCount}` : ''}${
        uneven ? ' · 各容器副本数不齐' : ''
      }`}
      footerHint="项目级模式：以整套项目为单位同步新增或下线全部容器的副本并统一调整分流占比。"
    >
      <div data-testid="runtime-project-stage" className="flex flex-col gap-3 p-3.5 sm:p-4">
        <div className="rounded-[0.75rem] border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] p-3.5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 rounded-[0.75rem] border-[1.5px] border-[hsl(var(--hairline-strong))] bg-background px-3 py-2 shadow-[var(--shadow-chip)]">
              <span
                className="inline-flex h-[1.5rem] min-w-[2rem] items-center justify-center rounded-[0.375rem] px-1.5 text-xs font-extrabold"
                style={{ background: tone('--badge-gw'), color: 'hsl(var(--badge-ink))' }}
              >
                GW
              </span>
              <div>
                <div className="font-mono text-xs font-bold leading-tight text-foreground">{topo.entryHost}</div>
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
              <Button type="button" size="sm" variant="default" onClick={addGroup}>
                <Plus />
                新增整组副本
              </Button>
            </div>
          </div>

          <div className="grid gap-2.5">
            <div className="rounded-[0.75rem] border-[1.5px] border-[hsl(var(--hairline-strong))] bg-background px-3.5 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2">
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{
                      background:
                        primaryFailedCount > 0
                          ? 'hsl(var(--bad))'
                          : primaryStartingCount > 0
                            ? 'hsl(var(--warn))'
                            : primaryOnlineCount > 0
                              ? 'hsl(var(--ok))'
                              : 'hsl(var(--muted-foreground))',
                    }}
                  />
                  <b className="text-sm text-foreground">主实例整组（{profileIds.length} 容器）</b>
                  {branchIso.state === 'done' ? (
                    <span className="rounded bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 text-xs text-muted-foreground">
                      共享主库
                    </span>
                  ) : null}
                </div>
                <span className="text-xs text-muted-foreground">
                  {primaryOnlineCount}/{profileIds.length} 运行中
                  {primaryFailedCount > 0 ? ` · ${primaryFailedCount} 异常` : ''}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {profileIds.map((pid) => {
                  const role = topo.nodeById.get(pid)?.role ?? 'api';
                  return (
                    <span
                      key={pid}
                      className="inline-flex items-center gap-1 rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2 py-0.5 font-mono text-xs"
                    >
                      <span className="font-sans text-xs font-bold" style={{ color: tone(ROLE_TOKEN[role]) }}>
                        {ROLE_BADGE[role]}
                      </span>
                      {pid}
                    </span>
                  );
                })}
              </div>
            </div>

            {groups.map((_, k) => {
              const st = groupStatus(k);
              return (
                <div
                  key={`grp-${k}`}
                  className="rounded-[0.75rem] border-[1.5px] border-info/50 bg-background px-3.5 py-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-foreground">整组副本 #{k + 1}</span>
                      <span className="text-muted-foreground">
                        {st.ok} 在线{st.boot ? ` · ${st.boot} 启动中` : ''}
                        {st.bad ? ` · ${st.bad} 异常` : ''}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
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
                            setWeightFor(k);
                            setWeightDraft(String(st.rawWeight));
                          }}
                          className={`rounded border px-2 py-0.5 font-mono font-semibold ${
                            st.weightPending
                              ? 'border-warn/65 bg-warn-soft text-[hsl(var(--warn-ink))]'
                              : 'border-info/50 bg-info-soft text-info'
                          }`}
                        >
                          约 {st.weightPct}%
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={`下线整组副本 ${k + 1}`}
                        onClick={() => removeGroup(k)}
                        className="inline-flex h-6 w-6 items-center justify-center rounded border border-[hsl(var(--hairline))] text-muted-foreground hover:text-destructive"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}

            {ghostGroupActions.map((ga, idx) => (
              <div
                key={ga.key}
                className="flex items-center justify-between rounded-[0.75rem] border-[1.5px] border-dashed border-warn/65 bg-warn-soft/45 px-3.5 py-2 text-xs text-[hsl(var(--warn-ink))]"
              >
                <span className="font-semibold">整组副本草稿 #{idx + 1} · 待保存</span>
                <button
                  type="button"
                  aria-label="撤销整组副本草稿"
                  onClick={() => onRemoveAction(ga.key)}
                  className="inline-flex h-6 w-6 items-center justify-center rounded border border-warn/60 bg-background hover:text-destructive"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>

        <div className="grid gap-3 lg:grid-cols-[minmax(0,1.5fr)_minmax(15rem,0.85fr)]">
          <div className="rounded-[0.75rem] border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] p-3">
            <div className="mb-2 flex items-center justify-between text-xs">
              <span className="font-bold text-foreground">
                {hasExplicitRefs
                  ? `共享基础设施 · 已引用 ${topo.referencedInfra.length}`
                  : projectSharedFallback
                    ? `共享基础设施 · 项目共享 ${topo.unreferencedInfra.length}`
                    : '共享基础设施'}
              </span>
              {hiddenCount > 0 ? (
                <button
                  type="button"
                  onClick={() => setExpandUnref((v) => !v)}
                  className="rounded border border-[hsl(var(--hairline-strong))] bg-background px-2 py-0.5 text-xs"
                >
                  {expandUnref ? `收起 (${hiddenCount})` : `+${hiddenCount} 更多`}
                </button>
              ) : null}
            </div>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,12rem),1fr))] gap-2">
              {shownInfra.map((inf) => (
                <InfraStoreCard
                  key={inf.id}
                  item={inf}
                  referenced={topo.referencedInfra.some((r) => r.id === inf.id)}
                  projectSharedFallback={projectSharedFallback}
                  usedBy={topo.infraUsedBy.get(inf.id)}
                  isMainDb={inf.id === topo.mainDbId}
                  locked={topo.isolatableDbIds.has(inf.id) && (branchIso.state === 'done' || previewIso)}
                  lockPending={previewIso}
                />
              ))}
            </div>
          </div>
          <div className="rounded-[0.75rem] border border-dashed border-ok/55 bg-ok-soft/20 p-3">
            <div className="mb-2 text-xs font-bold text-foreground">统一战线数据库隔离</div>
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
