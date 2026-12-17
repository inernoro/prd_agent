import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import type { StateService } from './state.js';
import type { ServerEventLogSink } from './server-event-log-store.js';
import { createExternalResponseAudit } from './standby-response-audit.js';
import { installClusterIdentity, type ClusterIdentityContext } from './cluster-identity-context.js';
import { isAuthenticatedHuman } from './human-auth.js';
import { CDS_BROWSER_COOKIE_NAMES as cookieNames } from './browser-session-cookies.js';
import { buildIdentityWaitHtml } from '../loading-pages/index.js';
import type { Project } from '../types.js';

interface Member { nodeId: string; url: string; tokenHash: string; projects: Record<string, string> }
export type ClusterIdentityConfig = {
  version: 1; clusterId: string; nodeId: string;
} & ({ role: 'authority'; members: Member[] }
  | { role: 'member'; authorityNodeId: string; authorityUrl: string; nodeToken: string; projects: Record<string, string> });

const credentialHeaders = ['cookie', 'x-ai-access-key', 'ai-access-key', 'authorization', 'x-cds-ai-token', 'x-cds-token'];
const MAX_REPLY_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const transientConnectErrors = new Set(['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ENETUNREACH',
  'EHOSTUNREACH', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);

function transportCode(error: unknown): string {
  const cause = error instanceof Error ? error.cause ?? error : error;
  const code = (cause as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z_]{2,48}$/.test(code) ? code : 'TRANSPORT_ERROR';
}
class ClusterIdentityValidationError extends Error {
  constructor(readonly code: string) { super(code); }
}

function origin(value: string): string {
  const url = new URL(value);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))
    || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('invalid cluster URL');
  return url.origin;
}
function validId(value: unknown): value is string { return typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(value); }
export function isBranchCollectionAction(segment: string): boolean {
  return ['stream', 'cleanup-damaged-containers', 'cleanup-stopped', 'cleanup-orphan-containers'].includes(segment.toLowerCase());
}
// Only these two handlers also validate ownership on the executing member.
export function memberBranchTarget(req: Pick<Request, 'method' | 'path'>): string | undefined {
  const match = /^\/api\/branches\/([a-zA-Z0-9_.-]+)(\/deploy)?$/.exec(req.path);
  if (!match || req.method !== (match[2] ? 'POST' : 'GET')) return;
  if (isBranchCollectionAction(match[1]) || match[1].toLowerCase() === 'state-audit') return;
  return match[1];
}
function localReturn(value: unknown): string {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !/[\\\u0000-\u0020]/.test(value) ? value : '/project-list';
}
export function clusterProjectRepository(project: Project | undefined): string | null {
  if (!project) return null;
  const raw = project.gitRepoUrl || (project.githubRepoFullName ? `https://github.com/${project.githubRepoFullName}` : '');
  if (!raw) return null;
  const scp = /^git@([^:]+):(.+)$/.exec(raw);
  try {
    const url = scp ? new URL(`ssh://${scp[1]}/${scp[2]}`) : new URL(raw);
    const repository = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    return url.hostname.toLowerCase() + '/' + (url.hostname.toLowerCase() === 'github.com' ? repository.toLowerCase() : repository);
  } catch { return null; }
}
function mappings(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('missing project bindings');
  const entries = Object.entries(value);
  if (entries.length > 1000 || entries.some(([a, b]) => !validId(a) || !validId(b))
    || new Set(entries.map(([, b]) => b)).size !== entries.length) throw new Error('invalid project bindings');
  return Object.fromEntries(entries) as Record<string, string>;
}
export function parseClusterIdentityConfig(value: unknown): ClusterIdentityConfig {
  const v = value as ClusterIdentityConfig;
  if (!v || v.version !== 1 || !validId(v.clusterId) || !validId(v.nodeId)) throw new Error('invalid cluster identity');
  if (v.role === 'authority') {
    if (!Array.isArray(v.members) || v.members.length > 20) throw new Error('invalid members');
    const nodes = new Set([v.nodeId]), urls = new Set<string>();
    const members = v.members.map(m => {
      if (!validId(m.nodeId) || !/^[a-f0-9]{64}$/.test(m.tokenHash)) throw new Error('invalid member identity');
      const url = origin(m.url);
      if (nodes.has(m.nodeId) || urls.has(url)) throw new Error('duplicate member');
      nodes.add(m.nodeId); urls.add(url);
      return { nodeId: m.nodeId, url, tokenHash: m.tokenHash, projects: mappings(m.projects) };
    });
    return { version: 1, role: v.role, clusterId: v.clusterId, nodeId: v.nodeId, members };
  }
  if (v.role !== 'member' || !validId(v.authorityNodeId) || v.authorityNodeId === v.nodeId
    || typeof v.nodeToken !== 'string' || !/^[a-zA-Z0-9_-]{43,128}$/.test(v.nodeToken)) throw new Error('invalid authority');
  return { version: 1, role: v.role, clusterId: v.clusterId, nodeId: v.nodeId,
    authorityNodeId: v.authorityNodeId, authorityUrl: origin(v.authorityUrl), nodeToken: v.nodeToken, projects: mappings(v.projects) };
}

function failure(res: Response, code: string, status = 503): void {
  res.status(status).json({ error: code, message: status === 401
    ? '集群授权未通过，请从主 CDS 登录或检查原有授权。'
    : '暂时无法确认集群统一授权，请稍后重试或联系系统所有者检查主备连接。' });
}
function navigationFailure(req: Request, res: Response, code: string, transient = false): void {
  // Restrict browser recovery to read-only project navigation. API calls and tickets keep their own response.
  if (req.method !== 'GET' || req.accepts('json', 'html') !== 'html'
    || !/^\/(?:project-list|branches(?:\/[\w-]+)?)\/?$/.test(req.path)) {
    failure(res, code);
    return;
  }
  const nonce = randomBytes(18).toString('base64');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`);
  res.status(503).type('html').send(buildIdentityWaitHtml(nonce, transient && !req.originalUrl.includes('?')));
}

export function clusterAuthorityPath(pathname: string): boolean {
  pathname = pathname.replace(/\/+$/, '').toLowerCase();
  return /^\/api\/(?:auth(?:\/|$)|me$|login$|logout$|identity(?:-connections)?(?:\/|$)|credentials\/self-check$|ai(?:\/|$)|access-requests(?:\/|$)|bootstrap-access-requests(?:\/|$)|global-agent-keys(?:\/|$)|dts(?:\/|$))/.test(pathname)
    || /^\/api\/projects\/[^/]+\/(?:agent-keys|access-status|access-requests)(?:\/|$)/.test(pathname);
}

export const CDS_MAP_CONNECTION_PATH = '/api/cds-system/connections';
export const CLUSTER_MAP_CONNECTION_PATH = '/api/cluster/identity/map-connections';
export const CLUSTER_MAP_CONNECTION_PROTOCOL = 'x-cds-map-connection-protocol';

function isMapConnectionExchange(method: string, pathname: string): boolean {
  if (!pathname.startsWith(CDS_MAP_CONNECTION_PATH)) return false;
  const subpath = pathname.slice(CDS_MAP_CONNECTION_PATH.length);
  if (method === 'POST' && ['/issue', '/accept', '/token'].includes(subpath)) return true;
  if (method === 'GET' && (!subpath || /^\/conn_[a-f0-9]{16}$/.test(subpath))) return true;
  return method === 'DELETE' && /^\/conn_[a-f0-9]{16}$/.test(subpath)
    || method === 'POST' && /^\/conn_[a-f0-9]{16}\/revoke$/.test(subpath);
}

export function authorityMapConnectionPath(method: string, pathname: string): string | undefined {
  if (!pathname.startsWith(CLUSTER_MAP_CONNECTION_PATH)) return undefined;
  const path = CDS_MAP_CONNECTION_PATH + pathname.slice(CLUSTER_MAP_CONNECTION_PATH.length);
  if (isMapConnectionExchange(method, path)) return path;
}

/** Every request uses the authority's current decision. No stale local-key fallback. */
export class ClusterIdentityService {
  private config: ClusterIdentityConfig | undefined;
  private readonly file: string;
  private lastVerifiedAt: string | null = null;
  private lastErrorAt: string | null = null;
  private readonly memberSeen = new Map<string, string>();
  private readonly tickets = new Map<string, { nodeId: string; cookie: string; expires: number; returnTo: string }>();

  constructor(repoRoot: string, private readonly state: StateService, private readonly sink?: ServerEventLogSink | null) {
    this.file = path.join(repoRoot, '.cds', 'cluster-identity.json');
    // A broken membership must fail startup, never silently become independent.
    if (fs.existsSync(this.file)) this.config = parseClusterIdentityConfig(JSON.parse(fs.readFileSync(this.file, 'utf8')));
  }
  getConfig() { return this.config; }
  /** Only the two document redirects produced by the cluster login flow.
   * Authentication and single-use ticket verification still run downstream. */
  isHandoffNavigation(req: Request): boolean {
    const c = this.config;
    if (!c || req.method !== 'GET' || req.get('sec-fetch-mode') !== 'navigate'
      || req.get('sec-fetch-dest') !== 'document' || req.get('origin') || req.get('x-cds-internal')) return false;
    const referrer = req.get('referer');
    const matches = (peer: string) => !referrer || referrer.startsWith(peer + '/');
    if (c.role === 'member') {
      return req.path === '/api/cluster/identity/callback' && matches(c.authorityUrl)
        && typeof req.query.ticket === 'string' && /^[a-f0-9]{64}$/.test(req.query.ticket);
    }
    if (req.path !== '/login' || typeof req.query.redirect !== 'string') return false;
    const target = req.query.redirect;
    return c.members.some(member => {
      const prefix = '/api/cluster/identity/login?node=' + encodeURIComponent(member.nodeId) + '&returnTo=';
      if (!target.startsWith(prefix) || !matches(member.url)) return false;
      const returnTo = new URLSearchParams(target.slice(target.indexOf('?') + 1)).get('returnTo');
      return target === prefix + encodeURIComponent(localReturn(returnTo));
    });
  }
  configure(value: unknown): void {
    const config = parseClusterIdentityConfig(value);
    if (this.config && (config.clusterId !== this.config.clusterId || config.nodeId !== this.config.nodeId || config.role !== this.config.role)) {
      throw new ClusterIdentityValidationError('cluster_identity_pinned');
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, this.file);
      this.config = config;
      this.lastVerifiedAt = null; this.lastErrorAt = null;
    } finally { fs.rmSync(temp, { force: true }); }
  }
  status() {
    const c = this.config;
    if (!c) return { enabled: false, state: 'independent' };
    return { enabled: true, clusterId: c.clusterId, nodeId: c.nodeId, role: c.role,
      authorityNodeId: c.role === 'authority' ? c.nodeId : c.authorityNodeId,
      authorityUrl: c.role === 'member' ? c.authorityUrl : null,
      state: c.role === 'authority' ? 'authority' : this.lastVerifiedAt && !this.lastErrorAt ? 'synchronized' : 'unverified',
      lastVerifiedAt: this.lastVerifiedAt, lastErrorAt: this.lastErrorAt,
      validation: 'live-per-request', independentAuthorization: false,
      ...(c.role === 'authority' ? { members: c.members.map(({ tokenHash: _, ...m }) => ({ ...m,
        lastVerifiedAt: this.memberSeen.get(m.nodeId) ?? null,
        state: Date.now() - Date.parse(this.memberSeen.get(m.nodeId) || '') < 60_000 ? 'synchronized' : 'unverified' })) } : { projects: c.projects }) };
  }
  memberOf(req: Request): Member | undefined {
    const c = this.config;
    if (c?.role !== 'authority' || req.headers['x-cds-cluster-id'] !== c.clusterId) return;
    const token = req.headers['x-cds-cluster-token'];
    if (typeof token !== 'string' || token.length > 128) return;
    const hash = createHash('sha256').update(token).digest();
    const member = c.members.find(m => m.nodeId === req.headers['x-cds-cluster-node']
      && timingSafeEqual(Buffer.from(m.tokenHash, 'hex'), hash));
    if (member) this.memberSeen.set(member.nodeId, new Date().toISOString());
    return member;
  }
  /** Verify the primary also knows this exact binding before applying any scope. */
  mapContext(raw: ClusterIdentityContext & { projects: Record<string, string>; projectRepositories: Record<string, string | null> }, reconfigure = false): ClusterIdentityContext {
    const c = this.config;
    const owner = raw?.user?.isSystemOwner === true || raw?.aiSession?.id === 'static';
    const identityValid = raw && ((raw.user?.status === 'active' && typeof raw.user.id === 'string' && typeof raw.user.isSystemOwner === 'boolean')
      || (typeof raw.aiSession?.id === 'string' && !!raw.aiSession.id));
    const scopeValid = (!raw?.aiSession?.id.startsWith('projkey:') || !!raw.projectKey)
      && (!raw?.aiSession?.id.startsWith('globalkey:') || !!raw.access)
      && (!raw?.aiSession?.id.startsWith('principal:') || !!raw.principal)
      && (raw?.aiSession?.id.startsWith('cds-connection:') === true) === !!raw?.mapConnection;
    if (c?.role !== 'member' || raw.clusterId !== c.clusterId || raw.authorityNodeId !== c.authorityNodeId
      || raw.nodeId !== c.nodeId || !identityValid || !scopeValid
      || (!(reconfigure && owner) && JSON.stringify(Object.entries(raw.projects || {}).sort()) !== JSON.stringify(Object.entries(c.projects).sort()))) {
      throw new ClusterIdentityValidationError('cluster_identity_mismatch');
    }
    if (reconfigure && owner) return { clusterId: raw.clusterId, nodeId: raw.nodeId, authorityNodeId: raw.authorityNodeId,
      user: raw.user, session: raw.session, basicHuman: raw.basicHuman, aiSession: raw.aiSession };
    // A deleted project leaves a binding behind. Keep the two-node membership
    // check above strict, but translate grants only for verified project pairs.
    const verified = new Map<string, string>();
    const unavailable: NonNullable<ClusterIdentityContext['unavailableProjects']> = [];
    for (const [id, local] of Object.entries(c.projects)) {
      const project = this.state.getProject(local);
      const repository = clusterProjectRepository(project);
      // getProject also resolves historical slugs. Bindings require exact IDs.
      if (!project || project.id !== local || !Object.hasOwn(raw.projectRepositories ?? {}, id)
        || raw.projectRepositories[id] !== repository || (!repository && id !== local)) {
        unavailable.push({ projectId: local, reason: project ? 'repository_mismatch' : 'missing' });
      } else verified.set(id, local);
    }
    const mapId = (id: string): string => {
      const local = verified.get(id);
      if (!local) throw new ClusterIdentityValidationError('cluster_project_binding_mismatch');
      return local;
    };
    const translate = (ids: string[]) => ids.filter(id => verified.has(id)).map(mapId);
    const connection = raw.mapConnection;
    const mapConnectionOrigin = raw.mapConnectionOrigin;
    if (connection && (raw.user || raw.projectKey || raw.access || raw.principal
      || raw.aiSession?.id !== `cds-connection:${connection.id}`
      || !/^conn_[a-f0-9]{16}$/.test(connection.id)
      || !Array.isArray(connection.scopes) || connection.scopes.some(scope => !CLUSTER_MAP_SCOPES.includes(scope))
      || !clusterMapOrigin(connection.partnerBaseUrl))) {
      throw new ClusterIdentityValidationError('cluster_map_connection_invalid');
    }
    if (mapConnectionOrigin && (!raw.user?.isSystemOwner || !clusterMapOrigin(mapConnectionOrigin.origin))) {
      throw new ClusterIdentityValidationError('cluster_map_origin_invalid');
    }
    return { ...raw, unavailableProjects: unavailable.length ? unavailable : undefined,
      ...(connection ? { mapConnection: { ...connection, projectId: mapId(connection.projectId) } } : {}),
      ...(mapConnectionOrigin ? { mapConnectionOrigin: { ...mapConnectionOrigin, projectId: mapId(mapConnectionOrigin.projectId) } } : {}),
      ...(raw.projectKey ? { projectKey: { ...raw.projectKey, projectId: mapId(raw.projectKey.projectId) } } : {}),
      ...(raw.humanProjects ? { humanProjects: translate(raw.humanProjects) } : {}),
      ...(raw.principalProjects ? { principalProjects: translate(raw.principalProjects) } : {}),
      ...(raw.access ? { access: { ...raw.access, access: { ...raw.access.access,
        projects: raw.access.access.projects === 'all' ? 'all' : translate(raw.access.access.projects) } } } : {}),
    };
  }
  private async call(req: Request, pathname: string, body?: unknown, method = 'POST', streamTo?: Response, redactResponse = false) {
    const c = this.config;
    if (c?.role !== 'member') throw new Error('not a member');
    const headers: Record<string, string> = { 'x-cds-cluster-id': c.clusterId, 'x-cds-cluster-node': c.nodeId,
      'x-cds-cluster-token': c.nodeToken, 'accept': 'application/json' };
    for (const key of credentialHeaders) if (typeof req.headers[key] === 'string') headers[key] = req.headers[key] as string;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const audit = createExternalResponseAudit(this.sink, { projectId: '_cluster', remoteProjectId: '_cluster', policy: 'cluster-identity', dryRun: false,
      businessRequestId: (req as Request & { cdsRequestId?: string }).cdsRequestId },
      { source: 'cluster-identity', action: 'cluster.identity.response', message: '集群身份响应' });
    audit.assertAvailable();
    let started = Date.now();
    let failureCode: string | undefined;
    let attemptRecorded = false;
    const retryLookup = pathname === '/api/cluster/identity/resolve' && !streamTo
      && (req.method === 'GET' || req.method === 'HEAD');
    let response: globalThis.Response | undefined, text = '', json: unknown, parseState = 'no-response', decision = 'unavailable';
    const secrets = [c.nodeToken, ...credentialHeaders.map(k => String(req.headers[k] || ''))];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const stop = () => controller.abort();
    if (streamTo) streamTo.once('close', stop);
    try {
      // A fresh read of the authority is safe only before receiving headers.
      // Keep one deadline and audit every attempt. Never repeat an exchange,
      // a login or the user's operation, and never substitute local grants.
      const payload = body === undefined ? undefined : JSON.stringify(body);
      for (let attempt = 1; ; attempt++) {
        attemptRecorded = false;
        try {
          response = await fetch(c.authorityUrl + pathname, { method, headers, body: payload,
            redirect: 'manual', signal: controller.signal });
          break;
        } catch (error) {
          failureCode = transportCode(error);
          if (!retryLookup || attempt >= 3 || !transientConnectErrors.has(failureCode)
            || controller.signal.aborted || req.aborted || req.socket.destroyed || this.config !== c) throw error;
          attemptRecorded = true;
          await audit.record({ peerId: c.authorityNodeId, url: c.authorityUrl + pathname, method,
            startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, timeoutMs: TIMEOUT_MS,
            responseReceived: false, httpStatus: null, contentType: null, upstreamRequestId: null,
            parseState: 'no-response', localDecision: 'retry-lookup', error: failureCode, secrets });
          audit.assertAvailable();
          if (controller.signal.aborted || req.aborted || req.socket.destroyed || this.config !== c) throw error;
          started = Date.now();
          failureCode = undefined;
        }
      }
      if (streamTo && response.ok && response.headers.get('content-type')?.includes('text/event-stream')) {
        clearTimeout(timer);
        await audit.record({ peerId: c.authorityNodeId, url: c.authorityUrl + pathname, method,
          startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, timeoutMs: TIMEOUT_MS,
          responseReceived: true, httpStatus: response.status, contentType: response.headers.get('content-type'),
          upstreamRequestId: response.headers.get('x-cds-request-id'), parseState: 'json',
          json: { status: 'stream-open' }, localDecision: 'success', secrets });
        streamTo.status(response.status).setHeader('Content-Type', 'text/event-stream');
        streamTo.setHeader('Cache-Control', 'no-cache'); streamTo.flushHeaders();
        parseState = 'sse'; decision = 'success';
        if (response.body) for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) streamTo.write(chunk);
        streamTo.end();
        return { status: response.status, json: null, text: '', cookies: [], location: null };
      }
      const chunks: Uint8Array[] = []; let size = 0;
      if (response.body) for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > MAX_REPLY_BYTES) throw new Error('identity response too large');
        chunks.push(chunk);
      }
      text = Buffer.concat(chunks).toString('utf8'); parseState = 'invalid-json';
      try { json = JSON.parse(text); parseState = 'json'; } catch { /* safe audit below */ }
      decision = response.ok ? 'success' : 'rejected';
      return { status: response.status, json, text, cookies: response.headers.getSetCookie(), location: response.headers.get('location'),
        mapConnectionProtocol: response.headers.get(CLUSTER_MAP_CONNECTION_PROTOCOL) };
    } finally {
      clearTimeout(timer);
      if (streamTo) streamTo.removeListener('close', stop);
      if (!attemptRecorded) await audit.record({ peerId: c.authorityNodeId, url: c.authorityUrl + pathname.split('?')[0], method,
        startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, timeoutMs: TIMEOUT_MS,
        responseReceived: !!response, httpStatus: response?.status ?? null, contentType: response?.headers.get('content-type') ?? null,
        upstreamRequestId: response?.headers.get('x-cds-request-id') ?? null, text: redactResponse ? '' : text,
        // Never audit credential exchange replies, even if an upstream adds a new secret field.
        json: { status: response?.status ?? null, code: (json as { error?: string })?.error, decision },
        parseState, localDecision: decision, error: failureCode, secrets });
    }
  }
  private translated(value: unknown, toAuthority: boolean, key = '', depth = 0): unknown {
    const c = this.config;
    if (c?.role !== 'member') return value;
    if (depth > 20) throw new Error('identity payload too deep');
    const ids = toAuthority ? Object.fromEntries(Object.entries(c.projects).map(([a, b]) => [b, a])) : c.projects;
    if (typeof value === 'string' && ['projectId', 'projectIds', 'projects'].includes(key)) {
      if (key === 'projects' && value === 'all') return value;
      if (!ids[value] && toAuthority) throw new Error('project has no cluster binding');
      return ids[value] || value;
    }
    // Arrays contain concrete IDs, even if a project happens to be named "all".
    if (Array.isArray(value)) return value.map(v => this.translated(v, toAuthority, key === 'projects' ? 'projectIds' : key, depth + 1));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.translated(v, toAuthority, k, depth + 1)]));
    return value;
  }
  private authorityPath(req: Request): string {
    const url = new URL(req.url, 'http://cluster.local');
    const c = this.config;
    if (c?.role !== 'member') throw new Error('not a member');
    url.pathname = url.pathname.replace(/(\/api\/projects\/)([^/]+)/i, (_, prefix: string, id: string) => {
      const source = Object.entries(c.projects).find(([, local]) => local === decodeURIComponent(id))?.[0];
      if (!source) throw new Error('project has no cluster binding');
      return prefix + encodeURIComponent(source);
    });
    for (const name of ['project', 'projectId']) if (url.searchParams.has(name)) {
      url.searchParams.set(name, this.translated(url.searchParams.get(name), true, 'projectId') as string);
    }
    return url.pathname + url.search;
  }
  private copyCookies(res: Response, cookies: string[]): void {
    const safe = cookies.filter(cookie => cookieNames.some(n => cookie.startsWith(n + '=')))
      .map(cookie => cookie.replace(/;\s*Domain=[^;]*/gi, ''));
    if (safe.length) res.setHeader('Set-Cookie', safe);
  }
  async forwardMapConnection(req: Request, pathname: string, payload?: unknown, method = req.method) {
    const c = this.config;
    if (c?.role !== 'member' || !isMapConnectionExchange(method, pathname)) throw new Error('not a member connection route');
    let body = payload;
    if (pathname === CDS_MAP_CONNECTION_PATH + '/issue') {
      const input = payload as { projectId?: unknown } | undefined;
      const project = Object.entries(c.projects).find(([, local]) => local === input?.projectId);
      const boundProject = project && this.state.getProject(project[1]) ? project : undefined;
      body = { ...input, projectId: boundProject?.[0], memberProjectId: boundProject?.[1] };
    }
    // An old authority must not interpret a member request as standalone pairing.
    const { status, json, mapConnectionProtocol } = await this.call(req,
      CLUSTER_MAP_CONNECTION_PATH + pathname.slice(CDS_MAP_CONNECTION_PATH.length), body, method, undefined, true);
    if (mapConnectionProtocol !== '1') {
      return { status: 503, json: { error: { code: 'cluster_map_connection_unsupported', message: '主 CDS 尚未启用集群 MAP 配对' } } };
    }
    if (status === 200 && method === 'POST' && ['/accept', '/token'].some(route => pathname === CDS_MAP_CONNECTION_PATH + route)) {
      const result = json as { projectId?: string } | undefined;
      const local = result?.projectId && c.projects[result.projectId];
      if (!local || !this.state.getProject(local)) throw new ClusterIdentityValidationError('cluster_project_binding_mismatch');
      return { status, json: { ...result, projectId: local, instanceDiscoveryUrl: `/api/projects/${encodeURIComponent(local)}/instances` } };
    }
    return { status, json: this.translated(json, false) };
  }
  async middleware(req: Request, res: Response, next: NextFunction): Promise<void> {
    const c = this.config;
    if (c?.role !== 'member') { next(); return; }
    const pathname = req.path.replace(/\/+$/, '').toLowerCase();
    if (pathname === '/api/projects' && req.method === 'POST') {
      res.status(409).json({ error: 'cluster_authority_required', message: '请在主 CDS 创建项目，再绑定到集群成员；集群成员不会独立签发项目授权。', authorityUrl: c.authorityUrl }); return;
    }
    if (isMapConnectionExchange(req.method, pathname)) {
      res.locals.cdsSuppressRequestBodyLog = true;
      res.locals.cdsSuppressRequestDetails = true;
      res.setHeader('Cache-Control', 'no-store');
      try {
        const reply = await this.forwardMapConnection(req, pathname, req.method === 'POST' ? req.body : undefined);
        if (reply.status === 204) res.status(204).end();
        else res.status(reply.status).json(reply.json ?? { error: 'cluster_identity_invalid_response' });
      } catch {
        this.lastErrorAt = new Date().toISOString();
        failure(res, 'cluster_map_connection_unavailable');
      }
      return;
    }
    // Authentication diagnostics and management always reach the same source.
    if (clusterAuthorityPath(req.path)) {
      res.locals.cdsSuppressRequestBodyLog = true;
      res.setHeader('Cache-Control', 'no-store');
      try {
        // These selectors and replacement lists are supplied entirely by the
        // authority. Keep the complete realm, including projects absent here;
        // translating only selected IDs would silently revoke hidden grants.
        const canonicalManagement = /^\/api\/(?:auth\/users\/[^/]+\/projects|identity\/(?:connections|legacy-credentials))(?:\/|$)/.test(pathname);
        const reply = await this.call(req, this.authorityPath(req), ['GET', 'HEAD'].includes(req.method) ? undefined
          : canonicalManagement ? req.body : this.translated(req.body, true), req.method,
          pathname === '/api/ai/pairing-stream' ? res : undefined, /^\/api\/identity-connections(?:\/|$)/.test(pathname));
        if (res.headersSent) return;
        this.copyCookies(res, reply.cookies);
        if (reply.location) {
          // OAuth/SSO logins use the authority's registered callback, followed by the cluster handoff.
          res.redirect(reply.status, new URL(reply.location, c.authorityUrl).href); return;
        }
        const value = reply.json ?? { error: 'cluster_identity_invalid_response' };
        res.status(reply.status).json(canonicalManagement ? value : this.translated(value, false));
      } catch { this.lastErrorAt = new Date().toISOString(); if (res.headersSent) res.end(); else failure(res, 'cluster_identity_unavailable'); }
      return;
    }
    if (pathname === '/login' || pathname === '/login.html') {
      const returnTo = localReturn(req.query.redirect);
      const handoff = `/api/cluster/identity/login?node=${encodeURIComponent(c.nodeId)}&returnTo=${encodeURIComponent(returnTo)}`;
      res.redirect(302, `${c.authorityUrl}/login?redirect=${encodeURIComponent(handoff)}`); return;
    }
    if (pathname === '/api/cluster/identity/callback') {
      res.locals.cdsSuppressRequestBodyLog = true;
      res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('Cache-Control', 'no-store');
      try {
        const ticket = req.query.ticket;
        if (typeof ticket !== 'string' || !/^[a-f0-9]{64}$/.test(ticket)) { failure(res, 'cluster_ticket_invalid', 401); return; }
        const reply = await this.call(req, '/api/cluster/identity/exchange', { ticket });
        if (reply.status !== 200) { failure(res, 'cluster_ticket_invalid', 401); return; }
        this.copyCookies(res, reply.cookies);
        const target = (reply.json as { returnTo?: string })?.returnTo;
        res.redirect(302, localReturn(target));
      } catch { failure(res, 'cluster_identity_unavailable'); }
      return;
    }
    next();
  }
  private checkProjectTarget(req: Request, context: ClusterIdentityContext): void {
    if (!context.unavailableProjects) return;
    const blocked = new Set(context.unavailableProjects.map(p => p.projectId));
    const check = (value: unknown) => {
      if (typeof value === 'string' && (blocked.has(value) || blocked.has(this.state.getProject(value)?.id ?? ''))) {
        throw new ClusterIdentityValidationError('cluster_project_binding_mismatch');
      }
    };
    const branch = (value: unknown) => {
      if (typeof value === 'string') check(this.state.getBranch(value)?.projectId);
    };
    const target = /^\/api\/(projects|branches|deployment-runs)\/([^/]+)/i.exec(req.path);
    if (target) {
      const id = decodeURIComponent(target[2]);
      switch (target[1].toLowerCase()) {
        case 'projects': check(id); break;
        case 'branches': branch(id); break;
        case 'deployment-runs': check(this.state.getDeploymentRun(id)?.projectId); break;
      }
    }
    for (const value of [req.query.project, req.query.projectId, req.body?.projectId, req.body?.sourceProjectId,
      req.body?.targetProjectId, req.query.scope]) check(value);
    for (const value of [req.query.branchId, req.body?.branchId, req.body?.sourceBranchId, req.body?.targetBranchId]) branch(value);
  }
  async authenticate(req: Request, res: Response, caller: Request = req): Promise<boolean> {
    if (this.config?.role !== 'member') return false;
    try {
      // A member may dispatch a version on behalf of an already verified caller.
      // Always ask the authority again about the actual destination operation.
      // Member branch IDs are local. Never forward an owner provided by the caller.
      const branchId = memberBranchTarget(req);
      const branchProjectId = branchId ? this.state.getBranch(branchId)?.projectId : undefined;
      const reply = await this.call(caller, '/api/cluster/identity/resolve', { method: req.method, path: req.url, branchProjectId });
      if (reply.status !== 200) {
        const browserEntry = !/^\/api\//i.test(req.path) || req.path === CDS_MAP_CONNECTION_PATH + '/authorize';
        if (reply.status === 401 && req.method === 'GET' && browserEntry && req.accepts('html')) {
          res.redirect(302, `/login?redirect=${encodeURIComponent(localReturn(req.originalUrl))}`);
        } else if (reply.status === 401) failure(res, 'cluster_identity_rejected', 401);
        else navigationFailure(req, res, 'cluster_identity_rejected');
        return true;
      }
      const context = this.mapContext(reply.json as Parameters<ClusterIdentityService['mapContext']>[0],
        req.path.replace(/\/+$/, '').toLowerCase() === '/api/cluster/identity/config');
      if (branchId && context.projectKey && this.state.getBranch(branchId)?.projectId !== context.projectKey.projectId) {
        failure(res, 'cluster_project_binding_mismatch', 403);
        return true;
      }
      this.checkProjectTarget(req, context);
      installClusterIdentity(req, context);
      this.copyCookies(res, reply.cookies);
      this.lastVerifiedAt = new Date().toISOString(); this.lastErrorAt = null;
      return false;
    } catch (error) {
      this.lastErrorAt = new Date().toISOString();
      const code = error instanceof ClusterIdentityValidationError ? error.code : 'cluster_identity_unavailable';
      try {
        await this.sink?.recordImmediate?.({ category: 'system', severity: 'warn', source: 'cluster-identity', action: 'cluster.identity.validation-rejected',
          message: '集群身份本地校验拒绝', requestId: (req as Request & { cdsRequestId?: string }).cdsRequestId,
          details: { clusterId: this.config?.clusterId, nodeId: this.config?.nodeId, code } });
      } catch { console.warn('[cluster-identity] 本地校验拒绝记录未能持久化'); }
      navigationFailure(req, res, code, transientConnectErrors.has(transportCode(error))
        || (error instanceof Error && error.name === 'AbortError'));
      return true;
    }
  }
  async refreshMapConnectionOrigin(req: Request, projectId: string): Promise<string | null> {
    if (this.config?.role !== 'member') return null;
    try {
      const reply = await this.call(req, '/api/cluster/identity/resolve', { method: req.method, path: req.originalUrl });
      if (reply.status !== 200) return null;
      const { mapConnectionOrigin } = this.mapContext(reply.json as Parameters<ClusterIdentityService['mapContext']>[0]);
      if (mapConnectionOrigin?.projectId === projectId) return mapConnectionOrigin.origin;
    } catch { /* A fresh authority decision is required to change the active image. */ }
    return null;
  }
  login(req: Request, res: Response): void {
    const c = this.config;
    const member = c?.role === 'authority' ? c.members.find(m => m.nodeId === req.query.node) : undefined;
    if (!member || !isAuthenticatedHuman(req)) { failure(res, 'cluster_login_rejected', 401); return; }
    const now = Date.now();
    for (const [id, t] of this.tickets) if (t.expires < now) this.tickets.delete(id);
    if (this.tickets.size > 1000) { failure(res, 'cluster_login_busy'); return; }
    const ticket = randomBytes(32).toString('hex');
    const returnTo = localReturn(req.query.returnTo);
    const cookie = (req.headers.cookie || '').split(';').filter(s => cookieNames.some(n => s.trim().startsWith(n + '='))).join(';');
    this.tickets.set(createHash('sha256').update(ticket).digest('hex'), { nodeId: member.nodeId, cookie, expires: now + 60_000, returnTo });
    res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, `${member.url}/api/cluster/identity/callback?ticket=${ticket}`);
  }
  exchange(req: Request, res: Response): void {
    const member = this.memberOf(req);
    const token = req.body?.ticket;
    if (!member || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) { failure(res, 'cluster_ticket_invalid', 401); return; }
    const key = createHash('sha256').update(token).digest('hex');
    const ticket = this.tickets.get(key);
    if (!ticket || ticket.nodeId !== member.nodeId || ticket.expires < Date.now()) { failure(res, 'cluster_ticket_invalid', 401); return; }
    this.tickets.delete(key);
    res.setHeader('Set-Cookie', ticket.cookie.split(';').filter(Boolean).map(cookie => `${cookie.trim()}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800`));
    res.setHeader('Cache-Control', 'no-store'); res.json({ returnTo: ticket.returnTo });
  }
}
import { CLUSTER_MAP_SCOPES, clusterMapOrigin } from './connection/pairing-service.js';
