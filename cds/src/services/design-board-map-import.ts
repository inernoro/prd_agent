import { createHash, randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { DesignBoardEntry, DesignBoardFrame } from '../shared/design-board.js';
import type { DesignBoardService } from './design-board.js';
import type { DesignActor } from './design-workspace.js';
import { PlanningError, planningText, rejectPlanning } from './engineering-planning-input.js';
import { maskSecrets } from './secret-masker.js';
import type { ServerEventLogSink, ServerEventRecord } from './server-event-log-store.js';

const MAX_IMPORT_HTML_BYTES = 512 * 1024;
const MAX_JSON_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 12_000;
const AUDIT_SOURCE = 'map-webpage-import-audit';
const AUDIT_ACTION = 'design.board.map.response';
const SNAPSHOT_MAX_BYTES = 3072;
const SECRET_LEAK_PATTERN =
  /(?:\bAI_ACCESS_KEY\s*=\s*\S+|\bcds[pu]_[A-Za-z0-9_-]{12,}|\bghp_[A-Za-z0-9]{20,}|\bsk-(?:ant|proj|ak)-[A-Za-z0-9_-]{12,})/i;

export type FieldDiagnosticState =
  | 'missing'
  | 'null'
  | 'empty'
  | 'whitespace'
  | 'wrong-type'
  | 'invalid-format'
  | 'valid';

export interface FieldDiagnosticEntry {
  state: FieldDiagnosticState;
  actualType: string;
  sanitizedLength: number | null;
  normalized: string;
}

export interface MapHostedPageSummary {
  siteId: string;
  title: string;
  description?: string;
  url?: string;
  folder?: string;
  tags?: string[];
  createdAt?: string;
  visibility?: string;
}

export interface MapShareSummary {
  mapOrigin: string;
  title: string;
  description?: string;
  shareType: string;
  mainSiteId?: string;
  sites: Array<{
    siteId: string;
    title: string;
    description?: string;
    folder?: string;
  }>;
}

export interface ImportedMapFrameDraft {
  code: string;
  title: string;
  file: string;
  width: number;
  height: number;
  html: string;
  sourceSiteId?: string;
}

export function createInMemoryMapImportAuditSink(): ServerEventLogSink & { rows: ServerEventRecord[] } {
  const rows: ServerEventRecord[] = [];
  return {
    rows,
    record(rec) {
      rows.push({
        ...rec,
        _id: randomUUID(),
        ts: rec.ts ? new Date(rec.ts) : new Date(),
      });
    },
    async recordImmediate(rec) {
      rows.push({
        ...rec,
        _id: randomUUID(),
        ts: rec.ts ? new Date(rec.ts) : new Date(),
      });
    },
    async findRecent(filter) {
      const filtered = rows.filter(r => {
        if (filter?.projectId && r.projectId !== filter.projectId) return false;
        if (filter?.requestId && r.requestId !== filter.requestId) return false;
        if (filter?.operationId && r.operationId !== filter.operationId) return false;
        if (filter?.source && r.source !== filter.source) return false;
        if (filter?.action && r.action !== filter.action) return false;
        return true;
      });
      return filtered.slice(-(filter?.limit ?? 50)).reverse();
    },
  };
}

function diagnoseStringField(obj: Record<string, unknown> | null | undefined, key: string, pattern?: RegExp): FieldDiagnosticEntry {
  if (!obj || !Object.hasOwn(obj, key) || obj[key] === undefined) {
    return { state: 'missing', actualType: 'undefined', sanitizedLength: null, normalized: 'missing' };
  }
  const val = obj[key];
  if (val === null) {
    return { state: 'null', actualType: 'null', sanitizedLength: null, normalized: 'null' };
  }
  if (typeof val !== 'string') {
    return { state: 'wrong-type', actualType: Array.isArray(val) ? 'array' : typeof val, sanitizedLength: null, normalized: 'rejected-type' };
  }
  if (val.length === 0) {
    return { state: 'empty', actualType: 'string', sanitizedLength: 0, normalized: 'empty-string' };
  }
  if (val.trim().length === 0) {
    return { state: 'whitespace', actualType: 'string', sanitizedLength: val.length, normalized: 'whitespace-only' };
  }
  if (pattern && !pattern.test(val.trim())) {
    return { state: 'invalid-format', actualType: 'string', sanitizedLength: val.trim().length, normalized: 'format-mismatch' };
  }
  return { state: 'valid', actualType: 'string', sanitizedLength: val.trim().length, normalized: 'ok' };
}

function diagnoseArrayField(obj: Record<string, unknown> | null | undefined, key: string): FieldDiagnosticEntry {
  if (!obj || !Object.hasOwn(obj, key) || obj[key] === undefined) {
    return { state: 'missing', actualType: 'undefined', sanitizedLength: null, normalized: 'missing' };
  }
  const val = obj[key];
  if (val === null) {
    return { state: 'null', actualType: 'null', sanitizedLength: null, normalized: 'null' };
  }
  if (!Array.isArray(val)) {
    return { state: 'wrong-type', actualType: typeof val, sanitizedLength: null, normalized: 'rejected-type' };
  }
  return {
    state: val.length === 0 ? 'empty' : 'valid',
    actualType: 'array',
    sanitizedLength: val.length,
    normalized: `array(${val.length})`,
  };
}

function redactDiagnosticText(value: string, secrets: readonly string[]): string {
  let out = value;
  for (const s of secrets) {
    if (s && s.length >= 4) {
      out = out.split(s).join('[redacted]');
    }
  }
  return maskSecrets(out, { mask: true })
    .replace(/\bsk-ak-[A-Za-z0-9_-]+/gi, 'sk-ak-[redacted]')
    .replace(/\/s\/wp\/[A-Za-z0-9_-]+/gi, '/s/wp/[token]')
    .replace(/\/shares\/view\/[A-Za-z0-9_-]+/gi, '/shares/view/[token]')
    .replace(/([?&](?:password|token|key|secret|signature)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b\+?\d[\d ()-]{8,}\d\b/g, '[phone]');
}

function redactTargetUrl(rawUrl: string, secrets: readonly string[]): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    parsed.pathname = parsed.pathname
      .replace(/\/s\/wp\/[^/]+/gi, '/s/wp/[token]')
      .replace(/\/shares\/view\/[^/]+/gi, '/shares/view/[token]');
    for (const key of [...parsed.searchParams.keys()]) {
      if (/password|token|key|secret|sig/i.test(key)) {
        parsed.searchParams.set(key, '[redacted]');
      }
    }
    return redactDiagnosticText(parsed.toString(), secrets);
  } catch {
    return '[invalid-url]';
  }
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  if (clean.startsWith('::ffff:')) {
    const v4 = clean.slice('::ffff:'.length);
    if (net.isIPv4(v4)) return isPrivateOrReservedIp(v4);
  }
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true;
    if (clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) return true;
    if (clean.startsWith('ff')) return true;
    return false;
  }
  return true;
}

async function assertSafeMapOrigin(rawOrigin: string, allowLocalHttp: boolean): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawOrigin.trim());
  } catch {
    return rejectPlanning(400, 'invalid_map_origin', '请输入有效的 MAP 平台地址（如 https://map.miduo.org）');
  }
  if (url.username || url.password) {
    rejectPlanning(400, 'invalid_map_origin', 'MAP 平台地址中不得包含账号密码');
  }
  const host = url.hostname.toLowerCase();
  const isLocalHost = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  if (url.protocol === 'http:') {
    if (!allowLocalHttp || !isLocalHost) {
      rejectPlanning(400, 'insecure_map_origin', 'MAP 网页托管导入仅支持 HTTPS 地址');
    }
    return new URL(url.origin);
  }
  if (url.protocol !== 'https:') {
    rejectPlanning(400, 'invalid_map_origin', 'MAP 网页托管导入仅支持 HTTPS 地址');
  }
  if (!allowLocalHttp) {
    const literalIp = host.replace(/^\[|\]$/g, '');
    if (net.isIP(literalIp)) {
      if (isPrivateOrReservedIp(literalIp)) {
        rejectPlanning(403, 'blocked_map_origin', '禁止访问内网或保留地址');
      }
    } else {
      try {
        const records = await dns.lookup(host, { all: true });
        if (!records.length || records.some(r => isPrivateOrReservedIp(r.address))) {
          rejectPlanning(403, 'blocked_map_origin', '目标地址解析到了受保护的内网或保留网段，已拦截请求');
        }
      } catch (err) {
        if (err instanceof PlanningError) throw err;
        rejectPlanning(502, 'map_dns_failed', '无法解析目标 MAP 域名，请核对地址是否正确');
      }
    }
  }
  return new URL(url.origin);
}

export function resolveDefaultMapOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [
    env.MAP_PROD_HOST,
    env.MAP_CDS_MAIN_HOST,
    env.CDS_DESIGN_MAP_HANDOFF_BASE,
  ];
  for (const raw of candidates) {
    if (!raw || !raw.trim()) continue;
    const withProto = /^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`;
    try {
      return new URL(withProto).origin;
    } catch {
      /* try next */
    }
  }
  return '';
}

export function parseMapShareInput(
  rawInput: unknown,
  fallbackOrigin?: string,
): { origin: string; token: string } {
  const text = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!text) {
    rejectPlanning(400, 'invalid_map_share', '请输入 MAP 网页托管分享链接（如 https://.../s/wp/xxxx）');
  }
  if (/^https?:\/\//i.test(text)) {
    let parsed: URL;
    try {
      parsed = new URL(text);
    } catch {
      return rejectPlanning(400, 'invalid_map_share', '分享链接格式不正确，请粘贴完整的 /s/wp/<token> 链接');
    }
    const wpMatch =
      parsed.pathname.match(/\/s\/wp\/([A-Za-z0-9_-]{4,120})/) ??
      parsed.pathname.match(/\/api\/web-pages\/shares\/view\/([A-Za-z0-9_-]{4,120})/);
    if (!wpMatch) {
      rejectPlanning(400, 'invalid_map_share', '未能从链接中识别出 MAP 网页托管分享路径（/s/wp/...）');
    }
    return { origin: parsed.origin, token: wpMatch![1] };
  }
  if (/^[A-Za-z0-9_-]{4,120}$/.test(text)) {
    if (!fallbackOrigin) {
      rejectPlanning(400, 'map_origin_required', '仅填写分享口令时请一并提供 MAP 平台地址，或直接粘贴完整的 https://.../s/wp/... 分享链接');
    }
    return { origin: fallbackOrigin, token: text };
  }
  return rejectPlanning(400, 'invalid_map_share', '分享链接格式不正确，请粘贴完整的 https://.../s/wp/... 分享链接');
}

async function readBoundedText(response: Response, maxBytes: number): Promise<{ text: string; bytes: number }> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new PlanningError(413, 'map_html_too_large', `托管网页体积超出画板单画面上限（${Math.round(maxBytes / 1024)} KiB），请精简后再导入`);
  }
  if (!response.body) {
    const text = await response.text();
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > maxBytes) {
      throw new PlanningError(413, 'map_html_too_large', `托管网页体积超出画板单画面上限（${Math.round(maxBytes / 1024)} KiB），请精简后再导入`);
    }
    return { text, bytes };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new PlanningError(413, 'map_html_too_large', `托管网页体积超出画板单画面上限（${Math.round(maxBytes / 1024)} KiB），请精简后再导入`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8');
  return { text, bytes: total };
}

function inferViewportFromHtml(html: string): { width: number; height: number; extractedTitle?: string } {
  const head = html.slice(0, 12_000);
  const titleMatch = head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const extractedTitle = titleMatch?.[1]
    ?.replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  const isMobile =
    /max-width\s*:\s*(?:375|390|414|430)px/i.test(head) ||
    /data-viewport=['"]mobile['"]/i.test(head) ||
    /移动端|手机端|375×|375x/i.test(extractedTitle ?? '');
  return isMobile
    ? { width: 375, height: 812, ...(extractedTitle ? { extractedTitle } : {}) }
    : { width: 1280, height: 840, ...(extractedTitle ? { extractedTitle } : {}) };
}

function slugFileName(title: string, index: number): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return `${ascii || `map-page-${index + 1}`}.html`;
}

export class DesignBoardMapImportService {
  private readonly fallbackSink = createInMemoryMapImportAuditSink();

  constructor(
    private readonly deps: {
      auditSink?: ServerEventLogSink | null;
      allowLocalHttp?: boolean;
      timeoutMs?: number;
      env?: NodeJS.ProcessEnv;
      fetchImpl?: typeof fetch;
    } = {},
  ) {}

  getAuditSink(): ServerEventLogSink {
    return this.deps.auditSink && this.deps.auditSink.recordImmediate && this.deps.auditSink.findRecent
      ? this.deps.auditSink
      : this.fallbackSink;
  }

  private async callMapJson(params: {
    projectId: string;
    businessRequestId: string;
    operation: string;
    attempt: number;
    url: string;
    headers?: Record<string, string>;
    secrets: string[];
    maxBytes?: number;
    diagnose: (envelope: Record<string, unknown> | null, dataObj: Record<string, unknown> | null) => {
      fields: Record<string, FieldDiagnosticEntry>;
      localDecision: string;
      recoveryHint?: string;
    };
  }): Promise<{
    httpStatus: number;
    envelope: Record<string, unknown> | null;
    dataObj: Record<string, unknown> | null;
    upstreamSuccess: boolean | null;
    upstreamCode: string | null;
    upstreamMessage: string | null;
  }> {
    const sink = this.getAuditSink();
    const fetchFn = this.deps.fetchImpl ?? globalThis.fetch;
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const operationId = params.businessRequestId;
    const requestId = `${operationId}:${params.attempt}`;
    const target = redactTargetUrl(params.url, params.secrets);
    const keyFingerprint = params.secrets[0]
      ? createHash('sha256').update(`map-cred:${params.secrets[0]}`).digest('hex').slice(0, 16)
      : null;

    let responseReceived = false;
    let httpStatus: number | null = null;
    let contentType: string | null = null;
    let upstreamRequestId: string | null = null;
    let rawText: string | undefined;
    let rawBytes: number | null = null;
    let parseState = 'not-started';
    let envelope: Record<string, unknown> | null = null;
    let dataObj: Record<string, unknown> | null = null;
    let upstreamSuccess: boolean | null = null;
    let upstreamCode: string | null = null;
    let upstreamMessage: string | null = null;
    let localDecision = 'unknown';
    let recoveryHint = '';
    let fieldDiagnostics: Record<string, FieldDiagnosticEntry> = {};
    let networkError: string | null = null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetchFn(params.url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...(params.headers ?? {}),
        },
        redirect: 'error',
        signal: controller.signal,
      });
      responseReceived = true;
      httpStatus = resp.status;
      contentType = resp.headers.get('content-type')?.split(';')[0]?.trim() || null;
      const reqHeader = resp.headers.get('x-request-id') || resp.headers.get('x-correlation-id');
      upstreamRequestId = reqHeader && /^[A-Za-z0-9_.:-]{1,128}$/.test(reqHeader) ? reqHeader : null;

      const bounded = await readBoundedText(resp, params.maxBytes ?? MAX_JSON_RESPONSE_BYTES);
      rawText = bounded.text;
      rawBytes = bounded.bytes;

      try {
        const parsed = JSON.parse(rawText) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parseState = 'json-object';
          envelope = parsed as Record<string, unknown>;
          upstreamSuccess = typeof envelope.success === 'boolean' ? envelope.success : null;
          const errObj =
            envelope.error && typeof envelope.error === 'object' && !Array.isArray(envelope.error)
              ? (envelope.error as Record<string, unknown>)
              : null;
          upstreamCode =
            typeof errObj?.code === 'string'
              ? errObj.code.slice(0, 80)
              : typeof envelope.code === 'string'
                ? envelope.code.slice(0, 80)
                : null;
          const rawMsg =
            typeof errObj?.message === 'string'
              ? errObj.message
              : typeof envelope.message === 'string'
                ? envelope.message
                : null;
          upstreamMessage = rawMsg ? redactDiagnosticText(rawMsg, params.secrets).slice(0, 300) : null;
          dataObj =
            envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
              ? (envelope.data as Record<string, unknown>)
              : null;
        } else {
          parseState = 'json-non-object';
        }
      } catch {
        parseState = 'json-parse-failed';
      }

      const diag = params.diagnose(envelope, dataObj);
      fieldDiagnostics = diag.fields;
      if (parseState === 'json-parse-failed' || parseState === 'json-non-object') {
        localDecision = 'upstream_unparseable_response';
        recoveryHint = 'MAP 返回了非 JSON 内容，请核对所填 MAP 平台根地址是否正确（不要填纯前端静态页路径）';
      } else if (httpStatus >= 400 || upstreamSuccess === false) {
        localDecision =
          httpStatus === 401 || upstreamCode === 'UNAUTHORIZED' || upstreamCode === 'INVALID_CREDENTIALS'
            ? 'upstream_auth_rejected'
            : httpStatus === 403 || upstreamCode === 'VISIBILITY_DENIED' || upstreamCode === 'SHARE_PASSWORD_REQUIRED'
              ? 'upstream_access_denied'
              : httpStatus === 404 || upstreamCode === 'NOT_FOUND'
                ? 'upstream_not_found'
                : httpStatus === 429 || upstreamCode === 'RATE_LIMITED'
                  ? 'upstream_rate_limited'
                  : 'upstream_business_error';
        recoveryHint = diag.recoveryHint ?? upstreamMessage ?? '请核对分享链接、访问密码或 MAP 智能体密钥权限后重试';
      } else {
        localDecision = diag.localDecision;
        recoveryHint = diag.recoveryHint ?? '';
      }
    } catch (err) {
      if (err instanceof PlanningError && err.code === 'map_html_too_large') {
        parseState = 'body-exceeded-limit';
        localDecision = 'response_too_large';
        networkError = err.message;
        throw err;
      }
      const aborted = controller.signal.aborted || (err instanceof Error && err.name === 'AbortError');
      parseState = responseReceived ? 'body-read-failed' : 'no-response';
      localDecision = aborted ? 'network_timeout' : 'network_unreachable';
      networkError = err instanceof Error ? redactDiagnosticText(err.message, params.secrets).slice(0, 300) : 'network_error';
    } finally {
      clearTimeout(timer);
      const endedAt = new Date().toISOString();
      const durationMs = Math.max(0, Date.now() - startedMs);
      const safeSnapshotObj = {
        upstreamSuccess,
        upstreamCode,
        upstreamMessage,
        fieldDiagnostics,
      };
      const snapshotJson = JSON.stringify(safeSnapshotObj);
      const snapBytes = Buffer.from(snapshotJson, 'utf8');
      const truncated =
        snapBytes.length > SNAPSHOT_MAX_BYTES || (rawBytes !== null && rawBytes > SNAPSHOT_MAX_BYTES);
      const details: Record<string, unknown> = {
        projectId: params.projectId,
        businessRequestId: params.businessRequestId,
        operation: params.operation,
        attempt: params.attempt,
        service: 'map-web-hosting',
        method: 'GET',
        target,
        startedAt,
        endedAt,
        durationMs,
        timeoutMs,
        credentialFingerprint: keyFingerprint,
        responseReceived,
        httpStatus,
        contentType,
        upstreamRequestId,
        upstreamSuccess,
        upstreamCode,
        upstreamMessage,
        originalBytes: rawBytes,
        responseSha256: rawText !== undefined ? createHash('sha256').update(rawText).digest('hex') : null,
        snapshot: snapBytes.subarray(0, SNAPSHOT_MAX_BYTES).toString('utf8'),
        truncated,
        omissionReason: !responseReceived
          ? 'no upstream response received due to network/timeout failure'
          : 'HTML content, tokens, passwords and user documents omitted; status, upstream business code, field states and sha256 retained',
        fieldDiagnostics,
        parseState,
        localDecision,
        recoveryHint: recoveryHint || null,
        error: networkError,
      };
      await sink.recordImmediate!({
        category: 'system',
        severity: localDecision === 'success' ? 'info' : 'warn',
        source: AUDIT_SOURCE,
        action: AUDIT_ACTION,
        message: 'MAP 网页托管导入远端响应审计',
        projectId: params.projectId,
        requestId,
        operationId,
        details,
      });
      const verified = await sink.findRecent!({ projectId: params.projectId, requestId, limit: 1 });
      if (!verified.some(row => row.requestId === requestId && row.projectId === params.projectId)) {
        throw new PlanningError(503, 'map_audit_unavailable', '远端响应审计持久化校验失败，已中止导入操作');
      }
    }

    if (!responseReceived) {
      rejectPlanning(
        502,
        localDecision === 'network_timeout' ? 'map_upstream_timeout' : 'map_upstream_unreachable',
        localDecision === 'network_timeout'
          ? '连接 MAP 网页托管服务超时，请稍后重试'
          : '无法连接目标 MAP 网页托管服务，请检查地址与网络连通性',
      );
    }
    if (parseState !== 'json-object') {
      rejectPlanning(
        502,
        'map_invalid_response',
        recoveryHint || 'MAP 服务返回了无法解析的响应格式，请核对 MAP 平台根地址',
      );
    }
    if ((httpStatus ?? 500) >= 400 || upstreamSuccess === false) {
      const status =
        httpStatus === 401 || httpStatus === 403
          ? 403
          : httpStatus === 404
            ? 404
            : httpStatus === 429
              ? 429
              : 400;
      rejectPlanning(
        status,
        localDecision,
        upstreamMessage || recoveryHint || 'MAP 网页托管拒绝了本次读取请求，请检查分享权限、密码或智能体密钥',
      );
    }
    if (localDecision !== 'success') {
      rejectPlanning(
        502,
        localDecision,
        recoveryHint || 'MAP 网页托管返回的必要字段缺失或格式异常，请查看服务响应审计定位缺口',
      );
    }
    return {
      httpStatus: httpStatus ?? 200,
      envelope,
      dataObj,
      upstreamSuccess,
      upstreamCode,
      upstreamMessage,
    };
  }

  async execute(
    projectId: string,
    actor: DesignActor,
    boardService: DesignBoardService,
    rawBody: unknown,
  ): Promise<Record<string, unknown>> {
    if (!actor?.permissions.includes('read')) {
      rejectPlanning(404, 'design_not_found', '没有可访问的设计项目');
    }
    const body = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
    const action = typeof body.action === 'string' ? body.action.trim() : 'config';
    const allowLocal = Boolean(this.deps.allowLocalHttp ?? process.env.NODE_ENV !== 'production');
    const defaultOrigin = resolveDefaultMapOrigin(this.deps.env);
    const businessRequestId =
      typeof body.requestId === 'string' && body.requestId.trim()
        ? body.requestId.trim().slice(0, 80)
        : randomUUID();

    if (action === 'config') {
      return {
        projectId,
        defaultMapOrigin: defaultOrigin,
      };
    }

    if (action === 'list-pages') {
      const rawOrigin = typeof body.mapOrigin === 'string' && body.mapOrigin.trim() ? body.mapOrigin.trim() : defaultOrigin;
      if (!rawOrigin) {
        rejectPlanning(400, 'map_origin_required', '请填写 MAP 平台地址（例如 https://map.miduo.org）');
      }
      const originUrl = await assertSafeMapOrigin(rawOrigin, allowLocal);
      const rawKey = body.apiKey ?? body.accessKey;
      const apiKey = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!apiKey || !apiKey.startsWith('sk-ak-')) {
        rejectPlanning(400, 'invalid_map_api_key', '请输入以 sk-ak- 开头的 MAP 智能体密钥（需具备 web-pages:read 权限）');
      }
      const keyword = typeof body.keyword === 'string' ? body.keyword.trim().slice(0, 80) : '';
      const targetUrl = new URL('/api/open/web-pages/pages', originUrl);
      targetUrl.searchParams.set('limit', '30');
      if (keyword) targetUrl.searchParams.set('keyword', keyword);

      const res = await this.callMapJson({
        projectId,
        businessRequestId,
        operation: 'list-pages',
        attempt: 1,
        url: targetUrl.toString(),
        headers: { Authorization: `Bearer ${apiKey}` },
        secrets: [apiKey],
        diagnose: (_env, data) => {
          const itemsDiag = diagnoseArrayField(data, 'items');
          const ok = itemsDiag.state === 'valid' || itemsDiag.state === 'empty';
          return {
            fields: { 'data.items': itemsDiag },
            localDecision: ok ? 'success' : 'missing_items_field',
            ...(ok ? {} : { recoveryHint: 'MAP 返回结果缺少 data.items 站点列表字段' }),
          };
        },
      });

      const rawItems = (res.dataObj?.items as unknown[]) ?? [];
      const items: MapHostedPageSummary[] = rawItems
        .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
        .map(r => ({
          siteId: String(r.siteId ?? r.id ?? '').trim(),
          title: String(r.title ?? '未命名托管网页').trim() || '未命名托管网页',
          ...(typeof r.description === 'string' && r.description.trim() ? { description: r.description.trim() } : {}),
          ...(typeof r.url === 'string' && r.url.trim() ? { url: r.url.trim() } : {}),
          ...(typeof r.folder === 'string' && r.folder.trim() ? { folder: r.folder.trim() } : {}),
          ...(Array.isArray(r.tags) ? { tags: r.tags.filter((t): t is string => typeof t === 'string') } : {}),
          ...(typeof r.createdAt === 'string' ? { createdAt: r.createdAt } : {}),
          ...(typeof r.visibility === 'string' ? { visibility: r.visibility } : {}),
        }))
        .filter(item => Boolean(item.siteId));

      return {
        projectId,
        mapOrigin: originUrl.origin,
        total: typeof res.dataObj?.total === 'number' ? res.dataObj.total : items.length,
        items,
      };
    }

    if (action === 'inspect-share') {
      const fallbackOrigin = typeof body.mapOrigin === 'string' && body.mapOrigin.trim() ? body.mapOrigin.trim() : defaultOrigin;
      const { origin, token } = parseMapShareInput(body.shareUrl ?? body.shareToken, fallbackOrigin);
      const originUrl = await assertSafeMapOrigin(origin, allowLocal);
      const password = typeof body.password === 'string' && body.password.trim() ? body.password.trim() : '';
      const viewUrl = new URL(`/api/web-pages/shares/view/${encodeURIComponent(token)}`, originUrl);
      if (password) viewUrl.searchParams.set('password', password);

      const res = await this.callMapJson({
        projectId,
        businessRequestId,
        operation: 'inspect-share',
        attempt: 1,
        url: viewUrl.toString(),
        secrets: [token, ...(password ? [password] : [])],
        diagnose: (_env, data) => {
          const titleDiag = diagnoseStringField(data, 'title');
          const sitesDiag = diagnoseArrayField(data, 'sites');
          const mainDiag = diagnoseStringField(data, 'mainSiteId');
          const hasAnySite = sitesDiag.state === 'valid' || mainDiag.state === 'valid';
          return {
            fields: {
              'data.title': titleDiag,
              'data.sites': sitesDiag,
              'data.mainSiteId': mainDiag,
            },
            localDecision: hasAnySite ? 'success' : 'missing_share_sites',
            ...(hasAnySite ? {} : { recoveryHint: '该分享链接中未包含可导入的 HTML 网页条目' }),
          };
        },
      });

      const data = res.dataObj!;
      const rawSites = Array.isArray(data.sites) ? data.sites : [];
      const sites = rawSites
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
        .map(s => ({
          siteId: String(s.id ?? s.siteId ?? '').trim(),
          title: String(s.title ?? data.title ?? '托管网页').trim() || '托管网页',
          ...(typeof s.description === 'string' && s.description.trim() ? { description: s.description.trim() } : {}),
          ...(typeof s.folder === 'string' && s.folder.trim() ? { folder: s.folder.trim() } : {}),
        }))
        .filter(s => Boolean(s.siteId));
      if (!sites.length && typeof data.mainSiteId === 'string' && data.mainSiteId.trim()) {
        sites.push({
          siteId: data.mainSiteId.trim(),
          title: String(data.title ?? '托管分享网页').trim() || '托管分享网页',
        });
      }

      const summary: MapShareSummary = {
        mapOrigin: originUrl.origin,
        title: String(data.title ?? sites[0]?.title ?? 'MAP 托管分享').trim(),
        ...(typeof data.description === 'string' && data.description.trim() ? { description: data.description.trim() } : {}),
        shareType: typeof data.shareType === 'string' ? data.shareType : 'single',
        ...(typeof data.mainSiteId === 'string' ? { mainSiteId: data.mainSiteId } : {}),
        sites,
      };
      return { projectId, share: summary };
    }

    if (action === 'import-pages' || action === 'import-share') {
      const frames: ImportedMapFrameDraft[] = [];
      let attemptSeq = 0;

      if (action === 'import-pages') {
        const rawOrigin = typeof body.mapOrigin === 'string' && body.mapOrigin.trim() ? body.mapOrigin.trim() : defaultOrigin;
        if (!rawOrigin) rejectPlanning(400, 'map_origin_required', '请填写 MAP 平台地址');
        const originUrl = await assertSafeMapOrigin(rawOrigin, allowLocal);
        const rawKey = body.apiKey ?? body.accessKey;
      const apiKey = typeof rawKey === 'string' ? rawKey.trim() : '';
        if (!apiKey || !apiKey.startsWith('sk-ak-')) {
          rejectPlanning(400, 'invalid_map_api_key', '请输入以 sk-ak- 开头的 MAP 智能体密钥');
        }
        const rawIds = Array.isArray(body.siteIds) ? body.siteIds : [];
        const siteIds = rawIds
          .filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id.trim()))
          .map(id => id.trim());
        if (!siteIds.length || siteIds.length > 8) {
          rejectPlanning(400, 'invalid_site_ids', '请勾选 1 至 8 个要导入画板的 MAP 托管网页');
        }
        const titlesById =
          body.titlesById && typeof body.titlesById === 'object' && !Array.isArray(body.titlesById)
            ? (body.titlesById as Record<string, unknown>)
            : {};

        for (const [idx, siteId] of siteIds.entries()) {
          const contentUrl = new URL(`/api/open/web-pages/pages/${encodeURIComponent(siteId)}/content`, originUrl);
          const res = await this.callMapJson({
            projectId,
            businessRequestId,
            operation: 'import-page-content',
            attempt: ++attemptSeq,
            url: contentUrl.toString(),
            headers: { Authorization: `Bearer ${apiKey}` },
            secrets: [apiKey],
            maxBytes: MAX_IMPORT_HTML_BYTES + 64 * 1024,
            diagnose: (_env, data) => {
              const htmlDiag = diagnoseStringField(data, 'html');
              const ok = htmlDiag.state === 'valid';
              return {
                fields: { 'data.html': htmlDiag },
                localDecision: ok ? 'success' : 'missing_html_content',
                ...(ok ? {} : { recoveryHint: '该托管网页未返回有效 HTML 源码（可能为 PDF 或视频包装站）' }),
              };
            },
          });
          const html = String(res.dataObj!.html);
          if (Buffer.byteLength(html, 'utf8') > MAX_IMPORT_HTML_BYTES) {
            rejectPlanning(413, 'map_html_too_large', `站点 ${siteId} 的 HTML 体积超过 512 KiB 上限，请精简后再导入`);
          }
          if (SECRET_LEAK_PATTERN.test(html)) {
            rejectPlanning(422, 'board_secret_detected', '托管网页源码中检测到疑似敏感密钥，已阻止写入画板');
          }
          const inferred = inferViewportFromHtml(html);
          const preferredTitle =
            typeof titlesById[siteId] === 'string' && String(titlesById[siteId]).trim()
              ? planningText(titlesById[siteId], '画面标题', 140)
              : inferred.extractedTitle || `MAP 托管页 ${idx + 1}`;
          frames.push({
            code: `M${idx + 1}`,
            title: preferredTitle,
            file: slugFileName(preferredTitle, idx),
            width: inferred.width,
            height: inferred.height,
            html,
            sourceSiteId: siteId,
          });
        }
      } else {
        const fallbackOrigin = typeof body.mapOrigin === 'string' && body.mapOrigin.trim() ? body.mapOrigin.trim() : defaultOrigin;
        const { origin, token } = parseMapShareInput(body.shareUrl ?? body.shareToken, fallbackOrigin);
        const originUrl = await assertSafeMapOrigin(origin, allowLocal);
        const password = typeof body.password === 'string' && body.password.trim() ? body.password.trim() : '';

        let targets: Array<{ siteId?: string; title?: string }> = [];
        if (Array.isArray(body.siteIds) && body.siteIds.length > 0) {
          targets = body.siteIds
            .filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id.trim()))
            .slice(0, 8)
            .map(siteId => ({ siteId: siteId.trim() }));
        } else {
          const viewUrl = new URL(`/api/web-pages/shares/view/${encodeURIComponent(token)}`, originUrl);
          if (password) viewUrl.searchParams.set('password', password);
          const shareMeta = await this.callMapJson({
            projectId,
            businessRequestId,
            operation: 'inspect-share-before-import',
            attempt: ++attemptSeq,
            url: viewUrl.toString(),
            secrets: [token, ...(password ? [password] : [])],
            diagnose: (_env, data) => {
              const sitesDiag = diagnoseArrayField(data, 'sites');
              const mainDiag = diagnoseStringField(data, 'mainSiteId');
              const ok = sitesDiag.state === 'valid' || mainDiag.state === 'valid';
              return {
                fields: { 'data.sites': sitesDiag, 'data.mainSiteId': mainDiag },
                localDecision: ok ? 'success' : 'missing_share_sites',
                ...(ok ? {} : { recoveryHint: '分享链接中未找到可导入的 HTML 网页' }),
              };
            },
          });
          const rawSites = Array.isArray(shareMeta.dataObj?.sites) ? shareMeta.dataObj!.sites : [];
          targets = rawSites
            .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
            .slice(0, 8)
            .map(s => ({
              siteId: typeof (s.id ?? s.siteId) === 'string' ? String(s.id ?? s.siteId).trim() : undefined,
              title: typeof s.title === 'string' ? s.title.trim() : undefined,
            }))
            .filter(t => Boolean(t.siteId));
          if (!targets.length) {
            targets = [{
              siteId: typeof shareMeta.dataObj?.mainSiteId === 'string' ? shareMeta.dataObj.mainSiteId : undefined,
              title: typeof shareMeta.dataObj?.title === 'string' ? shareMeta.dataObj.title : undefined,
            }];
          }
        }

        for (const [idx, item] of targets.entries()) {
          const contentUrl = new URL(`/api/web-pages/shares/view/${encodeURIComponent(token)}/content`, originUrl);
          if (item.siteId) contentUrl.searchParams.set('siteId', item.siteId);
          if (password) contentUrl.searchParams.set('password', password);
          const res = await this.callMapJson({
            projectId,
            businessRequestId,
            operation: 'import-share-content',
            attempt: ++attemptSeq,
            url: contentUrl.toString(),
            secrets: [token, ...(password ? [password] : [])],
            maxBytes: MAX_IMPORT_HTML_BYTES + 64 * 1024,
            diagnose: (_env, data) => {
              const htmlDiag = diagnoseStringField(data, 'html');
              const titleDiag = diagnoseStringField(data, 'title');
              const ok = htmlDiag.state === 'valid';
              return {
                fields: { 'data.html': htmlDiag, 'data.title': titleDiag },
                localDecision: ok ? 'success' : 'missing_html_content',
                ...(ok ? {} : { recoveryHint: '该分享网页不支持导出 HTML 正文（可能为 PDF/视频包装站）' }),
              };
            },
          });
          const html = String(res.dataObj!.html);
          if (Buffer.byteLength(html, 'utf8') > MAX_IMPORT_HTML_BYTES) {
            rejectPlanning(413, 'map_html_too_large', '分享网页 HTML 体积超过 512 KiB 上限，请精简后再导入');
          }
          if (SECRET_LEAK_PATTERN.test(html)) {
            rejectPlanning(422, 'board_secret_detected', '分享网页源码中检测到疑似敏感密钥，已阻止写入画板');
          }
          const inferred = inferViewportFromHtml(html);
          const serverTitle = typeof res.dataObj?.title === 'string' ? res.dataObj.title.trim() : '';
          const finalTitle = (item.title || serverTitle || inferred.extractedTitle || `MAP 分享页 ${idx + 1}`).slice(0, 140);
          frames.push({
            code: `M${idx + 1}`,
            title: finalTitle,
            file: slugFileName(finalTitle, idx),
            width: inferred.width,
            height: inferred.height,
            html,
            ...(item.siteId ? { sourceSiteId: item.siteId } : {}),
          });
        }
      }

      let updatedBoard: DesignBoardEntry | undefined;
      if (typeof body.boardId === 'string' && body.boardId.trim()) {
        const currentBoard = await boardService.get(projectId, actor, body.boardId);
        const existingCodes = new Set(currentBoard.frames.map(f => f.code.toLowerCase()));
        let latest = currentBoard;
        for (const frame of frames) {
          let code = frame.code;
          let seq = 1;
          while (existingCodes.has(code.toLowerCase())) {
            seq += 1;
            code = `M${currentBoard.frames.length + seq}`;
          }
          existingCodes.add(code.toLowerCase());
          const saved = await boardService.upsertFrame(projectId, actor, latest.id, {
            code,
            title: frame.title,
            file: frame.file,
            width: frame.width,
            height: frame.height,
            html: frame.html,
          });
          latest = saved.board;
        }
        updatedBoard = latest;
      }

      return {
        projectId,
        importedCount: frames.length,
        frames,
        ...(updatedBoard ? { board: updatedBoard } : {}),
      };
    }

    return rejectPlanning(400, 'invalid_map_import_action', '未知的 MAP 网页托管导入操作');
  }
}
