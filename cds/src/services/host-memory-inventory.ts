import type { BranchEntry, InfraService } from '../types.js';
import { isLocallyOwned } from './executor-ownership.js';
import { serviceRuntimeRefs } from './service-runtime.js';

// A match is only a registry hint. Never feed these rollups to the reaper or admission control.
type Group = 'branch' | 'infrastructure' | 'system' | 'unmatched' | 'ambiguous';
type Claim = { group: Group; owner: string };
export type MemoryClaims = Map<string, Claim>;
type Totals = { running: number; measured: number; memMiB: number };
const groups: Group[] = ['branch', 'infrastructure', 'system', 'unmatched', 'ambiguous'];
const conflict: Claim = { group: 'ambiguous', owner: '' };

export function memoryClaims(branches: BranchEntry[], infra: InfraService[], running: ReadonlySet<string>): MemoryClaims {
  const claims: MemoryClaims = new Map();
  const claim = (name: string | undefined, group: Group, owner: string) => {
    if (!name || !running.has(name)) return;
    const prev = claims.get(name);
    claims.set(name, prev && (prev.owner !== owner || prev.group !== group) ? conflict : { group, owner });
  };
  for (const b of branches) {
    // A remote name alone cannot own a local container.
    if (!isLocallyOwned(b.executorId) || b.remoteDeployment || b.mirror) continue;
    const owner = JSON.stringify([b.projectId, b.id]);
    for (const service of Object.values(b.services || {})) {
      for (const runtime of serviceRuntimeRefs(service)) claim(runtime.containerName, 'branch', owner);
    }
    for (const set of Object.values(b.replicaSets || {})) {
      for (const member of set.members) claim(member.containerName, 'branch', owner);
    }
  }
  const primary = 'cds-state-mongo';
  for (const s of infra) {
    const group = s.scope === 'system' && s.projectId === '__system__' ? 'system'
      : s.scope === 'project' && s.projectId && s.projectId !== '__system__' ? 'infrastructure' : 'ambiguous';
    claim(s.containerName, group, JSON.stringify([s.projectId, s.id]));
  }
  if (process.env.CDS_MONGO_CONTAINER === primary) {
    claim(primary, 'system', JSON.stringify(['__system__', primary]));
  }
  return claims;
}

export function summarizeHostMemory(
  running: ReadonlySet<string>, before: MemoryClaims, after: MemoryClaims,
  stats: ReadonlyMap<string, { memUsedBytes: number }>, sampledAt: number, intervalMs: number,
  hostUsedMiB: number | null,
) {
  const totals = Object.fromEntries(groups.map(g => [g, { running: 0, measured: 0, memMiB: 0 }])) as Record<Group, Totals>;
  let measured = 0;
  let memMiB = 0;
  for (const name of running) {
    const a = before.get(name), b = after.get(name);
    const group = a?.owner !== b?.owner || a?.group !== b?.group ? 'ambiguous' : b?.group ?? 'unmatched';
    const bucket = totals[group];
    bucket.running++;
    const bytes = stats.get(name)?.memUsedBytes;
    if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) continue;
    bucket.measured++;
    measured++;
    bucket.memMiB += bytes / 1048576;
    memMiB += bytes / 1048576;
  }
  const round = (v: number) => Math.round(v * 10) / 10;
  for (const g of groups) totals[g].memMiB = round(totals[g].memMiB);
  // MemAvailable and Docker working set use different accounting. Do not invent a residual on partial frames.
  const host = hostUsedMiB != null && Number.isFinite(hostUsedMiB) && hostUsedMiB >= 0 ? hostUsedMiB : null;
  return { sampledAt, intervalMs, running: running.size, measured, memMiB: round(memMiB), groups: totals,
    hostUsedMiB: host == null ? null : round(host),
    differenceMiB: host == null || measured !== running.size ? null : round(host - memMiB) };
}
