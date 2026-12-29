import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { isCodeReviewReport } from '../shared/report-kind.js';
import type { AcceptanceReportMeta } from '../types.js';
import type { StateService } from './state.js';
import { mayContainVideo, reportHasVideo } from './report-video.js';

export const VIDEO_BATCH_LIMIT = 5;
export type VideoCandidate = { id: string; version: string };
type Result = { id: string; status: 'changed' | 'unreadable' | 'updated'; hasVideo?: boolean };

const versionOf = (report: AcceptanceReportMeta) =>
  createHash('sha256').update(JSON.stringify(report)).digest('hex');

export function videoInventory(state: StateService, projectId: string | null, after: string, limit: number) {
  // 统计持久字段，不使用列表中浏览产生的临时提示。游标不依赖剩余数量或可变的排序时间。
  const counts = () => ({ total: 0, missing: 0 });
  const byCategory = { monitor: counts(), codeReview: counts(), other: counts() };
  const totals = counts();
  const pending: AcceptanceReportMeta[] = [];
  for (const report of state.getState().acceptanceReports ?? []) {
    if (projectId !== null && report.projectId !== projectId) continue;
    const group = report.monitorEvent ? byCategory.monitor : isCodeReviewReport(report) ? byCategory.codeReview : byCategory.other;
    group.total++;
    totals.total++;
    if (Object.hasOwn(report, 'hasVideo')) continue;
    group.missing++;
    totals.missing++;
    if (report.id > after) pending.push(report);
  }
  pending.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const candidates = pending.slice(0, limit).map(report => ({ id: report.id, version: versionOf(report) }));
  return { ...totals, byCategory, projectId, candidates, nextAfter: pending.length > limit ? candidates.at(-1)!.id : null };
}

// 大报告的 DOM 构建可能占用主线程几百毫秒。只在可能含播放器时启动一个有时限的工作线程。
async function detect(content: string, format: AcceptanceReportMeta['format']): Promise<boolean> {
  if (!mayContainVideo(content)) return false;
  if (content.length < 32_768) return reportHasVideo(content, format);
  const options = { workerData: { content, format }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 160 } };
  let worker: Worker;
  if (import.meta.url.endsWith('.ts')) {
    const api = createRequire(import.meta.url).resolve('tsx/esm/api');
    const entry = new URL('./report-video-worker.ts', import.meta.url).href;
    const loader = `require(${JSON.stringify(api)}).tsImport(${JSON.stringify(entry)}, { parentURL: ${JSON.stringify(import.meta.url)} });`;
    worker = new Worker(loader, { ...options, eval: true });
  } else {
    worker = new Worker(new URL('./report-video-worker.js', import.meta.url), options);
  }
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('video detection timed out')), 5000);
      worker.once('message', value => typeof value === 'boolean' ? resolve(value) : reject(new Error('invalid detection')));
      worker.once('error', reject);
      worker.once('exit', () => { clearTimeout(timer); reject(new Error('video worker stopped')); });
    });
  } finally {
    await worker.terminate();
  }
}

/** 由正在提供服务的 StateService 单写，禁止另起进程重写整个状态快照。 */
export class ReportVideoBackfill {
  private running = false;
  private nextRead = 0;

  constructor(private readonly state: StateService) {}

  private current(projectId: string | null, candidate: VideoCandidate) {
    const report = this.state.getAcceptanceReport(candidate.id);
    if (!report || (projectId !== null && report.projectId !== projectId)
        || Object.hasOwn(report, 'hasVideo') || this.state.isReportWritePending(candidate.id)
        || versionOf(report) !== candidate.version) return;
    return report;
  }

  async apply(projectId: string | null, candidates: VideoCandidate[], signal: AbortSignal) {
    if (this.running) return null;
    this.running = true;
    try {
      const results: Result[] = [];
      const ready: Array<{ report: AcceptanceReportMeta; candidate: VideoCandidate; hasVideo: boolean }> = [];
      for (const candidate of candidates) {
        const { id } = candidate;
        if (signal.aborted) return [];
        const wait = this.nextRead - performance.now();
        if (wait > 0) await delay(Math.ceil(wait), undefined, { signal });
        const report = this.current(projectId, candidate);
        if (!report) { results.push({ id, status: 'changed' }); continue; }
        this.nextRead = performance.now() + 500;
        try {
          const readSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
          const content = await this.state.readReportForVideoBackfill(report, readSignal);
          readSignal.throwIfAborted();
          if (!content?.trim() || Buffer.byteLength(content) !== report.sizeBytes) {
            results.push({ id, status: 'unreadable' });
            continue;
          }
          ready.push({ report, candidate, hasVideo: await detect(content, report.format) });
        } catch {
          results.push({ id, status: 'unreadable' });
        }
      }

      if (signal.aborted) return [];
      // 从最后一次版本检查到提交之间没有 await。每批仅落盘一次，不走会改时间的正文更新路径。
      const applied = [];
      for (const item of ready) {
        const { report, candidate, hasVideo } = item;
        if (this.current(projectId, candidate) !== report) {
          results.push({ id: candidate.id, status: 'changed' });
          continue;
        }
        report.hasVideo = hasVideo;
        applied.push(item);
      }
      if (!applied.length) return results;
      try {
        this.state.save([{ kind: 'global' }]);
        await this.state.flush();
      } catch (error) {
        // 写入结果未知，不在内存中把本次标记冒充已确认的记录，也不覆盖后来的业务编辑。
        for (const { report, candidate, hasVideo } of applied) {
          if (report.hasVideo === hasVideo && versionOf({ ...report, hasVideo: undefined }) === candidate.version) {
            delete report.hasVideo;
          }
        }
        throw error;
      }
      for (const { report, hasVideo } of applied) {
        const current = this.state.getAcceptanceReport(report.id);
        results.push(current === report && current.hasVideo === hasVideo
          ? { id: report.id, status: 'updated', hasVideo }
          : { id: report.id, status: 'changed' });
      }
      return results;
    } finally {
      this.running = false;
    }
  }
}
