import { Router } from 'express';
import { ImageAdoptionChangedError } from '../services/image-cache-governance.js';
import { isAuthenticatedHuman, isHumanSystemOwner } from '../services/human-auth.js';
import type { OwnedResourceLifecycle } from '../services/owned-resource-task.js';
import type { StateService } from '../services/state.js';
import path from 'node:path';
import fs from 'node:fs/promises';

/** Only fixed, host-configured resource catalogs are reachable here. No creation or shell RPC. */
export function createOwnedResourceRetentionRouter(service?: OwnedResourceLifecycle, state?: StateService, images?: import('../services/image-cache-governance.js').ImageCacheGovernance, worktreeBase?: string): Router {
  const router = Router();
  router.use('/janitor/tasks', (req, res, next) => {
    if (!service) { res.status(503).json({ error: '验收资源清单未接入，占用未知。' });return; }
    if ((req as any).cdsProjectKey || (isAuthenticatedHuman(req) && !isHumanSystemOwner(req)) || (req.method !== 'GET' && !isHumanSystemOwner(req))) {
      res.status(403).json({ error: '全局验收资源退役需要系统管理员操作，Agent不能自批。' });return;
    }
    next();
  });
  router.get('/janitor/tasks', async (req, res) => {
    try { const report = await service!.inspect();res.json({ ...report, canExecute: isHumanSystemOwner(req) && report.canExecute !== false && !report.catalogError }); }
    catch { res.status(503).json({ error: '宿主资源或引用核查未完成，相关对象保持保留。' }); }
  });
  router.get('/janitor/tasks/state', (req, res) => res.json({ execution: service!.getSnapshot(), canExecute: isHumanSystemOwner(req) }));
  router.get('/janitor/tasks/images', async (req, res) => {
    if (!images) { res.status(503).json({ error: '镜像ID盘点未接入，占用未知。' });return; }
    try { const report = await images.inspect();res.json({ ...report, enabled: images.options.budgetBytes > 0, canAdopt: isHumanSystemOwner(req), canExecute: isHumanSystemOwner(req) && images.options.budgetBytes > 0 && report.canExecute !== false && !report.catalogError }); }
    catch { res.status(503).json({ error: '镜像或引用盘点未完成，未知对象已保留。' }); }
  });
  router.get('/janitor/tasks/images/state', (req, res) => res.json({ execution: images?.getSnapshot(), canAdopt: isHumanSystemOwner(req), canExecute: isHumanSystemOwner(req) && Boolean(images?.options.budgetBytes) }));
  router.get('/janitor/tasks/images/owners', (_req, res) => res.json({ projects: state?.getProjects().map(project => ({ id: project.id, name: project.name })) || [] }));
  router.post('/janitor/tasks/images/adopt/preview', async (req, res) => {
    if (!images || !state) { res.status(503).json({ error: '镜像或项目清单未接入。' }); return; }
    const { projectId, identities, historyOffset } = req.body || {};
    const history = historyOffset !== undefined;
    if (typeof projectId !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(projectId)
      || !state.getProjects().some(p => p.id === projectId)
      || (history ? identities !== undefined || !Number.isSafeInteger(historyOffset) || historyOffset < 0
        : !Array.isArray(identities) || !identities.length || identities.length > 8
          || !identities.every(id => typeof id === 'string' && /^sha256:[a-f0-9]{64}$/.test(id))
          || new Set(identities).size !== identities.length)) {
      res.status(400).json({ error: '请选择已有项目，再从历史版本查找或填写 1 至 8 个不重复的完整镜像 ID。' }); return;
    }
    try {
      // Oldest retained versions first. Only compare pinned artifacts of this project.
      // A mutable branch tag does not prove an image is the original build.
      const fixed = new Map<string, Set<string>>();
      for (const version of [...state.getDeploymentVersions({ projectId })].reverse()) {
        if (version.projectId !== projectId) continue;
        for (const { artifactImage } of Object.values(version.profiles || {})) {
          const ref = artifactImage?.replace(/:[^/:@]+(?=@sha256:)/, '');
          if (!ref || !/^[a-z0-9][a-z0-9._:/-]{0,438}@sha256:[a-f0-9]{64}$/.test(ref)) continue;
          const versions = fixed.get(ref) || new Set<string>();
          versions.add(version.id); fixed.set(ref, versions);
        }
      }
      const sources = history ? [...fixed.keys()].slice(historyOffset, historyOffset + 8) : [];
      const { items, lookups } = history
        ? sources.length ? await images.previewAdoption(sources, true) : { items: [], lookups: [] }
        : await images.previewAdoption(identities);
      res.json({ projectId, ...(history && { history: { offset: historyOffset, total: fixed.size, lookups } }),
        items: items.map(item => {
          const matches = new Set<string>();
          for (const ref of item.digests ?? []) fixed.get(ref)?.forEach(id => matches.add(id));
          return { ...item, projectVersionCount: matches.size };
        }) });
    } catch {
      res.status(503).json({ error: '宿主机或容器引用未核实，请稍后重新预检。未变更镜像归属。' });
    }
  });
  router.post('/janitor/tasks/images/adopt', async (req, res) => {
    const { identity, created, aliases, digests, projectId, ownershipEvidence, dataDisposition } = req.body || {};
    if (!images || typeof identity !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(identity) || typeof created !== 'string'
      || ![aliases,digests].every(values=>Array.isArray(values)&&values.length<=100&&values.every(item=>typeof item==='string'&&item.length<=512))
      || typeof projectId !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(projectId) || typeof ownershipEvidence !== 'string' || !ownershipEvidence.trim() || ownershipEvidence.length>2000
      || dataDisposition !== 'reproducible-artifact') { res.status(400).json({ error: '需要固定镜像身份、完整别名、项目和不含业务数据的可再生成产物依据。' });return; }
    // Existing single-image reviews can still identify a retired project.
    if (req.body.reviewProjectId !== undefined && (req.body.reviewProjectId !== projectId
      || !state?.getProjects().some(p => p.id === projectId))) {
      res.status(409).json({ code: 'review-project-changed', error: '预检项目已变化，请重新预检。' }); return;
    }
    try { res.json(await images.adopt({ identity, created, aliases, digests, projectId, ownershipEvidence, dataDisposition,
      attestedBy: String((req as any).cdsUser.id || (req as any).cdsUser.username || 'system-owner') })); }
    catch (error) {
      if (error instanceof ImageAdoptionChangedError) {
        res.status(409).json({ code: 'review-image-changed', error: error.message }); return;
      }
      res.status(409).json({ error: '归属、身份、registry 内容或持久审计未确认，请先核对记录并重新预检。' });
    }
  });
  router.post('/janitor/tasks/images/reconcile', (_req, res) => {
    if (!images?.options.budgetBytes) { res.status(409).json({ error: '宿主镜像预算尚未启用，需先审查容量与保留需求。' });return; }
    try { res.status(202).json({ execution: images.startReconcile() }); }
    catch { res.status(409).json({ error: '镜像回收正在执行。' }); }
  });
  router.post('/janitor/tasks/images/cancel', async (req, res) => {
    if (!images || typeof req.body?.id !== 'string' || !/^[a-f0-9]{32}$/.test(req.body.id)) { res.status(400).json({ error: '需要当前镜像回收任务身份。' });return; }
    try { res.json(await images.cancel(req.body.id)); }
    catch { res.status(409).json({ error: '停止请求未确认，当前批次仍受时限保护。' }); }
  });
  router.get('/janitor/tasks/data-cases', (_req, res) => res.json({ cases: state?.getLegacyDataCases() || [], notice: '仅记录归属与处置队列，不授予业务数据删除或生产迁移权限。' }));
  router.post('/janitor/tasks/data-cases/:id/confirm', async (req, res) => {
    const { disposition, note } = req.body || {};
    if (!state || !['business-data', 'ephemeral-test', 'unknown'].includes(disposition) || typeof note !== 'string' || !note.trim() || note.length > 2000) { res.status(400).json({ error: '需要明确归属、处置说明及系统管理员身份。' });return; }
    try {
      const entry = state.getLegacyDataCases().find(item => item.id === String(req.params.id));
      if (!entry || !worktreeBase || !entry.birthtimeMs || !Number.isSafeInteger(entry.device) || !Number.isSafeInteger(entry.inode)) throw new Error('identity-unconfirmed');
      const base = path.resolve(worktreeBase), location = path.resolve(base, entry.dataIdentity);
      if (!location.startsWith(base + path.sep) || await fs.realpath(base) !== base || await fs.realpath(location) !== location) throw new Error('identity-unconfirmed');
      const current = await fs.lstat(location);
      if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== entry.device || current.ino !== entry.inode || current.birthtimeMs !== entry.birthtimeMs) throw new Error('identity-changed');
      res.json({ case: state.confirmLegacyDataCase(String(req.params.id), disposition, String((req as any).cdsUser.id || 'system-owner'), note) });
    }
    catch { res.status(409).json({ error: '对象身份未确认，请重新盘点。' }); }
  });
  router.post('/janitor/tasks/reconcile', (_req, res) => {
    try { res.status(202).json({ execution: service!.startReconcile() }); }
    catch { res.status(409).json({ error: '已有回收任务正在执行，请查看进度。' }); }
  });
  router.post('/janitor/tasks/cancel', async (req, res) => {
    if (typeof req.body?.id !== 'string' || !/^[a-f0-9]{32}$/.test(req.body.id)) { res.status(400).json({ error: '需要当前回收任务身份。' });return; }
    try { res.json(await service!.cancel(req.body.id)); }
    catch { res.status(409).json({ error: '停止请求未确认，当前批次仍受时限保护。' }); }
  });
  return router;
}
