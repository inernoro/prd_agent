export type MemoryPeriod = '1h' | '24h' | '7d';
export const otherCoolingCauses = ['manual', 'api', 'idle', 'capacity', 'disk'] as const;
export type OtherCoolingCause = typeof otherCoolingCauses[number];
export type CoolingPair = { at:number; before:MemoryReading|null; after:MemoryReading|null };
export type MemoryBucket = {
  // Existing cooled/lastCooling fields count only memory or startup protection.
  otherCooling?: Partial<Record<OtherCoolingCause, number>>;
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
    sleep?:SleepEstimate|null;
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
    lastCooling: CoolingPair | null;
    lastOtherCooling?: (CoolingPair & { cause: OtherCoolingCause }) | null;
  } | null;
}

const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const reading = (n: number|null) => n === null || (Number.isFinite(n) && n >= 0);

// 当前时点的压力情景。各档有重叠，不能把占用量相加或作为已回收量。
export interface SleepEstimate {
  status: 'enabled' | 'disabled' | 'unknown';
  tickSeconds: number;
  tiers: Array<{
    waitSeconds: number;
    idleSeconds: number;
    candidates: number | null;
    measured: number;
    observedMiB: number | null;
  }>;
}

export function validSleepEstimate(report: SleepEstimate | null | undefined): report is SleepEstimate {
  return !!report && ['enabled', 'disabled', 'unknown'].includes(report.status)
    && count(report.tickSeconds) && report.tickSeconds > 0
    && Array.isArray(report.tiers) && report.tiers.length > 0 && report.tiers.length <= 4
    && report.tiers.every((t, i, all) => t && count(t.waitSeconds) && count(t.idleSeconds) && t.idleSeconds > 0
      && (i === 0 ? t.waitSeconds === 0 : t.waitSeconds > all[i-1].waitSeconds && t.idleSeconds < all[i-1].idleSeconds)
      && (report.status === 'enabled' ? count(t.candidates!) : t.candidates === null)
      && count(t.measured) && t.measured <= (t.candidates ?? 0)
      && (t.candidates && t.measured === t.candidates
        ? Number.isFinite(t.observedMiB) && t.observedMiB! > 0 : t.observedMiB === null));
}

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
  if (t.lastOtherCooling != null && !otherCoolingCauses.includes(t.lastOtherCooling.cause)) return false;
  for (const pair of [t.lastCooling, t.lastOtherCooling]) {
    if (pair != null && (!count(pair.at) || ![pair.before, pair.after].every(r =>
      r === null || (r && count(r.at) && reading(r.freeMiB) && reading(r.waiting))))) return false;
  }
  return t.points.every(p => p && count(p.at) && count(p.samples) && count(p.waitingSamples) &&
    (p.otherCooling === undefined || (p.otherCooling && typeof p.otherCooling === 'object' && !Array.isArray(p.otherCooling)
      && Object.entries(p.otherCooling).every(([key, n]) => otherCoolingCauses.includes(key as OtherCoolingCause) && count(n)))) &&
    count(p.cooled) && reading(p.peak) && reading(p.freeMin) && reading(p.rssPeak));
}
