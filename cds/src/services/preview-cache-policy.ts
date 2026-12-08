import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';

/** Application asset URLs can be reused by a later build, even on a dedicated branch host. */
export function applyPreviewCachePolicy(
  req: IncomingMessage, headers: IncomingHttpHeaders, staticAsset: boolean,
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
  headers['cache-control'] = personalized ? 'private, no-cache, must-revalidate' : 'no-cache, must-revalidate';
}
