import type { BranchEntry } from '../types.js';
import { opsPeriods } from '../shared/ops-history.js';
import type { QueuedPhase } from './deployment-admission.js';
import { deploymentPhaseBudget, deploymentPreviewMemoryCapacity } from './deployment-phase-budget.js';
import type { SchedulerService } from './scheduler.js';
import { getLatestResourceUsage, observedBranchMiB } from './resource-usage-sampler.js';

import { otherCoolingCauses, type CoolingPair, type MemoryPeriod, type MemoryReport, type MemoryBucket, type OtherCoolingCause } from '../shared/memory-progress.js';
export type { MemoryPeriod };
// Sparse counts only, no branch names, operation ids, commands or request bodies.
export type WaitCounts = { project: string; services: number; unknown: number };
export type MemoryFrame = { at: number; memoryStarts?: WaitCounts[] | null; freeRam?: number | null; rss?: number | null };
export type MemoryHistory = {
  from: number; to: number; frames: MemoryFrame[]; persistence: 'stored' | 'local' | 'buffering' | 'unavailable'; truncated: boolean;
};

// Cap each persisted observation below 4 KiB. An overflow records a gap,
// never a partial count that could appear as zero for an omitted project.
export function collectMemoryStarts(queue: QueuedPhase[]): WaitCounts[] | null {
  const counts = new Map<string,WaitCounts>();
  for (const row of queue) {
    if (row.reason !== 'memory-headroom') continue;
    const project = row.projectId || '';
    if (typeof project !== 'string' || Buffer.byteLength(project, 'utf8') > 96
      || (counts.size >= 24 && !counts.has(project))) return null;
    const group = counts.get(project) ?? { project, services: 0, unknown: 0 };
    group.services++;
    if (row.memory?.availableMB == null) group.unknown++;
    counts.set(project,group);
  }
  return [...counts.values()];
}

export function memoryTimeline(input: MemoryHistory, period: MemoryPeriod, projects: Set<string>,
  host: boolean, global: boolean, branches: BranchEntry[]) {
  const { from, to, persistence } = input;
  let truncated = input.truncated;
  const bucketMs = opsPeriods[period].bucket * 60_000;
  const buckets = new Map<number,MemoryBucket>();
  const pick = (t:number) => {
    const at = Math.floor(t / bucketMs) * bucketMs;
    let b = buckets.get(at);
    if (!b) {
      b = { at, samples:0, waitingSamples:0, peak:null, freeMin:null, rssPeak:null, cooled:0 };
      buckets.set(at,b);
    }
    return b;
  };
  let limited = false;
  const events = new Map<string, { at: number; cause: 'memory' | OtherCoolingCause }>();
  for (const branch of branches) {
    if (branch.mirror || !projects.has(branch.projectId || 'default')) continue;
    const receipts = branch.previewReclaims || [];
    if (receipts.length >= 20) limited = true;
    for (const receipt of receipts) {
      if (receipt.result !== 'cooled') continue;
      const cause = receipt.cause === 'startup' ? 'memory' : receipt.cause;
      if (cause !== 'memory' && !otherCoolingCauses.includes(cause)) continue;
      const t = Date.parse(receipt.at);
      if (!Number.isFinite(t) || t < from || t >= to) continue;
      const key = JSON.stringify([branch.id, receipt.operationId || receipt.at]);
      // Preserve the original count if duplicate receipts disagree about the trigger.
      const prior = events.get(key);
      if (!prior || (prior.cause !== 'memory' && cause === 'memory')) events.set(key, { at: t, cause });
    }
  }
  let lastCooling: CoolingPair | null = null;
  let lastOtherCooling: (CoolingPair & { cause: OtherCoolingCause }) | null = null;
  for (const { at, cause } of events.values()) {
    const bucket = pick(at);
    if (cause === 'memory') {
      bucket.cooled++;
      if (!lastCooling || at > lastCooling.at) lastCooling = { at, before: null, after: null };
    } else {
      const counts = bucket.otherCooling ??= {};
      counts[cause] = (counts[cause] ?? 0) + 1;
      if (!lastOtherCooling || at > lastOtherCooling.at) lastOtherCooling = { at, cause, before: null, after: null };
    }
  }
  const pairs = [lastCooling, lastOtherCooling];
  const seen = new Set<number>();
  for (const frame of input.frames) {
    if (!Number.isFinite(frame.at) || frame.at < from || frame.at >= to || seen.has(frame.at)) continue;
    seen.add(frame.at);
    if (frame.memoryStarts === null) truncated = true;
    if (!Array.isArray(frame.memoryStarts) && !host) continue;
    const b = pick(frame.at);
    if (host && frame.freeRam != null && Number.isFinite(frame.freeRam)) b.freeMin = Math.min(b.freeMin ?? Infinity,frame.freeRam);
    if (host && frame.rss != null && Number.isFinite(frame.rss)) b.rssPeak = Math.max(b.rssPeak ?? 0,frame.rss);
    // Legacy samples have no memory queue measurement. Never backfill them as a zero.
    let waiting:number|null = null;
    if (Array.isArray(frame.memoryStarts) && frame.memoryStarts.every(g => g && typeof g.project === 'string'
      && Number.isSafeInteger(g.services) && g.services > 0)) {
      waiting = 0;
      for (const group of frame.memoryStarts) {
        if (projects.has(group.project) || (host && global && !group.project)) waiting+=group.services;
      }
      b.samples++;
      if (waiting) b.waitingSamples++;
      b.peak = Math.max(b.peak ?? 0,waiting);
    }
    // Pair only observed adjacent readings within two minutes. Never interpolate across a restart.
    for (const pair of pairs) {
      if (!pair || frame.at === pair.at || Math.abs(frame.at - pair.at) > 120_000) continue;
      const side = frame.at < pair.at ? 'before' : 'after';
      const prev = pair[side];
      if (!prev || (side === 'before' ? prev.at < frame.at : frame.at < prev.at)) {
        pair[side] = { at:frame.at, waiting,
          freeMiB:host && frame.freeRam != null && Number.isFinite(frame.freeRam) ? frame.freeRam : null };
      }
    }
  }
  return { from,to,persistence,truncated,bucketMs,limited,lastCooling,lastOtherCooling,points:[...buckets.values()].sort((a,b)=>a.at-b.at) };
}

export async function readMemoryProgress(projectIds: string[], host: boolean, global: boolean, branches: () => BranchEntry[],
  period: MemoryPeriod | 'now', history?: { memoryFrames(period: MemoryPeriod): Promise<MemoryHistory> },
  scheduler?: Pick<SchedulerService, 'sleepEstimate'>): Promise<MemoryReport> {
  const projects = new Set(projectIds);
  const data = period === 'now' ? undefined : await history?.memoryFrames(period);
  // Read current queue only after the potentially slower history lookup.
  const capacity = host ? await deploymentPreviewMemoryCapacity() : null;
  const now = Date.now();
  const waiting = deploymentPhaseBudget.startQueueSnapshot().filter(q => q.reason === 'memory-headroom'
    && (q.projectId ? projects.has(q.projectId) : host && global));
  const usage = getLatestResourceUsage();
  const rows = usage && usage.sampledAt <= now && now - usage.sampledAt < 2 * usage.intervalMs
    ? usage.projects.filter(p => projects.has(p.projectId)) : [];
  const active = rows.filter(p => p.runningContainers > 0);
  const measured = active.reduce((n,p)=>n+(p.measuredMemoryContainers ?? 0),0);
  const mib = active.reduce((n,p)=>n+p.memUsedMB,0);
  const deficits = waiting.flatMap(q => q.memory?.deficitMB != null ? [q.memory.deficitMB] : []);
  const timeline = data && period !== 'now' && memoryTimeline(data,period,projects,host,global,branches());
  let sleep: MemoryReport['current']['sleep'];
  if (host && period !== 'now') {
    try {
      sleep = scheduler?.sleepEstimate?.(projects, branch => observedBranchMiB(branch, now));
    } catch {
      // Explicit null is rejected by the report monitor and client validator.
      // Keep the live queue and timeline available even if inventory is malformed.
      sleep = null;
    }
  }
  return { now, projects:projects.size, timeline:timeline || null,
    current: { ...(sleep !== undefined && { sleep }), waiting:waiting.length, unknown:waiting.length-deficits.length,
      longestMs:waiting.reduce((t,q)=>Math.max(t,now-q.enqueuedAt),0),
      measured, sampledAt:active.length ? usage!.sampledAt : null,
      serviceMiB:measured > 0 && Number.isFinite(mib) && mib > 0 ? Math.round(mib) : null,
      running:active.length ? active.reduce((n,p)=>n+p.runningContainers,0) : null,
      ...(host && { minDeficitMiB:deficits.length ? Math.ceil(Math.min(...deficits)) : null,
        budget:capacity ? {scope:capacity.scope, headroomMiB:Math.floor(capacity.limitMB-capacity.usedMB),
          limitMiB: Math.floor(capacity.limitMB)} : null }) } };
}
