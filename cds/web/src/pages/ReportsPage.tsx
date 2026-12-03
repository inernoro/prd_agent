import { REPORTS_LEDGER, ReportsSkeleton } from '@/components/skeletons/ReportsSkeleton';
import { AnchoredPopover } from '@/components/ui/anchored-popover';
import { ClassificationFilters, ClassificationSummary, NotificationTemplateCatalog, classificationLabels, type ClassificationSelection } from '@/components/ReportClassification';
import { matchesClassification } from '../../../src/shared/notification-templates';
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { parseReportMetadata, REPORT_KINDS } from '../../../src/shared/report-kind';
import { resolveKindFilter } from '@/lib/reportKindFilter';
import { effectiveVerdict, severityCount } from '@/lib/defectCounts';
import {
  ArrowLeft, ArrowUpDown, Boxes, CalendarDays, ChartColumn, Check, ChevronRight, ChevronsDownUp, ChevronsUpDown, CircleAlert, CircleCheck, CircleX, ClipboardCheck, ClipboardList, Clock3, Database, Download, FileCode2, FileText, FolderOpen,
  GitBranch, GitCommitHorizontal, GitPullRequest, History, Inbox, Layers, Link2, Link2Off, Maximize2, Minimize2, MoreVertical, Network, Pencil, Plus, RefreshCw, Save, Search, Share2, SlidersHorizontal, Trash2, Upload, X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { buildMarkdownReportDocument } from '@/lib/report-document';
import { AppShell, Crumb, PaletteHint, TopBar, Workspace, useFocusTrap, type CrumbItem } from '@/components/layout/AppShell';
import { Button } from '@/components/ui/button';
import { ConfirmAction } from '@/components/ui/confirm-action';
import { DropdownDivider, DropdownItem, DropdownLabel, DropdownMenu } from '@/components/ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  ApiError,
  apiRequest,
  createReportFolder,
  fetchReportsOverview,
  fetchReportsPipeline,
  createReportFromFile,
  createReportFromText,
  deleteReport,
  deleteReportFolder,
  disableReportShare,
  enableReportShare,
  fetchReportRaw,
  getReport,
  listKnowledgeBaseConnections,
  listReportFolders,
  pushReportToPr,
  listReports,
  moveReportToFolder,
  renameReportFolder,
  reportDownloadUrl,
  type AcceptanceReport,
  type KnowledgeBaseConnection,
  type OverviewCluster,
  type OverviewReportRef,
  type ReportsOverview,
  type PipelineOverview,
  type PipelineSeries,
  type ReportFolder,
  type ReportFormat,
} from '@/lib/api';
import { ErrorBlock, LoadingBlock } from '@/pages/cds-settings/components';
import { useTheme } from '@/lib/theme';
import { buildMapReportImportUrl } from '@/lib/knowledge-base-sync';
import { ReportsOverviewPanel } from '@/pages/reports/ReportsOverview';
import { PipelinePanel } from '@/pages/reports/PipelinePanel';
import { acceptanceView } from '@/lib/acceptance-api';
import type { AcceptanceView } from '@/lib/acceptance-api';
import { AcceptanceWorkspace } from '@/pages/reports/AcceptanceWorkspace';
import { ACCEPTANCE_LAYOUT_CLASS } from '@/components/reports/InspectionHeader';
import { ReportSplitPane } from '@/components/reports/ReportSplitPane';

interface ProjectLite {
  id: string;
  name: string;
  slug?: string;
}

type ListState =
  | { status: 'loading' }
  | { status: 'error'; message: string; transient: boolean }
  | { status: 'ok'; reports: AcceptanceReport[] };

type OverviewState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; overview: ReportsOverview };

/**
 * 流水线总览的取数状态。不选项目时首页看的是它（跨项目、纵观全局与流水线）；
 * 选了项目才切到 ReportsOverviewPanel——那一屏是**项目明细**，不是首页。
 */
type PipelineState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; pipeline: PipelineOverview; series: PipelineSeries | null };

/** 结论头条的时间窗（天）；持久在 sessionStorage，与列表排序同一存法。 */
const OVERVIEW_WINDOWS = [7, 14, 30] as const;
type OverviewWindow = (typeof OVERVIEW_WINDOWS)[number];
function readOverviewWindow(): OverviewWindow {
  const saved = Number(sessionStorage.getItem('cds-report-overview-days'));
  return (OVERVIEW_WINDOWS as readonly number[]).includes(saved) ? (saved as OverviewWindow) : 7;
}

/** 验收中心首页的三块：人和智能体归档的验收报告、监控自动生成的告警、汇总图表。 */
type ReportSection = 'reports' | 'events' | 'overview';
type ReportSystemView = 'all' | 'none' | 'recent' | 'older' | 'shared' | 'failed';
type ProjectFilter = 'all' | 'self' | string;
type ReportGrouping = 'folder' | 'date';
type ReportSort = 'newest' | 'oldest' | 'title';

// 当前筛选：系统视图 / '<id>' 指定文件夹。
type FolderFilter = ReportSystemView | string;

type ReportCounts = {
  byFolder: Map<string, number>;
  unfiled: number;
  recent: number;
  older: number;
  shared: number;
  failed: number;
  total: number;
};

type ProjectCounts = {
  byProject: Map<string, number>;
  self: number;
  total: number;
};

const REPORT_SYSTEM_VIEW_DEFINITIONS: Array<{
  id: ReportSystemView;
  label: string;
  Icon: LucideIcon;
  count: (counts: ReportCounts) => number;
}> = [
  { id: 'all', label: '全部', Icon: Layers, count: (counts) => counts.total },
  { id: 'none', label: '未归类', Icon: Inbox, count: (counts) => counts.unfiled },
  { id: 'recent', label: '最近 7 天', Icon: Clock3, count: (counts) => counts.recent },
  { id: 'older', label: '30 天前', Icon: History, count: (counts) => counts.older },
  { id: 'shared', label: '已分享', Icon: Share2, count: (counts) => counts.shared },
  { id: 'failed', label: '不通过', Icon: CircleAlert, count: (counts) => counts.failed },
];

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

const REPORT_SYSTEM_VIEWS: ReportSystemView[] = REPORT_SYSTEM_VIEW_DEFINITIONS.map((item) => item.id);

function isReportSystemView(value: FolderFilter): value is ReportSystemView {
  return REPORT_SYSTEM_VIEWS.includes(value as ReportSystemView);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

/** 清单里只留扫读需要的精度；完整时间在悬停提示里。 */
function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (value: number): string => String(value).padStart(2, '0');
  const day = `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.getFullYear() === new Date().getFullYear() ? day : `${d.getFullYear()}/${day}`;
}

export function ReportsPage(): JSX.Element {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  // 从清单点开报告时压入一条带此标记的历史；有标记才能安全地「后退」回清单，直达链接没有上一页可退。
  const openedFromList = Boolean((useLocation().state as { reportFromList?: boolean } | null)?.reportFromList);
  const classificationFilters: ClassificationSelection = { categories: searchParams.get('categories')?.split(',').filter(Boolean) || [], systems: searchParams.get('systems')?.split(',').filter(Boolean) || [], environments: searchParams.get('environments')?.split(',').filter(Boolean) || [] };
  const setClassificationFilters = (v: ClassificationSelection) => { const next = new URLSearchParams(searchParams); for (const [key, values] of Object.entries(v)) { if (values.length) next.set(key, values.join(',')); else next.delete(key); } setSearchParams(next, { replace: true }); };
  const monitorTarget = searchParams.get('target') || '';
  // 项目作用域：从 URL ?project= 取（项目卡右上角入口带）。空 = 全局（CDS 自身）报告。
  const projectId = searchParams.get('project') || '';
  // 直达深链：?report=<id> 自动打开该报告；?folder=<id> 自动激活该文件夹。
  const reportParam = searchParams.get('report') || '';
  const folderParam = searchParams.get('folder') || '';
  const centerView = acceptanceView(searchParams.get('view'), reportParam);
  const showOverview = centerView === 'reports' && searchParams.get('view') === 'overview';
  const setSection = (section: ReportSection) => {
    overviewReturn.current = null;
    if (section !== 'overview') { setActiveFolder('all'); setSearchQuery(''); }
    setSearchParams(current => {
      const next = new URLSearchParams(current);
      if (section === 'reports') next.delete('view'); else next.set('view', section);
      // 「某个监控目标的告警」只在告警里成立；带着它切到验收报告，清单必然是空的。
      if (section === 'reports') next.delete('target');
      return next;
    }, { replace: true });
  };
  const listGeneration = useRef(0), folderScope = useRef(projectId);
  const [foldersError, setFoldersError] = useState('');
  const [reportsError, setReportsError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const readingPosition = useRef({ scroll: 0, reportId: '' });
  const alreadyOpened = useRef('');
  const navPanel = useRef<HTMLDivElement>(null);
  const reportActionOrigin = useRef<HTMLElement | null>(null);
  const currentProject = useRef(projectId);
  currentProject.current = projectId;
  const currentCenterView = useRef(centerView);
  currentCenterView.current = centerView;
  const currentReportScope = useRef('');
  currentReportScope.current = JSON.stringify([centerView, projectId, reportParam]);
  const reportReadGeneration = useRef(0);
  const [directReportState, setDirectReportState] = useState<{ scope: string; status: 'loading' | 'ok' | 'error'; message?: string } | null>(null);

  const [state, setState] = useState<ListState>({ status: 'loading' });
  const [projects, setProjects] = useState<ProjectLite[]>([]);
  const [folders, setFolders] = useState<ReportFolder[]>([]);
  const [activeProjectFilter, setActiveProjectFilter] = useState<ProjectFilter>('all');
  const [activeFolder, setActiveFolder] = useState<FolderFilter>('all');
  const [createOpen, setCreateOpen] = useState(false);
  const [folderCreateOpen, setFolderCreateOpen] = useState(false);
  const [renamingFolder, setRenamingFolder] = useState<ReportFolder | null>(null);
  const [selectedReport, setSelected] = useState<AcceptanceReport | null>(null);
  const selected = centerView === 'reports' && selectedReport
    && (!projectId || selectedReport.projectId === projectId)
    && (!reportParam || selectedReport.id === reportParam) ? selectedReport : null;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  /** 回到清单后恢复滚动和焦点；等两帧是因为清单从隐藏切回可见后才有高度。 */
  const restoreReadingPosition = () => {
    const returningProject = projectId, position = { ...readingPosition.current };
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (currentProject.current !== returningProject || selectedRef.current || currentCenterView.current !== 'reports') return;
      if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body && document.activeElement.isConnected) return;
      document.querySelector('.cds-main')?.scrollTo({ top: position.scroll });
      const target = document.querySelector<HTMLElement>(`[data-report-id="${CSS.escape(position.reportId)}"]`)
        ?? document.querySelector<HTMLElement>('#reports-ledger h2')
        ?? document.querySelector<HTMLElement>('[data-reports-retry]');
      target?.focus({ preventScroll: true });
    }));
  };
  const directReport = directReportState?.scope === currentReportScope.current ? directReportState : null;
  const [navDrawerOpen, setNavDrawerOpen] = useState(false);
  useFocusTrap(navDrawerOpen, navPanel);
  useEffect(() => {
    if (!navDrawerOpen) return;
    const main = document.querySelector<HTMLElement>('.cds-main'), overflow = main?.style.overflow;
    if (main) main.style.overflow = 'hidden';
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); setNavDrawerOpen(false); } };
    window.addEventListener('keydown', close);
    return () => { window.removeEventListener('keydown', close); if (main) main.style.overflow = overflow || ''; };
  }, [navDrawerOpen]);
  const [toast, setToast] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  // 删除确认统一走 Dialog（替代原生 window.confirm，与重命名/分享撤销的风格一致）。
  const [pendingDeleteReport, setPendingDeleteReport] = useState<AcceptanceReport | null>(null);
  const [pendingDeleteFolder, setPendingDeleteFolder] = useState<ReportFolder | null>(null);
  const [kbConnections, setKbConnections] = useState<KnowledgeBaseConnection[]>([]);
  const [knowledgeDialogReport, setKnowledgeDialogReport] = useState<AcceptanceReport | null>(null);
  // 结论优先主页（2026-09-08 重做）：聚合与列表分开加载，聚合失败不拖垮台账。
  const [overviewState, setOverviewState] = useState<OverviewState>({ status: 'loading' });
  const [pipelineState, setPipelineState] = useState<PipelineState>({ status: 'loading' });
  /** 流水线请求的代次。后发的请求让先发的作废，防止慢响应盖掉新结果。 */
  const pipelineReqRef = useRef(0);
  /** 结论聚合请求的代次。同上——切项目 / 切档位时防止慢响应盖掉新结果。 */
  const overviewReqRef = useRef(0);
  const overviewLoadedGeneration = useRef(0);
  const [overviewDays, setOverviewDays] = useState<OverviewWindow>(readOverviewWindow);
  const [evidenceOrigin, setEvidenceOrigin] = useState<{ query: string; project: ProjectFilter; folder: FolderFilter; search: string; days: OverviewWindow; scroll: number; target: string } | null>(null);
  const overviewReturn = useRef<{ scroll: number; target: string; afterGeneration: number } | null>(null);
  useEffect(() => { sessionStorage.setItem('cds-report-overview-days', String(overviewDays)); }, [overviewDays]);
  useEffect(() => {
    if (!showOverview || overviewState.status !== 'ok' || !overviewReturn.current || overviewLoadedGeneration.current < overviewReturn.current.afterGeneration) return;
    const frame = requestAnimationFrame(() => {
      const saved = overviewReturn.current;
      if (!saved) return;
      document.querySelector('.cds-main')?.scrollTo({ top: saved.scroll });
      document.querySelector<HTMLElement>(`[data-report-cluster-target="${CSS.escape(saved.target)}"]`)?.focus({ preventScroll: true });
      overviewReturn.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [showOverview, overviewState]);

  const load = useCallback(async () => {
    const requestedProject = projectId;
    const generation = ++listGeneration.current;
    if (folderScope.current !== projectId) {
      folderScope.current = projectId; setFolders([]); setFoldersError(''); setState({ status: 'loading' });
    }
    setRefreshing(true); setReportsError('');
    const [reports, directory] = await Promise.allSettled([listReports(projectId || undefined), listReportFolders(projectId || undefined)]);
    if (generation !== listGeneration.current || currentProject.current !== requestedProject) return;
    if (directory.status === 'fulfilled') { setFolders(directory.value); setFoldersError(''); }
    else setFoldersError(directory.reason instanceof Error ? directory.reason.message : String(directory.reason));
    if (reports.status === 'fulfilled') setState({ status: 'ok', reports: reports.value });
    else {
      const err = reports.reason, apiErr = err instanceof ApiError ? err : null;
      const message = apiErr?.message ?? String(err);
      setReportsError(message);
      setState(current => current.status === 'ok' ? current : { status: 'error', message, transient: Boolean(apiErr?.transient) });
    }
    setRefreshing(false);
  }, [projectId]);

  const loadDirectReport = useCallback(async () => {
    const scope = JSON.stringify([centerView, projectId, reportParam]);
    if (centerView !== 'reports' || !reportParam || currentReportScope.current !== scope) return;
    const generation = ++reportReadGeneration.current;
    setDirectReportState({ scope, status: 'loading' });
    setSelected(current => current?.id === reportParam && (!projectId || current.projectId === projectId) ? current : null);
    try {
      const report = await getReport(reportParam);
      if (generation !== reportReadGeneration.current || currentReportScope.current !== scope) return;
      if (report.id !== reportParam) throw new Error('返回的报告编号与当前链接不一致，请重新读取。');
      if (projectId && report.projectId !== projectId) throw new Error('报告不属于当前项目，请使用报告所属项目的直达链接。');
      readingPosition.current.reportId = report.id;
      setSelected(report);
      // Reading a deep link must not turn a failed list request into a successful list.
      setState(current => current.status === 'ok'
        ? { status: 'ok', reports: [report, ...current.reports.filter(value => value.id !== report.id)] }
        : current);
      setDirectReportState({ scope, status: 'ok' });
    } catch (err) {
      if (generation !== reportReadGeneration.current || currentReportScope.current !== scope) return;
      setDirectReportState({ scope, status: 'error', message: `报告未能打开：${err instanceof Error ? err.message : String(err)}` });
    }
  }, [centerView, projectId, reportParam]);

  useEffect(() => {
    setActiveProjectFilter('all');
    setActiveFolder('all');
    setSelected(null);
    setNavDrawerOpen(false);
    void load();
    return () => { listGeneration.current++; };
  }, [load]);

  // 聚合作用域跟随「项目筛选」：URL 的 ?project= 优先；否则用筛选菜单的选择（self = 只看 CDS 自身）。
  const overviewScope = projectId || (activeProjectFilter === 'all' ? '' : activeProjectFilter === 'self' ? '__self__' : activeProjectFilter);
  const currentOverviewScope = useRef('');
  currentOverviewScope.current = JSON.stringify([centerView, overviewScope, overviewDays]);
  const loadOverview = useCallback(async () => {
    /*
     * 与流水线同一套代次保护：后发的请求让先发的作废。
     *
     * 快速切项目或切档位时会有两个请求在飞，慢的那个后回来就会盖掉新的——
     * 选中的是 A 项目，屏幕上却是 B 项目（或全局）的结论，而且不报错。
     * 上一轮只给 loadPipeline 加了这层保护，它的兄弟函数原样留着，
     * 又是「同一条判断只修了一面」（Codex review 抓到）。
     */
    const gen = (overviewReqRef.current += 1);
    const scope = JSON.stringify([centerView, overviewScope, overviewDays]);
    const superseded = (): boolean => overviewReqRef.current !== gen || currentOverviewScope.current !== scope;
    setOverviewState({ status: 'loading' });
    try {
      const overview = await fetchReportsOverview({ projectId: overviewScope || undefined, days: overviewDays });
      if (superseded()) return;
      overviewLoadedGeneration.current = gen;
      setOverviewState({ status: 'ok', overview });
    } catch (err) {
      if (superseded()) return;
      setOverviewState({ status: 'error', message: err instanceof ApiError ? err.message : String(err) });
    }
  }, [centerView, overviewScope, overviewDays]);
  /**
   * 拉流水线。`quiet` 用于「报告增删后的重算」：那种时候面板上已经有内容，
   * 再把状态打回 loading 会让整块图表凭空消失一下再回来，比不刷新还难看。
   * 首次进入没有内容可保留，才走 loading。
   */
  const loadPipeline = useCallback(async (quiet = false) => {
    // 这一次请求要的是哪一档。失败时用它判「静默保留」还不成立——见下面那段。
    const wantDays = overviewDays;
    /*
     * 代次号：**后发的请求一旦发出，先发的那个就作废**，无论它先回还是后回。
     *
     * 连点两下档位时会有两个请求在飞。慢的那个（7 天）如果后回来，会把快的那个
     * （30 天）的结果盖掉——按钮停在 30 天、数字却是 7 天的，而且不报错、没有任何
     * 陈旧提示（Codex review 抓到）。上一轮我只给失败路径加了「同档才保留」，
     * 成功路径原样直写，等于同一条判断只修了一面。
     *
     * 判据用代次而不是「回来的 recentDays 等不等于当前选中」：后者在两次都选同一档
     * （删报告触发的重算恰好与一次换档并发）时分不出先后，仍会用旧数据盖新数据。
     */
    const gen = (pipelineReqRef.current += 1);
    const scope = currentOverviewScope.current;
    const superseded = (): boolean => pipelineReqRef.current !== gen || currentOverviewScope.current !== scope;
    if (!quiet) setPipelineState({ status: 'loading' });
    try {
      // 时间窗要真的传下去。首页渲染的是流水线，不是 overview——只把 days 喂给
      // fetchReportsOverview 的话，那三个按钮在首页只会换个选中底色，数字一个都不动
      // （Codex review 抓到）。口径与 overview 一致：只筛「最近完成」（墓碑），
      // 在途改动永远算在内。走向图是独立的 90 天层，各自在卡片上写明自己的区间。
      const { pipeline, series } = await fetchReportsPipeline({ recentDays: wantDays });
      if (superseded()) return;
      setPipelineState({ status: 'ok', pipeline, series });
    } catch (err) {
      /*
       * 静默刷新失败时保留原有内容：把一屏已经读得懂的图换成一行报错，对读者是净损失。
       *
       * 但「保留」只对**同一档**的刷新成立。换档失败还保留的话，按钮已经跳到「近 7 天」
       * 而屏幕上还是 30 天那份数据，既没报错也没有任何陈旧提示——按钮在撒谎
       *（Codex review 抓到）。所以再加一条：这次请求要的档位必须等于屏幕上那份数据
       * 实际所用的档位（后端在 pipeline.recentDays 里如实回传），否则一律把错误顶上来。
       */
      // 过期的失败同样不许盖掉新请求的结果：读者已经换到别的档，这条报错早已无关。
      if (superseded()) return;
      const sameWindow = (prev: PipelineState): boolean => prev.status === 'ok'
        && (prev.pipeline.recentDays ?? null) === (wantDays ?? null);
      setPipelineState((prev) => (quiet && sameWindow(prev)
        ? prev
        : { status: 'error', message: err instanceof ApiError ? err.message : String(err) }));
    }
  }, [overviewDays]);
  // 一律走 quiet：首挂时 pipelineState 本来就是 loading，该显示的骨架照常显示；
  // 之后切时间窗时不把已经读得懂的一屏图打回 loading（变化可感知 ≠ 内容凭空消失）。
  useEffect(() => { if (showOverview) void loadPipeline(true); }, [loadPipeline, showOverview]);

  // state 变化（新建 / 删除 / 移动报告）后重算聚合，保证头条与台账同源。
  // 流水线也必须一起重拉：它和头条是同一批数据的两个切面，只刷一个的话，
  // 删掉一份报告后台账少了一行、而上面的漏斗与走向还是旧的（Codex review 抓到）。
  useEffect(() => {
    if (centerView !== 'reports' || state.status !== 'ok') return;
    void loadOverview();
    if (showOverview) void loadPipeline(true);
  }, [loadOverview, loadPipeline, state, showOverview, centerView]);

  // Folder selection is independent of the report deep-link request.
  useEffect(() => {
    if (state.status !== 'ok') return;
    if (folderParam && folders.some((f) => f.id === folderParam)) {
      setActiveFolder((prev) => (prev === folderParam ? prev : folderParam));
    }
  }, [state, folders, folderParam]);

  // A newly archived report need not exist in the already loaded list. Deep links read the actual report directly.
  useEffect(() => {
    if (centerView === 'reports' && reportParam) {
      // 刚从清单点开的报告手上已经有完整元数据，不必再读一遍；读失败反而会盖住能看的报告。
      if (alreadyOpened.current === reportParam) alreadyOpened.current = '';
      else void loadDirectReport();
    } else {
      const leavingReader = Boolean(selectedRef.current);
      setDirectReportState(null); setSelected(null);
      // 浏览器后退也走这里：和点返回按钮一样回到原来的滚动位置与那一行。
      if (leavingReader && centerView === 'reports') restoreReadingPosition();
    }
    return () => { reportReadGeneration.current++; };
  }, [loadDirectReport, centerView, reportParam]);

  // 项目列表用于关联下拉 + 当前项目名展示（best-effort，失败不阻断）。
  useEffect(() => {
    let cancelled = false;
    apiRequest<{ projects?: ProjectLite[] }>('/api/projects')
      .then((res) => { if (!cancelled) setProjects(res.projects ?? []); })
      .catch(() => { if (!cancelled) setProjects([]); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    listKnowledgeBaseConnections()
      .then((connections) => { if (!cancelled) setKbConnections(connections); })
      .catch(() => { if (!cancelled) setKbConnections([]); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!toast) return undefined;
    const t = window.setTimeout(() => setToast(''), 3000);
    return () => window.clearTimeout(t);
  }, [toast]);

  const projectName = useMemo(() => {
    if (!projectId) return '';
    const p = projects.find((x) => x.id === projectId);
    return p ? (p.name || p.slug || p.id) : projectId;
  }, [projectId, projects]);

  const allReports = state.status === 'ok' ? state.reports : [];
  // 监控告警是系统自动写的，没有验收结论；和验收报告混排时，一次抖动就能把真正的报告挤出首屏。
  const eventsSection = !showOverview && (searchParams.get('view') === 'events' || Boolean(monitorTarget) || Boolean(selected?.monitorEvent));
  const sectionReports = useMemo(() => allReports.filter((r) => Boolean(r.monitorEvent) === eventsSection), [allReports, eventsSection]);
  const projectFilteredReports = useMemo(() => {
    if (activeProjectFilter === 'all') return sectionReports;
    if (activeProjectFilter === 'self') return sectionReports.filter((r) => !r.projectId);
    return sectionReports.filter((r) => r.projectId === activeProjectFilter);
  }, [sectionReports, activeProjectFilter]);

  // 文件夹与项目筛选联动（与 CreateReportDialog 同一防御）：全局页加载的是所有项目的
  // 文件夹，若不按当前项目筛选过滤，切到某个项目后仍会渲染其它项目的文件夹树
  // （跨项目串扰，2026-07-10 用户反馈）。'self' 只看无项目归属（CDS 自身）的文件夹。
  const scopedFolders = useMemo(() => {
    // 只装着另一块内容的文件夹（例如只有监控告警的「监控事件」）在这里必然是 0，列出来只会让人点空。
    const here = new Set(sectionReports.map((r) => r.folderId)), anywhere = new Set(allReports.map((r) => r.folderId));
    const relevant = folders.filter((f) => here.has(f.id) || !anywhere.has(f.id) || folders.some((child) => child.parentId === f.id));
    if (activeProjectFilter === 'all') return relevant;
    if (activeProjectFilter === 'self') return relevant.filter((f) => !f.projectId);
    return relevant.filter((f) => (f.projectId || null) === activeProjectFilter);
  }, [folders, activeProjectFilter, sectionReports, allReports]);

  const visibleReports = useMemo(() => {
    if (activeFolder === 'all') return projectFilteredReports;
    if (activeFolder === 'none') return projectFilteredReports.filter((r) => !r.folderId);
    if (activeFolder === 'recent') {
      const since = Date.now() - 7 * 24 * 60 * 60 * 1000;
      return projectFilteredReports.filter((r) => {
        const created = new Date(r.createdAt).getTime();
        return !Number.isNaN(created) && created >= since;
      });
    }
    if (activeFolder === 'older') {
      // 「30 天前」视图：给巡检/日报类只增不减的报告一个批量清理入口。
      const before = Date.now() - THIRTY_DAYS_MS;
      return projectFilteredReports.filter((r) => {
        const created = new Date(r.createdAt).getTime();
        return !Number.isNaN(created) && created < before;
      });
    }
    if (activeFolder === 'shared') return projectFilteredReports.filter((r) => Boolean(r.shareToken));
    // 「不通过」视图必须和台账行读同一个判据：行里按生效结论显示「未通过」，
    // 这里却筛原始 verdict 的话，正是那份让首屏判红的报告会被这个视图藏起来，
    // 徽章还显示 0——点进「不通过」看到空列表（Codex review 抓到）。
    if (activeFolder === 'failed') return projectFilteredReports.filter((r) => effectiveVerdict(r) === 'fail');
    return projectFilteredReports.filter((r) => r.folderId === activeFolder);
  }, [projectFilteredReports, activeFolder]);

  // 标题搜索：在当前项目 + 视图筛选之上再过滤；搜索时列表平铺展示命中项（不走文件夹树）。
  const searchedReports = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return visibleReports.filter((r) => (!q || r.title.toLowerCase().includes(q))
      && matchesClassification(r.classification, classificationFilters)
      && (!monitorTarget || r.monitorEvent?.targetId === monitorTarget));
  }, [visibleReports, searchQuery, searchParams]);
  const searching = searchQuery.trim().length > 0;

  const folderCounts = useMemo(() => {
    const m = new Map<string, number>();
    let unfiled = 0;
    let recent = 0;
    let older = 0;
    let shared = 0;
    let failed = 0;
    const since = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const before = Date.now() - THIRTY_DAYS_MS;
    for (const r of projectFilteredReports) {
      if (r.folderId) m.set(r.folderId, (m.get(r.folderId) ?? 0) + 1);
      else unfiled += 1;
      const created = new Date(r.createdAt).getTime();
      if (!Number.isNaN(created) && created >= since) recent += 1;
      if (!Number.isNaN(created) && created < before) older += 1;
      if (r.shareToken) shared += 1;
      if (effectiveVerdict(r) === 'fail') failed += 1;
    }
    return { byFolder: m, unfiled, recent, older, shared, failed, total: projectFilteredReports.length };
  }, [projectFilteredReports]);

  const projectCounts = useMemo(() => {
    const m = new Map<string, number>();
    let self = 0;
    for (const r of sectionReports) {
      if (r.projectId) m.set(r.projectId, (m.get(r.projectId) ?? 0) + 1);
      else self += 1;
    }
    return { byProject: m, self, total: sectionReports.length };
  }, [sectionReports]);

  const folderCreateProjectId = useMemo(() => {
    if (projectId) return projectId;
    if (activeProjectFilter === 'all' || activeProjectFilter === 'self') return null;
    return activeProjectFilter;
  }, [projectId, activeProjectFilter]);

  const handleProjectFilterChange = useCallback((next: ProjectFilter) => {
    reportReadGeneration.current++;
    setDirectReportState(null);
    setActiveProjectFilter(next);
    setActiveFolder((current) => (isReportSystemView(current) ? current : 'all'));
    setSelected(null);
    setNavDrawerOpen(false);
    if (reportParam) setSearchParams(current => { const params = new URLSearchParams(current); params.delete('report'); return params; }, { replace: true });
  }, [reportParam, setSearchParams]);

  /** 打开的报告写进网址：刷新还在、链接能直接发人、浏览器后退回到清单而不是离开验收中心。 */
  const openReport = useCallback((report: AcceptanceReport) => {
    reportReadGeneration.current++;
    setDirectReportState(null);
    setNavDrawerOpen(false);
    // 网址更新是过渡更新（见 App.tsx 的 v7_startTransition）。报告放进同一次过渡，两者才会一起提交：
    // 先显示报告会让清单高度先塌成 0，后退时的滚动位置就被记成了 0；换报告时也会闪一下空白。
    startTransition(() => setSelected(report));
    if (reportParam === report.id) return;
    alreadyOpened.current = report.id;
    // 阅读中换一份报告只替换当前这条历史，后退一次就回清单，不用逐份退。
    setSearchParams(current => { const params = new URLSearchParams(current); params.set('report', report.id); return params; },
      reportParam ? { replace: true, state: openedFromList ? { reportFromList: true } : null } : { state: { reportFromList: true } });
  }, [reportParam, openedFromList, setSearchParams]);
  const handleSelectReport = useCallback((report: AcceptanceReport) => {
    if (!selected) readingPosition.current = { scroll: document.querySelector('.cds-main')?.scrollTop || 0, reportId: report.id };
    openReport(report);
  }, [selected, openReport]);
  const leaveReportUrl = useCallback(() => {
    if (!reportParam) return;
    if (openedFromList) navigate(-1);
    else {
      const fromEvent = Boolean(selectedRef.current?.monitorEvent);
      setSearchParams(current => { const next = new URLSearchParams(current); next.delete('report'); if (fromEvent) next.set('view', 'events'); return next; }, { replace: true });
    }
  }, [reportParam, openedFromList, navigate, setSearchParams]);
  const leaveReportUrlRef = useRef(leaveReportUrl);
  leaveReportUrlRef.current = leaveReportUrl;
  const closeReport = () => {
    reportReadGeneration.current++;
    setDirectReportState(null);
    setSelected(null);
    setNavDrawerOpen(false);
    leaveReportUrl();
    restoreReadingPosition();
  };
  /** 面包屑回到某一层目录：离开报告，并把清单收窄到那一层。 */
  const openDirectory = (project: ProjectFilter, folder: FolderFilter, section: ReportSection = eventsSection ? 'events' : 'reports') => {
    reportReadGeneration.current++;
    setDirectReportState(null);
    setSelected(null);
    setNavDrawerOpen(false);
    setSearchQuery('');
    setActiveProjectFilter(project);
    setActiveFolder(folder);
    readingPosition.current = { scroll: 0, reportId: '' };
    document.querySelector('.cds-main')?.scrollTo({ top: 0 });
    const next = new URLSearchParams(searchParams);
    for (const key of ['report', 'folder', 'view', 'target']) next.delete(key);
    if (section !== 'reports') next.set('view', section);
    if (next.toString() !== searchParams.toString()) setSearchParams(next);
    restoreReadingPosition();
  };

  const rememberReportActionOrigin = useCallback(() => {
    reportActionOrigin.current = navDrawerOpen
      ? document.querySelector<HTMLElement>('button[aria-label="打开报告目录"]')
      : document.querySelector<HTMLElement>('[aria-haspopup="menu"][aria-expanded="true"],[data-report-filter][aria-expanded="true"]');
  }, [navDrawerOpen]);
  const restoreReportActionFocus = (event: Event) => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && !(event.target instanceof HTMLElement && event.target.contains(active))) return;
    const candidates = [reportActionOrigin.current, document.querySelector<HTMLElement>('button[aria-label="打开报告目录"]'), document.querySelector<HTMLElement>('#reports-ledger h2')];
    const target = candidates.find(node => node?.isConnected && node.getClientRects().length && !node.matches(':disabled, [aria-disabled="true"]') && !node.closest('[inert]'));
    if (target) { event.preventDefault(); target.focus({ preventScroll: true }); }
  };

  // 从列表发起的弹窗动作先关移动端抽屉：抽屉 z-[90] 高于 Dialog(z-50)，不关的话
  // 删除确认/重命名/新建文件夹弹窗会被抽屉整体盖住（Codex review P2）。z-index 刻度
  // 不回头抬高抽屉（见 .claude/rules/cds-theme-tokens.md §4 已知取舍），桌面路径无感。
  const requestDeleteReport = useCallback((report: AcceptanceReport) => {
    rememberReportActionOrigin();
    setNavDrawerOpen(false);
    setPendingDeleteReport(report);
  }, [rememberReportActionOrigin]);
  const requestDeleteFolder = useCallback((folder: ReportFolder) => {
    if (foldersError) { setToast('目录尚未确认，请先重试读取目录'); return; }
    rememberReportActionOrigin();
    setNavDrawerOpen(false);
    setPendingDeleteFolder(folder);
  }, [foldersError, rememberReportActionOrigin]);
  const requestRenameFolder = useCallback((folder: ReportFolder) => {
    if (foldersError) { setToast('目录尚未确认，请先重试读取目录'); return; }
    rememberReportActionOrigin();
    setNavDrawerOpen(false);
    setRenamingFolder(folder);
  }, [foldersError, rememberReportActionOrigin]);
  const requestCreateFolder = useCallback(() => {
    if (foldersError) { setToast('目录尚未确认，请先重试读取目录'); return; }
    rememberReportActionOrigin();
    setNavDrawerOpen(false);
    setFolderCreateOpen(true);
  }, [foldersError, rememberReportActionOrigin]);

  const handleCreated = useCallback((report: AcceptanceReport) => {
    if (currentProject.current !== projectId) return;
    setCreateOpen(false);
    setToast(`已创建报告「${report.title}」`);
    setState((cur) => (cur.status === 'ok' ? { status: 'ok', reports: [report, ...cur.reports] } : cur));
    openReport(report);
  }, [projectId, openReport]);

  const handleDelete = useCallback(async (report: AcceptanceReport) => {
    try {
      await deleteReport(report.id);
      setToast(`已删除报告「${report.title}」`);
      setState((cur) => (cur.status === 'ok' ? { status: 'ok', reports: cur.reports.filter((r) => r.id !== report.id) } : cur));
      // 正在读的就是它：连同网址里的报告编号一起退掉，否则刷新会去找一份已删除的报告。
      if (selectedRef.current?.id === report.id) { setSelected(null); leaveReportUrlRef.current(); }
    } catch (err) {
      setToast(`删除失败：${err instanceof ApiError ? err.message : String(err)}`);
    }
  }, []);

  const handleMove = useCallback(async (report: AcceptanceReport, folderId: string | null) => {
    if (foldersError) { setToast('目录尚未确认，请先重试读取目录'); return; }
    try {
      const updated = await moveReportToFolder(report.id, folderId);
      setState((cur) => (cur.status === 'ok'
        ? { status: 'ok', reports: cur.reports.map((r) => (r.id === report.id ? updated : r)) }
        : cur));
      setSelected((cur) => (cur?.id === report.id ? updated : cur));
      const fname = folderId ? folders.find((f) => f.id === folderId)?.name ?? '文件夹' : '未归类';
      setToast(`已移动「${report.title}」到「${fname}」`);
    } catch (err) {
      setToast(`移动失败：${err instanceof ApiError ? err.message : String(err)}`);
    }
  }, [folders, foldersError]);

  // 复制「直达链接」：点了直接落到该报告（带 project/folder 上下文）。
  const handleCopyLink = useCallback(async (report: AcceptanceReport) => {
    const params = new URLSearchParams();
    if (projectId) params.set('project', projectId);
    if (report.folderId) params.set('folder', report.folderId);
    params.set('report', report.id);
    const url = `${window.location.origin}/reports?${params.toString()}`;
    try {
      await navigator.clipboard.writeText(url);
      setToast('已复制直达链接');
    } catch {
      // 剪贴板不可用时退化为把链接显示在 toast，便于手动复制。
      setToast(url);
    }
  }, [projectId]);

  const openMapImport = useCallback((report: AcceptanceReport, connection?: KnowledgeBaseConnection) => {
    const targetConnection = connection
      ?? kbConnections.find((item) => item.status === 'active' && item.partnerKind === 'map' && item.partnerBaseUrl);
    if (!targetConnection?.partnerBaseUrl) {
      setKnowledgeDialogReport(report);
      return;
    }
    try {
      const targetUrl = buildMapReportImportUrl({
        mapBaseUrl: targetConnection.partnerBaseUrl,
        reportId: report.id,
        projectId: report.projectId,
        cdsSourceBaseUrl: window.location.origin,
      });
      const opened = window.open(targetUrl, '_blank');
      if (!opened) {
        setToast('浏览器拦截了新窗口，请允许弹窗后重试');
        return;
      }
      opened.opener = null;
      setToast(`已交给「${targetConnection.partnerName || targetConnection.name}」保存，MAP 将使用当前登录账号写入我的知识库`);
    } catch {
      setToast('MAP 连接地址无效，请到系统设置重新绑定');
      setKnowledgeDialogReport(report);
    }
  }, [kbConnections]);

  const handleCreateFolder = useCallback(async (name: string): Promise<boolean> => {
    if (foldersError) { setToast('目录尚未确认，请先重试读取目录'); return false; }
    try {
      const folder = await createReportFolder(name, folderCreateProjectId);
      setFolders((cur) => [...cur, folder]);
      setActiveFolder((current) => (isReportSystemView(current) ? current : 'all'));
      setToast(`已新建文件夹「${folder.name}」`);
      return true;
    } catch (err) {
      setToast(`新建文件夹失败：${err instanceof ApiError ? err.message : String(err)}`);
      return false;
    }
  }, [folderCreateProjectId, foldersError]);

  const handleRenameFolder = useCallback(async (folder: ReportFolder, name: string): Promise<boolean> => {
    if (foldersError) { setToast('目录尚未确认，请先重试读取目录'); return false; }
    try {
      const updated = await renameReportFolder(folder.id, name);
      setFolders((cur) => cur.map((item) => (item.id === updated.id ? updated : item)));
      setToast(`已重命名文件夹「${updated.name}」`);
      return true;
    } catch (err) {
      setToast(`重命名文件夹失败：${err instanceof ApiError ? err.message : String(err)}`);
      return false;
    }
  }, [foldersError]);

  const handleDeleteFolder = useCallback(async (folder: ReportFolder): Promise<void> => {
    if (foldersError) { setToast('目录尚未确认，请先重试读取目录'); return; }
    try {
      await deleteReportFolder(folder.id);
      const nextParentId = folder.parentId ?? null;
      setFolders((cur) => cur
        .filter((item) => item.id !== folder.id)
        .map((item) => ((item.parentId ?? null) === folder.id ? { ...item, parentId: nextParentId } : item)));
      setState((cur) => (cur.status === 'ok'
        ? { status: 'ok', reports: cur.reports.map((report) => (report.folderId === folder.id ? { ...report, folderId: null } : report)) }
        : cur));
      setActiveFolder((current) => (current === folder.id ? 'all' : current));
      setToast(`已删除文件夹「${folder.name}」`);
    } catch (err) {
      setToast(`删除文件夹失败：${err instanceof ApiError ? err.message : String(err)}`);
    }
  }, [foldersError]);

  const inspectionFromAllProjects = useRef(false);
  const changeCenterView = (nextView: AcceptanceView): void => {
    reportReadGeneration.current++;
    setDirectReportState(null);
    overviewReturn.current = null;
    const next = new URLSearchParams(searchParams);
    if (nextView === 'reports') {
      next.delete('view');
      // 巡检必须落在某个项目上；从「全部项目」进去的，返回时仍回到「全部项目」。
      if (inspectionFromAllProjects.current) next.delete('project');
    } else {
      next.set('view', nextView);
      if (centerView === 'reports') {
        inspectionFromAllProjects.current = !projectId && activeProjectFilter === 'all';
        // 已经筛过项目，或者本来就只有一个项目时，不让用户再选一遍。
        const scoped = projectId ? undefined : projects.find((project) => project.id === activeProjectFilter) ?? (projects.length === 1 ? projects[0] : undefined);
        if (scoped) next.set('project', scoped.id);
      }
    }
    next.delete('report'); next.delete('task'); next.delete('case');
    setSelected(null);
    setNavDrawerOpen(false);
    setSearchParams(next);
  };

  const changeAcceptanceProject = (id: string): void => {
    reportReadGeneration.current++;
    setDirectReportState(null);
    setSelected(null);
    setNavDrawerOpen(false);
    const next = new URLSearchParams(searchParams);
    next.set('project', id);
    next.delete('task'); next.delete('case'); next.delete('report');
    setSearchParams(next);
  };

  // 面包屑从验收中心往下：项目（全局页才有）、逐级文件夹。阅读时最后一级就是报告所在目录，也能点回去；
  // 报告标题只在正文头部出现一次，不在这里重复。
  const directoryCrumbs: CrumbItem[] = [];
  if (centerView !== 'reports') directoryCrumbs.push({ label: '功能巡检' });
  else if (showOverview) directoryCrumbs.push({ label: '验收概况' });
  else {
    if (eventsSection) directoryCrumbs.push({ label: '监控告警', onSelect: () => openDirectory('all', 'all') });
    const crumbProject: ProjectFilter = projectId ? 'all' : selected ? selected.projectId || 'self' : activeProjectFilter;
    if (crumbProject !== 'all') {
      const owner = projects.find((project) => project.id === crumbProject);
      directoryCrumbs.push({ label: crumbProject === 'self' ? 'CDS 自身' : owner?.name || owner?.slug || crumbProject, onSelect: () => openDirectory(crumbProject, 'all') });
    }
    const crumbFolder = selected ? selected.folderId ?? (folders.length && !eventsSection ? 'none' : 'all') : activeFolder;
    if (isReportSystemView(crumbFolder)) {
      if (crumbFolder !== 'all') directoryCrumbs.push({ label: REPORT_SYSTEM_VIEW_DEFINITIONS.find((view) => view.id === crumbFolder)!.label, onSelect: () => openDirectory(crumbProject, crumbFolder) });
    } else {
      const chain: ReportFolder[] = [];
      for (let folder = folders.find((item) => item.id === crumbFolder); folder && !chain.includes(folder); folder = folders.find((item) => item.id === folder!.parentId)) chain.unshift(folder);
      for (const folder of chain) directoryCrumbs.push({ label: folder.name, onSelect: () => openDirectory(crumbProject, folder.id) });
    }
  }
  const reportsRoot: CrumbItem = { label: '验收中心' };
  if (centerView !== 'reports') reportsRoot.onSelect = () => changeCenterView('reports');
  else if (selected || directoryCrumbs.length) reportsRoot.onSelect = () => openDirectory('all', 'all', 'reports');
  directoryCrumbs.forEach((item, index) => { item.desktopOnly = index < directoryCrumbs.length - 1; });
  if (!selected && directoryCrumbs.length) delete directoryCrumbs[directoryCrumbs.length - 1].onSelect;

  return (
    <AppShell
      active="reports"
      topbar={(
        <TopBar
          left={<Crumb items={[
            { label: 'CDS', href: '/project-list' },
            ...(projectId ? [{ label: projectName || projectId, href: `/branches/${encodeURIComponent(projectId)}` }] : []),
            reportsRoot,
            ...directoryCrumbs,
          ]} />}
          right={(
            <>
              <PaletteHint />
              {centerView === 'reports' && !selected && showOverview ? (
                <div className="hidden items-center gap-0.5 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] p-0.5 md:inline-flex" role="group" aria-label="结论时间窗">
                  {OVERVIEW_WINDOWS.map((d) => (
                    <button
                      key={d}
                      type="button"
                      className={`h-7 rounded px-2 text-xs font-medium transition-colors ${overviewDays === d ? 'bg-[hsl(var(--accent))] text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                      aria-pressed={overviewDays === d}
                      onClick={() => setOverviewDays(d)}
                    >
                      近 {d} 天
                    </button>
                  ))}
                </div>
              ) : null}
              {centerView === 'reports' ? <>
                {!selected && !showOverview ? <Button variant="ghost" size="sm" title="通过率、覆盖和走向" onClick={() => setSection('overview')}><ChartColumn />验收概况</Button> : null}
                {!selected ? <Button variant="ghost" size="sm" title="用同一张清单定期检查重要功能" onClick={() => changeCenterView('templates')}><ClipboardList />功能巡检</Button> : null}
                <Button variant="outline" size="sm" disabled={refreshing || directReport?.status === 'loading'} onClick={() => { void load(); if (reportParam) void loadDirectReport(); }}><RefreshCw />{refreshing || directReport?.status === 'loading' ? '刷新中' : '刷新'}</Button>
                <Button size="sm" onClick={() => setCreateOpen(true)}><Plus />新建报告</Button>
              </> : null}
            </>
          )}
        />
      )}
    >
      <Workspace fluid className={selected || centerView !== 'reports' ? 'cds-workspace--fill' : undefined}>
        <div className={ACCEPTANCE_LAYOUT_CLASS}>
          {centerView !== 'reports' ? <AcceptanceWorkspace key={projectId} projectId={projectId} projects={projects} view={centerView} onProjectChange={changeAcceptanceProject} onViewChange={changeCenterView} onBack={() => changeCenterView('reports')} /> : null}
          {centerView === 'reports' ? <>
          {toast ? (
            <div className="shrink-0 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-2 text-sm">{toast}</div>
          ) : null}

          {foldersError ? <div role="alert" className="flex flex-wrap items-center gap-2 text-sm"><span className="min-w-0 flex-1 break-words">目录信息未确认，报告仍可阅读；移动和目录操作暂不可用。{foldersError}</span><Button variant="outline" size="sm" disabled={refreshing} onClick={() => void load()}>重试读取目录</Button></div> : null}
          {reportsError && state.status === 'ok' ? <div role="alert" className="flex flex-wrap items-center gap-2 text-sm"><span className="min-w-0 flex-1 break-words">报告刷新失败，以下保留上次读取结果。{reportsError}</span><Button variant="outline" size="sm" disabled={refreshing} onClick={() => void load()}>重试读取报告</Button></div> : null}
          {directReport?.status === 'loading' && !selected ? <LoadingBlock label="正在打开验收报告" /> : null}
          {directReport?.status === 'error' ? <div role="alert" className="space-y-2"><ErrorBlock message={directReport.message || '报告未能打开，请重新读取。'} /><Button variant="outline" onClick={() => void loadDirectReport()}>重试打开报告</Button></div> : null}
          {state.status === 'loading' && !selected && directReport?.status !== 'loading' ? <ReportsSkeleton overview={showOverview} /> : null}
          {state.status === 'error' ? <div role="alert" className="space-y-2"><ErrorBlock message={selected ? `报告清单未读取成功，当前报告仍可阅读。${state.message}` : state.transient ? '报告暂时无法读取，请稍后重试。' : state.message} /><Button data-reports-retry variant="outline" disabled={refreshing} onClick={() => void load()}>重试读取报告</Button></div> : null}

          {state.status === 'ok' && !selected && !showOverview && overviewState.status === 'error' ? <div role="alert" className="flex flex-wrap items-center gap-2 text-sm"><span className="min-w-0 flex-1 break-words">版本关系汇总未读取成功，当前保留原始报告清单，暂不折叠历史版本。{overviewState.message}</span><Button size="sm" variant="outline" onClick={() => void loadOverview()}>重试版本汇总</Button></div> : null}
          {state.status === 'ok' ? <div className={selected ? 'hidden' : undefined}>
            <ReportsHome
              key={eventsSection ? 'events' : 'reports'}
              eventsSection={eventsSection}
              sectionTotal={sectionReports.length}
              eventCount={allReports.length - allReports.filter((report) => !report.monitorEvent).length}
              onSectionChange={setSection}
              lead={evidenceOrigin && !showOverview ? <Button variant="ghost" size="sm" className="h-7" onClick={() => {
                overviewReturn.current = { scroll: evidenceOrigin.scroll, target: evidenceOrigin.target, afterGeneration: overviewReqRef.current + 1 };
                setActiveProjectFilter(evidenceOrigin.project); setActiveFolder(evidenceOrigin.folder);
                setSearchQuery(evidenceOrigin.search); setOverviewDays(evidenceOrigin.days);
                setSearchParams(evidenceOrigin.query, { replace: true }); setEvidenceOrigin(null);
              }}><ArrowLeft />返回原验收概况</Button> : null}
              classification={classificationFilters}
              onClassificationChange={setClassificationFilters}
              monitorTarget={monitorTarget}
              onClearUrlFilters={(keys = ['categories', 'systems', 'environments', 'target', 'folder']) => setSearchParams(current => {
                const next = new URLSearchParams(current);
                for (const key of keys) next.delete(key);
                if (eventsSection) next.set('view', 'events');
                return next;
              }, { replace: true })}
              showOverview={showOverview}
              onRememberOverview={(target) => setEvidenceOrigin({ query: searchParams.toString(), project: activeProjectFilter, folder: activeFolder, search: searchQuery, days: overviewDays, scroll: document.querySelector('.cds-main')?.scrollTop || 0, target })}
              folderActionsAvailable={!foldersError}
              onShowReports={(clearFilters = false) => setSearchParams(current => {
                const next = new URLSearchParams(current); next.delete('view');
                if (clearFilters) for (const key of ['categories', 'systems', 'environments', 'target']) next.delete(key);
                return next;
              }, { replace: true })}
              overviewState={overviewState}
              pipelineState={pipelineState}
              // 「全局」= 既没有 URL 的 ?project=，筛选也停在「全部项目」。
              // 只有这时首页才是跨项目流水线；否则读者已经选定了一个项目，该看明细。
              isGlobalScope={!projectId && activeProjectFilter === 'all'}
              // 下钻要走和筛选菜单同一条路：那条路会把选中的文件夹复位。
              // 只设项目筛选的话，读者手上若停着另一个项目的文件夹，下钻过去
              // 台账会是空的——而他刚点的就是那个项目（Codex review 抓到）。
              onOpenProject={handleProjectFilterChange}
              onRetryOverview={() => { void loadOverview(); void loadPipeline(); }}
              allReports={allReports}
              reports={searchedReports}
              folders={folders}
              scopedFolders={scopedFolders}
              projects={projects}
              projectCounts={projectCounts}
              folderCounts={folderCounts}
              activeProjectFilter={activeProjectFilter}
              activeFolder={activeFolder}
              searchQuery={searchQuery}
              onSearchChange={setSearchQuery}
              showProjectFilter={!projectId}
              onProjectFilterSelect={handleProjectFilterChange}
              onFilterSelect={setActiveFolder}
              onCreateFolder={requestCreateFolder}
              onCreate={() => setCreateOpen(true)}
              onSelect={handleSelectReport}
              onDelete={requestDeleteReport}
              onMove={handleMove}
              onCopy={handleCopyLink}
              onSync={openMapImport}
              onManageConnections={setKnowledgeDialogReport}
            />
          </div> : null}

          {selected ? (
            <div className="flex min-h-0 flex-1 flex-col">
              {/* 目录只在真没有报告时才收起。搜索或筛选没有命中也要留着，否则输入框跟着消失，用户没法改回来。 */}
              <ReportSplitPane list={allReports.length > 0 ? (
                    <ReportList
                      folderActionsAvailable={!foldersError}
                      foldersConfirmed={!foldersError}
                      reports={searchedReports}
                      folders={scopedFolders}
                      projects={projects}
                      projectCounts={projectCounts}
                      activeProjectFilter={activeProjectFilter}
                      counts={folderCounts}
                      activeFilter={activeFolder}
                      selectedId={selected?.id ?? null}
                      searchQuery={searchQuery}
                      searching={searching}
                      onSearchChange={setSearchQuery}
                      groupByProject={!projectId && activeProjectFilter === 'all'}
                      onSelect={handleSelectReport}
                      onDelete={requestDeleteReport}
                      onMove={handleMove}
                      onCopy={handleCopyLink}
                      onSync={openMapImport}
                      onManageConnections={setKnowledgeDialogReport}
                      onProjectFilterSelect={handleProjectFilterChange}
                      onFilterSelect={setActiveFolder}
                      onCreateFolder={requestCreateFolder}
                      onRenameFolderRequest={requestRenameFolder}
                      onDeleteFolder={requestDeleteFolder}
                      showProjectFilter={!projectId}
                      className={selected ? 'hidden lg:flex' : undefined}
                    />
                ) : null}>
                <ReportViewer onClassified={(updated) => { setSelected(current => current?.id === updated.id ? updated : current); setState(cur => cur.status === 'ok' ? { ...cur, reports: cur.reports.map(r => r.id === updated.id ? updated : r) } : cur); }} report={selected} onBack={closeReport} onOpenNav={() => setNavDrawerOpen(true)} onSync={openMapImport} />
              </ReportSplitPane>
              {/* 抽屉 z-[90]：全屏面板带（60-100），必须低于 dropdown/dialog portal（300），
                  否则抽屉内的文件夹菜单与重命名弹窗会被抽屉整体盖住（2026-07-09 修复，
                  刻度表见根 .claude/rules/cds-theme-tokens.md §4 新栈段） */}
              {selected && navDrawerOpen ? (
                <div className="fixed inset-0 z-[90] lg:hidden">
                  <button
                    type="button"
                    className="absolute inset-0 bg-black/30"
                    aria-label="关闭报告目录"
                    onClick={() => setNavDrawerOpen(false)}
                  />
                  <div ref={navPanel} role="dialog" aria-modal="true" aria-label="报告目录" className="absolute left-0 top-0 flex h-full w-[min(88vw,26.25rem)] flex-col border-r border-[hsl(var(--hairline))] bg-[hsl(var(--background))] shadow-2xl">
                    <div className="flex h-11 shrink-0 items-center justify-between border-b border-[hsl(var(--hairline))] px-3 text-sm font-medium">
                      <span>报告目录</span>
                      <Button variant="ghost" size="sm" className="min-h-[3.25rem]" aria-label="收起报告目录" onClick={() => setNavDrawerOpen(false)}>关闭</Button>
                    </div>
                    <ReportList
                      folderActionsAvailable={!foldersError}
                      foldersConfirmed={!foldersError}
                      reports={searchedReports}
                      folders={scopedFolders}
                      projects={projects}
                      projectCounts={projectCounts}
                      activeProjectFilter={activeProjectFilter}
                      counts={folderCounts}
                      activeFilter={activeFolder}
                      selectedId={selected?.id ?? null}
                      searchQuery={searchQuery}
                      searching={searching}
                      onSearchChange={setSearchQuery}
                      groupByProject={!projectId && activeProjectFilter === 'all'}
                      onSelect={handleSelectReport}
                      onDelete={requestDeleteReport}
                      onMove={handleMove}
                      onCopy={handleCopyLink}
                      onSync={openMapImport}
                      onManageConnections={setKnowledgeDialogReport}
                      onProjectFilterSelect={handleProjectFilterChange}
                      onFilterSelect={setActiveFolder}
                      onCreateFolder={requestCreateFolder}
                      onRenameFolderRequest={requestRenameFolder}
                      onDeleteFolder={requestDeleteFolder}
                      showProjectFilter={!projectId}
                      className="min-h-0 flex-1 rounded-none border-0"
                    />
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
          </> : null}
        </div>
      </Workspace>

      <CreateReportDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        projects={projects}
        folders={folders}
        defaultProjectId={projectId}
        defaultFolderId={!isReportSystemView(activeFolder) ? activeFolder : ''}
        onCreated={handleCreated}
      />
      <CreateFolderDialog
        onCloseAutoFocus={restoreReportActionFocus}
        open={folderCreateOpen}
        onOpenChange={setFolderCreateOpen}
        onCreate={handleCreateFolder}
      />
      <RenameFolderDialog
        onCloseAutoFocus={restoreReportActionFocus}
        folder={renamingFolder}
        onOpenChange={(open) => { if (!open) setRenamingFolder(null); }}
        onRename={handleRenameFolder}
      />
      <DeleteConfirmDialog
        onCloseAutoFocus={restoreReportActionFocus}
        open={Boolean(pendingDeleteReport)}
        title={`删除报告「${pendingDeleteReport?.title ?? ''}」？`}
        description="报告内容与截图资产会一并删除，无法恢复。"
        onOpenChange={(open) => { if (!open) setPendingDeleteReport(null); }}
        onConfirm={() => {
          if (pendingDeleteReport) void handleDelete(pendingDeleteReport);
          setPendingDeleteReport(null);
        }}
      />
      <DeleteConfirmDialog
        onCloseAutoFocus={restoreReportActionFocus}
        open={Boolean(pendingDeleteFolder)}
        title={`删除文件夹「${pendingDeleteFolder?.name ?? ''}」？`}
        description="其中的报告会移到未归类，子文件夹会上移一层，不会删除任何报告内容。"
        onOpenChange={(open) => { if (!open) setPendingDeleteFolder(null); }}
        onConfirm={() => {
          if (pendingDeleteFolder) void handleDeleteFolder(pendingDeleteFolder);
          setPendingDeleteFolder(null);
        }}
      />
      <KnowledgeBaseDialog
        report={knowledgeDialogReport}
        connections={kbConnections}
        onOpenChange={(open) => { if (!open) setKnowledgeDialogReport(null); }}
        onSync={openMapImport}
        onToast={setToast}
      />
    </AppShell>
  );
}

/**
 * 结论优先主页（未选中报告时的默认画面，2026-09-08 重做）。
 * 前三段由 ReportsOverviewPanel 渲染（结论头条 / 未通过与待决 / 覆盖缺口），
 * 第四段「报告台账」在这里：一级分类是标题合同的九类前缀，项目 / 文件夹 / 搜索降为筛选，
 * 默认折叠被取代的早期版本（同一验收目标只展示最新版，标「v3 · 取代 2 份」）。
 */
function ReportsHome({
  eventsSection, sectionTotal, eventCount, onSectionChange, lead, classification, onClassificationChange, monitorTarget, onClearUrlFilters,
  onRememberOverview, onShowReports, showOverview = false, folderActionsAvailable = true, overviewState, pipelineState, isGlobalScope, onOpenProject, onRetryOverview, allReports, reports, folders, scopedFolders, projects, projectCounts, folderCounts,
  activeProjectFilter, activeFolder, searchQuery, onSearchChange, showProjectFilter, onProjectFilterSelect, onFilterSelect,
  onCreateFolder, onCreate, onSelect, onDelete, onMove, onCopy, onSync, onManageConnections,
}: {
  eventsSection: boolean;
  sectionTotal: number;
  eventCount: number;
  onSectionChange: (section: ReportSection) => void;
  /** 从概况钻取过来时的返回入口，和页签同一行。 */
  lead: ReactNode;
  classification: ClassificationSelection;
  onClassificationChange: (value: ClassificationSelection) => void;
  monitorTarget: string;
  onClearUrlFilters: (keys?: string[]) => void;
  onShowReports: (clearFilters?: boolean) => void;
  onRememberOverview: (target: string) => void;
  showOverview?: boolean;
  folderActionsAvailable?: boolean;
  overviewState: OverviewState;
  pipelineState: PipelineState;
  isGlobalScope: boolean;
  onOpenProject: (projectId: string) => void;
  onRetryOverview: () => void;
  allReports: AcceptanceReport[];
  reports: AcceptanceReport[];
  folders: ReportFolder[];
  scopedFolders: ReportFolder[];
  projects: ProjectLite[];
  projectCounts: ProjectCounts;
  folderCounts: ReportCounts;
  activeProjectFilter: ProjectFilter;
  activeFolder: FolderFilter;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  showProjectFilter: boolean;
  onProjectFilterSelect: (f: ProjectFilter) => void;
  onFilterSelect: (f: FolderFilter) => void;
  onCreateFolder: () => void;
  onCreate: () => void;
  onSelect: (report: AcceptanceReport) => void;
  onDelete: (report: AcceptanceReport) => void;
  onMove: (report: AcceptanceReport, folderId: string | null) => void;
  onCopy: (report: AcceptanceReport) => void;
  onSync: (report: AcceptanceReport) => void;
  onManageConnections: (report: AcceptanceReport) => void;
}): JSX.Element {
  const [kindFilter, setKindFilter] = useState<string>('all');
  const [outcomeFilter, setOutcomeFilter] = useState<string>('all');
  const [showSuperseded, setShowSuperseded] = useState(false);
  const [page, setPage] = useState(0);
  const PAGE_SIZE = 20;

  const overview = overviewState.status === 'ok' ? overviewState.overview : null;
  const reportById = useMemo(() => new Map(allReports.map((r) => [r.id, r] as const)), [allReports]);
  const refById = useMemo(() => {
    const m = new Map<string, OverviewReportRef>();
    for (const ref of overview?.reports ?? []) m.set(ref.id, ref);
    // 被取代的早期版本也要进这张表：展开时它们同样要按真实前缀落进九类页签。
    // 少了这一行，展开后旧版整批掉进「其他」——页签计数虚高、点真实类目又看不到它们
    // （2026-09-09 富数据验收实测到的回归）。
    for (const ref of overview?.supersededReports ?? []) m.set(ref.id, ref);
    return m;
  }, [overview]);
  const kindFor = useCallback((report: AcceptanceReport) => refById.get(report.id)?.kind ?? (report.monitorEvent ? '其他' : parseReportMetadata(report).kind), [refById]);
  const supersededIds = useMemo(() => {
    const set = new Set<string>();
    for (const ref of overview?.reports ?? []) for (const id of ref.supersedes) set.add(id);
    return set;
  }, [overview]);
  const projectName = useCallback((id: string | null): string => {
    if (!id) return 'CDS 自身';
    const p = projects.find((x) => x.id === id);
    return p ? (p.name || p.slug || p.id) : id;
  }, [projects]);

  // 台账行：当前筛选（项目 / 文件夹 / 搜索）之上再按类型页签 + 版本折叠过滤。
  const kindCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of reports) {
      if (!showSuperseded && supersededIds.has(r.id)) continue;
      const kind = kindFor(r);
      m.set(kind, (m.get(kind) ?? 0) + 1);
    }
    return m;
  }, [reports, kindFor, supersededIds, showSuperseded]);
  const outcomeFor = useCallback((report: AcceptanceReport): string => report.monitorEvent?.state
    ?? refById.get(report.id)?.verdict ?? effectiveVerdict(report) ?? 'none', [refById]);
  const matchedRows = useMemo(() => reports
    .filter((r) => showSuperseded || !supersededIds.has(r.id))
    .filter((r) => kindFilter === 'all' || kindFor(r) === kindFilter)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [reports, kindFor, supersededIds, showSuperseded, kindFilter]);
  const ledgerRows = useMemo(() => (outcomeFilter === 'all' ? matchedRows : matchedRows.filter((r) => outcomeFor(r) === outcomeFilter)), [matchedRows, outcomeFor, outcomeFilter]);
  // 打开清单第一件事是「有没有没通过的」，所以常驻页签给结论；类型、文件夹、分类都进一个「筛选」。
  const outcomeTabs = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of matchedRows) counts.set(outcomeFor(r), (counts.get(outcomeFor(r)) ?? 0) + 1);
    const options: Array<[string, string]> = eventsSection
      ? [['open', '未恢复'], ['recovered', '已恢复'], ['drill', '演练']]
      : [['fail', '未通过'], ['conditional', '原则性通过'], ['pass', '通过'], ['none', '无结论']];
    return [{ id: 'all', label: '全部', count: matchedRows.length },
      ...options.map(([id, label]) => ({ id, label, count: counts.get(id) ?? 0 }))
        // 少见的档没有内容就不占位；正选中的那一档必须留着，否则空清单没有控件能解释。
        .filter((tab) => tab.count > 0 || tab.id === outcomeFilter || !['none', 'drill'].includes(tab.id))];
  }, [matchedRows, outcomeFor, outcomeFilter, eventsSection]);
  const totalVisible = ledgerRows.length;
  const pageCount = Math.max(1, Math.ceil(totalVisible / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = ledgerRows.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);
  const hiddenSuperseded = useMemo(() => reports.filter((r) => supersededIds.has(r.id)).length, [reports, supersededIds]);
  const kindTabs = useMemo(() => {
    const order = [...REPORT_KINDS, '其他'];
    return order.filter((k) => (kindCounts.get(k) ?? 0) > 0).map((k) => ({ kind: k, count: kindCounts.get(k) ?? 0 }));
  }, [kindCounts]);
  // 选中的类型在新作用域里一份都没有时，页签会被 kindTabs 摘掉（它只留 count > 0 的），
  // 而 ledgerRows 还照着它过滤：台账空着，界面上却没有任何选中的控件能解释或清掉它。
  // 判据在 resolveKindFilter 里，这里只负责接线。
  useEffect(() => {
    const next = resolveKindFilter(kindFilter, kindTabs);
    if (next === kindFilter) return;
    setKindFilter(next);
    setPage(0);
  }, [kindTabs, kindFilter]);

  const openById = useCallback((id: string) => {
    const r = reportById.get(id);
    if (r) onSelect(r);
  }, [reportById, onSelect]);
  const jumpTo = useCallback((anchor: 'clusters' | 'coverage' | 'ledger', clearFilters = false) => {
    const id = anchor === 'clusters' ? 'reports-clusters' : 'reports-coverage';
    if (anchor === 'ledger') {
      onShowReports(clearFilters);
      document.querySelector('.cds-main')?.scrollTo({ top: 0 });
      return;
    }
    requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }, [onShowReports]);
  // 「证据」= 把该对象的全部报告平铺进台账（搜索对象名），而不是只开最新一份。
  // 所有会把行挡住的筛选都要一起放开：类型页签、被取代版本、页码，以及文件夹与系统视图。
  // 少放开一个，链接上写着「N 份」点进去却是空台账——从「不通过」视图点开一份原则性通过的
  // 根因就正好命中这一格（predicate-and-wiring-discipline 形状 1：判据只盖住看得见的那一个）。
  const openCluster = useCallback((cluster: OverviewCluster) => {
    onRememberOverview(cluster.target);
    onSearchChange(cluster.target);
    onFilterSelect('all');
    setKindFilter('all');
    setOutcomeFilter('all');
    setShowSuperseded(true);
    setPage(0);
    window.setTimeout(() => jumpTo('ledger', true), 0);
  }, [onRememberOverview, onSearchChange, onFilterSelect, jumpTo]);

  const filterMenu = (
    <div className="flex items-center gap-1">
      {showProjectFilter ? (
        <ProjectFilterMenu projects={projects} counts={projectCounts} active={activeProjectFilter} onSelect={onProjectFilterSelect} />
      ) : null}
      <LedgerFilterPanel
        kinds={eventsSection ? [] : kindTabs}
        kind={kindFilter}
        onKindChange={(kind) => { setKindFilter(kind); setPage(0); }}
        folders={eventsSection ? [] : scopedFolders}
        counts={folderCounts}
        folder={activeFolder}
        onFolderChange={(folder) => { onFilterSelect(folder); setPage(0); }}
        onCreateFolder={onCreateFolder}
        showFolders={!eventsSection}
        classification={classification}
        onClassificationChange={(value) => { onClassificationChange(value); setPage(0); }}
      />
    </div>
  );
  // 生效中的筛选逐个摆出来，能单独去掉；清单变少时用户知道是哪一条挡住的。
  const activeFilters: Array<{ key: string; label: string; onRemove: () => void }> = [
    ...(kindFilter !== 'all' ? [{ key: 'kind', label: `类型：${kindFilter}`, onRemove: () => setKindFilter('all') }] : []),
    ...(activeFolder !== 'all' ? [{ key: 'folder', label: `范围：${REPORT_SYSTEM_VIEW_DEFINITIONS.find((view) => view.id === activeFolder)?.label ?? folders.find((folder) => folder.id === activeFolder)?.name ?? '文件夹'}`, onRemove: () => onFilterSelect('all') }] : []),
    ...classificationLabels(classification).map((item) => ({ key: `${item.field}:${item.value}`, label: item.label, onRemove: () => onClassificationChange({ ...classification, [item.field]: classification[item.field].filter((value) => value !== item.value) }) })),
    ...(monitorTarget ? [{ key: 'target', label: '只看当前监控目标', onRemove: () => onClearUrlFilters(['target']) }] : []),
  ];

  // 台账空 ≠ 整页空。首页那块流水线讲的是「有几条改动在跑、几条部署了还没验」——
  // 一份报告都没有的时候，那句「部署了没验收」恰恰是最该被看见的一句，而原来这个
  // early return 把整块流水线连同它一起吞掉了（Codex review 抓到）。
  // 所以只有在「既没有报告、也没有流水线可讲」时才整页让位给空状态。
  /*
   * 整页让位给空状态，只在**首页**且流水线「成功地报了零」时成立。
   *
   * 两处收窄，都是前几轮踩出来的：
   * 1. 加载中 / 加载失败不让位——那会把「正在汇总」与「汇总失败 + 重试」一起换成
   *    一张干净的空卡片，一次持续失败的聚合看起来就像本来就没有数据。
   * 2. **项目视图一律不让位**。这里原本写的是 `!isGlobalScope ||`，等于「选了项目就
   *    无条件允许让位」——于是一个还没有报告、但有最近合并记录的项目，打开它看到的是
   *    一张空卡片，而合并覆盖（包括「合并了一次都没验」）恰恰是那一屏最该看见的证据。
   *    那是我上一轮修空状态时自己引入的回归（Codex review 抓到）。
   *    项目视图的台账为空由台账自己那一格交代（它带新建入口），不牵连整页。
   */
  const pipelineSettledEmpty = isGlobalScope
    && pipelineState.status === 'ok'
    && pipelineState.pipeline.total.changes === 0;
  if (allReports.length === 0 && (!showOverview || pipelineSettledEmpty)) {
    return <EmptyReportsState onCreate={onCreate} filtered={false} filterMenu={filterMenu} />;
  }

  return (
    <div className="flex flex-col gap-6 pb-8">
      {/*
        首页（不选项目）= 跨项目流水线总览，服务老板 / 观察者 / 架构师的「纵观全局」。
        选中某个项目后才切到 ReportsOverviewPanel —— 那一屏是**项目明细**（结论优先），
        不再承担首页的职责。这是 2026-09-09 从需求重推的结论：首页的问题是「有哪几件
        事要我管」，不是「这一份报告结论如何」。
      */}
      {showOverview && (isGlobalScope ? (
        <>
          {pipelineState.status === 'loading' ? <LoadingBlock label="正在汇总验收流水线" /> : null}
          {pipelineState.status === 'error' ? (
            <div className="flex items-center justify-between gap-3 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-2 text-sm">
              <span className="text-muted-foreground">流水线汇总加载失败：{pipelineState.message}</span>
              <Button variant="outline" size="sm" onClick={onRetryOverview}><RefreshCw />重试</Button>
            </div>
          ) : null}
          {pipelineState.status === 'ok' ? (
            <PipelinePanel
              pipeline={pipelineState.pipeline}
              series={pipelineState.series}
              onOpenProject={onOpenProject}
            />
          ) : null}
        </>
      ) : (
        <>
          {overviewState.status === 'loading' ? <LoadingBlock label="正在汇总验收结论" /> : null}
          {overviewState.status === 'error' ? (
            <div className="flex items-center justify-between gap-3 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-2 text-sm">
              <span className="text-muted-foreground">结论汇总加载失败：{overviewState.message}</span>
              <Button variant="outline" size="sm" onClick={onRetryOverview}><RefreshCw />重试</Button>
            </div>
          ) : null}
          {overview ? (
            <ReportsOverviewPanel overview={overview} projectName={projectName} onOpenReport={openById} onOpenCluster={openCluster} onJump={jumpTo} />
          ) : null}
        </>
      ))}

      {showOverview ? null : <section id="reports-ledger" className={REPORTS_LEDGER.frame}>
        {/* 整页只有这一行工具：左边按结论切换（监控告警是末尾一格），右边搜索、项目、筛选。
            概况与巡检是另外的页面，入口在顶栏，不在清单上方再占一整行。 */}
        <div className={REPORTS_LEDGER.heading}>
          <h2 tabIndex={-1} className="sr-only">{eventsSection ? '监控告警清单' : '验收报告清单'}</h2>
          {lead}
          {eventsSection ? <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => onSectionChange('reports')}><ArrowLeft />验收报告</Button> : null}
          <div className="flex min-w-0 flex-wrap items-center gap-0.5" role="group" aria-label={eventsSection ? '告警状态' : '验收结论'}>
            {outcomeTabs.map((tab) => (
              <button key={tab.id} type="button" aria-pressed={outcomeFilter === tab.id} className={`inline-flex h-[1.875rem] shrink-0 items-center gap-1.5 rounded-md px-2.5 text-[0.78125rem] font-medium ${outcomeFilter === tab.id ? 'bg-[hsl(var(--accent))] text-foreground ring-1 ring-inset ring-[hsl(var(--foreground-muted)/0.35)]' : 'text-[hsl(var(--foreground-muted))] hover:text-foreground'}`} onClick={() => { setOutcomeFilter(tab.id); setPage(0); }}>
                {tab.label}<b className={`font-mono text-[0.6875rem] font-medium ${tab.count > 0 && (tab.id === 'fail' || tab.id === 'open') ? 'text-bad' : 'text-muted-foreground'}`}>{tab.count}</b>
              </button>
            ))}
          </div>
          {!eventsSection && eventCount > 0 ? (
            <button type="button" className="inline-flex h-[1.875rem] shrink-0 items-center gap-1.5 border-l border-[hsl(var(--hairline))] pl-3 pr-1 text-[0.78125rem] font-medium text-[hsl(var(--foreground-muted))] hover:text-foreground" title="监控自动生成的告警记录，不参与验收结论" onClick={() => onSectionChange('events')}>
              监控告警<b className="font-mono text-[0.6875rem] font-medium text-muted-foreground">{eventCount}</b>
            </button>
          ) : null}
          <div className="flex min-w-0 basis-full flex-wrap items-center gap-1 sm:flex-1 sm:basis-[24rem] sm:justify-end">
            <div className="flex h-7 min-w-[10rem] max-w-[18rem] flex-1 items-center gap-1.5 rounded-md border border-[hsl(var(--hairline))] bg-card px-2 transition-colors focus-within:border-primary/60">
              <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <input
                value={searchQuery}
                onChange={(event) => { onSearchChange(event.target.value); setPage(0); }}
                placeholder={eventsSection ? '搜索告警标题' : '搜索报告标题'}
                aria-label={eventsSection ? '搜索告警标题' : '搜索报告标题'}
                className="h-full w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              />
              {searchQuery ? (
                <button type="button" className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground" aria-label="清空搜索" title="清空搜索" onClick={() => onSearchChange('')}>
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>
            {filterMenu}
            {eventsSection ? <NotificationTemplateCatalog /> : null}
          </div>
          {activeFilters.length ? (
            <div className="flex basis-full flex-wrap items-center gap-1.5" role="group" aria-label="生效中的筛选">
              {activeFilters.map((filter) => (
                <button key={filter.key} type="button" className="inline-flex min-h-[1.5rem] items-center gap-1 rounded border border-[hsl(var(--hairline))] bg-card px-2 text-xs text-foreground hover:border-primary/60" aria-label={`去掉筛选 ${filter.label}`} onClick={() => { filter.onRemove(); setPage(0); }}>{filter.label}<X className="h-3 w-3 text-muted-foreground" /></button>
              ))}
              <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => { setKindFilter('all'); onFilterSelect('all'); onClearUrlFilters(); setPage(0); }}>清空筛选</Button>
            </div>
          ) : null}
        </div>
        {pageRows.length === 0 ? (
          <div className="flex flex-col items-center gap-3 px-4 py-10 text-center text-sm text-muted-foreground">
            {/* 「一份都还没有」与「筛掉了」是两回事：前者要给下一步动作，后者只要说清是筛的。 */}
            {sectionTotal === 0 ? (
              eventsSection ? <span>还没有监控告警。检查出现异常时，CDS 会自动在这里留一份记录。</span> : <>
                <span>还没有归档任何验收报告。</span>
                <Button size="sm" onClick={onCreate}><Plus />新建报告</Button>
              </>
            ) : (
              <span>当前筛选下没有报告</span>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className={REPORTS_LEDGER.table}>
              <thead className="hidden lg:table-header-group">
                <tr className="bg-[hsl(var(--surface-sunken))] text-left text-[0.6875rem] uppercase tracking-[0.04em] text-muted-foreground">
                  {/*
                    列宽在表头一次定死，配 table-fixed。
                    此前只有标题列没写宽度，而表是 w-full——于是「谁没写宽度谁吃掉全部富余」：
                    宽屏下固定列合计约 50rem，剩下的一千多像素全灌进标题列，标题文字只占三分之一，
                    中间空出一大块（用户截图圈出来的就是它）。百分比之和恒为 100，富余按比例摊开。
                  */}
                  <th className={`${REPORTS_LEDGER.columnWidths[0]} px-3 py-2.5 font-medium`}>{eventsSection ? '状态' : '结论'}</th>
                  <th className={`${REPORTS_LEDGER.columnWidths[1]} px-3 py-2.5 font-medium`}>{eventsSection ? '告警' : '报告'}</th>
                  <th className={`${REPORTS_LEDGER.columnWidths[2]} px-3 py-2.5 font-medium`}>{eventsSection ? '记录' : '缺陷'}</th>
                  <th className={`${REPORTS_LEDGER.columnWidths[3]} px-3 py-2.5 font-medium`}>{eventsSection ? '系统与环境' : '分支与提交'}</th>
                  <th className={`${REPORTS_LEDGER.columnWidths[4]} px-3 py-2.5 font-medium`}>时间</th>
                  <th className={`${REPORTS_LEDGER.columnWidths[5]} px-3 py-2.5 font-medium`} aria-label="操作" />
                </tr>
              </thead>
              <tbody className="block lg:table-row-group">
                {pageRows.map((r) => {
                  const ref = refById.get(r.id);
                  // 结论一律取生效值：聚合那边在 toRef 已经换算过，所以 ref 上的就是生效结论；
                  // 不在窗口里、没有 ref 的行走同一条前端判据兜底，两条路得出同一个答案。
                  const rowVerdict = ref?.verdict ?? effectiveVerdict(r);
                  const event = r.monitorEvent;
                  const rail = rowVerdict === 'fail' || event?.state === 'open' ? 'hsl(var(--bad))' : rowVerdict === 'conditional' ? 'hsl(var(--warn))' : 'transparent';
                  const projectLabel = r.projectId ? projectName(r.projectId) : undefined;
                  const dc = r.defectCounts ?? {};
                  const p0 = severityCount(dc.p0 ?? dc.P0); const p1 = severityCount(dc.p1 ?? dc.P1); const p2 = severityCount(dc.p2 ?? dc.P2);
                  const superseded = supersededIds.has(r.id);
                  // 两种视口共用事实与操作，仅重组手机阅读顺序，避免结论/未知值分叉。
                  const verdictFact = event
                    ? <span className="inline-flex items-center gap-1.5 text-[0.78125rem] font-semibold">{event.state === 'open' ? <><CircleAlert className="h-4 w-4 shrink-0 text-bad" />未恢复</> : event.state === 'recovered' ? <><CircleCheck className="h-4 w-4 shrink-0 text-ok" />已恢复</> : <span className="text-muted-foreground">演练</span>}</span>
                    : <span className="inline-flex items-center gap-1.5 text-[0.78125rem] font-semibold"><VerdictIcon verdict={rowVerdict} />{rowVerdict === 'pass' ? '通过' : rowVerdict === 'fail' ? '未通过' : rowVerdict === 'conditional' ? '原则性通过' : <span className="font-normal text-muted-foreground">无结论</span>}</span>;
                  // 只显示有数的档；记录过且为零写「无缺陷」，没记录就留空，不能让未知看起来像零。
                  const defectFact = event
                    ? <span className="text-xs text-muted-foreground">{event.snapshots.length} 次</span>
                    : !r.defectCounts ? null : p0 + p1 + p2 === 0
                      ? <span className="text-xs text-muted-foreground">无缺陷</span>
                      : <span className="inline-flex flex-wrap gap-1 font-mono text-[0.6875rem]">
                        {p0 ? <span className="rounded bg-[hsl(var(--bad-soft))] px-1.5 py-0.5 text-bad">P0 {p0}</span> : null}
                        {p1 ? <span className="rounded bg-[hsl(var(--bad-soft))] px-1.5 py-0.5 text-bad">P1 {p1}</span> : null}
                        {p2 ? <span className="rounded bg-[hsl(var(--warn-soft))] px-1.5 py-0.5 text-warn">P2 {p2}</span> : null}
                      </span>;
                  const unrecorded = <span className="text-muted-foreground/60" title="未记录" aria-label="未记录">-</span>;
                  const hasContext = Boolean(r.branch || r.commitSha || r.prNumber != null || event);
                  const deploymentContext = (
                    <div className="flex min-w-0 flex-wrap items-center gap-1">
                      {r.branch ? <ChangeKeyChip icon={GitBranch} text={r.branch} /> : null}
                      {r.commitSha ? <ChangeKeyChip icon={GitCommitHorizontal} text={r.commitSha.slice(0, 8)} /> : null}
                      {r.prNumber != null ? <ChangeKeyChip icon={GitPullRequest} text={`#${r.prNumber}`} tone="info" /> : null}
                      {event ? <span className="text-xs text-muted-foreground">{classificationLabels({ categories: [], systems: r.classification ? [r.classification.primarySystem] : [], environments: r.classification?.environments ?? [] }).map((item) => item.name).join(' · ')}</span> : null}
                    </div>
                  );
                  const archiveFact = <span className="font-mono text-[0.71875rem] text-muted-foreground"><span title={formatTime(r.createdAt)}>{formatShortTime(r.createdAt)}</span>{r.shareToken ? <Share2 className="ml-1.5 inline h-3.5 w-3.5 text-info" aria-label="已分享" /> : null}</span>;
                  const rowActions = <ReportRowActions
                    folderActionsAvailable={folderActionsAvailable}
                    report={r}
                    folders={folders}
                    onOpen={() => onSelect(r)}
                    onDelete={() => onDelete(r)}
                    onMove={(folderId) => onMove(r, folderId)}
                    onCopy={() => onCopy(r)}
                    onSync={() => onSync(r)}
                    onManageConnections={() => onManageConnections(r)}
                  />;
                  return (
                    <tr
                      key={r.id}
                      data-report-id={r.id}
                      className={`${REPORTS_LEDGER.row} cursor-pointer transition-colors hover:bg-[hsl(var(--surface-sunken))] ${superseded ? 'opacity-60' : ''}`}
                      style={{ boxShadow: `inset 3px 0 0 ${rail}` }}
                      onClick={() => onSelect(r)}
                      onKeyDown={(event) => { if (event.target !== event.currentTarget) return; if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(r); } }}
                      role="button"
                      tabIndex={0}
                      title={reportTooltip(r, projectLabel)}
                    >
                      <td className="hidden whitespace-nowrap lg:table-cell lg:px-3 lg:py-3">{verdictFact}</td>
                      <td className="order-first block min-w-0 lg:order-none lg:table-cell lg:px-3 lg:py-3">
                        <div className="break-words font-semibold text-foreground">{r.title}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[0.71875rem] text-muted-foreground">
                          {superseded ? <span>已被更新的版本取代</span> : ref && ref.version > 1 ? <span>v{ref.version} · 取代 {ref.supersedes.length} 份早期版本</span> : null}
                          {isGlobalScope ? <span className="hidden lg:inline">{projectLabel ?? 'CDS 自身'}</span> : null}
                          {r.tier ? <span title="验收档位">{r.tier}</span> : null}
                        </div>
                      </td>
                      <td className="flex flex-wrap items-center gap-x-3 gap-y-1 lg:hidden">{verdictFact}{defectFact}</td>
                      <td className="hidden whitespace-nowrap lg:table-cell lg:px-3 lg:py-3">{defectFact ?? unrecorded}</td>
                      <td className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 lg:hidden">
                        {isGlobalScope ? <span className="break-words text-[0.71875rem] text-muted-foreground">{projectLabel || 'CDS 自身'}</span> : null}
                        {hasContext ? deploymentContext : null}
                      </td>
                      <td className="hidden min-w-0 lg:table-cell lg:px-3 lg:py-3">{hasContext ? deploymentContext : unrecorded}</td>
                      <td className="flex items-center justify-between gap-2 lg:hidden">
                        {archiveFact}
                        <span className="shrink-0" onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>{rowActions}</span>
                      </td>
                      <td className="hidden lg:table-cell lg:whitespace-nowrap lg:px-3 lg:py-3">{archiveFact}</td>
                      <td className="hidden text-right lg:table-cell lg:px-2 lg:py-2" onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>{rowActions}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[hsl(var(--hairline))] px-3 py-2 text-xs text-muted-foreground">
          <span>
            显示 {pageRows.length ? safePage * PAGE_SIZE + 1 : 0}–{safePage * PAGE_SIZE + pageRows.length} / {totalVisible}
            {hiddenSuperseded > 0 ? <> · {showSuperseded ? `含 ${hiddenSuperseded} 份旧版本` : `已收起 ${hiddenSuperseded} 份旧版本`} <button type="button" className="text-primary hover:underline" aria-pressed={showSuperseded} title="同一验收目标多次归档时，默认只显示最新一版" onClick={() => { setShowSuperseded((v) => !v); setPage(0); }}>{showSuperseded ? '收起' : '显示'}</button></> : null}
          </span>
          {pageCount > 1 ? <span className="inline-flex items-center gap-1.5">
            <Button variant="outline" size="sm" className="h-7" disabled={safePage === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>上一页</Button>
            <span className="font-mono">{safePage + 1} / {pageCount}</span>
            <Button variant="outline" size="sm" className="h-7" disabled={safePage >= pageCount - 1} onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}>下一页</Button>
          </span> : null}
        </div>
      </section>}
    </div>
  );
}

/**
 * 验收对象那一格的胶囊（分支 / commit / PR）。
 *
 * 高度必须是 min-h 不能是 h：分支名是长标识（`claude/knowledge-base-github-sync-76rjsp`
 * 这种），在 18.75rem 的格子里必然换行，而固定高度的胶囊不会跟着长高，第二行就掉到
 * 背景外面去——用户看到的是「字体溢出」。不截断是有意的：分支名的区分度全在尾巴上
 * （...-76rjsp 与 ...-t57jzo 只差尾巴），截掉等于让这一列认不出是哪条分支。
 *
 * 三处（分支 / commit / PR）共用这一个组件，不再各抄一份 class 串——抄三份就是
 * 改一处忘两处，这个洞刚才就是这么留下的。
 */
function ChangeKeyChip({
  icon: Icon, text, tone,
}: { icon: typeof GitBranch; text: string; tone?: 'info' }): JSX.Element {
  return (
    <span
      className={`inline-flex min-h-[1.375rem] max-w-full items-center gap-1 rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--code-bg))] px-1.5 py-[3px] font-mono text-[0.6875rem] leading-[1rem] ${
        tone === 'info' ? 'text-info' : 'text-[hsl(var(--foreground-muted))]'
      }`}
    >
      <Icon className="h-3 w-3 shrink-0" />
      <span className="min-w-0 break-words">{text}</span>
    </span>
  );
}

function KnowledgeBaseDialog({
  report, connections, onOpenChange, onSync, onToast,
}: {
  report: AcceptanceReport | null;
  connections: KnowledgeBaseConnection[];
  onOpenChange: (open: boolean) => void;
  onSync: (report: AcceptanceReport, connection?: KnowledgeBaseConnection) => void;
  onToast: (message: string) => void;
}): JSX.Element {
  const [pairing, setPairing] = useState<{ pairingCode: string; expiresAt: string } | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const activeMaps = connections.filter((item) => item.status === 'active' && item.partnerKind === 'map' && item.partnerBaseUrl);

  useEffect(() => { if (!report) setPairing(null); }, [report]);

  const createPairingCode = useCallback(async () => {
    setPairingBusy(true);
    try {
      const result = await apiRequest<{ pairingCode: string; expiresAt: string }>('/api/peer-sync/admin/pairing-codes', {
        method: 'POST',
        body: { displayName: '验收报告知识库适配器' },
      });
      setPairing(result);
    } catch (error) {
      onToast(error instanceof ApiError ? error.message : '生成开放协议配对码失败');
    } finally {
      setPairingBusy(false);
    }
  }, [onToast]);

  const copyPairingCode = useCallback(async () => {
    if (!pairing) return;
    try {
      await navigator.clipboard.writeText(pairing.pairingCode);
      onToast('开放协议配对码已复制');
    } catch {
      onToast(pairing.pairingCode);
    }
  }, [pairing, onToast]);

  return (
    <Dialog open={Boolean(report)} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>保存到知识库</DialogTitle>
          <DialogDescription>
            {report ? `选择「${report.title}」的目标系统。MAP 写入使用 MAP 当前登录账号的权限，CDS 不保存或代用你的 MAP 用户令牌。` : ''}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="rounded-md border border-[hsl(var(--hairline))] p-3">
            <div className="flex items-start gap-3">
              <Database className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">MAP 原生一键同步</div>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">按报告 ID 精确导入，正文、结论、项目元数据和截图由 MAP 从已授权的 CDS 连接拉取，重复同步按内容哈希增量更新。</p>
              </div>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              {activeMaps.length > 0 ? activeMaps.map((connection) => (
                <Button key={connection.id} size="sm" onClick={() => { if (report) onSync(report, connection); }}>
                  <Save />保存到 {connection.partnerName || connection.name}
                </Button>
              )) : (
                <Button asChild size="sm"><a href="/cds-settings#connections"><Network />先绑定 MAP</a></Button>
              )}
            </div>
          </div>

          <div className="rounded-md border border-[hsl(var(--hairline))] p-3">
            <div className="flex items-start gap-3">
              <Network className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">开放知识库协议</div>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  CDS 按 MAP-KBTP v1 作为只读报告源，支持 MAP 以及实现该协议的适配器。飞书、Notion、Confluence 等平台需由对应适配器完成字段和鉴权转换，CDS 不会伪装成这些平台的原生接口。
                </p>
              </div>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" disabled={pairingBusy} onClick={() => void createPairingCode()}>
                <Network />{pairingBusy ? '正在生成' : '生成适配器配对码'}
              </Button>
              {pairing ? (
                <Button variant="secondary" size="sm" onClick={() => void copyPairingCode()} title={`有效期至 ${formatTime(pairing.expiresAt)}`}>
                  <Link2 />复制配对码
                </Button>
              ) : null}
            </div>
            {pairing ? <div className="mt-2 break-all rounded bg-[hsl(var(--surface-sunken))] px-2 py-1.5 font-mono text-xs">{pairing.pairingCode}</div> : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 删除类操作的统一确认弹窗（替代原生 window.confirm，风格与其余 Dialog 一致）。 */
function DeleteConfirmDialog({
  open, title, description, onOpenChange, onConfirm, onCloseAutoFocus,
}: {
  open: boolean;
  title: string;
  description: string;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}): JSX.Element {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>取消</Button>
          <Button variant="destructive" onClick={onConfirm}>删除</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ProjectFilterMenu({
  projects, counts, active, onSelect, align = 'end',
}: {
  projects: ProjectLite[];
  counts: ProjectCounts;
  active: ProjectFilter;
  onSelect: (f: ProjectFilter) => void;
  align?: 'start' | 'end';
}): JSX.Element {
  const activeProject = active === 'all' || active === 'self' ? null : projects.find((p) => p.id === active);
  const label = active === 'all'
    ? '全部项目'
    : active === 'self'
      ? 'CDS 自身'
      : activeProject?.name || activeProject?.slug || '项目';

  return (
    <DropdownMenu
      align={align}
      width={268}
      trigger={(
        <Button variant="ghost" size="sm" className="h-7 min-w-0 shrink-0 gap-1.5 px-2" aria-label="打开项目筛选" title="项目筛选">
          <Boxes />
          <span className="max-w-[6rem] truncate">{label}</span>
        </Button>
      )}
    >
      <DropdownLabel>项目</DropdownLabel>
      <DropdownItem onSelect={() => onSelect('all')}>
        <Layers className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">全部项目</span>
        <span className="text-xs text-muted-foreground">{counts.total}</span>
        {active === 'all' ? <Check className="h-4 w-4 shrink-0 text-primary" /> : null}
      </DropdownItem>
      <DropdownItem onSelect={() => onSelect('self')}>
        <Boxes className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">CDS 自身</span>
        <span className="text-xs text-muted-foreground">{counts.self}</span>
        {active === 'self' ? <Check className="h-4 w-4 shrink-0 text-primary" /> : null}
      </DropdownItem>
      <DropdownDivider />
      {projects.length === 0 ? (
        <DropdownItem disabled>
          <Boxes className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">暂无项目</span>
        </DropdownItem>
      ) : projects.map((project) => (
        <DropdownItem key={project.id} onSelect={() => onSelect(project.id)}>
          <Boxes className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate" title={project.name || project.slug || project.id}>
            {project.name || project.slug || project.id}
          </span>
          <span className="text-xs text-muted-foreground">{counts.byProject.get(project.id) ?? 0}</span>
          {active === project.id ? <Check className="h-4 w-4 shrink-0 text-primary" /> : null}
        </DropdownItem>
      ))}
    </DropdownMenu>
  );
}

function ReportFilterMenu({
  folders, counts, active, onSelect, onRequestCreate,
}: {
  folders: ReportFolder[];
  counts: ReportCounts;
  active: FolderFilter;
  onSelect: (f: FolderFilter) => void;
  onRequestCreate: () => void;
}): JSX.Element {
  return (
    <DropdownMenu
      align="end"
      width={268}
      trigger={(
        <Button variant="ghost" size="sm" className="h-7 shrink-0 gap-1.5 px-2" aria-label="打开报告库筛选" title="筛选报告">
          <SlidersHorizontal />
          <span className="hidden sm:inline">筛选</span>
        </Button>
      )}
    >
      <DropdownLabel>视图</DropdownLabel>
      {REPORT_SYSTEM_VIEW_DEFINITIONS.map(({ id, label, Icon, count }) => (
        <DropdownItem key={id} onSelect={() => onSelect(id)}>
          <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          <span className="text-xs text-muted-foreground">{count(counts)}</span>
          {active === id ? <Check className="h-4 w-4 shrink-0 text-primary" /> : null}
        </DropdownItem>
      ))}
      <DropdownDivider />
      <DropdownLabel>文件夹</DropdownLabel>
      <DropdownItem onSelect={onRequestCreate}>
        <Plus className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">新建文件夹</span>
      </DropdownItem>
      <DropdownDivider />
      {folders.length === 0 ? (
        <DropdownItem disabled>
          <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">暂无文件夹</span>
        </DropdownItem>
      ) : folders.map((folder) => (
        <DropdownItem key={folder.id} onSelect={() => onSelect(folder.id)}>
          <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate" title={folder.name}>{folder.name}</span>
          <span className="text-xs text-muted-foreground">{counts.byFolder.get(folder.id) ?? 0}</span>
          {active === folder.id ? <Check className="h-4 w-4 shrink-0 text-primary" /> : null}
        </DropdownItem>
      ))}
    </DropdownMenu>
  );
}

/** 清单唯一的筛选入口：类型、范围（文件夹）、分类放在一张面板里，角标是生效的条数。 */
function LedgerFilterPanel({
  kinds, kind, onKindChange, folders, counts, folder, onFolderChange, onCreateFolder, showFolders, classification, onClassificationChange,
}: {
  kinds: Array<{ kind: string; count: number }>;
  kind: string;
  onKindChange: (kind: string) => void;
  folders: ReportFolder[];
  counts: ReportCounts;
  folder: FolderFilter;
  onFolderChange: (folder: FolderFilter) => void;
  onCreateFolder: () => void;
  showFolders: boolean;
  classification: ClassificationSelection;
  onClassificationChange: (value: ClassificationSelection) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const activeCount = Number(kind !== 'all') + Number(folder !== 'all') + classification.categories.length + classification.systems.length + classification.environments.length;
  const option = (active: boolean, label: string, count: number, onSelect: () => void, key: string): JSX.Element => (
    <button key={key} type="button" aria-pressed={active} className={`inline-flex min-h-[2.75rem] items-center gap-1.5 rounded border px-2.5 text-xs lg:min-h-[1.75rem] ${active ? 'border-primary bg-[hsl(var(--accent))] text-foreground' : 'border-[hsl(var(--hairline))] text-[hsl(var(--foreground-muted))] hover:text-foreground'}`} onClick={onSelect}>
      <span className="max-w-[12rem] truncate">{label}</span><span className="font-mono text-[0.6875rem] text-muted-foreground">{count}</span>
    </button>
  );
  return <>
    <Button ref={anchor} data-report-filter variant={activeCount ? 'secondary' : 'ghost'} size="sm" className="h-7 shrink-0 gap-1.5 px-2" aria-label="打开报告库筛选" aria-haspopup="dialog" aria-expanded={open} title="筛选报告" onClick={() => setOpen((value) => !value)}>
      <SlidersHorizontal />
      <span className="hidden sm:inline">筛选</span>
      {activeCount ? <span className="font-mono text-[0.6875rem] text-primary">{activeCount}</span> : null}
    </Button>
    <AnchoredPopover open={open} anchorRef={anchor} align="end" widthRem={30} maxHeightRem={40} autoFocus="first" role="dialog" aria-label="筛选报告" onDismiss={() => setOpen(false)}
      className="z-[300] space-y-4 overflow-y-auto rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] p-4 shadow-2xl">
      {kinds.length ? <section className="space-y-2" role="group" aria-label="报告类型">
        <h3 className="text-xs font-semibold text-muted-foreground">类型</h3>
        <div className="flex flex-wrap gap-1.5">
          {option(kind === 'all', '全部', kinds.reduce((sum, item) => sum + item.count, 0), () => onKindChange('all'), 'all')}
          {kinds.map((item) => option(kind === item.kind, item.kind, item.count, () => onKindChange(item.kind), item.kind))}
        </div>
      </section> : null}
      {showFolders ? <section className="space-y-2" role="group" aria-label="范围">
        <h3 className="text-xs font-semibold text-muted-foreground">范围与文件夹</h3>
        <div className="flex flex-wrap gap-1.5">
          {/* 「不通过」已经是常驻页签，这里不再给第二个开关。 */}
          {REPORT_SYSTEM_VIEW_DEFINITIONS.filter((view) => view.id !== 'failed').map((view) => option(folder === view.id, view.label, view.count(counts), () => onFolderChange(view.id), view.id))}
          {folders.map((item) => option(folder === item.id, item.name, counts.byFolder.get(item.id) ?? 0, () => onFolderChange(item.id), item.id))}
          <Button variant="ghost" size="sm" className="min-h-[2.75rem] px-2 lg:h-7 lg:min-h-0" onClick={() => { onCreateFolder(); setOpen(false); }}><Plus />新建文件夹</Button>
        </div>
      </section> : null}
      <section className="space-y-2 [&>div]:border-0 [&>div]:bg-transparent [&>div]:p-0">
        <h3 className="text-xs font-semibold text-muted-foreground">分类</h3>
        <ClassificationFilters value={classification} onChange={onClassificationChange} />
      </section>
    </AnchoredPopover>
  </>;
}

function ReportArrangeMenu({
  groupMode, sortMode, onGroupChange, onSortChange,
}: {
  groupMode: ReportGrouping;
  sortMode: ReportSort;
  onGroupChange: (mode: ReportGrouping) => void;
  onSortChange: (mode: ReportSort) => void;
}): JSX.Element {
  return (
    <DropdownMenu
      align="end"
      width={240}
      trigger={(
        <Button variant="ghost" size="icon" className="h-7 w-7 text-muted-foreground" aria-label="排序和分组" title="排序和分组">
          <ArrowUpDown />
        </Button>
      )}
    >
      <DropdownLabel>分组方式</DropdownLabel>
      <DropdownItem onSelect={() => onGroupChange('folder')}>
        <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">按文件夹</span>
        {groupMode === 'folder' ? <Check className="h-4 w-4 text-primary" /> : null}
      </DropdownItem>
      <DropdownItem onSelect={() => onGroupChange('date')}>
        <CalendarDays className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">按报告时间</span>
        {groupMode === 'date' ? <Check className="h-4 w-4 text-primary" /> : null}
      </DropdownItem>
      <DropdownDivider />
      <DropdownLabel>报告排序</DropdownLabel>
      <DropdownItem onSelect={() => onSortChange('newest')}>
        <Clock3 className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">时间从新到旧</span>
        {sortMode === 'newest' ? <Check className="h-4 w-4 text-primary" /> : null}
      </DropdownItem>
      <DropdownItem onSelect={() => onSortChange('oldest')}>
        <History className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">时间从旧到新</span>
        {sortMode === 'oldest' ? <Check className="h-4 w-4 text-primary" /> : null}
      </DropdownItem>
      <DropdownItem onSelect={() => onSortChange('title')}>
        <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">标题排序</span>
        {sortMode === 'title' ? <Check className="h-4 w-4 text-primary" /> : null}
      </DropdownItem>
    </DropdownMenu>
  );
}

function EmptyReportsState({ onCreate, filtered, filterMenu }: { onCreate: () => void; filtered: boolean; filterMenu?: JSX.Element }): JSX.Element {
  return (
    <div className="relative flex flex-1 flex-col items-center justify-center gap-4 rounded-md border border-dashed border-border px-6 py-16 text-center">
      {filterMenu ? <div className="absolute right-2 top-2">{filterMenu}</div> : null}
      <div className="flex h-14 w-14 items-center justify-center rounded-full bg-[hsl(var(--surface-sunken))] text-muted-foreground">
        <ClipboardCheck className="h-7 w-7" />
      </div>
      <div className="space-y-1">
        <h2 className="text-base font-semibold">{filtered ? '当前视图还没有报告' : '还没有验收报告'}</h2>
        <p className="max-w-md text-sm text-muted-foreground">
          {filtered
            ? '切换其它视图或文件夹，或在此处新建一份。'
            : '上传或粘贴一份 HTML / Markdown 报告，CDS 会托管它的内容并以沙箱安全渲染。不需要外部知识库，CDS 登录即可访问。'}
        </p>
      </div>
      <Button onClick={onCreate}><Upload />上传 / 新建验收报告</Button>
    </div>
  );
}

/** 单份报告的 verdict 胶囊（自包含状态色 + 白字，双主题可读）。 */
function VerdictBadge({ verdict }: { verdict: NonNullable<AcceptanceReport['verdict']> }): JSX.Element {
  const cfg: Record<string, { label: string; bg: string }> = {
    pass: { label: '通过', bg: '#1a7f37' },
    conditional: { label: '原则性通过', bg: '#9a6700' },
    fail: { label: '不通过', bg: '#b42318' },
  };
  const c = cfg[verdict];
  return (
    <span className="inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[0.625rem] font-semibold text-white" style={{ background: c.bg }}>
      {c.label}
    </span>
  );
}

function VerdictIcon({ verdict }: { verdict?: AcceptanceReport['verdict'] | null }): JSX.Element {
  if (verdict === 'pass') return <CircleCheck className="h-4 w-4 shrink-0 text-ok" aria-label="通过" />;
  if (verdict === 'fail') return <CircleX className="h-4 w-4 shrink-0 text-bad" aria-label="不通过" />;
  if (verdict === 'conditional') return <CircleAlert className="h-4 w-4 shrink-0 text-warn" aria-label="原则性通过" />;
  return <FileText className="h-4 w-4 shrink-0 text-muted-foreground" aria-label="无结论" />;
}

function reportTooltip(report: AcceptanceReport, projectName: string | undefined): string {
  return [
    report.title,
    report.verdict ? `结论：${report.verdict === 'pass' ? '通过' : report.verdict === 'fail' ? '不通过' : '原则性通过'}` : '结论：未标记',
    `格式：${report.format === 'html' ? 'HTML' : 'Markdown'}`,
    `大小：${formatBytes(report.sizeBytes)}`,
    projectName ? `项目：${projectName}` : null,
    report.commitSha ? `Commit：${report.commitSha}` : null,
    report.prNumber ? `PR：#${report.prNumber}` : null,
    `创建：${formatTime(report.createdAt)}`,
  ].filter(Boolean).join('\n');
}

function ReportList({
  foldersConfirmed = true, folderActionsAvailable = true,
  reports, folders, projects, projectCounts, activeProjectFilter, counts, activeFilter, selectedId, searchQuery, searching, onSearchChange,
  groupByProject, onSelect, onDelete, onMove, onCopy, onSync, onManageConnections,
  onProjectFilterSelect, onFilterSelect, onCreateFolder, onRenameFolderRequest, onDeleteFolder, showProjectFilter, className,
}: {
  reports: AcceptanceReport[];
  folders: ReportFolder[];
  projects: ProjectLite[];
  projectCounts: ProjectCounts;
  activeProjectFilter: ProjectFilter;
  counts: ReportCounts;
  activeFilter: FolderFilter;
  selectedId: string | null;
  searchQuery: string;
  searching: boolean;
  onSearchChange: (query: string) => void;
  groupByProject: boolean;
  onSelect: (report: AcceptanceReport) => void;
  onDelete: (report: AcceptanceReport) => void;
  onMove: (report: AcceptanceReport, folderId: string | null) => void;
  onCopy: (report: AcceptanceReport) => void;
  onSync: (report: AcceptanceReport) => void;
  onManageConnections: (report: AcceptanceReport) => void;
  onProjectFilterSelect: (f: ProjectFilter) => void;
  onFilterSelect: (f: FolderFilter) => void;
  onCreateFolder: () => void;
  onRenameFolderRequest: (folder: ReportFolder) => void;
  onDeleteFolder: (folder: ReportFolder) => void;
  showProjectFilter: boolean;
  foldersConfirmed?: boolean;
  folderActionsAvailable?: boolean;
  className?: string;
}): JSX.Element {
  const [collapsedFolderIds, setCollapsedFolderIds] = useState<Set<string>>(() => new Set());
  const [groupMode, setGroupMode] = useState<ReportGrouping>(() => (
    sessionStorage.getItem('cds-report-grouping') === 'date' ? 'date' : 'folder'
  ));
  const [sortMode, setSortMode] = useState<ReportSort>(() => {
    const saved = sessionStorage.getItem('cds-report-sort');
    return saved === 'oldest' || saved === 'title' ? saved : 'newest';
  });
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; report: AcceptanceReport } | null>(null);

  useEffect(() => { sessionStorage.setItem('cds-report-grouping', groupMode); }, [groupMode]);
  useEffect(() => { sessionStorage.setItem('cds-report-sort', sortMode); }, [sortMode]);

  const sortedReports = useMemo(() => [...reports].sort((a, b) => {
    if (sortMode === 'title') return a.title.localeCompare(b.title, 'zh-CN');
    const left = new Date(a.createdAt).getTime();
    const right = new Date(b.createdAt).getTime();
    return sortMode === 'oldest' ? left - right : right - left;
  }), [reports, sortMode]);

  const projectName = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name || p.slug || p.id);
    return map;
  }, [projects]);

  const knownFolderIds = useMemo(() => new Set(folders.map((folder) => folder.id)), [folders]);

  const foldersByParent = useMemo(() => {
    const map = new Map<string | null, ReportFolder[]>();
    for (const folder of folders) {
      const parentId = folder.parentId ?? null;
      const siblings = map.get(parentId) ?? [];
      siblings.push(folder);
      map.set(parentId, siblings);
    }
    return map;
  }, [folders]);

  const reportsByFolder = useMemo(() => {
    const map = new Map<string, AcceptanceReport[]>();
    const root: AcceptanceReport[] = [], unknown: AcceptanceReport[] = [];
    for (const report of sortedReports) {
      if (report.folderId && !knownFolderIds.has(report.folderId) && !foldersConfirmed) { unknown.push(report); }
      else if (report.folderId && knownFolderIds.has(report.folderId)) {
        const bucket = map.get(report.folderId) ?? [];
        bucket.push(report);
        map.set(report.folderId, bucket);
      } else {
        root.push(report);
      }
    }
    return { byFolder: map, root, unknown };
  }, [sortedReports, knownFolderIds, foldersConfirmed]);

  const folderVisibleReportCount = useMemo(() => {
    const cache = new Map<string, number>();
    const countFor = (folderId: string): number => {
      const cached = cache.get(folderId);
      if (cached !== undefined) return cached;
      let total = reportsByFolder.byFolder.get(folderId)?.length ?? 0;
      for (const child of foldersByParent.get(folderId) ?? []) total += countFor(child.id);
      cache.set(folderId, total);
      return total;
    };
    for (const folder of folders) countFor(folder.id);
    return cache;
  }, [folders, foldersByParent, reportsByFolder]);

  const showEmptyFolders = activeFilter === 'all';

  const toggleFolder = useCallback((folderId: string) => {
    setCollapsedFolderIds((current) => {
      const next = new Set(current);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }, []);

  // 「全部项目」视图按项目分组：分组行与文件夹共用折叠状态集合，键加 `project:` 前缀防撞。
  const grouping = groupMode === 'folder' && groupByProject && !searching;
  const groupKeys = useMemo(() => {
    if (!grouping) return [] as Array<string | null>;
    const present = new Set<string | null>();
    for (const folder of folders) present.add(folder.projectId || null);
    for (const report of reports) present.add(report.projectId || null);
    const ordered: Array<string | null> = [];
    if (present.has(null)) ordered.push(null);
    for (const project of projects) if (present.has(project.id)) ordered.push(project.id);
    for (const key of present) if (key !== null && !ordered.includes(key)) ordered.push(key);
    return ordered;
  }, [grouping, folders, reports, projects]);

  const dateGroups = useMemo(() => {
    if (groupMode !== 'date' || searching) return [] as Array<{ key: string; reports: AcceptanceReport[] }>;
    const buckets = new Map<string, AcceptanceReport[]>();
    for (const report of sortedReports) {
      const date = new Date(report.createdAt);
      const key = Number.isNaN(date.getTime())
        ? '时间未知'
        : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
      const bucket = buckets.get(key) ?? [];
      bucket.push(report);
      buckets.set(key, bucket);
    }
    return [...buckets.entries()]
      .sort(([left], [right]) => (sortMode === 'oldest' ? left.localeCompare(right) : right.localeCompare(left)))
      .map(([key, groupedReports]) => ({ key, reports: groupedReports }));
  }, [groupMode, searching, sortedReports, sortMode]);

  // 顶栏「全部折叠 / 全部展开」：一键作用于当前树里的所有文件夹（分组时含项目分组行）。
  const collapsibleIds = useMemo(() => [
    ...groupKeys.map((key) => `project:${key ?? 'self'}`),
    ...(groupMode === 'folder' ? folders.map((folder) => folder.id) : dateGroups.map((group) => `date:${group.key}`)),
  ], [groupKeys, folders, groupMode, dateGroups]);
  const allCollapsed = collapsibleIds.length > 0 && collapsibleIds.every((id) => collapsedFolderIds.has(id));
  const toggleAllFolders = useCallback(() => {
    setCollapsedFolderIds(allCollapsed ? new Set() : new Set(collapsibleIds));
  }, [allCollapsed, collapsibleIds]);

  // 打开报告后目录要停在它所在的位置，否则几百份的目录停在最上面，用户不知道自己在哪个文件夹。
  // 只在换报告时定位；目录内点击的行本来就看得见，nearest 不会让它跳动。
  const rows = useRef<HTMLDivElement>(null);
  const located = useRef(false);
  useEffect(() => {
    const box = rows.current, row = box?.querySelector<HTMLElement>('[data-active-report]');
    if (!box || !row || !row.offsetParent) return;
    const top = row.getBoundingClientRect().top - box.getBoundingClientRect().top;
    if (!located.current) box.scrollTop += top - box.clientHeight / 3;
    else if (top < 0 || top + row.offsetHeight > box.clientHeight) box.scrollTop += top - box.clientHeight / 3;
    located.current = true;
  }, [selectedId]);

  const renderReportRow = (report: AcceptanceReport, depth: number): JSX.Element => {
    const active = report.id === selectedId;
    const projectLabel = report.projectId ? projectName.get(report.projectId) ?? report.projectId : undefined;
    return (
      <div key={report.id}
        data-active-report={active || undefined}
        aria-current={active ? 'true' : undefined}
        className={`group flex min-h-[3.25rem] cursor-pointer items-center gap-2 lg:min-h-8 rounded px-2 text-sm transition-colors ${active ? 'bg-primary/10 text-primary' : 'hover:bg-[hsl(var(--surface-sunken))]'}`}
        style={{ paddingLeft: `${(8 + depth * 16) / 16}rem` }}
        onClick={() => onSelect(report)}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setContextMenu({ x: event.clientX, y: event.clientY, report });
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          onSelect(report);
        }}
        role="button"
        tabIndex={0}
        title={reportTooltip(report, projectLabel)}
        aria-label={`打开报告：${report.title}`}>
        <VerdictIcon verdict={report.verdict} />
        <span className="min-w-0 flex-1 truncate">{report.title}</span>
        <div className="shrink-0 opacity-100 transition-opacity lg:opacity-0 lg:group-hover:opacity-100 lg:focus-within:opacity-100" onClick={(event) => event.stopPropagation()}>
          <ReportRowActions
                          folderActionsAvailable={folderActionsAvailable}
            report={report}
            folders={folders}
            onOpen={() => onSelect(report)}
            onDelete={() => onDelete(report)}
            onMove={(folderId) => onMove(report, folderId)}
            onCopy={() => onCopy(report)}
            onSync={() => onSync(report)}
            onManageConnections={() => onManageConnections(report)}
          />
        </div>
      </div>
    );
  };

  const renderFolder = (folder: ReportFolder, depth: number): JSX.Element[] => {
    const count = folderVisibleReportCount.get(folder.id) ?? 0;
    if (!showEmptyFolders && count === 0) return [];
    const collapsed = collapsedFolderIds.has(folder.id);
    const rows: JSX.Element[] = [
      <div key={folder.id}
        className="group flex min-h-[3.25rem] cursor-pointer items-center gap-1.5 lg:min-h-8 rounded px-2 text-sm text-muted-foreground transition-colors hover:bg-[hsl(var(--surface-sunken))] hover:text-foreground"
        style={{ paddingLeft: `${(6 + depth * 16) / 16}rem` }}
        title={`${folder.name}\n${count} 份报告`}
        onClick={() => toggleFolder(folder.id)}
        role="button"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          toggleFolder(folder.id);
        }}>
        <ChevronRight className={`h-3.5 w-3.5 shrink-0 transition-transform ${collapsed ? '' : 'rotate-90'}`} />
        <FolderOpen className="h-4 w-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{folder.name}</span>
        <span className="shrink-0 text-[0.6875rem] text-muted-foreground">{count}</span>
        <div className="shrink-0 opacity-100 transition-opacity lg:opacity-0 lg:group-hover:opacity-100 lg:focus-within:opacity-100" onClick={(event) => event.stopPropagation()}>
          <FolderRowActions
            onRename={() => onRenameFolderRequest(folder)}
            onDelete={() => onDeleteFolder(folder)}
          />
        </div>
      </div>,
    ];
    if (!collapsed) {
      for (const child of foldersByParent.get(folder.id) ?? []) rows.push(...renderFolder(child, depth + 1));
      for (const report of reportsByFolder.byFolder.get(folder.id) ?? []) rows.push(renderReportRow(report, depth + 1));
    }
    return rows;
  };

  // 项目分组行：一级分组 = 项目（「全部项目」视图专用），下挂该项目的文件夹树 + 未归类报告。
  const renderProjectGroup = (groupId: string | null): JSX.Element[] => {
    const key = `project:${groupId ?? 'self'}`;
    const label = groupId === null ? 'CDS 自身' : projectName.get(groupId) ?? groupId;
    const groupFolderRoots = (foldersByParent.get(null) ?? []).filter((folder) => (folder.projectId || null) === groupId);
    const groupRootReports = reportsByFolder.root.filter((report) => (report.projectId || null) === groupId);
    const count = reports.filter((report) => (report.projectId || null) === groupId).length;
    if (count === 0 && (!showEmptyFolders || groupFolderRoots.length === 0)) return [];
    const collapsed = collapsedFolderIds.has(key);
    const rows: JSX.Element[] = [
      <div key={key}
        className="group flex min-h-[3.25rem] cursor-pointer items-center gap-1.5 lg:min-h-8 rounded px-2 text-sm font-medium transition-colors hover:bg-[hsl(var(--surface-sunken))]"
        title={`${label}\n${count} 份报告`}
        onClick={() => toggleFolder(key)}
        role="button"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          toggleFolder(key);
        }}>
        <ChevronRight className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform ${collapsed ? '' : 'rotate-90'}`} />
        <Boxes className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="shrink-0 text-[0.6875rem] font-normal text-muted-foreground">{count}</span>
      </div>,
    ];
    if (!collapsed) {
      for (const folder of groupFolderRoots) rows.push(...renderFolder(folder, 1));
      for (const report of groupRootReports) rows.push(renderReportRow(report, 1));
    }
    return rows;
  };

  const renderDateGroup = (group: { key: string; reports: AcceptanceReport[] }): JSX.Element[] => {
    const collapseKey = `date:${group.key}`;
    const collapsed = collapsedFolderIds.has(collapseKey);
    const rows: JSX.Element[] = [
      <div key={collapseKey}
        className="group flex min-h-[3.25rem] cursor-pointer items-center gap-1.5 lg:min-h-8 rounded px-2 text-sm font-medium transition-colors hover:bg-[hsl(var(--surface-sunken))]"
        onClick={() => toggleFolder(collapseKey)}
        role="button"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          toggleFolder(collapseKey);
        }}>
        <ChevronRight className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform ${collapsed ? '' : 'rotate-90'}`} />
        <CalendarDays className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{group.key}</span>
        <span className="shrink-0 text-[0.6875rem] font-normal text-muted-foreground">{group.reports.length}</span>
      </div>,
    ];
    if (!collapsed) for (const report of group.reports) rows.push(renderReportRow(report, 1));
    return rows;
  };

  // 搜索时平铺命中项；「全部项目」时按项目分组；其余走文件夹树。
  const treeRows = searching
    ? sortedReports.map((report) => renderReportRow(report, 0))
    : groupMode === 'date'
      ? dateGroups.flatMap(renderDateGroup)
      : grouping
        ? groupKeys.flatMap((groupId) => renderProjectGroup(groupId))
        : [
          ...(foldersByParent.get(null) ?? []).flatMap((folder) => renderFolder(folder, 0)),
          ...reportsByFolder.root.map((report) => renderReportRow(report, 0)),
        ];

  if (!searching && groupMode === 'folder' && reportsByFolder.unknown.length) {
    treeRows.push(<div key="unconfirmed-directory" role="status" className="px-3 py-2 text-xs text-muted-foreground">以下报告的所属目录暂不可确认</div>, ...reportsByFolder.unknown.map(report => renderReportRow(report, 0)));
  }

  return (
    <div className={`relative flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-md border border-[hsl(var(--hairline))] lg:flex-none lg:shrink-0 lg:w-[var(--report-nav-width)] ${className ?? ''}`}>
      {/* 一行放完：项目筛选、搜索、排序、筛选、全部折叠。目录拖窄放不下时，项目筛选自己占一行。 */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-1.5 border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-1.5 py-1.5">
        {showProjectFilter ? (
          <ProjectFilterMenu
            align="start"
            projects={projects}
            counts={projectCounts}
            active={activeProjectFilter}
            onSelect={onProjectFilterSelect}
          />
        ) : null}
        <div className="flex min-w-[min(100%,16rem)] flex-1 items-center gap-1">
          <div className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-[hsl(var(--hairline))] bg-card px-2 transition-colors focus-within:border-primary/60">
            <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <input
              value={searchQuery}
              onChange={(event) => onSearchChange(event.target.value)}
              placeholder="搜索报告标题"
              aria-label="搜索报告标题"
              className="h-full w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
            {searchQuery ? (
              <button
                type="button"
                className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
                aria-label="清空搜索"
                title="清空搜索"
                onClick={() => onSearchChange('')}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>
          <ReportArrangeMenu groupMode={groupMode} sortMode={sortMode} onGroupChange={setGroupMode} onSortChange={setSortMode} />
          <ReportFilterMenu
            folders={folders}
            counts={counts}
            active={activeFilter}
            onSelect={onFilterSelect}
            onRequestCreate={onCreateFolder}
          />
          {collapsibleIds.length > 0 && !searching ? (
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 text-muted-foreground"
              aria-label={allCollapsed ? '全部展开' : '全部折叠'}
              title={allCollapsed ? '全部展开' : '全部折叠'}
              onClick={toggleAllFolders}
            >
              {allCollapsed ? <ChevronsUpDown /> : <ChevronsDownUp />}
            </Button>
          ) : null}
        </div>
      </div>
      <div ref={rows} className="min-h-0 flex-1 overflow-y-auto p-1.5 pb-24 sm:pb-1.5" style={{ overscrollBehavior: 'contain' }}>
        {treeRows.length > 0 ? treeRows : (
          <div className="px-2 py-8 text-center text-sm text-muted-foreground">
            {searching ? '没有匹配的报告标题' : '当前筛选下没有报告'}
          </div>
        )}
      </div>
      {contextMenu ? (
        <ReportContextMenu
          folderActionsAvailable={folderActionsAvailable}
          position={contextMenu}
          folders={folders}
          onClose={() => setContextMenu(null)}
          onOpen={() => onSelect(contextMenu.report)}
          onCopy={() => onCopy(contextMenu.report)}
          onSync={() => onSync(contextMenu.report)}
          onManageConnections={() => onManageConnections(contextMenu.report)}
          onMove={(folderId) => onMove(contextMenu.report, folderId)}
          onDelete={() => onDelete(contextMenu.report)}
        />
      ) : null}
    </div>
  );
}

function ReportRowActions({
  folderActionsAvailable = true,
  report, folders, onOpen, onDelete, onMove, onCopy, onSync, onManageConnections,
}: {
  report: AcceptanceReport;
  folders: ReportFolder[];
  folderActionsAvailable?: boolean;
  onOpen: () => void;
  onDelete: () => void;
  onMove: (folderId: string | null) => void;
  onCopy: () => void;
  onSync: () => void;
  onManageConnections: () => void;
}): JSX.Element {
  // 移动目标只列与报告同项目作用域的文件夹：跨项目移动会被服务端 400 拒绝，不该出现在菜单里。
  const moveTargets = folders.filter((folder) => (folder.projectId || null) === (report.projectId || null));

  return (
    <DropdownMenu
      align="end"
      width={220}
      trigger={(
        <Button
          variant="ghost"
          size="icon"
          className="h-[3.25rem] w-[3.25rem] text-muted-foreground opacity-100 transition-opacity [&_svg]:size-7 lg:h-8 lg:w-8 lg:opacity-0 lg:[&_svg]:size-[1.125rem] lg:group-hover:opacity-100 lg:focus:opacity-100"
          aria-label="打开报告操作菜单"
          title="更多操作"
        >
          <MoreVertical />
        </Button>
      )}
    >
      <DropdownItem onSelect={onOpen}>
        <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">打开报告</span>
      </DropdownItem>
      <DropdownItem onSelect={onCopy}>
        <Link2 className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">复制直达链接</span>
      </DropdownItem>
      <DropdownItem asChild href={reportDownloadUrl(report.id)} download>
        <Download className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">下载报告压缩包</span>
      </DropdownItem>
      <DropdownDivider />
      <DropdownItem onSelect={onSync}>
        <Save className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">保存到 MAP 知识库</span>
      </DropdownItem>
      <DropdownItem onSelect={onManageConnections}>
        <Network className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">绑定其他知识库</span>
      </DropdownItem>
      <DropdownDivider />
      <DropdownLabel>{folderActionsAvailable ? '移动到文件夹' : '移动暂不可用：目录未确认'}</DropdownLabel>
      <DropdownItem onSelect={() => onMove(null)} disabled={!folderActionsAvailable || !report.folderId}>
        <Inbox className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">未归类</span>
        {!report.folderId ? <Check className="h-4 w-4 shrink-0 text-primary" /> : null}
      </DropdownItem>
      {moveTargets.length === 0 ? (
        <DropdownItem disabled>
          <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">暂无文件夹</span>
        </DropdownItem>
      ) : moveTargets.map((folder) => (
        <DropdownItem key={folder.id} onSelect={() => onMove(folder.id)} disabled={!folderActionsAvailable || report.folderId === folder.id}>
          <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate" title={folder.name}>{folder.name}</span>
          {report.folderId === folder.id ? <Check className="h-4 w-4 shrink-0 text-primary" /> : null}
        </DropdownItem>
      ))}
      <DropdownDivider />
      <DropdownItem destructive onSelect={onDelete}>
        <Trash2 className="h-4 w-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">删除报告</span>
      </DropdownItem>
    </DropdownMenu>
  );
}

function ReportContextMenu({
  folderActionsAvailable = true,
  position, folders, onClose, onOpen, onCopy, onSync, onManageConnections, onMove, onDelete,
}: {
  position: { x: number; y: number; report: AcceptanceReport };
  folders: ReportFolder[];
  folderActionsAvailable?: boolean;
  onClose: () => void;
  onOpen: () => void;
  onCopy: () => void;
  onSync: () => void;
  onManageConnections: () => void;
  onMove: (folderId: string | null) => void;
  onDelete: () => void;
}): JSX.Element {
  const report = position.report;
  const moveTargets = folders.filter((folder) => (folder.projectId || null) === (report.projectId || null));
  useEffect(() => {
    const close = () => onClose();
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('mousedown', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const run = (action: () => void) => () => { action(); onClose(); };
  const contextAnchor = useMemo(() => ({ current: { getBoundingClientRect: () => ({ left: position.x, right: position.x, top: position.y, bottom: position.y, width: 0, height: 0 }) } }), [position.x, position.y]);
  return (
    <AnchoredPopover open anchorRef={contextAnchor} widthRem={16.25} maxHeightRem={32.5} onDismiss={onClose}
      className="cds-overlay-anim z-[320] rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] py-1 shadow-2xl"
      role="menu"
      aria-label={`报告操作：${report.title}`}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        onClose();
      }}
    >
      <DropdownItem onSelect={run(onOpen)}><FileText className="h-4 w-4 text-muted-foreground" /><span className="flex-1 truncate">打开报告</span></DropdownItem>
      <DropdownItem onSelect={run(onCopy)}><Link2 className="h-4 w-4 text-muted-foreground" /><span className="flex-1 truncate">复制直达链接</span></DropdownItem>
      <DropdownItem asChild href={reportDownloadUrl(report.id)} download><Download className="h-4 w-4 text-muted-foreground" /><span className="flex-1 truncate">下载报告压缩包</span></DropdownItem>
      <DropdownDivider />
      <DropdownItem onSelect={run(onSync)}><Save className="h-4 w-4 text-muted-foreground" /><span className="flex-1 truncate">保存到 MAP 知识库</span></DropdownItem>
      <DropdownItem onSelect={run(onManageConnections)}><Network className="h-4 w-4 text-muted-foreground" /><span className="flex-1 truncate">绑定其他知识库</span></DropdownItem>
      <DropdownDivider />
      <DropdownLabel>{folderActionsAvailable ? '移动到文件夹' : '移动暂不可用：目录未确认'}</DropdownLabel>
      <DropdownItem onSelect={run(() => onMove(null))} disabled={!folderActionsAvailable || !report.folderId}>
        <Inbox className="h-4 w-4 text-muted-foreground" /><span className="flex-1 truncate">未归类</span>
        {!report.folderId ? <Check className="h-4 w-4 text-primary" /> : null}
      </DropdownItem>
      {moveTargets.map((folder) => (
        <DropdownItem key={folder.id} onSelect={run(() => onMove(folder.id))} disabled={!folderActionsAvailable || report.folderId === folder.id}>
          <FolderOpen className="h-4 w-4 text-muted-foreground" /><span className="flex-1 truncate">{folder.name}</span>
          {report.folderId === folder.id ? <Check className="h-4 w-4 text-primary" /> : null}
        </DropdownItem>
      ))}
      <DropdownDivider />
      <DropdownItem destructive onSelect={run(onDelete)}><Trash2 className="h-4 w-4" /><span className="flex-1 truncate">删除报告</span></DropdownItem>
    </AnchoredPopover>
  );
}

function FolderRowActions({
  onRename, onDelete,
}: {
  onRename: () => void;
  onDelete: () => void;
}): JSX.Element {
  return (
    <DropdownMenu
      align="end"
      width={200}
      trigger={(
        <Button
          variant="ghost"
          size="icon"
          className="h-[3.25rem] w-[3.25rem] [&_svg]:size-7 lg:h-7 lg:w-7 lg:[&_svg]:size-4 text-muted-foreground opacity-100 transition-opacity lg:opacity-0 lg:group-hover:opacity-100 lg:focus:opacity-100"
          aria-label="打开文件夹操作菜单"
          title="文件夹操作"
        >
          <MoreVertical />
        </Button>
      )}
    >
      <DropdownItem onSelect={onRename}>
        <Pencil className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">重命名文件夹</span>
      </DropdownItem>
      <DropdownItem destructive onSelect={onDelete}>
        <Trash2 className="h-4 w-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">删除文件夹</span>
      </DropdownItem>
    </DropdownMenu>
  );
}

function CreateFolderDialog({
  open, onOpenChange, onCreate, onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (name: string) => Promise<boolean>;
  onCloseAutoFocus?: (event: Event) => void;
}): JSX.Element {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName('');
    setError('');
    setSubmitting(false);
  }, [open]);

  const submit = useCallback(async () => {
    const clean = name.trim();
    if (!clean) {
      setError('请填写文件夹名称');
      return;
    }
    setSubmitting(true);
    setError('');
    const ok = await onCreate(clean);
    setSubmitting(false);
    if (ok) onOpenChange(false);
  }, [name, onCreate, onOpenChange]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>新建文件夹</DialogTitle>
          <DialogDescription>用于把验收报告按项目、功能或批次归档。</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">文件夹名称</span>
            <input
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：每日验收"
              className="h-9 w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 text-sm outline-none focus:border-primary/60"
            />
          </label>
          {error ? <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>取消</Button>
            <Button type="submit" disabled={submitting}>{submitting ? '创建中' : '创建'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RenameFolderDialog({
  folder, onOpenChange, onRename, onCloseAutoFocus,
}: {
  folder: ReportFolder | null;
  onCloseAutoFocus?: (event: Event) => void;
  onOpenChange: (open: boolean) => void;
  onRename: (folder: ReportFolder, name: string) => Promise<boolean>;
}): JSX.Element {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!folder) return;
    setName(folder.name);
    setError('');
    setSubmitting(false);
  }, [folder]);

  const submit = useCallback(async () => {
    if (!folder) return;
    const clean = name.trim();
    if (!clean) {
      setError('请填写文件夹名称');
      return;
    }
    setSubmitting(true);
    setError('');
    const ok = await onRename(folder, clean);
    setSubmitting(false);
    if (ok) onOpenChange(false);
  }, [folder, name, onOpenChange, onRename]);

  return (
    <Dialog open={Boolean(folder)} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>重命名文件夹</DialogTitle>
          <DialogDescription>只修改文件夹名称，已有报告与子文件夹会保持原位置。</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">文件夹名称</span>
            <input
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              className="h-9 w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 text-sm outline-none focus:border-primary/60"
            />
          </label>
          {error ? <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>取消</Button>
            <Button type="submit" disabled={submitting}>{submitting ? '保存中' : '保存'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Fetch authenticated content in the parent, then render HTML / Markdown
 * in an opaque-origin srcDoc sandbox. Loading failures stay visible instead
 * of becoming a blank iframe. Raw downloads retain server CSP.
 */
function ReportViewer({
  report, onBack, onOpenNav, onSync, onClassified,
}: {
  onClassified?: (report: AcceptanceReport) => void;
  report: AcceptanceReport | null;
  onBack?: () => void;
  onOpenNav?: () => void;
  onSync: (report: AcceptanceReport) => void;
}): JSX.Element {
  const [mdHtml, setMdHtml] = useState<string | null>(null);
  const [mdError, setMdError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const reqRef = useRef(0);
  // iframe 是 no-same-origin sandbox，感知不到应用的 data-theme——
  // 旧写法 color-scheme: light dark 只跟 OS 配色，用户在 CDS 里切主题时
  // 报告区不跟随（暗 UI 嵌白报告或反之），链接色 #2563eb 在深底上也难读。
  // 改为构建 srcDoc 时按当前应用主题写死单侧 color-scheme + 对应链接色。
  const { theme } = useTheme();

  useEffect(() => {
    setMdHtml(null);
    setMdError(null);
    const token = ++reqRef.current;
    if (!report) return;
    fetchReportRaw(report.id)
      .then((raw) => {
        if (reqRef.current !== token) return;
        if (report.format === 'html') {
          setMdHtml(raw);
          return;
        }
        setMdHtml(buildMarkdownReportDocument(raw, theme));
      })
      .catch((err) => {
        if (reqRef.current !== token) return;
        setMdError(err instanceof ApiError ? err.message : String(err));
      });
  }, [report, theme, loadAttempt]);

  useEffect(() => {
    if (!expanded) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expanded]);

  if (!report) {
    return (
      <div className="hidden min-h-0 flex-1 items-center justify-center rounded-md border border-dashed border-border text-sm text-muted-foreground lg:flex">
        从左侧选择一份报告查看内容
      </div>
    );
  }

  return (
    <div className={`flex min-h-0 flex-1 flex-col overflow-hidden border border-[hsl(var(--hairline))] bg-[hsl(var(--background))] ${expanded ? 'fixed inset-0 z-[100] rounded-none' : 'rounded-md'}`}>
      {/* 先读结论和标题，再读时间与分类；操作只留图标，名称在悬停提示和读屏里。手机上标题独占一行。 */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-1 border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-2">
        {onBack ? (
          /* 桌面端也必须能回去（2026-09-08 验收发现）：主页改成「结论优先」之后，
             /reports 的默认画面是结论头条而不是列表；这个按钮原来带 lg:hidden，
             桌面端一旦打开报告就再也回不到首页，用户只能刷新整页。故去掉断点限制。 */
          <Button variant="ghost" size="icon" className="-ml-1 h-[3.25rem] w-[3.25rem] shrink-0 [&_svg]:size-7 lg:h-8 lg:w-8 lg:[&_svg]:size-5" aria-label="返回报告首页" title="返回报告首页" onClick={onBack}>
            <ArrowLeft />
          </Button>
        ) : null}
        {onOpenNav ? (
          <Button variant="ghost" size="icon" className="h-[3.25rem] w-[3.25rem] shrink-0 [&_svg]:size-7 lg:hidden" aria-label="打开报告目录" title="打开报告目录" onClick={onOpenNav}>
            <Layers />
          </Button>
        ) : null}
        <div className="order-last min-w-0 basis-full px-1 lg:order-none lg:flex-1 lg:basis-0">
          <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold" title={report.title}>
            {report.verdict ? <VerdictBadge verdict={report.verdict} /> : null}
            <span className="min-w-0 break-words lg:truncate">{report.title}</span>
          </h2>
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-4 text-xs text-muted-foreground">
            <span title="报告时间">{formatTime(report.createdAt)}</span>
            <ClassificationSummary report={report} onSaved={onClassified} />
          </div>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <ShareControl report={report} />
          <Button variant="ghost" size="icon" className={REPORT_ACTION_CLASS} onClick={() => onSync(report)} aria-label="保存到 MAP" title="保存到 MAP（使用当前登录账号写入我的验收知识库）">
            <Save />
          </Button>
          <Button asChild variant="ghost" size="icon" className={REPORT_ACTION_CLASS}>
            <a href={reportDownloadUrl(report.id)} download aria-label="下载压缩包" title={`下载压缩包（${report.format === 'html' ? 'HTML' : 'Markdown'} 正文 ${formatBytes(report.sizeBytes)}，含截图）`}><Download /></a>
          </Button>
          {report.prNumber && report.verdict ? <PushToPrControl report={report} /> : null}
          <Button
            variant="ghost"
            size="icon"
            className={REPORT_ACTION_CLASS}
            aria-label={expanded ? '退出全屏查看' : '全屏查看报告'}
            title={expanded ? '退出全屏查看' : '全屏查看报告'}
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? <Minimize2 /> : <Maximize2 />}
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 bg-white">
        {mdError ? (
          <div className="space-y-3 p-4">
            <ErrorBlock message={mdError} />
            <Button variant="outline" size="sm" onClick={() => setLoadAttempt((value) => value + 1)}>重新加载报告</Button>
          </div>
        ) : mdHtml === null ? (
          <div className="p-4"><LoadingBlock label="正在加载报告正文" /></div>
        ) : (
          <iframe key={report.id} title={report.title} srcDoc={mdHtml} sandbox="allow-scripts" className="h-full w-full border-0" />
        )}
      </div>
    </div>
  );
}

/** 报告头部的图标按钮：桌面紧凑，触屏保留 44px 点击区。 */
const REPORT_ACTION_CLASS = 'h-[3.25rem] w-[3.25rem] text-[hsl(var(--foreground-muted))] [&_svg]:size-7 lg:h-8 lg:w-8 lg:[&_svg]:size-[1.125rem]';

/** 操作结果浮在按钮下方，不再塞进按钮行把标题挤短。 */
function ReportActionHint({ text }: { text: string }): JSX.Element {
  return <span role="status" className={text ? 'absolute right-0 top-full z-20 mt-1 w-max max-w-[18rem] break-all rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-2.5 py-1.5 text-xs text-foreground shadow-lg' : 'sr-only'}>{text}</span>;
}

/**
 * E6 匿名分享控件：生成/撤销报告的只读公开链接 /r/<token>。
 * 给未登录第三方看不必退回 MAP；headless verify-open 也用它直接断言。
 */
function ShareControl({ report }: { report: AcceptanceReport }): JSX.Element {
  const [token, setToken] = useState<string | null>(report.shareToken ?? null);
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState('');

  // 切换报告时同步当前报告的分享状态。
  useEffect(() => { setToken(report.shareToken ?? null); setHint(''); }, [report.id, report.shareToken]);

  const shareUrl = token ? `${window.location.origin}/r/${token}` : '';

  const flash = (msg: string) => { setHint(msg); window.setTimeout(() => setHint(''), 2500); };

  const onEnableOrCopy = useCallback(async () => {
    if (busy) return;
    if (token) {
      try { await navigator.clipboard.writeText(shareUrl); flash('已复制公开链接'); }
      catch { flash(shareUrl); }
      return;
    }
    setBusy(true);
    try {
      const { report: updated } = await enableReportShare(report.id);
      const next = updated.shareToken ?? null;
      setToken(next);
      const url = next ? `${window.location.origin}/r/${next}` : '';
      try { await navigator.clipboard.writeText(url); flash('已生成并复制公开链接'); }
      catch { flash('已生成公开链接'); }
    } catch (e) {
      flash(e instanceof ApiError ? e.message : '生成失败');
    } finally { setBusy(false); }
  }, [busy, token, shareUrl, report.id]);

  const onRevoke = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try { await disableReportShare(report.id); setToken(null); flash('已撤销，链接立即失效'); }
    catch (e) { flash(e instanceof ApiError ? e.message : '撤销失败'); }
    finally { setBusy(false); }
  }, [busy, report.id]);

  return (
    <div className="relative flex items-center gap-0.5">
      <ReportActionHint text={hint} />
      {token ? (
        <Button variant="ghost" size="icon" className={`${REPORT_ACTION_CLASS} text-primary`} disabled={busy} onClick={() => void onEnableOrCopy()} aria-label="复制公开链接" title="已公开分享，点击复制链接">
          <Link2 />
        </Button>
      ) : (
        /* 按钮只剩图标后看不出「匿名」二字，公开一份报告前先说清谁能看到。 */
        <ConfirmAction
          trigger={<Button variant="ghost" size="icon" className={REPORT_ACTION_CLASS} aria-label="匿名分享" title="生成公开链接"><Share2 /></Button>}
          title="生成这份报告的公开链接？"
          description="拿到链接的人不用登录就能查看，只读。随时可以撤销。"
          confirmLabel="生成并复制"
          destructive={false}
          pending={busy}
          scopeKey={report.id}
          onConfirm={() => void onEnableOrCopy()}
        />
      )}
      {token ? (
        <ConfirmAction
          trigger={(
            <Button variant="ghost" size="icon" className={REPORT_ACTION_CLASS} aria-label="撤销分享" title="撤销分享链接">
              <Link2Off />
            </Button>
          )}
          title="撤销这份报告的公开链接？"
          description="撤销后 /r/<token> 立即失效，任何已分享出去的链接都无法再打开。"
          confirmLabel="撤销"
          onConfirm={() => void onRevoke()}
        />
      ) : null}
    </div>
  );
}

/**
 * E4 验收回写 PR：把 verdict 作为 PR 评论 + check-run 推回关联 PR。
 * 仅当报告带 prNumber + verdict 时显示（所属项目须已 link GitHub）。
 */
function PushToPrControl({ report }: { report: AcceptanceReport }): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState('');
  const flash = (msg: string) => { setHint(msg); window.setTimeout(() => setHint(''), 4000); };

  const onPush = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await pushReportToPr(report.id);
      if (r.commentUrl || r.checkRun) {
        flash(`已同步结论到 PR #${r.prNumber}${r.warnings.length ? `（${r.warnings.length} 项告警）` : ''}`);
      } else {
        flash('同步失败');
      }
    } catch (e) {
      flash(e instanceof ApiError ? e.message : '同步失败');
    } finally { setBusy(false); }
  }, [busy, report.id]);

  return (
    <div className="relative flex items-center">
      <ReportActionHint text={hint} />
      <ConfirmAction
        trigger={<Button variant="ghost" size="icon" className={REPORT_ACTION_CLASS} aria-label={`同步结论到 PR #${report.prNumber}`} title={`同步结论到 PR #${report.prNumber}`}><GitPullRequest /></Button>}
        title={`把结论同步到 PR #${report.prNumber}？`}
        description="会以 CDS 关联仓库的 GitHub App 身份，在 PR 上写入评论和检查结果。"
        confirmLabel="同步"
        destructive={false}
        pending={busy}
        scopeKey={report.id}
        onConfirm={() => void onPush()}
      />
    </div>
  );
}

function CreateReportDialog({
  open, onOpenChange, projects, folders, defaultProjectId, defaultFolderId, onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: ProjectLite[];
  folders: ReportFolder[];
  defaultProjectId: string;
  defaultFolderId: string;
  onCreated: (report: AcceptanceReport) => void;
}): JSX.Element {
  const [title, setTitle] = useState('');
  const [format, setFormat] = useState<ReportFormat>('html');
  const [content, setContent] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [projectId, setProjectId] = useState(defaultProjectId);
  const [folderId, setFolderId] = useState(defaultFolderId);
  const [dragOver, setDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setTitle(''); setFormat('html'); setContent(''); setFile(null);
      setProjectId(defaultProjectId); setFolderId(defaultFolderId); setDragOver(false); setError('');
    }
  }, [open, defaultProjectId, defaultFolderId]);

  // 文件夹下拉只列**当前所选项目**的文件夹。否则全局页（或切项目后）会列出此前加载过的
  // 其它项目的文件夹，选了跨项目 folderId 会随新 projectId 发出去，被服务端判为不匹配后
  // 静默存成「未归类」——用户看到创建成功却没归到所选文件夹（Codex P2）。
  const visibleFolders = useMemo(
    () => folders.filter((f) => (f.projectId || null) === (projectId || null)),
    [folders, projectId],
  );

  const applyFile = useCallback((picked: File) => {
    setFile(picked);
    const name = picked.name.toLowerCase();
    if (name.endsWith('.md') || name.endsWith('.markdown')) setFormat('md');
    else if (name.endsWith('.html') || name.endsWith('.htm')) setFormat('html');
    if (!title.trim()) setTitle(picked.name.replace(/\.(html?|md|markdown)$/i, ''));
    const reader = new FileReader();
    reader.onload = () => { if (typeof reader.result === 'string') setContent(reader.result); };
    reader.readAsText(picked);
  }, [title]);

  const submit = useCallback(async () => {
    setError('');
    const cleanTitle = title.trim();
    if (!cleanTitle) { setError('请填写报告标题'); return; }
    if (!content.trim()) { setError('请粘贴报告内容或上传文件'); return; }
    setSubmitting(true);
    try {
      // 防御：只在 folderId 属于当前项目时才带上，杜绝跨项目 folderId 被静默丢弃。
      const validFolderId = visibleFolders.some((f) => f.id === folderId) ? folderId : '';
      const common = { projectId: projectId || null, folderId: validFolderId || null };
      const report = file
        ? await createReportFromFile({ title: cleanTitle, format, file, ...common })
        : await createReportFromText({ title: cleanTitle, format, content, ...common });
      onCreated(report);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }, [title, content, file, format, projectId, folderId, visibleFolders, onCreated]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>新建验收报告</DialogTitle>
          <DialogDescription>支持 HTML 与 Markdown。可直接粘贴内容，也可上传文件——两种方式都行。</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">标题</span>
            <input value={title} onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：登录页视觉验收 2026-06-20"
              className="h-9 w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 text-sm outline-none focus:border-primary/60" />
          </label>

          <div className="space-y-1.5">
            <span className="text-sm font-medium">格式</span>
            <div className="flex gap-2">
              {(['html', 'md'] as ReportFormat[]).map((f) => (
                <button key={f} type="button" onClick={() => setFormat(f)}
                  className={`inline-flex h-9 items-center gap-1.5 rounded-md border px-3 text-sm transition-colors ${format === f ? 'border-primary bg-primary/10 text-primary' : 'border-[hsl(var(--hairline))] text-muted-foreground hover:text-foreground'}`}>
                  {f === 'html' ? <FileCode2 className="h-4 w-4" /> : <FileText className="h-4 w-4" />}
                  {f === 'html' ? 'HTML' : 'Markdown'}
                </button>
              ))}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            {projects.length > 0 ? (
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">关联项目（可选）</span>
                <select value={projectId} onChange={(e) => { setProjectId(e.target.value); setFolderId(''); }}
                  className="h-9 w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 text-sm outline-none focus:border-primary/60">
                  <option value="">不关联（全局）</option>
                  {projects.map((p) => <option key={p.id} value={p.id}>{p.name || p.slug || p.id}</option>)}
                </select>
              </label>
            ) : null}
            {visibleFolders.length > 0 ? (
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">文件夹（可选）</span>
                <select value={folderId} onChange={(e) => setFolderId(e.target.value)}
                  className="h-9 w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 text-sm outline-none focus:border-primary/60">
                  <option value="">未归类</option>
                  {visibleFolders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                </select>
              </label>
            ) : null}
          </div>

          <div
            className={`rounded-md border border-dashed px-4 py-5 text-center text-sm transition-colors ${dragOver ? 'border-primary bg-primary/5' : 'border-[hsl(var(--hairline))]'}`}
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => { e.preventDefault(); setDragOver(false); const dropped = e.dataTransfer.files?.[0]; if (dropped) applyFile(dropped); }}>
            <input ref={fileInputRef} type="file" accept=".html,.htm,.md,.markdown,text/html,text/markdown" className="hidden"
              onChange={(e) => { const picked = e.target.files?.[0]; if (picked) applyFile(picked); }} />
            <Upload className="mx-auto mb-2 h-5 w-5 text-muted-foreground" />
            <div className="text-muted-foreground">
              拖拽 .html / .md 文件到此处，或{' '}
              <button type="button" className="font-medium text-primary underline-offset-2 hover:underline" onClick={() => fileInputRef.current?.click()}>点击选择文件</button>
            </div>
            {file ? <div className="mt-2 text-xs text-foreground">已选择：{file.name}（{formatBytes(file.size)}）</div> : null}
          </div>

          <label className="block space-y-1.5">
            <span className="text-sm font-medium">内容（粘贴或编辑）</span>
            <textarea value={content}
              onChange={(e) => { setContent(e.target.value); if (file) setFile(null); }}
              placeholder={format === 'html' ? '在此粘贴完整 HTML 报告…' : '在此粘贴 Markdown 报告…'}
              spellCheck={false}
              className="h-48 w-full resize-y rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-2 font-mono text-xs outline-none focus:border-primary/60"
              style={{ minHeight: 0 }} />
          </label>

          {error ? <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div> : null}

          <div className="flex justify-end gap-2 border-t border-[hsl(var(--hairline))] pt-4">
            <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={submitting}>取消</Button>
            <Button onClick={() => void submit()} disabled={submitting}>{submitting ? '创建中…' : '创建报告'}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
