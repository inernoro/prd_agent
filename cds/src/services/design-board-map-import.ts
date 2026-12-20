import { createHash, randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { DesignBoardEntry } from '../shared/design-board.js';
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
const RAW_BODY_PREVIEW_MAX_BYTES = 512;
const RECEIPT_CACHE_TTL_MS = 5 * 60_000;
const RECEIPT_CACHE_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const RECEIPT_CACHE_MAX_PER_ACTOR = 4;
const RECEIPT_CACHE_MAX_ENTRIES = 32;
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
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/\b(?:Set-Cookie|Cookie)\s*:\s*[^\r\n;]+/gi, 'Cookie: [redacted]')
    .replace(/\bsk-ak-[A-Za-z0-9_-]+/gi, 'sk-ak-[redacted]')
    .replace(/\/s\/wp\/[A-Za-z0-9_-]+/gi, '/s/wp/[token]')
    .replace(/\/shares\/view\/[A-Za-z0-9_-]+/gi, '/shares/view/[token]')
    .replace(/([?&](?:password|token|key|secret|signature)=)[^&\s"'<>]+/gi, '$1[redacted]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b\+?\d[\d ()-]{8,}\d\b/g, '[phone]');
}

function buildSanitizedRawBodyPreview(
  rawText: string | undefined,
  secrets: readonly string[],
): { preview: string | null; previewTruncated: boolean } {
  if (rawText === undefined) return { preview: null, previewTruncated: false };
  const sanitized = redactDiagnosticText(rawText, secrets)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const buf = Buffer.from(sanitized, 'utf8');
  if (buf.length <= RAW_BODY_PREVIEW_MAX_BYTES) {
    return { preview: sanitized, previewTruncated: false };
  }
  return {
    preview: buf.subarray(0, RAW_BODY_PREVIEW_MAX_BYTES).toString('utf8').replace(/\uFFFD+$/, ''),
    previewTruncated: true,
  };
}

function validateExplicitSiteIds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8) {
    rejectPlanning(400, 'invalid_site_ids', '请勾选 1 至 8 个要导入画板的 MAP 托管网页');
  }
  const siteIds: string[] = [];
  for (const item of raw as unknown[]) {
    const trimmed = typeof item === 'string' ? item.trim() : '';
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(trimmed)) {
      rejectPlanning(400, 'invalid_site_ids', '所选 MAP 托管网页标识格式无效，未导入任何画面');
    }
    siteIds.push(trimmed);
  }
  return siteIds;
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

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6To16Bytes(rawIp: string): Uint8Array | null {
  const ip = rawIp.split('%')[0]!.trim().toLowerCase();
  if (!net.isIPv6(ip)) return null;
  let normalized = ip;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
    const tailV4 = normalized.slice(lastColon + 1);
    if (!net.isIPv4(tailV4)) return null;
    const [o0, o1, o2, o3] = tailV4.split('.').map(Number);
    const hi = ((o0! << 8) | o1!).toString(16);
    const lo = ((o2! << 8) | o3!).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const fillCount = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (fillCount < 0) return null;
  const groups = halves.length === 2 ? [...left, ...Array(fillCount).fill('0'), ...right] : left;
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const val = Number.parseInt(groups[i]!, 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null;
    bytes[i * 2] = (val >> 8) & 0xff;
    bytes[i * 2 + 1] = val & 0xff;
  }
  return bytes;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIPv4(clean)) {
    const [a, b, c, d] = clean.split('.').map(Number);
    return isPrivateOrReservedIpv4Octets(a!, b!, c!, d!);
  }
  const v6 = parseIpv6To16Bytes(clean);
  if (v6) {
    const isAllZeroPrefix10 = v6.subarray(0, 10).every(b => b === 0);
    // Unspecified ::/128 and Loopback ::1/128
    if (isAllZeroPrefix10 && v6[10] === 0 && v6[11] === 0 && v6[12] === 0 && v6[13] === 0 && v6[14] === 0 && (v6[15] === 0 || v6[15] === 1)) {
      return true;
    }
    // IPv4-mapped ::ffff:0:0/96 (both dotted ::ffff:127.0.0.1 and hex ::ffff:7f00:1) & IPv4-compatible ::/96
    if (isAllZeroPrefix10 && ((v6[10] === 0xff && v6[11] === 0xff) || (v6[10] === 0 && v6[11] === 0))) {
      return isPrivateOrReservedIpv4Octets(v6[12]!, v6[13]!, v6[14]!, v6[15]!);
    }
    // NAT64 local-use translation prefix 64:ff9b:1::/48 (RFC 8215) is always private/local
    if (v6[0] === 0x00 && v6[1] === 0x64 && v6[2] === 0xff && v6[3] === 0x9b && v6[4] === 0x00 && v6[5] === 0x01) {
      return true;
    }
    // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052) embeds IPv4 in the final 32 bits
    if (
      v6[0] === 0x00 &&
      v6[1] === 0x64 &&
      v6[2] === 0xff &&
      v6[3] === 0x9b &&
      v6.subarray(4, 12).every(b => b === 0)
    ) {
      return isPrivateOrReservedIpv4Octets(v6[12]!, v6[13]!, v6[14]!, v6[15]!);
    }
    // 6to4 2002::/16 embeds IPv4 in bytes 2..5
    if (v6[0] === 0x20 && v6[1] === 0x02) {
      return isPrivateOrReservedIpv4Octets(v6[2]!, v6[3]!, v6[4]!, v6[5]!);
    }
    // Discard 100::/64
    if (v6[0] === 0x01 && v6[1] === 0x00 && v6.subarray(2, 8).every(b => b === 0)) return true;
    // Documentation 2001:db8::/32
    if (v6[0] === 0x20 && v6[1] === 0x01 && v6[2] === 0x0d && v6[3] === 0xb8) return true;
    // Unique-local fc00::/7
    if ((v6[0]! & 0xfe) === 0xfc) return true;
    // Link-local fe80::/10
    if (v6[0] === 0xfe && (v6[1]! & 0xc0) === 0x80) return true;
    // Multicast ff00::/8
    if (v6[0] === 0xff) return true;
    return false;
  }
  return true;
}

interface PinnedMapTarget {
  originUrl: URL;
  pinnedAddress?: { address: string; family: 4 | 6 };
}

async function assertSafeMapOrigin(rawOrigin: string, allowLocalHttp: boolean): Promise<PinnedMapTarget> {
  let url: URL;
  try {
    url = new URL(rawOrigin.trim());
  } catch {
    return rejectPlanning(400, 'invalid_map_origin', '请输入有效的 MAP 平台地址（如 https://map.example.com）');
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
    return {
      originUrl: new URL(url.origin),
      pinnedAddress: host.includes(':')
        ? { address: '::1', family: 6 }
        : { address: '127.0.0.1', family: 4 },
    };
  }
  if (url.protocol !== 'https:') {
    rejectPlanning(400, 'invalid_map_origin', 'MAP 网页托管导入仅支持 HTTPS 地址');
  }
  let pinnedAddress: { address: string; family: 4 | 6 } | undefined;
  const literalIp = host.replace(/^\[|\]$/g, '');
  const ipVer = net.isIP(literalIp);
  if (allowLocalHttp && isLocalHost) {
    pinnedAddress = host.includes(':')
      ? { address: '::1', family: 6 }
      : { address: '127.0.0.1', family: 4 };
  } else if (ipVer === 4 || ipVer === 6) {
    if (isPrivateOrReservedIp(literalIp)) {
      rejectPlanning(403, 'blocked_map_origin', '禁止访问内网或保留地址');
    }
    pinnedAddress = { address: literalIp, family: ipVer };
  } else {
    try {
      const records = await dns.lookup(host, { all: true });
      if (!records.length || records.some(r => isPrivateOrReservedIp(r.address))) {
        rejectPlanning(403, 'blocked_map_origin', '目标地址解析到了受保护的内网或保留网段，已拦截请求');
      }
      const chosen = records[0]!;
      pinnedAddress = {
        address: chosen.address,
        family: chosen.family === 6 ? 6 : 4,
      };
    } catch (err) {
      if (err instanceof PlanningError) throw err;
      rejectPlanning(502, 'map_dns_failed', '无法解析目标 MAP 域名，请核对地址是否正确');
    }
  }
  return { originUrl: new URL(url.origin), pinnedAddress };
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

function requestPinnedGet(params: {
  url: string;
  headers: Record<string, string>;
  pinnedAddress: { address: string; family: 4 | 6 };
  maxBytes: number;
  signal: AbortSignal;
}): Promise<{
  status: number;
  contentType: string | null;
  upstreamRequestId: string | null;
  text: string;
  bytes: number;
}> {
  const parsed = new URL(params.url);
  const isHttps = parsed.protocol === 'https:';
  const rawHost = parsed.hostname.replace(/^\[|\]$/g, '');
  const servername = isHttps && !net.isIP(rawHost) ? rawHost : undefined;
  const mod = isHttps ? https : http;
  const pinned = params.pinnedAddress;

  return new Promise((resolve, reject) => {
    const req = mod.request(
      parsed,
      {
        method: 'GET',
        headers: params.headers,
        ...(servername ? { servername } : {}),
        lookup: (_hostname, opts, cb) => {
          if (typeof opts === 'object' && opts !== null && 'all' in opts && opts.all) {
            (cb as unknown as (err: NodeJS.ErrnoException | null, addrs: Array<{ address: string; family: number }>) => void)(
              null,
              [{ address: pinned.address, family: pinned.family }],
            );
          } else {
            (cb as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
              null,
              pinned.address,
              pinned.family,
            );
          }
        },
      },
      res => {
        const status = res.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new Error('unexpected_redirect'));
          return;
        }
        const ctHeader = res.headers['content-type'];
        const contentType = (Array.isArray(ctHeader) ? ctHeader[0] : ctHeader)?.split(';')[0]?.trim() || null;
        const rawReqId = res.headers['x-request-id'] ?? res.headers['x-correlation-id'];
        const reqHeader = Array.isArray(rawReqId) ? rawReqId[0] : rawReqId;
        const upstreamRequestId = reqHeader && /^[A-Za-z0-9_.:-]{1,128}$/.test(reqHeader) ? reqHeader : null;

        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > params.maxBytes) {
            req.destroy();
            reject(
              new PlanningError(
                413,
                'map_html_too_large',
                `托管网页体积超出画板单画面上限（${Math.round(params.maxBytes / 1024)} KiB），请精简后再导入`,
              ),
            );
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          resolve({
            status,
            contentType,
            upstreamRequestId,
            text: Buffer.concat(chunks).toString('utf8'),
            bytes: total,
          });
        });
        res.on('error', reject);
      },
    );

    const onAbort = () => {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      req.destroy(abortErr);
      reject(abortErr);
    };
    if (params.signal.aborted) {
      onAbort();
      return;
    }
    params.signal.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => params.signal.removeEventListener('abort', onAbort));
    req.on('error', reject);
    req.end();
  });
}

function injectBaseHrefForHtml(html: string, rawSiteUrl: unknown, originUrl: URL): string {
  if (/<base\b/i.test(html)) return html;
  const candidate = typeof rawSiteUrl === 'string' ? rawSiteUrl.trim() : '';
  if (!candidate) return html;
  let resolved: URL;
  try {
    resolved = new URL(candidate, originUrl);
  } catch {
    return html;
  }
  if (resolved.protocol !== 'https:' && !(resolved.protocol === 'http:' && originUrl.protocol === 'http:')) {
    return html;
  }
  resolved.username = '';
  resolved.password = '';
  resolved.search = '';
  resolved.hash = '';
  const safeHref = resolved.href
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const baseTag = `<base href="${safeHref}">`;
  const headMatch = html.match(/<head\b[^>]*>/i);
  if (headMatch && headMatch.index !== undefined) {
    const insertAt = headMatch.index + headMatch[0].length;
    return `${html.slice(0, insertAt)}${baseTag}${html.slice(insertAt)}`;
  }
  const htmlMatch = html.match(/<html\b[^>]*>/i);
  if (htmlMatch && htmlMatch.index !== undefined) {
    const insertAt = htmlMatch.index + htmlMatch[0].length;
    return `${html.slice(0, insertAt)}<head>${baseTag}</head>${html.slice(insertAt)}`;
  }
  return `<head>${baseTag}</head>${html}`;
}

export class DesignBoardMapImportService {
  private readonly recentReceipts = new Map<
    string,
    {
      actorKey: string;
      createdAt: number;
      bytes: number;
      fingerprint: string;
      response: Record<string, unknown>;
    }
  >();
  private recentReceiptsBytes = 0;

  private pruneRecentReceipts(nowMs: number): void {
    for (const [k, entry] of this.recentReceipts.entries()) {
      if (nowMs - entry.createdAt > RECEIPT_CACHE_TTL_MS) {
        this.recentReceipts.delete(k);
        this.recentReceiptsBytes = Math.max(0, this.recentReceiptsBytes - entry.bytes);
      }
    }
  }

  private storeRecentReceipt(
    idempotencyKey: string,
    actorKey: string,
    fingerprint: string,
    responsePayload: Record<string, unknown>,
  ): void {
    const nowMs = Date.now();
    this.pruneRecentReceipts(nowMs);
    const prev = this.recentReceipts.get(idempotencyKey);
    if (prev) {
      this.recentReceipts.delete(idempotencyKey);
      this.recentReceiptsBytes = Math.max(0, this.recentReceiptsBytes - prev.bytes);
    }
    const entryBytes = Buffer.byteLength(JSON.stringify(responsePayload), 'utf8');
    if (entryBytes > RECEIPT_CACHE_MAX_TOTAL_BYTES) return;

    let actorCount = 0;
    for (const entry of this.recentReceipts.values()) {
      if (entry.actorKey === actorKey) actorCount += 1;
    }
    while (actorCount >= RECEIPT_CACHE_MAX_PER_ACTOR) {
      let evicted = false;
      for (const [k, entry] of this.recentReceipts.entries()) {
        if (entry.actorKey === actorKey) {
          this.recentReceipts.delete(k);
          this.recentReceiptsBytes = Math.max(0, this.recentReceiptsBytes - entry.bytes);
          actorCount -= 1;
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }

    while (
      this.recentReceipts.size > 0 &&
      (this.recentReceipts.size >= RECEIPT_CACHE_MAX_ENTRIES ||
        this.recentReceiptsBytes + entryBytes > RECEIPT_CACHE_MAX_TOTAL_BYTES)
    ) {
      const oldestKey = this.recentReceipts.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.recentReceipts.get(oldestKey);
      this.recentReceipts.delete(oldestKey);
      if (oldest) {
        this.recentReceiptsBytes = Math.max(0, this.recentReceiptsBytes - oldest.bytes);
      }
    }

    this.recentReceipts.set(idempotencyKey, {
      actorKey,
      createdAt: nowMs,
      bytes: entryBytes,
      fingerprint,
      response: structuredClone(responsePayload),
    });
    this.recentReceiptsBytes += entryBytes;
  }

  constructor(
    private readonly deps: {
      auditSink?: ServerEventLogSink | null;
      allowLocalHttp?: boolean;
      timeoutMs?: number;
      env?: NodeJS.ProcessEnv;
      fetchImpl?: typeof fetch;
    } = {},
  ) {}

  private requirePersistentAuditSink(): ServerEventLogSink {
    const sink = this.deps.auditSink;
    if (!sink || typeof sink.recordImmediate !== 'function' || typeof sink.findRecent !== 'function') {
      throw new PlanningError(
        503,
        'map_audit_unavailable',
        '系统未启用持久化事件审计存储，已按第三方响应审计规范中止 MAP 网页导入调用',
      );
    }
    return sink;
  }

  private async callMapJson(params: {
    projectId: string;
    businessRequestId: string;
    operation: string;
    attempt: number;
    url: string;
    pinnedAddress?: { address: string; family: 4 | 6 };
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
    const sink = this.requirePersistentAuditSink();
    const fetchFn = this.deps.fetchImpl;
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
    const maxBytes = params.maxBytes ?? MAX_JSON_RESPONSE_BYTES;
    const reqHeaders = {
      Accept: 'application/json',
      ...(params.headers ?? {}),
    };
    try {
      if (!fetchFn && params.pinnedAddress) {
        const pinnedResp = await requestPinnedGet({
          url: params.url,
          headers: reqHeaders,
          pinnedAddress: params.pinnedAddress,
          maxBytes,
          signal: controller.signal,
        });
        responseReceived = true;
        httpStatus = pinnedResp.status;
        contentType = pinnedResp.contentType;
        upstreamRequestId = pinnedResp.upstreamRequestId;
        rawText = pinnedResp.text;
        rawBytes = pinnedResp.bytes;
      } else {
        const activeFetch = fetchFn ?? globalThis.fetch;
        const resp = await activeFetch(params.url, {
          method: 'GET',
          headers: reqHeaders,
          redirect: 'error',
          signal: controller.signal,
        });
        responseReceived = true;
        httpStatus = resp.status;
        contentType = resp.headers.get('content-type')?.split(';')[0]?.trim() || null;
        const reqHeader = resp.headers.get('x-request-id') || resp.headers.get('x-correlation-id');
        upstreamRequestId = reqHeader && /^[A-Za-z0-9_.:-]{1,128}$/.test(reqHeader) ? reqHeader : null;

        const bounded = await readBoundedText(resp, maxBytes);
        rawText = bounded.text;
        rawBytes = bounded.bytes;
      }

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
      const isUnparseableBody =
        responseReceived && (parseState === 'json-parse-failed' || parseState === 'json-non-object');
      const rawPreviewInfo = isUnparseableBody
        ? buildSanitizedRawBodyPreview(rawText, params.secrets)
        : { preview: null, previewTruncated: false };
      const safeSnapshotObj = {
        upstreamSuccess,
        upstreamCode,
        upstreamMessage,
        fieldDiagnostics,
        ...(isUnparseableBody
          ? {
              rawBodyPreview: rawPreviewInfo.preview,
              rawBodyPreviewTruncated: rawPreviewInfo.previewTruncated,
              rawBodyPreviewMaxBytes: RAW_BODY_PREVIEW_MAX_BYTES,
            }
          : {}),
      };
      const snapshotJson = JSON.stringify(safeSnapshotObj);
      const snapBytes = Buffer.from(snapshotJson, 'utf8');
      const truncated = isUnparseableBody
        ? snapBytes.length > SNAPSHOT_MAX_BYTES || rawPreviewInfo.previewTruncated
        : snapBytes.length > SNAPSHOT_MAX_BYTES || (rawBytes !== null && rawBytes > SNAPSHOT_MAX_BYTES);
      const omissionReason = !responseReceived
        ? 'no upstream response received due to network/timeout failure'
        : isUnparseableBody
          ? rawPreviewInfo.previewTruncated
            ? `non-JSON upstream response redacted and truncated to ${RAW_BODY_PREVIEW_MAX_BYTES} UTF-8 bytes in rawBodyPreview; full payload sha256 retained`
            : `non-JSON upstream response redacted and retained in full within ${RAW_BODY_PREVIEW_MAX_BYTES} UTF-8 byte rawBodyPreview; full payload sha256 retained`
          : 'HTML content, tokens, passwords and user documents omitted; status, upstream business code, field states and sha256 retained';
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
        ...(isUnparseableBody
          ? {
              rawBodyPreview: rawPreviewInfo.preview,
              rawBodyPreviewTruncated: rawPreviewInfo.previewTruncated,
              rawBodyPreviewMaxBytes: RAW_BODY_PREVIEW_MAX_BYTES,
            }
          : {}),
        truncated,
        omissionReason,
        fieldDiagnostics,
        parseState,
        localDecision,
        recoveryHint: recoveryHint || null,
        error: networkError,
      };
      try {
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
        const verified = await sink.findRecent!({ projectId: params.projectId, operationId, limit: 1 });
        if (!verified.some(row => row.operationId === operationId && row.projectId === params.projectId)) {
          throw new PlanningError(503, 'map_audit_unavailable', '远端响应审计持久化校验失败，已中止导入操作');
        }
      } catch (sinkErr) {
        if (sinkErr instanceof PlanningError && sinkErr.code === 'map_audit_unavailable') {
          throw sinkErr;
        }
        throw new PlanningError(503, 'map_audit_unavailable', '远端响应审计持久化写入或回读异常，已中止导入操作');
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
    const allowLocal = Boolean(this.deps.allowLocalHttp);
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
      this.requirePersistentAuditSink();
      const rawOrigin = typeof body.mapOrigin === 'string' && body.mapOrigin.trim() ? body.mapOrigin.trim() : defaultOrigin;
      if (!rawOrigin) {
        rejectPlanning(400, 'map_origin_required', '请填写 MAP 平台地址（例如 https://map.example.com）');
      }
      const { originUrl, pinnedAddress } = await assertSafeMapOrigin(rawOrigin, allowLocal);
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
        pinnedAddress,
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
      this.requirePersistentAuditSink();
      const fallbackOrigin = typeof body.mapOrigin === 'string' && body.mapOrigin.trim() ? body.mapOrigin.trim() : defaultOrigin;
      const { origin, token } = parseMapShareInput(body.shareUrl ?? body.shareToken, fallbackOrigin);
      const { originUrl, pinnedAddress } = await assertSafeMapOrigin(origin, allowLocal);
      const password = typeof body.password === 'string' && body.password.trim() ? body.password.trim() : '';
      const viewUrl = new URL(`/api/web-pages/shares/view/${encodeURIComponent(token)}`, originUrl);
      if (password) viewUrl.searchParams.set('password', password);

      const res = await this.callMapJson({
        projectId,
        businessRequestId,
        operation: 'inspect-share',
        attempt: 1,
        url: viewUrl.toString(),
        pinnedAddress,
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
      this.requirePersistentAuditSink();
      const explicitReqId = typeof body.requestId === 'string' && body.requestId.trim() ? body.requestId.trim().slice(0, 80) : '';
      const targetBoardId = typeof body.boardId === 'string' && body.boardId.trim() ? body.boardId.trim() : '';
      const idempotencyKey = explicitReqId && !targetBoardId ? `${projectId}:${actor.id}:${explicitReqId}` : '';
      const payloadFingerprint = explicitReqId
        ? createHash('sha256')
            .update(
              JSON.stringify({
                action,
                boardId: body.boardId ?? null,
                mapOrigin: body.mapOrigin ?? null,
                shareUrl: body.shareUrl ?? body.shareToken ?? null,
                siteIds: body.siteIds ?? null,
                titlesById: body.titlesById ?? null,
                urlsById: body.urlsById ?? null,
              }),
            )
            .digest('hex')
        : '';
      if (explicitReqId && targetBoardId) {
        const persisted = await boardService.findPersistedMapImportReceipt(
          projectId,
          actor,
          explicitReqId,
          `map-import:${payloadFingerprint}`,
        );
        if (persisted) {
          return {
            projectId,
            reused: true,
            importedCount: persisted.frames.length,
            frames: persisted.frames,
            board: persisted.board,
          };
        }
      } else if (idempotencyKey) {
        this.pruneRecentReceipts(Date.now());
        const cached = this.recentReceipts.get(idempotencyKey);
        if (cached) {
          if (cached.fingerprint !== payloadFingerprint) {
            rejectPlanning(409, 'board_request_conflict', '同一 requestId 不能用于不同的 MAP 导入请求参数');
          }
          return { ...structuredClone(cached.response), reused: true };
        }
      }
      const precheckedBoard = targetBoardId ? await boardService.get(projectId, actor, targetBoardId) : undefined;
      let frames: ImportedMapFrameDraft[] = [];
      let attemptSeq = 0;

      if (action === 'import-pages') {
        const rawOrigin = typeof body.mapOrigin === 'string' && body.mapOrigin.trim() ? body.mapOrigin.trim() : defaultOrigin;
        if (!rawOrigin) rejectPlanning(400, 'map_origin_required', '请填写 MAP 平台地址');
        const { originUrl, pinnedAddress } = await assertSafeMapOrigin(rawOrigin, allowLocal);
        const rawKey = body.apiKey ?? body.accessKey;
        const apiKey = typeof rawKey === 'string' ? rawKey.trim() : '';
        if (!apiKey || !apiKey.startsWith('sk-ak-')) {
          rejectPlanning(400, 'invalid_map_api_key', '请输入以 sk-ak- 开头的 MAP 智能体密钥');
        }
        const siteIds = validateExplicitSiteIds(body.siteIds);
        if (precheckedBoard && precheckedBoard.frames.length + siteIds.length > 40) {
          rejectPlanning(422, 'board_too_many_frames', '导入后画面总数超出单张画板 40 帧上限，未写入任何画面');
        }
        const titlesById =
          body.titlesById && typeof body.titlesById === 'object' && !Array.isArray(body.titlesById)
            ? (body.titlesById as Record<string, unknown>)
            : {};
        const urlsById =
          body.urlsById && typeof body.urlsById === 'object' && !Array.isArray(body.urlsById)
            ? (body.urlsById as Record<string, unknown>)
            : {};

        for (const [idx, siteId] of siteIds.entries()) {
          const contentUrl = new URL(`/api/open/web-pages/pages/${encodeURIComponent(siteId)}/content`, originUrl);
          const res = await this.callMapJson({
            projectId,
            businessRequestId,
            operation: 'import-page-content',
            attempt: ++attemptSeq,
            url: contentUrl.toString(),
            pinnedAddress,
            headers: { Authorization: `Bearer ${apiKey}` },
            secrets: [apiKey],
            maxBytes: MAX_IMPORT_HTML_BYTES * 2 + 128 * 1024,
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
          let resolvedSiteUrl: unknown = res.dataObj?.siteUrl ?? res.dataObj?.url ?? urlsById[siteId];
          if (!resolvedSiteUrl) {
            const detailUrl = new URL(`/api/open/web-pages/pages/${encodeURIComponent(siteId)}`, originUrl);
            detailUrl.searchParams.set('limit', '1');
            try {
              const metaRes = await this.callMapJson({
                projectId,
                businessRequestId,
                operation: 'inspect-page-url',
                attempt: ++attemptSeq,
                url: detailUrl.toString(),
                pinnedAddress,
                headers: { Authorization: `Bearer ${apiKey}` },
                secrets: [apiKey],
                diagnose: (_env, data) => {
                  const urlDiag = diagnoseStringField(data, 'url');
                  const siteUrlDiag = diagnoseStringField(data, 'siteUrl');
                  const ok = urlDiag.state === 'valid' || siteUrlDiag.state === 'valid';
                  return {
                    fields: { 'data.url': urlDiag, 'data.siteUrl': siteUrlDiag },
                    localDecision: ok ? 'success' : 'missing_site_url',
                  };
                },
              });
              resolvedSiteUrl = metaRes.dataObj?.siteUrl ?? metaRes.dataObj?.url;
            } catch (err) {
              if (err instanceof PlanningError && err.code === 'map_audit_unavailable') {
                throw err;
              }
              /* optional siteUrl enrichment — proceed with raw html if detail endpoint is unimplemented */
            }
          }
          const rawHtml = String(res.dataObj!.html);
          if (SECRET_LEAK_PATTERN.test(rawHtml)) {
            rejectPlanning(422, 'board_secret_detected', '托管网页源码中检测到疑似敏感密钥，已阻止写入画板');
          }
          const html = injectBaseHrefForHtml(rawHtml, resolvedSiteUrl, originUrl);
          if (Buffer.byteLength(html, 'utf8') > MAX_IMPORT_HTML_BYTES) {
            rejectPlanning(413, 'map_html_too_large', `站点 ${siteId} 的 HTML 体积超过 512 KiB 上限，请精简后再导入`);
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
        const { originUrl, pinnedAddress } = await assertSafeMapOrigin(origin, allowLocal);
        const password = typeof body.password === 'string' && body.password.trim() ? body.password.trim() : '';

        let targets: Array<{ siteId?: string; title?: string }> = [];
        if (body.siteIds !== undefined && body.siteIds !== null) {
          const validatedIds = validateExplicitSiteIds(body.siteIds);
          targets = validatedIds.map(siteId => ({ siteId }));
        } else {
          const viewUrl = new URL(`/api/web-pages/shares/view/${encodeURIComponent(token)}`, originUrl);
          if (password) viewUrl.searchParams.set('password', password);
          const shareMeta = await this.callMapJson({
            projectId,
            businessRequestId,
            operation: 'inspect-share-before-import',
            attempt: ++attemptSeq,
            url: viewUrl.toString(),
            pinnedAddress,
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

        if (precheckedBoard && precheckedBoard.frames.length + targets.length > 40) {
          rejectPlanning(422, 'board_too_many_frames', '导入后画面总数超出单张画板 40 帧上限，未写入任何画面');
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
            pinnedAddress,
            secrets: [token, ...(password ? [password] : [])],
            maxBytes: MAX_IMPORT_HTML_BYTES * 2 + 128 * 1024,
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
          const rawHtml = String(res.dataObj!.html);
          if (SECRET_LEAK_PATTERN.test(rawHtml)) {
            rejectPlanning(422, 'board_secret_detected', '分享网页源码中检测到疑似敏感密钥，已阻止写入画板');
          }
          const html = injectBaseHrefForHtml(rawHtml, res.dataObj?.siteUrl ?? res.dataObj?.url, originUrl);
          if (Buffer.byteLength(html, 'utf8') > MAX_IMPORT_HTML_BYTES) {
            rejectPlanning(413, 'map_html_too_large', '分享网页 HTML 体积超过 512 KiB 上限，请精简后再导入');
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
      let reusedFromStore = false;
      if (targetBoardId) {
        const saved = await boardService.appendImportedMapFrames(projectId, actor, targetBoardId, {
          requestId: businessRequestId,
          ...(payloadFingerprint ? { fingerprint: `map-import:${payloadFingerprint}` } : {}),
          drafts: frames,
        });
        updatedBoard = saved.board;
        frames = saved.frames;
        reusedFromStore = saved.reused;
      }

      const responsePayload: Record<string, unknown> = {
        projectId,
        ...(reusedFromStore ? { reused: true } : {}),
        importedCount: frames.length,
        frames,
        ...(updatedBoard ? { board: updatedBoard } : {}),
      };
      if (idempotencyKey) {
        this.storeRecentReceipt(
          idempotencyKey,
          `${projectId}:${actor.id}`,
          payloadFingerprint,
          responsePayload,
        );
      }
      return responsePayload;
    }

    return rejectPlanning(400, 'invalid_map_import_action', '未知的 MAP 网页托管导入操作');
  }
}
