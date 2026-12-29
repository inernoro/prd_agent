import type { BranchEntry, InfraService } from '../types.js';
import { isLocallyOwned } from './executor-ownership.js';
import { serviceRuntimeRefs } from './service-runtime.js';

// A match is only a registry hint. Never feed these rollups to the reaper or admission control.
// Only the observation lane may use these hints. Docker substitutes a constant
// category instead of serializing arbitrary label values, images or commands.
export const ownershipFormat = '{{.Names}}|{{.ID}}|'
  + '{{if eq (.Label "cds.managed") "true"}}'
  + '{{if eq (.Label "cds.type") "app"}}application'
  + '{{else if eq (.Label "cds.type") "infra"}}infrastructure'
  + '{{else if eq (.Label "cds.type") "job"}}job'
  + '{{else if or (eq (.Label "cds.type") "agent-session") (eq (.Label "cds.type") "agent-output-export")}}agent'
  + '{{else}}managed{{end}}'
  + '{{else if .Label "cds.type"}}typed'
  + '{{else if .Label "com.docker.compose.project"}}compose'
  + '{{else}}unlabeled{{end}}';
const hints = ['application', 'infrastructure', 'job', 'agent', 'managed', 'typed', 'compose', 'unlabeled', 'unknown'] as const;
type Hint = typeof hints[number];
export type OwnershipHint = { id: string; hint: Hint };
export function parseOwnershipHints(output: string) {
  const rows = new Map<string, OwnershipHint>();
  const ids = new Set<string>();
  for (const line of output.split('\n').filter(Boolean)) {
    const [name, id, hint, extra] = line.split('|');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name) || !/^[a-f0-9]{12}$/.test(id || '')
      || !hints.includes(hint as Hint) || extra !== undefined || rows.has(name) || ids.has(id)) return null;
    ids.add(id);
    rows.set(name, { id, hint: hint as Hint });
  }
  return rows;
}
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
  stats: ReadonlyMap<string, { memUsedBytes: number; id?: string }>, sampledAt: number, intervalMs: number,
  hostUsedMiB: number | null, observation?: ReadonlyMap<string, OwnershipHint>,
) {
  const totals = Object.fromEntries(groups.map(g => [g, { running: 0, measured: 0, memMiB: 0 }])) as Record<Group, Totals>;
  const unmatchedByLabel = Object.fromEntries(hints.map(k => [k, { running: 0, measured: 0, memMiB: 0 }])) as Record<Hint, Totals>;
  let measured = 0;
  let memMiB = 0;
  for (const name of running) {
    const a = before.get(name), b = after.get(name);
    const group = a?.owner !== b?.owner || a?.group !== b?.group ? 'ambiguous' : b?.group ?? 'unmatched';
    const bucket = totals[group];
    bucket.running++;
    const stat = stats.get(name);
    const row = observation?.get(name);
    const match = row && stat?.id && (stat.id === row.id || (/^[0-9a-f]{64}$/.test(stat.id) && stat.id.startsWith(row.id)));
    // A same-name replacement or a missing immutable sample cannot provide a label attribution.
    const detail = group === 'unmatched' ? unmatchedByLabel[match ? row.hint : 'unknown'] : undefined;
    if (detail) detail.running++;
    const bytes = stat?.memUsedBytes;
    if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) continue;
    if (detail) { detail.measured++; detail.memMiB += bytes / 1048576; }
    bucket.measured++;
    measured++;
    bucket.memMiB += bytes / 1048576;
    memMiB += bytes / 1048576;
  }
  const round = (v: number) => Math.round(v * 10) / 10;
  for (const g of groups) totals[g].memMiB = round(totals[g].memMiB);
  for (const k of hints) unmatchedByLabel[k].memMiB = round(unmatchedByLabel[k].memMiB);
  // MemAvailable and Docker working set use different accounting. Do not invent a residual on partial frames.
  const host = hostUsedMiB != null && Number.isFinite(hostUsedMiB) && hostUsedMiB >= 0 ? hostUsedMiB : null;
  return { sampledAt, intervalMs, running: running.size, measured, memMiB: round(memMiB), groups: totals, unmatchedByLabel,
    hostUsedMiB: host == null ? null : round(host),
    differenceMiB: host == null || measured !== running.size ? null : round(host - memMiB) };
}
