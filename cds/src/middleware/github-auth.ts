/**
 * GitHub auth middleware — P2 session gate.
 *
 * When CDS is started with CDS_AUTH_MODE=github, this middleware is
 * mounted before the route layer to enforce that requests carry a
 * valid GitHub session cookie. Unauthenticated browser requests are
 * redirected to /login; unauthenticated API requests get 401.
 *
 * Routes that MUST remain open (OAuth start/callback, static assets
 * for the login page itself) are listed in `PUBLIC_PATHS` below.
 *
 * The middleware DOES NOT replace the existing CDS_USERNAME/CDS_PASSWORD
 * basic-auth code path — server.ts only registers this middleware when
 * mode === 'github'. See server.ts for the mode routing.
 */

import type { Request, Response, NextFunction } from 'express';
import type { AuthService } from '../services/auth-service.js';
import { GH_SESSION_COOKIE, buildAccountSessionCookies } from '../routes/auth.js';
import { readBrowserCookie, sessionCookieName } from '../services/browser-session-cookies.js';
import { isPublicAgentSetupRoute } from '../shared/agent-setup.js';

/** Paths that bypass the auth gate entirely. */
const PUBLIC_PATHS: (string | RegExp)[] = [
  '/healthz',
  // CDS 自检端点：探测器从本机回环打它。与 server.ts isPublicAccessRequestRoute 保持同步。
  '/api/self-check',
  '/login',
  '/auth/sso',
  // Compatibility URL: installSpaFallback redirects it to the React login
  // route while preserving ?redirect=...
  '/login-gh.html',
  '/api/auth/github/login',
  '/api/auth/github/callback',
  // Local username/password auth: login + first-run bootstrap must be reachable
  // without a session, exactly like the OAuth start/callback above.
  '/api/auth/login',
  '/api/auth/bootstrap',
  '/api/auth/bootstrap-status',
  '/api/auth/sso/public-config',
  '/api/auth/sso/start',
  '/api/auth/sso/exchange',
  '/api/auth/sso/logout',
  '/api/cds-system/connections/authorize',
  '/api/cds-system/connections/token',
  '/api/cds-system/connections/accept',
  '/api/cds-system/integrations/bug-report/authorize',
  /^\/api\/projects\/[^/]+\/instances$/,
  // GitHub App webhook is authenticated by HMAC signature verification
  // inside the route handler, not by the CDS session cookie. Must be
  // public so GitHub's outbound webhook can reach it.
  '/api/github/webhook',
  // Build-gate health probe: consumed by the scheduled regression job and
  // external monitors that carry no session. The response is stripped to
  // counts only (no holder identity detail) in cluster.ts, so exposing it
  // unauthenticated leaks nothing sensitive. Keep in sync with
  // isPublicAccessRequestRoute in server.ts (basic-auth mode whitelist).
  '/api/cluster/build-gate/health',
  // 项目初始化：客户在拿到任何凭据之前就要能装技能，所以这几个端点必须匿名。
  // 它们只读（发脚本 / 发技能 zip），不碰项目数据，也不签发任何凭据。
  // 与 isPublicAccessRequestRoute in server.ts（basic-auth 模式白名单）保持同步。
  '/api/bootstrap/presets',
  /^\/api\/bootstrap\/[a-z0-9-]+$/,
  '/api/skills/bundles',
  /^\/api\/skills\/[a-z0-9-]+\/download$/,
  /^\/api\/skills\/cds-local\/[a-z0-9-]+\/download$/,
  // 凭据自检：这条端点的全部意义就是诊断一把**过不了鉴权**的凭据，挂在鉴权
  // 后面它永远执行不到，只会再回一句「未授权」——正是它要治的病。出参不含
  // 明文与哈希，never-issued 不透露任何项目信息（判据在
  // services/credential-self-check.ts，有不泄密用例守着）。
  // 与 isPublicAccessRequestRoute in server.ts（basic-auth 模式白名单）保持同步。
  '/api/credentials/self-check',
  // 公开状态页（2026-09-11）：token 是 16 字节随机串、不可枚举，它的全部意义
  // 就是给没有账号的人看——挂在登录网关后面等于没做。载荷由
  // services/public-status-board.ts 白名单构造，只有业务名 / 红黄绿 / 7 天条带 /
  // 更新时间四样；地址、判据、日志、分支名一律不出去（有守卫盯着）。
  // 与 isPublicAccessRequestRoute in server.ts（basic-auth 模式白名单）保持同步。
  //
  // 只放行读取那一条：`/api/projects/:id/status-page` 那几个开关仍然要登录。
  /^\/api\/public\/status\/[a-f0-9]{32}$/,
  /^\/s\/[a-f0-9]{32}$/,
  /^\/api\/public\/design-boards\/[a-f0-9]{32}$/,
  /^\/b\/[a-f0-9]{32}$/,
  // Static assets the login page needs before a session exists.
  /^\/assets\//,
  '/style.css',
  '/favicon.svg',
  /^\/_next\//,
];

function isPublicPath(path: string): boolean {
  return PUBLIC_PATHS.some((rule) => (typeof rule === 'string' ? rule === path : rule.test(path)));
}

function wantsHtml(req: Request): boolean {
  const accept = req.headers['accept'];
  if (typeof accept !== 'string') return false;
  return accept.includes('text/html');
}

/**
 * Build the middleware. The factory shape mirrors the existing auth
 * middleware pattern in server.ts so we can swap them uniformly.
 */
export function createGithubAuthMiddleware(deps: {
  authService: AuthService;
  /**
   * Optional machine-credential resolver. github mode previously only accepted
   * the `cds_gh_session` cookie, so `cdsp_` project keys / `cdsg_` global keys /
   * static AI key all 401'd before reaching key-aware routes (e.g. /api/reports).
   * Wiring this lets agent keys coexist with human sessions — equal standing,
   * both work (PR #865 Codex P2「accept project keys before the GitHub gate」).
   * Returns a truthy session when a valid key is present and (for cdsp_) stamps
   * `req.cdsProjectKey` as a side effect; null when no/invalid key.
   */
  resolveAgentKey?: (req: Request) => unknown;
  /** HTTPS deployment flag; mirrors the value the auth routers use for Set-Cookie. */
  cookieSecure?: boolean;
  hostSessionCookies?: boolean;
  /** 由前置专用能力门禁验证；不授予用户/机器身份或通用内部权限。 */
  isPendingReplay?: (req: Request) => boolean;
  /** 与其他认证模式共用的接入白名单；路由仍核对原凭据或一次性轮询票据。 */
  isPublicRequest?: (req: Request) => boolean;
}) {
  const { authService, resolveAgentKey, isPendingReplay, cookieSecure = false, hostSessionCookies = false } = deps;

  return async function githubAuthMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
    // Always let public paths through — otherwise the login page can't
    // render assets before the user is authenticated.
    if (isPublicAgentSetupRoute(req.method, req.path) || isPublicPath(req.path) || deps.isPublicRequest?.(req)) {
      next();
      return;
    }

    if (isPendingReplay?.(req)) { next(); return; }

    const ssoIdentity = (req as Request & {
      cdsSsoIdentity?: {
        subject: string;
        username: string;
        displayName: string;
        email?: string | null;
      };
    }).cdsSsoIdentity;
    if (ssoIdentity) {
      const now = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
      const request = req as any;
      request._cdsCookieAuth = true;
      request.cdsUser = {
        id: `sso:${ssoIdentity.subject}`,
        githubId: -1,
        githubLogin: ssoIdentity.username,
        authProvider: 'sso',
        username: ssoIdentity.username,
        email: ssoIdentity.email ?? null,
        name: ssoIdentity.displayName,
        avatarUrl: null,
        orgs: [],
        orgsCheckedAt: now,
        // Ticket SSO proves a human identity, not a CDS ownership role.
        // Owner-only routes remain closed until an explicit role mapping exists.
        isSystemOwner: false,
        status: 'active',
        lastLoginAt: now,
        createdAt: now,
        updatedAt: now,
      };
      request.cdsSession = request.cdsSession || {
        id: `sso:${ssoIdentity.subject}`,
        token: '',
        userId: `sso:${ssoIdentity.subject}`,
        createdAt: now,
        expiresAt,
        lastSeenAt: now,
        orgsCheckedAt: now,
        userAgent: (req.headers['user-agent'] as string | undefined) ?? null,
        ipAddress: req.ip || null,
      };
      next();
      return;
    }

    const token = readBrowserCookie(req.headers.cookie, sessionCookieName(GH_SESSION_COOKIE, hostSessionCookies));
    const result = await authService.validateSession(token ?? null);

    if (!result) {
      // No valid human session — fall back to machine credentials (project /
      // global / static AI keys), exactly like the basic-auth gate. Cookie auth
      // takes precedence; keys only run when there is no session.
      const agentSession = resolveAgentKey?.(req);
      if (agentSession) {
        (req as unknown as { _aiSession?: unknown })._aiSession = agentSession;
        next();
        return;
      }
      if (wantsHtml(req)) {
        const redirect = encodeURIComponent(req.originalUrl || req.url || '/project-list');
        res.redirect(302, `/login?redirect=${redirect}`);
        return;
      }
      res.status(401).json({ error: 'unauthenticated', loginUrl: '/login' });
      return;
    }

    // Sliding renewal: the server-side session just moved its expiry out, so the
    // browser copy has to move with it — otherwise the cookie dies first and the
    // user is bounced to /login while a perfectly valid session is still on file.
    if (result.renewed && token) {
      res.setHeader('Set-Cookie', buildAccountSessionCookies(result.session, cookieSecure, hostSessionCookies));
    }

    // Attach the authenticated user onto the request for downstream handlers.
    (req as any).cdsUser = result.user;
    (req as any).cdsSession = result.session;
    next();
  };
}
