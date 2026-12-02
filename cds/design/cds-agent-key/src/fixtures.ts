/* 封闭的请求边界：预览不调用任何业务接口，按路径返回虚构数据。只用于预览，不属于源码差异。
 * Key 数据的唯一来源是 src/data-design.ts；这里只把它换成目录接口（GET /api/global-agent-keys/catalog）的返回形状。 */
import { demo } from './data-design';
import type { AgentKeyCatalogEntry, AgentKeySource } from '@/lib/agentKeyCatalog';
import { installSandboxStorage } from './sandbox';

type DemoKey = (typeof demo.keys)[number] & Record<string, unknown>;
type DemoSource = { type: string; via?: string; agent?: string; approvedBy?: string; requestId?: string; credential?: string; parentKey?: string; actor?: string; recordedAccount?: string; claimedBy?: string };

/* 演示数据的时间以 demo.now 为基准；整体平移到打开原型的这一刻，「12 分钟前」这类文字每次都一样 */
const shift = Date.now() - Date.parse(demo.now);
const at = (value?: string) => (value ? new Date(Date.parse(value) + shift).toISOString() : undefined);
const owner = { id: 'owner-alice', username: 'owner-alice', name: 'owner-alice', authProvider: 'local', isSystemOwner: true };

function source(raw: DemoSource): AgentKeySource {
  if (raw.type === 'user') return { type: 'user', via: 'console', ...(raw.actor ? { actor: raw.actor } : {}) };
  if (raw.type === 'agent') {
    return {
      type: 'agent', via: (raw.via ?? 'machine-api') as Extract<AgentKeySource, { type: 'agent' }>['via'],
      ...(raw.agent ? { agentName: raw.agent } : {}), ...(raw.approvedBy ? { approvedBy: raw.approvedBy } : {}),
      ...(raw.requestId ? { requestId: raw.requestId } : {}), ...(raw.credential ? { credentialId: raw.credential } : {}),
      ...(raw.parentKey ? { parentKeyId: raw.parentKey } : {}),
    };
  }
  return { type: 'unknown', ...(raw.recordedAccount ? { recordedAccount: raw.recordedAccount } : {}), ...(raw.claimedBy ? { claimedBy: raw.claimedBy, claimedAt: at(demo.now) } : {}) };
}

function entry(key: DemoKey): AgentKeyCatalogEntry {
  const a = key.access as { scope: 'project' | 'all' | 'create'; projects: string[]; canCreateProjects: boolean; grants: AgentKeyCatalogEntry['access']['grants']; legacyFullAccess?: boolean; oneTime?: boolean };
  const code = key.status as AgentKeyCatalogEntry['status']['code'];
  return {
    id: key.id, kind: key.kind as 'project' | 'global', label: key.label,
    ...(key.kind === 'project' ? { projectId: a.projects[0] } : {}),
    access: { scope: a.scope, projects: a.projects.map((id) => ({ id, name: id })), canCreateProjects: a.canCreateProjects, grants: a.grants,
      ...(a.legacyFullAccess ? { legacyFullAccess: true as const } : {}), ...(a.oneTime ? { oneTime: true as const } : {}) },
    createdAt: at(key.createdAt)!, ...(key.lastUsedAt ? { lastUsedAt: at(key.lastUsedAt as string) } : {}),
    ...(key.revokedAt ? { revokedAt: at(key.revokedAt as string) } : {}), ...(key.expiresAt ? { expiresAt: at(key.expiresAt as string) } : {}),
    expiry: key.expiry as AgentKeyCatalogEntry['expiry'], source: source(key.source as DemoSource),
    status: { code, usable: code === 'active' || code === 'expiring' },
  };
}

const keys: AgentKeyCatalogEntry[] = (demo.keys as DemoKey[]).map(entry);
const projects = demo.projects.map((id) => ({ id, slug: id, name: id, kind: 'git', legacyFlag: false, createdAt: at(demo.now), updatedAt: at(demo.now) }));

/* 签发结果：明文在运行时拼出来（打包压缩不会把它折成像凭据的字面量），且写明是示例 */
const example = (prefix: string, scope: string) => [prefix, scope, 'EXAMPLE', 'ONLY', 'NOT', 'A', 'REAL', 'KEY'].join('_');
let serial = 0;
function sign(kind: 'project' | 'global', body: Record<string, unknown>, projectId?: string) {
  const keyId = `64a4c9f${serial++}`;
  const access = body.access as { canCreateProjects?: boolean; projects?: 'all' | string[] } | undefined;
  const scope: 'project' | 'all' | 'create' = kind === 'project' ? 'project' : access?.projects === 'all' ? 'all' : (access?.projects?.length ? 'project' : 'create');
  const scoped = kind === 'project' ? [projectId!] : Array.isArray(access?.projects) ? access!.projects : [];
  const grants = (kind === 'project'
    ? Object.fromEntries(['projectAccess', 'planningAccess', 'designAccess'].filter((name) => body[name]).map((name) => [name, body[name]]))
    : scope === 'create' ? {} : { projectAccess: 'rw' }) as AgentKeyCatalogEntry['access']['grants'];
  const expiresAt = typeof body.expiresAt === 'string' ? body.expiresAt : undefined;
  keys.unshift({
    id: keyId, kind, label: typeof body.label === 'string' && body.label ? body.label : `签发于 ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
    ...(kind === 'project' ? { projectId } : {}),
    access: { scope, projects: scoped.map((id) => ({ id, name: id })), canCreateProjects: kind === 'global' && Boolean(access?.canCreateProjects), grants },
    createdAt: new Date().toISOString(), createdBy: owner.username, ...(expiresAt ? { expiresAt } : {}), expiry: expiresAt ? 'fixed' : 'never',
    source: { type: 'user', via: 'console', actor: owner.username }, status: { code: 'active', usable: true },
  });
  const plaintext = example(kind === 'project' ? 'cdsp' : 'cdsg', kind === 'project' ? String(projectId).replace(/[^a-z0-9]/g, '') : 'global');
  return { keyId, plaintext, preview: `${plaintext.slice(0, 6)}…${plaintext.slice(-4)}` };
}

function revoke(id: string, kind: 'project' | 'global') {
  const key = keys.find((k) => k.id === id && k.kind === kind);
  if (!key) return undefined;
  key.revokedAt = new Date().toISOString(); key.status = { code: 'revoked', usable: false };
  return { ok: true, keyId: id };
}

function route(method: string, path: string, query: URLSearchParams, body: Record<string, unknown>): unknown {
  if (method === 'GET') {
    const fixed: Record<string, unknown> = {
      '/api/auth/status': { enabled: true, authenticated: true, mode: 'basic', user: owner },
      '/api/auth/public-status': { mode: 'basic', enabled: true, loginMethods: { github: false, local: true, sso: false }, capabilities: { userManagement: true, userActivity: true } },
      '/api/instance-mode': { previewInstance: false }, '/api/cluster/identity/status': { enabled: false }, '/api/self-status': { ok: true },
      '/api/projects': { projects }, '/api/preview-access/notices': { notices: [] }, '/api/design-review-notices': { notices: [] },
      '/cds-instances.json': { version: 1, instances: [] },
    };
    if (path in fixed) return fixed[path];
    if (path === '/api/global-agent-keys/catalog') {
      const project = query.get('project');
      return { canIssueRestrictedPermissions: true, keys: keys.filter((k) => !project || k.access.scope === 'all' || k.access.projects.some((p) => p.id === project)) };
    }
    return undefined;
  }
  const projectKey = path.match(/^\/api\/projects\/([^/]+)\/agent-keys(?:\/([^/]+))?$/);
  if (method === 'POST' && projectKey && !projectKey[2]) return sign('project', body, decodeURIComponent(projectKey[1]));
  if (method === 'POST' && path === '/api/global-agent-keys') return sign('global', body);
  if (method === 'DELETE' && projectKey?.[2]) return revoke(decodeURIComponent(projectKey[2]), 'project');
  const globalKey = path.match(/^\/api\/global-agent-keys\/([^/]+)$/);
  if (method === 'DELETE' && globalKey) return revoke(decodeURIComponent(globalKey[1]), 'global');
  return undefined;
}

export function installPreviewFixtures() {
  installSandboxStorage();
  window.fetch = async (input, options) => {
    const requested = input instanceof Request ? input.url : String(input);
    const url = new URL(requested, 'https://agent-key-preview.invalid/');
    const method = (options?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const name = url.pathname.replace(/^\/_cds(?=\/)/, '');
    let body: Record<string, unknown> = {};
    try { body = typeof options?.body === 'string' ? JSON.parse(options.body) : {}; } catch { /* 非 JSON 正文 */ }
    const result = route(method, name, url.searchParams, body);
    const status = result === undefined ? 404 : method === 'POST' ? 201 : 200;
    return new Response(JSON.stringify(result ?? { error: 'preview_fixture_only', message: '原型不提供这个接口' }), { status, headers: { 'Content-Type': 'application/json' } });
  };
  class PreviewEventSource extends EventTarget { static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSED = 2; readonly readyState = PreviewEventSource.CLOSED; close() {} }
  window.EventSource = PreviewEventSource as unknown as typeof EventSource;
}
