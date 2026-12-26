/**
 * 持续优化 · 真实访问：从 CDS 转发日志里读出分支预览近一段时间真实请求的耗时，
 * 让每个项目不用上传清单、不用配置登录就能看到哪些接口慢。
 *
 * 只认转发层（forwarder / master-proxy）记下、带分支编号的请求；CDS 自己发起的复测
 * （user-agent 以 cds-perf 开头）和存活探测（polling）不算真实访问。成功的 GET 在日志层按
 * 1/10 抽样，抽样均匀，不影响分位数，但请求次数要乘回去才是真实量级。
 */
import { endpointKey, summarizeSamples, type PerfMeasurement, type PerfTrait } from '../shared/perf.js';
import type { HttpLogRecord, HttpPerfSample } from './http-log-store.js';

/** 一个接口至少要有这么多次成功请求才计入，少于它分位数没有意义。 */
export const TRAFFIC_MIN_SAMPLES = 5;
/** 全部失败时，至少这么多次才记成「近期都失败」，避免一两次偶发错误就上榜。 */
const TRAFFIC_MIN_FAILURES = 3;
/** 一次最多记这么多个接口（按请求次数取前面的）。 */
export const TRAFFIC_MAX_ENDPOINTS = 120;
const MAX_SEGMENTS = 12;

const STATIC_EXT = /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|pdf|zip|txt|xml|json|wasm|html?)$/i;
const SKIP_PREFIX = /^\/(?:_cds|__cds|__forwarder|assets|static|favicon|healthz|readyz|metrics|sockjs-node|@vite|@fs|node_modules)(?:\/|$)/i;
const STREAM = /(?:^|\/)(?:stream|sse|events|ws|websocket|socket\.io)(?:\/|$)/i;

/** 路径里的一段像不像一个具体编号（数字、GUID、ObjectId、长随机串）。 */
export function isIdSegment(segment: string): boolean {
  if (!segment) return false;
  if (/^\d+$/.test(segment)) return true;
  if (/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(segment)) return true;
  if (/^[0-9a-f]{12,}$/i.test(segment) && /\d/.test(segment)) return true;
  // 长随机串：字母数字混合、带数字，且不像普通单词（例如分享令牌、短码）。
  if (segment.length >= 16 && /^[A-Za-z0-9_-]+$/.test(segment) && /\d/.test(segment) && /[A-Za-z]/.test(segment)) return true;
  return false;
}

export interface TrafficEndpoint {
  key: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** 编号段换成 :id 后的路径，与智能体清单的写法一致。 */
  path: string;
  traits: PerfTrait[];
}

/**
 * 把一条真实请求归到接口上。只收 /api/ 下的接口：静态资源、页面文档、长连接、CDS 自己的路径都不收。
 * 查询串一律丢掉，既不进路径也不进样例，避免把令牌或个人信息写进性能记录。
 */
export function trafficEndpoint(rawMethod: string, rawPath: string): TrafficEndpoint | null {
  const method = rawMethod.toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return null;
  const [pathOnly, query = ''] = rawPath.split('?');
  if (!pathOnly.startsWith('/api/') || SKIP_PREFIX.test(pathOnly) || STATIC_EXT.test(pathOnly) || STREAM.test(pathOnly)) return null;
  const segments = pathOnly.split('/').slice(1);
  if (segments.length > MAX_SEGMENTS || segments.some(s => !s && segments.indexOf(s) !== segments.length - 1)) return null;
  const normalized = segments.filter((s, i) => s || i !== segments.length - 1).map(s => isIdSegment(s) ? ':id' : s);
  const path = '/' + normalized.join('/');
  if (!/^[A-Za-z0-9/:._~@-]+$/.test(path)) return null;
  const last = normalized.at(-1) ?? '';
  const lower = path.toLowerCase();
  const traits: PerfTrait[] = [];
  if (/\/(?:auth|login|logout|token|sso|oauth)(?:\/|$)/.test(lower)) traits.push('auth');
  else if (/\/(?:download|attachment)s?(?:\/|$)/.test(lower)) traits.push('attachment');
  else if (/\/exports?(?:\/|$)/.test(lower)) traits.push('async-job');
  else if (method === 'GET') {
    if (/(?:^|\/)search(?:\/|$)|search-/.test(lower) || /(?:^|&)(?:q|keyword|keywords|search|query)=/i.test(query)) traits.push('keyword');
    else if (last === ':id') traits.push('single');
    else traits.push('collection');
  }
  return { key: endpointKey(method, path), method: method as TrafficEndpoint['method'], path, traits };
}

/** CDS 复测（接口请求与页面浏览器）带的标记头，转发日志据此把它们排除在真实访问之外。 */
export const PERF_MARKER_HEADER = 'x-cds-perf';

/** CDS 自己发起的请求（复测、存活探测）不是真实访问。 */
export function isCdsOwnRequest(record: Pick<HttpPerfSample, 'requestKind' | 'request'>): boolean {
  if (record.requestKind === 'polling') return true;
  const headers = record.request?.headers ?? {};
  if (headers[PERF_MARKER_HEADER]) return true;
  return /\bcds-perf\//i.test(String(headers['user-agent'] ?? ''));
}

export interface TrafficSummary {
  measurements: PerfMeasurement[];
  /** 归到接口上的真实请求条数（日志里的条数，没有乘抽样）。 */
  requests: number;
  /** 收进来但成功样本太少、没有计入的接口数。 */
  sparse: number;
  /** 被丢掉的条数：静态资源、页面、CDS 自己的请求等。 */
  ignored: number;
}

export type TrafficRecord = HttpPerfSample;
type KnownEndpoint = { method: string; path: string };

/**
 * 已登记接口的路径模板（`/api/stores/:storeId`、`/api/x/{id}`）优先：真实请求能套上模板就记到那个接口上，
 * 不另起一个 `:id` 写法的重复接口。多个模板都能套上时取字面段最多的那个（`/api/users/me` 胜过 `/api/users/:id`）。
 */
function matchKnown(method: string, rawPath: string, known: readonly KnownEndpoint[]): KnownEndpoint | undefined {
  const segs = rawPath.split('?')[0].split('/').slice(1);
  let best: KnownEndpoint | undefined;
  let bestLiteral = -1;
  for (const k of known) {
    if (k.method !== method) continue;
    const ks = k.path.split('?')[0].split('/').slice(1);
    if (ks.length !== segs.length) continue;
    let literal = 0;
    let ok = true;
    for (let i = 0; i < ks.length; i++) {
      const param = /^(?::|\{.*\}$)/.test(ks[i]);
      if (param) { if (!segs[i]) { ok = false; break; } continue; }
      if (ks[i] !== segs[i]) { ok = false; break; }
      literal++;
    }
    if (ok && literal > bestLiteral) { best = k; bestLiteral = literal; }
  }
  return best;
}

/**
 * 把默认分支一段时间的转发日志汇成测量。两层转发都记日志时只取记录更多的那一层，
 * 同一个请求不会被算两次。失败的请求只记次数，不进分位数。
 */
export function summarizeTraffic(records: readonly TrafficRecord[], windowHours: number, known: readonly KnownEndpoint[] = []): TrafficSummary {
  const proxied = records.filter(r => r.layer === 'forwarder' || r.layer === 'master-proxy');
  const byLayer = new Map<HttpLogRecord['layer'], number>();
  for (const r of proxied) byLayer.set(r.layer, (byLayer.get(r.layer) ?? 0) + 1);
  const layer = [...byLayer.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const groups = new Map<string, { method: TrafficEndpoint['method']; path: string; traits: PerfTrait[]; ok: number[]; failed: number }>();
  let ignored = records.length - proxied.length;
  let requests = 0;
  for (const r of proxied) {
    if (r.layer !== layer || isCdsOwnRequest(r)) { ignored++; continue; }
    const ep = trafficEndpoint(r.method || 'GET', r.path || '');
    if (!ep || !Number.isFinite(r.durationMs) || r.durationMs < 0) { ignored++; continue; }
    const hit = matchKnown(ep.method, (r.path || '').split('?')[0], known);
    const path = hit?.path ?? ep.path;
    const key = endpointKey(ep.method, path);
    requests++;
    let g = groups.get(key);
    if (!g) { g = { method: ep.method, path, traits: hit ? [] : ep.traits, ok: [], failed: 0 }; groups.set(key, g); }
    if (r.status >= 200 && r.status < 400) g.ok.push(Math.round(r.durationMs));
    else g.failed++;
  }
  const ranked = [...groups.entries()].sort((a, b) => (b[1].ok.length + b[1].failed) - (a[1].ok.length + a[1].failed));
  const measurements: PerfMeasurement[] = [];
  let sparse = 0;
  for (const [key, g] of ranked) {
    // 成功的 GET 在日志层按 1/10 抽样，失败全量记录，所以「没抽到成功」不等于「都失败了」：样本不够就不计入，不下结论。
    if (g.ok.length < TRAFFIC_MIN_SAMPLES || measurements.length >= TRAFFIC_MAX_ENDPOINTS) { sparse++; continue; }
    measurements.push({ key, method: g.method, path: g.path, traits: g.traits, ...summarizeSamples(g.ok), ...(g.failed ? { failed: g.failed } : {}),
      note: `近 ${windowHours} 小时真实访问，抽样到 ${g.ok.length} 次成功请求${g.failed ? `，另记录到 ${g.failed} 次失败` : ''}` });
  }
  return { measurements, requests, sparse, ignored };
}
