import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';

const builtAsset = /^\/assets\/(?:[\w.-]+\/)*[\w.-]+[-.][\w-]{8,64}\.(?:m?js|css|woff2?|png|jpe?g|webp|avif|svg)$/i;

/** A preview URL can be reused for another branch via a cookie, or for a later build. */
export function applyPreviewCachePolicy(
  req: IncomingMessage, headers: IncomingHttpHeaders, staticAsset: boolean, dedicatedHost: boolean, status: number,
): void {
  if (req.headers.cookie?.includes('cds_branch')) {
    headers['cache-control'] = 'no-store, must-revalidate';
    const vary = String(headers.vary || '').split(/,\s*/).filter(Boolean);
    if (!vary.some(name => name === '*' || name.toLowerCase() === 'cookie')) vary.push('Cookie');
    headers.vary = vary.join(', ');
    return;
  }
  if (!staticAsset) return;
  const originPolicy = String(headers['cache-control'] || '');
  if (/\bno-store\b/i.test(originPolicy)) return;
  const personalized = req.headers.cookie || req.headers.authorization || headers['set-cookie']
    || /\bprivate\b/i.test(originPolicy) || /(?:\*|cookie|authorization)/i.test(String(headers.vary || ''));
  const canKeepImmutable = !personalized && dedicatedHost && (status === 200 || status === 304)
    && (req.method === 'GET' || req.method === 'HEAD') && builtAsset.test(req.url || '')
    && /(?:^|,)\s*immutable\s*(?:,|$)/i.test(originPolicy);
  if (canKeepImmutable) return;
  headers['cache-control'] = personalized ? 'private, no-cache, must-revalidate' : 'no-cache, must-revalidate';
}
