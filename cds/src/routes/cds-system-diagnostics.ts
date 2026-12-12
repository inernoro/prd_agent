/**
 * CDS 主线程诊断路由（系统级，2026-10-08 卡顿复盘药方第 1 步）。
 *
 * GET  /api/cds-system/diagnostics/main-thread
 *   一分钟窗口的主线程画像：事件循环延迟与被卡时间占比、已埋点同步工作的耗时排行、
 *   GC、最近 50 次卡顿及其归因、当前 SSE 长连接数与流量。只读。
 *
 * POST /api/cds-system/diagnostics/cpu-profile?seconds=30&format=summary|cpuprofile
 *   在本进程内采样 CPU。默认返回按函数聚合的自身耗时排行；format=cpuprofile 返回
 *   原始文件（可拖进 Chrome DevTools）。同一时刻只允许一次。
 *
 * 认证：挂在全局 auth 之后。这是系统级观测，项目级 Key 与只拿到项目授权的成员一律
 * 403（成员账号另有 human-project-access 中间件兜底，这里再判一次防漏）。
 */
import os from 'node:os';
import { Router, type Request, type Response } from 'express';

import { getEventLoopLag } from '../services/event-loop-lag.js';
import { getMainThreadDiagnostics } from '../services/main-thread-diagnostics.js';
import {
  captureCpuProfile,
  clampProfileSeconds,
  CpuProfileBusyError,
  isCpuProfileInFlight,
  summarizeCpuProfile,
} from '../services/cpu-profile.js';
import { isScopedHuman } from '../services/human-project-access.js';
import type { ExperienceArchive } from '../services/experience-archive.js';
import { experienceTrace, parseEvidence, type EvidenceInput } from '../shared/experience-diagnostics.js';
import { isAuthenticatedHuman, isHumanSystemOwner, verifiedHumanAccountId } from '../services/human-auth.js';
import { collectBrowserExperience, getExperienceSamples } from '../services/experience-diagnostics.js';

function denySystemScope(req: Request, res: Response): boolean {
  const projectKey = (req as { cdsProjectKey?: { projectId: string } }).cdsProjectKey;
  if (projectKey || isScopedHuman(req)) {
    res.status(403).json({
      error: 'system_scope_required',
      message: '主线程诊断是 CDS 系统级观测，项目级 Key 或仅有项目授权的账号不能调用。',
    });
    return true;
  }
  return false;
}

function mb(bytes: number): number {
  return Math.round(bytes / 1024 / 1024);
}

interface BrowserArchive {
  store: Pick<ExperienceArchive, 'append' | 'read'>;
  currentBuild(): Promise<string>;
}

export function createCdsSystemDiagnosticsRouter(archive?: BrowserArchive): Router {
  // Limit storage pressure without allowing one noisy tab to exhaust every user's quota.
  const perAccount = new Map<string, number>();
  let minute = 0;
  let total = 0;
  const router = Router();

  router.get('/cds-system/diagnostics/main-thread', (req, res) => {
    if (denySystemScope(req, res)) return;
    const mem = process.memoryUsage();
    const cores = (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length) || 1;
    res.json({
      generatedAt: new Date().toISOString(),
      eventLoop: getEventLoopLag(),
      mainThread: getMainThreadDiagnostics(),
      experience: getExperienceSamples(),
      process: {
        pid: process.pid,
        uptimeSec: Math.round(process.uptime()),
        rssMB: mb(mem.rss),
        heapUsedMB: mb(mem.heapUsed),
        heapTotalMB: mb(mem.heapTotal),
        externalMB: mb(mem.external),
      },
      host: {
        cores,
        loadavg: os.loadavg().map((v) => Number(v.toFixed(2))),
      },
      cpuProfileInFlight: isCpuProfileInFlight(),
    });
  });

  router.get('/cds-system/diagnostics/browser-evidence', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!isHumanSystemOwner(req)) return void res.status(403).json({ error: 'owner_required' });
    if (!archive) return void res.status(503).json({ error: 'archive_unavailable' });
    const { after, limit } = req.query;
    if ((after !== undefined && typeof after !== 'string') ||
        (limit !== undefined && (typeof limit !== 'string' || !/^[1-9]\d{0,2}$/.test(limit)))) {
      return void res.status(400).json({ error: 'invalid_page' });
    }
    try {
      res.json(await archive.store.read(after, limit === undefined ? undefined : Number(limit)));
    } catch (error) {
      if (error instanceof RangeError) return void res.status(400).json({ error: 'invalid_page' });
      res.status(503).json({ error: 'archive_unavailable' });
    }
  });

  router.post('/client-performance', async (req, res) => {
    if (!isAuthenticatedHuman(req)) {
      res.status(403).json({ error: 'browser_session_required' });
      return;
    }
    const input: unknown = req.body?.events;
    if (input === undefined) {
      // Existing explicit diagnostics beacons have no durable delivery contract.
      collectBrowserExperience(req.body);
      res.sendStatus(204);
      return;
    }
    if (!archive) return void res.status(503).json({ error: 'archive_unavailable' });
    if (!Array.isArray(input) || !input.length || input.length > 12) {
      return void res.status(400).json({ error: 'invalid_batch' });
    }
    const now = Math.floor(Date.now() / 60_000);
    if (now !== minute) { minute = now; total = 0; perAccount.clear(); }
    const key = verifiedHumanAccountId(req) || 'legacy';
    const count = (perAccount.get(key) ?? 0) + input.length;
    if (count > 480 || total + input.length > 2_400) {
      return void res.set('Retry-After', '60').status(429).json({ error: 'retry_later' });
    }
    total += input.length;
    perAccount.set(key, count);
    const events: EvidenceInput[] = [];
    const ids = new Set<string>();
    for (const raw of input) {
      if (!experienceTrace(raw?.id) || ids.has(raw.id)) return void res.status(400).json({ error: 'invalid_id' });
      ids.add(raw.id);
      const event = parseEvidence(raw);
      if (event) events.push(event);
    }
    try {
      const build = await archive.currentBuild();
      if (!/^[0-9a-f]{40}$/.test(build)) throw new Error('Unstamped build');
      const acknowledged = await archive.store.append(events, build);
      for (const id of acknowledged) ids.delete(id);
      res.json({ acknowledged, rejected: [...ids] });
    } catch {
      res.status(503).json({ error: 'archive_unavailable' });
    }
  });

  router.post('/cds-system/diagnostics/cpu-profile', async (req, res) => {
    if (denySystemScope(req, res)) return;
    const seconds = clampProfileSeconds(req.query.seconds);
    const format = req.query.format === 'cpuprofile' ? 'cpuprofile' : 'summary';
    try {
      const profile = await captureCpuProfile(seconds);
      if (format === 'cpuprofile') {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        res.setHeader('Content-Disposition', `attachment; filename="cds-master-${stamp}.cpuprofile"`);
        res.type('application/json').send(JSON.stringify(profile));
        return;
      }
      res.json({ seconds, summary: summarizeCpuProfile(profile) });
    } catch (err) {
      if (err instanceof CpuProfileBusyError) {
        res.status(409).json({ error: 'cpu_profile_busy', message: err.message });
        return;
      }
      res.status(500).json({ error: 'cpu_profile_failed', message: (err as Error).message });
    }
  });

  return router;
}
