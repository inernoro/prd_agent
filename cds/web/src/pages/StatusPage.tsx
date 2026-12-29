/*
 * StatusPage — CDS 监控中心（/status）。2026-09-08 重做。
 *
 * 一屏三块：
 *   顶部  结论横幅 + 六个关键数（点数字 = 切筛选）
 *   左栏  可搜索、可按状态 / 来源筛选的目标列表，按来源分组（自定义 / 生产 / 分支）
 *   右栏  选中目标的详情（可用率、响应曲线、故障、配置、操作）或全实例故障时间线
 *
 * 目标有三类来源：自定义监控（人在这里添加）、生产发布目标（发布中心推导）、
 * 分支预览服务（分支台账推导）。三者可用率含义完全不同，分组 + 来源标 + 探测方式
 * 三重区分，绝不能让读者以为看的是同一种东西。
 *
 * 落地的几条项目纪律：
 *   - 颜色只走 token / Tailwind 语义类，双主题都可读（cds-theme-tokens）；
 *   - 加载态是三块布局形状的骨架屏，不是静止 spinner（禁止空白等待）；
 *   - 加载 / 有数据 / 失败三态互斥（lib/statusView 的 resolveStatusViewPhase）：
 *     首次加载失败只渲染错误卡片，绝不再让骨架屏一直转着说「正在读取」；
 *   - 桌面填满画布（content-fills-canvas），< lg 退化为自然流并在列表 / 详情间切换
 *     （mobile-layout-fallback）；
 *   - 结论先于数字（conclusion-before-numbers）：横幅先说「谁坏了、多久了」。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ServiceEventDetail } from './status/ServiceEventDetail';
import { ResultEventDetail } from './status/ResultEventDetail';
import { BusinessResults } from './status/BusinessResults';
import { MonitorCatalog } from './status/BusinessHome';
import { MonitorWorkspace } from './status/MonitorWorkspace';
import { MonitorDrawers } from './status/MonitorDrawers';
import { readStatusLocation, type StatusHomeView } from '@/lib/statusHome';
import { useCardGroupOrigin, useSurfaceNavigate } from '@/components/layout/RouteMotion';
import { MonitorViewNav } from '@/components/layout/MonitorViewNav';
import { HealingPage } from './status/HealingPage';
import './status/status-home.css';
import './status/monitor-fonts.css';
import './status/monitor-design-fonts.css';
import { Plus, RefreshCw } from 'lucide-react';
import { AppShell, Crumb, PaletteHint, TopBar, Workspace, useCanManageConsole } from '@/components/layout/AppShell';
import { TopBarProjectSwitcher } from '@/components/layout/TopBarProjectSwitcher';
import { resolveScopedProjectId, useAccessibleProjects, useGlobalProjectScope, writeGlobalProjectScope } from '@/lib/globalProjectScope';
import { Button } from '@/components/ui/button';
import { userErrorMessage } from '@/lib/userErrorMessage';
import { createLatestWinsGate } from '@/lib/latest-wins';
import { ApiError, apiRequest } from '@/lib/api';
import { cn } from '@/lib/utils';
import {
  buildMonitorHeadline,
  proberLiveness,
  filterTargets,
  formatLatency,
  groupBranchesByProject,
  mainSiteTargets,
  pickDefaultTargetId,
  type BranchView,
  type CustomMonitor,
  type ProjectBranchGroup,
  type StatusFilter,
  type TargetFilter,
  type UptimeIncidentView,
  type UptimeSample,
  type UptimeSummary,
  type UptimeTargetSummary,
} from '@/lib/monitorCenter';
import { defaultEnvironments, type OwnerScope } from '@/lib/ownerBoard';
import { resolveStatusViewPhase } from '@/lib/statusView';
import { BranchModal } from './status/BranchModal';
import { CoverageDialog } from './status/CoverageDialog';
import { IncidentTimeline, type IncidentFilter } from './status/IncidentTimeline';
import { MonitorEditorDialog } from './status/MonitorEditorDialog';
import { OverviewStrip } from './status/OverviewStrip';
import { OwnerBoard } from './status/OwnerBoard';
import { TargetDetail, type TargetActions } from './status/TargetDetail';
import { TargetList } from './status/TargetList';
import { MonitorCenterErrorCard, MonitorCenterSkeleton, SegmentedControl } from './status/primitives';
import { MonitorHomeSkeleton } from '@/components/skeletons/MonitorHomeSkeleton';

const SEGMENTS = 48;
const POLL_INTERVAL_MS = 30_000;
const NOTICE_TTL_MS = 6_000;

type RightTab = 'detail' | 'incidents';
/** 默认业务总览；通知按目标 ID 直达详情，原运维视图保留在监控管理内。 */
type BoardView = StatusHomeView;

/**
 * 项目选择存浏览器：CDS 目前是共享账户体系，「我负责哪个项目」是**这台浏览器**
 * 的偏好，不是账号属性。存服务端会让两个人互相改对方的第一屏。
 */
const SCOPE_STORAGE_KEY = 'cds.status.ownerScope';

function readStoredScope(): { projectId: string | null } {
  try {
    const raw = localStorage.getItem(SCOPE_STORAGE_KEY);
    if (!raw) return { projectId: null };
    const parsed = JSON.parse(raw) as { projectId?: unknown };
    return { projectId: typeof parsed.projectId === 'string' ? parsed.projectId : null };
  } catch {
    // 隐私窗口 / 禁站点数据时读写都会抛，退回「全部项目」照常渲染。
    return { projectId: null };
  }
}

interface Notice {
  tone: 'ok' | 'danger' | 'neutral';
  text: string;
}

function describeProbeResult(target: UptimeTargetSummary, sample: UptimeSample, status: string): Notice {
  if (sample.noData) return { tone: 'neutral', text: `${target.name}：本次没有可用数据，不能确认恢复。已有故障记录保留。` };
  const head = `${target.name}：${sample.up ? '探测成功' : '探测失败'} · ${formatLatency(sample.ms)}${sample.code ? ` · HTTP ${sample.code}` : ''}`;
  const tail = sample.up
    ? (status === 'up' ? '' : '（状态仍待确认，连续成功后转正常）')
    : `（${sample.err || '无原因'}；连续失败达阈值才判定故障，当前 ${status === 'down' ? '已判定故障' : '仍在观察'}）`;
  return { tone: sample.up ? 'ok' : 'danger', text: `${head}${tail}` };
}

export function StatusPage(): JSX.Element {
  const [params] = useSearchParams();
  return params.get('view') === 'healing' ? <HealingPage /> : <MonitoringPage />;
}

function MonitoringPage(): JSX.Element {
  const canManageNotifications = useCanManageConsole();
  const [searchParams, setSearchParams] = useSearchParams();
  const globalProjectScope = useGlobalProjectScope();
  const activeProjectId = resolveScopedProjectId(searchParams.get('project'), globalProjectScope);
  const { projects: accessibleProjects, loading: accessibleProjectsLoading } = useAccessibleProjects();
  const location = readStatusLocation(searchParams);
  const cardOrigin = useCardGroupOrigin(location.targetId ? 'monitor:' : undefined);
  const navigate = useSurfaceNavigate();
  const resultEvent = searchParams.get('resultEvent');
  const [loadedEvent, setLoadedEvent] = useState<string | null>(null);
  const workspaceEntry = useMemo(() => {
    const targetId = searchParams.get('target');
    const incidentId = searchParams.get('incident');
    if (!targetId || !incidentId) return undefined;
    return { targetId, incidentId, reportId: searchParams.get('report') ?? undefined, detectedAt: searchParams.get('detectedAt') ?? undefined };
  }, [searchParams]);
  const [catalogProject, setCatalogProject] = useState<string | null>(() => activeProjectId || null);
  useEffect(() => {
    setCatalogProject(activeProjectId || null);
    setScope((prev) => (prev.projectId === (activeProjectId || null) ? prev : { ...prev, projectId: activeProjectId || null }));
  }, [activeProjectId]);
  const [environment, setEnvironment] = useState('all');
  const [subscriptionBusy, setSubscriptionBusy] = useState(false);
  const serviceNotice = !!workspaceEntry && searchParams.get('notice') === '1';
  const [summary, setSummary] = useState<UptimeSummary | null>(null);
  const [incidents, setIncidents] = useState<UptimeIncidentView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const readGate = useRef(createLatestWinsGate());
  const readUntil = useRef(0);
  const [now, setNow] = useState(() => Date.now());
  const [filter, setFilter] = useState<TargetFilter>({ query: '', status: 'all', source: 'all' });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [rightTab, setRightTab] = useState<RightTab>('detail');
  const [incidentFilter, setIncidentFilter] = useState<IncidentFilter>('all');
  const [mobileView, setMobileView] = useState<'list' | 'detail'>('list');
  const [editor, setEditor] = useState<{ open: boolean; monitor: CustomMonitor | null }>({ open: false, monitor: null });
  const [busy, setBusy] = useState<'probe' | 'toggle' | 'remove' | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [branchModalProject, setBranchModalProject] = useState<string | null>(null);
  const [coverageOpen, setCoverageOpen] = useState(false);
  const [addedServices, setAddedServices] = useState<{ key: number; targetIds: string[] }>();
  const [workspacePanel, setWorkspacePanel] = useState<{ panel: 'connect' | 'notify'; targetId?: string } | null>(null);
  const boardView = resultEvent !== null ? 'home' : location.view;
  const setBoardView = (view: BoardView): void => {
    const next = new URLSearchParams();
    const explicitProject = searchParams.get('project');
    if (explicitProject) next.set('project', explicitProject);
    if (view !== 'home') next.set('view', view);
    setSearchParams(next);
  };
  useEffect(() => {
    if (location.targetId) setSelectedId(location.targetId);
  }, [location.targetId]);
  // environments = null 表示「还没选过」，由 defaultEnvironments 按实际数据落一次默认。
  const [scope, setScope] = useState<OwnerScope>(() => ({ ...readStoredScope(), environments: null }));
  const mounted = useRef(true);

  // 必须在 setup 里把 ref 置回 true：React.StrictMode（dev）会跑
  // setup → cleanup → setup 一整轮。只在 cleanup 里置 false 的话，第二次
  // setup 之后 mounted 永远是 false，所有 /api/uptime/* 响应都被丢弃，
  // 页面永远停在骨架屏上（Codex PR #1273 P2）。
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // 读取失败时也按真实时间老化；后台标签恢复立即校准，不累计被节流的tick。
  useEffect(() => {
    const tick = (): void => setNow(Date.now());
    const visible = (): void => { if (document.visibilityState === 'visible') tick(); };
    const timer = window.setInterval(tick, 10_000);
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', visible);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', tick); document.removeEventListener('visibilitychange', visible); };
  }, []);

  const load = useCallback(async (): Promise<void> => {
    const ticket = readGate.current.begin();
    setRefreshing(true);
    try {
      const eventQuery = resultEvent === null ? '' : '&resultEvent=' + encodeURIComponent(resultEvent);
      const [next, incidentPayload] = await Promise.all([
        apiRequest<UptimeSummary>(`/api/uptime/summary?segments=${SEGMENTS}${eventQuery}`),
        resultEvent !== null || serviceNotice ? Promise.resolve({ incidents: [] })
          : apiRequest<{ incidents: UptimeIncidentView[] }>('/api/uptime/incidents?limit=100'),
      ]);
      if (!mounted.current || !readGate.current.accept(ticket)) return;
      readUntil.current = next.monitorReadUntil ?? 0;
      setSummary(next);
      setLoadedEvent(resultEvent);
      setIncidents(incidentPayload.incidents || []);
      setNow(Date.now());
      setError(null);
      setRefreshing(false);
    } catch (err) {
      if (!mounted.current || !readGate.current.accept(ticket)) return;
      setError(userErrorMessage(err));
      setRefreshing(false);
      // 只在原入口确认已有独立页接管时切换。普通接口波动或登录过期不会触发刷新。
      const address = window.location.href;
      if (readUntil.current > Date.now() && window.location.pathname === '/status' &&
          [...new URL(address).searchParams.keys()].every(k => k === 'resultEvent')) {
        const probe = await fetch(address, { method: 'HEAD', redirect: 'manual', cache: 'no-store',
          signal: AbortSignal.timeout(6000) }).catch(() => undefined);
        if (mounted.current && window.location.href === address && probe?.ok &&
            probe.headers.get('X-CDS-Monitor-Mode') === 'read-only') window.location.reload();
      }
    }
  }, [resultEvent, serviceNotice]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { void load(); }, POLL_INTERVAL_MS);
    return () => { readGate.current.newSession(); window.clearInterval(timer); };
  }, [load]);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_TTL_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const rawTargets = summary?.targets ?? [];
  const targets = useMemo(
    () => (activeProjectId ? rawTargets.filter((t) => t.projectId === activeProjectId) : rawTargets),
    [rawTargets, activeProjectId],
  );
  const visibleIncidents = useMemo(() => {
    if (!activeProjectId) return incidents;
    const allowed = new Set(targets.map((t) => t.id));
    return incidents.filter((inc) => allowed.has(inc.targetId));
  }, [incidents, activeProjectId, targets]);
  // 主列表只放主站（自定义 + 生产）；分支按项目折成汇总行，明细进模态窗。
  const filtered = useMemo(() => filterTargets(mainSiteTargets(targets), filter), [targets, filter]);
  const branchGroups = useMemo(() => {
    const groups = groupBranchesByProject(targets, now);
    if (filter.status === 'all' && !filter.query.trim()) return groups;
    // 状态 / 搜索筛选也作用到分支汇总：只留有命中分支的项目
    return groups.filter((g) => g.branches.some((b) => {
      const q = filter.query.trim().toLowerCase();
      const hit = !q || b.branchName.toLowerCase().includes(q) || b.projectName.toLowerCase().includes(q);
      // 「待确认」= 实测但还没判定的分支，加上只按容器状态判定的未实测分支——两者都还不能算绿。
      const st = filter.status === 'all' ? true
        : filter.status === 'down' ? b.tone === 'bad'
          : filter.status === 'up' ? b.tone === 'ok'
            : filter.status === 'paused' ? b.bucket === 'idle'
              : b.unconfirmed || b.bucket === 'unmeasured';
      return hit && st;
    }));
  }, [targets, filter, now]);
  const branchModalGroup = useMemo(
    () => (branchModalProject ? groupBranchesByProject(targets, now).find((g) => g.projectId === branchModalProject) ?? null : null),
    [targets, now, branchModalProject],
  );
  // 选中项优先在全量里找（筛选掉了也不丢详情）；没有选中时按「故障优先」挑一个。
  const selected = useMemo(() => {
    const current = selectedId ? rawTargets.find((t) => t.id === selectedId) : undefined;
    if (location.targetId) return rawTargets.find((t) => t.id === location.targetId) ?? null;
    if (current && (!activeProjectId || current.projectId === activeProjectId)) return current;
    const fallbackId = pickDefaultTargetId(filtered.length > 0 ? filtered : targets.filter((t) => t.status === 'down' || t.source !== 'branch'), null)
      ?? pickDefaultTargetId(targets, null);
    return fallbackId ? targets.find((t) => t.id === fallbackId) ?? null : null;
  }, [rawTargets, targets, filtered, selectedId, location.targetId, activeProjectId]);
  const headline = useMemo(() => (summary ? buildMonitorHeadline(summary, visibleIncidents, now) : null), [summary, visibleIncidents, now]);

  // 环境默认值只在「还没选过」时落一次：用户手动取消勾选后不许被下一轮轮询改回去。
  useEffect(() => {
    if (scope.environments !== null || targets.length === 0) return;
    setScope((prev) => (prev.environments === null
      ? { ...prev, environments: defaultEnvironments(targets.filter((t) => !prev.projectId || t.projectId === prev.projectId)) }
      : prev));
  }, [targets, scope.environments]);

  const onScope = useCallback((next: OwnerScope): void => {
    setScope(next);
    const nextProject = next.projectId ?? '';
    writeGlobalProjectScope(nextProject);
    setSearchParams((prev) => {
      const updated = new URLSearchParams(prev);
      if (nextProject) updated.set('project', nextProject);
      else updated.delete('project');
      return updated;
    }, { replace: true });
    try {
      localStorage.setItem(SCOPE_STORAGE_KEY, JSON.stringify({ projectId: next.projectId }));
    } catch {
      // 存不下就算了：这只是一个方便，不该因为它让页面出错。
    }
  }, [setSearchParams]);
  const ongoingCount = visibleIncidents.filter((i) => i.ongoing).length;

  const openTarget = useCallback((id: string): void => {
    const next = new URLSearchParams({ target: id });
    const explicitProject = searchParams.get('project');
    if (explicitProject) next.set('project', explicitProject);
    setSearchParams(next);
    setSelectedId(id);
    setRightTab('detail');
    setMobileView('detail');
  }, [searchParams, setSearchParams]);
  const openBranch = useCallback((branch: BranchView): void => { openTarget(branch.primary.id); }, [openTarget]);
  const openBranches = useCallback((group: ProjectBranchGroup): void => { setBranchModalProject(group.projectId); }, []);

  const probeTarget = useCallback(async (targetId: string): Promise<{ sample: UptimeSample; status: string } | null> => {
    try {
      const res = await apiRequest<{ ok: boolean; sample: UptimeSample; status: string }>(
        `/api/uptime/targets/${encodeURIComponent(targetId)}/probe`,
        { method: 'POST' },
      );
      return { sample: res.sample, status: res.status };
    } catch (err) {
      // 409 = 目标此刻不该探（刚被暂停），台账已经标好档，不算失败。
      if (err instanceof ApiError && err.status === 409) return null;
      throw err;
    }
  }, []);

  const actions: TargetActions = useMemo(() => ({
    probeNow: async (target) => {
      setBusy('probe');
      try {
        const result = await probeTarget(target.id);
        if (result) setNotice(describeProbeResult(target, result.sample, result.status));
        await load();
      } catch (err) {
        setNotice({ tone: 'danger', text: `立即探测失败：${err instanceof ApiError ? err.message : String(err)}` });
      } finally {
        setBusy(null);
      }
    },
    toggleEnabled: async (target) => {
      if (!target.monitorId) return;
      setBusy('toggle');
      try {
        const enabled = target.enabled === false;
        await apiRequest(`/api/uptime/monitors/${encodeURIComponent(target.monitorId)}`, { method: 'PUT', body: { enabled } });
        await probeTarget(target.id);
        setNotice({ tone: 'neutral', text: enabled ? `${target.name} 已恢复探测，刚刚探过一次` : `${target.name} 已暂停，不再探测、不计故障` });
        await load();
      } catch (err) {
        setNotice({ tone: 'danger', text: `操作失败：${err instanceof ApiError ? err.message : String(err)}` });
      } finally {
        setBusy(null);
      }
    },
    edit: (target) => {
      if (!target.monitorId) return;
      const id = target.monitorId;
      apiRequest<{ monitors: CustomMonitor[] }>('/api/uptime/monitors')
        .then((res) => {
          const monitor = (res.monitors || []).find((m) => m.id === id);
          if (!monitor) {
            setNotice({ tone: 'danger', text: '这条监控的定义已不存在，可能刚被别人删掉；刷新后再试。' });
            return;
          }
          setEditor({ open: true, monitor });
        })
        .catch((err) => setNotice({ tone: 'danger', text: `读取监控定义失败：${err instanceof ApiError ? err.message : String(err)}` }));
    },
    remove: async (target) => {
      if (!target.monitorId) return;
      setBusy('remove');
      try {
        await apiRequest(`/api/uptime/monitors/${encodeURIComponent(target.monitorId)}`, { method: 'DELETE' });
        setNotice({ tone: 'neutral', text: `已删除监控「${target.name}」` });
        setSelectedId(null);
        setMobileView('list');
        await load();
      } catch (err) {
        setNotice({ tone: 'danger', text: `删除失败：${err instanceof ApiError ? err.message : String(err)}` });
      } finally {
        setBusy(null);
      }
    },
  }), [load, probeTarget]);

  const onSaved = useCallback(async (monitor: CustomMonitor): Promise<void> => {
    const targetId = `monitor@${monitor.id}`;
    // 保存即探：不让用户对着「下一轮 60 秒后才出现」发呆。
    try {
      const result = await probeTarget(targetId);
      setNotice(result
        ? { tone: result.sample.up ? 'ok' : 'danger', text: `${monitor.name}：已保存并探测一次，${result.sample.up ? '成功' : '失败'} · ${formatLatency(result.sample.ms)}${result.sample.err ? ` · ${result.sample.err}` : ''}` }
        : { tone: 'neutral', text: `${monitor.name}：已保存（当前为暂停状态）` });
    } catch (err) {
      setNotice({ tone: 'danger', text: `已保存，但首次探测失败：${err instanceof ApiError ? err.message : String(err)}` });
    }
    await load();
    openTarget(targetId);
  }, [load, openTarget, probeTarget]);

  // 三态互斥：只有 loading 才允许出现骨架，error（且无数据）走引导式错误卡片。
  const phase = resolveStatusViewPhase({ hasSummary: summary !== null, error });
  const onStatusFilter = (status: StatusFilter): void => {
    setFilter((prev) => ({ ...prev, status }));
    setMobileView('list');
  };

  const subscribedTargets = targets.filter(target => target.overviewIncluded === true);
  const environmentOptions = [...new Map(subscribedTargets.map(target => [target.environment, target.environmentLabel])).entries()];
  useEffect(() => {
    if (summary && environment !== 'all' && !summary.targets.some(target => target.overviewIncluded && target.environment === environment)) setEnvironment('all');
  }, [summary, environment]);
  const effectiveEnvironment = environment === 'all' || environmentOptions.some(([key]) => key === environment) ? environment : 'all';
  const workspaceTargets = effectiveEnvironment === 'all' ? subscribedTargets : subscribedTargets.filter(target => target.environment === effectiveEnvironment);
  const subscribe = async (targetId: string, subscribed: boolean): Promise<void> => {
    setSubscriptionBusy(true);
    try {
      await apiRequest(`/api/uptime/targets/${encodeURIComponent(targetId)}/subscription`, { method: 'PUT', body: { subscribed } });
      await load();
      setNotice({ tone: 'ok', text: subscribed ? '已保存订阅。监控启用且未排除时进入业务总览。' : '已取消总览订阅。探测与通知配置保持原样，可在管理中单独调整。' });
    } catch (error) { setNotice({ tone: 'danger', text: error instanceof Error ? error.message : '订阅未保存' }); }
    finally { setSubscriptionBusy(false); }
  };

  return (
    <AppShell
      active="status"
      topbar={(
        <TopBar
          left={
            <Crumb
              items={[
                { label: 'CDS', href: '/project-list' },
                { label: '监控中心' },
                {
                  label: '',
                  dropdown: (
                    <TopBarProjectSwitcher
                      ariaLabel="监控项目"
                      value={activeProjectId}
                      projects={accessibleProjects}
                      loading={accessibleProjectsLoading}
                      onChange={(next) => {
                        const paramsNext = new URLSearchParams(searchParams);
                        if (next) paramsNext.set('project', next);
                        else paramsNext.delete('project');
                        paramsNext.delete('target');
                        setSearchParams(paramsNext, { replace: true });
                        setCatalogProject(next || null);
                      }}
                    />
                  ),
                },
              ]}
            />
          }
          center={<MonitorViewNav />}
          right={boardView === 'home' ? (
            <>
              <select className="monitor-environment-select" aria-label="监控环境" value={effectiveEnvironment} onChange={event => setEnvironment(event.target.value)}>
                <option value="all">本 CDS · 全部环境</option>
                {environmentOptions.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
              <Button variant="outline" size="sm" onClick={() => void load()} disabled={refreshing}>
                <RefreshCw className={refreshing ? 'animate-spin' : undefined} />
                {refreshing ? '刷新中' : '刷新'}
              </Button>
              {canManageNotifications ? <Button variant="outline" size="sm" onClick={() => setWorkspacePanel({ panel: 'notify' })} disabled={phase !== 'ready'}>
                通知设置
              </Button> : null}
              <Button size="sm" onClick={() => setWorkspacePanel({ panel: 'connect' })} disabled={phase !== 'ready'}>
                <Plus />接入我的服务
              </Button>
            </>
          ) : (
            <>
              <PaletteHint />
              <Button variant="outline" size="sm" onClick={() => void load()} disabled={refreshing}>
                <RefreshCw className={refreshing ? 'animate-spin' : undefined} />
                {refreshing ? '刷新中' : '刷新'}
              </Button>
              <Button size="sm" onClick={() => setEditor({ open: true, monitor: null })} disabled={phase !== 'ready'}>
                <Plus />
                添加监控
              </Button>
            </>
          )}
        />
      )}
    >
      <Workspace fluid className={cn('cds-workspace--fill', boardView === 'home' && 'cds-workspace--bleed')}>
        <div className={cn('flex min-h-0 flex-1 flex-col', boardView === 'home' ? 'monitor-page-shell' : 'status-home gap-3 lg:h-full lg:min-h-0')}>
          {/* 有数据时本次轮询失败只做顶部提示，保留旧数据；无数据时交给错误卡片 */}
          {phase === 'ready' && error ? (
            <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-sm text-warn">
              <p className="min-w-0 flex-1 basis-[15rem]">最近一次刷新失败（显示的是上一次成功的数据）：{error}</p><Button className="min-h-11" size="sm" variant="outline" disabled={refreshing} onClick={() => void load()}>重试读取</Button>
            </div>
          ) : null}
          {notice ? (
            <div
              role="status"
              className={cn(
                'shrink-0 rounded-lg border px-3 py-2 text-xs leading-5',
                notice.tone === 'ok' ? 'border-ok/40 bg-ok-soft text-ok' : notice.tone === 'danger' ? 'border-destructive/40 bg-destructive/10 text-destructive' : 'border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] text-muted-foreground',
              )}
            >
              {notice.text}
            </div>
          ) : null}

          {phase === 'loading' || (resultEvent !== loadedEvent && !error) ? (
            boardView === 'home' ? <MonitorHomeSkeleton /> : <MonitorCenterSkeleton />
          ) : phase === 'error' || !summary || !headline || resultEvent !== loadedEvent ? (
            <MonitorCenterErrorCard message={error || '暂时无法读取监控记录'} onRetry={() => void load()} retrying={refreshing} pollSeconds={POLL_INTERVAL_MS / 1000} />
          ) : resultEvent !== null ? (
            <div className="monitor-page-content" key={resultEvent}>
              <ResultEventDetail summary={summary} eventId={resultEvent} now={now} readFailed={!!error}
                onBack={() => setBoardView('home')} onOpen={id => setSearchParams({ resultEvent: id })} />
            </div>
          ) : workspaceEntry && serviceNotice ? (
            <div className="monitor-page-content" key={JSON.stringify(workspaceEntry)}>
              <ServiceEventDetail entry={workspaceEntry} target={rawTargets.find(t => t.id === workspaceEntry.targetId)}
                generatedAt={summary.generatedAt} now={now} readFailed={!!error} onBack={() => setBoardView('home')}
                onService={() => { const params = new URLSearchParams(searchParams); params.delete('notice'); setSearchParams(params); }} />
            </div>
          ) : workspaceEntry && !rawTargets.some(t => t.id === workspaceEntry.targetId) ? (
            <div className="result-issue" role="status">这条通知关联的监控已移除，或当前账号没有查看权限。
              <Button variant="outline" onClick={() => setBoardView('home')}>返回监控总览</Button>
            </div>
          ) : (
            <>
              {proberLiveness(summary)?.stalled || !summary.enabled ? <div role="alert" className="rounded-lg border border-warn/40 bg-warn-soft p-4 text-warn">{summary.enabled ? '检查器未按时更新' : '检查器已关闭'}，下方为最近记录，不能据此确认当前业务正常。请在监控管理中排查检查器。</div> : null}
              <div key={`${boardView}:${location.targetId ?? ''}`} className={boardView === 'home' ? 'monitor-page-content' : 'status-home-content'}>
              {boardView === 'home' && !workspaceEntry ? <BusinessResults summary={summary} now={now} environment={effectiveEnvironment} project={activeProjectId || null} /> : null}
              {boardView === 'home' ? <MonitorWorkspace readFailed={!!error} key={`${effectiveEnvironment}:${activeProjectId}`} targets={workspaceTargets} now={now} summary={summary} incidents={visibleIncidents} entry={workspaceEntry} notificationTarget={workspaceEntry ? rawTargets.find(target => target.id === workspaceEntry.targetId) : undefined} added={searchParams.toString() ? undefined : addedServices} onAddedSeen={() => setAddedServices(undefined)} onAdd={() => setWorkspacePanel({ panel: 'connect' })} onNotify={(targetId) => setWorkspacePanel({ panel: 'notify', targetId })} onManage={(targetId) => targetId ? openTarget(targetId) : setBoardView('owner')} onProbe={async (targetId) => { await probeTarget(targetId); await load(); }} onReload={() => void load()} /> :
                boardView === 'catalog' ? <><BusinessResults summary={summary} now={now} project={catalogProject} /><MonitorCatalog targets={rawTargets} now={now} projectId={catalogProject} onProject={next => {
                  setCatalogProject(next);
                  const nextProject = next ?? '';
                  writeGlobalProjectScope(nextProject);
                  setSearchParams((prev) => {
                    const updated = new URLSearchParams(prev);
                    if (nextProject) updated.set('project', nextProject);
                    else updated.delete('project');
                    return updated;
                  }, { replace: true });
                }} onOpen={openTarget} /></> :
                boardView === 'history' ? <div><h1>处理记录</h1><p className="status-home-muted mb-4">最近 100 条故障发生与恢复记录。立即检查会追加采样，只有达到恢复判据才会结束故障。</p><IncidentTimeline scrollMode="page" incidents={visibleIncidents} filter={incidentFilter} onFilter={setIncidentFilter} onOpenTarget={openTarget} /></div> :
                boardView === 'detail' ? <div className="status-home-detail">{selected ? <TargetDetail scrollMode="page" key={selected.id} target={selected} incidents={incidents} generatedAt={summary.generatedAt} now={now} actions={actions} busy={busy} onBack={() => cardOrigin ? navigate(cardOrigin) : setBoardView('catalog')} /> : <div className="status-home-panel"><h1>暂时无法查看这项监控</h1><p>该监控可能已删除，或当前账号没有访问权限。没有改为显示其他监控。</p><Button onClick={() => setBoardView('home')}>返回业务总览</Button></div>}{selected ? <div className="monitor-subscription-control"><span>{selected.collectionMembers ? '采集通道随已订阅指标展示' : selected.subscribed ? selected.overviewIncluded ? '已订阅到业务总览' : '已订阅，当前未启用或已排除，恢复检查后回到总览' : '尚未订阅到业务总览'}</span><Button size="sm" variant="outline" disabled={subscriptionBusy || !!selected.collectionMembers} onClick={() => void subscribe(selected.id, !selected.subscribed)}>{selected.collectionMembers ? '随指标订阅' : subscriptionBusy ? '保存中…' : selected.subscribed ? '取消订阅' : '订阅到总览'}</Button></div> : null}</div> : null}
              {boardView === 'owner' ? (
                <div className="flex min-h-0 flex-col lg:flex-1">
                  <div className="monitor-management-header"><div><p>MONITORING / MANAGEMENT</p><h1>监控管理</h1><span>订阅决定总览展示，探测决定如何检查，通知决定发到哪里。</span></div><div className="monitor-management-actions"><span><b>{subscribedTargets.length}</b> 已订阅</span><span><b>{targets.length}</b> 探测目标</span><Button variant="outline" onClick={() => setBoardView('all')}>全部探测目标与基础设施</Button></div></div>
                  <OwnerBoard
                    targets={rawTargets}
                    now={now}
                    prober={summary ? proberLiveness(summary) : null}
                    alarm={summary?.alarm}
                    alarmChannels={summary?.alarmChannels}
                    intervalSeconds={summary?.intervalSeconds}
                    scope={scope}
                    onScope={onScope}
                    onOpenTarget={openTarget}
                    onAddMonitor={() => setEditor({ open: true, monitor: null })}
                    onReload={() => void load()}
                  />
                </div>
              ) : boardView === 'all' ? (
              <>
              <div className="shrink-0">
                <OverviewStrip summary={summary} incidents={incidents} headline={headline} statusFilter={filter.status} onStatusFilter={onStatusFilter} onOpenCoverage={() => setCoverageOpen(true)} now={now} />
              </div>

              <div className="flex flex-col gap-3 lg:grid lg:min-h-0 lg:flex-1 lg:grid-cols-[21.25rem_minmax(0,1fr)] xl:grid-cols-[23.75rem_minmax(0,1fr)]">
                <div className={cn('min-h-0 lg:h-full', mobileView === 'detail' ? 'hidden lg:block' : 'block')}>
                  <div className="h-[60vh] min-h-0 lg:h-full">
                    <TargetList
                      targets={filtered}
                      allTargets={targets}
                      branchGroups={branchGroups}
                      filter={filter}
                      onFilter={setFilter}
                      selectedId={selected?.id ?? null}
                      onSelect={openTarget}
                      onOpenBranches={openBranches}
                    />
                  </div>
                </div>

                <div className={cn('flex min-h-0 flex-col gap-2 lg:h-full', mobileView === 'list' ? 'hidden lg:flex' : 'flex')}>
                  <div className="flex shrink-0 items-center justify-between gap-2">
                    <SegmentedControl<RightTab>
                      value={rightTab}
                      options={[
                        { value: 'detail', label: '目标详情' },
                        { value: 'incidents', label: '故障时间线', count: ongoingCount > 0 ? ongoingCount : undefined },
                      ]}
                      onChange={setRightTab}
                      ariaLabel="右栏内容"
                    />
                    <span className="hidden text-[0.6875rem] text-muted-foreground sm:inline">
                      分支服务直连容器宿主端口（不经预览代理，不影响空闲降温）；生产与自定义目标请求其地址
                    </span>
                  </div>
                  <div className="min-h-0 flex-1">
                    {rightTab === 'incidents' ? (
                      <IncidentTimeline incidents={incidents} filter={incidentFilter} onFilter={setIncidentFilter} onOpenTarget={openTarget} />
                    ) : selected ? (
                      <TargetDetail
                        target={selected}
                        incidents={incidents}
                        generatedAt={summary.generatedAt}
                        now={now}
                        actions={actions}
                        busy={busy}
                        onBack={() => setMobileView('list')}
                      />
                    ) : (
                      <div className="flex h-full min-h-[17.5rem] flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] px-6 py-10 text-center">
                        <div className="text-sm font-medium">还没有可监控的目标</div>
                        <div className="max-w-md text-xs leading-5 text-muted-foreground">
                          监控中心盯三类对象：你在这里添加的自定义监控（任意网址、关键字或 TCP 端口）、
                          发布中心里配好上线地址（healthcheckUrl）的生产发布目标，以及正在运行的分支服务。
                          探测器每 {summary.intervalSeconds} 秒跑一轮，首批数据约 {summary.firstDataEtaSeconds} 秒后出现。
                        </div>
                        <div className="flex flex-wrap justify-center gap-2">
                          <Button size="sm" onClick={() => setEditor({ open: true, monitor: null })}>
                            <Plus />
                            添加第一个监控
                          </Button>
                          <Button variant="outline" size="sm" asChild>
                            <a href="/project-list">去项目列表部署分支</a>
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
              </>
              ) : null}
              </div>
            </>
          )}
        </div>
      </Workspace>

      <BranchModal
        group={branchModalGroup}
        open={branchModalProject !== null}
        onOpenChange={(open) => { if (!open) setBranchModalProject(null); }}
        onSelectBranch={openBranch}
      />
      <CoverageDialog open={coverageOpen} onOpenChange={setCoverageOpen} coverage={summary?.coverage} prober={summary?.prober} />
      <MonitorDrawers panel={workspacePanel?.panel ?? null} targetId={workspacePanel?.targetId} targets={targets} onClose={() => setWorkspacePanel(null)} onSaved={async (result) => { await load(); if (workspacePanel?.panel === 'connect') { if (searchParams.toString()) setSearchParams({}); if (result?.targetIds.length) { setEnvironment('all'); setAddedServices({ key: Date.now(), targetIds: result.targetIds }); } } }} onManageNotifications={() => { window.location.assign('/cds-settings#alarm-notify'); }} />
      <MonitorEditorDialog
        open={editor.open}
        monitor={editor.monitor}
        onOpenChange={(open) => setEditor((prev) => ({ ...prev, open }))}
        onSaved={onSaved}
      />
    </AppShell>
  );
}
