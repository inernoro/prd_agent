/**
 * Short-lived, recomputable reads only. One idle timer per cache, independent
 * of traffic. Expired values must not keep whole project graphs reachable
 * until someone next requests the same project.
 */
export class ExpiringReadCache<T> {
  private readonly entries = new Map<string, { value: T; expires: number }>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly ttlMs: number, private readonly limit: number) {}

  get size(): number {
    return this.entries.size;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.expires > Date.now()) return entry.value;
    this.delete(key);
  }

  set(key: string, value: T): void {
    if (!(this.ttlMs > 0) || !Number.isFinite(this.ttlMs) || !(this.limit > 0)) return;
    this.entries.delete(key);
    if (this.entries.size >= this.limit) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, { value, expires: Date.now() + this.ttlMs });
    this.schedule();
  }

  delete(key: string): void {
    if (this.entries.delete(key) && !this.size) this.clear();
  }

  clear(): void {
    this.entries.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    if (this.timer || !this.size) return;
    // Equal TTLs, ordered by insertion. On replacement the original timer
    // may wake early. Recheck the current deadline before evicting anything.
    const head = this.entries.values().next().value!;
    const delay = Math.min(2_147_483_647, Math.max(1, head.expires - Date.now()));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const now = Date.now();
      for (const [key, entry] of this.entries) {
        if (entry.expires <= now) this.entries.delete(key);
      }
      this.schedule();
    }, delay);
    this.timer.unref?.();
  }
}
