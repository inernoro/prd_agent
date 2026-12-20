import express, { type Request, type Response } from 'express';
import type { CdsSession, CdsUser } from '../domain/auth.js';
import { GH_SESSION_COOKIE, LEGACY_SESSION_COOKIE, SSO_SESSION_COOKIE, sessionCookieName } from '../services/browser-session-cookies.js';
import { trustedClusterIdentity } from '../services/cluster-identity-context.js';
import { isHumanSystemOwner, verifiedHumanAccountId } from '../services/human-auth.js';
import type { ImprovementsService } from '../services/improvements.js';
import { isPreviewInstance } from '../services/preview-instance.js';
import type { ImprovementAccess } from '../shared/improvements.js';

type Access = (req: Request) => ImprovementAccess | undefined;
type Principal = Request & {
  cdsUser?: CdsUser; cdsSession?: CdsSession; _cdsBasicHumanAuth?: boolean; _cdsCookieAuth?: boolean;
  cdsProjectKey?: unknown; cdsPrincipal?: unknown; cdsAccess?: unknown; _aiSession?: unknown;
  cdsMemberDevice?: unknown; cdsLegacyMachineAuth?: boolean; cdsSsoIdentity?: unknown; _cdsSourceProject?: unknown;
};
const otherIdentities = ['authorization', 'x-cds-ai-token', 'x-cds-token', 'x-ai-access-key', 'ai-access-key',
  'x-cds-project-key', 'x-ai-impersonate', 'x-cds-internal', 'x-cds-source-host', 'x-cds-source-project-id',
  'x-cds-forwarded-host', 'x-cds-widget-proof', 'x-cds-probe-token', 'x-cds-map-connection-protocol',
  'x-cds-source-branch-id', 'x-cds-cluster-id', 'x-cds-cluster-node', 'x-cds-cluster-token', 'x-cds-version-dispatch'];

// Shared by /auth/status, the report router and its final permission check.
// Use the controller's own origin, never a preview, proxy or forwarded host.
export function createImprovementAccess(options: {
  primary: () => boolean; publicBaseUrl?: string; hostSessionCookies: boolean;
}): Access {
  const cookieName = (name: string) => sessionCookieName(name, options.hostSessionCookies);
  const cookies = [GH_SESSION_COOKIE, LEGACY_SESSION_COOKIE, SSO_SESSION_COOKIE].map(cookieName);
  return (req) => {
    const auth = req as Principal;
    const user = auth.cdsUser;
    if (!options.primary() || isPreviewInstance() || !user || !verifiedHumanAccountId(req)
      || user.status !== 'active' || user.id === 'anonymous' || user.id.startsWith('sso:') || user.authProvider === 'sso'
      || typeof user.isSystemOwner !== 'boolean' || trustedClusterIdentity(req) || auth._cdsSourceProject
      || auth.cdsMemberDevice || auth.cdsLegacyMachineAuth || auth.cdsSsoIdentity || auth.cdsProjectKey
      || auth.cdsPrincipal || auth.cdsAccess || auth._aiSession
      || otherIdentities.some(header => req.headers[header] !== undefined)) return;
    const basic = auth._cdsBasicHumanAuth === true;
    if (basic ? (!auth._cdsCookieAuth || auth.cdsSession || user.authProvider !== 'legacy' || !user.isSystemOwner)
      : (!auth.cdsSession || auth.cdsSession.userId !== user.id || user.authProvider === 'legacy')) return;
    const offered = (req.headers.cookie ?? '').split(';').map(x => x.trim().split('=', 1)[0]).filter(x => cookies.includes(x));
    if (offered.length !== 1 || offered[0] !== cookieName(basic ? LEGACY_SESSION_COOKIE : GH_SESSION_COOKIE)) return;
    const host = req.get('host')?.toLowerCase();
    const site = req.get('sec-fetch-site');
    const origin = req.get('origin');
    try {
      const control = new URL(options.publicBaseUrl || `${req.protocol}://${host}`);
      if (!host || host !== control.host || !['https:', 'http:'].includes(control.protocol)
        || control.username || control.password || (site && site !== 'same-origin')
        || ((req.method === 'POST' || origin !== undefined) && origin !== control.origin)
        || (req.headers.referer && new URL(req.headers.referer).origin !== control.origin)) return;
    } catch { return; }
    return isHumanSystemOwner(req) ? 'publish' : 'read';
  };
}

const denied = (res: Response) => res.status(403).json({ message: '请用有权限的个人账号登录 CDS 主站。发布报告需要系统所有者确认。' });
const invalid = (res: Response) => res.status(400).json({ message: '报告格式或参数不符，请按当前模板检查后重试。' });
const unavailable = (res: Response) => res.status(503).json({ message: '暂时无法核对报告，请刷新后核对发布历史。' });
class AccessExpired extends Error {}

export function createImprovementsRouter(service: ImprovementsService, access: Access, current: (req: Request) => Promise<boolean>): express.Router {
  const router = express.Router({ caseSensitive: true, strict: true });
  const parse = express.json({ limit: '16kb', inflate: false });

  router.get('/improvements', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.method !== 'GET' || !access(req)) return denied(res);
    // Check the actual URL. Express query parsers can discard unknown or duplicate fields.
    const match = /^(?:\/_cds)?\/api\/improvements(?:\?before=([1-9]\d{0,15}))?$/.exec(req.originalUrl);
    const before = match?.[1] ? Number(match[1]) : undefined;
    if (!match || (before !== undefined && !Number.isSafeInteger(before))
      || req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) return invalid(res);
    try {
      const page = await service.page(before);
      if (!await current(req)) return denied(res);
      res.json(page);
    } catch { unavailable(res); }
  });

  router.post('/improvements', (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (access(req) !== 'publish') return denied(res);
    if (!/^(?:\/_cds)?\/api\/improvements$/.test(req.originalUrl)) return invalid(res);
    if (!req.is('application/json')) return res.status(415).json({ message: '请提交 JSON 格式的报告。' });
    const authorize = async () => {
      if (access(req) !== 'publish' || !await current(req)) throw new AccessExpired();
    };
    parse(req, res, async (error?: { status?: number }) => {
      if (error?.status === 413) return res.status(413).json({ message: '报告过大，请仅提交模板中的汇总数据。' });
      if (error) return invalid(res);
      try {
        const receipt = await service.publish(req.body, authorize);
        if (!receipt) return invalid(res);
        await authorize();
        res.status(receipt.reused ? 200 : 201).json(receipt);
      } catch (err) {
        if (err instanceof AccessExpired) return denied(res);
        unavailable(res);
      }
    });
  });
  return router;
}
