import { preferredFilmAudio, readHostedFilm, type FilmGrant } from './directFilm';
import { getWebHostingUploadError, isWebHostingVideo } from '@/lib/webHostingUploadLimits';
import { apiDownload, apiMultipartRequest, apiRequest, type ApiDownloadedFile } from '@/services/real/apiClient';
import type { WebHostingRole } from '@/services/real/teams';
import { api } from '@/services/api';
import { useAuthStore } from '@/stores/authStore';
import type { ApiResponse } from '@/types/api';
import { connectSse } from '@/lib/useSseStream';
import type { SseEvent } from '@/lib/sse';

// ─── Types ───

export interface HostedSiteTrafficScope {
  visits: number;
  visitors: number;
  lastViewedAt?: string | null;
}
export interface HostedSiteTraffic {
  all: HostedSiteTrafficScope;
  external: HostedSiteTrafficScope;
  activeShareLinks: number;
}

export interface HostedSiteActivity {
  /** 服务端按已成功发布的内容修改与回退版本统计，不含基线、草稿或元信息修改。 */
  editCount: number;
  /** 服务端判断：近七天创建且当前用户未打开。 */
  isNew: boolean;
}

export interface HostedSiteFile {
  path: string;
  cosKey: string;
  size: number;
  mimeType: string;
}

export interface HostedSite {
  isCodeVideo?: boolean;
  id: string;
  title: string;
  description?: string;
  sourceType: string;
  sourceRef?: string;
  cosPrefix: string;
  entryFile: string;
  /** 自动包装的资产类型 ("pdf" / "video" / "markdown" / undefined=非包装站)；用于区分用户上传的"index.html + .pdf" 与系统自动包装的 PDF 壳子 */
  wrappedAssetType?: string;
  /** 入口 HTML 是不是一套幻灯片（后端上传时扫签名落库）；老数据没有这个字段 */
  isSlideDeck?: boolean;
  siteUrl: string;
  /**
   * PDF 包装站的原始 PDF 直链（后端算出，不入库）。
   *
   * 刻意写成**必填**而不是 `pdfAssetUrl?: string`：站内大预览要靠它绕开依赖第三方 CDN 的
   * PDF.js 壳子，而这个字段此前只挂在 SharedSiteInfo 上，站内列表根本收不到——判据在、数据不在，
   * 大预览的「绕开壳子」分支永远走不到，源码扫描型守卫还看不出来。
   * 声明成必填后，只要后端哪天不再下发、或有人把它从这个接口删掉，
   * resolveSitePreviewSource 的调用点会直接编译不过（predicate-and-wiring-discipline 形状 2）。
   */
  pdfAssetUrl: string | undefined;
  /** 后端依据当前文件清单派生的 PDF 下载白名单。 */
  pdfFilePaths?: string[];
  zipHomepageAssetPath?: string | null;
  files: HostedSiteFile[];
  /** 服务端依据文件角色判定：系统 sidecar 不会把自包含 HTML 误标成多文件站。 */
  contentShape?: 'self-contained-html' | 'multi-file';
  requiresPreviewBridge?: boolean;
  totalSize: number;
  tags: string[];
  folder?: string;
  /** 服务端权威文件夹名称键；禁止在浏览器端重新实现 Unicode 大小写归一化。 */
  folderCanonicalName: string;
  coverImageUrl?: string;
  ownerUserId: string;
  /** 分享到的团队 ID 列表（仅网页托管消费） */
  sharedTeamIds?: string[];
  /** 团队空间分组归属（专题/日常分类的 WebPageGroup.Id；null/undefined = 未分组） */
  groupId?: string | null;
  viewCount: number;
  /** 可见性：private = 仅自己可见 | public = 出现在 /u/:username 公开页 */
  visibility?: 'private' | 'public';
  /** 首次设为 public 的时间 */
  publishedAt?: string | null;
  /** 是否允许被评论（默认 true，owner 可关闭） */
  commentsEnabled?: boolean;
  /** 阅读页的版本入口。缺字段时默认关闭。 */
  showVersionHistory?: boolean;
  /**
   * 是否开放「向我提问」。**三态**，别当 boolean 用：
   * null / 缺字段 = 站点没单独表过态（含全部存量站点与新上传）→ 读取 owner 个人默认；
   * true = 明确打开；false = 明确关掉。
   * 个人也没设置时走系统默认关闭。后端唯一判定源是 AskAccessPolicy.IsAskOn
   * （还要叠加形态是否支持），前端不得只看这个字段猜有效值。
   */
  askEnabled?: boolean | null;
  /** 站点级开场问题题库（分享时可从中挑几条） */
  askSuggestedQuestions?: string[];
  askAllowAnonymous?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface HostedSiteRevision {
  textChange?: import('../contracts/textChange').TextChangeDetail | null;
  versionLabel?: string | null;
  contentVersionKey?: string | null;
  createdByUserId?: string;
  id: string;
  siteId: string;
  status: 'draft' | 'publishing' | 'published' | 'rejected';
  source: 'baseline' | 'ai-edit' | 'rollback';
  parentRevisionId?: string | null;
  rollbackTargetRevisionId?: string | null;
  sourceRunId?: string | null;
  instruction?: string | null;
  runtime: 'map-gateway' | 'open-design' | 'codex' | 'manual' | 'text-change' | 'text-change-undo';
  knowledgeEntryIds: string[];
  sourceInputs?: {
    instruction: string;
    attachments: Array<{ attachmentId: string; fileName: string; size?: number | null; textPreview?: string | null; previewTruncated?: boolean }>;
    chips: string[];
    referenceStyleCheck?: 'matched' | 'mismatch' | 'unavailable' | null;
  } | null;
  basedOnContentVersion: string;
  publishedContentVersion?: string | null;
  createdAt: string;
  publishedAt?: string | null;
  rejectedAt?: string | null;
  rejectedByUserId?: string | null;
  rejectionReason?: string | null;
  /** 作者给这一轮修改打的分，1 到 5；没评过为空 */
  rating?: number | null;
  isCurrent: boolean;
}

export interface HostedSiteRevisionMutation {
  revision: HostedSiteRevision;
  site: HostedSite;
  changed: boolean;
}

export interface HostedSiteRevisionRejection {
  revision: HostedSiteRevision;
  changed: boolean;
}

export interface HostedSitePreviewAccess {
  available: boolean;
  previewUrl?: string;
  expiresAt?: string;
}

export interface DesignRuntimeCapability {
  id: string;
  label: string;
  adapterKind: 'in-process' | 'remote-agent' | string;
  executionOwner: 'map' | 'cds-remote-agent' | string;
  isolationMode: 'map-process' | 'session-container' | string;
  artifactTypes: string[];
  sourceSurfaces: string[];
  enabled: boolean;
  configured: boolean;
  healthy: boolean;
  operations: string[];
  reason?: string;
  reasonCode?: string | null;
}

export interface DesignKnowledgeReferenceInput {
  entryId: string;
  storeId: string;
  contentHash?: string;
}

export interface ResolvedDesignKnowledgeReference extends DesignKnowledgeReferenceInput {
  contentHash: string;
  storeName: string;
  title: string;
}

export interface DesignArtifactRuntimeFailure {
  code: string;
  issueCodes: string[];
  repairAttempts?: number | null;
  repairBudgetExhausted?: boolean | null;
  /** 管理员诊断用的有界浏览器测量；普通用户界面不得直接渲染其中技术值。 */
  browserQualityEvidence?: {
    schemaVersion: string;
    ruleVersion: string;
    heuristicVersion: string;
    repairAttempts: number;
    repairBudgetExhausted: boolean;
    attempts: Array<{
      repairAttempt: number;
      hardPassed: boolean;
      score: number;
      issues: Array<{
        issueCode: string;
        viewport: 'desktop' | 'mobile' | string;
        actual: Record<string, string | number | boolean | null>;
        target: string;
        elementSummary?: { tag: string; id?: string | null; role?: string | null; label?: string | null } | null;
      }>;
    }>;
  } | null;
}

export interface DesignArtifactRunSummary {
  runId: string;
  /** 从涌现的一条方向带来的；资料由服务端取，不能当成上传的附件回填 */
  emergenceWorkId?: string | null;
  status: string;
  artifactType: 'web-page' | 'html-ppt';
  operation: 'generate' | 'edit';
  sourceSurface: 'web-hosting' | 'knowledge-base' | 'html-ppt';
  runtime: string;
  deliveryTemplateId?: string | null;
  deliveryTemplateVersion?: string | null;
  deliveryPendingBoundaries?: string[] | null;
  deliveryCorrectionRevision?: number;
  deliveryAppliedRevision?: number;
  deliveryCorrectionsClosedAt?: string | null;
  deliveryWaitingSince?: string | null;
  deliveryWorkspaceRestartedAt?: string | null;
  deliveryCorrections?: { id: string; revision: number; text: string; receivedAt: string }[] | null;
  deliveryResultHash?: string | null;
  deliveryMediaFormats?: InformationDeliveryFormat[] | null;
  deliveryMediaFiles?: InformationDeliveryMedia[] | null;
  deliveryArchive?: { target: InformationDeliveryTarget; storeId: string; artifactId?: string | null; canShareUploads: boolean } | null;
  title?: string | null;
  instruction?: string | null;
  progress: number;
  phase: string;
  phaseCode?: string | null;
  firstVisibleFeedbackAt?: string | null;
  firstPreviewAt?: string | null;
  /** Run 上持久化的最后一版受信预览；终态失败重开时只用于展示，不代表任务仍可续跑。 */
  previewHtml?: string | null;
  previewRevision?: number | null;
  lastProgressAt?: string | null;
  maxStaticGapSeconds?: number | null;
  streamReconnectCount?: number;
  lastStreamReconnectAt?: string | null;
  /** 最终产物的隔离浏览器质量摘要；逐视口证据保存在产物包，不进入普通运行流。 */
  browserQuality?: {
    schemaVersion: string;
    ruleVersion: string;
    heuristicVersion: string;
    firstPassPassed: boolean;
    repairAttempts: number;
    repairSucceeded: boolean;
    finalHardPassed: boolean;
    finalScore: number;
    viewports: string[];
    evidenceRef: string;
    referenceStyleCheck?: 'matched' | 'mismatch' | null;
  } | null;
  restartedFromRunId?: string | null;
  artifactSiteId?: string | null;
  artifactRevisionId?: string | null;
  producedArtifactSiteId?: string | null;
  producedArtifactRevisionId?: string | null;
  /** 发起时冻结的目标团队空间；个人空间为空。 */
  destinationTeamId?: string | null;
  /**
   * 应用目标空间时的失败原因。站点已经建好了，所以这不是整轮失败——但也不能当成完全成功：
   * 拿到它就提示「已生成，但归属团队失败」，与浏览器还在时的行为一致。
   */
  destinationApplyError?: string | null;
  linkedRunId?: string | null;
  /** 本次运行冻结的风格预设（发起时从网页生成设置读取，之后改设置不影响这一轮）。 */
  styleId?: string | null;
  styleName?: string | null;
  designSystemId?: string | null;
  referenceSiteId?: string | null;
  referenceSiteTitle?: string | null;
  /** 三段提示词拼接后的指纹，用来追溯「这一轮用的是哪一版提示词」。 */
  promptFingerprint?: string | null;
  reviewMode?: DesignReviewMode | null;
  resolvedModel?: string | null;
  resolvedPlatform?: string | null;
  error?: string | null;
  failureCode?: string | null;
  /** Present only when the server can retry this failed generation with its original inputs. */
  retryInstruction?: string | null;
  uploadedSources?: Array<{ attachmentId: string; fileName: string; contentHash: string; /** 生成时用的正文开头，点开直接看，不再按附件编号去取 */ textPreview?: string | null; previewTruncated?: boolean }> | null;
  runtimeFailure?: DesignArtifactRuntimeFailure | null;
  cancelRequested?: boolean;
  cancelRequestedAt?: string | null;
  cancelledAt?: string | null;
  createdAt: string;
  /** 服务端持久化的结束时间；历史记录缺失时耗时未知，不能以恢复窗口的时钟补算。 */
  completedAt?: string | null;
  knowledgeReferences: Array<{
    entryId: string;
    storeId?: string | null;
    storeName?: string | null;
    title: string;
    contentHash: string;
  }>;
}

// ─── 网页生成设置（管理员可改，每次运行冻结进任务书） ───

export type DesignGenerationRuntime = 'open-design' | 'map-gateway';
export type DesignReviewMode = 'off' | 'light' | 'strict';

export interface DesignGenerationStyle {
  id: string;
  name: string;
  description: string;
  /** 对应 OpenDesign 的设计系统编号。 */
  designSystemId: string;
  /**
   * 三个色块 [ink, paper, accent]，只读：后端从该风格设计系统的真实 tokens 派生（--fg / --bg / --accent），
   * 设计系统不在 OpenDesign 目录里时为空数组。保存设置时不提交。
   */
  swatches: string[];
  /** 该风格真实样张的接口地址（不含查询串）；设计系统不在 OpenDesign 目录里时为 null。 */
  sampleUrl?: string | null;
  enabled: boolean;
  isDefault: boolean;
  builtIn: boolean;
}

export interface DesignGenerationPrompt {
  value: string;
  isDefault: boolean;
  defaultValue: string;
}

export type DesignPromptKind = 'generate' | 'edit' | 'review';

export interface DesignGenerationSettings {
  defaultRuntime: DesignGenerationRuntime;
  reviewMode: DesignReviewMode;
  styles: DesignGenerationStyle[];
  prompts: Record<DesignPromptKind, DesignGenerationPrompt>;
  /** 平台契约全文：发布闸门的硬规矩，只读。 */
  platformContract: string;
  promptFingerprint: string;
  updatedAt: string | null;
  updatedBy: string | null;
  canEdit: boolean;
}

export interface DesignGenerationSettingsUpdate {
  defaultRuntime?: DesignGenerationRuntime;
  reviewMode?: DesignReviewMode;
  styles?: Array<Omit<DesignGenerationStyle, 'builtIn' | 'swatches' | 'sampleUrl'>>;
  /** 传空字符串表示恢复默认。 */
  prompts?: Partial<Record<DesignPromptKind, string>>;
}

export interface HostedSiteOptimizationAnalysis {
  blocked: boolean;
  error?: string;
  recommended: boolean;
  originalEntries: number;
  originalFiles: number;
  originalArchiveBytes: number;
  originalUncompressedBytes: number;
  optimizedFiles: number;
  optimizedUncompressedBytes: number;
  removedFiles: number;
  savedUncompressedBytes: number;
  nodeModulesFiles: number;
  developmentFiles: number;
  localizedDependencies: number;
  reasons: string[];
  warnings: string[];
}

export interface HostedSiteOptimizationReviewResult {
  outcome: 'saved' | 'optimization-recommended';
  site?: HostedSite;
  sessionId?: string;
  expiresAt?: string;
  analysis?: HostedSiteOptimizationAnalysis;
}

export interface HostedSiteOptimizationPreviewResult {
  sessionId: string;
  previewUrl: string;
  entryFile: string;
  fileCount: number;
  totalSize: number;
  expiresAt: string;
  analysis: HostedSiteOptimizationAnalysis;
}

interface HostedSiteOptimizationUploadCreatedResult {
  sessionId: string;
  chunkSize: number;
  totalChunks: number;
  expiresAt: string;
}

interface HostedSiteOptimizationUploadStatusResult {
  sessionId: string;
  status: string;
  stage: string;
  uploadedChunks: number;
  totalChunks: number;
  uploadedBytes: number;
  totalBytes: number;
  error?: string;
  review?: HostedSiteOptimizationReviewResult;
}

const PENDING_OPTIMIZATION_SESSION_KEY = 'web-pages:pending-optimization-session';

interface PendingOptimizationSession {
  sessionId: string;
  targetSiteId?: string;
}

function rememberPendingOptimizationSession(sessionId: string, targetSiteId?: string) {
  try {
    sessionStorage.setItem(PENDING_OPTIMIZATION_SESSION_KEY, JSON.stringify({ sessionId, targetSiteId }));
  } catch { /* 浏览器禁用存储时仍可在当前弹窗继续。 */ }
}

function clearPendingOptimizationSession(sessionId: string) {
  try {
    if (getPendingSiteOptimizationSession()?.sessionId === sessionId)
      sessionStorage.removeItem(PENDING_OPTIMIZATION_SESSION_KEY);
  } catch { /* 无本地存储时无需清理。 */ }
}

export function getPendingSiteOptimizationSession(): PendingOptimizationSession | null {
  try {
    const raw = sessionStorage.getItem(PENDING_OPTIMIZATION_SESSION_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<PendingOptimizationSession>;
    return typeof value.sessionId === 'string' && value.sessionId
      ? { sessionId: value.sessionId, targetSiteId: value.targetSiteId }
      : null;
  } catch {
    try { sessionStorage.removeItem(PENDING_OPTIMIZATION_SESSION_KEY); } catch { /* 存储不可用。 */ }
    return null;
  }
}

export interface ShareLinkItem {
  /** 章节合集身份；与兼容目录的 collectionId 分开。 */
  documentCollectionId?: string;
  id: string;
  token: string;
  /** 统一短链 Seq（数字 ID）；旧记录可能为 0，UI 此时退回老 /s/wp/{token} 链接 */
  shortSeq?: number;
  siteId?: string;
  siteIds: string[];
  shareType: string;
  title?: string;
  description?: string;
  accessLevel: string;
  password?: string;
  viewCount: number;
  /** 唯一 IP 数（基于访问日志 distinct IP 聚合缓存） */
  uniqueIpCount?: number;
  lastViewedAt?: string;
  createdBy: string;
  createdByName?: string;
  createdAt: string;
  expiresAt?: string;
  isRevoked: boolean;
  /** 可见性：owner-only（默认 = 仅创建者/团队） / logged-in / public */
  visibility?: 'owner-only' | 'logged-in' | 'public';
  /** 是否已过期 */
  isExpired?: boolean;
  /** 是否处于过期 7 天宽限期内（仍可续期） */
  inGracePeriod?: boolean;
  /** 续期/修改历史次数 */
  renewalCount?: number;
  /** 撤销时刻；存量已撤销链接没有这个字段，那一行只显示「已撤销」不带日期 */
  revokedAt?: string;
  /** 撤销原因（撤销时用户自己填的一句话），可空 */
  revokedReason?: string;
  /** 这条链接指向的站点标题；合集分享有多个。站点已删的 id 不会出现在这里 */
  siteTitles?: string[];
}

export interface ShareAnalyticsLinkSummary {
  shareId: string;
  token: string;
  title?: string;
  shareUrl?: string;
  viewCount: number;
  uniqueIpCount: number;
  lastViewedAt?: string;
  createdAt: string;
  expiresAt?: string;
  visibility: string;
  visitors?: ShareAnalyticsVisitorSummary[];
}

export interface ShareAnalyticsTimelineEntry {
  viewedAt: string;
  shareToken: string;
  shareTitle?: string;
  shareUrl?: string;
  viewerUserId?: string;
  viewerName?: string;
  viewerAvatarFileName?: string;
  ipAddress?: string;
  userAgent?: string;
  clientSummary?: string;
}

export interface ShareAnalyticsVisitorSummary {
  viewerUserId?: string;
  viewerName: string;
  viewerAvatarFileName?: string;
  viewCount: number;
}

export interface ShareAnalyticsResult {
  totalShares: number;
  activeShares: number;
  expiredShares: number;
  /** 已过期之中续期真的救得回来的条数（未撤销且还在 7 天宽限窗内） */
  renewableExpiredShares: number;
  totalViews: number;
  uniqueIpCount: number;
  /** 独立访客数取自被截断的样本时为 true——此时它只是下界，不得据它算人均 */
  visitorSampleCapped: boolean;
  commentCount?: number;
  timeline: ShareAnalyticsTimelineEntry[];
  topLinks: ShareAnalyticsLinkSummary[];
  trend?: ShareAnalyticsTrendPoint[];
  hourly?: ShareAnalyticsHourlyPoint[];
  topVisitors?: ShareAnalyticsVisitorStats[];
  recentComments?: ShareAnalyticsCommentEntry[];
}

export interface ShareAnalyticsTrendPoint {
  date: string;
  views: number;
  comments: number;
}

export interface ShareAnalyticsHourlyPoint {
  hour: number;
  views: number;
}

export interface ShareAnalyticsVisitorStats {
  viewerUserId?: string;
  viewerName: string;
  viewerAvatarFileName?: string;
  viewCount: number;
  lastViewedAt: string;
}

export interface ShareAnalyticsCommentEntry {
  id: string;
  siteId: string;
  siteTitle: string;
  shareToken?: string;
  authorName: string;
  authorAvatarFileName?: string;
  content: string;
  createdAt: string;
}

export interface TagCount {
  tag: string;
  count: number;
}

// ─── Helper ───

function getApiBaseUrl() {
  return ((import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '').trim().replace(/\/+$/, '');
}

function joinUrl(base: string, path: string) {
  const b = base.replace(/\/+$/, '');
  const p = path.replace(/^\/+/, '');
  if (!b) return `/${p}`;
  return `${b}/${p}`;
}

/**
 * 把 `/api/...` 拼成实际要请求的地址。
 *
 * 走 apiRequest 的调用不用管这件事，但**裸 fetch 必须自己拼**——SSE 和 FormData 都绕开了
 * apiRequest。后端与前端分开部署时（VITE_API_BASE_URL 指向另一个域），相对路径会打到
 * 前端自己身上，拿回一个 404 或者一坨 HTML 而不是事件流。
 */
export function buildApiUrl(path: string) {
  return joinUrl(getApiBaseUrl(), path);
}

// ─── Upload (FormData) ───

interface SiteUploadInput {
  file: File;
  entryFile?: string;
  title?: string;
  description?: string;
  folder?: string;
  tags?: string;
  /**
   * 上传字节进度回调。走 XHR 而不是 fetch 只为这一件事：
   * fetch 不暴露 request body 的发送进度，500MB 的 ZIP 在 fetch 下只能给一个转圈。
   * 这里回调的是**真实已发送字节数**，不是估的（`expectation-management`：
   * 给不出的数不许编，给得出的必须给）。
   */
  onProgress?: (loaded: number, total: number) => void;
  /**
   * 本次上传的标识，用于旁路查解包进度（见 getUploadProgress）。
   * 不传 = 服务端不记录进度，行为与改动前完全一致。
   */
  uploadId?: string;
  /** 拿到 XHR 句柄，调用方据此实现「中止」 */
  onStart?: (xhr: XMLHttpRequest) => void;
  /** 分片传输需能中止整个会话，包括分片之间的等待和保存阶段。 */
  signal?: AbortSignal;
  onStage?: (stage: string) => void;
}

export async function uploadSite(input: SiteUploadInput): Promise<ApiResponse<HostedSite>> {
  if (isWebHostingVideo(input.file)) return uploadVideo(input);
  const sizeError = getWebHostingUploadError(input.file);
  if (sizeError) return { success: false, data: null as never, error: { code: 'INVALID_FORMAT', message: sizeError } };

  const token = useAuthStore.getState().token;

  const fd = new FormData();
  fd.append('file', input.file);
  if (input.entryFile === '') fd.append('openAsDirectory', 'true');
  else if (input.entryFile !== undefined) fd.append('entryFile', input.entryFile);
  if (input.title) fd.append('title', input.title);
  if (input.description) fd.append('description', input.description);
  if (input.folder) fd.append('folder', input.folder);
  if (input.tags) fd.append('tags', input.tags);
  if (input.uploadId) fd.append('uploadId', input.uploadId);

  const url = joinUrl(getApiBaseUrl(), api.webPages.upload());
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.setRequestHeader('Accept', 'application/json');
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    if (input.onProgress) {
      xhr.upload.onprogress = (ev) => {
        // lengthComputable 为 false 时 total 是 0，报 0 会让进度条假装「一直 0%」，
        // 不如不报，让调用方走「无进度」分支。
        if (ev.lengthComputable) input.onProgress!(ev.loaded, ev.total);
      };
    }
    xhr.onload = () => {
      try {
        resolve(JSON.parse(xhr.responseText) as ApiResponse<HostedSite>);
      } catch {
        resolve({ success: false, data: null as never, error: { code: 'INVALID_FORMAT', message: `响应解析失败（HTTP ${xhr.status}）` } });
      }
    };
    xhr.onerror = () => resolve({
      success: false, data: null as never,
      error: { code: 'NETWORK_ERROR', message: '网络异常，上传未完成' },
    });
    // 用户点「中止」时 xhr.abort() 走这里；不能落到 onerror 报「网络异常」，
    // 那是他自己按的，不是出错了
    xhr.onabort = () => resolve({
      success: false, data: null as never,
      error: { code: 'ABORTED', message: '已中止上传' },
    });
    input.onStart?.(xhr);
    xhr.send(fd);
  });
}

interface ChunkedSiteUpload extends SiteUploadInput {
  entryIndex?: number;
  targetSiteId?: string;
}

/** ZIP 命中冗余时交给用户预览、确认，其他包直接保存。 */
export async function reviewSiteZip(input: ChunkedSiteUpload): Promise<ApiResponse<HostedSiteOptimizationReviewResult>> {
  return uploadSiteInChunks(input);
}

/** 视频复用分片协议，不需要 ZIP 的首页选择和精简确认。 */
async function uploadVideo(input: ChunkedSiteUpload): Promise<ApiResponse<HostedSite>> {
  const result = await uploadSiteInChunks(input);
  if (!result.success) return result;
  if (result.data.outcome !== 'saved' || !result.data.site) {
    return { success: false, data: null as never, error: { code: 'INVALID_FORMAT', message: '未能确认视频已保存，请刷新列表后再试' } };
  }
  return { success: true, data: result.data.site, error: null };
}

async function uploadSiteInChunks(input: ChunkedSiteUpload): Promise<ApiResponse<HostedSiteOptimizationReviewResult>> {
  const sizeError = getWebHostingUploadError(input.file);
  if (sizeError) return { success: false, data: null as never, error: { code: 'INVALID_FORMAT', message: sizeError } };

  const created = await apiRequest<HostedSiteOptimizationUploadCreatedResult>(
    api.webPages.optimizationUploads(),
    {
      method: 'POST',
      signal: input.signal,
      body: {
        fileName: input.file.name,
        fileSize: input.file.size,
        entryFile: input.entryFile,
        entryIndex: input.entryIndex,
        title: input.title,
        description: input.description,
        folder: input.folder,
        tags: input.tags?.split(',').map(x => x.trim()).filter(Boolean) ?? [],
        targetSiteId: input.targetSiteId,
      },
    },
  );
  if (!created.success) return created;

  const { sessionId, chunkSize, totalChunks } = created.data;
  const token = useAuthStore.getState().token;
  const cancelAndAbort = (): ApiResponse<HostedSiteOptimizationReviewResult> => {
    void cancelSiteOptimization(sessionId);
    return { success: false, data: null as never, error: { code: 'ABORTED', message: '已中止上传' } };
  };

  for (let index = 0; index < totalChunks; index += 1) {
    if (input.signal?.aborted) return cancelAndAbort();
    const start = index * chunkSize;
    const chunk = input.file.slice(start, Math.min(input.file.size, start + chunkSize));
    let uploaded: ApiResponse<{ uploaded: boolean; chunkIndex: number }> | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (input.signal?.aborted) return cancelAndAbort();
      uploaded = await uploadOptimizationChunk({
        sessionId,
        chunkIndex: index,
        chunk,
        token,
        signal: input.signal,
        onStart: input.onStart,
        onProgress: loaded => input.onProgress?.(start + loaded, input.file.size),
      });
      if (uploaded.success || uploaded.error?.code === 'ABORTED') break;
      if (attempt < 2) await waitForUploadPoll(input.signal);
    }
    if (!uploaded) return cancelAndAbort();
    if (!uploaded.success) {
      if (uploaded.error?.code === 'ABORTED') return cancelAndAbort();
      void cancelSiteOptimization(sessionId);
      return uploaded;
    }
    input.onProgress?.(Math.min(input.file.size, start + chunk.size), input.file.size);
  }

  if (input.signal?.aborted) return cancelAndAbort();
  const video = isWebHostingVideo(input.file);
  // 快捷上传视频时不能覆盖等待用户确认的 ZIP 会话。
  if (!video) rememberPendingOptimizationSession(sessionId, input.targetSiteId);
  input.onStage?.(video ? '视频已上传，正在保存' : '文件已送达，正在提交安全检查');
  let queued = await apiRequest<{ queued: boolean; sessionId: string }>(
    api.webPages.optimizationUploadComplete(encodeURIComponent(sessionId)),
    { method: 'POST', signal: input.signal },
  );
  if (!queued.success && !input.signal?.aborted) {
    await waitForUploadPoll(input.signal);
    if (input.signal?.aborted) return cancelAndAbort();
    queued = await apiRequest<{ queued: boolean; sessionId: string }>(
      api.webPages.optimizationUploadComplete(encodeURIComponent(sessionId)),
      { method: 'POST', signal: input.signal },
    );
  }
  if (input.signal?.aborted) return cancelAndAbort();
  if (!queued.success) return queued;

  return pollSiteOptimization(sessionId, {
    signal: input.signal,
    onStage: input.onStage,
    cancelOnAbort: true,
  });
}

// 已提交的任务可能仍在保存。只重试状态查询，每次读到真实进度后重新计算连续失败次数。
const statusRetryDelays = [800, 1600, 3200, 5000];

async function querySiteOptimizationStatus(
  path: string,
  { signal, onStage }: Pick<SiteUploadInput, 'signal' | 'onStage'>,
): Promise<ApiResponse<HostedSiteOptimizationUploadStatusResult>> {
  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted) return { success: false, data: null, error: { code: 'ABORTED', message: '已停止等待' } };
    const status = await apiRequest<HostedSiteOptimizationUploadStatusResult>(path, { signal });
    if (status.success || (status.error.code !== 'SERVER_UNAVAILABLE' && status.error.code !== 'NETWORK_ERROR')) {
      return status;
    }
    if (attempt >= statusRetryDelays.length) {
      return { ...status, error: { ...status.error, message: '暂时无法确认保存结果，请稍后刷新网页列表查看，避免重复上传' } };
    }
    onStage?.(`暂时无法获取进度，正在重新查询（${attempt + 1}/${statusRetryDelays.length}）`);
    await waitForUploadPoll(signal, statusRetryDelays[attempt]);
  }
}

async function pollSiteOptimization(
  sessionId: string,
  input: {
    signal?: AbortSignal;
    onStage?: (stage: string) => void;
    cancelOnAbort: boolean;
  },
): Promise<ApiResponse<HostedSiteOptimizationReviewResult>> {
  while (true) {
    if (input.signal?.aborted) return cancelAndAbort();
    const status = await querySiteOptimizationStatus(
      api.webPages.optimizationUploadStatus(encodeURIComponent(sessionId)),
      input,
    );
    if (input.signal?.aborted) return cancelAndAbort();
    if (!status.success) {
      if (status.error?.code === 'NOT_FOUND') clearPendingOptimizationSession(sessionId);
      return status;
    }
    input.onStage?.(status.data.stage);
    if (status.data.status === 'failed') {
      clearPendingOptimizationSession(sessionId);
      return {
        success: false,
        data: null as never,
        error: { code: 'INVALID_FORMAT', message: status.data.error || '文件处理未完成，请重新上传' },
      };
    }
    if (status.data.review) {
      if (status.data.review.outcome === 'saved') clearPendingOptimizationSession(sessionId);
      return { success: true, data: status.data.review, error: null };
    }
    await waitForUploadPoll(input.signal);
  }

  function cancelAndAbort(): ApiResponse<HostedSiteOptimizationReviewResult> {
    if (input.cancelOnAbort) void cancelSiteOptimization(sessionId);
    return { success: false, data: null as never, error: { code: 'ABORTED', message: '已停止等待，可重新打开上传窗口继续查看' } };
  }
}

export async function resumePendingSiteOptimization(input: {
  onStage?: (stage: string) => void;
  signal?: AbortSignal;
  targetSiteId?: string;
} = {}): Promise<ApiResponse<HostedSiteOptimizationReviewResult> | null> {
  const pending = getPendingSiteOptimizationSession();
  if (!pending || (pending.targetSiteId ?? undefined) !== (input.targetSiteId ?? undefined)) return null;
  const status = await querySiteOptimizationStatus(
    api.webPages.optimizationUploadStatus(encodeURIComponent(pending.sessionId)),
    input,
  );
  if (!status.success) {
    if (status.error?.code === 'NOT_FOUND') clearPendingOptimizationSession(pending.sessionId);
    return status;
  }
  if (status.data.status === 'uploading') {
    const queued = await apiRequest<{ queued: boolean; sessionId: string }>(
      api.webPages.optimizationUploadComplete(encodeURIComponent(pending.sessionId)),
      { method: 'POST', signal: input.signal },
    );
    if (!queued.success) {
      if (queued.error?.code === 'NOT_FOUND') clearPendingOptimizationSession(pending.sessionId);
      return queued;
    }
  }
  return pollSiteOptimization(pending.sessionId, { ...input, cancelOnAbort: false });
}

function uploadOptimizationChunk(input: {
  sessionId: string;
  chunkIndex: number;
  chunk: Blob;
  token?: string | null;
  signal?: AbortSignal;
  onStart?: (xhr: XMLHttpRequest) => void;
  onProgress?: (loaded: number) => void;
}): Promise<ApiResponse<{ uploaded: boolean; chunkIndex: number }>> {
  return new Promise((resolve) => {
    const fd = new FormData();
    fd.append('chunk', input.chunk, `chunk-${input.chunkIndex}.part`);
    const url = joinUrl(getApiBaseUrl(), api.webPages.optimizationUploadChunk(
      encodeURIComponent(input.sessionId), input.chunkIndex));
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.setRequestHeader('Accept', 'application/json');
    if (input.token) xhr.setRequestHeader('Authorization', `Bearer ${input.token}`);
    xhr.upload.onprogress = event => input.onProgress?.(Math.min(input.chunk.size, event.loaded));
    const abort = () => xhr.abort();
    input.signal?.addEventListener('abort', abort, { once: true });
    const cleanup = () => input.signal?.removeEventListener('abort', abort);
    xhr.onload = () => {
      cleanup();
      try {
        resolve(JSON.parse(xhr.responseText) as ApiResponse<{ uploaded: boolean; chunkIndex: number }>);
      } catch {
        resolve({ success: false, data: null as never, error: { code: 'INVALID_FORMAT', message: '文件上传未完成，请稍后重试' } });
      }
    };
    xhr.onerror = () => {
      cleanup();
      resolve({
        success: false,
        data: null as never,
        error: { code: 'NETWORK_ERROR', message: '网络异常，上传未完成' },
      });
    };
    xhr.onabort = () => {
      cleanup();
      resolve({
        success: false,
        data: null as never,
        error: { code: 'ABORTED', message: '已中止上传' },
      });
    };
    input.onStart?.(xhr);
    xhr.send(fd);
  });
}

function waitForUploadPoll(signal?: AbortSignal, delay = 800): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const timer = window.setTimeout(done, delay);
    const abort = () => done();
    function done() {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve();
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function prepareSiteOptimizationPreview(
  sessionId: string,
): Promise<ApiResponse<HostedSiteOptimizationPreviewResult>> {
  const result = await apiRequest<HostedSiteOptimizationPreviewResult>(
    api.webPages.optimizationPreview(encodeURIComponent(sessionId)),
    { method: 'POST' },
  );
  if (result.success) result.data.previewUrl = buildApiUrl(result.data.previewUrl);
  return result;
}

export async function confirmSiteOptimization(
  sessionId: string,
  variant: 'original' | 'optimized',
): Promise<ApiResponse<HostedSite>> {
  const result = await apiRequest<HostedSite>(api.webPages.optimizationConfirm(encodeURIComponent(sessionId)), {
    method: 'POST',
    body: { variant },
  });
  if (result.success) clearPendingOptimizationSession(sessionId);
  return result;
}

export async function cancelSiteOptimization(sessionId: string): Promise<ApiResponse<{ cancelled: boolean }>> {
  const result = await apiRequest<{ cancelled: boolean }>(
    api.webPages.optimizationCancel(encodeURIComponent(sessionId)),
    { method: 'DELETE' },
  );
  if (result.success) clearPendingOptimizationSession(sessionId);
  return result;
}

/**
 * 重传（替换既有站点的文件）。
 *
 * `signal` 同时用于中止整文件 fetch 和视频分片会话。
 */
export async function reuploadSite(
  id: string, file: File, uploadId?: string, signal?: AbortSignal,
  callbacks?: Pick<SiteUploadInput, 'onProgress' | 'onStage'>,
): Promise<ApiResponse<HostedSite>> {
  if (isWebHostingVideo(file)) return uploadVideo({ file, targetSiteId: id, signal, ...callbacks });
  const sizeError = getWebHostingUploadError(file);
  if (sizeError) return { success: false, data: null as never, error: { code: 'INVALID_FORMAT', message: sizeError } };

  const token = useAuthStore.getState().token;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const fd = new FormData();
  fd.append('file', file);
  // 解包进度是按这个键存的，不带上的话换 ZIP 时那块面板一直停在「等待中」
  if (uploadId) fd.append('uploadId', uploadId);

  const url = joinUrl(getApiBaseUrl(), api.webPages.reupload(encodeURIComponent(id)));
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers, body: fd, signal });
  } catch (e) {
    // 用户自己按的中止不是故障，给它独立的 code，让调用方能不弹「上传失败」
    if (e instanceof DOMException && e.name === 'AbortError') {
      return { success: false, data: null as never, error: { code: 'ABORTED', message: '已中止' } };
    }
    throw e;
  }
  const text = await res.text();
  try {
    return JSON.parse(text) as ApiResponse<HostedSite>;
  } catch {
    return { success: false, data: null as never, error: { code: 'INVALID_FORMAT', message: `响应解析失败（HTTP ${res.status}）` } };
  }
}

// ─── From Content ───

export async function createFromContent(input: {
  writingTemplateId?: string;
  documentType?: string;
  htmlContent: string;
  title?: string;
  description?: string;
  sourceType?: string;
  sourceRef?: string;
  tags?: string[];
  folder?: string;
}): Promise<ApiResponse<HostedSite>> {
  return apiRequest(api.webPages.fromContent(), { method: 'POST', body: input });
}

// ─── CRUD ───

/** 团队作用域下，后端附带的创建者展示卡（userId → 昵称 + 头像文件名） */
export interface SiteOwnerCard {
  userId: string;
  displayName: string;
  avatarFileName?: string;
}

export async function listSites(params?: {
  keyword?: string;
  folder?: string;
  tag?: string;
  sourceType?: string;
  sort?: string;
  skip?: number;
  limit?: number;
  /** 'team' + teamId 返回团队共享站点，缺省返回我的 */
  scope?: 'mine' | 'team';
  teamId?: string | null;
}): Promise<
  ApiResponse<{
    items: HostedSite[];
    total: number;
    owners?: Record<string, SiteOwnerCard>;
    /** 每个站点的独立访客数（siteId → 人数，后端按 userId / IP 去重）。
     *  浏览数是累计次数、访客是去重人数，两个数不能互相冒充。新站无记录时为零；旧累计有值但记录缺失时不返回该项。 */
    visitors?: Record<string, number>;
    activity?: Record<string, HostedSiteActivity>;
    traffic?: Record<string, HostedSiteTraffic>;
    /** 团队作用域下，我在该团队的网页托管有效角色（owner/editor/viewer）；个人作用域不返回 */
    myWebHostingRole?: WebHostingRole;
  }>
> {
  const sp = new URLSearchParams();
  if (params?.keyword) sp.set('keyword', params.keyword);
  if (params?.folder) sp.set('folder', params.folder);
  if (params?.tag) sp.set('tag', params.tag);
  if (params?.sourceType) sp.set('sourceType', params.sourceType);
  if (params?.sort) sp.set('sort', params.sort);
  if (params?.skip) sp.set('skip', String(params.skip));
  if (params?.limit) sp.set('limit', String(params.limit));
  if (params?.scope === 'team') {
    sp.set('scope', 'team');
    // teamId 缺省 = 跨团队聚合视图（我加入的所有团队的共享站点）
    if (params.teamId) sp.set('teamId', params.teamId);
  }
  const q = sp.toString();
  return apiRequest(`${api.webPages.list()}${q ? `?${q}` : ''}`, { method: 'GET' });
}

export async function getSite(id: string): Promise<ApiResponse<HostedSite>> {
  return apiRequest(api.webPages.byId(encodeURIComponent(id)), { method: 'GET' });
}

export async function getHostedInformationDelivery(id: string): Promise<ApiResponse<{ readerPath: string }>> {
  return apiRequest(api.webPages.informationDelivery(id), { method: 'GET' });
}

/** 读取站点入口 HTML 原文（服务端代理，绕开 CORS）。供知识库「从网页托管导入」使用。 */
export async function getSiteContent(id: string, options?: { preview?: boolean; codeFilm?: boolean; signal?: AbortSignal; relatedFrom?: string }): Promise<ApiResponse<{ siteId: string; title: string; contentType: string; html: string }>> {
  const path = api.webPages.content(encodeURIComponent(id));
  const audio = options?.codeFilm && preferredFilmAudio();
  const query = new URLSearchParams({ preview: 'true' });
  if (audio) query.set('filmAudio', audio);
  if (options?.relatedFrom) query.set('relatedFrom', options.relatedFrom);
  return readHostedFilm<{ siteId: string; title: string; contentType: string; html: string }>(
    signal => apiRequest(options?.preview ? `${path}?${query}` : path, { method: 'GET', signal: signal ?? options?.signal }),
    options?.codeFilm ? options.signal : undefined);
}

export async function updateSite(id: string, data: {
  title?: string;
  description?: string;
  tags?: string[];
  folder?: string;
  coverImageUrl?: string;
  showVersionHistory?: boolean;
}): Promise<ApiResponse<HostedSite>> {
  return apiRequest(api.webPages.byId(encodeURIComponent(id)), { method: 'PUT', body: data });
}

/**
 * 删除站点。内容发布租约还占着时后端会推迟清理，返回 202 + deleted=false，
 * 站点依旧存在——调用方必须看 deleted，不能只看 success（看 success 就会把一张
 * 还在的卡片从列表里抹掉，刷新之后它又回来了）。
 */
export async function deleteSite(id: string): Promise<ApiResponse<{ deleted: boolean; cleanupPending?: boolean }>> {
  return apiRequest(api.webPages.byId(encodeURIComponent(id)), { method: 'DELETE' });
}

export async function batchDeleteSites(ids: string[]): Promise<ApiResponse<{ deletedCount: number }>> {
  return apiRequest(api.webPages.batchDelete(), { method: 'POST', body: { ids } });
}

export async function setSiteVisibility(
  id: string,
  visibility: 'public' | 'private',
  /** 设为公开且本页引用了私有资料时必填：作者在确认层里确认过的私有引用指纹 */
  confirmedPrivateSourceFingerprint?: string,
): Promise<ApiResponse<HostedSite>> {
  return apiRequest(api.webPages.setVisibility(encodeURIComponent(id)), {
    method: 'PATCH',
    body: { visibility, confirmedPrivateSourceFingerprint },
  });
}

// ─── 发出前私有资料核查 ───

/** 本页引用的一份私有资料。scopeLabel 由服务端给出，前端不自己维护可见范围的文案映射。 */
export interface PrivateSourceItem {
  entryId: string;
  title: string;
  storeId?: string | null;
  storeName?: string | null;
  /** owner-only | team | project | product | shitu | unavailable */
  scope: string;
  scopeLabel: string;
}

export interface PrivateSourceReport {
  /** 这一次发出前是否必须由作者确认 */
  requiresConfirmation: boolean;
  /** 仅发布草稿时有：站点此刻是否已经对外可见（有对外链接或已设为公开） */
  exposed?: boolean | null;
  /** 这组私有资料的指纹；确认后原样带回发布 / 分享请求 */
  fingerprint?: string | null;
  items: PrivateSourceItem[];
}

/**
 * 这些站点当前线上内容引用了哪些私有资料（分享、设为公开前调用）。
 * 服务端核查全部站点、不截断；站点清单走请求体，大合集的几百个 ID 拼进查询串会超过请求行长度上限。
 */
export async function getSitesPrivateSources(siteIds: string[]): Promise<ApiResponse<PrivateSourceReport>> {
  return apiRequest(api.webPages.privateSources(), {
    method: 'POST',
    body: { siteIds },
  });
}

/** 这版草稿（连同它的内容血缘）引用了哪些私有资料、站点是否已对外可见（发布草稿前调用）。 */
export async function getRevisionPrivateSources(
  siteId: string,
  revisionId: string,
): Promise<ApiResponse<PrivateSourceReport>> {
  return apiRequest(api.webPages.revisionPrivateSources(siteId, revisionId));
}

export async function listFolders(): Promise<ApiResponse<{ folders: string[] }>> {
  return apiRequest(api.webPages.folders(), { method: 'GET' });
}

export async function listTags(): Promise<ApiResponse<{ tags: TagCount[] }>> {
  return apiRequest(api.webPages.tags(), { method: 'GET' });
}

// ─── Team Groups（团队空间专题 / 日常分类） ───

export type WebPageGroupVisibility = 'inherit' | 'restricted';
export type WebPageGroupSubjectType = 'user' | 'label';
/** 分组级角色档位（owner 不下放到分组级） */
export type WebPageGroupRole = 'viewer' | 'editor';

export interface WebPageGroupAccessRule {
  /** user = 具体成员 | label = 角色标签 */
  subjectType: WebPageGroupSubjectType;
  /** user 时为成员 UserId；label 时为标签文本 */
  subjectId: string;
  role: WebPageGroupRole;
}

export interface WebPageGroup {
  id: string;
  teamId: string;
  /** topic = 专题 | daily = 日常分类 */
  kind: 'topic' | 'daily';
  name: string;
  sortOrder: number;
  createdBy: string;
  /** inherit = 跟随空间角色（默认）| restricted = 仅授权成员与空间 owner 可见 */
  visibility?: WebPageGroupVisibility;
  /** 授权规则（仅空间 owner 拿得到；普通成员为 null） */
  accessRules?: WebPageGroupAccessRule[] | null;
  /** 我对该分组的有效角色（后端解析；受限分组未授权时整条分组不会返回） */
  myGroupRole?: 'owner' | 'editor' | 'viewer';
  createdAt: string;
  updatedAt: string;
}

export async function listSiteGroups(teamId: string): Promise<ApiResponse<{ groups: WebPageGroup[] }>> {
  return apiRequest(`${api.webPages.groups()}?teamId=${encodeURIComponent(teamId)}`, { method: 'GET' });
}

export async function createSiteGroup(input: {
  teamId: string;
  kind: 'topic' | 'daily';
  name: string;
  sortOrder?: number;
}): Promise<ApiResponse<WebPageGroup>> {
  return apiRequest(api.webPages.groups(), { method: 'POST', body: input });
}

export async function updateSiteGroup(
  groupId: string,
  input: { name?: string; sortOrder?: number },
): Promise<ApiResponse<WebPageGroup>> {
  return apiRequest(api.webPages.groupById(encodeURIComponent(groupId)), { method: 'PUT', body: input });
}

export async function deleteSiteGroup(groupId: string): Promise<ApiResponse<{ deleted: boolean }>> {
  return apiRequest(api.webPages.groupById(encodeURIComponent(groupId)), { method: 'DELETE' });
}

/** 设置分组可见性与授权规则（仅空间 owner 可调）。inherit 时 rules 被清空。 */
export async function updateSiteGroupAccess(
  groupId: string,
  input: { visibility: WebPageGroupVisibility; rules?: WebPageGroupAccessRule[] },
): Promise<ApiResponse<WebPageGroup>> {
  return apiRequest(api.webPages.groupAccess(encodeURIComponent(groupId)), {
    method: 'PUT',
    body: input,
  });
}

export async function setSiteGroup(siteId: string, groupId: string | null): Promise<ApiResponse<HostedSite>> {
  return apiRequest(api.webPages.setGroup(encodeURIComponent(siteId)), {
    method: 'PATCH',
    body: { groupId },
  });
}

/** 把自己的网页物理复制一份进团队空间（副本独立，原件不受影响） */
export async function copySiteToTeam(
  siteId: string,
  teamId: string,
  groupId?: string | null,
): Promise<ApiResponse<HostedSite>> {
  return apiRequest(api.webPages.copyToTeam(encodeURIComponent(siteId)), {
    method: 'POST',
    body: { teamId, groupId: groupId ?? null },
  });
}

// ─── Share ───

export async function createShareLink(data: {
  siteId?: string;
  siteIds?: string[];
  shareType?: string;
  title?: string;
  description?: string;
  password?: string;
  expiresInDays?: number;
  /** 'visit' = 站点访问便捷链（公开永久、与用户分享互不复用/篡改）；缺省 = 用户分享 */
  purpose?: string;
  /** 是否强制新建（默认 true，分享面板每次显式新建） */
  forceNew?: boolean;
  /** 访问可见性：owner-only（默认）/ logged-in / public */
  visibility?: 'owner-only' | 'logged-in' | 'public';
  /** 是否分配数字短链 /s/{seq}。默认 false：只发 /s/wp/{token} 长链，不污染 short_links */
  allocateShortLink?: boolean;
  /**
   * 本条分享链接自选的开场问题。三态，**不要**在调用前把 undefined 兜成 []：
   *   不传   = 沿用站点题库
   *   []     = 这条链接不显示开场问题
   *   非空   = 只显示这几条
   */
  askSuggestedQuestions?: string[];
  /** 对外分享（logged-in / public）且本页引用了私有资料时必填：确认层里确认过的私有引用指纹 */
  confirmedPrivateSourceFingerprint?: string;
}): Promise<ApiResponse<{
  id: string;
  token: string;
  shareType: string;
  accessLevel: string;
  /** 访问密码：复用已有带密码链接时返回的是既有密码（可能与本次输入不同） */
  password?: string;
  expiresAt?: string;
  /** 统一短链 Seq（>0 表示分配成功） */
  shortSeq?: number;
  /** 默认推荐：带分类前缀长链 /s/wp/{token}（URL 有语义、利于总管理分类） */
  shareUrl: string;
  /** 可选超短链：/s/{seq}（数字可枚举，须配强密码；分配失败为 null） */
  shortShareUrl?: string | null;
  /** 字母统一长链 /s/{token}（ShortLink 索引支持，高级选项） */
  unifiedShareUrl?: string;
}>> {
  return apiRequest(api.webPages.share(), { method: 'POST', body: data });
}

/**
 * @param includeRevoked 一并取回已撤销的链接（分享管理面板的「已撤销」一层要用）。
 *   默认 false —— 后端也默认排除，两边口径一致。
 */
/**
 * 我建的分享链接。
 *
 * `siteId` 非空时只返回指向该站点的。判断「这个站点有没有活着的链接」必须带上它——
 * 不带时服务端按时间只返回最近 100 条，该站点的链接落在窗口外就会被当成「没有」，
 * 调用方据此再建一条，于是每次都多出一条重复链接、卡片上还显示未分享。
 */
export async function listShares(
  includeRevoked = false,
  siteId?: string,
): Promise<ApiResponse<{ items: ShareLinkItem[] }>> {
  const q = new URLSearchParams();
  if (includeRevoked) q.set('includeRevoked', 'true');
  if (siteId) q.set('siteId', siteId);
  const qs = q.toString();
  return apiRequest(`${api.webPages.shares()}${qs ? `?${qs}` : ''}`, { method: 'GET' });
}

/**
 * 服务端解包进度。上传是一次同步 POST，前端在等那个响应，这条是旁路查询。
 * uploadId 由调用方生成、随上传表单一起发过去。
 * pending=true 表示还没开始记录（或已过 TTL），不是错误。
 */
export interface UploadUnpackProgress {
  pending?: boolean;
  doneFiles?: number;
  totalFiles?: number;
  entryFile?: string | null;
  currentPath?: string | null;
  currentSize?: number;
  finished?: boolean;
}

export async function getUploadProgress(uploadId: string): Promise<ApiResponse<UploadUnpackProgress>> {
  return apiRequest(api.webPages.uploadProgress(encodeURIComponent(uploadId)), { method: 'GET' });
}

/**
 * 事后为某条已存在的分享按需生成数字短链 /s/{seq}（用户点「生成数字短链」时调用）。
 * 幂等：已有则返回原 seq。
 */
export async function ensureShareShortLink(shareId: string): Promise<ApiResponse<{
  shortSeq: number;
  shortShareUrl: string | null;
}>> {
  return apiRequest(api.webPages.shareShortLink(encodeURIComponent(shareId)), { method: 'POST' });
}

/**
 * 就地改一条分享链接的设置（分享下拉面板的「谁能打开 / 有效期」）。
 *
 * 与 renewShare 分开：续期是在现有到期日上**累加**，这里是从现在起**重设**。
 * 面板上选「7 天」，用户要的是「还剩 7 天」。
 *
 * 两个字段都可选（不传 = 不动那一项）。expiresInDays 传 0 是「改成永久」，
 * 与不传是两回事，别在调用前把 undefined 兜成 0。
 *
 * 返回的是**改完之后的实际值**，直接拿它更新界面；别用请求参数乐观更新——
 * 服务端会规范化（白名单、天数夹取），拿参数更新等于显示一个没存进去的值。
 */
export async function updateShareSettings(
  shareId: string,
  patch: {
    visibility?: 'owner-only' | 'logged-in' | 'public';
    expiresInDays?: number;
    /** 从 owner-only 放宽到对外档位且引用了私有资料时必填 */
    confirmedPrivateSourceFingerprint?: string;
  },
): Promise<ApiResponse<{ visibility: string; expiresAt?: string | null }>> {
  return apiRequest(`/api/web-pages/shares/${encodeURIComponent(shareId)}`, {
    method: 'PATCH',
    body: patch,
  });
}

/**
 * 撤销分享链接（不可逆）。
 * @param reason 可选，「为什么撤」。几周后回头看列表时这句话是唯一的线索。
 */
export async function revokeShare(shareId: string, reason?: string): Promise<ApiResponse<{ revoked: boolean }>> {
  const q = reason?.trim() ? `?reason=${encodeURIComponent(reason.trim())}` : '';
  return apiRequest(`${api.webPages.revokeShare(encodeURIComponent(shareId))}${q}`, { method: 'DELETE' });
}

// ─── Public Share View ───

export interface SharedSiteInfo {
  id: string;
  title: string;
  description?: string;
  siteUrl: string;
  entryFile: string;
  /** 与站内预览共用服务端文件结构分类；旧服务端缺字段时沿用原策略。 */
  contentShape?: HostedSite['contentShape'];
  packageAnnotationCandidate?: boolean;
  requiresPreviewBridge?: boolean;
  isCodeVideo?: boolean;
  showVersionHistory?: boolean;
  totalSize: number;
  /** 入口文件自己的字节数（不是 totalSize 那个所有文件之和）。后端取不到时为 0 */
  entrySize: number;
  /** 服务端登记的可下载 PDF 路径；不包含对象存储物理键。 */
  pdfFilePaths?: string[];
  zipHomepageAssetPath?: string | null;
  fileCount: number;
  coverImageUrl?: string;
  // 仅当本站点是「PDF 包装站」时填充。前端应直接 iframe 这个 URL，
  // 不能走 siteUrl + sandbox 嵌套——会被 Chrome 屏蔽 PDF Viewer。
  pdfAssetUrl?: string;
  /** 包装资产类型（pdf / video / markdown …），普通 HTML 站为空。包装站没有可读正文 */
  wrappedAssetType?: string | null;
  /**
   * 当前访问者能不能编辑这个站点，由后端用编辑端点那同一道角色门算出来。
   *
   * 不要再拿 createdBy 之类的代理量自己推：那是「谁建了这条分享链接」，而后端明确
   * 允许团队编辑者建分享——两者一错位，真正的站点主人进不去编辑坞，只建过链接的人
   * 反而看得见。匿名访问恒为 false。
   */
  viewerCanEdit?: boolean;
  /** 服务端确认的网页作者身份，不是分享链接创建者。 */
  viewerIsOwner?: boolean;
}

export interface ShareViewData {
  revisionId?: string;
  previewUrl?: string;
  documentCollectionId?: string;
  collectionId?: string;
  mainSiteId?: string;
  collectionVersion?: number;
  collectionNeedsUpdate?: boolean;
  title: string;
  description?: string;
  shareType: string;
  createdAt: string;
  createdBy?: string;
  createdByName?: string;
  sites: SharedSiteInfo[];
  /**
   * 「向我提问」呈现配置。开关关闭时后端返回 null，前端据此不渲染入口。
   * openingQuestions 已由后端把「分享自选 / 站点题库」两层三态取舍完毕，
   * 前端**不要**再自己合并一遍（那正是判据分裂的起点）。
   */
  ask?: ShareAskInfo | null;
}

export interface ShareAskInfo {
  siteId: string;
  enabled: boolean;
  allowAnonymous: boolean;
  welcome?: string | null;
  openingQuestions: string[];
}

export async function viewShare(token: string, password?: string, revisionId?: string): Promise<ApiResponse<ShareViewData>> {
  const q = password ? `?password=${encodeURIComponent(password)}` : '';
  // 使用 raw fetch 避免 apiRequest 的 401 自动 refresh/redirect 逻辑，此端点是公开的
  // 但仍需携带 auth token（如果已登录），以便后端识别观看者身份
  const url = joinUrl(getApiBaseUrl(), `${api.webPages.viewShare(encodeURIComponent(token))}${q}`);
  const headers: Record<string, string> = { Accept: 'application/json' };
  const authToken = useAuthStore.getState().token;
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  try {
    if (revisionId) return await openFixedRevision(token, revisionId, password, headers);
    const res = await fetch(url, { headers });
    const result = await res.json() as ApiResponse<ShareViewData>;
    if (result.success && result.data.revisionId)
      return await openFixedRevision(token, result.data.revisionId, password, headers);
    return result;
  } catch {
    return { success: false, data: null as never, error: { code: 'NETWORK_ERROR', message: '网络请求失败' } };
  }
}

async function openFixedRevision(token: string, revisionId: string, password: string | undefined,
  headers: Record<string, string>): Promise<ApiResponse<ShareViewData>> {
  const endpoint = buildApiUrl(`${api.webPages.viewShare(encodeURIComponent(token))}/revisions/${encodeURIComponent(revisionId)}/access`);
  const response = await fetch(endpoint, { method: 'POST', credentials: 'include', cache: 'no-store',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  const result = await response.json() as ApiResponse<{ revisionId: string; previewUrl: string; title?: string; createdAt: string }>;
  if (!result.success) return result;
  const requestUrl = new URL(endpoint, globalThis.location?.href);
  const previewUrl = new URL(result.data.previewUrl, requestUrl);
  const apiPrefix = requestUrl.pathname.split('/api/web-pages/shares/view/', 1)[0];
  const resources = `${apiPrefix}/api/hosted-site-preview-files/shared/`;
  if (result.data.revisionId !== revisionId || previewUrl.origin !== requestUrl.origin
      || !previewUrl.pathname.startsWith(resources) || !previewUrl.pathname.endsWith('/index.html')
      || previewUrl.search || previewUrl.hash)
    return { success: false, data: null as never, error: { code: 'NOT_FOUND', message: '分享的固定版本不可读取' } };
  return { success: true, data: { revisionId, previewUrl: previewUrl.href, title: result.data.title || '固定版本',
    shareType: 'single', createdAt: result.data.createdAt, sites: [] }, error: null };
}

// ─── Save Shared Site ───

export async function saveSharedSite(token: string, password?: string): Promise<ApiResponse<{ saved?: boolean; alreadySaved?: boolean; siteCount?: number }>> {
  const q = password ? `?password=${encodeURIComponent(password)}` : '';
  return apiRequest(`${api.webPages.saveShare(encodeURIComponent(token))}${q}`, { method: 'POST' });
}

// ─── Share View Logs ───

export interface ShareViewLogItem {
  id: string;
  shareToken: string;
  shareId: string;
  viewerUserId?: string;
  viewerName?: string;
  viewerAvatarFileName?: string;
  shareOwnerUserId: string;
  viewedAt: string;
  ipAddress?: string;
  userAgent?: string;
}

export async function listShareViewLogs(shareToken?: string, limit = 100): Promise<ApiResponse<{ items: ShareViewLogItem[] }>> {
  const params = new URLSearchParams();
  if (shareToken) params.set('shareToken', shareToken);
  if (limit !== 100) params.set('limit', String(limit));
  const q = params.toString();
  return apiRequest(`${api.webPages.viewLogs}${q ? `?${q}` : ''}`);
}

/** 续期某条分享链接（仅创建者，过期 ≤ 7 天宽限期内仍可续期） */
export async function renewShare(shareId: string, extendDays: number): Promise<ApiResponse<{ newExpiresAt: string }>> {
  return apiRequest(`/api/web-pages/shares/${encodeURIComponent(shareId)}/renew`, {
    method: 'POST',
    body: { extendDays },
  });
}

/** 用户分享统计聚合（参考 Cloudflare 简化版，含活跃链接 / 时间窗内访问 / 独立访客 / 时间线 / Top 链接） */
export async function getShareAnalytics(rangeDays = 7, siteId?: string): Promise<ApiResponse<ShareAnalyticsResult>> {
  const params = new URLSearchParams({ rangeDays: String(rangeDays) });
  if (siteId) params.set('siteId', siteId);
  return apiRequest(`/api/web-pages/shares/analytics?${params.toString()}`);
}

// ─── 评论 ───

/** 发布版本的评审元数据；版本编号和内容标识由服务端维护。 */
export interface HostedReviewVersion {
  historyRestricted?: boolean;
  authorName?: string | null;
  restoredFromRevisionId?: string | null;
  id: string;
  siteId: string;
  versionLabel: string;
  contentVersionKey: string;
  publishedAt?: string | null;
  isCurrent: boolean;
  canPreview: boolean;
  entryFile: string;
  contentShape?: 'self-contained-html' | 'multi-file';
  siteUrl: string | null;
}

export type HostedReviewSource = { mode: 'site'; siteId: string }
  | { mode: 'share'; token: string; password?: string; siteId?: string };

async function readHostedReview<T>(source: HostedReviewSource, suffix: string): Promise<ApiResponse<T>> {
  if (source.mode === 'site') return apiRequest(`/api/web-pages/${encodeURIComponent(source.siteId)}/revisions${suffix}`);
  const params = new URLSearchParams();
  if (source.password) params.set('password', source.password);
  if (source.siteId) params.set('siteId', source.siteId);
  const query = params.size ? `?${params}` : '';
  const headers: Record<string, string> = { Accept: 'application/json' };
  const token = useAuthStore.getState().token;
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    const response = await fetch(buildApiUrl(`/api/web-pages/shares/view/${encodeURIComponent(source.token)}/revisions${suffix}${query}`), { headers });
    return await response.json() as ApiResponse<T>;
  } catch {
    return { success: false, data: null as never, error: { code: 'NETWORK_ERROR', message: '无法加载版本，请重试' } };
  }
}

export function readPublishedVersion(source: HostedReviewSource) {
  return readHostedReview<{ contentVersionKey: string }>(source, '/current');
}

export function listHostedReviewVersions(source: HostedReviewSource): Promise<ApiResponse<HostedReviewVersion[]>> {
  return readHostedReview(source, '');
}

export function previewHostedReviewVersion(source: HostedReviewSource, id: string): Promise<ApiResponse<{ revision: HostedReviewVersion; html: string; siteUrl: string | null }>> {
  return readHostedReview(source, `/${encodeURIComponent(id)}/preview`);
}

export interface HostedSiteCommentAnchor {
  kind: 'element' | 'text';
  pagePath: string;
  selector: string;
  tagName: string;
  text: string;
  elementText: string;
  prefix: string;
  suffix: string;
  contentVersion: string;
}

export const commentAttachmentLimit = 2 * 1024 * 1024;
export const maxCommentAttachments = 3;

export interface HostedSiteCommentFile {
  index: number;
  name: string;
  length: number;
}

export interface HostedSiteCommentOptions {
  files?: readonly File[];
  clientId?: string;
  siteId?: string;
  revisionId?: string;
  expectedContentVersion?: string;
  anchor?: HostedSiteCommentAnchor;
  parentId?: string;
}

export interface HostedSiteCommentDto {
  id: string;
  siteId: string;
  contentVersion?: string | null;
  revisionId?: string | null;
  content: string;
  authorUserId: string;
  isMine?: boolean;
  authorName: string;
  authorAvatarFileName?: string | null;
  authorAvatarUrl?: string | null;
  createdAt: string;
  canDelete: boolean;
  anchor?: HostedSiteCommentAnchor | null;
  parentId?: string | null;
  isResolved?: boolean;
  canResolve?: boolean;
  isAi?: boolean;
  aiReplyStatus?: 'pending' | 'processing' | 'completed' | 'failed' | 'skipped';
  attachments?: HostedSiteCommentFile[];
}

export interface SiteCommentsResult {
  siteId: string;
  commentsEnabled: boolean;
  aiReplyEnabled?: boolean;
  canComment: boolean;
  comments: HostedSiteCommentDto[];
  /** 429 限流时后端返回的重试秒数（正常读取为 undefined） */
  retryAfterSeconds?: number;
}

/** 切换站点是否允许评论（仅 owner / editor 可调） */
export async function setSiteCommentsEnabled(siteId: string, enabled: boolean): Promise<ApiResponse<{ id: string; commentsEnabled: boolean }>> {
  return apiRequest(`/api/web-pages/${encodeURIComponent(siteId)}/comments-enabled`, {
    method: 'PATCH',
    body: { enabled },
  });
}

/** 列出某站点评论（owner / 团队成员视角，需登录） */
export async function listSiteComments(siteId: string): Promise<ApiResponse<SiteCommentsResult>> {
  return apiRequest(`/api/web-pages/${encodeURIComponent(siteId)}/comments`);
}

/** 在某站点发表评论（owner / 团队成员视角，需登录） */
export async function addSiteComment(siteId: string, content: string, options?: HostedSiteCommentOptions): Promise<ApiResponse<HostedSiteCommentDto>> {
  return postHostedComment(`/api/web-pages/${encodeURIComponent(siteId)}/comments`, content, options);
}

/** 经分享链接列出评论（无需登录即可读）。走 raw fetch（公开端点 + 可选携带 token 识别身份） */
export async function listShareComments(token: string, password?: string, siteId?: string): Promise<ApiResponse<SiteCommentsResult>> {
  const params = new URLSearchParams();
  if (password) params.set('password', password);
  if (siteId) params.set('siteId', siteId);
  const q = params.size ? `?${params}` : '';
  const url = joinUrl(getApiBaseUrl(), `/api/web-pages/shares/view/${encodeURIComponent(token)}/comments${q}`);
  const headers: Record<string, string> = { Accept: 'application/json' };
  const authToken = useAuthStore.getState().token;
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  try {
    const res = await fetch(url, { headers });
    return (await res.json()) as ApiResponse<SiteCommentsResult>;
  } catch {
    return { success: false, data: null as never, error: { code: 'NETWORK_ERROR', message: '网络请求失败' } };
  }
}

/**
 * 经分享链接读取站点入口 HTML 原文（无需登录）。走服务端同源代理，**不要**改回浏览器直接
 * fetch(site.siteUrl)：托管内容在独立域名且不返回 Access-Control-Allow-Origin，浏览器侧 fetch
 * 必被 CORS 拦掉，srcDoc 预览会永远拿不到内容而静默退化成「Chrome 里只绘制空白」的直链 iframe。
 * 守卫见 ShareViewPage.preview.test.ts。
 */
export async function getShareSiteContent(
  token: string,
  siteId?: string,
  password?: string,
  signal?: AbortSignal,
  codeFilm = false,
  relatedFrom?: string,
): Promise<ApiResponse<{ siteId: string; title: string; contentType: string; siteUrl: string; html: string }>> {
  const params = new URLSearchParams();
  if (relatedFrom) params.set('relatedFrom', relatedFrom);
  const audio = codeFilm && preferredFilmAudio();
  if (audio) params.set('filmAudio', audio);
  if (siteId) params.set('siteId', siteId);
  if (password) params.set('password', password);
  const q = params.toString() ? `?${params.toString()}` : '';
  const url = joinUrl(getApiBaseUrl(), `/api/web-pages/shares/view/${encodeURIComponent(token)}/content${q}`);
  return readHostedFilm<{ siteId: string; title: string; contentType: string; siteUrl: string; html: string }>(async grantSignal => {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const authToken = useAuthStore.getState().token;
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    try {
      const res = await fetch(url, { headers, signal: grantSignal ?? signal });
      return (await res.json()) as ApiResponse<{ siteId: string; title: string; contentType: string; siteUrl: string; html: string } & { directFilm?: FilmGrant }>;
    } catch {
      return { success: false, data: null as never, error: { code: 'NETWORK_ERROR', message: '网络请求失败' } };
    }
  }, codeFilm ? signal : undefined);
}

/**
 * 站内工作台优先下载单文件 HTML，超限时接受完整源文件 ZIP。
 * 要求对这个网页有编辑权。文件下载不能走 apiRequest 的 JSON 通道，走 apiDownload（同一套鉴权与令牌刷新）。
 * 「漏了什么」在响应头里，由 offlineExport.ts 的 readOfflineExportSummary 解析。
 */
export function downloadSiteOfflineHtml(siteId: string, fallbackFileName: string): Promise<ApiDownloadedFile> {
  return apiDownload(`${api.webPages.offlineHtml(siteId)}?allowSourceZip=true`, fallbackFileName);
}

/**
 * 经分享链接下载单文件离线 HTML（需登录），编辑者可接受超限时改用 ZIP。分享门禁与分享页取正文是同一条：
 * 撤销 / 过期 / 可见性 / 密码。密码不对时后端回 403 SHARE_PASSWORD_REQUIRED（不是 401，免得被当成登录失效）。
 */
export function downloadShareOfflineHtml(
  token: string,
  siteId: string | undefined,
  password: string | undefined,
  fallbackFileName: string,
  allowSourceZip = false,
): Promise<ApiDownloadedFile> {
  const params = new URLSearchParams();
  if (allowSourceZip) params.set('allowSourceZip', 'true');
  if (siteId) params.set('siteId', siteId);
  if (password) params.set('password', password);
  const query = params.toString() ? `?${params.toString()}` : '';
  return apiDownload(api.webPages.shareOfflineHtml(token, query), fallbackFileName);
}

/** PDF 附件仅从站点清单读取；分享访客沿用原分享门禁。 */
export function downloadHostedPdf(siteId: string, filePath: string,
  share?: { token: string; password?: string }): Promise<ApiDownloadedFile> {
  const query = new URLSearchParams({ filePath });
  if (share) {
    query.set('siteId', siteId);
    if (share.password) query.set('password', share.password);
  }
  const path = share ? api.webPages.sharePdf(share.token) : api.webPages.pdf(siteId);
  return apiDownload(`${path}?${query}`, filePath.split('/').pop() || 'document.pdf', false, !!share);
}

export function downloadZipHomepageAsset(siteId: string, filePath: string, siteUrl: string,
  share?: { token: string; password?: string }): Promise<ApiDownloadedFile> {
  const version = new URL(siteUrl, window.location.href).searchParams.get('v') ?? '';
  const query = new URLSearchParams({ filePath, version });
  if (share) {
    query.set('siteId', siteId);
    if (share.password) query.set('password', share.password);
  }
  const path = share ? api.webPages.shareZipHomepageAsset(share.token) : api.webPages.zipHomepageAsset(siteId);
  return apiDownload(`${path}?${query}`, filePath.split('/').pop() || '原文件', false, !!share);
}

/** 经分享链接发表评论（需登录） */
export async function addShareComment(token: string, content: string, password?: string, options?: HostedSiteCommentOptions): Promise<ApiResponse<HostedSiteCommentDto>> {
  const q = password ? `?password=${encodeURIComponent(password)}` : '';
  return postHostedComment(`/api/web-pages/shares/view/${encodeURIComponent(token)}/comments${q}`, content, options);
}

function postHostedComment(path: string, content: string, options: HostedSiteCommentOptions = {}): Promise<ApiResponse<HostedSiteCommentDto>> {
  const { files, ...metadata } = options;
  const body = { content, ...metadata };
  const headers = options.clientId ? { 'Idempotency-Key': options.clientId } : undefined;
  if (!files?.length) return apiRequest(path, { method: 'POST', body, headers });
  return apiMultipartRequest(path, {
    headers,
    createFormData: () => {
      const form = new FormData();
      form.append('comment', JSON.stringify(body));
      for (const file of files) form.append('files', file);
      return form;
    },
  });
}

export function downloadCommentFile(source: { siteId: string } | { token: string; password?: string; siteId?: string },
  commentId: string, file: HostedSiteCommentFile): Promise<ApiDownloadedFile> {
  const params = new URLSearchParams();
  const shared = 'token' in source;
  if (shared && source.password) params.set('password', source.password);
  if (shared && source.siteId) params.set('siteId', source.siteId);
  const prefix = shared ? `shares/view/${encodeURIComponent(source.token)}` : encodeURIComponent(source.siteId);
  const query = params.size ? `?${params}` : '';
  return apiDownload(`/api/web-pages/${prefix}/comments/${encodeURIComponent(commentId)}/attachments/${file.index}${query}`,
    file.name, false, shared);
}

/** 解决/重新打开根讨论；分享路径仍需验证当前分享链接和密码。 */
export function setSiteCommentResolved(source: { siteId: string } | { token: string; password?: string; siteId?: string },
  commentId: string, resolved: boolean): Promise<ApiResponse<HostedSiteCommentDto>> {
  const prefix = 'token' in source
    ? `/api/web-pages/shares/view/${encodeURIComponent(source.token)}`
    : `/api/web-pages/${encodeURIComponent(source.siteId)}`;
  const params = new URLSearchParams();
  if ('token' in source) {
    if (source.password) params.set('password', source.password);
    if (source.siteId) params.set('siteId', source.siteId);
  }
  const query = params.size ? `?${params}` : '';
  return apiRequest(`${prefix}/comments/${encodeURIComponent(commentId)}/resolved${query}`, {
    method: 'PATCH', body: { resolved },
  });
}

/** 删除评论（作者本人或站点 owner） */
export async function deleteSiteComment(commentId: string): Promise<ApiResponse<{ deleted: boolean }>> {
  return apiRequest(`/api/web-pages/comments/${encodeURIComponent(commentId)}`, {
    method: 'DELETE',
  });
}

// ─── 向我提问 ───

/** 站点提问配置（owner 视角） */
export interface SiteAskConfig {
  siteId: string;
  aiReplyEnabled?: boolean;
  /** 叠加站点形态、站点覆盖与 owner 全局默认后的当前有效值 */
  enabled: boolean;
  /** 站点自己的三态：null = 未覆盖，继续继承 owner 全局默认 */
  siteEnabled: boolean | null;
  welcome?: string | null;
  /** 站点级题库；分享时可从中挑几条 */
  suggestedQuestions: string[];
  allowAnonymous: boolean;
  /** 0 = 用系统默认 */
  dailyLimit: number;
  updatedAt?: string | null;
  /**
   * 这批题是谁写的：'auto' = 系统读正文生成，'manual' = owner 自己动过手。
   * 自动填的值必须让用户看得出来、可改、说得出依据（minimal-user-input 第 3 条）。
   */
  questionsSource?: 'auto' | 'manual';
  /** 上一次自动生成对应的内容版本时间；没生成过则为空 */
  questionsGeneratedAt?: string | null;
  /** 题库最多存几条（服务端 SSOT，前端不自己定）。这是**存储**上限，不是展示上限 */
  maxQuestions: number;
  /** 一条分享面板最多显示几条（题库比它大，分享时挑子集） */
  maxDisplay?: number;
  /** 这个站点形态支不支持提问（视频包装站没有正文，开了每个访客都会吃 422） */
  supported?: boolean;
  /** 不支持的原因，直接展示给 owner */
  unsupportedReason?: string | null;
  maxQuestionLength: number;
}

/** 读站点的提问配置 */
export async function getSiteAskConfig(siteId: string): Promise<ApiResponse<SiteAskConfig>> {
  return apiRequest(api.webPages.askConfig(siteId));
}

/** 写站点的提问配置（仅 owner / editor） */
export async function updateSiteAskConfig(
  siteId: string,
  config: {
    /** 只在用户真的拨动开关时传；省略 = 保留站点原来的继承/覆盖关系 */
    enabled?: boolean;
    aiReplyEnabled?: boolean;
    welcome?: string | null;
    /**
     * 只在用户**真的编辑过题库**时才传。省略（undefined）= 「这次不动题库」。
     *
     * 为什么不能每次都带上：打开抽屉会顺手排一次后台生成，而抽屉里那份题是打开那一刻
     * 读到的旧值。只改了别的开关就保存时把旧值一起送上去，会盖掉这期间生成好的题，
     * 还会被后端判成「owner 手写过」从此钉成 manual，自动生成再也补不回来。
     */
    suggestedQuestions?: string[];
    allowAnonymous: boolean;
    dailyLimit: number;
  },
): Promise<ApiResponse<SiteAskConfig>> {
  return apiRequest(api.webPages.askConfig(siteId), { method: 'PUT', body: config });
}

/** 重新按正文生成开场问题的结果 */
export interface AskQuestionRegenResult {
  siteId: string;
  /** 这次是不是真的写出了新题库 */
  generated: boolean;
  /**
   * 这次的结局。四种「没生成出来」的下一步不同，界面上不要压成同一句「失败了」：
   * NoContent 重试没用、ModelUnavailable 值得过会儿再点、ModelUnusable 该自己加一条。
   */
  outcome?: 'Generated' | 'NoContent' | 'ModelUnusable' | 'ModelUnavailable' | 'Skipped' | 'Busy';
  suggestedQuestions: string[];
  questionsSource?: 'auto' | 'manual';
  /** generated=false 时的原话，直接展示，不要自己编一句 */
  message?: string | null;
}

/**
 * 重新按正文生成开场问题（仅 owner / editor）。
 *
 * 同步等：这是 owner 明确点的按钮，转个圈几秒钟，比让他保存完再刷新猜有没有到位清楚。
 * 会覆盖他之前手写的那份——按钮文案必须把这件事说清。
 */
export async function regenerateSiteAskQuestions(
  siteId: string,
): Promise<ApiResponse<AskQuestionRegenResult>> {
  return apiRequest(api.webPages.askRegenerateQuestions(siteId), { method: 'POST' });
}

// ─── 帮我修改 / 版本 ───

/** 工作区核验 24 秒，首次读取超时最多补 8 秒，另留 8 秒给请求往返。 */
const RUNTIME_CAPABILITIES_TIMEOUT_MS = 40_000;

export interface InformationDeliveryTemplate {
  id: string;
  version: string;
  title: string;
  useWhen: string;
  exampleTitle: string;
  sections: { title: string; purpose: string; example: string }[];
}

export interface InformationDeliveryFile {
  path: string;
  mediaType: string;
  draft: boolean;
}

export type InformationDeliveryTarget = 'web-hosting' | 'knowledge-base';
export type InformationDeliveryFormat = 'audio' | 'video';

export interface InformationDeliveryMedia {
  format: InformationDeliveryFormat;
  chapters: { title: string; start: number; duration: number; cues?: { start: number; offset: number; length: number }[] }[];
}

export interface InformationDeliverySource {
  kind: string;
  title: string;
  content: string;
  contentHash: string;
}

export interface InformationDeliveryArchive {
  title: string;
  confirmedAt: string;
  resultHash: string;
  html: string;
  course: string;
  sources: InformationDeliverySource[];
  authorDecisions?: { id: string; revision: number; text: string }[];
  media?: InformationDeliveryMedia[] | null;
}

export function listInformationDeliveryTemplates() {
  return apiRequest<{ templates: InformationDeliveryTemplate[] }>('/api/design-artifacts/information-delivery/templates');
}

export function findInformationDeliveryRequest(requestId: string, remainingMs = 5000) {
  return apiRequest<{ runId: string } | null>(`/api/design-artifacts/information-delivery/requests/${encodeURIComponent(requestId)}`,
    { timeoutMs: Math.max(1, Math.min(5000, remainingMs)) });
}

export function readInformationDeliveryFiles(runId: string, path?: string, signal?: AbortSignal, checkpoint = false) {
  const params = new URLSearchParams();
  if (path) params.set('path', path);
  if (checkpoint) params.set('checkpoint', 'true');
  const query = params.size ? `?${params}` : '';
  return apiRequest<{ files: InformationDeliveryFile[]; content: string | null }>(
    `/api/design-artifacts/information-delivery/runs/${encodeURIComponent(runId)}/files${query}`,
    { signal, timeoutMs: 8000 },
  );
}

export function readInformationDeliverySources(runId: string) {
  return apiRequest<{ sources: InformationDeliverySource[] }>(
    `/api/design-artifacts/information-delivery/runs/${encodeURIComponent(runId)}/sources`,
  );
}

const informationDeliveryArchiveEndpoint = (storeId: string, runId: string) =>
  `/api/document-store/stores/${encodeURIComponent(storeId)}/information-delivery/${encodeURIComponent(runId)}/archive`;

export function archiveInformationDelivery(
  storeId: string, runId: string,
  input: { target: InformationDeliveryTarget; resultHash: string; authorConfirmed: boolean; canShareUploads: boolean },
) {
  return apiRequest<{ artifactId: string; readerPath: string; target: InformationDeliveryTarget }>(
    informationDeliveryArchiveEndpoint(storeId, runId), { method: 'POST', body: input },
  );
}

export function readInformationDeliveryArchive(storeId: string, runId: string) {
  return apiRequest<InformationDeliveryArchive>(informationDeliveryArchiveEndpoint(storeId, runId));
}

const informationDeliveryMediaEndpoint = (storeId: string, runId: string) =>
  `/api/document-store/stores/${encodeURIComponent(storeId)}/information-delivery/${encodeURIComponent(runId)}/media`;

export function assembleInformationDeliveryMedia(storeId: string, runId: string, speechRunIds: string[]) {
  return apiRequest<{ media: InformationDeliveryMedia[] }>(informationDeliveryMediaEndpoint(storeId, runId), {
    method: 'POST', body: { speechRunIds }, timeoutMs: 300_000,
  });
}

export function downloadInformationDeliveryMedia(storeId: string, runId: string, format: InformationDeliveryFormat) {
  return apiDownload(`${informationDeliveryMediaEndpoint(storeId, runId)}/${format}`,
    format === 'video' ? '教程.mp4' : '讲解.mp3');
}

export function addInformationDeliveryCorrection(runId: string, input: { id: string; revision: number; text: string }) {
  return apiRequest<DesignArtifactRunSummary>(
    `/api/design-artifacts/information-delivery/runs/${encodeURIComponent(runId)}/corrections`,
    { method: 'POST', headers: { 'Idempotency-Key': input.id }, body: input },
  );
}

export async function getDesignRuntimeCapabilities(): Promise<ApiResponse<{
  defaultRuntime: string;
  runtimes: DesignRuntimeCapability[];
}>> {
  return apiRequest(api.designArtifacts.runtimeCapabilities(), { timeoutMs: RUNTIME_CAPABILITIES_TIMEOUT_MS });
}

/** 一项耗时指标（秒）。样本为 0 时百分位为 null；estimateReady 由后端按最少样本数判定。 */
export interface DesignTimingMetric {
  sampleCount: number;
  p50Seconds: number | null;
  p95Seconds: number | null;
  estimateReady: boolean;
}

export interface DesignTimingGroup {
  runtime: string;
  artifactType: string;
  succeededCount: number;
  failedCount: number;
  cancelledCount: number;
  /** 生成耗时：完成时刻 − 创建时刻，只统计成功任务。 */
  generation: DesignTimingMetric;
  /** 资料到可分享链接：创建时刻 → 生成者为产出站点建的第一条分享/访问链接。 */
  materialToShareLink: DesignTimingMetric;
  materialToShareLinkEligibleRuns: number;
  firstPreview?: DesignTimingMetric;
  maxStaticGap?: DesignTimingMetric;
  restartedCount?: number;
  recoveredCount?: number;
  streamReconnectCount?: number;
  publishedWithin24HoursCount?: number;
  browserQuality?: {
    sampleCount: number;
    firstPassPassedCount: number;
    firstPassRate: number | null;
    repairedRunCount: number;
    repairSucceededCount: number;
    repairSuccessRate: number | null;
    averageRepairAttempts: number | null;
    finalScore: DesignTimingMetric;
    ruleVersions: string[];
  };
}

export interface DesignTimingStats {
  windowDays: number;
  since: string;
  generatedAt: string;
  percentileMethod: string;
  estimateMinSamples: number;
  runSampleCap: number;
  runSamplesTruncated: boolean;
  groups: DesignTimingGroup[];
}

/** 耗时统计只影响一句预估：给它一个上限，超时回 TIMEOUT，调用方据此明说「取不到」。 */
export async function getDesignTimingStats(timeoutMs?: number): Promise<ApiResponse<DesignTimingStats>> {
  return apiRequest(api.designArtifacts.timingStats(), timeoutMs ? { timeoutMs } : undefined);
}

export async function getDesignGenerationSettings(): Promise<ApiResponse<DesignGenerationSettings>> {
  return apiRequest(api.designArtifacts.generationSettings());
}

/** 部分保存：只提交改过的字段。apiRequest 会自己序列化，这里传原始对象。 */
export async function updateDesignGenerationSettings(
  patch: DesignGenerationSettingsUpdate,
): Promise<ApiResponse<DesignGenerationSettings>> {
  return apiRequest(api.designArtifacts.generationSettings(), {
    method: 'PUT',
    body: patch,
  });
}

/**
 * 创建 Run 前向服务端取得当前权威内容哈希。这里只传来源身份，正文始终由服务端读取；
 * 创建接口会再读一次并比较哈希，封住预检与入队之间的变更窗口。
 */
export async function resolveDesignKnowledgeReferences(
  references: DesignKnowledgeReferenceInput[],
  signal?: AbortSignal,
): Promise<ApiResponse<{ items: ResolvedDesignKnowledgeReference[] }>> {
  if (references.length === 0) {
    return { success: true, data: { items: [] }, error: null };
  }
  return apiRequest('/api/design-artifacts/knowledge-references/resolve', {
    signal,
    method: 'POST',
    body: {
      knowledgeReferences: references.map(({ entryId, storeId }) => ({ entryId, storeId })),
    },
  });
}

export interface DesignModelOption {
  id: string;
  label: string;
}

export function listDesignModelOptions(operation: 'generate' | 'edit'): Promise<ApiResponse<{ items: DesignModelOption[] }>> {
  return apiRequest(api.designArtifacts.modelOptions(operation));
}

export async function createDesignArtifactRun(input: {
  instruction: string;
  modelOptionId?: string;
  title?: string;
  sourceSurface: 'web-hosting' | 'knowledge-base';
  /**
   * 目标团队空间，在发起这一刻冻结、由服务端建站时应用。
   *
   * 之前归属只发生在浏览器的完成回调里：用户在终态事件到达前关掉页面或切走，服务端照样
   * 把站点生成完，但它会留在个人空间；换个标签页恢复也重建不出原来的目标。个人空间传空。
   */
  destinationTeamId?: string | null;
  /** 知识库引用（0–3 篇）；与 attachmentIds 至少有一种，两者可同时存在。 */
  knowledgeReferences: DesignKnowledgeReferenceInput[];
  /** 生成工作台里选的风格预设；不传则由服务端用设置里的默认风格。 */
  styleId?: string | null;
  /** 风格画廊「更多风格」里直接选的 OpenDesign 设计系统；与 styleId 二选一，有它就不传 styleId。 */
  designSystemId?: string | null;
  referenceSiteId?: string | null;
  /** 直接上传的文件（POST /api/v1/attachments 返回的 id），最多 5 个。 */
  attachmentIds?: string[];
  /** 从涌现的一条方向带来的内容；有它就不用再给资料 */
  emergenceWorkId?: string;
  deliveryTemplateId?: string;
  deliveryTemplateVersion?: string;
  deliveryRequestId?: string;
  deliveryOriginStoreId?: string;
  deliveryMediaFormats?: InformationDeliveryFormat[];
}, signal?: AbortSignal): Promise<ApiResponse<DesignArtifactRunSummary>> {
  const resolved = await resolveDesignKnowledgeReferences(input.knowledgeReferences, signal);
  if (!resolved.success) return resolved;
  if (signal?.aborted) return { success: false, data: null, error: { code: 'ABORTED', message: '已离开生成页面' } };
  const { styleId, designSystemId, referenceSiteId, attachmentIds, ...rest } = input;
  return apiRequest(api.designArtifacts.runs(), {
    signal,
    method: 'POST',
    body: {
      artifactType: 'web-page',
      operation: 'generate',
      ...rest,
      knowledgeReferences: resolved.data.items.map(({ entryId, storeId, contentHash }) => ({
        entryId,
        storeId,
        contentHash,
      })),
      ...(referenceSiteId ? { referenceSiteId } : designSystemId ? { designSystemId } : styleId ? { styleId } : {}),
      ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
    },
  });
}

export async function getDesignArtifactRun(
  runId: string,
): Promise<ApiResponse<DesignArtifactRunSummary>> {
  return apiRequest(api.designArtifacts.byId(runId));
}

export type OpenDesignRun = Pick<DesignArtifactRunSummary,
  'runId' | 'title' | 'status' | 'phase' | 'phaseCode' | 'createdAt' | 'completedAt' | 'lastProgressAt' |
  'firstPreviewAt' | 'resolvedModel' | 'resolvedPlatform' | 'producedArtifactSiteId'> & {
  operation: string;
  sourceSurface: string;
  deliveryStoreId?: string | null;
  deliveryOriginStoreId?: string | null;
  failureCode?: string | null;
  hasDeliveryWorkspace?: boolean;
  workspaceId?: string | null;
  deploymentScope?: string | null;
  deliveryRuntimeSessionId?: string | null;
  deliveryRuntimeExecutions?: {
    cdsSessionId: string;
    imageDigest: string;
    deploymentScope?: string | null;
  }[] | null;
  deliveryWaitingSince?: string | null;
  deliveryWorkspaceRestartedAt?: string | null;
  deliveryCheckpointHash?: string | null;
  error?: string | null;
};

export interface OpenDesignRunEvent {
  sequence: number;
  type: string;
  phase?: string | null;
  phaseCode?: string | null;
  occurredAt: string;
}

export function listOpenDesignRuns(runId: string | null, signal: AbortSignal) {
  const query = runId ? `?${new URLSearchParams({ runId })}` : '';
  return apiRequest<{ items: OpenDesignRun[]; selected?: OpenDesignRun | null }>(`${api.designArtifacts.runs()}${query}`, { signal, timeoutMs: 8000 });
}

export function readOpenDesignRunEvents(runId: string, afterSeq: number, signal: AbortSignal) {
  return apiRequest<{ items: OpenDesignRunEvent[]; nextSeq: number; lastAvailableSeq: number }>(
    `${api.designArtifacts.byId(encodeURIComponent(runId))}/contract/events?afterSeq=${afterSeq}`, { signal, timeoutMs: 8000 },
  );
}

export async function getActiveDesignArtifactRun(input: {
  operation: 'generate' | 'edit';
  targetSiteId?: string;
  includeLatestFailed?: boolean;
}): Promise<ApiResponse<DesignArtifactRunSummary | null>> {
  const params = new URLSearchParams({ operation: input.operation });
  if (input.targetSiteId) params.set('targetSiteId', input.targetSiteId);
  if (input.includeLatestFailed) params.set('includeLatestFailed', 'true');
  return apiRequest(`${api.designArtifacts.activeRun()}?${params.toString()}`);
}

export async function restartDesignArtifactRun(
  runId: string,
  idempotencyKey: string,
  review?: { resultHash: string; correction: string },
): Promise<ApiResponse<DesignArtifactRunSummary>> {
  return apiRequest(api.designArtifacts.restart(runId), {
    method: 'POST',
    headers: { 'Idempotency-Key': idempotencyKey },
    body: { idempotencyKey, ...review },
  });
}

export async function cancelDesignArtifactRun(
  runId: string,
): Promise<ApiResponse<{ runId: string; status: string; cancelRequested: boolean; changed: boolean }>> {
  return apiRequest(api.designArtifacts.cancel(runId), { method: 'POST' });
}

export async function streamDesignArtifactRun(input: {
  runId: string;
  afterSeq?: number;
  signal: AbortSignal;
  onEvent: (event: SseEvent) => void;
}): Promise<void> {
  const suffix = input.afterSeq && input.afterSeq > 0 ? `?afterSeq=${input.afterSeq}` : '';
  // 必须过 buildApiUrl：connectSse 内部是裸 fetch，不会套 API 基址。前后端分开部署时
  // 相对路径会打到前端自己身上，拿回一坨 HTML——前端立刻报「进度连接中断」，而服务端
  // 那边任务照跑，用户看到的是一次并不存在的失败。
  const result = await connectSse({
    url: buildApiUrl(`${api.designArtifacts.stream(input.runId)}${suffix}`),
    method: 'GET',
    signal: input.signal,
    onEvent: input.onEvent,
  });
  if (!result.success && !input.signal.aborted)
    throw new Error(result.errorMessage || '网页生成进度连接中断');
}

export interface HostedSiteEditRunExtras {
  requestId?: string;
  modelOptionId?: string;
  /** 「附上截图」：用户圈出问题的图片附件，最多 3 张。 */
  screenshotAttachmentIds?: string[];
  /** 补充资料附件。 */
  attachmentIds?: string[];
}

export async function createHostedSiteEditRun(
  siteId: string,
  instruction: string,
  knowledgeReferences: DesignKnowledgeReferenceInput[] = [],
  extras: HostedSiteEditRunExtras = {},
): Promise<ApiResponse<Pick<DesignArtifactRunSummary, 'runId' | 'status' | 'runtime'>
  & Partial<Pick<DesignArtifactRunSummary, 'styleName' | 'promptFingerprint' | 'reviewMode'>>>> {
  const resolved = await resolveDesignKnowledgeReferences(knowledgeReferences);
  if (!resolved.success) return resolved;
  const screenshots = extras.screenshotAttachmentIds?.filter(Boolean) ?? [];
  const attachments = extras.attachmentIds?.filter(Boolean) ?? [];
  return apiRequest(api.webPages.editRuns(siteId), {
    method: 'POST',
    headers: extras.requestId ? { 'Idempotency-Key': extras.requestId } : undefined,
    body: {
      instruction,
      ...(extras.modelOptionId ? { modelOptionId: extras.modelOptionId } : {}),
      knowledgeReferences: resolved.data.items.map(({ entryId, storeId, contentHash }) => ({
        entryId,
        storeId,
        contentHash,
      })),
      ...(screenshots.length > 0 ? { screenshotAttachmentIds: screenshots } : {}),
      ...(attachments.length > 0 ? { attachmentIds: attachments } : {}),
    },
  });
}

export async function getHostedSiteEditRun(
  siteId: string,
  runId: string,
): Promise<ApiResponse<DesignArtifactRunSummary>> {
  return apiRequest(api.webPages.editRunById(siteId, runId));
}

export async function cancelHostedSiteEditRun(
  siteId: string,
  runId: string,
): Promise<ApiResponse<{ runId: string; status: string; cancelRequested: boolean; changed: boolean }>> {
  return apiRequest(api.webPages.cancelEditRun(siteId, runId), { method: 'POST' });
}

export async function streamHostedSiteEditRun(input: {
  siteId: string;
  runId: string;
  afterSeq?: number;
  signal: AbortSignal;
  onEvent: (event: SseEvent) => void;
}): Promise<void> {
  const suffix = input.afterSeq && input.afterSeq > 0 ? `?afterSeq=${input.afterSeq}` : '';
  // 同上：裸 fetch 必须自己拼基址。
  const result = await connectSse({
    url: buildApiUrl(`${api.webPages.editRunStream(input.siteId, input.runId)}${suffix}`),
    method: 'GET',
    signal: input.signal,
    onEvent: input.onEvent,
  });
  if (!result.success && !input.signal.aborted)
    throw new Error(result.errorMessage || '修改进度连接中断');
}

export async function listHostedSiteRevisions(
  siteId: string,
): Promise<ApiResponse<HostedSiteRevision[]>> {
  return apiRequest(api.webPages.revisions(siteId));
}

export async function previewHostedSiteRevision(
  siteId: string,
  revisionId: string,
): Promise<ApiResponse<{ revision: HostedSiteRevision; html: string }>> {
  return apiRequest(api.webPages.revisionPreview(siteId, revisionId));
}

export async function createHostedSiteRevisionPreviewAccess(
  siteId: string,
  revisionId: string,
): Promise<ApiResponse<HostedSitePreviewAccess>> {
  const response = await apiRequest<HostedSitePreviewAccess>(api.webPages.revisionPreviewAccess, {
    method: 'POST',
    body: { siteId, revisionId },
  });
  if (!response.success || !response.data.previewUrl) return response;
  return {
    ...response,
    data: {
      ...response.data,
      previewUrl: buildApiUrl(response.data.previewUrl),
    },
  };
}

export async function publishHostedSiteRevision(
  siteId: string,
  revisionId: string,
  /** 站点已对外可见且这版引用了私有资料时必填：确认层里确认过的私有引用指纹 */
  confirmedPrivateSourceFingerprint?: string,
): Promise<ApiResponse<HostedSiteRevisionMutation>> {
  return apiRequest(api.webPages.publishRevision(siteId, revisionId), {
    method: 'POST',
    body: confirmedPrivateSourceFingerprint ? { confirmedPrivateSourceFingerprint } : undefined,
  });
}

export type SiteChoiceGroup = {
  offset: number; first: number; total: number; type: 'radio' | 'checkbox';
  title: string; labels: string[]; selected: number[]; disabled: number[]; renamesFields: boolean;
};

export function getSiteTextFragments(siteId: string) {
  return apiRequest<{ contentVersion: string; fragments: { offset: number; text: string }[]; choices?: SiteChoiceGroup[] }>(
    api.webPages.textFragments(siteId), { method: 'GET' });
}

export function prepareSiteTextChange(siteId: string, body: { contentVersion: string } & (
  { offset: number; original: string; replacement: string }
  | { offset: number; choice: { first: number; count: number; from: SiteChoiceGroup['type']; to: SiteChoiceGroup['type'] } }
  | { undoRevisionId: string; onlyFragment?: boolean }
)) {
  // 更新期间旧版服务会直接返回已发布版本，不可重复发布。
  return apiRequest<{ draftRevisionId: string } | HostedSiteRevisionMutation>(api.webPages.textChange(siteId), {
    method: 'POST', body: { ...body, prepareOnly: true },
  });
}

export async function rollbackHostedSiteRevision(
  siteId: string,
  revisionId: string,
  idempotencyKey: string,
): Promise<ApiResponse<HostedSiteRevisionMutation>> {
  return apiRequest(api.webPages.rollbackRevision(siteId, revisionId), {
    method: 'POST',
    headers: { 'Idempotency-Key': idempotencyKey },
  });
}

/** 给这一轮修改打分（1 到 5），只记分，不改版本状态 */
export async function rateHostedSiteRevision(siteId: string, revisionId: string, rating: number): Promise<ApiResponse<{ rating: number }>> {
  return apiRequest(api.webPages.rateRevision(siteId, revisionId), { method: 'PUT', body: { rating } });
}

export async function rejectHostedSiteRevision(
  siteId: string,
  revisionId: string,
  reason?: string,
): Promise<ApiResponse<HostedSiteRevisionRejection>> {
  return apiRequest(api.webPages.rejectRevision(siteId, revisionId), {
    method: 'POST',
    body: { reason: reason?.trim() || null },
  });
}
