/** A scoped slice explicitly carries its tombstones. Never infer deletion of
 * a different project's records from a partial set of candidates. */
export class ProjectIds extends Set<string> {
  readonly removed = new Set<string>();
}

export interface EntitySlice<T> {
  ids: Set<string>;
  entities: Map<string, T>;
}

export function mergeSlice<T>(a?: EntitySlice<T>, b?: EntitySlice<T>): EntitySlice<T> | undefined {
  if (!a || !b) return b ?? a;
  const entities = new Map([...a.entities, ...b.entities]);
  if (!(a.ids instanceof ProjectIds && b.ids instanceof ProjectIds)) return { ids: b.ids, entities };
  const ids = new ProjectIds([...a.ids, ...b.ids]);
  for (const id of [...a.ids.removed, ...b.ids.removed]) {
    if (b.ids.has(id)) continue;
    ids.delete(id);
    ids.removed.add(id);
    entities.delete(id);
  }
  return { ids, entities };
}

/** Track intended ownership, including a write that is still in flight.
 * Failed changes (including deletes) stay in that owner's queue. */
export class ProjectPartition<T> {
  private owners = new Map<string, string>();
  private active = new Map<string, Promise<unknown>>();
  constructor(private readonly owner: (id: string, entity: T) => string) {}

  /** A branch id can be reused across projects. Reserve every affected key
   * before awaiting any predecessor. Only actual in-flight work is a dependency,
   * never a later flush of the old owner (which could cause circular waits).
   * A superseded retry cannot overwrite or delete the new owner's version. */
  reserve(owner: string, slice: EntitySlice<T> | undefined, done: Promise<unknown>, waits: Set<Promise<unknown>>) {
    if (!slice || !(slice.ids instanceof ProjectIds)) return;
    const { ids } = slice;
    const claimed: string[] = [];
    for (const id of [...ids, ...ids.removed]) {
      const current = this.owners.get(id);
      if (current !== owner && (current !== undefined || !ids.removed.has(id))) {
        ids.delete(id);
        ids.removed.delete(id);
        slice.entities.delete(id);
        continue;
      }
      const previous = this.active.get(id);
      if (previous) waits.add(previous);
      this.active.set(id, done);
      claimed.push(id);
    }
    void done.then(() => {
      for (const id of claimed) if (this.active.get(id) === done) this.active.delete(id);
    });
  }

  reset(items: Iterable<[string, T]>) {
    this.owners.clear();
    for (const [id, entity] of items) this.owners.set(id, this.owner(id, entity));
  }

  split(slice: EntitySlice<T> | undefined, accept: (projectId: string, work: EntitySlice<T>) => void) {
    if (!slice) return;
    const groups = new Map<string, { ids: ProjectIds; entities: Map<string, T> }>();
    const group = (project: string) => {
      let work = groups.get(project);
      if (!work) groups.set(project, work = { ids: new ProjectIds(), entities: new Map() });
      return work;
    };
    for (const [id, entity] of slice.entities) {
      if (!slice.ids.has(id)) continue;
      const owner = this.owner(id, entity);
      this.owners.set(id, owner);
      const work = group(owner);
      work.entities.set(id, entity);
      work.ids.add(id);
    }
    for (const [id, owner] of this.owners) {
      if (slice.ids.has(id)) continue;
      group(owner).ids.removed.add(id);
      this.owners.delete(id);
    }
    for (const [owner, work] of groups) accept(owner, work);
  }
}

export function isSizeError(error: unknown): boolean {
  const { code, name, message } = (error ?? {}) as Error & { code?: number };
  return code === 10334 || code === 17419 || (name === 'BSONError' || name === 'MongoInvalidArgumentError'
    || name === 'MongoServerError' || name === 'RangeError') && /too large|larger than|exceeds.*size|offset.*range/i.test(message);
}

type Result = { error: unknown } | undefined;
interface Job<T> {
  work: T;
  done: Promise<Result>;
  resolve: (result: Result) => void;
}
interface Lane<T> {
  current?: Job<T>;
  next?: Job<T>;
  failed?: { work: T; error: unknown; attempts: number };
  timer?: NodeJS.Timeout;
}

/** Independent single-writer queues. A slow write holds only its own queue.
 * Coalesce at most one successor per owner. A barrier captures the current
 * tail at call time, so future writes cannot satisfy an older failed flush. */
export class ProjectWrites<T> {
  private readonly lanes = new Map<string, Lane<T>>();
  constructor(
    private readonly execute: (id: string, work: T, done: Promise<unknown>) => Promise<void>,
    private readonly merge: (a: T, b: T) => T,
    private readonly onFailure: (id: string, work: T, error: unknown) => void,
  ) {}

  busy(id: string) { return this.lanes.has(id); }
  unhealthy() { return [...this.lanes.values()].some(lane => lane.failed); }

  enqueue(id: string, work: T) {
    let lane = this.lanes.get(id);
    if (!lane) this.lanes.set(id, lane = {});
    if (lane.next) {
      lane.next.work = this.merge(lane.next.work, work);
      return;
    }
    let resolve!: (result: Result) => void;
    const done = new Promise<Result>(finish => { resolve = finish; });
    lane.next = { work, done, resolve };
    if (!lane.current) void this.start(id, lane);
  }

  private async start(id: string, lane: Lane<T>) {
    clearTimeout(lane.timer);
    const job = lane.current = lane.next!;
    lane.next = undefined;
    const failed = lane.failed;
    const work = failed && failed.work !== job.work ? this.merge(failed.work, job.work) : job.work;
    try {
      await this.execute(id, work, job.done);
      lane.failed = undefined;
      job.resolve(undefined);
    } catch (error) {
      const attempts = (failed?.attempts ?? 0) + 1;
      lane.failed = { work, error, attempts };
      this.onFailure(id, work, error);
      job.resolve({ error });
      if (!isSizeError(error) && attempts <= 3) {
        lane.timer = setTimeout(() => this.enqueue(id, work), 5000 * 2 ** (attempts - 1));
        lane.timer.unref?.();
      }
    } finally {
      lane.current = undefined;
      if (lane.next) void this.start(id, lane);
      else if (!lane.failed) this.lanes.delete(id);
    }
  }

  async barrier(projectId?: string, retry = false, allowCurrent?: (work: T) => boolean) {
    const waits: Promise<Result>[] = [];
    for (const [id, lane] of this.lanes) {
      if (projectId !== undefined && id !== projectId) continue;
      if (!lane.next && !lane.failed && lane.current && allowCurrent?.(lane.current.work)) continue;
      if (retry && lane.failed && !lane.current && !isSizeError(lane.failed.error)) this.enqueue(id, lane.failed.work);
      const tail = lane.next ?? lane.current;
      if (tail) waits.push(tail.done);
      else if (lane.failed) waits.push(Promise.resolve({ error: lane.failed.error }));
    }
    const failure = (await Promise.all(waits)).find(result => result !== undefined);
    if (failure) throw failure.error;
  }

  reset() {
    for (const lane of this.lanes.values()) clearTimeout(lane.timer);
    this.lanes.clear();
  }
}
