import { r2RequestMeter } from '../services/r2-request-meter.js';
import { mongoReadMeter } from '../services/mongo-read-meter.js';
import { libraryCheckpointStats } from '../services/design-library-checkpoint.js';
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

import { getOperationHotspots } from '../services/operation-hotspots.js';
import { getServiceHotspots, getLatestResourceUsage, getInfrastructureMemory, requestHostMemoryInventory } from '../services/resource-usage-sampler.js';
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
import { opsPeriods, type OpsPeriod } from '../shared/ops-history.js';
import type { OpsHistory } from '../services/ops-history.js';
import type { ExperienceArchive } from '../services/experience-archive.js';
import { experienceTrace, parseEvidence, type EvidenceInput } from '../shared/experience-diagnostics.js';
import { isAuthenticatedHuman, isHumanSystemOwner, verifiedHumanAccountId } from '../services/human-auth.js';
import type { ReadinessMonitor } from '../services/readiness-monitor.js';
import { planningPressure } from '../services/planning-pressure.js';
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

// Only known section names can reach the browser, even if future instrumentation
// includes a dynamic label. Avoid adding nested sections into one CPU percentage.
const sectionLabels = new Map([
  ['api.branches.compute', '计算分支列表'], ['api.branches.serialize', '序列化分支列表'],
  ['api.branches.widget-serialize', '序列化浮窗数据'], ['sse.state.broadcast', '广播状态更新'],
  ['sse.branches.snapshot.project', '推送项目分支快照'], ['sse.branches.snapshot.all', '推送全部分支快照'],
  ['sse.branches.event', '分发分支事件'], ['uptime.persist', '保存探活历史'],
  ['state.snapshot.full-clone', '复制完整状态'], ['state.snapshot.partial-clone', '复制增量状态'],
  ['state.snapshot.global.fixed', '快照细分 · 全局配置'], ['state.snapshot.global.history', '快照细分 · 构建与容器日志'],
  ['state.snapshot.global.runs', '快照细分 · 发布与任务记录'],
  ['state.snapshot.slice.projects', '增量快照 · 项目'], ['state.snapshot.slice.branches', '增量快照 · 分支'],
  ['state.snapshot.slice.global', '增量快照 · 全局'], ['state.snapshot.slice.deploymentRuns', '增量快照 · 部署记录'],
  ['state.snapshot.slice.deploymentVersions', '增量快照 · 部署版本'], ['state.snapshot.slice.selfUpdateHistory', '增量快照 · 更新历史'],
  ['state.snapshot.slice.webhookDeliveries', '增量快照 · 推送回执'], ['state.snapshot.slice.activityLogs', '增量快照 · 活动日志'],
  ['state.snapshot.slice.acceptanceTasks', '增量快照 · 验收任务'],
  ['state.history.configSnapshots', '历史编码 · 配置快照'], ['state.history.envChangeLog', '历史编码 · 项目环境变更'],
  ['state.history.globalEnvironmentChangeLog', '历史编码 · 全局环境变更'], ['state.history.private', '历史编码 · 受限记录'],
  ['state.history.releaseRuns', '历史编码 · 发布流水'], ['state.history.releasePreflights', '历史编码 · 发布预检'],
  ['state.history.agentRequestHistory', '历史编码 · 智能体申请'], ['state.history.scheduledJobRuns', '历史编码 · 定时任务'],
  ['state.history.releaseBatches', '历史编码 · 发布批次'], ['state.history.releaseRunOverflow', '历史编码 · 归档发布流水'],
  ['state.history.previewAddressAudit', '历史编码 · 预览地址变更'], ['state.history.identityHistory', '历史编码 · 项目标识变更'],
  ['state.history.dataMigrations', '历史编码 · 数据迁移'], ['state.history.dbLedger', '历史编码 · 数据库账本'],
  ['state.history.destructiveOps', '历史编码 · 高风险操作'], ['state.history.codeReviewTasks', '历史编码 · 代码评审'],
  ['state.history.acceptanceReports', '历史编码 · 验收报告'], ['state.history.indexApplyAudits', '历史编码 · 索引审计'],
  ['state.history.mcpMonitorAudits', '历史编码 · MCP 审计'], ['state.history.resourceCloneTasks', '历史编码 · 资源克隆'],
  ['state.history.infraMaintenanceJobs', '历史编码 · 基础设施维护'], ['state.history.legacyDataCases', '历史编码 · 遗留数据处理'],
  ['state.snapshot.sanitize', '整理状态快照'], ['state.persist.serialize.global', '序列化全局状态'],
  ['state.persist.serialize.json-file', '写入本地状态'], ['state.persist.serialize.projects', '序列化项目'],
  ['state.persist.serialize.branches', '序列化分支'], ['state.persist.serialize.deploymentRuns', '序列化部署记录'],
  ['state.persist.serialize.deploymentVersions', '序列化部署版本'], ['state.persist.serialize.selfUpdateHistory', '序列化更新历史'],
  ['state.persist.serialize.webhookDeliveries', '序列化推送回执'], ['state.persist.serialize.activityLogs', '序列化活动日志'],
  ['state.persist.serialize.acceptanceTasks', '序列化验收任务'],
]);

function threadWindow(snapshot: ReturnType<typeof getMainThreadDiagnostics>['current']) {
  const { startedAt, durationMs, sections, gc } = snapshot;
  const rows = sections.flatMap(({ name, count, totalMs, maxMs }) => {
    const label = sectionLabels.get(name);
    return label ? [{ name: label, count, totalMs, maxMs }] : [];
  });
  if (gc.count) rows.push({ name: '内存回收', count: gc.count, totalMs: gc.totalMs, maxMs: gc.maxMs });
  return { startedAt, durationMs, rows };
}

interface BrowserArchive {
  store: Pick<ExperienceArchive, 'append' | 'read'>;
  currentBuild(): Promise<string>;
}

export function createCdsSystemDiagnosticsRouter(archive?: BrowserArchive,
  operations?: Pick<OpsHistory,'trend' | 'events' | 'visits'>,
  readiness?: Pick<ReadinessMonitor, 'snapshot'>): Router {
  // Limit storage pressure without allowing one noisy tab to exhaust every user's quota.
  const perAccount = new Map<string, number>();
  let minute = 0;
  let total = 0;
  const router = Router();

  for (const view of ['trend','events','visits'] as const) {
    router.get('/cds-system/diagnostics/ops-' + view, async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      if (denySystemScope(req,res)) return;
      if (!isHumanSystemOwner(req)) return void res.status(403).json({ error: 'owner_required' });
      const { period, source = 'browser' } = req.query;
      if (typeof period !== 'string' || !Object.hasOwn(opsPeriods, period) ||
          (source !== 'browser' && source !== 'automation')) {
        return void res.status(400).json({ error: 'invalid_window' });
      }
      if (!operations) return void res.status(503).json({ error: 'history_unavailable' });
      try {
        res.json(await operations[view](period as OpsPeriod, source));
      } catch {
        res.status(503).json({ error: 'history_unavailable' });
      }
    });
  }

  // No Docker, profiling, log queries or persisted request identities on the operator's read path.
  router.get('/cds-system/diagnostics/operation-hotspots', (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (denySystemScope(req, res)) return;
    if (!isHumanSystemOwner(req)) return void res.status(403).json({ error: 'owner_required' });
    const project = req.query.project;
    if (project !== undefined && (typeof project !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(project))) {
      return void res.status(400).json({ error: 'invalid_project' });
    }
    const now = Date.now();
    const thread = getMainThreadDiagnostics();
    const usage = project ? getLatestResourceUsage() : null;
    const builds = usage && now - usage.sampledAt <= 2 * usage.intervalMs
      ? usage.projects.find(p => p.projectId === project)?.recentBuilds1h ?? null : null;
    // Do not return raw SSE keys, project inventory, browser traces or state call stacks.
    res.json({
      generatedAt: new Date(now).toISOString(),
      requests: getOperationHotspots(),
      database: mongoReadMeter.snapshot(),
      r2: r2RequestMeter.snapshot(),
      libraryCheckpoints: libraryCheckpointStats(),
      thread: {
        current: threadWindow(thread.current),
        previous: thread.previous && threadWindow(thread.previous),
        eventLoop: getEventLoopLag().current,
        streams: Object.values(thread.sseOpen).reduce((sum, n) => sum + n, 0),
      },
      builds,
      services: project ? getServiceHotspots(project) : null,
      infrastructure: project ? getInfrastructureMemory(project) : null,
      hostMemory: requestHostMemoryInventory(now),
    });
  });

  router.get('/cds-system/diagnostics/main-thread', (req, res) => {
    if (denySystemScope(req, res)) return;
    res.set('Cache-Control', 'private, no-store');
    const mem = process.memoryUsage();
    const cores = (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length) || 1;
    res.json({
      generatedAt: new Date().toISOString(),
      eventLoop: getEventLoopLag(),
      mainThread: getMainThreadDiagnostics(),
      experience: getExperienceSamples(),
      planning: { ...planningPressure },
      readiness: isHumanSystemOwner(req) ? readiness?.snapshot() : undefined,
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
