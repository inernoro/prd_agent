/**
 * 发布输出归档。
 *
 * 状态库里每次发布只留最近 500 行，结束后还会再压缩；超过保留期的记录整条淘汰。排查老问题时
 * 恰好缺的就是前面那段。这里把每一行（已脱敏后的同一份）顺手写到本机文件，结束时再记一条摘要：
 *   原文：每个环境最近 100 次、最长 180 天；
 *   摘要：一直留着（每个项目 5000 条），原文清掉后仍查得到谁在什么时候发了什么、成没成。
 * 归档是旁路：写不进去只告警，绝不影响发布本身。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ReleaseLogEntry, ReleaseRun } from '../types.js';
import { isReleaseRunTerminal } from './release-retention.js';
import { releaseEvents, type ReleaseEventEnvelope } from './release-events.js';

export const KEEP_RAW_LOGS_PER_TARGET = 100;
export const KEEP_RAW_LOG_DAYS = 180;
const MAX_SUMMARIES_PER_PROJECT = 5_000;
const MAX_RAW_BYTES = 8 * 1024 * 1024;
const FLUSH_MS = 500;
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;

export type ReleaseRunSummary = Pick<ReleaseRun, 'releaseId' | 'projectId' | 'branchId' | 'commitSha' | 'targetId' | 'status' | 'startedAt' | 'finishedAt'
  | 'operator' | 'planId' | 'rollbackOf' | 'errorMessage'> & { orderId?: string; orderNumber?: number; branchName?: string; rawLines: number; keyLines: number; archivedAt: string };

export const isKeyReleaseLine = (log: Pick<ReleaseLogEntry, 'level' | 'message'>): boolean => log.level !== 'info' || /\[(拦住|告警)\]/.test(log.message);

export class ReleaseLogArchive {
  private readonly pending = new Map<string, ReleaseLogEntry[]>();
  private readonly written = new Map<string, number>();
  private readonly summaries = new Map<string, ReleaseRunSummary>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** orderOf：执行属于哪张发布单。单号一并记下，发布单淘汰后历史里仍查得到。 */
  constructor(private readonly root: string, private readonly orderOf: (runId: string) => { id: string; number: number } | undefined = () => undefined,
    private readonly now: () => number = Date.now) {
    try {
      const file = this.ledger();
      if (fs.existsSync(file)) for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        try { const row = JSON.parse(line) as ReleaseRunSummary; if (row.releaseId) this.summaries.set(row.releaseId, row); } catch { /* 半行：进程写到一半断掉，跳过 */ }
      }
    } catch (error) { this.warn(error); }
    releaseEvents.on('any', this.listener);
  }

  private readonly listener = (event: ReleaseEventEnvelope): void => this.onEvent(event);
  close(): void { releaseEvents.off('any', this.listener); this.flush(); }
  private ledger(): string { return path.join(this.root, 'summaries.ndjson'); }
  private file(id: string): string { return path.join(this.root, 'logs', `${id}.ndjson`); }
  private warn(error: unknown): void { console.warn(`[release-archive] ${error instanceof Error ? error.message : String(error)}`); }

  /** 第一次真要写时才建目录：只读地打开发布中心不该在仓库里留下空目录。 */
  private ensureRoot(): void { fs.mkdirSync(path.join(this.root, 'logs'), { recursive: true, mode: 0o700 }); }

  private onEvent(event: ReleaseEventEnvelope): void {
    if (event.type === 'release.log') {
      const id = event.payload.releaseId;
      if (!SAFE_ID.test(id)) return;
      const rows = this.pending.get(id) || [];
      rows.push(event.payload.log);
      this.pending.set(id, rows);
      this.timer ||= setTimeout(() => this.flush(), FLUSH_MS);
      this.timer.unref?.();
    } else if (isReleaseRunTerminal(event.payload.run.status)) this.settle(event.payload.run);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const [id, rows] of this.pending) {
      const used = this.written.get(id) || 0;
      if (used < MAX_RAW_BYTES) try {
        const body = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
        this.ensureRoot();
        fs.appendFileSync(this.file(id), body, { mode: 0o600 });
        this.written.set(id, used + Buffer.byteLength(body));
      } catch (error) { this.warn(error); }
    }
    this.pending.clear();
  }

  private settle(run: ReleaseRun): void {
    this.flush();
    const logs = this.read(run.releaseId) || run.logs || [];
    const order = this.orderOf(run.releaseId);
    const row: ReleaseRunSummary = { releaseId: run.releaseId, projectId: run.projectId, branchId: run.branchId, commitSha: run.commitSha, targetId: run.targetId,
      status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt, operator: run.operator, orderId: order?.id, orderNumber: order?.number, planId: run.planId,
      rollbackOf: run.rollbackOf, errorMessage: run.errorMessage?.slice(0, 300), branchName: run.artifact?.branchName,
      rawLines: logs.length, keyLines: logs.filter(isKeyReleaseLine).length, archivedAt: new Date(this.now()).toISOString() };
    // 终态事件会随步骤收尾重复发出：内容没变就不再记一行。
    const before = this.summaries.get(row.releaseId);
    if (before && JSON.stringify({ ...before, archivedAt: '' }) === JSON.stringify({ ...row, archivedAt: '' })) return;
    this.summaries.set(row.releaseId, row);
    this.written.delete(run.releaseId);
    try {
      this.ensureRoot();
      fs.appendFileSync(this.ledger(), JSON.stringify(row) + '\n', { mode: 0o600 });
      this.prune(run.projectId, run.targetId);
    } catch (error) { this.warn(error); }
  }

  private prune(projectId: string, targetId: string): void {
    const newest = (rows: ReleaseRunSummary[]) => rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const cutoff = this.now() - KEEP_RAW_LOG_DAYS * 86_400_000;
    newest([...this.summaries.values()].filter(row => row.targetId === targetId)).forEach((row, index) => {
      if (index >= KEEP_RAW_LOGS_PER_TARGET || Date.parse(row.startedAt) < cutoff) fs.rmSync(this.file(row.releaseId), { force: true });
    });
    const extra = newest([...this.summaries.values()].filter(row => row.projectId === projectId)).slice(MAX_SUMMARIES_PER_PROJECT);
    if (extra.length < 200) return;
    // 攒够一批再整份重写，平时只追加。
    for (const row of extra) { this.summaries.delete(row.releaseId); fs.rmSync(this.file(row.releaseId), { force: true }); }
    const next = `${this.ledger()}.next`;
    fs.writeFileSync(next, [...this.summaries.values()].map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
    fs.renameSync(next, this.ledger());
  }

  /** 完整输出；没有归档（老记录、已过保留期）返回 undefined，由调用方退回状态库里剩的那段。 */
  read(id: string): ReleaseLogEntry[] | undefined {
    if (!SAFE_ID.test(id)) return undefined;
    if (this.pending.has(id)) this.flush();
    let body: string;
    try { body = fs.readFileSync(this.file(id), 'utf8'); } catch { return undefined; }
    return body.split('\n').flatMap(line => { try { return line ? [JSON.parse(line) as ReleaseLogEntry] : []; } catch { return []; } });
  }
  has(id: string): boolean { return SAFE_ID.test(id) && fs.existsSync(this.file(id)); }
  list(projectId: string): ReleaseRunSummary[] { return [...this.summaries.values()].filter(row => row.projectId === projectId); }
}
