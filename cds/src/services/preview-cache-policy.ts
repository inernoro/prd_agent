import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';

/** Only the matching public URLs may travel with a published route. Never serialize project env. */
interface PreviewCacheScope {
  projectId: string;
  branchId: string;
  profileId: string;
  host: string;
  urls: string[];
  // 自动清单只对一起发布的上游有效。控制面停更时，转发器自行收紧。
  upstreamPort?: number;
  expiresAt?: number;
}

export interface PreviewCacheRoute {
  projectId?: string;
  branchId?: string;
  profileId?: string;
  host?: string;
  upstreamPort?: number;
  previewCache?: PreviewCacheScope;
}

const identityHeaders = ['X-Api-Key', 'X-AI-Access-Key', 'AI-Access-Key', 'X-CDS-AI-Token', 'X-CDS-Token'];
const assetUrl = /^\/(?:[\w@~.-]+\/)*[\w@~.-]+\.(?:m?js|css|svg)\?[a-z_][\w.-]*=([a-f0-9]{64})$/i;

// 两条链都按主机名选路。配置只写主机名，请求允许携带有效端口。
function previewHostname(authority?: string): string | undefined {
  const parts = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(authority ?? '');
  if (!parts || (parts[2] && (Number(parts[2]) < 1 || Number(parts[2]) > 65535))) return;
  return parts[1].toLowerCase();
}

function publicVersion(url: string): string | undefined {
  const digest = assetUrl.exec(url)?.[1];
  if (!digest || /^0+$/.test(digest) || /\/\.{1,2}\//.test(url)
    || /^\/(?:api|_cds|@vite|node_modules|__vite)(?:\/|$)/i.test(url)
    || /\/runtime-config[^/]*\?/i.test(url)) return;
  return digest;
}

type Project = { id: string; customEnv?: Record<string, string> };
type Target = Pick<PreviewCacheScope, 'projectId' | 'branchId' | 'profileId' | 'host'> & { id: string };
export type ManifestRule = Target & { manifest: { path: string; key: string; overrides?: Record<string, string> } };
type Rule = ManifestRule | (Target & { urls: string[] });
export type ManifestLookup = (rule: ManifestRule, port: number) => { urls: string[]; expiresAt: number } | undefined;

export function publicAssetUrl(path: string, key: string, digest: string): string | undefined {
  const url = path + '?' + key + '=' + digest;
  return publicVersion(url) === digest ? url : undefined;
}

export function assetMimeMatches(path: string, mime: string): boolean {
  return (/\.m?js$/i.test(path) && /^(?:application|text)\/(?:x-)?javascript$/i.test(mime))
    || (/\.css$/i.test(path) && mime === 'text/css') || (/\.svg$/i.test(path) && mime === 'image/svg+xml');
}

/** 只读项目自身的有序数组，不继承全局或分支变量。同一入口不能混用固定地址和自动清单。 */
export function previewCacheRules(project: Project): Rule[] | undefined {
  const raw = project.customEnv?.CDS_PREVIEW_CACHE_RULES;
  if (!raw) return [];
  let rules: unknown;
  try { rules = JSON.parse(raw); } catch { return; }
  if (!Array.isArray(rules)) return;
  const ids = new Set<string>();
  const targets = new Map<string, boolean>();
  for (const rule of rules) {
    if (!rule || typeof rule.id !== 'string' || !rule.id.trim() || ids.has(rule.id)
      || rule.projectId !== project.id || typeof rule.branchId !== 'string' || !rule.branchId
      || typeof rule.profileId !== 'string' || !rule.profileId
      || typeof rule.host !== 'string' || rule.host !== previewHostname(rule.host)) return;
    ids.add(rule.id);
    const target = JSON.stringify([rule.branchId, rule.profileId, rule.host]);
    if (targets.get(target) || (targets.has(target) && 'manifest' in rule)) return;
    targets.set(target, 'manifest' in rule);
    if ('manifest' in rule) {
      const m = rule.manifest;
      const validKey = (key: unknown) => typeof key === 'string' && /^[a-z_][\w.-]*$/i.test(key);
      if ('urls' in rule || !m || typeof m.path !== 'string' || !/^\/(?:[\w@~.-]+\/)*[\w@~.-]+\.json$/.test(m.path)
        || /\/\.{1,2}\//.test(m.path) || !validKey(m.key)) return;
      if ('overrides' in m && (!m.overrides || typeof m.overrides !== 'object' || Array.isArray(m.overrides)
        || Object.entries(m.overrides).some(([path, key]) => !validKey(key) || !publicAssetUrl(path, String(key), 'a'.repeat(64))))) return;
    } else if (!Array.isArray(rule.urls) || !rule.urls.length
      || rule.urls.some((url: unknown) => typeof url !== 'string' || !publicVersion(url))) return;
  }
  return rules;
}

export function previewCacheScope(project: Project | undefined, route: PreviewCacheRoute, lookup?: ManifestLookup): PreviewCacheScope | undefined {
  const { projectId, branchId, profileId, upstreamPort } = route;
  const host = previewHostname(route.host);
  if (!project || !projectId || project.id !== projectId || !branchId || !profileId || !host) return;
  const urls = new Set<string>();
  for (const rule of previewCacheRules(project) ?? []) {
    if (rule.host !== host || rule.branchId !== branchId || rule.profileId !== profileId) continue;
    if ('manifest' in rule) {
      const snapshot = upstreamPort ? lookup?.(rule, upstreamPort) : undefined;
      if (snapshot?.urls.length) return { projectId, branchId, profileId, host, upstreamPort, ...snapshot };
      return;
    }
    for (const url of rule.urls) urls.add(url);
  }
  if (urls.size) return { projectId, branchId, profileId, host, urls: [...urls] };
}

// 版本字段和冲突状态由应用决定。代理只透传明确允许缓存的精确版本，
// 不缓存整个响应计算摘要，也不拿 CDN-Cache-Control 推导浏览器的有效期。
function versionedAsset(req: IncomingMessage, headers: IncomingHttpHeaders, policy: string, status: number,
  route?: PreviewCacheRoute): boolean {
  const scope = route?.previewCache;
  const url = req.url ?? '';
  if (!scope || !route.projectId || !route.branchId || !route.profileId || !route.host
    || scope.projectId !== route.projectId || scope.branchId !== route.branchId || scope.profileId !== route.profileId
    || !scope.host || scope.host !== previewHostname(route.host) || scope.host !== previewHostname(req.headers.host)
    || (scope.expiresAt !== undefined && (!(scope.expiresAt > Date.now()) || scope.upstreamPort !== route.upstreamPort))
    || !Array.isArray(scope.urls) || !scope.urls.includes(url)) return false;
  if (status !== 200 && status !== 304) return false;
  if ((req.method !== 'GET' && req.method !== 'HEAD') || req.headers.range != null || req.headers['x-branch'] != null
    || req.headers.cookie != null || req.headers.authorization != null
    || identityHeaders.some(name => req.headers[name.toLowerCase()] != null)
    || headers['content-range'] || headers.pragma || !/\bimmutable\b/i.test(policy)) return false;
  const directives = policy.toLowerCase().split(',').map(d => d.trim());
  if (directives.length !== 3 || !directives.includes('public') || !directives.includes('immutable')
    || !directives.some(d => /^max-age=[1-9]\d{0,8}$/.test(d))) return false;

  const digest = publicVersion(url);
  if (!digest) return false;
  const path = url.slice(0, url.indexOf('?')).toLowerCase();
  // ETag 是可选的、不透明的校验器。能识别出明确的摘要且与 URL 矛盾时收紧。
  const tag = /^"(?:sha256[-:])?([a-f0-9]{64})"$/i.exec(headers.etag ?? '')?.[1];
  if (tag && tag.toLowerCase() !== digest.toLowerCase()) return false;
  // 升级前已缓存的副本可能一直收到 304。用源站确认的同一强校验器更新它的
  // 缓存策略。304 可以省略 Content-Type，但不能据此放宽其他文件类型。
  if (status === 304) {
    if (!tag || req.headers['if-none-match'] !== headers.etag) return false;
    if (!headers['content-type']) return /\.(?:m?js|css|svg)$/.test(path);
  }
  const mime = headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  return assetMimeMatches(path, mime ?? '');
}

function addVary(headers: IncomingHttpHeaders, ...names: string[]): void {
  const vary = String(headers.vary ?? '').split(',').map(name => name.trim()).filter(Boolean);
  if (vary.includes('*')) return;
  for (const name of names) {
    if (!vary.some(value => value.toLowerCase() === name.toLowerCase())) vary.push(name);
  }
  headers.vary = vary.join(', ');
}

/** Unversioned application URLs can be reused by a later build, even on a dedicated branch host. */
export function applyPreviewCachePolicy(
  req: IncomingMessage, headers: IncomingHttpHeaders, staticAsset: boolean, status: number,
  route?: PreviewCacheRoute,
): void {
  if (req.headers.cookie?.includes('cds_branch')) {
    headers['cache-control'] = 'no-store, must-revalidate';
    addVary(headers, 'Cookie');
    return;
  }
  if (!staticAsset) return;
  const originPolicy = String(headers['cache-control'] || '');
  if (/\bno-store\b/i.test(originPolicy)) return;
  if (status >= 400 || /(?:^|,)\s*(?:no-cache|no-store|max-age\s*=\s*0)\s*(?:,|$)/i.test(req.headers['cache-control'] ?? '')
    || /\bno-cache\b/i.test(req.headers.pragma ?? '')) {
    headers['cache-control'] = 'no-store';
    return;
  }
  const personalized = req.headers.cookie || req.headers.authorization || headers['set-cookie']
    || /\bprivate\b/i.test(originPolicy) || /(?:\*|cookie|authorization)/i.test(String(headers.vary || ''));
  if (!personalized && versionedAsset(req, headers, originPolicy, status, route)) {
    // 匿名缓存不能在登录、切分支后遮住下一次请求。
    addVary(headers, 'Cookie', 'Authorization', 'X-Branch', ...identityHeaders);
    return;
  }
  headers['cache-control'] = personalized ? 'private, no-cache, must-revalidate' : 'no-cache, must-revalidate';
}
