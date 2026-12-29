/**
 * CDS 自己按周期跑的后台工作（备份、自检、清理）。它们各有各的定时器，
 * 这里只登记「是什么、多久一次、上一次怎么样、下一次什么时候」，不负责触发。
 *
 * 只记本次启动以来的情况：重启后没跑过就是没跑过，不拿上一个进程的结果顶替。
 */

export type PlatformTaskGroup = '备份' | '安全' | '巡检' | '清理';
/** attention = 跑完了，但发现了要处理的事；failed = 这一轮没跑成。 */
export type PlatformTaskStatus = 'waiting' | 'running' | 'success' | 'attention' | 'failed';

export interface PlatformTaskDefinition {
  id: string;
  name: string;
  group: PlatformTaskGroup;
  intervalMs: number;
  /** 启动后多久首跑；不填表示与周期相同。 */
  firstDelayMs?: number;
}

export interface PlatformTaskView extends PlatformTaskDefinition {
  status: PlatformTaskStatus;
  message?: string;
  lastStartedAt?: string;
  lastFinishedAt?: string;
  durationMs?: number;
  nextRunAt: string;
  runs: number;
  failures: number;
}

export interface PlatformTaskOutcome {
  status: 'success' | 'attention' | 'failed';
  message?: string;
}

interface Entry {
  definition: PlatformTaskDefinition;
  registeredAt: number;
  nextAt?: () => number;
  running: boolean;
  startedAt?: number;
  finishedAt?: number;
  outcome?: PlatformTaskOutcome;
  pending?: PlatformTaskOutcome;
  runs: number;
  failures: number;
  external?: () => (PlatformTaskOutcome & { at: string }) | null;
}

const MAX_MESSAGE = 300;

export class PlatformTaskRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly onFailures = new Set<(id: string) => void>();
  constructor(private readonly now: () => number = Date.now) {}

  onFailure(listener: (id: string) => void) {
    this.onFailures.add(listener);
    return () => this.onFailures.delete(listener);
  }

  /** 登记并包一层计时。返回的函数交给原来的定时器；它从不抛错。 */
  track(definition: PlatformTaskDefinition, run: () => void | Promise<void>, nextAt?: () => number): () => Promise<void> {
    const entry = this.register(definition);
    entry.nextAt = nextAt;
    return async () => {
      // 上一轮还没完：原任务自己会跳过，这里不能把正在跑的那一轮的起点改掉。
      if (entry.running) { await Promise.resolve().then(run).catch(() => undefined); return; }
      entry.running = true;
      entry.startedAt = this.now();
      entry.pending = undefined;
      try {
        await run();
        entry.outcome = entry.pending || { status: 'success' };
      } catch (error) {
        entry.outcome = { status: 'failed', message: (error as Error).message.slice(0, MAX_MESSAGE) };
        console.error(`[platform-task] ${definition.id}:`, (error as Error).message);
      } finally {
        entry.running = false;
        entry.finishedAt = this.now();
        entry.runs += 1;
        if (entry.outcome?.status === 'failed') {
          entry.failures += 1;
          for (const listener of this.onFailures) {
            try { listener(definition.id); } catch { /* observations cannot fail a platform task */ }
          }
        }
      }
    };
  }

  /** 任务自己有结果账本时（如清理），直接读它，不另记一份。 */
  observe(definition: PlatformTaskDefinition, read: NonNullable<Entry['external']>): void {
    this.register(definition).external = read;
  }

  /** 后台工作大多自己吞掉异常，要由它说明这一轮的结论。 */
  report(id: string, status: PlatformTaskOutcome['status'], message?: string): void {
    const entry = this.entries.get(id);
    if (entry) entry.pending = { status, ...(message ? { message: message.slice(0, MAX_MESSAGE) } : {}) };
  }

  list(): PlatformTaskView[] {
    return [...this.entries.values()].map((entry) => {
      const external = entry.external?.() || null;
      const outcome = external || entry.outcome;
      const iso = (at?: number) => at === undefined ? undefined : new Date(at).toISOString();
      return {
        ...entry.definition,
        status: entry.running ? 'running' : outcome?.status || 'waiting',
        message: outcome?.message,
        lastStartedAt: external ? undefined : iso(entry.startedAt),
        lastFinishedAt: external?.at || iso(entry.finishedAt),
        durationMs: !external && !entry.running && entry.startedAt !== undefined && entry.finishedAt !== undefined ? entry.finishedAt - entry.startedAt : undefined,
        nextRunAt: new Date(entry.nextAt?.() ?? this.nextTick(entry)).toISOString(),
        runs: entry.runs,
        failures: entry.failures,
      };
    });
  }

  private register(definition: PlatformTaskDefinition): Entry {
    const entry: Entry = { definition, registeredAt: this.now(), running: false, runs: 0, failures: 0 };
    this.entries.set(definition.id, entry);
    return entry;
  }

  /** 与 setTimeout 首跑加 setInterval 周期的真实触发时刻一致。 */
  private nextTick(entry: Entry): number {
    const { intervalMs, firstDelayMs } = entry.definition;
    const elapsed = this.now() - entry.registeredAt;
    const periodic = entry.registeredAt + (Math.floor(elapsed / intervalMs) + 1) * intervalMs;
    const first = firstDelayMs === undefined ? Infinity : entry.registeredAt + firstDelayMs;
    return first > this.now() ? Math.min(first, periodic) : periodic;
  }
}

export const platformTasks = new PlatformTaskRegistry();
