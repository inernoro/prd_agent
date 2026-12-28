/**
 * GitHub OAuth routes — P2 implementation.
 *
 * Endpoints:
 *   GET  /api/auth/github/login       → 302 to GitHub authorize URL
 *   GET  /api/auth/github/callback    → handles OAuth callback, creates session cookie
 *   POST /api/auth/logout             → destroys the session
 *   GET  /api/me                      → returns the current authenticated user
 *
 * These routes only become functional when CDS is started with
 *   CDS_AUTH_MODE=github
 *   CDS_GITHUB_CLIENT_ID=...
 *   CDS_GITHUB_CLIENT_SECRET=...
 *   CDS_ALLOWED_ORGS=org1,org2
 *
 * At other modes (`disabled` default, `basic` for legacy username/password),
 * the routes are NOT mounted — see server.ts.
 */

import { Router, type Request, type Response } from 'express';
import { isSystemAdministrator, type CdsSession } from '../domain/auth.js';
import { buildAccountSignoutCookie } from '../services/account-signout-proof.js';
import { AuthService, AuthServiceError } from '../services/auth-service.js';
import { GH_SESSION_COOKIE, LEGACY_SESSION_COOKIE, SSO_SESSION_COOKIE, readBrowserCookie, sessionCookieName } from '../services/browser-session-cookies.js';
export { GH_SESSION_COOKIE, LEGACY_SESSION_COOKIE, SSO_SESSION_COOKIE, sessionCookieName } from '../services/browser-session-cookies.js';

export interface AuthRouterDeps {
  authService: AuthService;
  /** Absolute public URL base (e.g. https://cds.example.com). Used for GitHub redirect_uri. */
  publicBaseUrl: string;
  /** Set to true for HTTPS environments; cookies get the Secure flag. */
  cookieSecure: boolean;
  /** Opt-in origin-bound browser sessions for the CDS passkey authority. */
  hostSessionCookies?: boolean;
}

/**
 * Session cookie with the same expiry as the server-side session. Exported so the
 * auth gate can re-issue it when a session slides forward (see github-auth.ts).
 */
export function buildSessionCookie(token: string, expiresAt: string, secure: boolean, hostSessionCookies = false): string {
  const maxAgeSec = Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
  const parts = [
    `${sessionCookieName(GH_SESSION_COOKIE, hostSessionCookies)}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
    `Expires=${new Date(expiresAt).toUTCString()}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function buildAccountSessionCookies(session: CdsSession, secure: boolean, hostSessionCookies = false): string[] {
  return [buildSessionCookie(session.token, session.expiresAt, secure, hostSessionCookies),
    buildAccountSignoutCookie(session, secure, hostSessionCookies)];
}

export function buildLogoutCookie(secure: boolean, hostSessionCookies = false): string {
  const parts = [
    `${sessionCookieName(GH_SESSION_COOKIE, hostSessionCookies)}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/** Clear the original environment-account cookie when another identity wins. */
export function buildLegacyLogoutCookie(secure: boolean, hostSessionCookies = false): string {
  return [
    `${sessionCookieName(LEGACY_SESSION_COOKIE, hostSessionCookies)}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

/** Clear the ticket-SSO cookie when another human identity provider wins. */
export function buildSsoLogoutCookie(secure: boolean, hostSessionCookies = false): string {
  return [
    `${sessionCookieName(SSO_SESSION_COOKIE, hostSessionCookies)}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

export function createAuthRouter(deps: AuthRouterDeps): Router {
  const router = Router();
  const { authService, publicBaseUrl, cookieSecure, hostSessionCookies = false } = deps;
  const sessionName = sessionCookieName(GH_SESSION_COOKIE, hostSessionCookies);
  const flowCookie = '__Host-cds-github-flow';
  const flowOptions = { path: '/', httpOnly: true, secure: true, sameSite: 'lax' as const };

  // The GitHub OAuth App must have this exact URL registered as a
  // callback URL. Kept as a constant here so admins know what to enter
  // in the GitHub Developer Settings screen.
  const redirectUri = `${publicBaseUrl.replace(/\/$/, '')}/api/auth/github/callback`;

  router.get('/auth/github/login', (req: Request, res: Response) => {
    const postLogin = typeof req.query.redirect === 'string' ? req.query.redirect : '/project-list';
    const { authorizeUrl, state } = authService.startLogin(redirectUri, postLogin);
    if (hostSessionCookies) res.cookie(flowCookie, state, { ...flowOptions, maxAge: 10 * 60_000 });
    res.redirect(302, authorizeUrl);
  });

  router.get('/auth/github/callback', async (req: Request, res: Response) => {
    const code = typeof req.query.code === 'string' ? req.query.code : null;
    const state = typeof req.query.state === 'string' ? req.query.state : null;
    if (!code || !state) {
      res.status(400).send(renderErrorPage('缺少 code 或 state 参数', '/login'));
      return;
    }
    if (hostSessionCookies && readBrowserCookie(req.headers.cookie, flowCookie) !== state) {
      res.status(400).send(renderErrorPage('登录链接无效或已过期，请重新发起登录。', '/login'));
      return;
    }
    if (hostSessionCookies) res.clearCookie(flowCookie, flowOptions);

    try {
      const result = await authService.handleCallback({
        code,
        state,
        redirectUri,
        userAgent: (req.headers['user-agent'] as string) || null,
        ipAddress:
          (req.headers['cf-connecting-ip'] as string) ||
          ((req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ?? null) ||
          req.ip ||
          null,
      });

      res.append('Set-Cookie', [
        ...buildAccountSessionCookies(result.session, cookieSecure, hostSessionCookies),
        buildLegacyLogoutCookie(cookieSecure, hostSessionCookies),
        buildSsoLogoutCookie(cookieSecure, hostSessionCookies),
      ]);
      res.redirect(302, result.redirect || '/project-list');
    } catch (err) {
      if (err instanceof AuthServiceError) {
        const status = err.code === 'org_not_allowed' || err.code === 'identity_detached' ? 403 : err.code === 'state_mismatch' ? 400 : 500;
        res.status(status).send(renderErrorPage(formatError(err), '/login'));
        return;
      }
      // eslint-disable-next-line no-console
      console.error('[auth] callback failed:', err);
      res.status(500).send(renderErrorPage('登录过程中发生未知错误，请稍后重试', '/login'));
    }
  });

  router.post('/auth/logout', async (req: Request, res: Response) => {
    const token = readBrowserCookie(req.headers.cookie, sessionName);
    if (token) {
      // Resolve the user before destroying the session so we can attribute the
      // logout activity record.
      // 会话马上要被删掉，不必也不该在这里滑动续期（更不可能重发 cookie）。
      const current = await authService.validateSession(token, { renew: false });
      await authService.logout(token);
      if (current) {
        await authService.recordActivity({
          userId: current.user.id,
          userLogin: current.user.username || current.user.githubLogin,
          action: 'logout',
          summary: '退出登录',
          ip:
            (req.headers['cf-connecting-ip'] as string) ||
            ((req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ?? null) ||
            req.ip ||
            null,
        });
      }
    }
    res.setHeader('Set-Cookie', [
      buildLogoutCookie(cookieSecure, hostSessionCookies),
      buildLegacyLogoutCookie(cookieSecure, hostSessionCookies),
      buildSsoLogoutCookie(cookieSecure, hostSessionCookies),
    ]);
    res.json({ ok: true });
  });

  router.get('/me', async (req: Request, res: Response) => {
    const ssoIdentity = (req as Request & {
      cdsSsoIdentity?: {
        subject: string;
        username: string;
        displayName: string;
        email?: string | null;
      };
      cdsSession?: { createdAt?: string; expiresAt?: string };
    }).cdsSsoIdentity;
    if (ssoIdentity) {
      const session = (req as Request & {
        cdsSession?: { createdAt?: string; expiresAt?: string };
      }).cdsSession;
      res.json({
        user: {
          id: `sso:${ssoIdentity.subject}`,
          githubLogin: ssoIdentity.username,
          username: ssoIdentity.username,
          authProvider: 'sso',
          name: ssoIdentity.displayName,
          email: ssoIdentity.email ?? null,
          avatarUrl: null,
          orgs: [],
          isSystemOwner: false,
        },
        session: {
          createdAt: session?.createdAt ?? null,
          expiresAt: session?.expiresAt ?? null,
        },
      });
      return;
    }
    const token = readBrowserCookie(req.headers.cookie, sessionName);
    const result = await authService.validateSession(token ?? null);
    if (!result) {
      res.status(401).json({ error: 'unauthenticated' });
      return;
    }
    const { user, session } = result;
    // 本 router 挂在鉴权中间件之前，所以 /api/me 触发的续期必须自己重发 cookie。
    // 漏掉的话：服务端过期时间被推后（后续中间件看到「还很新鲜」就不再续期），
    // 而浏览器那份 cookie 仍在原时间点死掉 —— 用户照样掉登录。
    if (result.renewed && token) {
      res.setHeader('Set-Cookie', buildAccountSessionCookies(session, cookieSecure, hostSessionCookies));
    }
    res.json({
      user: {
        id: user.id,
        githubLogin: user.githubLogin,
        username: user.username ?? null,
        authProvider: user.authProvider ?? 'github',
        name: user.name,
        email: user.email,
        avatarUrl: user.avatarUrl,
        orgs: user.orgs,
        isSystemOwner: isSystemAdministrator(user),
      },
      session: {
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
      },
    });
  });

  return router;
}

function formatError(err: AuthServiceError): string {
  switch (err.code) {
    case 'state_mismatch':
      return 'CSRF 校验失败：OAuth state token 无效或已过期，请重新登录';
    case 'invalid_state':
      return 'CSRF 校验失败：state 参数缺失';
    case 'org_not_allowed':
      return `账号未通过组织白名单：${err.message}`;
    case 'oauth_upstream':
      return `GitHub OAuth 流程失败：${err.message}`;
    case 'oauth_disabled':
      return '这台 CDS 未启用 GitHub OAuth';
    case 'bootstrap_failed':
      return `首次登录初始化失败：${err.message}`;
    case 'account_disabled':
      return '账号已被禁用，无法登录，请联系系统管理员';
    case 'identity_detached':
      return '使用另一种方式登录 CDS 后重新绑定 GitHub';
    default:
      return '登录失败';
  }
}

function renderErrorPage(message: string, retryUrl: string): string {
  const safe = message.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><title>登录失败</title>
<style>body{background:#131314;color:#f4f4f5;font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}.card{background:#1E1F20;border:1px solid rgba(255,255,255,0.12);border-radius:12px;padding:32px;max-width:480px;text-align:center}h1{font-size:18px;margin:0 0 12px;color:#f43f5e}p{font-size:13px;color:#a1a1aa;line-height:1.6;margin:0 0 20px}a{display:inline-block;padding:9px 18px;background:#10b981;color:#fff;border-radius:8px;text-decoration:none;font-size:13px;font-weight:600}a:hover{background:#059669}</style>
</head><body><div class="card"><h1>登录失败</h1><p>${safe}</p><a href="${retryUrl}">返回登录</a></div></body></html>`;
}
