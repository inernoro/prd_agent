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
