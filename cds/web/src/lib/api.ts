/*
 * Thin fetch wrapper for the CDS REST API.
 *
 * - In production, prefer `/_cds/api/...` so dashboard/control-plane calls
 *   bypass preview branch routing and always reach the CDS master.
 * - In local dev, keep `/api/...` so the Vite proxy continues to work.
 * - Throws ApiError with status + body on non-2xx responses, so callers can
 *   distinguish 401 (login required) from 500 (server bug).
 * - apiRequest handles JSON. postSse consumes event streams without retrying writes.
 */

import { consumeSse } from './sse';
import { observeTransportFailure } from './healing-observations';
import { acknowledgeChange, isConfirmedChange } from './navigationReceipt';

export class ApiError extends Error {
  /**
   * 2026-05-28 增:transient 标志。
   *
   * 当后端 / CDN 临时返非 2xx 但响应**没有可读错误体**(典型 Cloudflare 边缘
   * 偶发 400/502/503,无 `error/message` 字段、无 x-cds-request-id)时打 true。
   * 调用方可以据此选择"静默吞掉 + 保留 lastKnownGood"而非弹错。
   *
   * 注意:有 body 或有 request-id 的失败不算 transient(那是真实的业务/服务端错)。
   */
  transient: boolean;

  constructor(
    public status: number,
    public body: unknown,
    message: string,
    public requestId?: string,
    transient = false,
  ) {
    super(message);
    this.name = 'ApiError';
    this.transient = transient;
  }
}

export interface ApiOptions {
  /** GET defaults to one transient retry. Set false for operations that may write, including alternate routes. */
  retryTransient?: boolean;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  /** Headers of the response actually returned, including a successful retry. */
  onSuccessHeaders?: (headers: Headers) => void;
}

export function apiUrl(path: string, hostname = currentHostname()): string {
  const url = path.startsWith('/') ? path : `/${path}`;
  if (url.startsWith('/_cds/') || !url.startsWith('/api/')) return url;
  return shouldPreferCdsPassthrough(hostname) ? `/_cds${url}` : url;
}

/**
 * 子 CDS 预览实例标记（Codex P1，2026-07-15）。预览实例的服务端在 index.html
 * 注入 window.__CDS_PREVIEW_INSTANCE__=true（server.ts sendReactIndex）：此时
 * dashboard 由子实例自己服务，`/_cds` 直通会被 forwarder 送回**父** CDS，必须关闭，
 * 让 /api/* 走同源直达子实例。
 */
export function isChildPreviewCdsInstance(): boolean {
  return typeof window !== 'undefined' &&
    (window as { __CDS_PREVIEW_INSTANCE__?: boolean }).__CDS_PREVIEW_INSTANCE__ === true;
}

function usesOwnDashboardApi(): boolean {
  return isChildPreviewCdsInstance() || (typeof window !== 'undefined' &&
    (window as { __CDS_SAME_ORIGIN_API__?: boolean }).__CDS_SAME_ORIGIN_API__ === true);
}

export function shouldPreferCdsPassthrough(hostname = currentHostname()): boolean {
  if (usesOwnDashboardApi()) return false;
  if (!hostname) return false;
  const normalized = hostname.toLowerCase();
  return !['localhost', '127.0.0.1', '::1'].includes(normalized);
}

/**
 * 2026-05-28: 静默 transient retry — Cloudflare 边缘 400/5xx 抖动专治。
 *
 * 如果第一次 fetch 收到的是 transient 形态(4xx/5xx + 空 body + 无 requestId),
 * 等 500ms 自动重试一次。99%+ 边缘抖动是单点的,第二次就成功了,调用方完全
 * 无感。两次都失败再抛 ApiError(此时 transient=true,调用方可选择静默)。
 *
 * 普通 GET 默认开启。会更新本地引用等有副作用的 GET 要显式关闭重试。POST/PUT 默认**不**自动重试(可能产生重复副作用),
 * 调用方需要时通过 `options.retryTransient: true` 显式开启。
 */
const TRANSIENT_STATUS = new Set([400, 502, 503, 504]);

function looksTransient(res: Response, parsed: unknown, requestId?: string): boolean {
  if (!TRANSIENT_STATUS.has(res.status)) return false;
  if (requestId) return false; // 真后端返的 4xx/5xx,不抖动
  return hasNoReadableError(parsed);
}

// 只重读列表的只读快照。不能扩大到 live、fresh 或隐式触发远端同步的 GET。
function isListSnapshot(path: string): boolean {
  return path === '/api/projects?view=cards'
    || /^\/api\/projects\/[a-zA-Z0-9_-]+\?view=branch-list(?:&projection=header)?$/.test(path)
    || /^\/api\/branches\?project=[a-zA-Z0-9_-]+&view=cards&live=false&fresh=0(?:&archives=rows)?$/.test(path);
}

export async function apiRequest<T = unknown>(
  path: string,
  options: ApiOptions = {}
): Promise<T> {
  const { method = 'GET', body, signal, headers } = options;
  const rawUrl = path.startsWith('/') ? path : `/${path}`;
  const url = apiUrl(rawUrl);
  const init: RequestInit = buildRequestInit(method, body, signal, headers);
  const allowRetry = options.retryTransient ?? (method === 'GET');

  const success = ({ res, parsed }: Awaited<ReturnType<typeof fetchAndParse>>): T => {
    options.onSuccessHeaders?.(res.headers);
    return parsed as T;
  };
  let result = await fetchAndParse(url, init);
  if (result.res.ok) return success(result);

  // ── transient 自动静默重试 ──
  // 网关可能附带一段非空文本。首屏没有可用快照时，沿用一次同地址重试的预算。
  // 保留带请求号、结构化诊断或明确等待要求的失败，不把它改写成另一入口的结果。
  const listRead = method === 'GET' && isListSnapshot(rawUrl);
  const listGateway = listRead && [502, 503, 504].includes(result.res.status);
  const retryable = listGateway
    ? !result.requestId && !result.res.headers.has('retry-after') && typeof result.parsed === 'string'
    : looksTransient(result.res, result.parsed, result.requestId);
  if (allowRetry && retryable) {
    // eslint-disable-next-line no-console
    console.warn('[apiRequest transient retry]', method, url, `HTTP ${result.res.status}`);
    await new Promise((r) => setTimeout(r, 500));
    signal?.throwIfAborted();
    // 重试可能明确返回拒绝、诊断或请求号。后续判断与展示都以最终响应为准。
    result = await fetchAndParse(url, init);
    if (result.res.ok) return success(result);
  }

  const retryUrl = alternateApiUrl(rawUrl, url);
  const shouldRetryAlternate =
    allowRetry && method === 'GET' &&
    !(listRead && (listGateway || result.res.status === 429 || result.res.headers.has('retry-after'))) &&
    Boolean(retryUrl) &&
    result.res.status !== 401 && result.res.status !== 403 &&
    !result.requestId &&
    hasNoReadableError(result.parsed);

  if (shouldRetryAlternate && retryUrl) {
    const retry = await fetchAndParse(retryUrl, init);
    if (retry.res.ok) return success(retry);
    throwApiError(method, retryUrl, retry.res, retry.parsed, retry.requestId);
  }

  throwApiError(method, url, result.res, result.parsed, result.requestId);
}

// Keep the stream reader with the control-plane client. A separate shared
// action chunk made read-only drawer navigation depend on its availability.
// Never replay a deployment, even when its response is lost.
export async function postSse(
  path: string,
  body: unknown,
  onEvent: (event: string, data: unknown) => void,
): Promise<void> {
  // 与 apiRequest 同一条控制面路径：预览域名上 /api/* 要改写成 /_cds/api/* 送回 CDS，
  // 直接 fetch(path) 会打到预览应用自己（Codex 四轮 P1）
  const res = await fetch(apiUrl(path), {
    method: 'POST',
    credentials: 'include',
    headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });

  if (!res.ok) {
    const text = await res.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch { /* keep text */ }
    const message =
      typeof parsed === 'object' && parsed !== null && 'message' in parsed && (parsed as { message: unknown }).message
        ? String((parsed as { message: unknown }).message)
        : typeof parsed === 'object' && parsed !== null && 'error' in parsed
          ? String((parsed as { error: unknown }).error)
          : `${path} -> ${res.status}`;
    throw new ApiError(res.status, parsed, message, res.headers.get('x-cds-request-id') || undefined);
  }
  await consumeSse(res, onEvent);
}

function alternateApiUrl(rawUrl: string, primaryUrl: string): string | null {
  if (!rawUrl.startsWith('/api/')) return null;
  // 子 CDS 预览实例（Codex P2）：transient 兜底重试也不许切 /_cds——那会被
  // forwarder 送回父实例，把父数据当成子实例数据渲染。子实例只有同源一条路。
  if (usesOwnDashboardApi()) return null;
  if (shouldPreferCdsPassthrough() && primaryUrl.startsWith('/_cds/api/')) return null;
  if (primaryUrl.startsWith('/_cds/api/')) return rawUrl;
  if (primaryUrl.startsWith('/api/')) return `/_cds${primaryUrl}`;
  return null;
}

function currentHostname(): string {
  if (typeof window === 'undefined') return '';
  return window.location.hostname;
}

function buildRequestInit(
  method: NonNullable<ApiOptions['method']>,
  body: unknown,
  signal: AbortSignal | undefined,
  headers: Record<string, string> | undefined
): RequestInit {
  const init: RequestInit = {
    method,
    credentials: 'include',
    headers: { Accept: 'application/json', ...(headers || {}) },
    signal,
  };

  if (body !== undefined) {
    (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  return init;
}

async function fetchAndParse(
  url: string,
  init: RequestInit,
  headersReceived?: () => void,
): Promise<{ res: Response; parsed: unknown; requestId?: string }> {
  const res = await fetch(url, init).catch(error => {
    if (!init.signal?.aborted) observeTransportFailure(url, error);
    throw error;
  });
  headersReceived?.();
  const text = await res.text();
  let parsed: unknown = text;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      // leave as text
    }
  }
  if (isConfirmedChange(init.method ?? 'GET', res.status, parsed)) acknowledgeChange();
  const requestId = res.headers.get('x-cds-request-id') || undefined;
  return { res, parsed, requestId };
}

/** One foreground retry at most. Both attempts share the drawer's 15 s deadline.
 * Any response headers stop the short timer, even when a body arrives late. */
export async function readActivitySnapshot<T>(path: string, signal: AbortSignal,
  onRetry?: (reason: 'timeout' | 'gateway') => void): Promise<T> {
  if (!/^\/api\/branches\/[^/?#]+\/activity-logs\?limit=100$/.test(path)) throw new Error('无效的活动日志地址');
  signal.throwIfAborted();
  const once = () => apiRequest<T>(path, { signal, retryTransient: false });
  if (!onRetry) return once();
  const first = new AbortController();
  const cancel = () => first.abort();
  signal.addEventListener('abort', cancel, { once: true });
  let deadline = false;
  // Allow several times the measured upper end of successful reads before giving up the connection.
  const timer = window.setTimeout(() => { deadline = true; first.abort(); }, 2500);
  const url = apiUrl(path);
  try {
    const { res, parsed, requestId } = await fetchAndParse(url, buildRequestInit('GET', undefined, first.signal, undefined),
      () => window.clearTimeout(timer));
    if (res.ok) return parsed as T;
    if (res.headers.has('retry-after') || !looksTransient(res, parsed, requestId)) {
      throwApiError('GET', url, res, parsed, requestId);
    }
  } catch (error) {
    if (!deadline || error instanceof ApiError) throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    window.clearTimeout(timer);
  }
  signal.throwIfAborted();
  if (!deadline) await new Promise(resolve => window.setTimeout(resolve, 500));
  while (document.hidden) {
    // An abort also resolves the wait. Never register again on an aborted signal.
    signal.throwIfAborted();
    await new Promise<void>(resolve => {
      const resume = () => {
        if (document.hidden && !signal.aborted) return;
        signal.removeEventListener('abort', resume);
        document.removeEventListener('visibilitychange', resume);
        resolve();
      };
      document.addEventListener('visibilitychange', resume);
      signal.addEventListener('abort', resume, { once: true });
    });
  }
  signal.throwIfAborted();
  onRetry(deadline ? 'timeout' : 'gateway');
  return once();
}

function hasNoReadableError(parsed: unknown): boolean {
  if (typeof parsed === 'string') return parsed.trim().length === 0;
  if (!parsed || typeof parsed !== 'object') return true;
  const body = parsed as Record<string, unknown>;
  return !['message', 'detail', 'hint', 'error'].some((key) => {
    const value = body[key];
    return typeof value === 'string' && value.trim().length > 0;
  });
}

// ── Acceptance reports (CDS self-hosted, 2026-06-20) ──

export type ReportFormat = 'html' | 'md';

export type ReportVerdict = 'pass' | 'conditional' | 'fail';

export interface AcceptanceReport {
  /** 正文含带视频源的播放器。旧报告可能尚未识别。 */
  hasVideo?: boolean;
  classification?: import('../../../src/shared/notification-templates').ReportClassification;
  monitorEvent?: import('../../../src/shared/notification-templates').ReportMonitorEvent;
  reportType?: 'acceptance' | 'code-review';
  reviewTaskId?: string;
  id: string;
  title: string;
  format: ReportFormat;
  projectId?: string | null;
  /** 列表接口附带：项目 slug，便于跨系统按项目归类展示。 */
  projectSlug?: string | null;
  branchId?: string | null;
  folderId?: string | null;
  sizeBytes: number;
  /** 验收结论（看板分组）。 */
  verdict?: ReportVerdict | null;
  /** 验收档位（自由文本）。 */
  tier?: string | null;
  /** 缺陷计数（按严重度）。 */
  defectCounts?: Record<string, number> | null;
  /** E1 部署上下文：commit SHA。 */
  commitSha?: string | null;
  /** E1 部署上下文：分支名。 */
  branch?: string | null;
  /** E1 部署上下文：PR 编号。 */
  prNumber?: number | null;
  /** E1 部署上下文：部署模式。 */
  deployMode?: string | null;
  /** E6 匿名分享 token（/r/<token> 只读公开链接）；null=未分享。 */
  shareToken?: string | null;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReportFolder {
  id: string;
  name: string;
  projectId?: string | null;
  /** 父文件夹 ID（嵌套层级，根级为 null）。 */
  parentId?: string | null;
  sortOrder: number;
  createdAt: string;
}

export interface KnowledgeBaseConnection {
  id: string;
  name: string;
  partnerKind: 'map' | 'cli' | 'other';
  status: 'pending-pairing' | 'active' | 'revoked';
  partnerName?: string;
  partnerBaseUrl?: string;
}

/**
 * List report metadata, newest first. `projectId` filters by project;
 * `folderId` filters by folder ('none' = 仅未归类的报告).
 */
export async function listReports(projectId?: string, folderId?: string): Promise<AcceptanceReport[]> {
  const params = new URLSearchParams();
  if (projectId) params.set('projectId', projectId);
  if (folderId) params.set('folderId', folderId);
  const qs = params.toString() ? `?${params.toString()}` : '';
  const res = await apiRequest<{ reports: AcceptanceReport[] }>(`/api/reports${qs}`);
  return res.reports;
}

/** List report folders for a project scope (omit projectId for global/CDS-self). */
// ── 验收主页聚合（结论优先，2026-09-08）──
// 类型与 cds/src/services/acceptance-overview.ts 的导出一一对应；后端是 SSOT。

export type ReportKind =
  | '功能验收' | '每日验收' | 'PR验收' | 'Commit验收' | '分支验收' | '缺陷复测' | '视觉回归' | '发布验收' | '规范演练' | '其他';

export interface OverviewReportRef {
  id: string;
  title: string;
  kind: ReportKind;
  target: string;
  targetDate: string | null;
  verdict: ReportVerdict | null;
  tier: string | null;
  defectCounts: Record<string, number> | null;
  projectId: string | null;
  branch: string | null;
  commitSha: string | null;
  prNumber: number | null;
  createdAt: string;
  shared: boolean;
  version: number;
  supersedes: string[];
}

export interface OverviewCluster {
  id: string;
  verdict: 'fail' | 'conditional' | 'conflict';
  target: string;
  projectId: string | null;
  kinds: ReportKind[];
  count: number;
  /** 未通过份数（口径冲突簇里两种结论都真实存在，条形按此拆段）。 */
  failCount: number;
  /** 有条件份数。 */
  conditionalCount: number;
  reportIds: string[];
  latestReportId: string;
  latestCreatedAt: string;
  defectCounts: Record<string, number>;
  streakWindows: number;
}

export interface OverviewDay {
  date: string;
  reports: Array<{ id: string; verdict: ReportVerdict | null }>;
  worst: ReportVerdict | null;
}

export type MergeCoverageStatus = 'verified' | 'conditional' | 'failed' | 'unverified';

export interface OverviewMergeItem {
  branch: string;
  projectId: string;
  prNumber: number | null;
  prUrl: string | null;
  mergeCommitSha: string | null;
  mergedAt: string;
  status: MergeCoverageStatus;
  reportIds: string[];
}

export interface ReportsOverview {
  window: { from: string; to: string; days: number; previousFrom: string };
  headline: {
    status: 'broken' | 'ok' | 'untested';
    statusLabel: string;
    sentence: string;
    supports: Array<{ kind: 'new' | 'coverage' | 'decision'; text: string; anchor: 'clusters' | 'coverage' | 'ledger' }>;
  };
  releaseGate: { state: 'blocked' | 'open' | 'unknown'; reason: string; latest: OverviewReportRef | null; lastPass: OverviewReportRef | null };
  totals: {
    archived: number; folded: number; counted: number; pass: number; conditional: number; fail: number; undetermined: number;
    previous: { counted: number; pass: number; conditional: number; fail: number; undetermined: number };
  };
  passRate: { kind: ReportKind; numerator: number; denominator: number; rate: number | null; previous: { numerator: number; denominator: number; rate: number | null } };
  kinds: Array<{ kind: ReportKind; count: number }>;
  clusters: OverviewCluster[];
  daily: OverviewDay[];
  mergeCoverage: { items: OverviewMergeItem[]; counts: Record<MergeCoverageStatus, number> };
  reports: OverviewReportRef[];
  /** 被取代的早期版本；台账「展开被取代版本」时用它拿服务端解析出的 kind。 */
  supersededReports: OverviewReportRef[];
}

/** 验收主页聚合；days 为时间窗天数，时区偏移取浏览器本地。 */
/** 验收流水线总览（跨项目，一行一个项目）。首页给老板 / 观察者 / 架构师看的那一屏。 */
export type ChangeStage = 'created' | 'deployed' | 'accepted' | 'merged';
export type LeakKind =
  | 'deployed-not-accepted' | 'merged-not-accepted' | 'merged-while-failing'
  | 'report-missing-change-key';

export interface PipelineFunnel {
  changes: number;
  deployed: number;
  accepted: number;
  merged: number;
  /** 三档计数，不给通过率（分母失真且规范未定义）。 */
  pass: number;
  conditional: number;
  fail: number;
  undetermined: number;
}

export interface PipelineLeak {
  kind: LeakKind;
  subject: string;
  /** null = 无主报告（报告自己没记项目），不是「所有项目」。 */
  projectId: string | null;
  reportIds: string[];
}

export interface PipelineProjectRow {
  projectId: string;
  projectName: string;
  funnel: PipelineFunnel;
  leaks: Record<LeakKind, number>;
  missingKinds: ReportKind[];
  /** 记了标识却挂不到现存改动的报告数：它验的分支已被回收，无从核对——是背景说明，不是漏。 */
  staleReports: number;
  inFlight: number;
  lastActivityAt: string | null;
  githubLinked: boolean;
}

export interface PipelineOverview {
  generatedAt: string;
  recentDays: number | null;
  total: PipelineFunnel;
  totalLeaks: Record<LeakKind, number>;
  projects: PipelineProjectRow[];
  staleReports: number;
  leaks: PipelineLeak[];
}

/**
 * 验收流水线的日序列（走向）。与 PipelineOverview 同一次请求返回。
 *
 * 每条数组长度都恒等于 days.length，没有数据的那天是 0 而不是缺项——
 * 缺项会让折线在空白日直接连线，把 41 个没人验收的日子画成一条平滑的斜坡。
 */
export interface PipelineSeries {
  days: string[];
  changes: number[];
  pass: number[];
  conditional: number[];
  fail: number[];
  /** 有报告但结论字段为空。不是第四种结论。 */
  undetermined: number[];
  projects: Array<{
    projectId: string | null; projectName: string; counts: number[]; total: number;
    /** 见下方同名字段；旧后端没有这个字段。 */
    leadIn?: number[];
  }>;
  otherProjects: { count: number; total: number };
  /**
   * 显示窗口**之前**那几天，只为把滚动均值的头几天算准——先在「预热 + 显示」上滚动，
   * 再裁掉预热段。没有它的话开头几天只有 1~6 个样本，而图上每点都标着 7 日均。
   * 裁多少由它自己的长度决定，前端不假设是几天。旧后端不返回它，那时按 0 天预热走，
   * 行为与从前一致（少几天样本，但不会崩）。
   */
  leadIn?: {
    days: string[];
    changes: number[];
    pass: number[];
    conditional: number[];
    fail: number[];
    undetermined: number[];
  };
  lastDayPartial: boolean;
  /** 后端明说这份序列没有部署这一环，页面照实交代，不要自己补一条。 */
  deployNote: 'no-deploy-history';
}

export async function fetchReportsPipeline(
  input: { recentDays?: number | null; seriesDays?: number } = {},
): Promise<{ pipeline: PipelineOverview; series: PipelineSeries | null }> {
  const params = new URLSearchParams();
  if (input.recentDays) params.set('recentDays', String(input.recentDays));
  if (input.seriesDays) params.set('seriesDays', String(input.seriesDays));
  const qs = params.toString();
  const res = await apiRequest<{ pipeline: PipelineOverview; series?: PipelineSeries }>(
    `/api/reports/pipeline${qs ? `?${qs}` : ''}`,
  );
  // series 允许缺失：旧后端不返回它，那时页面只画存量，不画走向，也不能崩。
  return { pipeline: res.pipeline, series: res.series ?? null };
}

export async function fetchReportsOverview(input: { projectId?: string; days?: number } = {}): Promise<ReportsOverview> {
  const params = new URLSearchParams();
  if (input.projectId) params.set('projectId', input.projectId);
  if (input.days) params.set('days', String(input.days));
  params.set('tzOffset', String(new Date().getTimezoneOffset()));
  const res = await apiRequest<{ overview: ReportsOverview }>(`/api/reports/overview?${params.toString()}`);
  return res.overview;
}

export async function listReportFolders(projectId?: string): Promise<ReportFolder[]> {
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  const res = await apiRequest<{ folders: ReportFolder[] }>(`/api/report-folders${qs}`);
  return res.folders;
}

export async function createReportFolder(
  name: string,
  projectId?: string | null,
  parentId?: string | null,
): Promise<ReportFolder> {
  const res = await apiRequest<{ folder: ReportFolder }>('/api/report-folders', {
    method: 'POST',
    body: { name, projectId: projectId ?? null, parentId: parentId ?? null },
  });
  return res.folder;
}

export async function renameReportFolder(id: string, name: string): Promise<ReportFolder> {
  const res = await apiRequest<{ folder: ReportFolder }>(`/api/report-folders/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { name },
  });
  return res.folder;
}

export async function deleteReportFolder(id: string): Promise<void> {
  await apiRequest(`/api/report-folders/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** Move a report into a folder (folderId=null detaches it). */
export async function moveReportToFolder(id: string, folderId: string | null): Promise<AcceptanceReport> {
  const res = await apiRequest<{ report: AcceptanceReport }>(`/api/reports/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { folderId },
  });
  return res.report;
}

export async function getReport(id: string): Promise<AcceptanceReport> {
  const res = await apiRequest<{ report: AcceptanceReport }>(`/api/reports/${encodeURIComponent(id)}`);
  return res.report;
}

/** E6: 生成（幂等返回已有）报告匿名只读分享链接 /r/<token>。 */
export async function enableReportShare(id: string): Promise<{ report: AcceptanceReport; shareUrl: string }> {
  return apiRequest<{ report: AcceptanceReport; shareUrl: string }>(`/api/reports/${encodeURIComponent(id)}/share`, {
    method: 'POST',
  });
}

/** E6: 撤销报告分享链接（立即失效）。 */
export async function disableReportShare(id: string): Promise<AcceptanceReport> {
  const res = await apiRequest<{ report: AcceptanceReport }>(`/api/reports/${encodeURIComponent(id)}/share`, {
    method: 'DELETE',
  });
  return res.report;
}

export interface PushToPrResult {
  ok: boolean;
  prNumber: number;
  repo: string;
  commentUrl?: string;
  checkRun?: { id: number; htmlUrl: string };
  warnings: string[];
}

/** E4: 把验收结论作为 PR 评论 + check-run 回写到关联 PR。 */
export async function pushReportToPr(id: string): Promise<PushToPrResult> {
  return apiRequest<PushToPrResult>(`/api/reports/${encodeURIComponent(id)}/push-to-pr`, { method: 'POST' });
}

/** Create a report via the JSON paste path. */
export async function createReportFromText(input: {
  title: string;
  format: ReportFormat;
  content: string;
  projectId?: string | null;
  branchId?: string | null;
  folderId?: string | null;
}): Promise<AcceptanceReport> {
  const res = await apiRequest<{ report: AcceptanceReport }>('/api/reports', {
    method: 'POST',
    body: input,
  });
  return res.report;
}

/**
 * Create a report via the multipart file-upload path. Multipart must fetch
 * directly (the apiRequest wrapper is JSON-only). Mirrors apiUrl()'s
 * passthrough handling so dashboard calls reach the CDS master.
 */
export async function createReportFromFile(input: {
  title: string;
  format?: ReportFormat;
  file: File;
  projectId?: string | null;
  branchId?: string | null;
  folderId?: string | null;
}): Promise<AcceptanceReport> {
  const form = new FormData();
  form.append('title', input.title);
  if (input.format) form.append('format', input.format);
  if (input.projectId) form.append('projectId', input.projectId);
  if (input.branchId) form.append('branchId', input.branchId);
  if (input.folderId) form.append('folderId', input.folderId);
  form.append('file', input.file, input.file.name);

  const url = apiUrl('/api/reports');
  const res = await fetch(url, {
    method: 'POST',
    credentials: 'include',
    headers: { Accept: 'application/json' },
    body: form,
  });
  const text = await res.text();
  let parsed: unknown = text;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { /* keep text */ }
  if (!res.ok) {
    throwApiError('POST', url, res, parsed, res.headers.get('x-cds-request-id') || undefined);
  }
  return (parsed as { report: AcceptanceReport }).report;
}

export async function deleteReport(id: string): Promise<void> {
  await apiRequest(`/api/reports/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** Fetch raw report content as text (for Markdown conversion or inspection). */
export async function fetchReportRaw(id: string): Promise<string> {
  const url = apiUrl(`/api/reports/${encodeURIComponent(id)}/raw`);
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) {
    // 必须先把错误体读出来再抛：这里以前传的是 undefined，于是服务端明明回了
    //「报告正文已丢失，原因是 …」，用户看到的却是「服务拒绝了请求，但没有返回
    // 可读错误原因 (HTTP 404)」——最需要原因的那一屏恰好把原因扔了。
    let parsed: unknown;
    try {
      const text = await res.text();
      try { parsed = JSON.parse(text); } catch { parsed = text; }
    } catch { /* 连体都读不出来时退回原行为 */ }
    throwApiError('GET', url, res, parsed, res.headers.get('x-cds-request-id') || undefined);
  }
  return res.text();
}

/** Absolute URL for the raw report endpoint (used as iframe src for HTML). */
export function reportRawUrl(id: string): string {
  return apiUrl(`/api/reports/${encodeURIComponent(id)}/raw`);
}

/** Authenticated ZIP download containing report body, metadata and referenced assets. */
export function reportDownloadUrl(id: string): string {
  return apiUrl(`/api/reports/${encodeURIComponent(id)}/download`);
}

export async function listKnowledgeBaseConnections(): Promise<KnowledgeBaseConnection[]> {
  const res = await apiRequest<{ connections: KnowledgeBaseConnection[] }>('/api/cds-system/connections');
  return res.connections;
}

// ── Local users + activity (auth-local, 2026-06-20) ──

export type CdsAuthProvider = 'github' | 'local' | 'legacy' | 'sso';

export interface CdsPublicUser {
  canManageAccount?: boolean;
  id: string;
  username: string | null;
  githubLogin: string;
  name: string;
  email: string | null;
  avatarUrl: string | null;
  authProvider: CdsAuthProvider;
  isSystemOwner: boolean;
  role?: 'owner' | 'admin' | 'member';
  externalLoginAllowed?: boolean;
  linkedLogins?: Partial<Record<'github' | 'google', string>>;
  hasPassword?: boolean;
  invitationPending?: boolean;
  status: 'active' | 'disabled';
  lastLoginAt: string | null;
  createdAt: string;
}

export interface CdsUserActivity {
  id: string;
  userId: string;
  userLogin: string;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  summary: string;
  ip?: string | null;
  at: string;
}

export interface CdsAuthPublicStatus {
  preview?: { project?: string; branch?: string; pullRequest?: number; policyUrl?: string };
  mode: 'disabled' | 'basic' | 'github' | 'sso';
  enabled: boolean;
  accountProviders?: { github: boolean; google: boolean };
  loginMethods: {
    github: boolean;
    local: boolean;
    sso: boolean;
    passkey?: boolean;
  };
  capabilities: {
    userManagement: boolean;
    userActivity: boolean;
    durableUsers: boolean;
  };
  sso?: {
    enabled: boolean;
    providerId: string;
    label: string;
  };
}

/** Public auth capability probe for the login page. Does not expose current user details. */
export async function fetchAuthPublicStatus(): Promise<CdsAuthPublicStatus> {
  const status = await apiRequest<CdsAuthPublicStatus>('/api/auth/public-status');
  if (status.loginMethods) return status;
  // An older instance may report only its configured authentication mode.
  return {
    ...status,
    loginMethods: {
      github: status.mode === 'github',
      local: status.mode === 'basic',
      sso: status.mode === 'sso' && status.sso?.enabled === true,
    },
  };
}

export async function exchangeTicketSso(input: {
  code: string;
  state: string;
}): Promise<{ success: boolean; redirect: string }> {
  return apiRequest('/api/auth/sso/exchange', { method: 'POST', body: input });
}

export interface TicketSsoConfig {
  enabled: boolean;
  providerId: string;
  label: string;
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  hasClientSecret: boolean;
  managedByEnvironment: boolean;
  defaultRedirect: string;
}

export async function fetchTicketSsoConfig(): Promise<TicketSsoConfig> {
  return apiRequest('/api/auth/sso/config');
}

export async function updateTicketSsoConfig(input: Omit<TicketSsoConfig, 'hasClientSecret' | 'managedByEnvironment'> & {
  clientSecret?: string;
}): Promise<TicketSsoConfig> {
  return apiRequest('/api/auth/sso/config', { method: 'PUT', body: input });
}

export interface CdsInstanceMode {
  /** true = 预览实例（CDS 托管 CDS 的分支预览），宿主/docker 操作已禁用。 */
  previewInstance: boolean;
  /** 预览实例装入的父实例数据镜像摘要；生产实例恒为 null / 缺席。 */
  mirror?: PreviewMirrorSummary | null;
}

/** 父实例镜像摘要（services/preview-mirror.ts 的 LoadedPreviewMirrorSummary）。 */
export interface PreviewMirrorSummary {
  capturedAt: string;
  label: string;
  projects: number;
  branches: number;
  runningBranches: number;
  containersWithMetrics: number;
}

export function formatMirrorCapturedAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** 实例模式探针（公开）。预览实例时 Shell 顶部渲染提示条。 */
export async function fetchInstanceMode(): Promise<CdsInstanceMode> {
  return apiRequest<CdsInstanceMode>('/api/instance-mode');
}

/** Whether the system needs first-run bootstrap (zero users). Public. */
export async function fetchBootstrapStatus(): Promise<{ needsBootstrap: boolean }> {
  return apiRequest<{ needsBootstrap: boolean }>('/api/auth/bootstrap-status');
}

/**
 * Probe whether the current same-origin session cookie is still valid.
 *
 * `GET /api/me` 是唯一能判断「当前 HttpOnly 会话 cookie 是否还有效」的途径
 * （cookie 设了 HttpOnly,前端 JS 读不到）。200 = 已登录;401 = 未登录。
 * 网络/瞬时错误一律按「未登录」处理,宁可多弹一次登录框也不要把匿名用户
 * 误判成已登录后丢进控制台再吃 401。
 */
export async function fetchSessionAuthed(): Promise<boolean> {
  try {
    await apiRequest('/api/me');
    return true;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return false;
    return false;
  }
}

/** Create the first local system-owner account (only valid when zero users). */
export async function bootstrapFirstUser(input: {
  username: string;
  password: string;
  name?: string;
}): Promise<{ user: CdsPublicUser }> {
  return apiRequest('/api/auth/bootstrap', { method: 'POST', body: input });
}

/** Local username + password login. Sets the shared session cookie on success. */
export async function localLogin(input: {
  username: string;
  password: string;
}): Promise<{ user: CdsPublicUser }> {
  return apiRequest('/api/auth/login', { method: 'POST', body: input });
}

/** Change the current user's own password. */
export async function changeMyPassword(input: {
  oldPassword: string;
  newPassword: string;
}): Promise<void> {
  await apiRequest('/api/auth/change-password', { method: 'POST', body: input });
}

/** List the accounts within the current manager's scope. */
export async function listUsers(signal?: AbortSignal): Promise<CdsPublicUser[]> {
  const res = await apiRequest<{ users: CdsPublicUser[] }>('/api/auth/users', { signal });
  return res.users;
}

/** Provision an account within the current manager's role. */
export async function createLocalUser(input: {
  username: string;
  password: string;
  name?: string;
  role?: 'admin' | 'member';
  externalLoginAllowed?: boolean;
  temporaryPassword?: boolean;
}): Promise<CdsPublicUser> {
  const res = await apiRequest<{ user: CdsPublicUser }>('/api/auth/users', { method: 'POST', body: input });
  return res.user;
}

export async function inviteLocalUser(input: {
  username: string;
  name?: string;
  role: 'admin' | 'member';
  externalLoginAllowed: boolean;
}): Promise<{ user: CdsPublicUser; invitation: { path: string; expiresAt: string } }> {
  return apiRequest('/api/auth/users', { method: 'POST', body: { ...input, invite: true } });
}

/** Enable an account or assign the administrator role (system-owner only). */
export async function updateUser(
  id: string,
  input: { status?: 'active'; role?: 'admin'; externalLoginAllowed?: boolean },
): Promise<CdsPublicUser | null> {
  const res = await apiRequest<{ user: CdsPublicUser | null }>(
    `/api/auth/users/${encodeURIComponent(id)}`,
    { method: 'PATCH', body: input },
  );
  return res.user;
}

/** Query user activity, newest-first. Owner may pass userId; others see only their own. */
export async function listUserActivity(opts: { userId?: string; limit?: number } = {}): Promise<CdsUserActivity[]> {
  const qs = new URLSearchParams();
  if (opts.userId) qs.set('userId', opts.userId);
  if (opts.limit) qs.set('limit', String(opts.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await apiRequest<{ activity: CdsUserActivity[] }>(`/api/auth/activity${suffix}`);
  return res.activity;
}

function throwApiError(
  method: string,
  url: string,
  res: Response,
  parsed: unknown,
  requestId: string | undefined
): never {
  if (res.status >= 500 && !requestId) observeTransportFailure(url);
  const details: string[] = [];
  if (typeof parsed === 'object' && parsed !== null) {
    const body = parsed as Record<string, unknown>;
    for (const key of ['message', 'detail', 'hint', 'error']) {
      const value = body[key];
      if (typeof value === 'string' && value.trim() && !details.includes(value.trim())) {
        details.push(value.trim());
      }
    }
  } else if (typeof parsed === 'string' && parsed.trim()) {
    details.push(parsed.trim().slice(0, 240));
  }

  // 2026-05-28 用户反馈"GET /_cds/api/branches?...失败 (HTTP 400)"太吓人:
  // 当后端 / CDN 临时拒绝且**没给可读错误体也没 requestId**,几乎肯定是
  // Cloudflare 边缘抖动 / 临时连接重置。这种情况标 transient,UI 端用一句
  // 友好文案("网络抖动,已保留缓存"),完整诊断只去 console。
  const isTransient = !details.length && !requestId && (
    res.status === 400 || res.status === 502 || res.status === 503 || res.status === 504
  );

  let message: string;
  if (isTransient) {
    // 用户可见文案:短 + 友好,不带 URL / status / requestId
    message = '网络抖动,稍后会自动恢复';
    // 完整诊断到 console,方便 F12 复盘
    // eslint-disable-next-line no-console
    console.warn('[cds-api transient]', method, url, `HTTP ${res.status}`, parsed);
  } else {
    const reason = details.length
      ? details.join(' · ')
      : '服务拒绝了请求，但没有返回可读错误原因';
    const requestSuffix = requestId ? ` · requestId=${requestId}` : '';
    message = `${method} ${url} 失败：${reason} (HTTP ${res.status})${requestSuffix}`;
  }
  throw new ApiError(res.status, parsed, message, requestId, isTransient);
}
