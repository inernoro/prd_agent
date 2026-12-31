import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';

// 参数名、摘要是否匹配和冲突状态由应用决定。代理只透传明确允许缓存的精确版本，
// 不缓存整个响应计算摘要，也不拿 CDN-Cache-Control 推导浏览器的有效期。
function versionedAsset(req: IncomingMessage, headers: IncomingHttpHeaders, policy: string, status: number): boolean {
  if (status !== 200 && status !== 304) return false;
  if ((req.method !== 'GET' && req.method !== 'HEAD') || req.headers.range || req.headers['x-branch']
    || headers['content-range'] || headers.pragma || !/\bimmutable\b/i.test(policy)) return false;
  const directives = policy.toLowerCase().split(',').map(d => d.trim());
  if (directives.length !== 3 || !directives.includes('public') || !directives.includes('immutable')
    || !directives.some(d => /^max-age=[1-9]\d{0,8}$/.test(d))) return false;

  const url = req.url ?? '';
  const query = url.indexOf('?');
  if (query < 1) return false;
  const path = url.slice(0, query).toLowerCase();
  if (/^\/(?:api|_cds|@vite|node_modules|__vite)(?:\/|$)/.test(path) || /\/runtime-config[^/]*$/.test(path)) return false;
  // 直接检查原查询串，不折叠重复参数。只认可单个完整 SHA-256，短哈希不放宽。
  const digest = /^[a-z_][\w.-]*=([a-f0-9]{64})$/i.exec(url.slice(query + 1))?.[1];
  if (!digest || /^0+$/.test(digest)) return false;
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
  return (/\.m?js$/.test(path) && /^(?:application|text)\/(?:x-)?javascript$/.test(mime ?? ''))
    || (path.endsWith('.css') && mime === 'text/css') || (path.endsWith('.svg') && mime === 'image/svg+xml');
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
  if (!personalized && versionedAsset(req, headers, originPolicy, status)) {
    // 匿名缓存不能在登录、切分支后遮住下一次请求。
    addVary(headers, 'Cookie', 'Authorization', 'X-Branch');
    return;
  }
  headers['cache-control'] = personalized ? 'private, no-cache, must-revalidate' : 'no-cache, must-revalidate';
}
