/** Standalone identity origin behind a private active/backup ingress. No index.ts, workers or deployment credentials. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { MongoNetworkError, MongoServerError, MongoServerSelectionError } from 'mongodb';
import express from 'express';
import { toPublicUser } from './domain/auth.js';
import type { RouteRecord } from './forwarder/types.js';
import { RealAuthMongoHandle } from './infra/auth-store/mongo-handle.js';
import { MongoAuthStore } from './infra/auth-store/mongo-store.js';
import { GH_SESSION_COOKIE, sessionCookieName } from './routes/auth.js';
import { createCredentialSelfCheckRouter } from './routes/credential-self-check.js';
import { createAuthLocalRouter } from './routes/auth-local.js';
import { createHostedSsoRouter, protectHostedSsoControlBrowser } from './routes/hosted-sso.js';
import { readAuthCookie, trustedAuthOrigin } from './routes/passkeys.js';
import { clusterAgentDiscovery, clusterIdentityResolver } from './server.js';
import { AuthService } from './services/auth-service.js';
import { ClusterIdentityService } from './services/cluster-identity.js';
import { HostedSso } from './services/hosted-sso.js';
import { IdentityQuorum, type IdentityView } from './services/identity-quorum.js';
import { StateService } from './services/state.js';

const DISCOVERY = '/api/cluster/identity/status';
const GET = new Set([DISCOVERY, '/api/credentials/self-check', '/login', '/login.html', '/api/auth/public-status', '/api/auth/bootstrap-status',
  '/api/auth/sign-in-notice', '/api/auth/status', '/api/me', '/api/cluster/identity/login', '/api/hosted-sso/panel/status',
  '/api/hosted-sso/panel/session', '/api/hosted-sso/panel/start',
  '/api/hosted-sso/google/ready', '/api/hosted-sso/google/authorize', '/api/hosted-sso/google/callback']);
const POST = new Set(['/api/auth/login', '/api/auth/logout', '/api/cluster/identity/resolve',
  '/api/cluster/identity/exchange', '/api/hosted-sso/panel/check', '/api/hosted-sso/google/exchange']);

// The same dashboard uses /_cds/api when it is served at a real hostname.
// Normalize *before* the exact path, origin and browser checks like createServer.
export function dashboardUrl(url: string): string {
  return url.startsWith('/_cds/api/') ? url.slice('/_cds'.length) : url;
}

export function identityEndpoint(method: string, pathname: string) {
  if (method !== 'GET' && method !== 'POST') return false;
  return (method === 'GET' ? GET : POST).has(pathname)
    || /^\/api\/hosted-sso\/interaction\/[A-Za-z0-9_-]+$/.test(pathname)
    || /^\/api\/oidc\/(?:[.\w-]+\/)*[.\w-]+$/.test(pathname) && !pathname.includes('..');
}

export async function publishedRoutes(file: string): Promise<RouteRecord[]> {
  // Use the local forwarder's actual, atomically published routing table.
  // Never keep authorizing a removed host from the enrollment record.
  const data = JSON.parse(await readFile(file, 'utf8'));
  const routes: RouteRecord[] = Array.isArray(data) ? data : data?.routes;
  if (!Array.isArray(routes) || routes.some(r => !r || typeof r.host !== 'string'
      || !Number.isFinite(r.weight) || (r.pathPrefix != null && typeof r.pathPrefix !== 'string'))) {
    throw new Error('identity_replica_invalid_routes');
  }
  return routes;
}

type ReplicaOptions = {
  origin: string; repoRoot: string; webDist: string; previewHost: string; routesFile: string;
};

function replicaConfig(options: ReplicaOptions) {
  const issuer = trustedAuthOrigin(options.origin);
  if (!issuer || issuer.protocol !== 'https:' || issuer.origin !== options.origin || Number(process.versions.node.split('.')[0]) < 22
      || process.env.AI_ACCESS_KEY || process.env.CDS_AI_ACCESS_KEY || process.env.CDS_PASSWORD) {
    throw new Error('identity_replica_invalid_runtime');
  }
  const empty = StateService.identityView({});
  const cluster = new ClusterIdentityService(options.repoRoot, empty);
  const config = cluster.getConfig();
  if (config?.role !== 'authority' || !config.members.length || config.members.some(member => !member.url.startsWith('https://'))) {
    throw new Error('identity_replica_requires_authority');
  }
  return { issuer, empty, cluster, config };
}

/** Election or replication catch-up can outlast the driver's first selection.
 * No listener opens until a fresh enrollment and quorum check have succeeded. */
export async function waitForIdentityDatabase<T>(check: () => Promise<T>, sleep = (ms: number) => delay(ms)): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await check(); }
    catch (error) {
      const transient = error instanceof MongoServerSelectionError || error instanceof MongoNetworkError
        || (error instanceof MongoServerError && (error.hasErrorLabel('TransientTransactionError')
          || [50, 64, 91, 189, 10107, 11602, 13435].includes(Number(error.code))));
      if (!transient || attempt >= 8) throw error;
      console.warn('身份库暂未就绪，等待选举或连接恢复后重新校验。');
      await sleep(Math.min(1000 * 2 ** attempt, 5000));
    }
  }
}

export async function createIdentityReplica(quorum: IdentityQuorum, options: ReplicaOptions): Promise<express.Express> {
  const { issuer, empty, cluster, config } = replicaConfig(options);
  const db = await waitForIdentityDatabase(async () => {
    const database = await quorum.connect();
    await quorum.read(config, issuer.origin);
    return database;
  });
  const store = new MongoAuthStore(RealAuthMongoHandle.fromConnectedDatabase(db));
  if (!store.oidcArtifacts) throw new Error('identity_replica_storage');
  const sessionTtlMs = Math.min(90, Math.max(1, Number(process.env.CDS_SESSION_TTL_DAYS) || 7)) * 86400000;
  const auth = new AuthService({ store, github: null, config: { allowedOrgs: [], sessionTtlMs } });
  const context = new AsyncLocalStorage<IdentityView & { routes: RouteRecord[] }>();
  const current = () => {
    const view = context.getStore();
    if (!view) throw new Error('identity_replica_request_required');
    return view;
  };
  const sso = new HostedSso(issuer, () => current().state, auth, () => current().routes, store.oidcArtifacts, options.previewHost);
  const app = express();
  app.disable('x-powered-by');
  app.enable('strict routing');
  app.enable('case sensitive routing');
  app.use((req, res, next) => {
    req.url = dashboardUrl(req.url);
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff' });
    // Only the existing local forwarder can ask for the public panel URL.
    // Never serve a session or a grant on the preview passthrough.
    const panel = req.path === '/api/hosted-sso/panel/status' || req.path === '/api/hosted-sso/panel/start';
    const internal = req.get('x-cds-internal');
    if (panel ? internal !== '1' || !['::1', '127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '')
        : req.get('host')?.toLowerCase() !== issuer.host || internal !== undefined) { res.sendStatus(421); return; }
    next();
  });
  app.use('/assets', express.static(path.join(options.webDist, 'assets'), { index: false, redirect: false, dotfiles: 'deny' }));
  app.use((req, res, next) => {
    const ready = req.method === 'GET' && req.path === '/readyz';
    if (!ready && !identityEndpoint(req.method, req.path)) { res.sendStatus(404); return; }
    if (req.path.startsWith('/api/cluster/identity/') && req.method === 'POST' && !cluster.memberOf(req)) {
      res.status(401).json({ error: 'cluster_member_rejected' });
      return;
    }
    const oidc = req.path.startsWith('/api/hosted-sso/') || req.path.startsWith('/api/oidc/');
    const grant = oidc || req.path === DISCOVERY || req.path === '/api/cluster/identity/resolve' || req.path === '/api/credentials/self-check';
    void Promise.all([quorum.read(config, issuer.origin, grant || ready),
      oidc || ready ? publishedRoutes(options.routesFile) : []]).then(([view, routes]) => {
      if (ready) { res.sendStatus(204); return; }
      context.run({ ...view, routes }, next);
    }).catch(next);
  });
  app.use(protectHostedSsoControlBrowser(issuer, () => sso, r => Boolean(cluster.memberOf(r)), r => cluster.isHandoffNavigation(r)));
  app.use(express.json({ limit: '32kb', inflate: false }));
  app.get(['/login', '/login.html'], (_req, res) => res.sendFile(path.resolve(options.webDist, 'index.html')));
  app.get('/api/auth/public-status', (_req, res) => res.json({
    mode: 'basic', enabled: true, loginMethods: { local: true, github: false, sso: false },
    capabilities: { durableUsers: true, userManagement: false, userActivity: false },
  }));
  app.get('/api/auth/sign-in-notice', (_req, res) => res.json({ notice: null }));
  app.use('/api', createCredentialSelfCheckRouter({ get stateService() { return current().state; } }));
  app.use('/api', createAuthLocalRouter({ authService: auth, cookieSecure: true, hostSessionCookies: true, bootstrapAllowed: false }));
  app.use('/api', createHostedSsoRouter({ auth, sso, state: empty, repoRoot: options.repoRoot, accepting: () => true, oidcStore: store.oidcArtifacts }));
  app.get(DISCOVERY, clusterAgentDiscovery(cluster, () => current().state));
  app.post('/api/cluster/identity/resolve', clusterIdentityResolver({
    currentState: () => current().state, clusterIdentity: cluster, authService: auth, disabled: false,
    cookieSecure: true, hostSessionCookies: true, sessionTtlMs,
  }));
  app.post('/api/cluster/identity/exchange', (req, res) => cluster.exchange(req, res));
  app.get(['/api/cluster/identity/login', '/api/me', '/api/auth/status'], (req, res, next) => {
    const token = readAuthCookie(req.get('cookie'), sessionCookieName(GH_SESSION_COOKIE, true));
    void auth.validateSession(token, { renew: false }).then(account => {
      if (!account) { res.status(401).json({ error: 'unauthenticated' }); return; }
      const user = toPublicUser(account.user);
      const { createdAt, expiresAt } = account.session;
      if (req.path === '/api/me') { res.json({ username: user.username || user.githubLogin, user, session: { createdAt, expiresAt } }); return; }
      if (req.path === '/api/auth/status') {
        res.json({ mode: 'basic', enabled: true, activeProvider: user.authProvider, user,
          approvalCapabilities: { operator: false, accessRequests: false }, logoutEndpoint: '/api/auth/logout' });
        return;
      }
      Object.assign(req, { cdsUser: user, cdsSession: { createdAt, expiresAt } });
      cluster.login(req, res);
    }).catch(next);
  });
  app.use(((err, _req, res, next) => {
    if (res.headersSent) { next(err); return; }
    if (err?.type === 'entity.parse.failed' || err?.type === 'entity.too.large') { res.sendStatus(400); return; }
    res.status(503).set('Retry-After', '3').json({ error: 'identity_unavailable', message: '身份服务暂时不可用，请稍后重试。' });
  }) as express.ErrorRequestHandler);
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  let quorum: IdentityQuorum | undefined;
  try {
    const options = {
      origin: env.CDS_PUBLIC_BASE_URL ?? '', repoRoot: env.CDS_IDENTITY_ROOT ?? process.cwd(),
      webDist: env.CDS_IDENTITY_WEB_DIST ?? path.resolve('web/dist'), previewHost: env.CDS_PREVIEW_DOMAIN ?? '',
      routesFile: env.CDS_FORWARDER_ROUTES_JSON ?? '',
    };
    quorum = new IdentityQuorum(env.CDS_IDENTITY_MONGO_URI ?? '', env.CDS_IDENTITY_DATABASE ?? '',
      env.CDS_IDENTITY_REPLICA_SET ?? '', env.CDS_IDENTITY_STATE_DATABASE);
    if (process.argv.length === 3 && process.argv[2] === '--enroll') {
      const { config, issuer } = replicaConfig(options);
      await quorum.enroll(config, issuer.origin, env.CDS_IDENTITY_SIGNING_KEY_ID ?? '');
      await quorum.close();
      console.log('CDS 身份副本登记成功。');
    } else {
      if (process.argv.length !== 2) throw new Error('identity_replica_unexpected_arguments');
      const app = await createIdentityReplica(quorum, options);
      const server = app.listen(Number(env.CDS_IDENTITY_PORT || 9811), env.CDS_IDENTITY_LISTEN || '127.0.0.1');
      process.once('SIGTERM', () => server.close(() => { void quorum?.close(); }));
    }
  } catch {
    console.error('CDS 身份副本未就绪，请检查多数派、成员登记和签发配置。');
    await quorum?.close();
    process.exitCode = 1;
  }
}
