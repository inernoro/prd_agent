export type MemoryPeriod = '1h' | '24h' | '7d';
export type MemoryBucket = {
  at:number; samples:number; waitingSamples:number; peak:number | null;
  freeMin:number | null; rssPeak:number | null; cooled:number;
};
export type MemoryReading = { at:number; freeMiB:number|null; waiting:number|null };

export interface MemoryReport {
  now:number;
  projects:number;
  current:{
    waiting:number;
    unknown:number;
    longestMs:number;
    serviceMiB:number|null;
    running:number|null;
    measured:number;
    sampledAt:number|null;
    minDeficitMiB?:number|null;
    budget?:{scope:'host'|'docker'; headroomMiB:number; limitMiB:number}|null;
  };
  timeline:{
    from:number; to:number; bucketMs:number;
    persistence:'stored'|'local'|'buffering'|'unavailable'; limited:boolean; truncated:boolean;
    points:MemoryBucket[];
    lastCooling: { at:number; before:MemoryReading|null; after:MemoryReading|null } | null;
  } | null;
}

const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const reading = (n: number|null) => n === null || (Number.isFinite(n) && n >= 0);

// A proxy or an earlier controller may return an empty object with a 200.
// Missing observations must not look like a measured zero or break other panels.
export function hasMemorySnapshot(v: MemoryReport | undefined | null): v is MemoryReport {
  const c = v?.current;
  return !!v && count(v.now) && !!c && count(c.waiting) && count(c.unknown) && c.unknown <= c.waiting &&
    count(c.measured) && (c.running === null || count(c.running)) && count(c.longestMs) &&
    reading(c.serviceMiB) && reading(c.sampledAt) && (c.minDeficitMiB == null || reading(c.minDeficitMiB)) &&
    (c.budget == null || (['host', 'docker'].includes(c.budget.scope) && Number.isFinite(c.budget.headroomMiB)));
}

export function hasMemoryHistory(t: MemoryReport['timeline'] | undefined): boolean {
  if (!t || !count(t.from) || !count(t.to) || t.to <= t.from || !count(t.bucketMs) || !t.bucketMs ||
      !Array.isArray(t.points) || t.points.length > 2048) return false;
  const pair = t.lastCooling;
  if (pair != null && (!count(pair.at) || ![pair.before, pair.after].every(r =>
    r === null || (r && count(r.at) && reading(r.freeMiB) && reading(r.waiting))))) return false;
  return t.points.every(p => p && count(p.at) && count(p.samples) && count(p.waitingSamples) &&
    count(p.cooled) && reading(p.peak) && reading(p.freeMin) && reading(p.rssPeak));
}
