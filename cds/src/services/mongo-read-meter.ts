/** Only fixed labels leave the process. Do not retain filters, records, actor IDs or errors. */
const labels = new Map([
  ['cds_design_workspace_commits', '设计稿修订'],
  ['design-library', '设计库摘要'],
  ['design-library-keys', '设计库修订索引'],
  ['design-library-checkpoint', '设计库快照'],
  ['design-reviews', '设计评审通知'],
  ['design-board-index', '设计画板索引'],
  ['cds_design_board_commits', '设计画板修订'],
  ['cds_engineering_planning_commits', '工程规划修订'],
  ['cds_improvement_commits', '持续优化报告'],
  ['cds_healing_issues', '自愈中心问题池'],
  ['cds_preview_access_requests', '预览访问申请'],
  ['cds_projects', '项目状态'], ['cds_branches', '分支状态'],
  ['cds_deployment_runs', '部署记录'], ['cds_deployment_versions', '部署版本'],
  ['cds_self_update_history', '更新记录'], ['cds_webhook_deliveries', '推送回执'],
  ['cds_activity_logs', '项目活动'], ['cds_acceptance_tasks', '验收任务'],
  ['http-history', 'HTTP 请求历史'], ['server-history', '系统事件历史'],
  ['http-self-check', 'HTTP 请求巡检'],
  ['http-prune-count', 'HTTP 日志计数'], ['server-prune-count', '系统事件计数'],
  ['http-prune', 'HTTP 日志回收'], ['server-prune', '系统事件回收'],
  ['speed', '接口耗时'],
  ['account-reads', '账号与成员'],
]);
interface Stat {
  name: string;
  count: number;
  documents: number;
  maxDocuments: number;
  streamBatches?: number;
  streamYields?: number;
  streamYieldMs?: number;
  totalMs: number;
  maxMs: number;
  errors: number;
}
type Bucket = Map<string, Stat>;
type Pauses = { count: number; ms: number };
const minute = 60_000;
const warmup = 2 * minute;

function record(bucket: Bucket, name: string, elapsed: number, documents: number, error: boolean, batches: number, pauses?: Pauses) {
  let stat = bucket.get(name);
  if (!stat) {
    stat = { name, count: 0, documents: 0, maxDocuments: 0, totalMs: 0, maxMs: 0, errors: 0 };
    bucket.set(name, stat);
  }
  stat.count++;
  stat.documents += documents;
  stat.maxDocuments = Math.max(stat.maxDocuments, documents);
  if (batches) stat.streamBatches = (stat.streamBatches ?? 0) + batches;
  if (pauses?.count) {
    stat.streamYields = (stat.streamYields ?? 0) + pauses.count;
    stat.streamYieldMs = (stat.streamYieldMs ?? 0) + pauses.ms;
  }
  stat.totalMs += elapsed;
  stat.maxMs = Math.max(stat.maxMs, elapsed);
  if (error) stat.errors++;
}

function snapshot(bucket: Bucket, offset: number, durationMs: number) {
  const rows = Array.from(bucket.values(), row => ({
    ...row, totalMs: Math.round(row.totalMs * 10) / 10, maxMs: Math.round(row.maxMs * 10) / 10,
    ...(row.streamYieldMs === undefined ? {} : { streamYieldMs: Math.round(row.streamYieldMs * 10) / 10 }),
  })).sort((a, b) => b.totalMs - a.totalMs || b.documents - a.documents);
  return { startedAt: new Date(performance.timeOrigin + offset).toISOString(), durationMs: Math.floor(durationMs), rows };
}

/** Cursor wall time includes waiting and decoding. Attribute to the minute of completion. */
export class MongoReadMeter {
  private start = 0;
  private current: Bucket = new Map();
  private previous: Bucket = new Map();
  private readonly startup: Bucket = new Map();
  private readonly active = new Map<string, number>();
  constructor(private readonly now = () => performance.now()) {}

  private rotate(now: number) {
    const start = Math.floor(now / minute) * minute;
    if (start <= this.start) return;
    this.previous = start === this.start + minute ? this.current : new Map();
    this.current = new Map();
    this.start = start;
  }

  // Count returns a scalar. Never present collection size as documents loaded into CDS.
  count(source: 'http-prune-count' | 'server-prune-count', run: () => Promise<number>): Promise<number> {
    return this.measure(source, run);
  }

  read<T>(source: string, cursor: { toArray(): Promise<T[]> }): Promise<T[]> {
    return this.measure(source, async recordCount => {
      const rows = await cursor.toArray();
      recordCount(rows.length);
      return rows;
    });
  }

  /** End-to-end cursor time includes consumption. Partial rows count even if the draft is discarded. */
  scan<T>(source: string, cursor: AsyncIterable<T> & { bufferedCount?(): number }, visit: (row: T) => void): Promise<void> {
    // Projections and index keys are usually cheap. A fixed 32-row quantum
    // makes a 12k-row index wait behind other callbacks 375 times. Check
    // elapsed time after each row with a tighter budget for lightweight reads.
    // The next row may still take longer than the budget by itself.
    const projection = source === 'design-library-keys' || source === 'design-library';
    const maxRows = projection ? 256 : 32;
    const budgetMs = projection ? 1 : 4;
    const pauses = { count: 0, ms: 0 };
    return this.measure(source, async recordCount => {
      let count = 0, batches = 0, served = 0;
      let buffered = 0, sliceStart = this.now();
      for await (const row of cursor) {
        // Count nonempty cursor batches only, without advancing the cursor.
        if (buffered === 0 && cursor.bufferedCount) {
          batches++;
          buffered = cursor.bufferedCount();
        } else if (buffered > 0) buffered--;
        recordCount(++count, batches);
        visit(row);
        const before = this.now();
        if (++served >= maxRows || before - sliceStart >= budgetMs) {
          await new Promise<void>(resolve => setImmediate(resolve));
          served = 0;
          sliceStart = this.now();
          pauses.count++;
          pauses.ms += sliceStart - before;
        }
      }
    }, pauses);
  }

  private async measure<R>(source: string, run: (count: (value: number, batches?: number) => void) => Promise<R>, pauses?: Pauses): Promise<R> {
    const name = labels.get(source) ?? '其他集合';
    const start = this.now();
    this.active.set(name, (this.active.get(name) ?? 0) + 1);
    let count = 0, batches = 0;
    let failed = true;
    try {
      const result = await run((value, seen = 0) => { count = value; batches = seen; });
      failed = false;
      return result;
    } finally {
      const end = this.now();
      const left = this.active.get(name)! - 1;
      if (left) this.active.set(name, left);
      else this.active.delete(name);
      this.rotate(end);
      record(this.current, name, end - start, count, failed, batches, pauses);
      if (end < warmup) record(this.startup, name, end - start, count, failed, batches, pauses);
    }
  }

  snapshot() {
    const at = this.now();
    this.rotate(at);
    return {
      current: snapshot(this.current, this.start, at - this.start),
      previous: this.start ? snapshot(this.previous, this.start - minute, minute) : null,
      startup: snapshot(this.startup, 0, Math.min(at, warmup)),
      active: Array.from(this.active, ([name, count]) => ({ name, count })),
    };
  }
}
export const mongoReadMeter = new MongoReadMeter();
