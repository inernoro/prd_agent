import { Router, type Request, type RequestHandler } from 'express';
import { isHumanSystemOwner, verifiedHumanAccountId } from '../services/human-auth.js';
import { isPreviewInstance } from '../services/preview-instance.js';
import { checkRegistryAccess, type RegistryAccessCheck } from '../services/registry-access.js';
import { normalizeCnbRepository, RegistryPolicyError, type RegistryCredentialStore } from '../services/registry-credentials.js';
import type { StateService } from '../services/state.js';
import type { AgentKeyAccess, IShellExecutor } from '../types.js';

interface RegistryRouteDeps {
  store: RegistryCredentialStore;
  state: Pick<StateService, 'getProject'>;
  shell: IShellExecutor;
  authMode: 'basic' | 'github' | 'disabled';
}

interface RegistryAudit {
  requestId?: string;
  actor: string;
  projectId: string;
  resultCode?: string;
  image?: string;
  authVersion?: string;
  evidence?: RegistryAccessCheck['evidence'];
}

// Only accept stamps installed by the authentication middleware. A project
// administrator, paired AI session or trusted widget cannot manage secrets.
function registryActor(req: Request): string | undefined {
  const auth = req as Request & {
    cdsProjectKey?: unknown;
    cdsPrincipal?: unknown;
    cdsLegacyMachineAuth?: boolean;
    _cdsSourceProject?: unknown;
    _aiSession?: { id: string };
    cdsAccess?: { keyId: string; access: AgentKeyAccess };
  };
  if (auth.cdsProjectKey || auth.cdsPrincipal || auth.cdsLegacyMachineAuth || auth._cdsSourceProject
    || req.get('x-cds-internal') === '1') return;
  if (isHumanSystemOwner(req)) {
    if (auth._aiSession || auth.cdsAccess || ['x-cds-token', 'x-cds-ai-token', 'x-ai-access-key', 'ai-access-key', 'authorization']
      .some(name => req.get(name))) return;
    if (!['GET', 'HEAD'].includes(req.method)
      && req.get('x-cds-human-action') !== 'manage-registry-credentials') return;
    return verifiedHumanAccountId(req);
  }
  const session = auth._aiSession?.id;
  if (session === 'static' && !auth.cdsAccess) return 'ai:static';
  if (auth.cdsAccess?.access.projects === 'all' && session === `globalkey:${auth.cdsAccess.keyId}`) return session;
}

export function createRegistryCredentialsRouter({ state, store, shell, authMode }: RegistryRouteDeps): Router {
  const router = Router();
  const route = '/projects/:id/registry-credentials';
  const manage = (action: (projectId: string, body: unknown, audit: RegistryAudit) => unknown): RequestHandler =>
    async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      const reject = (status: number, code: string, message: string) => {
        if (res.locals.registryCredentialAudit) res.locals.registryCredentialAudit.resultCode = code;
        res.status(status).json({ error: code, code, message });
      };
      const actor = authMode !== 'disabled' && registryActor(req);
      if (!actor) return reject(403, 'registry_owner_required', '请由 CDS 系统所有者在项目设置中管理镜像仓库凭据。');
      const project = state.getProject(req.params.id);
      if (!project) return reject(404, 'project_not_found', '找不到该项目，请刷新项目列表后重试。');
      const audit: RegistryAudit = { projectId: project.id, actor, requestId: res.locals.cdsRequestId };
      res.locals.registryCredentialAudit = audit;
      if (isPreviewInstance() || project.mirror) {
        return reject(403, 'registry_read_only', '预览实例和只读项目不管理镜像仓库凭据，请回到原项目操作。');
      }
      try {
        if (Object.keys(req.query).length || (!['GET', 'HEAD'].includes(req.method) && !req.is('application/json'))) {
          throw new RegistryPolicyError('registry_invalid_input');
        }
        res.json(await action(project.id, req.body, audit));
      } catch (err) {
        const safe = err instanceof RegistryPolicyError ? err : new RegistryPolicyError('registry_unavailable');
        reject(safe.status, safe.code, safe.message);
      }
    };

  router.get(route, manage(projectId => ({ credentials: store.list(projectId) })));
  router.get(route + '/audit', manage(projectId => ({ attempts: store.recentAudit(projectId) })));
  router.put(route, manage((projectId, body, audit) => {
    const credential = store.put(projectId, body);
    audit.authVersion = credential.version;
    audit.resultCode = 'registry_saved';
    return { credential };
  }));
  router.delete(route, manage((projectId, body, audit) => {
    const repository = onlyField(body, 'repository');
    const removed = store.remove(projectId, repository);
    audit.resultCode = removed ? 'registry_removed' : 'registry_missing';
    return { removed };
  }));
  router.post(route + '/check', manage(async (projectId, body, audit) => {
    const image = onlyField(body, 'image');
    const { ok, code, message, authVersion, evidence } = await checkRegistryAccess(store, projectId, image, shell, audit.requestId);
    audit.resultCode = code;
    if (authVersion && normalizeCnbRepository(image)) {
      audit.authVersion = authVersion;
      audit.image = image;
    }
    if (evidence) {
      const { bytes, truncated, sha256 } = evidence;
      audit.evidence = { bytes, truncated, sha256 };
    }
    return { ok, code, message };
  }));
  return router;
}

function onlyField(body: unknown, key: string): string {
  if (body && typeof body === 'object' && Object.keys(body).length === 1 && Object.hasOwn(body, key)) {
    const value = (body as Record<string, unknown>)[key];
    if (typeof value === 'string') return value;
  }
  throw new RegistryPolicyError('registry_invalid_input');
}
