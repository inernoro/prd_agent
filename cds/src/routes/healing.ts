import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { Router, type Request, type Response } from 'express';
import { BROWSER_AREAS, BROWSER_FAILURES, HEALING_SOURCES, HEALING_STATES, type HealingLive } from '../shared/healing.js';
import { isAuthenticatedHuman, isHumanSystemOwner, verifiedHumanAccountId } from '../services/human-auth.js';
import type { HealingService } from '../services/healing.js';
import type { createHealingPreview } from '../services/healing-preview.js';

const compress = promisify(gzip);

function human(req: Request) {
  const caller = req as Request & { cdsProjectKey?: unknown; cdsAccess?: unknown; cdsMemberDevice?: unknown };
  return isAuthenticatedHuman(req) && !caller.cdsProjectKey && !caller.cdsAccess && !caller.cdsMemberDevice;
}

export function canInspectHealing(req: Request) {
  return human(req) && isHumanSystemOwner(req);
}

function unavailable(res: Response) {
  res.status(503).json({ error: 'healing_unavailable', message: '自愈中心暂时无法读取，请稍后重试。' });
}

export function createHealingRouter(service: HealingService | undefined, authEnabled: boolean,
  resolveProject?: (req: Request, candidate: string) => string | undefined,
  preview?: { sample: ReturnType<typeof createHealingPreview>; publicMode: () => boolean }): Router {
  const router = Router();
  const canRead = (req: Request) => preview?.publicMode() || canInspectHealing(req);
  const reader = (live = false) => preview ? preview.sample.read(live) : Promise.resolve(service!);
  // One encoded payload per short-lived snapshot, even with multiple tabs polling at once.
  const wire = new WeakMap<HealingLive, { json: string; gzip?: Promise<Buffer> }>();
  const budgets = new Map<string, number>();
  let minute = 0;
  router.use('/healing', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (preview) {
      if (req.method !== 'GET') { res.sendStatus(403); return; }
      if (preview.publicMode()) { next(); return; }
    }
    if (!authEnabled || !human(req)) { res.sendStatus(403); return; }
    if (!service && !preview) { unavailable(res); return; }
    next();
  });

  // Browser inputs are untrusted. Only an independently resolved, authorized project can enter the record.
  router.post('/healing/observations', (req, res) => {
    const area = BROWSER_AREAS.find(value => value === req.body?.area);
    const code = BROWSER_FAILURES.find(value => value === req.body?.code);
    const candidate = req.body?.projectId;
    if (!area || !code || Object.keys(req.body).some(key => !['area', 'code', 'projectId'].includes(key))
      || (candidate !== undefined && (typeof candidate !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(candidate)))) {
      res.status(400).json({ error: 'invalid_observation' }); return;
    }
    const at = Date.now();
    const window = Math.floor(at / 60_000);
    if (window !== minute) { budgets.clear(); minute = window; }
    const actor = verifiedHumanAccountId(req) ?? 'basic';
    const used = budgets.get(actor) ?? 0;
    if (used >= 120 || (!used && budgets.size >= 2048)) { res.sendStatus(429); return; }
    budgets.set(actor, used + 1);
    const projectId = candidate === undefined ? null : resolveProject?.(req, candidate);
    if (projectId === undefined) { res.sendStatus(403); return; }
    const noisy = code === 'network' || code === 'gateway';
    const accepted = service!.capture({
      source: 'browser', projectId, operation: area, code, noisy, priority: noisy ? 3 : 2, evidence: { at },
    });
    res.sendStatus(accepted ? 202 : 503);
  });

  router.get('/healing/live', async (req, res) => {
    if (!canRead(req)) { res.sendStatus(403); return; }
    try {
      const data = await (await reader(true)).live();
      let body = wire.get(data);
      if (!body) {
        body = { json: JSON.stringify(preview ? { ...data, preview: true } : data) };
        wire.set(data, body);
      }
      res.vary('Accept-Encoding').type('json');
      if (body.json.length >= 4096 && req.acceptsEncodings('gzip', 'identity') === 'gzip') {
        const bytes = await (body.gzip ??= compress(body.json));
        res.set('Content-Encoding', 'gzip').send(bytes);
      } else res.send(body.json);
    } catch { unavailable(res); }
  });

  router.get('/healing/issues', async (req, res) => {
    if (!canRead(req)) { res.sendStatus(403); return; }
    const { page = '1', projectId, requestId } = req.query;
    const source = HEALING_SOURCES.find(value => value === req.query.source);
    const state = HEALING_STATES.find(value => value === req.query.state);
    if (typeof page !== 'string' || !/^[1-9]\d{0,5}$/.test(page)
      || (projectId !== undefined && (typeof projectId !== 'string' || !projectId || projectId.length > 160))
      || (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-f0-9]{8}$/.test(requestId)))
      || (req.query.source !== undefined && !source) || (req.query.state !== undefined && !state)) {
      res.status(400).json({ error: 'invalid_filter', message: '请检查筛选条件。' }); return;
    }
    try {
      const data = await (await reader()).list({ projectId, requestId, source, state, page: Number(page) });
      res.json(preview ? { ...data, preview: true } : data);
    }
    catch { unavailable(res); }
  });

  router.get('/healing/issues/:id', async (req, res) => {
    if (!canRead(req)) { res.sendStatus(403); return; }
    try {
      const issue = /^[0-9a-f]{64}$/.test(req.params.id)
        ? await (await reader()).detail(req.params.id, req.query.view === 'live') : undefined;
      if (!issue) { res.status(404).json({ error: 'issue_missing', message: '没有找到这条问题。' }); return; }
      res.json(issue);
    } catch { unavailable(res); }
  });
  return router;
}
