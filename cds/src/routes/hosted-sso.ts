import { randomUUID } from 'node:crypto';
import { Router, urlencoded, type Request, type RequestHandler, type Response } from 'express';
import { buildAccountSessionCookies, GH_SESSION_COOKIE, sessionCookieName } from './auth.js';
import { GoogleSettings, GoogleSettingsError } from '../services/google-settings.js';
import { createHostedGoogleRouter, googleCallback } from './hosted-google.js';
import { isRecentAuthentication, readAuthCookie, trustedAuthOrigin } from './passkeys.js';
import { PROJECT_SITE_PREFIX, isApplicationPath, preferenceKey, siteReturnPath, type HostedSso, type Site } from '../services/hosted-sso.js';
import type { AuthService } from '../services/auth-service.js';
import type { ServerEventLogSink } from '../services/server-event-log-store.js';
import type { StateService } from '../services/state.js';
import { isSystemAdministrator, type CdsUser } from '../domain/auth.js';
import type { Collection } from 'mongodb';
import type Provider from 'oidc-provider';
import { loadOidcSigningMaterial, mongoOidcAdapter, OIDC_SESSION_SECONDS, type OidcArtifact } from '../infra/auth-store/oidc-store.js';
import { protectControlBrowser } from '../middleware/browser-origin.js';
import { supportsHumanProjectGrant } from '../services/human-project-access.js';

function escape(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

function page(res: Response, title: string, content: string, status = 200, returnOrigin?: URL): void {
  res.status(status).type('html');
  res.set('Referrer-Policy', 'same-origin');
  const formSites = returnOrigin ? `'self' ${returnOrigin.origin}` : "'self'";
  res.set('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; form-action ${formSites}; base-uri 'none'; frame-ancestors 'none'`);
  res.send(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>
    <style>
      :root{color-scheme:light dark;font:16px system-ui,sans-serif}
      body{margin:0;padding:2rem 1rem;background:Canvas;color:CanvasText}
      main{margin:10vh auto 0;max-width:29rem;border:1px solid GrayText;padding:1.6rem;border-radius:.85rem;overflow-wrap:anywhere}
      h1{margin:0 0 .7rem;font-size:1.4rem}p{line-height:1.55}form{display:grid;gap:.5rem;margin:1.3rem 0}
      button{font:inherit;text-align:left;min-height:2.75rem;padding:.45rem .7rem;cursor:pointer;border-radius:.45rem;border:1px solid GrayText}
      button small{display:block}a{color:LinkText}
    </style><main><h1>${escape(title)}</h1>${content}</main></html>`);
}

function accountPage(res: Response, site: Site, accounts: CdsUser[], target: string, retry: boolean): void {
  const login = `/login?choose_account=1&redirect=${encodeURIComponent(target)}`;
  const choices = accounts.map(user => `<button name="account" value="${escape(user.id)}">${escape(user.name)}<small>${escape(user.username || user.githubLogin)}</small></button>`).join('');
  const message = retry ? '<p>选定账号的会话已过期或访问权限已变更。请重新验证该账号，也可以选择其他有权访问的账号。</p>' : '';
  page(res, '选择 CDS 账号', `<p>登录到 <strong>${escape(site.origin.host)}</strong></p>${message}
    <form method="post" action="${escape(target)}">${choices}<button name="cancel" value="1">取消登录</button></form>
    <a href="${escape(login)}">使用其他 CDS 账号</a>`, 200, site.origin);
}

const CLIENT_PREFIX = 'cds-site:';
const INTERACTION_PATH = '/api/hosted-sso/interaction/';
const PANEL_SESSION_PATH = '/hosted-sso/panel/session';
const CURRENT_ACCOUNT_HINT = 'cds-current-account';
const PRODUCTION_READY_PATH = '/hosted-sso/project-ready';
const PRODUCTION_SESSION_PATH = '/hosted-sso/project-session';
export const OIDC_SESSION_MS = OIDC_SESSION_SECONDS * 1000;

function panelSessionSite(req: Request, sso: HostedSso): Site | undefined {
  if (req.get('x-cds-internal') === '1' || req.get('host')?.toLowerCase() !== sso.authority.host) return;
  const origin = trustedAuthOrigin(req.get('origin'));
  const site = origin && sso.siteForHost(origin.host);
  if (site && req.get('origin') === site.origin.origin) return site;
}

// Node fetch adds Sec-Fetch-Mode: cors even for backend requests. Accept that
// single transport header, never a browser context or forwarded credentials.
function isPanelBackChannel(req: Request): boolean {
  const headers = req.headers;
  if ('origin' in headers || 'referer' in headers || 'cookie' in headers) return false;
  return Object.keys(headers).every(name => !name.startsWith('sec-fetch-')
    || (name === 'sec-fetch-mode' && headers[name] === 'cors'));
}

export function protectHostedSsoControlBrowser(authority: URL, resolveSso: () => HostedSso | undefined,
  verifiedMember?: (req: Request) => boolean, handoffNavigation?: (req: Request) => boolean): RequestHandler {
  const protect = protectControlBrowser(authority, verifiedMember, handoffNavigation);
  return (req, res, next) => {
    // The registered preview can read only the panel action via CORS. All other
    // requests retain the control-plane origin and cookie boundary.
    if (req.method === 'GET' && req.path === `/api${PANEL_SESSION_PATH}`
      && req.get('sec-fetch-mode') === 'cors' && req.get('sec-fetch-site') === 'same-site') {
      const sso = resolveSso();
      if (sso && panelSessionSite(req, sso)) {
        res.set({ 'X-Frame-Options': 'SAMEORIGIN', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
        next();
        return;
      }
    }
    if (req.method === 'GET' && req.path === `/api${PRODUCTION_READY_PATH}`
      && req.get('sec-fetch-mode') === 'cors' && req.get('host') === authority.host) {
      const sso = resolveSso();
      const site = sso && clientSite(sso, req.query.client_id);
      if (site?.scope === 'project' && req.get('origin') === site.origin.origin) {
        res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff' });
        next();
        return;
      }
    }
    protect(req, res, next);
  };
}

async function createOidcProvider(sso: HostedSso, auth: AuthService, store: Collection<OidcArtifact>): Promise<Provider> {
  const { default: Provider, interactionPolicy } = await import('oidc-provider');
  const signing = await loadOidcSigningMaterial(store);
  const policy = interactionPolicy.base();
  policy.add(new interactionPolicy.Prompt({ name: 'select_account', requestable: true }), 0);
  policy.get('login')?.checks.add(new interactionPolicy.Check(
    'cds_site_account', 'Choose the account authorized for this site', ctx => !ctx.oidc.result?.login,
  ));
  const provider = new Provider(new URL('/api/oidc', sso.authority).toString(), {
    adapter: mongoOidcAdapter(store, clientId => {
      const site = clientSite(sso, clientId);
      if (!site?.application) return undefined;
      return {
        client_id: clientId, client_name: site.label,
        redirect_uris: [new URL(site.application.callbackPath, site.origin).toString()],
        response_types: ['code'], grant_types: ['authorization_code'],
        token_endpoint_auth_method: 'none', id_token_signed_response_alg: 'RS256',
      };
    }),
    jwks: { keys: [signing.jwk] },
    cookies: {
      keys: [signing.cookieKey],
      names: { session: '__Host-cds-oidc-session', interaction: '__Secure-cds-oidc-interaction', resume: '__Secure-cds-oidc-resume' },
      long: { path: '/', secure: true, sameSite: 'lax' },
      short: { secure: true, sameSite: 'lax' },
    },
    interactions: { policy, url: (_ctx, interaction) => `${INTERACTION_PATH}${interaction.uid}` },
    features: { devInteractions: { enabled: false }, userinfo: { enabled: true }, resourceIndicators: { enabled: false } },
    responseTypes: ['code'], scopes: ['openid', 'profile'], claims: { openid: ['sub'], profile: ['preferred_username'] },
    pkce: { required: () => true },
    // The provider's browser session changes when another site selects a different account.
    // Site grants are checked against their own CDS session in findAccount.
    expiresWithSession: () => false,
    ttl: { AuthorizationCode: 60, IdToken: 120, AccessToken: OIDC_SESSION_MS / 1000, Grant: OIDC_SESSION_MS / 1000,
      Interaction: 300, Session: OIDC_SESSION_MS / 1000 },
    async findAccount(ctx, userId, token) {
      let user: CdsUser | null | undefined;
      if (token) {
        const grant = token.grantId ? await store.findOne({ _id: `Binding:${token.grantId}`, expiresAt: { $gt: new Date() } }) : null;
        const binding = grant?.authorization;
        const site = binding ? sso.site(binding.siteId) : undefined;
        if (!binding || !site?.application || site.revision !== binding.revision || ctx.oidc.client?.clientId !== `${CLIENT_PREFIX}${site.id}`) return undefined;
        // 后台 UserInfo 校验无法向用户浏览器下发 Set-Cookie，此处不消费续期窗口，避免浏览器 Cookie 错过滑动刷新。
        const verified = await sso.authorized(site, binding.cdsToken);
        if (verified?.user.id !== userId) return undefined;
        user = verified.user;
      } else {
        user = await auth.findUserById(userId);
        if (user?.status !== 'active') return undefined;
      }
      const username = user.username || user.githubLogin;
      return { accountId: userId, claims: () => ({ sub: userId, preferred_username: username }) };
    },
  });
  provider.proxy = true;
  return provider;
}

function clientSite(sso: HostedSso, client: unknown): Site | undefined {
  return typeof client === 'string' && client.startsWith(CLIENT_PREFIX) ? sso.site(client.slice(CLIENT_PREFIX.length)) : undefined;
}

export function createHostedSsoRouter(deps: {
  sso: HostedSso;
  bindingAudit?: ServerEventLogSink | null;
  auth: AuthService;
  state: StateService;
  accepting: () => boolean;
  hasSystemSession?: (req: Request) => boolean;
  oidcStore?: Collection<OidcArtifact>;
  repoRoot?: string;
}): Router {
  const { sso, auth, state } = deps;
  const oidcStore = Number(process.versions.node.split('.')[0]) >= 22 ? deps.oidcStore : undefined;
  const router = Router();
  const primaryHost = (req: Request): boolean => deps.accepting() && req.get('x-cds-internal') !== '1'
    && req.get('host')?.toLowerCase() === sso.authority.host;
  const validate = (req: Request) => auth.validateSession(readAuthCookie(req.get('cookie'), sessionCookieName(GH_SESSION_COOKIE, true)), { renew: false });

  router.use(['/hosted-sso', '/oidc'], (_req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin' });
    res.locals.cdsSuppressRequestBodyLog = true;
    next();
  });

  if (oidcStore) {
    const settings = new GoogleSettings(oidcStore, sso.authority.origin, deps.repoRoot);
    router.use('/hosted-sso/google', createHostedGoogleRouter({
      sso, store: oidcStore, primaryHost, backChannel: isPanelBackChannel, clientPrefix: CLIENT_PREFIX, settings,
    }));

    // The standalone identity replica accepts only the login endpoints. Settings are managed on the controller.
    const manage: RequestHandler = (req, res) => { void (async () => {
      const write = req.method === 'PUT';
      const verified = primaryHost(req) && (!write || req.get('origin') === sso.authority.origin) ? await validate(req) : null;
      if (!verified || !isSystemAdministrator(verified.user)) {
        res.status(403).json({ error: '请使用 CDS 系统管理员账号管理 Google 登录。' }); return;
      }
      if (write && !isRecentAuthentication(verified.session, true) &&
        !(verified.user.authProvider === 'local' && !verified.user.temporaryPassword && isRecentAuthentication(verified.session, false))) {
        res.status(403).json({ code: 'fresh_owner_login_required', error: '请先用通行密钥验证身份或重新登录管理员账号，再保存 Google 配置。' });
        return;
      }
      const { projectId, environment } = req.params;
      const project = state.getProject(projectId);
      if (!supportsHumanProjectGrant(project) || project.id !== projectId || project.mirror
        || (environment !== 'preview' && environment !== 'production')) {
        res.status(404).json({ error: '找不到对应的项目或环境，请刷新项目列表。' }); return;
      }
      const config = write ? await settings.save(projectId, environment, req.body) : await settings.describe(projectId, environment);
      if (write) await auth.recordActivity({
        userId: verified.user.id, userLogin: verified.user.username || verified.user.githubLogin,
        action: 'hosted-sso.configure-google', targetType: 'project', targetId: projectId,
        summary: (config.enabled ? '启用' : '暂停') + (environment === 'preview' ? '分支预览' : '正式环境') + ' Google 登录',
      });
      res.json({ ...config, callback: googleCallback(sso.authority), registered: sso.googleRegistration(projectId, environment) });
    })().catch(error => {
      if (error instanceof GoogleSettingsError) { res.status(error.status).json({ error: error.message }); return; }
      res.status(503).json({ error: '暂时无法确认配置，请重新读取。若仍失败，请检查认证存储和加密密钥。' });
    }); };
    router.get('/hosted-sso/google/settings/:projectId/:environment', manage);
    router.put('/hosted-sso/google/settings/:projectId/:environment', manage);
  }

  // Only the preview proxy supplies this source host. These public responses
  // never carry a browser session or a CDS identity.
  function panelHost(req: Request): string | undefined {
    if (!oidcStore || !deps.accepting() || req.get('x-cds-internal') !== '1'
      || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '')) return;
    return req.get('x-cds-source-host')?.toLowerCase();
  }

  function panelSite(req: Request): Site | undefined {
    const host = panelHost(req);
    return host ? sso.siteForHost(host) : undefined;
  }

  router.get('/hosted-sso/panel/status', (req, res) => {
    const host = panelHost(req);
    const site = host && sso.siteForHost(host);
    res.json(site ? { enabled: true, panelBinding: true, sessionCheckUrl: new URL(`/api${PANEL_SESSION_PATH}`, sso.authority).href }
      : { enabled: false, setup: host ? sso.previewSetup(host) : undefined });
  });

  router.get(PANEL_SESSION_PATH, (req, res, next) => { void (async () => {
    res.vary('Origin');
    const site = panelSessionSite(req, sso);
    if (!oidcStore || !deps.accepting() || !site) {
      res.sendStatus(403);
      return;
    }
    res.set('Access-Control-Allow-Origin', site.origin.origin);
    res.set('Access-Control-Allow-Credentials', 'true');
    const token = readAuthCookie(req.get('cookie'), sessionCookieName(GH_SESSION_COOKIE, true));
    const hasSystemSession = () => deps.hasSystemSession?.(req) === true;
    res.json(req.query.bindingCheck === 'live'
      ? await sso.livePanelSession(site, token, hasSystemSession, deps.bindingAudit, res.locals.cdsRequestId)
      : await sso.panelSession(site, token, hasSystemSession, req.query.bindingCheck === '1'));
  })().catch(next); });

  // Back channel only. Do not expose a CDS subject to a browser or accept
  // a browser cookie, a caller-supplied identity or the production client.
  router.post('/hosted-sso/panel/check', (req, res, next) => { void (async () => {
    if (!oidcStore || !primaryHost(req) || !isPanelBackChannel(req)
      || !req.is('application/json')) { res.sendStatus(403); return; }
    const site = clientSite(sso, req.body?.clientId);
    if (!site?.application || site.scope === 'project'
      || req.body.redirectUri !== new URL(site.application.callbackPath, site.origin).href) {
      res.sendStatus(403); return;
    }
    const result = await sso.consumeBindingCheck(site, req.body.ticket);
    if (!result) { res.sendStatus(403); return; }
    res.json(result);
  })().catch(next); });

  router.get('/hosted-sso/panel/start', (req, res) => {
    const site = panelSite(req);
    if (!site) {
      res.status(404).json({ error: '项目尚未开启 CDS 登录，请使用项目提供的登录方式。' });
      return;
    }
    const login = new URL(site.application.loginPath, site.origin);
    const back = siteReturnPath(typeof req.query.returnUrl === 'string' ? req.query.returnUrl : '/');
    const path = back.split('?')[0];
    login.searchParams.set('returnUrl', path === site.application.loginPath || path === site.application.callbackPath ? '/' : back);
    if (req.query.switchAccount === 'true') login.searchParams.set('switchAccount', 'true');
    res.redirect(303, login.pathname + login.search);
  });

  router.get(PRODUCTION_READY_PATH, (req, res) => {
    const site = oidcStore && primaryHost(req) && clientSite(sso, req.query.client_id);
    if (!site || site.scope !== 'project' || req.get('origin') !== site.origin.origin) { res.sendStatus(404); return; }
    res.vary('Origin');
    res.set('Access-Control-Allow-Origin', site.origin.origin);
    res.json({ enabled: true });
  });

  router.get(PRODUCTION_SESSION_PATH, (req, res, next) => { void (async () => {
    const site = oidcStore && primaryHost(req) && clientSite(sso, req.query.client_id);
    const state = req.query.state;
    if (!site || site.scope !== 'project' || req.get('sec-fetch-mode') !== 'navigate'
      || req.get('sec-fetch-dest') !== 'document' || typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state)) {
      res.sendStatus(404);
      return;
    }
    const token = readAuthCookie(req.get('cookie'), sessionCookieName(GH_SESSION_COOKIE, true));
    const ready = Boolean(await sso.authorized(site, token));
    const redirect = new URL(site.application.callbackPath + '/status', site.origin);
    redirect.searchParams.set('state', state);
    redirect.searchParams.set('ready', ready ? '1' : '0');
    res.set('Referrer-Policy', 'no-referrer');
    res.redirect(303, redirect.toString());
  })().catch(next); });

  if (oidcStore) {
    const store = oidcStore;
    let initializing: Promise<Provider> | undefined;
    const provider = () => (initializing ??= createOidcProvider(sso, auth, store).catch(error => { initializing = undefined; throw error; }));
    router.use('/oidc', (req, res, next) => {
      if (!primaryHost(req)) { res.sendStatus(404); return; }
      void provider().then(instance => instance.callback()(req, res)).catch(next);
    });
    const interaction = async (req: Request, res: Response): Promise<void> => {
      if (!primaryHost(req) || (req.method === 'POST' && req.get('origin') !== sso.authority.origin)) { res.sendStatus(403); return; }
      const instance = await provider();
      let detail;
      try { detail = await instance.interactionDetails(req, res); }
      catch (error) {
        const { errors } = await import('oidc-provider');
        if (!(error instanceof errors.SessionNotFound)) throw error;
        page(res, '站点登录链接已失效', '<p>请返回原站点并重新登录。</p>', 400);
        return;
      }
      const site = clientSite(sso, detail.params.client_id);
      if (detail.uid !== req.params.id || !site?.application
        || detail.params.redirect_uri !== new URL(site.application.callbackPath, site.origin).toString()) { res.sendStatus(403); return; }
      if (req.method === 'POST' && req.body?.cancel === '1') {
        await instance.interactionFinished(req, res, { error: 'access_denied', error_description: 'The user cancelled sign-in' }, { mergeWithLastSubmission: false });
        return;
      }
      const browser = await sso.browser(req.get('cookie'));
      if (!browser) { res.sendStatus(429); return; }
      if (browser.newCookie) res.append('Set-Cookie', browser.newCookie);
      const current = await sso.rememberCurrent(browser.accounts, req.get('cookie'));
      const prompts = typeof detail.params.prompt === 'string' ? detail.params.prompt.split(/\s+/) : [];
      const reauthenticate = prompts.includes('login');
      const selectExplicitly = reauthenticate || prompts.includes('select_account');
      const automatic = detail.params.login_hint === CURRENT_ACCOUNT_HINT ? current : browser.accounts.preferences.get(preferenceKey(site));
      const selected = req.method === 'POST' ? req.body?.account : selectExplicitly ? undefined : automatic;
      const activeBrowserToken = readAuthCookie(req.get('cookie'), sessionCookieName(GH_SESSION_COOKIE, true));
      if (typeof selected === 'string') {
        const cdsToken = browser.accounts.sessions.get(selected);
        const verified = cdsToken && await sso.authorized(site, cdsToken, { renew: cdsToken === activeBrowserToken });
        if (cdsToken && verified) {
          if (verified.renewed && cdsToken === activeBrowserToken) {
            for (const cookie of buildAccountSessionCookies(verified.session, true, true)) res.append('Set-Cookie', cookie);
          }
          const authenticatedAt = Math.floor(Date.parse(verified.session.createdAt) / 1000);
          const maxAge = detail.params.max_age === undefined ? undefined : Number(detail.params.max_age);
          const freshEnough = maxAge === 0 || reauthenticate
            ? authenticatedAt >= (detail.iat ?? 0)
            : maxAge === undefined || Math.floor(Date.now() / 1000) - authenticatedAt <= maxAge;
          if (!freshEnough) {
            const path = `${INTERACTION_PATH}${encodeURIComponent(detail.uid)}`;
            accountPage(res, site, [], path, true);
            return;
          }
          const grant = new instance.Grant({ accountId: selected, clientId: `${CLIENT_PREFIX}${site.id}` });
          const requested = typeof detail.params.scope === 'string' ? detail.params.scope.split(/\s+/) : [];
          grant.addOIDCScope(requested.includes('profile') ? 'openid profile' : 'openid');
          const grantId = await grant.save();
          await store.insertOne({ _id: `Binding:${grantId}`, expiresAt: new Date(Date.now() + OIDC_SESSION_MS),
            authorization: { siteId: site.id, revision: site.revision, cdsToken } });
          await sso.rememberSelection(browser.accounts, site, selected);
          await auth.recordActivity({ userId: selected, userLogin: verified.user.username || verified.user.githubLogin,
            action: 'hosted-sso.authorize', targetType: site.scope === 'project' ? 'project' : 'branch', targetId: site.scope === 'project' ? site.projectId : site.id, summary: '授权登录站点账号' });
          await instance.interactionFinished(req, res, { login: { accountId: selected, ts: authenticatedAt, remember: false }, consent: { grantId },
            ...(prompts.includes('select_account') ? { select_account: {} } : {}) }, { mergeWithLastSubmission: false });
          return;
        }
      }
      const accounts = await sso.accountsForSite(browser.accounts, site);
      accountPage(res, site, accounts, `${INTERACTION_PATH}${encodeURIComponent(detail.uid)}`, Boolean(selected));
    };
    router.get('/hosted-sso/interaction/:id', (req, res, next) => { void interaction(req, res).catch(next); });
    router.post('/hosted-sso/interaction/:id', urlencoded({ extended: false, limit: '8kb', inflate: false }), (req, res, next) => { void interaction(req, res).catch(next); });
  }

  router.get('/hosted-sso/sites', (req, res, next) => { void (async () => {
    const verified = primaryHost(req) ? await validate(req) : null;
    if (!verified || !isSystemAdministrator(verified.user)) { res.sendStatus(403); return; }
    const users = (await auth.listUsers()).map(user => ({ id: user.id, name: user.name, username: user.username ?? user.githubLogin }));
    const projects = state.getProjects().flatMap(project => {
      if (project.mirror) return [];
      const origin = sso.productionOrigin(project.id);
      if (!origin && !project.productionHostedSso) return [];
      const id = PROJECT_SITE_PREFIX + project.id;
      return [{
        id, scope: 'project', name: project.aliasName || project.name, projectId: project.id,
        origins: origin ? [origin.origin] : [], config: project.productionHostedSso ?? null,
        clientId: CLIENT_PREFIX + id,
      }];
    });
    res.json({ sites: [...projects, ...state.getAllBranches().filter(branch => branch.hostedSso || sso.originsForBranch(branch.id).length > 0).map(branch => ({
      id: branch.id, name: branch.branch, projectId: branch.projectId, origins: sso.originsForBranch(branch.id), config: branch.hostedSso ?? null,
      clientId: `${CLIENT_PREFIX}${branch.id}`,
    }))], projects: state.getProjects().filter(project => supportsHumanProjectGrant(project) && !project.mirror).map(project => ({
      id: project.id, name: project.aliasName || project.name, policy: project.hostedSso ?? null,
      profiles: state.getBuildProfiles().filter(profile => profile.projectId === project.id)
        .map(profile => ({ id: profile.id, name: profile.name })),
    })), users, issuer: oidcStore ? new URL('/api/oidc', sso.authority).toString() : null });
  })().catch(next); });

  router.put('/hosted-sso/projects/:projectId', (req, res, next) => { void (async () => {
    const verified = primaryHost(req) && req.get('origin') === sso.authority.origin ? await validate(req) : null;
    if (!verified || !isSystemAdministrator(verified.user)) {
      res.status(403).json({ error: '请使用 CDS 系统管理员账号审批项目接入。', code: 'hosted_sso_owner_required' });
      return;
    }
    const freshLocal = verified.user.authProvider === 'local' && !verified.user.temporaryPassword
      && isRecentAuthentication(verified.session, false);
    if (!freshLocal && !isRecentAuthentication(verified.session, true)) {
      res.status(403).json({ error: '请重新登录系统管理员账号，再保存项目登录授权。', code: 'fresh_owner_login_required' });
      return;
    }
    const project = state.getProject(req.params.projectId);
    if (!supportsHumanProjectGrant(project) || project.id !== req.params.projectId || project.mirror) {
      res.status(404).json({ error: '找不到可接入的项目，请刷新后重试。' });
      return;
    }
    const { apiProfileId, application, deniedUserIds, suspended } = req.body ?? {};
    const profileExists = state.getBuildProfiles().some(profile => profile.projectId === project.id && profile.id === apiProfileId);
    if (!oidcStore || !profileExists || !isApplicationPath(application?.loginPath)
      || !isApplicationPath(application?.callbackPath) || application.loginPath === application.callbackPath
      || !Array.isArray(deniedUserIds) || deniedUserIds.some(id => typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id))) {
      res.status(400).json({ error: '请核对项目的登录服务、登录路径和回调路径。' });
      return;
    }
    await sso.updateProjectPolicy(project.id, { apiProfileId, application: {
      loginPath: application.loginPath, callbackPath: application.callbackPath,
    }, deniedUserIds: [...new Set<string>(deniedUserIds)], revision: randomUUID(), ...(suspended === true ? { suspended: true } : {}) });
    await auth.recordActivity({ userId: verified.user.id, userLogin: verified.user.username || verified.user.githubLogin,
      action: 'hosted-sso.configure-project', targetType: 'project', targetId: project.id,
      summary: suspended === true ? '暂停项目预览 CDS 登录' : '批准项目预览 CDS 登录' });
    res.json({ success: true });
  })().catch(next); });

  router.put('/hosted-sso/sites/:siteId', (req, res, next) => { void (async () => {
    const verified = primaryHost(req) && req.get('origin') === sso.authority.origin ? await validate(req) : null;
    const siteId = req.params.siteId;
    const projectScoped = siteId.startsWith(PROJECT_SITE_PREFIX);
    const freshPasswordOwner = verified && isSystemAdministrator(verified.user) && verified.user.authProvider === 'local'
      && !verified.user.temporaryPassword && isRecentAuthentication(verified.session, false);
    const freshPasskeyOwner = verified && isSystemAdministrator(verified.user) && isRecentAuthentication(verified.session, true);
    if (!freshPasskeyOwner && !(projectScoped && freshPasswordOwner)) {
      res.status(403).json(projectScoped
        ? { error: '请重新登录个人系统管理员账号，再保存项目登录授权。', code: 'fresh_owner_login_required' }
        : { error: '请先在 CDS 用户菜单重新验证通行密钥，再修改站点授权。', code: 'passkey_verification_required' });
      return;
    }
    const project = projectScoped ? state.getProject(siteId.slice(PROJECT_SITE_PREFIX.length)) : undefined;
    const branch = projectScoped ? undefined : state.getBranch(siteId);
    if (!branch && !project) { res.status(404).json({ error: '找不到对应的项目或分支，请刷新站点列表。' }); return; }
    const origin = trustedAuthOrigin(req.body?.origin);
    const denied = req.body?.deniedUserIds;
    const suspended = req.body?.suspended === true;
    if (!oidcStore || !origin || !Array.isArray(denied)
      || denied.some(id => typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id))) {
      res.status(400).json({ error: '请选择当前项目的托管入口和有效账号。' });
      return;
    }
    const app = req.body?.application;
    if ((!suspended || app) && (!isApplicationPath(app?.callbackPath) || !isApplicationPath(app?.loginPath) || app.callbackPath === app.loginPath)) {
      res.status(400).json({ error: '请填写项目实现的站内登录路径和回调路径。' });
      return;
    }
    let config;
    try {
      const application = app ? { callbackPath: app.callbackPath, loginPath: app.loginPath } : undefined;
      const deniedUserIds = [...new Set<string>(denied)];
      config = project ? sso.configureProject(project, origin, deniedUserIds, application, suspended)
        : sso.configure(branch!.id, origin, deniedUserIds, application, suspended);
    } catch {
      res.status(409).json({ error: project
        ? '请选择项目正式发布目标的 HTTPS 入口。'
        : '请选择与 CDS 同注册域、正在发布且支持项目成员授权的 HTTPS 入口。' });
      return;
    }
    if (project) await sso.updateProjectSite(project, config);
    else await sso.updateSite(branch!.id, config);
    await auth.recordActivity({ userId: verified!.user.id, userLogin: verified!.user.username || verified!.user.githubLogin,
      action: 'hosted-sso.configure', targetType: project ? 'project' : 'branch', targetId: project?.id ?? siteId,
      summary: suspended ? '暂停站点 CDS 登录' : '更新托管站点登录授权' });
    res.json({ success: true });
  })().catch(next); });

  return router;
}
