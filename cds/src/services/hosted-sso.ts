import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { getDomain } from 'tldts';
import type { Collection } from 'mongodb';
import type { CdsSession, CdsUser } from '../domain/auth.js';
import type { RouteRecord } from '../forwarder/types.js';
import { pathPrefixMatches } from '../forwarder/route-resolver.js';
import type { OidcArtifact } from '../infra/auth-store/oidc-store.js';
import { GH_SESSION_COOKIE, sessionCookieName } from '../routes/auth.js';
import { authCookie, readAuthCookie, trustedAuthOrigin } from '../routes/passkeys.js';
import type { AuthService } from './auth-service.js';
import { ExpiringTokens } from './expiring-tokens.js';
import { canHumanAccessProject, supportsHumanProjectGrant } from './human-project-access.js';
import type { StateService } from './state.js';
import { normalizeReleaseEnvironment } from './release-environment.js';
import type { BranchEntry, Project } from '../types.js';
import { bindingTimeoutMs, maxBindingBytes, previewLogin, readPreviewBinding } from './preview-login-check.js';
import type { ServerEventLogSink } from './server-event-log-store.js';
import { createExternalResponseAudit } from './standby-response-audit.js';
import { servingRuntime } from './service-runtime.js';
import { branchEntrypointDepsFromState, buildPublishedEntrypoints, resolveBranchEntrypointsEnv, resolvePrimaryPreviewUrl } from './preview-entrypoints.js';

const BROWSER_COOKIE = '__Host-cds-sso-browser';
const BROWSER_TTL = 30 * 24 * 3_600_000;
export const PROJECT_SITE_PREFIX = 'project:';

type Application = { callbackPath: string; loginPath: string };
export interface HostedSsoConfig {
  origin: string;
  revision: string;
  deniedUserIds: string[];
  suspended?: true;
  application?: Application;
}

export interface HostedSsoProjectPolicy {
  apiProfileId: string;
  application: Application;
  deniedUserIds: string[];
  revision: string;
  suspended?: true;
}

function hostedProjectSiteOrigin(state: StateService, branch: BranchEntry, previewHost: string | undefined, authority: URL): URL | null {
  const origin = trustedAuthOrigin(resolvePrimaryPreviewUrl(branch, state.getProject(branch.projectId), previewHost));
  return origin && isCommonSite(authority, origin) ? origin : null;
}

function standardPreview(policy?: HostedSsoProjectPolicy) {
  return policy && !policy.suspended && policy.application.loginPath === previewLogin.start
    && policy.application.callbackPath === previewLogin.callback;
}

/** Public discovery only. The issuer re-resolves the site, grant and route on each request. */
export function previewLoginHint(project: Project | undefined, branch: BranchEntry, previewSlug: string, previewHost?: string) {
  if (process.env.CDS_HOSTED_SSO_ENABLED !== '1' || !project || project.mirror || branch.deleting
    || project.id !== branch.projectId || !supportsHumanProjectGrant(project) || !standardPreview(project.hostedSso)) return;
  const authority = trustedAuthOrigin(process.env.CDS_PUBLIC_BASE_URL?.trim());
  // The publisher already resolved the canonical slug. Don't rescan all
  // branches, aliases and profiles to publish the primary document hint.
  const site = trustedAuthOrigin(buildPublishedEntrypoints({ previewHost, previewSlug, subdomains: [] }).previewUrl);
  if (site && authority && isCommonSite(authority, site)) return { host: site.host, issuer: authority.origin };
}

const hostedProjectEnvironmentKeys = [
  'CdsSso__Enabled', 'CdsSso__Issuer', 'CdsSso__ClientId', 'CdsSso__RedirectUri', 'CDS_PREVIEW_SSO_TRUST_GATEWAY',
];

export function hostedProjectDeploymentEnv(state: StateService, branch: BranchEntry, profileId: string,
  previewHost: string | undefined, authority: URL): Record<string, string> {
  const project = state.getProject(branch.projectId);
  const policy = project?.hostedSso;
  if (project?.mirror || !policy || policy.suspended || policy.apiProfileId !== profileId || branch.deleting) return {};
  const origin = hostedProjectSiteOrigin(state, branch, previewHost, authority);
  if (!origin) return {};
  return {
    CdsSso__Enabled: 'true',
    CdsSso__Issuer: new URL('/api/oidc', authority).href,
    CdsSso__ClientId: `cds-site:${branch.id}`,
    CdsSso__RedirectUri: new URL(policy.application.callbackPath, origin).href,
    CDS_PREVIEW_SSO_TRUST_GATEWAY: '1',
  };
}

export function hostedPreviewEntrypointsEnv(state: StateService, branch: BranchEntry, profileId: string,
  previewHost?: string): ReturnType<typeof resolveBranchEntrypointsEnv> {
  const entrypoints = resolveBranchEntrypointsEnv(branch, branchEntrypointDepsFromState(state, previewHost));
  const authority = process.env.CDS_HOSTED_SSO_ENABLED === '1' && trustedAuthOrigin(process.env.CDS_PUBLIC_BASE_URL?.trim());
  if (!authority) return entrypoints;
  if (!state.getProject(branch.projectId)?.hostedSso) return entrypoints;
  const hosted = hostedProjectDeploymentEnv(state, branch, profileId, previewHost, authority);
  return { reservedKeys: [...entrypoints.reservedKeys, ...hostedProjectEnvironmentKeys], env: { ...entrypoints.env, ...hosted } };
}

export type Site = {
  id: string;
  projectId: string;
  label: string;
  revision: string;
  origin: URL;
  deniedUserIds: string[];
  application: Application;
  scope?: 'project';
};

export type BrowserAccounts = { id?: string; sessions: Map<string, string>; preferences: Map<string, string> };
type Identity = { user: CdsUser; session: CdsSession; renewed?: boolean };

export function isCommonSite(issuer: URL, site: URL): boolean {
  const domain = getDomain(issuer.hostname, { allowPrivateDomains: true });
  return issuer.protocol === 'https:' && site.protocol === 'https:' && issuer.hostname !== site.hostname
    && Boolean(domain && domain === getDomain(site.hostname, { allowPrivateDomains: true }));
}

export function preferenceKey(site: Site): string {
  return createHash('sha256').update(`${site.id} ${site.origin.origin}`).digest('hex');
}

export function siteReturnPath(raw: string | null | undefined): string {
  if (!raw?.startsWith('/') || raw.startsWith('//') || /[\\\x00-\x1f]|%5c/i.test(raw)) return '/';
  const base = new URL('https://return.invalid');
  const url = new URL(raw, base);
  if (url.origin !== base.origin || url.pathname.startsWith('/_cds/')) return '/';
  return `${url.pathname}${url.search}`;
}

export function isApplicationPath(value: unknown): value is string {
  return typeof value === 'string' && value !== '/' && value === siteReturnPath(value) && !/[?#]/.test(value);
}

export class HostedSso {
  private readonly browsers = new ExpiringTokens<BrowserAccounts>(10_000);
  private readonly bindingChecks = new ExpiringTokens<{
    id: string; projectId: string; origin: string; revision: string; session: string;
    receipt?: { verified: boolean };
  }>(5_000);
  private liveChecks = 0;
  private readonly updatingSites = new Set<string>();
  private readonly updatingProjects = new Set<string>();
  private nextBrowserCleanup = 0;

  constructor(readonly authority: URL, private readonly stateSource: StateService | (() => StateService), private readonly auth: AuthService,
    private readonly routes: (host?: string) => RouteRecord[], private readonly persistence?: Collection<OidcArtifact>,
    private readonly previewHost?: string) {}

  private get state(): StateService {
    return typeof this.stateSource === 'function' ? this.stateSource() : this.stateSource;
  }

  private publishedBranch(host: string): string | undefined {
    const published = this.routes(host).filter(route => route.host.toLowerCase() === host && route.weight > 0);
    const branch = published[0]?.branchId;
    return branch && published.every(route => route.branchId === branch) ? branch : undefined;
  }

  originsForBranch(branchId: string): string[] {
    const candidates = new Set(this.routes().filter(route => route.branchId === branchId && route.weight > 0)
      .map(route => route.host.toLowerCase()));
    const origins = [];
    for (const host of candidates) {
      if (!/^[a-z0-9.-]+$/.test(host) || this.publishedBranch(host) !== branchId) continue;
      const origin = trustedAuthOrigin(`https://${host}`);
      if (origin && isCommonSite(this.authority, origin)) origins.push(origin.origin);
    }
    return origins;
  }

  previewAccessTarget(host: string) {
    const site = this.siteForHost(host);
    if (!site || site.scope === 'project') return undefined;
    const branch = this.state.getBranch(site.id);
    const project = this.state.getProject(site.projectId);
    if (!branch || branch.archive || branch.mirror || !project || project.mirror) return undefined;
    return { id: 'hosted:' + host, projectId: site.projectId, projectName: project.aliasName || project.name,
      branchId: site.id, branchName: branch.branch, pullRequest: branch.githubPrNumber ?? 0,
      origin: site.origin.origin, path: '/', deniedUserIds: site.deniedUserIds };
  }

  siteForHost(host: string): Site | undefined {
    const branch = this.publishedBranch(host);
    const site = branch ? this.site(branch) : undefined;
    return site?.origin.host === host ? site : undefined;
  }

  /** Public preview help only. This does not register a client or authorize a session. */
  previewSetup(host: string) {
    const id = this.publishedBranch(host);
    const branch = id && this.state.getBranch(id);
    if (!branch || branch.archive || branch.deleting || branch.mirror || this.updatingSites.has(branch.id)
      || this.updatingProjects.has(branch.projectId) || !this.originsForBranch(branch.id).includes(`https://${host}`)) return;
    const project = this.state.getProject(branch.projectId);
    if (!supportsHumanProjectGrant(project) || project.mirror) return;
    const registered = this.site(branch.id);
    if (registered) {
      // A second hostname must never inherit the first hostname's callback, session or permissions.
      if (registered.origin.host !== host) return { mode: 'portal', url: registered.origin.origin };
      return;
    }
    // A failed route check on an existing policy is not an invitation to overwrite it.
    if (project.hostedSso || branch.hostedSso) return;
    const primary = hostedProjectSiteOrigin(this.state, branch, this.previewHost, this.authority);
    if (!primary || this.publishedBranch(primary.host) !== branch.id) return;
    const settings = new URL('/cds-settings', this.authority);
    settings.searchParams.set('setupProject', project.id);
    settings.hash = 'auth';
    return { mode: 'project', url: settings.href };
  }

  configure(branchId: string, origin: URL, deniedUserIds: string[], application?: Application, suspended = false): HostedSsoConfig {
    const branch = this.state.getBranch(branchId);
    if (!branch || !supportsHumanProjectGrant(this.state.getProject(branch.projectId))) throw new Error('wrong_project');
    if (!isCommonSite(this.authority, origin)) throw new Error('wrong_origin');
    if (!this.originsForBranch(branchId).includes(origin.origin) && !(suspended && branch.hostedSso?.origin === origin.origin)) {
      throw new Error('unpublished_origin');
    }
    return { origin: origin.origin, deniedUserIds, revision: randomUUID(), application, ...(suspended ? { suspended: true } : {}) };
  }

  productionOrigin(projectId: string): URL | undefined {
    const targets = this.state.getReleaseTargets().filter(target => target.isEnabled && target.isCanonical !== false
      && normalizeReleaseEnvironment(target.environment) === 'production' && target.lifecycle !== 'archived' && target.ssh?.healthcheckUrl);
    const getOrigin = (address: string): URL | null => {
      try {
        const url = new URL(address);
        if (url.username || url.password) return null;
        return trustedAuthOrigin(url.origin);
      } catch {
        return null;
      }
    };

    const owned = targets.filter(target => target.projectId === projectId);
    if (owned.length !== 1) return undefined;
    const origin = getOrigin(owned[0].ssh!.healthcheckUrl);
    if (!origin || origin.origin === this.authority.origin
      || targets.some(target => target.projectId !== projectId && getOrigin(target.ssh!.healthcheckUrl)?.origin === origin.origin)) {
      return undefined;
    }
    return origin;
  }

  configureProject(project: Project, origin: URL, deniedUserIds: string[], application?: Application, suspended = false): HostedSsoConfig {
    if (!supportsHumanProjectGrant(project) || project.mirror) throw new Error('wrong_project');
    if (this.productionOrigin(project.id)?.origin !== origin.origin && !(suspended && project.productionHostedSso?.origin === origin.origin)) {
      throw new Error('unpublished_origin');
    }
    return { origin: origin.origin, deniedUserIds, revision: randomUUID(), application, ...(suspended ? { suspended: true } : {}) };
  }

  private projectSite(id: string): Site | undefined {
    const project = this.state.getProject(id.slice(PROJECT_SITE_PREFIX.length));
    const config = project?.productionHostedSso;
    if (!project || project.mirror || PROJECT_SITE_PREFIX + project.id !== id || !supportsHumanProjectGrant(project)
      || !config?.application || config.suspended || this.updatingSites.has(id)) return undefined;
    const origin = this.productionOrigin(project.id);
    const application = config.application;
    if (!origin || config.origin !== origin.origin || !isApplicationPath(application.loginPath)
      || !isApplicationPath(application.callbackPath) || application.loginPath === application.callbackPath) return undefined;
    return { id, projectId: project.id, label: project.aliasName || project.name, revision: config.revision, origin,
      deniedUserIds: config.deniedUserIds, application, scope: 'project' };
  }

  site(branchId: string): Site | undefined {
    if (branchId.startsWith(PROJECT_SITE_PREFIX)) return this.projectSite(branchId);
    const branch = this.state.getBranch(branchId);
    if (!branch || branch.deleting || this.updatingSites.has(branchId) || this.updatingProjects.has(branch.projectId)) return undefined;
    const project = this.state.getProject(branch.projectId);
    if (!supportsHumanProjectGrant(project) || project.mirror) return undefined;
    const policy = project.hostedSso;
    if (policy) {
      const origin = !policy.suspended && hostedProjectSiteOrigin(this.state, branch, this.previewHost, this.authority);
      if (!origin || this.publishedBranch(origin.host) !== branchId) return undefined;
      const paths = [policy.application.loginPath, policy.application.callbackPath];
      if (!paths.every(path => this.servedBy(origin.host, path, policy.apiProfileId))) return undefined;
      return { id: branch.id, projectId: branch.projectId, label: branch.branch, origin,
        revision: policy.revision, deniedUserIds: [...new Set([...policy.deniedUserIds, ...(branch.hostedSso?.deniedUserIds ?? [])])],
        application: policy.application };
    }
    const config = branch.hostedSso;
    if (!config?.application || config.suspended) return undefined;
    const origin = trustedAuthOrigin(config.origin);
    const app = config.application;
    if (!origin || !isCommonSite(this.authority, origin) || this.publishedBranch(origin.host) !== branchId
      || !isApplicationPath(app.loginPath) || !isApplicationPath(app.callbackPath) || app.loginPath === app.callbackPath) return undefined;
    return { id: branch.id, projectId: branch.projectId, label: branch.branch, revision: config.revision, origin,
      deniedUserIds: config.deniedUserIds, application: app };
  }

  googleRegistration(projectId: string, environment: 'preview' | 'production'): boolean {
    if (environment === 'preview') return !!standardPreview(this.state.getProject(projectId)?.hostedSso);
    const site = this.projectSite(PROJECT_SITE_PREFIX + projectId);
    return site?.application.loginPath === previewLogin.start && site.application.callbackPath === previewLogin.callback;
  }

  /** Only MAP's registered API may receive identity tickets, including after a route change. */
  googleSite(id: string, callback: string): Site | undefined {
    const site = this.site(id);
    if (!site || site.application.loginPath !== previewLogin.start || site.application.callbackPath !== previewLogin.callback) return;
    if (site.scope === 'project') return site;
    const branch = this.state.getBranch(id);
    const policy = this.state.getProject(site.projectId)?.hostedSso;
    if (!branch || branch.archive || branch.mirror || !policy || !standardPreview(policy)) return;
    const routes = this.bestRoutes(site.origin.host, callback);
    if (routes.length && routes.every(route => route.branchId === id && route.profileId === policy.apiProfileId)) return site;
  }

  private bestRoutes(host: string, path: string) {
    const matches = this.routes(host).filter(route => route.host.toLowerCase() === host && route.weight > 0
      && pathPrefixMatches(route.pathPrefix, path));
    const specificity = Math.max(...matches.map(route => (route.pathPrefix ?? '').length));
    return matches.filter(route => (route.pathPrefix ?? '').length === specificity);
  }

  private servedBy(host: string, path: string, profileId: string): boolean {
    const best = this.bestRoutes(host, path);
    return best.length > 0 && best.every(route => route.profileId === profileId);
  }

  private bindingPort(site: Site): number | undefined {
    const policy = this.state.getProject(site.projectId)?.hostedSso;
    if (site.scope === 'project' || !policy || !standardPreview(policy) || site.revision !== policy.revision) return;
    const svc = this.state.getBranch(site.id)?.services?.[policy.apiProfileId];
    const port = servingRuntime(svc)?.hostPort;
    if (!port || !Number.isInteger(port) || port < 10001 || port > 65535) return;
    for (const path of Object.values(previewLogin)) {
      const routes = this.bestRoutes(site.origin.host, path);
      const route = routes[0];
      if (routes.length !== 1 || route.branchId !== site.id || route.profileId !== policy.apiProfileId
        || route.replicaGroup || route.preserveHost || route.healthState !== 'running'
        || (route.upstreamHost ?? '127.0.0.1') !== '127.0.0.1' || route.upstreamPort !== port) return;
    }
    return port;
  }

  async updateProjectPolicy(projectId: string, policy: HostedSsoProjectPolicy): Promise<void> {
    const project = this.state.getProject(projectId);
    if (!project || this.updatingProjects.has(projectId)) throw new Error('site_update_in_progress');
    const previous = project.hostedSso;
    this.updatingProjects.add(projectId);
    try {
      this.state.updateProject(projectId, { hostedSso: policy });
      await this.state.flush();
    } catch (error) {
      this.state.updateProject(projectId, { hostedSso: previous });
      await this.state.flush();
      throw error;
    } finally {
      this.updatingProjects.delete(projectId);
    }
  }

  async updateSite(branchId: string, config: HostedSsoConfig): Promise<void> {
    const branch = this.state.getBranch(branchId);
    if (!branch || this.updatingSites.has(branchId)) throw new Error('site_update_in_progress');
    const previous = branch.hostedSso;
    this.updatingSites.add(branchId);
    branch.hostedSso = config;
    try {
      this.state.save();
      await this.state.flush();
    } catch (error) {
      branch.hostedSso = previous || { ...config, suspended: true };
      this.state.save();
      await this.state.flush();
      throw error;
    } finally {
      this.updatingSites.delete(branchId);
    }
  }

  async updateProjectSite(project: Project, config: HostedSsoConfig): Promise<void> {
    const id = PROJECT_SITE_PREFIX + project.id;
    if (this.updatingSites.has(id)) throw new Error('site_update_in_progress');
    const previous = project.productionHostedSso;
    this.updatingSites.add(id);
    try {
      this.state.updateProject(project.id, { productionHostedSso: config });
      await this.state.flush();
    } catch (error) {
      this.state.updateProject(project.id, { productionHostedSso: previous || { ...config, suspended: true } });
      await this.state.flush();
      throw error;
    } finally {
      this.updatingSites.delete(id);
    }
  }

  async authorized(site: Site, token: string | null, options?: { renew?: boolean }): Promise<Identity | null> {
    const identity = await this.auth.validateSession(token, { renew: false });
    const verified = this.authorizedIdentity(site, identity);
    if (!verified || options?.renew !== true) return verified ? { ...verified, renewed: false } : null;
    const renewed = await this.auth.validateSession(token, { renew: true });
    const rechecked = this.authorizedIdentity(site, renewed);
    return rechecked && renewed ? { ...rechecked, renewed: renewed.renewed } : null;
  }

  private authorizedIdentity(site: Site, identity: Identity | null): Identity | null {
    const live = this.site(site.id);
    if (!identity || live?.revision !== site.revision || live.deniedUserIds.includes(identity.user.id)) return null;
    const project = this.state.getProject(site.projectId);
    if (!supportsHumanProjectGrant(project) || !canHumanAccessProject({ cdsUser: identity.user, cdsSession: identity.session }, this.state, site.projectId)) return null;
    return identity;
  }

  // Only give a registered preview the next action. Never distinguish a
  // system session from a signed-in account without a project grant.
  async panelSession(site: Site, token: string | null, hasSystemSession: () => boolean, checkBinding = false,
    receipt?: { verified: boolean }) {
    const identity = await this.auth.validateSession(token, { renew: false });
    if (this.authorizedIdentity(site, identity)) {
      if (!checkBinding || !token || site.scope === 'project') return { ready: true };
      const ticket = this.bindingChecks.issue({ id: site.id, projectId: site.projectId,
        origin: site.origin.origin, revision: site.revision, session: token, receipt }, 30_000);
      return { ready: true, ticket };
    }
    return identity || hasSystemSession() ? { ready: false, switchAccount: true } : { ready: false };
  }

  // Eliminate the browser round trip, never the project's redemption of the
  // one-use challenge. No reusable credential or subject leaves this endpoint.
  async livePanelSession(site: Site, token: string | null, hasSystemSession: () => boolean,
    sink?: ServerEventLogSink | null, requestId?: string) {
    const port = this.bindingPort(site);
    if (!port || !sink?.recordImmediate || !sink.findRecent) return { ready: false, unsupported: true };
    if (this.liveChecks >= 32) return { ready: false, binding: 'retry' };
    this.liveChecks++;
    const receipt = { verified: false };
    let ticket: string | undefined;
    try {
      const session = await this.panelSession(site, token, hasSystemSession, true, receipt);
      if (!session.ready) return { ready: false, switchAccount: session.switchAccount === true };
      ticket = session.ticket;
      if (ticket && this.bindingPort(site) === port) {
        const profile = this.state.getProject(site.projectId)?.hostedSso?.apiProfileId;
        const runtime = profile ? servingRuntime(this.state.getBranch(site.id)?.services?.[profile]) : null;
        const started = Date.now();
        const result = await readPreviewBinding(port, site.origin, ticket);
        const current = () => this.site(site.id)?.origin.origin === site.origin.origin && this.bindingPort(site) === port;
        const accepted = result.state && receipt.verified && current() && await this.authorized(site, token);
        const scope = {
          businessRequestId: requestId && /^[a-f0-9-]{8,36}$/i.test(requestId) ? requestId : randomUUID(),
          projectId: site.projectId, remoteProjectId: site.id, policy: 'preview-login', dryRun: false,
          revision: site.revision, branchId: site.id, responseLimit: maxBindingBytes, declaredBytes: result.declaredBytes,
          profileId: profile, commitSha: runtime?.sourceCommitSha, challengeVerified: receipt.verified,
        };
        const audit = createExternalResponseAudit(sink, scope, {
          source: 'preview-login', action: 'preview.binding.response', message: '项目预览登录绑定校验',
        });
        try {
          await audit.record({
            ...result, peerId: site.id, method: 'POST', url: new URL(previewLogin.binding, site.origin).href,
            startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, timeoutMs: bindingTimeoutMs,
            json: { status: result.reason }, secrets: [ticket],
            localDecision: accepted ? 'success' : 'retry',
            error: accepted ? undefined : !result.state ? result.reason : !receipt.verified ? 'missing-redemption' :
              !current() ? 'route-changed' : 'authorization-changed',
          });
        } catch {
          return { ready: false, binding: 'retry' };
        }
        if (accepted && this.authorizedIdentity(site, accepted) && current()) {
          return { ready: true, binding: result.state,
            ...(result.state === 'linked' ? { loginPath: site.application.loginPath } : {}) };
        }
      }
      return { ready: false, binding: 'retry' };
    } finally {
      if (ticket) this.bindingChecks.read(ticket, true);
      this.liveChecks--;
    }
  }

  // Not a login grant. No access or refresh token is created by this check.
  async consumeBindingCheck(site: Site, ticket: unknown) {
    const check = this.bindingChecks.read(ticket, true);
    if (!check || site.scope === 'project' || site.id !== check.id || site.projectId !== check.projectId
      || site.revision !== check.revision || site.origin.origin !== check.origin) return;
    const identity = await this.authorized(site, check.session);
    if (identity) {
      if (check.receipt) check.receipt.verified = true;
      return { sub: identity.user.id, projectId: site.projectId };
    }
  }

  async browser(cookie: string | undefined): Promise<{ accounts: BrowserAccounts; newCookie?: string } | undefined> {
    const token = readAuthCookie(cookie, BROWSER_COOKIE);
    if (this.persistence) {
      const idFor = (value: string) => `Browser:${createHash('sha256').update(value).digest('hex')}`;
      const existing = token && await this.persistence.findOne({ _id: idFor(token), expiresAt: { $gt: new Date() } });
      if (existing && existing.browser) {
        let newCookie: string | undefined;
        if (!existing.expiresAt || existing.expiresAt.getTime() - Date.now() < BROWSER_TTL / 2) {
          await this.persistence.updateOne({ _id: existing._id }, { $set: { expiresAt: new Date(Date.now() + BROWSER_TTL) } });
          newCookie = authCookie(BROWSER_COOKIE, token, BROWSER_TTL / 1000);
        }
        return {
          accounts: {
            id: existing._id,
            sessions: new Map(Object.entries(existing.browser.sessions)),
            preferences: new Map(Object.entries(existing.browser.preferences)),
          },
          ...(newCookie ? { newCookie } : {}),
        };
      }
      const next = randomBytes(32).toString('base64url');
      const id = idFor(next);
      await this.persistence.insertOne({ _id: id, model: 'Browser', expiresAt: new Date(Date.now() + BROWSER_TTL),
        browser: { sessions: {}, preferences: {} } });
      if (Date.now() >= this.nextBrowserCleanup) {
        this.nextBrowserCleanup = Date.now() + 60_000;
        void this.persistence.deleteMany({ model: 'Browser', expiresAt: { $lte: new Date() } }).catch(() => undefined);
      }
      return { accounts: { id, sessions: new Map(), preferences: new Map() }, newCookie: authCookie(BROWSER_COOKIE, next, BROWSER_TTL / 1000) };
    }
    const existing = this.browsers.read(token);
    if (existing) return { accounts: existing };
    const accounts = { sessions: new Map<string, string>(), preferences: new Map<string, string>() };
    const next = this.browsers.issue(accounts, BROWSER_TTL);
    return next ? { accounts, newCookie: authCookie(BROWSER_COOKIE, next, BROWSER_TTL / 1000) } : undefined;
  }

  async rememberCurrent(accounts: BrowserAccounts, cookie: string | undefined): Promise<string | undefined> {
    const current = await this.auth.validateSession(readAuthCookie(cookie, sessionCookieName(GH_SESSION_COOKIE, true)), { renew: false });
    if (!current) return undefined;
    const userId = current.user.id;
    if (!accounts.sessions.has(userId) && accounts.sessions.size >= 16) return undefined;
    if (accounts.id && accounts.sessions.get(userId) !== current.session.token) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(userId)) return undefined;
      await this.persistence?.updateOne({ _id: accounts.id }, { $set: { [`browser.sessions.${userId}`]: current.session.token } });
    }
    accounts.sessions.set(userId, current.session.token);
    return userId;
  }

  async rememberSelection(accounts: BrowserAccounts, site: Site, userId: string): Promise<void> {
    const key = preferenceKey(site);
    if (accounts.preferences.get(key) === userId) return;
    if (accounts.id) await this.persistence?.updateOne({ _id: accounts.id }, { $set: { [`browser.preferences.${key}`]: userId } });
    accounts.preferences.set(key, userId);
  }

  async accountsForSite(accounts: BrowserAccounts, site: Site): Promise<CdsUser[]> {
    const users: CdsUser[] = [];
    for (const token of accounts.sessions.values()) {
      const identity = await this.authorized(site, token);
      if (identity) users.push(identity.user);
    }
    return users;
  }

}
