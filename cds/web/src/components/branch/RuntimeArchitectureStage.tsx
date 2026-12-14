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
      const title =
        site.kind === 'main'
          ? entryHost !== '预览入口未就绪'
            ? `主站 · ${entryHost}`
            : '主域名业务集群'
          : `子站 · ${site.subdomain}`;
      const subtitle =
        site.kind === 'main'
          ? site.shellSource === 'convention'
            ? '壳按名兜底 / · 前缀分流'
            : '壳承接 / · 前缀与专属服务'
          : '独立子域业务整体';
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
      return { id: pid, routeLabel: sub ? `子域 ${sub}` : '异步任务 · 不对外' };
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
      return { id: pid, routeLabel: sub ? `子域 ${sub}` : '内网 · 跨服务调用' };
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

const ARCH_GEO = {
  outerMarginX: 24, // 左侧预留 24 单位外侧总线走线走廊（x=11 处走跨层汇聚竖干线，绝不碰任何框）
  outerTop: 14,
  outerBottom: 16,
  entryW: 316,
  entryH: 52,
  entryGapY: 36,
  cardW: 244, // 24 字符长服务名（如 imp-worker-product-batch）单行完整可读零截断
  cardBaseH: 52,
  replicaRowH: 29,
  cardGapX: 20, // 双列中间留足 20 单位中央走线巷道（xAlley = frame.cx）
  cardGapY: 16, // 行间留足 16 单位水平走线通道，供同行有高副本卡时的侧向绕行
  tierBusGapY: 32,
  framePadX: 16,
  frameHeaderH: 34,
  framePadB: 18, // 框底留足 18 单位供底排同框回边绕行
  frameGapX: 22,
  bandGapY: 36,
  dataBusGapY: 46,
  storeCardW: 196,
  storeCardH: 76,
  storeGap: 12,
  isoZoneMinW: 256,
} as const;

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

  const cardH = (pid: string): number => G.cardBaseH + Math.max(0, extraRowsOf(pid)) * G.replicaRowH;

  // 第一步：先在局部坐标系 (0,0) 计算每个集群框的内部卡片摆放与框宽高
  interface PreparedCluster {
    cluster: ArchitectureCluster;
    w: number;
    h: number;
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

  const prepareCluster = (c: ArchitectureCluster): PreparedCluster => {
    const collapsible = c.allServiceIds.length >= 3;
    const collapsed = collapsible && collapsedSet.has(c.id);
    if (collapsed) {
      const w = G.cardW + G.framePadX * 2;
      const h = G.frameHeaderH + 46 + G.framePadB;
      return {
        cluster: c,
        w,
        h,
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
      const innerW = maxCols * G.cardW + (maxCols - 1) * G.cardGapX;
      const w = innerW + G.framePadX * 2;
      let cy = G.frameHeaderH;
      const localCards: PreparedCluster['localCards'] = [];
      let rowCounter = 0;

      if (s.shell) {
        const sh = cardH(s.shell);
        localCards.push({
          pid: s.shell,
          lx: (w - G.cardW) / 2,
          ly: cy,
          w: G.cardW,
          h: sh,
          routeTag: s.kind === 'main' ? (s.shellInferred ? '壳 · 兜底 /' : '壳 · 承接 /') : `子域 ${s.subdomain ?? ''}`,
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
          if (i > 0) cy += 22; // 第二排起预留中央走廊分叉横槽 + 前缀胶囊空间
          const rowW = slice.length * G.cardW + (slice.length - 1) * G.cardGapX;
          const startX = (w - rowW) / 2;
          let rowMaxH = 0;
          slice.forEach((m, j) => {
            const mh = cardH(m.id);
            rowMaxH = Math.max(rowMaxH, mh);
            const pfx = m.prefixes.slice(0, 2).join(' ') + (m.prefixes.length > 2 ? ` +${m.prefixes.length - 2}` : '');
            localCards.push({
              pid: m.id,
              lx: startX + j * (G.cardW + G.cardGapX),
              ly: cy,
              w: G.cardW,
              h: mh,
              routeTag: pfx || '/',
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
          const rowW = slice.length * G.cardW + (slice.length - 1) * G.cardGapX;
          const startX = (w - rowW) / 2;
          let rowMaxH = 0;
          slice.forEach((a, j) => {
            const ah = cardH(a.id);
            rowMaxH = Math.max(rowMaxH, ah);
            localCards.push({
              pid: a.id,
              lx: startX + j * (G.cardW + G.cardGapX),
              ly: cy,
              w: G.cardW,
              h: ah,
              routeTag: `专属内网 · 由 ${a.calledBy.join('/')} 调用`,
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
    // 当同层左侧已有 2 列宽的主站框时，独立子域组若 <= 3 项采用紧凑单列纵排，使总画布宽度锁在 3 列以内（1440 屏 100% 原生清晰度！）
    const preferSingleColSidecar =
      c.kind === 'subsite-grid' &&
      c.items.length <= 3 &&
      topo.clusters.some((other) => other.kind === 'composite-site' && (other.site?.members.length ?? 0) >= 2);
    const cols = !preferSingleColSidecar && c.items.length >= 2 ? 2 : 1;
    const innerW = cols * G.cardW + (cols - 1) * G.cardGapX;
    const w = innerW + G.framePadX * 2;
    let cy = G.frameHeaderH;
    const localCards: PreparedCluster['localCards'] = [];
    let rowCounter = 0;

    for (let i = 0; i < c.items.length; i += cols) {
      const slice = c.items.slice(i, i + cols);
      if (i > 0) cy += G.cardGapY;
      const rowW = slice.length * G.cardW + (slice.length - 1) * G.cardGapX;
      const startX = (w - rowW) / 2;
      let rowMaxH = 0;
      slice.forEach((item, j) => {
        const ih = cardH(item.id);
        rowMaxH = Math.max(rowMaxH, ih);
        localCards.push({
          pid: item.id,
          lx: startX + j * (G.cardW + G.cardGapX),
          ly: cy,
          w: G.cardW,
          h: ih,
          routeTag: item.routeLabel,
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

  const availUnits = options.availWidthUnits && options.availWidthUnits > 0 ? options.availWidthUnits : 960;
  const maxFramesPerRow = availUnits < 820 ? 1 : 2;

  // 将同一层的集群框按可用宽度排成 1 或 2 列（窄分屏自动单列纵排，保持 100% 原生清晰字号，不强缩到 75%）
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
  const minLeftDataW =
    shownInfra.length === 0 ? 260 : storeCols * G.storeCardW + (storeCols - 1) * G.storeGap + 32;
  const minDataFrameW = stackDataVertical
    ? Math.max(minLeftDataW, G.isoZoneMinW + 32)
    : minLeftDataW + 16 + G.isoZoneMinW + 32;

  const rowTotalW = (row: PreparedCluster[]): number =>
    row.reduce((s, p) => s + p.w, 0) + Math.max(0, row.length - 1) * G.frameGapX;

  const allocatedLinks = allocateEntryLinks(topo, entries, options.previewUrl, collapsedSet);
  const unclaimedGwCount = allocatedLinks.unclaimedGwEntries.length;
  const desiredEntryW = unclaimedGwCount > 1 ? 472 : 360;
  const maxClustersW = Math.max(
    Math.min(desiredEntryW, availUnits - G.outerMarginX * 2),
    minDataFrameW,
    ...band1Rows.map(rowTotalW),
    ...band2Rows.map(rowTotalW),
  );
  const canvasW = maxClustersW + G.outerMarginX * 2;
  const actualEntryW = Math.min(maxClustersW, desiredEntryW);
  const stackGwEntriesBelow = unclaimedGwCount > 0 && actualEntryW < 432;
  const gwEntryRows = unclaimedGwCount > 0 ? Math.ceil(unclaimedGwCount / 2) : 0;
  const dynamicEntryH = stackGwEntriesBelow
    ? G.entryH + gwEntryRows * 28 + 4
    : G.entryH + Math.max(0, gwEntryRows - 1) * 28;

  const entryBox = makeRect((canvasW - actualEntryW) / 2, G.outerTop, actualEntryW, dynamicEntryH);

  const clusterFrames: ClusterFrameLayout[] = [];
  const serviceCards = new Map<string, ServiceCardLayout>();
  const preparedById = new Map<string, { prep: PreparedCluster; frame: ClusterFrameLayout; bandRowGlobalIdx: number }>();

  let cursorY = entryBox.bottom + (band1Rows.length > 0 ? G.entryGapY : 20);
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
        const collapsedRect = p.collapsed
          ? makeRect(fx + G.framePadX, cursorY + G.frameHeaderH, G.cardW, 46)
          : undefined;
        const singleClusterLink = allocatedLinks.clusterEntryLink.get(p.cluster.id);
        const frame: ClusterFrameLayout = {
          id: p.cluster.id,
          kind: p.cluster.kind,
          band: p.cluster.band,
          rect,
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
  const isoW = stackDataVertical ? dataFrameW - 28 : Math.max(G.isoZoneMinW, Math.round(dataFrameW * 0.34));
  const leftZoneW = stackDataVertical ? dataFrameW - 28 : dataFrameW - isoW - 28;

  const availStoreInnerW = stackDataVertical ? leftZoneW : leftZoneW - 24;
  const actualStoreCols = Math.max(1, Math.floor((availStoreInnerW + G.storeGap) / (G.storeCardW + G.storeGap)));
  const storeCards: StoreCardLayout[] = [];
  const storeStartY = dataFrameTop + 42;
  let storeBottom = storeStartY + 56;

  if (shownInfra.length > 0) {
    for (let i = 0; i < shownInfra.length; i += actualStoreCols) {
      const slice = shownInfra.slice(i, i + actualStoreCols);
      const rowIdx = Math.floor(i / actualStoreCols);
      const ry = storeStartY + rowIdx * (G.storeCardH + 16);
      const rw = slice.length * G.storeCardW + (slice.length - 1) * G.storeGap;
      const sx = dataFrameX + 14 + Math.max(0, (availStoreInnerW - rw) / 2);
      slice.forEach((inf, j) => {
        const rect = makeRect(sx + j * (G.storeCardW + G.storeGap), ry, G.storeCardW, G.storeCardH);
        storeCards.push({
          item: inf,
          rect,
          referenced: topo.referencedInfra.some((r) => r.id === inf.id),
          isMainDb: inf.id === topo.mainDbId,
        });
        storeBottom = Math.max(storeBottom, rect.bottom);
      });
    }
  }

  const minIsoH = Math.max(92, 82 + (options.isoExtraHeight ?? 0));
  const isoZoneY = stackDataVertical ? storeBottom + 38 : dataFrameTop + 32;
  const dataInnerBottom = stackDataVertical
    ? isoZoneY + minIsoH
    : Math.max(storeBottom, dataFrameTop + 34 + minIsoH);
  const dataFrameH = dataInnerBottom - dataFrameTop + 14;
  const dataFrameRect = makeRect(dataFrameX, dataFrameTop, dataFrameW, dataFrameH);
  const isoZoneRect = makeRect(
    stackDataVertical ? dataFrameX + 14 : dataFrameRect.right - isoW - 14,
    isoZoneY,
    isoW,
    stackDataVertical ? minIsoH : dataFrameH - 46,
  );

  const leftTitle = hasExplicitRefs
    ? `共享基础设施 · 已引用 ${topo.referencedInfra.length}`
    : projectSharedFallback
      ? `共享基础设施 · 项目共享 ${topo.unreferencedInfra.length}`
      : '共享基础设施';

  const dataFrame: DataFrameLayout = {
    rect: dataFrameRect,
    leftZoneW,
    leftTitle,
    leftNote: hasExplicitRefs ? '同项目所有分支共用实例' : projectSharedFallback ? '项目公共环境变量共享' : undefined,
    projectSharedFallback,
    hiddenUnrefCount,
    storeCards,
    isoZoneRect,
  };

  /* ── 第三步：生成 100% 走通道槽、零穿卡的正交圆角汇聚总线 ── */
  const buses: DirectedBusPath[] = [];
  const junctions: BusJunction[] = [];
  const pills: BusPillLabel[] = [];

  // 3A. 网关入口分发 T 型主干线（仅在首排公网集群上方水平走廊分发）
  const publicFirstRowFrames = (bandRowYBounds[0]?.frames ?? []).filter((f) => {
    const p = preparedById.get(f.id);
    return p?.prep.cluster.isPublicEntry;
  });

  if (publicFirstRowFrames.length > 0) {
    const yEntryBus = entryBox.bottom + Math.round(G.entryGapY / 2);
    const allTouch = [
      'entry',
      ...publicFirstRowFrames.flatMap((f) => {
        const p = preparedById.get(f.id)!;
        return p.prep.entryLandsOnShell ? [p.prep.entryTargetId] : f.allServiceIds;
      }),
    ];

    const dropTargets = publicFirstRowFrames.map((f) => {
      const p = preparedById.get(f.id)!;
      if (p.prep.entryLandsOnShell) {
        const shellCard = serviceCards.get(p.prep.entryTargetId);
        if (shellCard) {
          return {
            x: shellCard.rect.cx,
            y: shellCard.rect.y,
            endpoints: ['entry', shellCard.pid],
            touch: ['entry', shellCard.pid],
            inferred: Boolean(p.prep.cluster.site?.shellInferred),
          };
        }
      }
      return {
        x: f.rect.cx,
        y: f.rect.y,
        endpoints: ['entry', f.id],
        touch: ['entry', ...f.allServiceIds],
        inferred: false,
      };
    });

    // 网关主干竖杆 + 水平分发横梁
    const xs = [entryBox.cx, ...dropTargets.map((t) => t.x)];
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
      animated: true,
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
        animated: true,
        markerEnd: 'arrow-neutral',
        touchNodes: t.touch,
        tooltip: '公网域名与路由分发',
        segments: drop.segments,
      });
      if (dropTargets.length > 1) {
        junctions.push({ x: t.x, y: yEntryBus, kind: 'entry', touchNodes: t.touch });
      }
    });

    // 若第二排及以下仍有公网集群（例如窄屏单列纵排或 3+ 公网站点集群），沿左侧 17 单位外走廊接入其顶边走廊
    for (let rIdx = 1; rIdx < bandRowYBounds.length; rIdx += 1) {
      const pubFrames = bandRowYBounds[rIdx].frames.filter((f) => preparedById.get(f.id)?.prep.cluster.isPublicEntry);
      if (pubFrames.length === 0) continue;
      const rowCorridorY = Math.round((bandRowYBounds[rIdx - 1].bottom + bandRowYBounds[rIdx].top) / 2);
      const entryOuterX = 17;
      for (const f of pubFrames) {
        const p = preparedById.get(f.id)!;
        const shellCard = p.prep.entryLandsOnShell ? serviceCards.get(p.prep.entryTargetId) : undefined;
        const tx = shellCard ? shellCard.rect.cx : f.rect.cx;
        const ty = shellCard ? shellCard.rect.y : f.rect.y;
        const ep = shellCard ? ['entry', shellCard.pid] : ['entry', f.id];
        const touch = shellCard ? ['entry', shellCard.pid] : ['entry', ...f.allServiceIds];
        const sideDrop = buildOrthoPath(
          [
            [minX, yEntryBus],
            [entryOuterX, yEntryBus],
            [entryOuterX, rowCorridorY],
            [tx, rowCorridorY],
            [tx, ty],
          ],
          ep,
        );
        buses.push({
          key: `entry-lower-${f.id}`,
          kind: 'entry',
          d: sideDrop.d,
          dashed: Boolean(p.prep.cluster.site?.shellInferred),
          animated: true,
          markerEnd: 'arrow-neutral',
          touchNodes: touch,
          tooltip: '公网域名与路由分发',
          segments: sideDrop.segments,
        });
      }
    }
  }

  // 3B. 各复合业务集群框内：前缀分流树（第一排直落，第二排起走双列中央 20 单位走廊，零穿卡！）
  for (const { prep, frame } of preparedById.values()) {
    if (frame.collapsed) continue;

    if (prep.prefixSpec) {
      const shellCard = serviceCards.get(prep.prefixSpec.shellId);
      if (shellCard) {
        const firstMemberRow = prep.prefixSpec.rows[0] ?? [];
        const firstRowTop = Math.min(...firstMemberRow.map((m) => serviceCards.get(m.pid)?.rect.y ?? shellCard.rect.bottom + 32));
        const yPrefixBus = Math.round((shellCard.rect.bottom + firstRowTop) / 2);
        const allMemberIds = prep.prefixSpec.rows.flatMap((r) => r.map((m) => m.pid));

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

        // 第一排前缀服务直落
        for (const m of firstMemberRow) {
          const mc = serviceCards.get(m.pid);
          if (!mc) continue;
          const drop = buildOrthoPath(
            [
              [mc.rect.cx, yPrefixBus],
              [mc.rect.cx, mc.rect.y],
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
          const shortPfx = m.prefixes[0] ? (m.prefixes.length > 1 ? `${m.prefixes[0]} +${m.prefixes.length - 1}` : m.prefixes[0]) : '/';
          pills.push({
            key: `pill-pfx-${m.pid}`,
            x: mc.rect.cx,
            y: mc.rect.y - 8,
            text: shortPfx.length > 14 ? `${shortPfx.slice(0, 13)}…` : shortPfx,
            tone: m.viaConvention ? 'warn' : 'neutral',
            touchNodes: [shellCard.pid, m.pid],
          });
        }

        // 第二排及更深排：严格走双列中间 20 单位无卡走廊 frame.rect.cx 下潜，再在目标行上方间隙分叉
        if (prep.prefixSpec.rows.length > 1) {
          const alleyX = frame.rect.cx;
          for (let rIdx = 1; rIdx < prep.prefixSpec.rows.length; rIdx += 1) {
            const row = prep.prefixSpec.rows[rIdx];
            const rowTop = Math.min(...row.map((m) => serviceCards.get(m.pid)!.rect.y));
            const yRowRail = rowTop - 13;
            for (const m of row) {
              const mc = serviceCards.get(m.pid)!;
              const branch = buildOrthoPath(
                [
                  [alleyX, yPrefixBus],
                  [alleyX, yRowRail],
                  [mc.rect.cx, yRowRail],
                  [mc.rect.cx, mc.rect.y],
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
              const shortPfx = m.prefixes[0] ? (m.prefixes.length > 1 ? `${m.prefixes[0]} +${m.prefixes.length - 1}` : m.prefixes[0]) : '/';
              pills.push({
                key: `pill-pfx-${m.pid}`,
                x: mc.rect.cx,
                y: mc.rect.y - 7,
                text: shortPfx.length > 14 ? `${shortPfx.slice(0, 13)}…` : shortPfx,
                tone: m.viaConvention ? 'warn' : 'neutral',
                touchNodes: [shellCard.pid, m.pid],
              });
            }
          }
        }
      }
    }
  }

  // 3C. 集群内全部服务调用线（含多行专属内网链、网格集群互调、同排互调、环路回边，逐行感知空槽零穿卡）与跨集群调用线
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

      const pts: Array<[number, number]> =
        toCard.rowIdx === fromCard.rowIdx + 1 && toCard.rowMinTop - fromCard.rowMaxBottom >= 12
          ? (() => {
              const yMid = Math.round((fromCard.rowMaxBottom + toCard.rowMinTop) / 2);
              return [
                [fromCard.rect.cx, fromCard.rect.bottom],
                [fromCard.rect.cx, yMid],
                [toCard.rect.cx, yMid],
                [toCard.rect.cx, toCard.rect.y],
              ];
            })()
          : (() => {
              const gx = cFrom.rect.right - 6;
              const yOut = fromCard.rowMaxBottom + 6;
              const yIn = toCard.rowMinTop - 6;
              return [
                [fromCard.rect.cx, fromCard.rect.bottom],
                [fromCard.rect.cx, yOut],
                [gx, yOut],
                [gx, yIn],
                [toCard.rect.cx, yIn],
                [toCard.rect.cx, toCard.rect.y],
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
    // 两端独立按各自展开/压缩状态决定汇聚粒度：展开端保留具体服务 ID，压缩端收敛到集群 ID，并聚合全部代表节点以便高亮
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

    // 确定源整行下方走廊（基于整排最大高度而非单框高度）与目标整行上方走廊；跨行或上行一律走右侧 11 单位外走廊
    const fromRowIdx = fromMeta.bandRowGlobalIdx;
    const toRowIdx = toMeta.bandRowGlobalIdx;
    const exitCorridorY =
      bandRowYBounds[fromRowIdx] && bandRowYBounds[fromRowIdx + 1]
        ? Math.round((bandRowYBounds[fromRowIdx].bottom + bandRowYBounds[fromRowIdx + 1].top) / 2)
        : (bandRowYBounds[fromRowIdx]?.bottom ?? cFrom.rect.bottom) + 9;
    const enterCorridorY =
      toRowIdx > 0 && bandRowYBounds[toRowIdx - 1]
        ? Math.round((bandRowYBounds[toRowIdx - 1].bottom + bandRowYBounds[toRowIdx].top) / 2)
        : bandRowYBounds[0]
          ? bandRowYBounds[0].top - 9
          : exitCorridorY;

    const exitPts: Array<[number, number]> = (() => {
      if (!fromCard || cFrom.collapsed) {
        return [
          [cFrom.rect.cx, cFrom.rect.bottom],
          [cFrom.rect.cx, exitCorridorY],
        ];
      }
      if (fromCard.isBottomRowInCluster) {
        return [
          [fromCard.rect.cx, fromCard.rect.bottom],
          [fromCard.rect.cx, exitCorridorY],
        ];
      }
      const gx = cFrom.rect.right - 6;
      const ySafe = fromCard.rowMaxBottom + 6;
      return [
        [fromCard.rect.cx, fromCard.rect.bottom],
        [fromCard.rect.cx, ySafe],
        [gx, ySafe],
        [gx, exitCorridorY],
      ];
    })();

    const bridgePts: Array<[number, number]> =
      Math.abs(exitCorridorY - enterCorridorY) > 2
        ? [
            [canvasW - 11, exitCorridorY],
            [canvasW - 11, enterCorridorY],
          ]
        : [];

    const enterPts: Array<[number, number]> = (() => {
      if (!toCard || cTo.collapsed) {
        return [
          [cTo.rect.cx, enterCorridorY],
          [cTo.rect.cx, cTo.rect.y],
        ];
      }
      if (toRowIdx > fromRowIdx && toCard.rowIdx === 0) {
        return [
          [toCard.rect.cx, enterCorridorY],
          [toCard.rect.cx, toCard.rect.y],
        ];
      }
      const gx = cTo.rect.x + 6;
      return [
        [gx, enterCorridorY],
        [gx, toCard.rect.y - 6],
        [toCard.rect.cx, toCard.rect.y - 6],
        [toCard.rect.cx, toCard.rect.y],
      ];
    })();

    const endpoints = [
      fromCard && !cFrom.collapsed ? se.from : cFrom.id,
      toCard && !cTo.collapsed ? se.to : cTo.id,
      ...(cFrom.collapsedRect ? [`collapsed:${cFrom.id}`] : []),
      ...(cTo.collapsedRect ? [`collapsed:${cTo.id}`] : []),
    ];
    const cp = buildOrthoPath([...exitPts, ...bridgePts, ...enterPts], endpoints);
    const crossBus: DirectedBusPath = {
      key: `cross-call-${pairKey}`,
      kind: 'call',
      d: cp.d,
      markerEnd: 'arrow-call',
      touchNodes: [se.from, se.to],
      tooltip: nextCallDesc,
      segments: cp.segments,
    };
    buses.push(crossBus);
    crossBusByPairKey.set(pairKey, crossBus);
  }

  // 3D. 底部数据底座汇聚总线（各集群汇聚为一根数据主干 -> 落入共享存储区全行，隔离态分流出一根动态隔离主干 -> 落入隔离沙箱！）
  const yDataBus = servicesBottomY + 21;
  const lastRowIdx = bandRowYBounds.length - 1;

  // 哪些集群需要向数据汇聚总线投递读写连接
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
    const allInfraTouch = [
      ...allDbServiceTouch,
      ...storeCards.filter((s) => s.referenced || projectSharedFallback).map((s) => `infra:${s.item.id}`),
    ];

    const feederXPoints: number[] = [];
    const outerLeftSpineX = 11; // 位于 outerMarginX (24) 左侧的纯净无框纵向走线槽

    for (const cf of dbAccessingClusters) {
      const meta = preparedById.get(cf.id)!;
      const clusterDbServices = hasExplicitRefs
        ? cf.allServiceIds.filter((pid) => topo.infraEdges.some((e) => e.from === pid))
        : cf.allServiceIds;

      if (meta.bandRowGlobalIdx === lastRowIdx) {
        // 最底排集群：直接从框底中心垂直落入数据汇聚总线（20 单位纯空白通道）
        const fp = buildOrthoPath(
          [
            [cf.rect.cx, cf.rect.bottom],
            [cf.rect.cx, yDataBus],
          ],
          [cf.id],
        );
        buses.push({
          key: `data-feeder-${cf.id}`,
          kind: 'data',
          d: fp.d,
          dashed: projectSharedFallback,
          touchNodes: clusterDbServices,
          tooltip: `${cf.title} → 数据访问汇聚总线`,
          segments: fp.segments,
        });
        feederXPoints.push(cf.rect.cx);
        junctions.push({ x: cf.rect.cx, y: yDataBus, kind: 'data', touchNodes: clusterDbServices });
      } else {
        // 上排集群（下方还有 Band 2 集群）：落入层间水平空槽后走画布左侧 11 单位外走廊直达 yDataBus，绝不穿越 Band 2！
        const interY = Math.round(
          (bandRowYBounds[meta.bandRowGlobalIdx].bottom + bandRowYBounds[meta.bandRowGlobalIdx + 1].top) / 2,
        );
        const fp = buildOrthoPath(
          [
            [cf.rect.cx, cf.rect.bottom],
            [cf.rect.cx, interY],
            [outerLeftSpineX, interY],
            [outerLeftSpineX, yDataBus],
          ],
          [cf.id],
        );
        buses.push({
          key: `data-feeder-${cf.id}`,
          kind: 'data',
          d: fp.d,
          dashed: projectSharedFallback,
          touchNodes: clusterDbServices,
          tooltip: `${cf.title} → 数据访问汇聚总线`,
          segments: fp.segments,
        });
        feederXPoints.push(outerLeftSpineX);
        junctions.push({ x: outerLeftSpineX, y: yDataBus, kind: 'data', touchNodes: clusterDbServices });
      }
    }

    const allActiveStores = storeCards.filter((sc) => sc.referenced || projectSharedFallback);
    const activeRow0Stores = allActiveStores.filter((sc) => sc.rect.y === storeStartY);
    const activeLowerStores = allActiveStores.filter((sc) => sc.rect.y > storeStartY);
    const storeTrunkX =
      activeRow0Stores.length > 0
        ? Math.round(
            (activeRow0Stores[0].rect.cx + activeRow0Stores[activeRow0Stores.length - 1].rect.cx) / 2,
          )
        : dataFrameRect.x + Math.round(leftZoneW / 2);

    const isoTargetX = stackDataVertical ? dataFrameRect.right - 7 : isoZoneRect.cx;
    const railXPoints = [...feederXPoints];
    if (allActiveStores.length > 0) railXPoints.push(storeTrunkX);
    if (hasIsoFlow) railXPoints.push(isoTargetX);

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
    }

    // 从数据汇聚主干穿入共享基础设施区（首排直落，第二排起贴数据框左侧 6 单位无卡内走廊进入行间隙，全行引用存储零遗漏）
    if (allActiveStores.length > 0) {
      const yStoreRail = dataFrameTop + 32;
      const storeLeftGutterX = dataFrameRect.x + 6;
      const storeInlet = buildOrthoPath(
        [
          [storeTrunkX, yDataBus],
          [storeTrunkX, yStoreRail],
        ],
        [],
      );
      buses.push({
        key: 'data-store-inlet',
        kind: 'data',
        d: storeInlet.d,
        dashed: projectSharedFallback,
        touchNodes: allInfraTouch,
        segments: storeInlet.segments,
      });
      junctions.push({ x: storeTrunkX, y: yDataBus, kind: 'data', touchNodes: allInfraTouch });

      const railTargets = [
        storeTrunkX,
        ...activeRow0Stores.map((s) => s.rect.cx),
        ...(activeLowerStores.length > 0 ? [storeLeftGutterX] : []),
      ];
      const sMinX = Math.min(...railTargets);
      const sMaxX = Math.max(...railTargets);
      if (sMaxX - sMinX > 1) {
        const sRail = buildOrthoPath(
          [
            [sMinX, yStoreRail],
            [sMaxX, yStoreRail],
          ],
          [],
        );
        buses.push({
          key: 'data-store-rail',
          kind: 'data',
          d: sRail.d,
          dashed: projectSharedFallback,
          touchNodes: allInfraTouch,
          segments: sRail.segments,
        });
      }

      for (const sc of activeRow0Stores) {
        const callers = topo.infraUsedBy.get(sc.item.id) ?? allDbServiceTouch;
        const touch = [`infra:${sc.item.id}`, ...callers];
        const drop = buildOrthoPath(
          [
            [sc.rect.cx, yStoreRail],
            [sc.rect.cx, sc.rect.y],
          ],
          [`infra:${sc.item.id}`],
        );
        buses.push({
          key: `data-drop-${sc.item.id}`,
          kind: 'data',
          d: drop.d,
          dashed: projectSharedFallback,
          markerEnd: 'arrow-call',
          touchNodes: touch,
          tooltip:
            topo.infraUsedBy.get(sc.item.id)?.length
              ? `被 ${topo.infraUsedBy.get(sc.item.id)!.join('、')} 读写`
              : `${sc.item.name || sc.item.id}（项目共享存储）`,
          segments: drop.segments,
        });
      }

      for (const sc of activeLowerStores) {
        const callers = topo.infraUsedBy.get(sc.item.id) ?? allDbServiceTouch;
        const touch = [`infra:${sc.item.id}`, ...callers];
        const yRowGap = sc.rect.y - 8;
        const drop = buildOrthoPath(
          [
            [storeLeftGutterX, yStoreRail],
            [storeLeftGutterX, yRowGap],
            [sc.rect.cx, yRowGap],
            [sc.rect.cx, sc.rect.y],
          ],
          [`infra:${sc.item.id}`],
        );
        buses.push({
          key: `data-drop-${sc.item.id}`,
          kind: 'data',
          d: drop.d,
          dashed: projectSharedFallback,
          markerEnd: 'arrow-call',
          touchNodes: touch,
          tooltip:
            topo.infraUsedBy.get(sc.item.id)?.length
              ? `被 ${topo.infraUsedBy.get(sc.item.id)!.join('、')} 读写`
              : `${sc.item.name || sc.item.id}（项目共享存储）`,
          segments: drop.segments,
        });
      }

      pills.push({
        key: 'pill-data-converge',
        x: storeTrunkX,
        y: yDataBus,
        text: hasExplicitRefs
          ? `${allDbServiceTouch.length} 服务汇聚读写`
          : '项目公共变量共享连接',
        tone: 'call',
        touchNodes: allInfraTouch,
      });
    }

    // 隔离态 / 隔离草稿预览态：独立醒目的动态流向总线直指「统一战线数据库隔离」沙箱！
    if (hasIsoFlow) {
      const isoPts: Array<[number, number]> = stackDataVertical
        ? [
            [isoTargetX, yDataBus],
            [isoTargetX, isoZoneRect.y - 6],
            [isoZoneRect.cx, isoZoneRect.y - 6],
            [isoZoneRect.cx, isoZoneRect.y],
          ]
        : [
            [isoZoneRect.cx, yDataBus],
            [isoZoneRect.cx, isoZoneRect.y],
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
      pills.push({
        key: 'pill-iso-flow',
        x: stackDataVertical ? isoZoneRect.cx : isoZoneRect.cx,
        y: stackDataVertical ? isoZoneRect.y - 6 : yDataBus,
        text: isoPreview ? '副本写流 · 待切隔离库' : '副本写流 · 已切隔离库',
        tone: isoPreview ? 'warn' : 'ok',
        touchNodes: allDbServiceTouch,
      });
    }
  }

  const totalHeight = dataFrameRect.bottom + G.outerBottom;

  return {
    width: canvasW,
    height: totalHeight,
    entryBox,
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
      <div className="flex h-[3.25rem] flex-col justify-center gap-1 px-2.5">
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

          <span className="min-w-0 flex-1 truncate text-xs font-bold leading-tight text-foreground" title={node?.name || pid}>
            {node?.name || pid}
          </span>

          {members.length > 0 ? (
            <span
              className="inline-flex h-4 shrink-0 items-center rounded-full bg-info-soft px-1.5 font-mono text-xs font-bold text-info"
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
                className="inline-flex min-w-0 items-center gap-0.5 rounded px-1 font-mono text-xs font-semibold text-[hsl(var(--ok-ink))] underline decoration-ok/50 outline-none transition-colors hover:bg-ok-soft focus-visible:ring-1 focus-visible:ring-primary"
              >
                <span className="truncate">{routeTag || entryLink.name}</span>
                <ExternalLink className="h-2.5 w-2.5 shrink-0" />
              </a>
            ) : routeTag ? (
              <span className="min-w-0 truncate font-mono text-foreground/80" title={routeTag}>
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
              height: toRem(rect.h),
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
            className={`min-w-0 flex-1 truncate pr-5 text-xs font-bold leading-tight ${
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
          <span className={`truncate ${!draftMirror && isBad && (referenced || projectSharedFallback) ? 'font-semibold text-destructive' : ''}`}>
            {subtitle}
          </span>
        </div>
      </div>
      <div
        className="truncate border-t border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2.5 py-1 text-xs text-muted-foreground"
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

      <div className="flex flex-wrap items-center gap-2 border-t border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/55 px-4 py-2 text-xs sm:px-5">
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
    return Math.min(1, availW / naturalW);
  }, [activeBox.width, activeBox.height, naturalW, naturalH, fullscreen]);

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

  const toggleSelect = (id: string) => setSelected((cur) => (cur === id ? null : id));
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
            className="relative shrink-0"
          >
            {/* ── SVG 层：集群整体外框 + 数据底座外框 + 正交圆角汇聚有向总线 ── */}
            <svg
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              className="pointer-events-none absolute inset-0 h-full w-full"
              aria-hidden
            >
              <defs>
                <marker id="archArrNeutral" markerWidth="7" markerHeight="7" refX="5.5" refY="3.5" orient="auto">
                  <path d="M0,0.5 L6.5,3.5 L0,6.5 z" fill="hsl(var(--foreground-muted))" />
                </marker>
                <marker id="archArrCall" markerWidth="7" markerHeight="7" refX="5.5" refY="3.5" orient="auto">
                  <path d="M0,0.5 L6.5,3.5 L0,6.5 z" fill="hsl(var(--graph-call))" />
                </marker>
                <marker id="archArrOk" markerWidth="7" markerHeight="7" refX="5.5" refY="3.5" orient="auto">
                  <path d="M0,0.5 L6.5,3.5 L0,6.5 z" fill="hsl(var(--ok))" />
                </marker>
                <marker id="archArrWarn" markerWidth="7" markerHeight="7" refX="5.5" refY="3.5" orient="auto">
                  <path d="M0,0.5 L6.5,3.5 L0,6.5 z" fill="hsl(var(--warn))" />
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
                    y1={layout.dataFrame.isoZoneRect.y - 30}
                    x2={layout.dataFrame.rect.right - 14}
                    y2={layout.dataFrame.isoZoneRect.y - 30}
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
                return (
                  <g
                    key={b.key}
                    opacity={selected ? (active ? 1 : 0.16) : b.kind === 'data' ? 0.78 : 0.88}
                    data-bus-key={b.key}
                    data-bus-kind={b.kind}
                  >
                    {b.tooltip ? <title>{b.tooltip}</title> : null}
                    <path
                      d={b.d}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={selected && active ? 2.1 : b.kind === 'iso' ? 2 : 1.55}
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
                    r={2.6}
                    fill={fill}
                    opacity={selected ? (active ? 1 : 0.16) : 0.85}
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
                      fontSize="9.5"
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
                height: toRem(layout.entryBox.h),
                opacity: relationOf('entry') === 'dim' ? 0.32 : 1,
                borderColor:
                  relationOf('entry') === 'self'
                    ? 'hsl(var(--primary))'
                    : relationOf('entry') === 'upstream'
                      ? 'hsl(var(--warn))'
                      : 'hsl(var(--hairline-strong))',
              }}
              className={`flex cursor-pointer rounded-[0.75rem] border-[1.5px] bg-background px-3 shadow-[var(--shadow-chip)] transition-[opacity,border-color] ${
                gwEntries.length > 0 && layout.entryBox.w < 432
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
                  <div className="truncate font-mono text-xs font-bold leading-tight text-foreground" title={topo.entryHost}>
                    {topo.entryHost}
                  </div>
                  <div className="truncate text-xs leading-tight text-muted-foreground">
                    公网入口网关 · 域名与前缀总分发
                  </div>
                </div>
              </div>
              {gwEntries.length > 0 ? (
                <div
                  className={`flex flex-wrap items-center gap-1 ${
                    layout.entryBox.w < 432 ? 'justify-start' : 'max-w-[16rem] justify-end'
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
                      className="inline-flex h-6 max-w-[7.25rem] items-center gap-1 rounded border border-ok/50 bg-ok-soft px-1.5 text-xs font-semibold text-[hsl(var(--ok-ink))] hover:border-ok"
                    >
                      <span className="truncate">{e.name}</span>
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
                      left: toRem(cf.rect.x + 12),
                      top: toRem(cf.rect.y + 6),
                      width: toRem(cf.rect.w - 24),
                      height: toRem(24),
                    }}
                    className="flex items-center justify-between gap-1.5 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-xs font-bold text-foreground" title={`${cf.title} · ${cf.subtitle}`}>
                        {cf.title}
                      </span>
                      {cf.rect.w >= 420 ? (
                        <span className="truncate text-xs text-muted-foreground">· {cf.subtitle}</span>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {cf.entryLinks.map((lnk) => (
                        <a
                          key={lnk.url}
                          href={lnk.url}
                          target="_blank"
                          rel="noreferrer"
                          title={`打开该业务入口：${lnk.url}`}
                          className="inline-flex h-5 max-w-[7.5rem] items-center gap-1 rounded border border-ok/50 bg-ok-soft px-1.5 text-xs font-semibold text-[hsl(var(--ok-ink))] hover:border-ok"
                        >
                          <span className="truncate">{lnk.name}</span>
                          <ExternalLink className="h-2.5 w-2.5 shrink-0" />
                        </a>
                      ))}
                      {cf.collapsible ? (
                        <button
                          type="button"
                          data-testid={`toggle-cluster-${cf.id}`}
                          onClick={() => toggleClusterCollapse(cf.id)}
                          title={cf.collapsed ? '展开该集群内的全部容器节点' : '局部压缩该集群为单枚摘要胶囊'}
                          className="inline-flex h-5 items-center gap-0.5 rounded border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-primary hover:text-foreground"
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
                left: toRem(layout.dataFrame.rect.x + 14),
                top: toRem(layout.dataFrame.rect.y + 6),
                width: toRem(layout.dataFrame.leftZoneW - 8),
                height: toRem(22),
              }}
              className="flex items-center justify-between gap-2 text-xs"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-bold text-foreground">{layout.dataFrame.leftTitle}</span>
                {layout.dataFrame.leftNote ? (
                  <span className="hidden truncate text-xs text-muted-foreground sm:inline">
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
                left: toRem(layout.dataFrame.isoZoneRect.x),
                top: toRem(layout.dataFrame.isoZoneRect.y - 24),
                width: toRem(layout.dataFrame.isoZoneRect.w),
                height: toRem(22),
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
        footerHint="全景有向流向图：外框即一套独立业务集群，总线汇聚数据流向；点击任意节点追流上下游，点击集群右上角「压缩」可局部收起次要容器组。"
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
