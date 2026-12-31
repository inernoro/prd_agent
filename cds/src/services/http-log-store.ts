import { mongoReadMeter } from './mongo-read-meter.js';
import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { MongoClient, type Collection, type Sort } from 'mongodb';
import { SpeedRecorder } from './speed-recorder.js';
import { MongoSpeedStore } from './speed-store.js';
import { ensureIndexWithReconcile } from './mongo-index-reconcile.js';
import { isHostedSitePreviewRequest, omitHostedSitePreviewBody, redactHostedSitePreviewLog } from './hosted-site-preview-log-policy.js';

export interface HttpLogRecord {
  _id: string;
  ts: Date;
  layer: 'master' | 'master-proxy' | 'forwarder';
  requestKind?: HttpRequestKind;
  requestId: string;
  method: string;
  protocol?: string;
  host?: string;
  path: string;
  status: number;
  durationMs: number;
  outcome: 'ok' | 'client-error' | 'server-error' | 'upstream-error' | 'timeout';
  remoteAddr?: string;
  branchId?: string | null;
  profileId?: string | null;
  upstream?: string | null;
  request: {
    headers?: Record<string, string>;
    bodyPreview?: string;
    bodyBytes?: number;
  };
  response: {
    headers?: Record<string, string>;
    bodyPreview?: string;
    bodyBytes?: number;
  };
  error?: {
    code?: string;
    message?: string;
  };
}

export type HttpRequestKind = 'user-traffic' | 'control-plane' | 'deploy' | 'container-op' | 'polling' | 'sse';

export const HTTP_LOG_LAYERS = ['master', 'master-proxy', 'forwarder'] as const satisfies readonly HttpLogRecord['layer'][];
export const HTTP_REQUEST_KINDS = ['user-traffic', 'control-plane', 'deploy', 'container-op', 'polling', 'sse'] as const satisfies readonly HttpRequestKind[];

export interface ActiveHttpRequestRecord {
  id: string;
  startedAt: Date;
  ageMs: number;
  layer: HttpLogRecord['layer'];
  requestKind: HttpRequestKind;
  requestId: string;
  method: string;
  protocol?: string;
  host?: string;
  path: string;
  remoteAddr?: string;
  branchId?: string | null;
  profileId?: string | null;
  upstream?: string | null;
  request: HttpLogRecord['request'];
}

export interface HttpActiveRequestFilter {
  limit?: number;
  requestId?: string;
  host?: string;
  layer?: HttpLogRecord['layer'];
  method?: string;
  pathContains?: string;
  branchId?: string;
  profileId?: string;
  requestKind?: HttpRequestKind;
  minAgeMs?: number;
  sort?: 'started' | 'age';
}

export interface HttpRecentLogFilter {
  limit?: number;
  requestId?: string;
  host?: string;
  layer?: HttpLogRecord['layer'];
  minStatus?: number;
  method?: string;
  pathContains?: string;
  branchId?: string;
  profileId?: string;
  requestKind?: HttpRequestKind;
  since?: string | Date;
  until?: string | Date;
  minDurationMs?: number;
  sort?: 'recent' | 'duration';
}

export interface HttpLogStoreOptions {
  uri: string;
  databaseName?: string;
  collectionName?: string;
  retentionDays?: number;
  maxDocuments?: number;
  connectTimeoutMs?: number;
}

type SelfCheckHttpRow = Pick<HttpLogRecord, 'method' | 'path' | 'status' | 'durationMs'>;

type MasterWindow = { requests: number; serverErrors: number; durations: number[] };

export interface HttpLogSink {
  masterSelfCheckSummary?(since: Date, limit: number): Promise<MasterWindow | null>;
  /** site：声明了独立入口的网站，只用来分开计时，不进日志。 */
  record(record: Omit<HttpLogRecord, '_id' | 'ts'> & { ts?: Date | string; site?: string }): void;
  beginActive?(record: Omit<ActiveHttpRequestRecord, 'id' | 'startedAt' | 'ageMs'> & { startedAt?: Date | string }): string;
  completeActive?(id: string): void;
  findActive?(filter?: HttpActiveRequestFilter): ActiveHttpRequestRecord[];
  findRecent?(filter?: HttpRecentLogFilter): Promise<HttpLogRecord[]>;
  findRecentForSelfCheck?(filter: HttpRecentLogFilter): Promise<SelfCheckHttpRow[]>;
  /** 持续优化计时：每条转发请求都并进接口直方图，与日志抽样无关。 */
  speed?: SpeedRecorder;
}

const DEFAULT_COLLECTION = 'cds_http_logs';
const DEFAULT_RETENTION_DAYS = 3;
const DEFAULT_MAX_DOCUMENTS = 50_000;
const HEADER_DENY = /^(authorization|cookie|set-cookie|x-ai-access-key|ai-access-key|x-cds-ai-token|x-cds-project-key|x-cds-operation-reason)$/i;
const HEADER_SECRET = /(token|secret|password|passwd|api[-_]?key|access[-_]?key|session|jwt|credential)/i;
// `authoriz` 覆盖 authorizationKey(被动授权一次性交付的 cdsp_ 明文)等字段 ——
// 否则一次性密钥会落进 cds_http_logs 的 response body 预览、被 /api/http-logs 取回,
// 破坏「明文只交付一次」。redactor 只动日志副本,不影响真实 HTTP 响应。
// `plaintext` 是身份层签发接口交付明文用的字段名（用户级 cdsu_ / 项目级 cdsp_），
// 它一个敏感词都不含，靠上面那串正则一个都匹配不上 —— 于是一把 90 天滑动、能为
// 主体名下所有授权换项目凭据的长期密钥，会原样落进 cds_http_logs，而 /api/http-logs
// 把 body 预览返回给任何已鉴权调用方。按字段名列举必然漏，所以下面再加一道按
// **值的形状**兜底：凡是长得像 CDS 凭据的串，不管挂在哪个字段名下一律抹掉。
const BODY_SECRET_KEY = /(token|secret|password|passwd|api[-_]?key|access[-_]?key|authoriz|session|jwt|credential|plaintext)/i;
/**
 * 截断的 JSON 里的敏感键值对（2026-10-08 事故）：响应只截前 8KB，截断后的 JSON 解析不了，
 * 结构化脱敏用不上，退到纯文本兜底。键名判据与 BODY_SECRET_KEY 同一组词；值允许转义引号，
 * 且允许在截断处没有闭合引号。键名两侧限长，恶意长串不会让回溯退化成平方级。
 */
const JSON_SECRET_PAIR = /("[^"\\]{0,80}(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|authoriz|session|jwt|credential|plaintext)[^"\\]{0,80}"\s*:\s*)"(?:[^"\\]|\\.)*"?/gi;
/** 连接串里的口令段：scheme://user:password@host —— 键名往往是 *_URI / *_URL，判不出敏感。 */
const URL_USERINFO_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"]*:)[^\s@/"]+@/gi;

function redactUrlUserinfo(value: string): string {
  return value.replace(URL_USERINFO_PASSWORD, '$1[redacted]@');
}
/** CDS 自己签发的凭据明文形状：cdsu_ / cdsp_ / cdsg_ / cdsmon_ / ct_ 加足够长的随机段。 */
const CDS_CREDENTIAL_VALUE = /\b(cds(?:[upg]|mon)_[A-Za-z0-9_.~+/=-]{12,}|ct_[A-Za-z0-9_.~+/=-]{12,})/g;
const MAX_HEADER_VALUE = 300;
const MAX_BODY_PREVIEW_BYTES = 8 * 1024;
const MAX_ERROR_MESSAGE = 1200;
const MAX_REDACT_DEPTH = 8;
const OMITTED_BINARY_BODY_PREVIEW = '[cds http log omitted binary body]';
const API_BRANCH_DEPLOY_PATH = /^(?:\/_cds)?\/api\/branches\/[^/]+\/deploy(?:\/[^/]+)?$/;
const API_BRANCH_CONTAINER_OP_PATH = /^(?:\/_cds)?\/api\/branches\/[^/]+\/(stop|restart|pull|container-logs|container-exec|container-env|logs)$/;

export function parseHttpLogLayer(value: unknown): HttpLogRecord['layer'] | undefined {
  return typeof value === 'string' && (HTTP_LOG_LAYERS as readonly string[]).includes(value)
    ? value as HttpLogRecord['layer']
    : undefined;
}

export function parseHttpRequestKindValue(value: unknown): HttpRequestKind | undefined {
  return typeof value === 'string' && (HTTP_REQUEST_KINDS as readonly string[]).includes(value)
    ? value as HttpRequestKind
    : undefined;
}

export function classifyHttpRequestKind(input: {
  layer?: HttpLogRecord['layer'];
  method?: string;
  path?: string;
  headers?: Record<string, unknown> | IncomingHttpHeaders;
}): HttpRequestKind {
  const method = (input.method || 'GET').toUpperCase();
  const pathValue = (input.path || '').split('?')[0] || '/';
  const headers = input.headers || {};
  const accept = String((headers as Record<string, unknown>).accept || '').toLowerCase();

  if (String((headers as Record<string, unknown>)['x-cds-poll'] || '').toLowerCase() === 'true') return 'polling';
  if (API_BRANCH_DEPLOY_PATH.test(pathValue)) return 'deploy';
  if (API_BRANCH_CONTAINER_OP_PATH.test(pathValue)) return 'container-op';
  if (accept.includes('text/event-stream') || pathValue.endsWith('/stream') || pathValue.includes('/stream/')) return 'sse';
  if (pathValue.startsWith('/api/')
    || pathValue.startsWith('/_cds/api/')
    || pathValue.startsWith('/api/branches/')
    || pathValue.startsWith('/api/projects/')
    || pathValue.startsWith('/api/executors/')
    || pathValue.startsWith('/api/cluster/')
    || pathValue.startsWith('/api/github/')
    || pathValue.startsWith('/api/server-events')
    || (input.layer === 'master' && method !== 'GET')) {
    return 'control-plane';
  }
  return 'user-traffic';
}

export function filterActiveHttpRequests(
  requests: ActiveHttpRequestRecord[],
  filter: HttpActiveRequestFilter = {},
): ActiveHttpRequestRecord[] {
  const pathContains = filter.pathContains?.trim().toLowerCase();
  const minAgeMs = Number.isFinite(filter.minAgeMs) ? Math.max(0, Math.floor(filter.minAgeMs || 0)) : 0;
  const rows = requests
    .filter((request) => {
      if (filter.requestId && request.requestId !== filter.requestId) return false;
      if (filter.host && request.host !== filter.host) return false;
      if (filter.layer && request.layer !== filter.layer) return false;
      if (filter.method && request.method.toUpperCase() !== filter.method.toUpperCase()) return false;
      if (filter.branchId && request.branchId !== filter.branchId) return false;
      if (filter.profileId && request.profileId !== filter.profileId) return false;
      if (filter.requestKind && request.requestKind !== filter.requestKind) return false;
      if (pathContains && !request.path.toLowerCase().includes(pathContains)) return false;
      if (minAgeMs > 0 && request.ageMs < minAgeMs) return false;
      return true;
    });
  const limit = Math.max(1, Math.min(filter.limit ?? 200, 5000));
  return rows
    .sort((left, right) => filter.sort === 'started'
      ? new Date(left.startedAt).getTime() - new Date(right.startedAt).getTime()
      : right.ageMs - left.ageMs)
    .slice(0, limit);
}

function normalizeContentType(value: unknown): string {
  if (Array.isArray(value)) return normalizeContentType(value[0]);
  return String(value || '').split(';')[0].trim().toLowerCase();
}

function parseContentLength(value: unknown): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const parsed = Number.parseInt(String(raw || ''), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function isTextualContentType(value: unknown): boolean {
  const type = normalizeContentType(value);
  if (!type) return true;
  if (type.startsWith('text/')) return true;
  if (type === 'application/json') return true;
  if (type.endsWith('+json') || type.endsWith('/json')) return true;
  if (type === 'application/javascript' || type === 'application/x-javascript') return true;
  if (type === 'application/xml' || type.endsWith('+xml')) return true;
  if (type === 'application/x-www-form-urlencoded') return true;
  if (type === 'application/graphql') return true;
  if (type === 'application/graphql-response+json') return true;
  if (type === 'application/problem+json') return true;
  if (type === 'application/x-ndjson') return true;
  return false;
}

export function isBinaryContentType(value: unknown): boolean {
  const type = normalizeContentType(value);
  if (!type) return false;
  if (type.startsWith('image/')) return true;
  if (type.startsWith('audio/')) return true;
  if (type.startsWith('video/')) return true;
  if (type.startsWith('font/')) return true;
  if (type === 'multipart/form-data') return true;
  if (type === 'application/octet-stream') return true;
  if (type === 'application/pdf') return true;
  if (type === 'application/zip') return true;
  if (type === 'application/gzip') return true;
  if (type === 'application/x-gzip') return true;
  if (type === 'application/x-tar') return true;
  if (type === 'application/x-7z-compressed') return true;
  if (type === 'application/x-rar-compressed') return true;
  if (type === 'application/wasm') return true;
  return !isTextualContentType(type);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function coerceDate(value: string | Date | undefined): Date | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function truncateUtf8(value: string, maxBytes: number): string {
  const buf = Buffer.from(value);
  if (buf.length <= maxBytes) return value;
  let text = buf.subarray(0, maxBytes).toString('utf8');
  while (Buffer.byteLength(text, 'utf8') > maxBytes) text = text.slice(0, -1);
  return `${text}\n[cds http log truncated: original ${buf.length} bytes]`;
}

function redactStructuredValue(value: unknown, key = '', depth = 0, seen = new WeakSet<object>()): unknown {
  if (key && BODY_SECRET_KEY.test(key)) return '[redacted]';
  // 值形状兜底：字段名没被上面认出来，但值本身就是一把 CDS 凭据时照样抹掉。
  if (typeof value === 'string' && looksLikeCdsCredential(value)) {
    return redactHostedSitePreviewLog(value.replace(CDS_CREDENTIAL_VALUE, '[redacted]'));
  }
  if (typeof value === 'string') return redactUrlUserinfo(redactHostedSitePreviewLog(value));
  if (value == null || typeof value !== 'object') return value;
  if (depth >= MAX_REDACT_DEPTH) return '[cds http log redaction depth limit]';
  if (seen.has(value)) return '[cds http log circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactStructuredValue(item, '', depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
    out[childKey] = redactStructuredValue(childValue, childKey, depth + 1, seen);
  }
  return out;
}

function redactJsonText(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    return JSON.stringify(redactStructuredValue(JSON.parse(trimmed)));
  } catch {
    return null;
  }
}

/** 这串文本里有没有 CDS 凭据形状的东西。正则带 g，用前必须重置 lastIndex。 */
function looksLikeCdsCredential(value: string): boolean {
  CDS_CREDENTIAL_VALUE.lastIndex = 0;
  return CDS_CREDENTIAL_VALUE.test(value);
}

export function redactBodyText(value: string): string {
  const jsonRedacted = redactJsonText(value);
  if (jsonRedacted != null) return jsonRedacted;

  let out = redactHostedSitePreviewLog(value);
  out = out.replace(
    /(^|[?&\s])([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|session|jwt|credential)[A-Za-z0-9_.-]*=)[^&\s]{1,300}/gi,
    (_match, prefix: string, key: string) => `${prefix}${key}[redacted]`,
  );
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, 'Bearer [redacted]');
  out = out.replace(JSON_SECRET_PAIR, (_match, prefix: string) => `${prefix}"[redacted]"`);
  out = redactUrlUserinfo(out);
  // 非 JSON 正文（表单、纯文本、错误页）同样按值形状兜一道。
  out = out.replace(CDS_CREDENTIAL_VALUE, '[redacted]');
  return out;
}

function sanitizePayload(input: HttpLogRecord['request'] | HttpLogRecord['response'], suppress = false): typeof input {
  const payload = omitHostedSitePreviewBody({ ...input, headers: redactHeaders(input.headers) }, suppress);
  const contentType = payload.headers?.['content-type'];
  if (isBinaryContentType(contentType)) {
    const declaredBytes = parseContentLength(payload.headers?.['content-length']);
    const observedBytes = payload.bodyBytes ?? 0;
    const bodyBytes = declaredBytes != null
      ? Math.max(observedBytes, declaredBytes)
      : payload.bodyBytes;
    return {
      ...payload,
      bodyBytes,
      bodyPreview: bodyBytes ? OMITTED_BINARY_BODY_PREVIEW : undefined,
    };
  }
  const preview = payload.bodyPreview
    ? redactBodyText(truncateUtf8(payload.bodyPreview, MAX_BODY_PREVIEW_BYTES))
    : payload.bodyPreview;
  return {
    ...payload,
    bodyPreview: preview ? truncateUtf8(preview, MAX_BODY_PREVIEW_BYTES) : preview,
  };
}

export function createRequestId(): string {
  return randomUUID().slice(0, 8);
}

export function redactHeaders(headers: IncomingHttpHeaders | Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    if (rawValue == null) continue;
    const key = rawKey.toLowerCase();
    if (HEADER_DENY.test(key) || HEADER_SECRET.test(key)) {
      out[key] = '[redacted]';
      continue;
    }
    const value = Array.isArray(rawValue) ? rawValue.join(', ') : String(rawValue);
    out[key] = truncateUtf8(redactHostedSitePreviewLog(value), MAX_HEADER_VALUE);
  }
  return out;
}

export function bodyPreviewFromUnknown(value: unknown, contentType?: unknown): { bodyPreview?: string; bodyBytes?: number } {
  if (value == null) return {};
  if (Buffer.isBuffer(value)) {
    return {
      bodyPreview: isBinaryContentType(contentType) && value.length > 0 ? OMITTED_BINARY_BODY_PREVIEW : truncateUtf8(redactBodyText(value.toString('utf8').replace(/\0/g, '')), MAX_BODY_PREVIEW_BYTES),
      bodyBytes: value.length,
    };
  }
  if (isBinaryContentType(contentType)) {
    let bodyBytes: number | undefined;
    if (typeof value === 'string') bodyBytes = Buffer.byteLength(value, 'utf8');
    else {
      try { bodyBytes = Buffer.byteLength(JSON.stringify(value), 'utf8'); } catch { bodyBytes = undefined; }
    }
    return { bodyPreview: bodyBytes ? OMITTED_BINARY_BODY_PREVIEW : undefined, bodyBytes };
  }
  let text: string;
  if (typeof value === 'string') text = value;
  else {
    try {
      text = JSON.stringify(redactStructuredValue(value));
    } catch {
      text = String(value);
    }
  }
  const preview = truncateUtf8(text, MAX_BODY_PREVIEW_BYTES);
  return {
    bodyPreview: truncateUtf8(redactBodyText(preview), MAX_BODY_PREVIEW_BYTES),
    bodyBytes: Buffer.byteLength(text, 'utf8'),
  };
}

export function selectRequestBodyForHttpLog(
  captured: { bodyPreview?: string; bodyBytes?: number },
  parsed: { bodyPreview?: string; bodyBytes?: number },
  suppress: boolean,
): { bodyPreview?: string; bodyBytes?: number } {
  if (!suppress) return (captured.bodyBytes || 0) > 0 ? captured : parsed;
  const observedBytes = Math.max(captured.bodyBytes || 0, parsed.bodyBytes || 0);
  return {
    // Suppression is a route policy even if auth rejects before reading bytes.
    bodyPreview: '[cds request body omitted]',
    bodyBytes: observedBytes || undefined,
  };
}

export function createBodyCapture(maxBytes = MAX_BODY_PREVIEW_BYTES, contentType?: unknown): {
  onChunk(chunk: Buffer | string): void;
  snapshot(contentTypeOverride?: unknown): { bodyPreview?: string; bodyBytes: number };
} {
  let bodyBytes = 0;
  let capturedBytes = 0;
  const chunks: Buffer[] = [];
  const shouldCapturePreview = (type?: unknown) => !isBinaryContentType(type ?? contentType);
  return {
    onChunk(chunk) {
      if (Buffer.isBuffer(chunk)) {
        bodyBytes += chunk.length;
        if (shouldCapturePreview() && capturedBytes < maxBytes) {
          const part = chunk.subarray(0, maxBytes - capturedBytes);
          chunks.push(part);
          capturedBytes += part.length;
        }
        return;
      }

      const text = String(chunk);
      bodyBytes += Buffer.byteLength(text, 'utf8');
      if (!shouldCapturePreview()) return;
      if (capturedBytes >= maxBytes) return;

      // Do not Buffer.from() the full response string. Some JSON endpoints
      // return large strings in a single res.end(); copying the whole body
      // just to keep an 8KB preview can spike the master heap under polling.
      let part = Buffer.from(text.slice(0, maxBytes - capturedBytes), 'utf8');
      while (capturedBytes + part.length > maxBytes) {
        part = part.subarray(0, maxBytes - capturedBytes);
      }
      chunks.push(part);
      capturedBytes += part.length;
    },
    snapshot(contentTypeOverride?: unknown) {
      if (isBinaryContentType(contentTypeOverride ?? contentType)) {
        return {
          bodyPreview: bodyBytes > 0 ? OMITTED_BINARY_BODY_PREVIEW : undefined,
          bodyBytes,
        };
      }
      const preview = redactBodyText(Buffer.concat(chunks).toString('utf8').replace(/\0/g, ''));
      return {
        bodyPreview: preview ? truncateUtf8(preview, maxBytes) : undefined,
        bodyBytes,
      };
    },
  };
}

export class HttpLogStore {
  private client: MongoClient | null = null;
  private collection: Collection<HttpLogRecord> | null = null;
  /** 索引是否已建全；false 时由 scheduleIndexRetry 排程重试（不重连） */
  private indexesReady = false;
  private indexRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private indexRetryAttempt = 0;
  private indexGeneration = 0;
  private chain: Promise<void> = Promise.resolve();
  private activeRequests = new Map<string, Omit<ActiveHttpRequestRecord, 'ageMs'>>();
  private writesSincePrune = 0;
  private lastPruneAt = 0;
  // 写放大治理(2026-07-21 性能事故):成功的 GET 读请求按 1:N 采样;写链加
  // 有界背压——Mongo 变慢时积压无界增长会拖垮内存/GC,超限丢弃非错误记录。
  private readSampleCounter = 0;
  private pendingWrites = 0;
  private droppedWrites = 0;
  private lastDropWarnAt = 0;
  private static readonly READ_SAMPLE_RATE = 10;
  private static readonly MAX_PENDING_WRITES = 500;
  // 仅转发器启用。首次连上前也按原规则采样和脱敏，不保留原始请求。
  private startup?: {
    docs: HttpLogRecord[];
    bytes: number;
    dropped: number;
    retry?: NodeJS.Timeout;
    opening?: MongoClient;
    closing: boolean;
  };
  private readonly databaseName: string;
  private readonly collectionName: string;
  private readonly retentionDays: number;
  private readonly maxDocuments: number;
  private readonly connectTimeoutMs: number;

  readonly speedStore = new MongoSpeedStore(() => this.collection ? this.client?.db(this.databaseName) : undefined);
  readonly speed = new SpeedRecorder(this.speedStore);

  constructor(private readonly opts: HttpLogStoreOptions) {
    this.databaseName = opts.databaseName || 'cds_state_db';
    this.collectionName = opts.collectionName || DEFAULT_COLLECTION;
    this.retentionDays = Math.max(1, opts.retentionDays ?? DEFAULT_RETENTION_DAYS);
    this.maxDocuments = Math.max(1000, opts.maxDocuments ?? DEFAULT_MAX_DOCUMENTS);
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 5000;
  }

  /** 日志库断开不能阻塞预览。只有首次连接失败时才重连，已连接后的恢复由驱动负责。 */
  startInBackground(): void {
    if (this.startup || this.client) return;
    const state: NonNullable<HttpLogStore['startup']> = { docs: [], bytes: 0, dropped: 0, closing: false };
    this.startup = state;
    const started = Date.now();
    let delay = 1000;
    const connect = () => {
      if (state.closing) return;
      void this.init().then(() => {
        if (state.closing) return;
        console.info(`[http-log] startup complete after ${Date.now() - started}ms, dropped=${state.dropped}`);
      }, () => {
        if (state.closing) return;
        // 只输出计数与等待时间，连接错误中可能含有配置内容。
        console.warn(`[http-log] connection unavailable, retry in ${delay}ms, buffered=${state.docs.length}, dropped=${state.dropped}`);
        state.retry = setTimeout(connect, delay);
        state.retry.unref();
        delay = Math.min(delay * 2, 30_000);
      });
    };
    connect();
  }

  async init(): Promise<void> {
    // 已连上但索引没建全（上次被 IndexOptionsConflict 之类挡住）→ 再试一次索引，
    // 不重连。否则「连上了但索引永远缺」会一直缺下去（Codex 九轮 P2）。
    if (this.client) {
      if (!this.indexesReady && this.collection) await this.tryEnsureIndexes(this.collection);
      return;
    }
    // 失败必须复位（Codex PR #1275 七轮 P2 同族）：先赋值再连，一旦 connect 抛错，
    // client 已挂在实例上而 collection 为空 —— init() 之后被 `if (this.client) return`
    // 永久短路，record() 又只在有 collection 时才写，于是这个日志库**静默死掉**。
    const client = new MongoClient(this.opts.uri, {
      serverSelectionTimeoutMS: this.connectTimeoutMs,
      connectTimeoutMS: this.connectTimeoutMs,
    });
    const state = this.startup;
    if (state) state.opening = client;
    let collection: Collection<HttpLogRecord>;
    try {
      await client.connect();
      if (state?.closing) return; // close() 已接管这条尚未就绪的连接
      collection = client.db(this.databaseName).collection<HttpLogRecord>(this.collectionName);
    } catch (err) {
      if (state?.closing) return;
      await client.close().catch(() => undefined);
      this.client = null;
      this.collection = null;
      throw err;
    } finally {
      if (state) state.opening = undefined;
    }
    // 连上就算可用：**索引失败不许把一个连得上的库判死**（Codex 九轮 P2）。
    // 典型场景是运维改了保留天数 —— 同名 ttl_ts 索引的 expireAfterSeconds 变了，
    // Mongo 报 IndexOptionsConflict。那是配置变更的正常后果，不是故障；若沿用
    // 「建索引失败即整体失败」，这个日志库会在改配置那天起静默死掉，而排障恰恰靠它。
    this.client = client;
    this.collection = collection;
    // 在首次可写时按原顺序放入同一条写链。索引构建不会拖住新旧请求日志。
    if (state) {
      for (const doc of state.docs) this.enqueue(doc);
      state.docs.length = 0;
      state.bytes = 0;
    }
    await this.tryEnsureIndexes(collection);
  }

  /**
   * 建索引，失败只告警不致命，并**自行排程重试**（Codex PR #1275 十轮 P2）。
   *
   * 只靠「下次 init() 会重试」是空头支票：index.ts / forwarder-main.ts 都只在启动时
   * 调一次 init()，进程活着期间不会再有第二次。于是索引失败后 indexesReady 永远是
   * false —— 尤其 TTL 对账已经 drop 掉旧索引、重建又失败时，**保留期在重启前一直
   * 是失效的**（日志无限增长，正是 2026-07-27 那类事故的燃料）。所以这里自己排一个
   * 退避重试，直到建成为止。
   *
   * 定时器 unref：这是服务起来之后的后台维护，不该仅凭它把进程钉在事件循环里
   *（与启动期那个**刻意不 unref** 的退避定时器相反 —— 那时没有别的 handle 撑着）。
   */
  private async tryEnsureIndexes(collection: Collection<HttpLogRecord>): Promise<void> {
    const generation = this.indexGeneration;
    try {
      await this.ensureIndexes(collection);
      if (generation !== this.indexGeneration) return;
      this.indexesReady = true;
      this.indexRetryAttempt = 0;
    } catch (err) {
      if (generation !== this.indexGeneration) return;
      this.indexesReady = false;
      const delayMs = this.scheduleIndexRetry(collection);
      console.warn(
        `[http-log-store] 索引建立失败（库仍可写，${Math.round(delayMs / 1000)}s 后自动重试）: `
        + `${(err as Error)?.message || err}`,
      );
    }
  }

  /** 排一次索引重试（指数退避，30 分钟封顶）；返回本次的等待毫秒数。 */
  private scheduleIndexRetry(collection: Collection<HttpLogRecord>): number {
    this.indexRetryAttempt += 1;
    const delayMs = Math.min(30 * 60_000, 30_000 * 2 ** (this.indexRetryAttempt - 1));
    if (this.indexRetryTimer) clearTimeout(this.indexRetryTimer);
    const timer = setTimeout(() => {
      this.indexRetryTimer = null;
      if (this.collection) void this.tryEnsureIndexes(this.collection);
    }, delayMs);
    timer.unref?.();
    this.indexRetryTimer = timer;
    return delayMs;
  }

  private async ensureIndexes(collection: Collection<HttpLogRecord>): Promise<void> {
    // 逐条对账而非 Promise.all 直挂：一条索引冲突不该掩盖其余索引的结果，
    // 同名不同选项（改保留天数后的 ttl_ts）走 drop 再建（见 mongo-index-reconcile）。
    const results = await Promise.allSettled([
      ensureIndexWithReconcile(collection, { ts: -1 }, { name: 'ts_desc' }),
      ensureIndexWithReconcile(collection, { requestId: 1 }, { name: 'requestId_1' }),
      ensureIndexWithReconcile(collection, { host: 1, ts: -1 }, { name: 'host_ts_desc' }),
      ensureIndexWithReconcile(collection, { status: 1, ts: -1 }, { name: 'status_ts_desc' }),
      ensureIndexWithReconcile(collection, { requestKind: 1, durationMs: -1, ts: -1 }, { name: 'kind_duration_ts_desc' }),
      ensureIndexWithReconcile(collection, { durationMs: -1, ts: -1 }, { name: 'duration_ts_desc' }),
      ensureIndexWithReconcile(collection, { ts: 1 }, { name: 'ttl_ts', expireAfterSeconds: this.retentionDays * 86400 }),
    ]);
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed.length > 0) {
      throw new Error(`${failed.length} 个索引建立失败：${failed.map((f) => (f.reason as Error)?.message || f.reason).join('; ')}`);
    }
  }

  record({ site, ...record }: Omit<HttpLogRecord, '_id' | 'ts'> & { ts?: Date | string; site?: string }): void {
    this.speed.observe({ ...record, site });
    if (!this.collection && !this.startup) return;
    if (!this.shouldPersist(record)) return;
    const queue = !this.collection ? this.startup : undefined;
    const error = record.status >= 400;
    if (queue && queue.docs.length >= (error ? 256 : 192)) {
      if (++queue.dropped === 1) console.warn('[http-log] startup buffer limit reached');
      return;
    }
    const doc: HttpLogRecord = {
      ...record,
      path: redactHostedSitePreviewLog(record.path),
      upstream: record.upstream ? redactHostedSitePreviewLog(record.upstream) : record.upstream,
      requestKind: record.requestKind || classifyHttpRequestKind({
        layer: record.layer,
        method: record.method,
        path: record.path,
        headers: record.request?.headers,
      }),
      _id: `${record.requestId}:${Date.now()}:${Math.random().toString(16).slice(2)}`,
      ts: record.ts ? new Date(record.ts) : new Date(),
      request: sanitizePayload(record.request, isHostedSitePreviewRequest(record.path)),
      response: sanitizePayload(record.response, isHostedSitePreviewRequest(record.path)),
      error: record.error
        ? {
          code: record.error.code,
          message: record.error.message ? (isHostedSitePreviewRequest(record.path) ? '[preview upstream error omitted]' : truncateUtf8(redactHostedSitePreviewLog(record.error.message), MAX_ERROR_MESSAGE)) : undefined,
        }
        : undefined,
    };
    if (queue) {
      // 冷启动最多暂存 256 条、2 MiB。保留四分之一容量给故障，避免断库拖垮转发器。
      const size = Buffer.byteLength(JSON.stringify(doc));
      if (queue.bytes + size > (error ? 2048 : 1536) * 1024) {
        if (++queue.dropped === 1) console.warn('[http-log] startup buffer limit reached');
        return;
      }
      queue.docs.push(doc);
      queue.bytes += size;
      return;
    }
    this.enqueue(doc);
  }

  private enqueue(doc: HttpLogRecord): void {
    // 有界背压:写链是串行 promise,Mongo 慢时积压会无界增长(内存 + GC 压力,
    // 又反过来加剧事件循环卡顿)。超限时丢弃非错误记录(4xx/5xx 永远保留),
    // 观测日志丢样本可接受,拖垮服务不可接受。
    if (this.pendingWrites >= HttpLogStore.MAX_PENDING_WRITES && doc.status < 400) {
      this.droppedWrites += 1;
      const now = Date.now();
      if (now - this.lastDropWarnAt > 60_000) {
        this.lastDropWarnAt = now;
        console.warn(`[http-log] write backlog full (${this.pendingWrites}), dropped ${this.droppedWrites} non-error records so far`);
      }
      return;
    }
    this.pendingWrites += 1;
    this.chain = this.chain
      .catch(() => { /* keep chain alive */ })
      .then(async () => {
        await this.collection!.insertOne(doc);
        this.schedulePrune();
      })
      .catch((err) => {
        // Logging must never break request handling.
        console.warn(`[http-log] write failed: ${(err as Error).message}`);
      })
      .finally(() => {
        this.pendingWrites -= 1;
      });
  }

  beginActive(record: Omit<ActiveHttpRequestRecord, 'id' | 'startedAt' | 'ageMs'> & { startedAt?: Date | string }): string {
    const startedAt = record.startedAt ? new Date(record.startedAt) : new Date();
    const id = `${record.requestId}:${startedAt.getTime()}:${Math.random().toString(16).slice(2)}`;
    this.activeRequests.set(id, {
      ...record,
      path: redactHostedSitePreviewLog(record.path),
      upstream: record.upstream ? redactHostedSitePreviewLog(record.upstream) : record.upstream,
      request: sanitizePayload(record.request, isHostedSitePreviewRequest(record.path)),
      requestKind: record.requestKind || classifyHttpRequestKind({
        layer: record.layer,
        method: record.method,
        path: record.path,
        headers: record.request?.headers,
      }),
      id,
      startedAt,
    });
    return id;
  }

  completeActive(id: string): void {
    if (!id) return;
    this.activeRequests.delete(id);
  }

  findActive(filter: HttpActiveRequestFilter = {}): ActiveHttpRequestRecord[] {
    const now = Date.now();
    const rows = [...this.activeRequests.values()]
      .map((request) => ({
        ...request,
        ageMs: Math.max(0, now - new Date(request.startedAt).getTime()),
      }));
    return filterActiveHttpRequests(rows, filter);
  }

  private shouldPersist(record: Omit<HttpLogRecord, '_id' | 'ts'> & { ts?: Date | string }): boolean {
    if (record.status >= 400) return true;
    const path = (record.path || '').split('?')[0];
    const method = (record.method || 'GET').toUpperCase();
    if (method === 'GET' && (path === '/healthz' || path === '/readyz' || path === '/__forwarder/healthz')) {
      return false;
    }
    if (method === 'GET' && (path === '/api/http-logs' || path === '/api/server-events')) {
      return false;
    }
    // 自检 P95 的原始测量不能再被轮询抽样丢掉：共享的 1:10 计数器会让
    // master/forwarder 交替记录时长期抽不到 master。只保留这个指标端点的
    // 成功样本，其余 GET 仍抽样，写入背压上限仍然生效。
    if (method === 'GET' && record.layer === 'master' && path === '/api/branches') return true;
    // 成功的 GET 读请求(轮询/控制面读取/静态资源)按 1:10 采样(2026-07-21 写放大
    // 治理):dashboard 每 10s 一轮 × 多端点 × forwarder/master 两层,每请求一条
    // Mongo 文档的全量落库既是写放大也是背压源。语义敏感的记录全保留:所有
    // 非 GET(变更)、所有 ≥400(上面已 return true)、SSE / 部署 / 容器操作。
    // 在途请求注册表(beginActive)不采样,Activity 面板的实时视图不受影响。
    if (method === 'GET') {
      const kind = record.requestKind || classifyHttpRequestKind({
        layer: record.layer,
        method: record.method,
        path: record.path,
        headers: record.request?.headers,
      });
      if (kind === 'polling' || kind === 'control-plane' || kind === 'user-traffic') {
        this.readSampleCounter = (this.readSampleCounter + 1) % HttpLogStore.READ_SAMPLE_RATE;
        return this.readSampleCounter === 0;
      }
    }
    return true;
  }

  private recentCursor(filter: HttpRecentLogFilter) {
    if (!this.collection) return null;
    const query: Record<string, unknown> = {};
    if (filter.requestId) query.requestId = filter.requestId;
    if (filter.host) query.host = filter.host;
    if (filter.layer) query.layer = filter.layer;
    if (filter.minStatus) query.status = { $gte: filter.minStatus };
    if (filter.method) query.method = filter.method.toUpperCase();
    if (filter.branchId) query.branchId = filter.branchId;
    if (filter.profileId) query.profileId = filter.profileId;
    if (filter.requestKind) query.requestKind = filter.requestKind;
    if (typeof filter.minDurationMs === 'number' && Number.isFinite(filter.minDurationMs) && filter.minDurationMs > 0) {
      query.durationMs = { $gte: Math.floor(filter.minDurationMs) };
    }
    const pathContains = filter.pathContains?.trim();
    if (pathContains) {
      query.path = { $regex: escapeRegExp(pathContains.slice(0, 200)), $options: 'i' };
    }
    const since = coerceDate(filter.since);
    const until = coerceDate(filter.until);
    if (since || until) {
      query.ts = {
        ...(since ? { $gte: since } : {}),
        ...(until ? { $lte: until } : {}),
      };
    }
    const limit = Math.max(1, Math.min(filter.limit ?? 200, 5000));
    const sort: Sort = filter.sort === 'duration'
      ? { durationMs: -1 as const, ts: -1 as const }
      : { ts: -1 as const };
    return this.collection.find(query).sort(sort).limit(limit);
  }

  async findRecent(filter: HttpRecentLogFilter = {}): Promise<HttpLogRecord[]> {
    const cursor = this.recentCursor(filter);
    return cursor ? mongoReadMeter.read('http-history', cursor) : [];
  }

  /** Count the same bounded recent window on Mongo. The only values needed
   * outside the database are individual finite GET /api/branches durations.
   * Do not round, bin or approximate the P95 tail. */
  async masterSelfCheckSummary(since: Date, limit: number): Promise<MasterWindow | null> {
    if (!this.collection) throw new Error('HTTP 日志库尚未连接，巡检暂时无法读取');
    // Test adapters and legacy stores may only implement the projection read.
    if (typeof this.collection.aggregate !== 'function') return null;
    const count = Math.max(1, Math.min(Number.isFinite(limit) ? Math.trunc(limit) : 5000, 5000));
    const status = { $convert: {
      input: { $cond: [{ $eq: [{ $type: '$status' }, 'string'] }, { $trim: { input: '$status' } }, '$status'] },
      to: 'double', onError: null, onNull: null,
    } };
    // $indexOfBytes rejects non-string values. Missing legacy paths must
    // not drop the other rows from the request/error totals.
    const path = { $cond: [{ $eq: [{ $type: '$path' }, 'string'] }, '$path', ''] };
    const pipeline = [
      { $match: { layer: 'master', ts: { $gte: since } } },
      { $sort: { ts: -1 } },
      { $limit: count },
      { $group: {
        _id: null,
        requests: { $sum: 1 },
        // Keep numeric comparison semantics for old string-valued status codes.
        serverErrors: { $sum: { $cond: [{ $gte: [status, 500] }, 1, 0] } },
        durations: { $push: { $cond: [{ $and: [
          { $eq: ['$method', 'GET'] }, { $isNumber: '$durationMs' },
          { $or: [{ $eq: ['$path', '/api/branches'] }, { $eq: [{ $indexOfBytes: [path, '/api/branches?'] }, 0] }] },
        ] }, '$durationMs', '$$REMOVE'] } },
      } },
      { $project: { _id: 0, requests: 1, serverErrors: 1, durations: 1 } },
    ];
    const rows = await mongoReadMeter.read('http-self-check',
      this.collection.aggregate<MasterWindow>(pipeline, { allowDiskUse: false, maxTimeMS: 1800 }));
    if (rows.length === 0) return { requests: 0, serverErrors: 0, durations: [] };
    const result = rows[0];
    if (rows.length !== 1 || !Number.isInteger(result.requests) || result.requests < 1 ||
        result.requests > count || !Number.isInteger(result.serverErrors) || result.serverErrors < 0 ||
        result.serverErrors > result.requests || !Array.isArray(result.durations) || result.durations.length > result.requests ||
        result.durations.some(value => typeof value !== 'number')) {
      throw new Error('HTTP 巡检聚合结果不完整');
    }
    return result;
  }

  async findRecentForSelfCheck(filter: HttpRecentLogFilter): Promise<SelfCheckHttpRow[]> {
    const cursor = this.recentCursor(filter);
    if (!cursor) throw new Error('HTTP 日志库尚未连接，巡检暂时无法读取');
    // 与详情共用筛选、排序和上限。只在数据库端挑出巡检需要的字段。
    return mongoReadMeter.read('http-self-check', cursor.project<SelfCheckHttpRow>({
      _id: 0, method: 1, path: 1, status: 1, durationMs: 1,
    }));
  }

  async flush(): Promise<void> {
    await this.chain;
  }

  async close(): Promise<void> {
    // 只排空已接收的写入。旧连接的建索引回调不可继续安排重试或更新新连接的状态。
    this.indexGeneration++;
    const state = this.startup;
    if (state) {
      state.closing = true;
      if (state.retry) clearTimeout(state.retry);
      if (state.opening) await state.opening.close().catch(() => undefined);
      if (state.docs.length) console.warn(`[http-log] stopped before connection, unsaved=${state.docs.length}, dropped=${state.dropped}`);
      this.startup = undefined;
    }
    // 索引重试定时器必须一起收掉：它 unref 过不会钉住进程，但 close 之后
    // collection 已置空，留着只会在下一次 tick 空转。
    if (this.indexRetryTimer) { clearTimeout(this.indexRetryTimer); this.indexRetryTimer = null; }
    try {
      await this.speed.close(!!this.collection);
      await this.flush();
    } finally {
      await this.client?.close();
      this.client = null;
      this.collection = null;
      this.indexesReady = false;
      this.indexRetryAttempt = 0;
    }
  }

  private schedulePrune(): void {
    this.writesSincePrune += 1;
    const now = Date.now();
    if (this.writesSincePrune < 500 && now - this.lastPruneAt < 60_000) return;
    this.writesSincePrune = 0;
    this.lastPruneAt = now;
    void this.pruneByCount();
  }

  private async pruneByCount(): Promise<void> {
    const collection = this.collection;
    if (!collection) return;
    try {
      // 精确计算超额条数。空过滤走内建主键索引，避免每轮把日志正文读进缓存。
      const count = await mongoReadMeter.count('http-prune-count', () =>
        collection.countDocuments({}, { hint: '_id_' }));
      if (collection !== this.collection || count <= this.maxDocuments) return;
      const overflow = count - this.maxDocuments;
      const old = await mongoReadMeter.read('http-prune', collection
        .find({}, { projection: { _id: 1 } })
        .sort({ ts: 1 })
        .limit(overflow));
      if (collection === this.collection && old.length > 0) {
        await collection.deleteMany({ _id: { $in: old.map((doc) => doc._id) } });
      }
    } catch (err) {
      console.warn(`[http-log] prune failed: ${(err as Error).message}`);
    }
  }
}

export function httpLogStoreFromEnv(): HttpLogStore | null {
  if (process.env.CDS_HTTP_LOGS_ENABLED === '0') return null;
  const uri = process.env.CDS_MONGO_URI;
  if (!uri) return null;
  return new HttpLogStore({
    uri,
    databaseName: process.env.CDS_MONGO_DB || 'cds_state_db',
    collectionName: process.env.CDS_HTTP_LOG_COLLECTION || DEFAULT_COLLECTION,
    retentionDays: Number.parseInt(process.env.CDS_HTTP_LOG_RETENTION_DAYS || '', 10) || DEFAULT_RETENTION_DAYS,
    maxDocuments: Number.parseInt(process.env.CDS_HTTP_LOG_MAX_DOCS || '', 10) || DEFAULT_MAX_DOCUMENTS,
  });
}
