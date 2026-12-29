import type { Request, RequestHandler } from 'express';
import { CDS_BROWSER_COOKIE_NAMES, readBrowserCookie } from '../services/browser-session-cookies.js';

const loginNavigation = /^\/api\/(?:oidc\/auth(?:\/[A-Za-z0-9_-]+)?|hosted-sso\/(?:interaction\/[A-Za-z0-9_-]+|project-session|google\/(?:authorize|callback))|auth\/github\/(?:login|callback)|auth\/sso\/start)$/;
const loginMutation = /^\/api\/(?:login|auth\/(?:login|bootstrap|sso\/exchange))\/?$/i;
const reportImage = /^\/api\/reports\/assets\/[a-f0-9]{64}\.(?:png|jpe?g|gif|webp|svg)\/?$/i;

function originOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try { return new URL(value).origin; } catch { return 'null'; }
}

/** Hosted sibling pages share SameSite with CDS, but never share its request origin. */
export function protectControlBrowser(authority: URL, verifiedMember?: (req: Request) => boolean,
  handoffNavigation?: (req: Request) => boolean): RequestHandler {
  return (req, res, next) => {
    if (req.get('x-cds-internal') === '1' && req.get('x-cds-source-host') && req.headers.cookie) {
      // Preview passthrough can carry cookies issued by the project host. Their
      // names do not make them control-plane browser credentials.
      const allowed = req.headers.cookie.split(';').filter(cookie => !CDS_BROWSER_COOKIE_NAMES.includes(cookie.trim().split('=', 1)[0]));
      if (allowed.length) req.headers.cookie = allowed.join(';');
      else delete req.headers.cookie;
    }
    if (req.get('host')?.toLowerCase() !== authority.host) { next(); return; }
    res.set('X-Frame-Options', 'SAMEORIGIN');
    res.set('X-Content-Type-Options', 'nosniff');
    if (!/^\/api(?:\/|$)/i.test(req.path)) { next(); return; }
    const publicReportImage = req.method === 'GET' && reportImage.test(req.path);
    res.set('Cross-Origin-Resource-Policy', publicReportImage ? 'cross-origin' : 'same-origin');
    const mode = req.get('sec-fetch-mode');
    if (publicReportImage) {
      // A report srcdoc is sandboxed and sends cross-origin image requests.
      // Keep the exception limited to embedding the existing public image.
      res.vary('Sec-Fetch-Mode');
      res.vary('Sec-Fetch-Dest');
      if (mode === 'no-cors' && req.get('sec-fetch-dest') === 'image') { next(); return; }
    }

    const origin = req.get('origin');
    const referer = originOf(req.get('referer'));
    const source = req.get('sec-fetch-site');
    const external = source === 'same-site' || source === 'cross-site'
      || Boolean(origin && origin !== authority.origin) || Boolean(referer && referer !== authority.origin);
    const sameOrigin = origin === authority.origin || referer === authority.origin || source === 'same-origin';
    const navigation = req.method === 'GET'
      && (mode === 'navigate' && req.get('sec-fetch-dest') === 'document' || !mode && !origin);
    const cookieAuth = CDS_BROWSER_COOKIE_NAMES.some(name => readBrowserCookie(req.get('cookie'), name) !== undefined);
    const interactive = cookieAuth || loginMutation.test(req.path);
    // A signed-in user on a member is checked against the authority on every
    // request. Only a verified server peer can present that cookie without
    // browser provenance, and only for the handoff and read-only session checks.
    const clusterCheck = req.method === 'POST'
      ? req.path === '/api/cluster/identity/resolve' || req.path === '/api/cluster/identity/exchange'
      : req.method === 'GET' && (req.path === '/api/auth/status' || req.path === '/api/me');
    // Node fetch adds Sec-Fetch-Mode: cors even for a back-channel request.
    if (clusterCheck && !origin && !req.get('referer') && (!mode || mode === 'cors') && !source && !req.get('sec-fetch-dest')
        && !req.get('x-cds-internal') && verifiedMember?.(req)) {
      next();
      return;
    }
    if ((!external && (!interactive || sameOrigin || (source === 'none' && navigation)))
      || (navigation && (loginNavigation.test(req.path) || handoffNavigation?.(req)))) {
      next();
      return;
    }
    res.status(403).json({ error: '请在 CDS 页面内完成此操作。', code: 'cds_browser_origin_required' });
  };
}
