import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isCodeReviewReport } from '../shared/report-kind.js';
import type { AcceptanceReportMeta } from '../types.js';
import type { StateService } from './state.js';
import { reportHasVideoAsync } from './report-video.js';

export const VIDEO_BATCH_LIMIT = 5;
export type VideoCandidate = { id: string; version: string };
type Result = { id: string; status: 'changed' | 'unreadable' | 'updated'; hasVideo?: boolean };

const versionOf = (report: AcceptanceReportMeta) =>
  createHash('sha256').update(JSON.stringify(report)).digest('hex');

// 写入失败与确认回执丢失不可区分。只追踪本进程写过且版本未变的对象，不删除可能已落盘的标记。
const receipts = new WeakMap<AcceptanceReportMeta, { before: string; after: string }>();
function unconfirmed(report: AcceptanceReportMeta) {
  const receipt = receipts.get(report);
  if (receipt && receipt.after === versionOf(report)) return receipt;
}

export function videoInventory(state: StateService, projectId: string | null, after: string, limit: number) {
  // 缺失与待确认分开统计。游标不依赖剩余数量或可变的排序时间。
  const counts = () => ({ total: 0, missing: 0, unconfirmed: 0 });
  const byCategory = { monitor: counts(), codeReview: counts(), other: counts() };
  const totals = counts();
  const pending: AcceptanceReportMeta[] = [];
  for (const report of state.getState().acceptanceReports ?? []) {
    if (projectId !== null && report.projectId !== projectId) continue;
    const group = report.monitorEvent ? byCategory.monitor : isCodeReviewReport(report) ? byCategory.codeReview : byCategory.other;
    group.total++;
    totals.total++;
    if (Object.hasOwn(report, 'hasVideo')) {
      if (!unconfirmed(report)) continue;
      group.unconfirmed++;
      totals.unconfirmed++;
    } else {
      group.missing++;
      totals.missing++;
    }
    if (report.id > after) pending.push(report);
  }
  pending.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const candidates = pending.slice(0, limit).map(report => ({
    id: report.id, version: unconfirmed(report)?.before ?? versionOf(report),
  }));
  return { ...totals, byCategory, projectId, candidates, nextAfter: pending.length > limit ? candidates.at(-1)!.id : null };
}

/** 由正在提供服务的 StateService 单写，禁止另起进程重写整个状态快照。 */
export class ReportVideoBackfill {
  private running = false;
  private nextRead = 0;

  constructor(private readonly state: StateService) {}

  private current(projectId: string | null, candidate: VideoCandidate) {
    const report = this.state.getAcceptanceReport(candidate.id);
    if (!report || (projectId !== null && report.projectId !== projectId)
        || this.state.isReportWritePending(candidate.id)) return;
    const version = Object.hasOwn(report, 'hasVideo') ? unconfirmed(report)?.before : versionOf(report);
    return version === candidate.version ? report : undefined;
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
        // 只有显式重提原来的版本才能再次确认。既不重新解析，也不重写现有的值。
        if (report.hasVideo !== undefined) {
          ready.push({ report, candidate, hasVideo: report.hasVideo });
          continue;
        }
        this.nextRead = performance.now() + 500;
        try {
          const readSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
          const content = await this.state.readReportForVideoBackfill(report, readSignal);
          readSignal.throwIfAborted();
          if (!content?.trim() || Buffer.byteLength(content) !== report.sizeBytes) {
            results.push({ id, status: 'unreadable' });
            continue;
          }
          ready.push({ report, candidate, hasVideo: await reportHasVideoAsync(content, report.format) });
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
        if (!Object.hasOwn(report, 'hasVideo')) {
          report.hasVideo = hasVideo;
          receipts.set(report, { before: candidate.version, after: versionOf(report) });
        }
        applied.push(item);
      }
      if (!applied.length) return results;
      this.state.save([{ kind: 'global' }]);
      await this.state.flush(null);
      for (const { report, candidate, hasVideo } of applied) {
        const current = this.current(projectId, candidate);
        receipts.delete(report);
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
