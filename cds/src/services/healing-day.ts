import {
  DAY_TREND_MS, dayCutoff, deploymentReason, HEALING_LIVE_LIMIT, HEALING_SLOT_MS, healingCutoff, TREND_BINS,
  type HealingCoverage, type HealingEvidence, type HealingIssue, type HealingLiveIssue, type HealingSlot, type HealingTask,
} from '../shared/healing.js';
import { incidentFacts, isIncidentRoute } from './api-incidents.js';
import { deploymentDiagnosticCode } from './deployment-failure-classifier.js';
import { deploymentSignal, excludedFromHealing, jobSignal } from './healing-sources.js';
import { fingerprint, type HealingSignal } from './healing-queue.js';
import type { RecentIssue } from './healing-store.js';
import type { PlatformTaskRegistry } from './platform-tasks.js';
import type { ServerEventLogSink, ServerEventRecord } from './server-event-log-store.js';
import type { StateService } from './state.js';

type Observation = { id: string; signal: HealingSignal; successAt?: number };
type Outcome = { lastSuccessAt?: number; verifiedAt?: number; failedAt?: number; runId?: string };
export type HealingLogStatus = 'disabled' | 'failed' | 'available';
export interface DaySnapshot {
  coverage: HealingCoverage;
  observations: Observation[];
  outcomes: ReadonlyMap<string, Outcome>;
}
const timestamp = (value?: string) => value ? Date.parse(value) : NaN;
const INCIDENT_LIMIT = 1000;

// Only the log recorder's closed vocabulary and route templates are eligible.
// A suppressed repeat has no reliable timestamp. Count records, never expand
// cumulative occurrence counters or turn a recovery into another failure.
function readIncidents(records: ServerEventRecord[], cutoff: number, before: number) {
  const successes = new Map<string, number>();
  const observations: Observation[] = [];
  let limited = records.length >= INCIDENT_LIMIT;
  for (const row of records) {
    if (row.source !== 'api-incidents') continue;
    if (row.action === 'api.request.throttled') limited = true;
    if (row.action === 'api.request.recovered' && row.operationId) {
      if (typeof row.details?.occurrences === 'number' && row.details.occurrences > 1) limited = true;
      const at = row.ts.getTime();
      if (at >= cutoff && at < before) successes.set(row.operationId, Math.max(at, successes.get(row.operationId) ?? 0));
    }
  }
  const seen = new Set<string>();
  for (const row of records) {
    if (row.source !== 'api-incidents' || !['api.request.failed', 'api.request.repeated'].includes(row.action)) continue;
    const { method, route, status, lastFailureAt, code: rawCode, occurrences } = row.details ?? {};
    const { code, stop } = incidentFacts(method, route, status, rawCode, row.details?.stop);
    if (typeof method !== 'string' || !isIncidentRoute(method, route) || excludedFromHealing(route)
      || typeof status !== 'number' || !Number.isInteger(status)
      || !(status >= 500 && status <= 599 || status === 409 && code)) continue;
    const at = typeof lastFailureAt === 'string' ? Date.parse(lastFailureAt) : row.ts.getTime();
    const successAt = row.operationId ? successes.get(row.operationId) : undefined;
    if (!(at < before) || (at < cutoff && !successAt) || seen.has(row._id)) continue;
    seen.add(row._id);
    if (typeof occurrences === 'number' && occurrences > 1) limited = true;
    const requestId = row.requestId && /^[a-f0-9]{8}$/.test(row.requestId) ? row.requestId : undefined;
    // Old records don't always identify a project, resource or branch. Keep
    // separate incident chains separate rather than guessing their target.
    const signal: HealingSignal = {
      source: 'http', projectId: row.projectId ?? null, branchId: row.branchId ?? undefined,
      operation: method + ' ' + route, code: code ?? 'http_' + status,
      target: !row.projectId || route.includes(':') ? row.operationId || row._id : undefined,
      priority: stop || code === 'backup_storage_unwritable' ? 1 : 2, evidence: { at, status, requestId, ...(stop && { stop }) },
    };
    observations.push({ id: fingerprint(signal), signal, successAt });
  }
  return { observations, limited };
}

const branchKey = (projectId: string, branchId: string) => JSON.stringify([projectId, branchId]);

/** Only counts within this task's project leave the control plane. No peer
 * identifiers, runtime handles or other projects' evidence reach an agent. */
export function relatedDeployments(state: Pick<StateService, 'getState'>, task: HealingTask, at: number,
  day?: DaySnapshot): HealingTask['related'] {
  if (task.source !== 'deployment' || !task.projectId || !task.branchId || task.code === 'deploy.unknown') return;
  const branches = new Set<string>();
  const retained = new Set<string>();
  const start = dayCutoff(at);
  let occurrences = 0;
  for (const run of Object.values(state.getState().deploymentRuns ?? {})) {
    if (run.projectId !== task.projectId || run.status !== 'failed' || !run.branchId) continue;
    const time = timestamp(run.finishedAt || run.updatedAt);
    if (!(time >= start && time <= at) || deploymentDiagnosticCode(run.failure?.code) !== task.code) continue;
    branches.add(run.branchId);
    retained.add(run.id);
    occurrences++;
  }
  for (const { signal } of day?.observations ?? []) {
    if (signal.source !== 'deployment' || signal.projectId !== task.projectId || signal.code !== task.code
      || !signal.branchId || signal.evidence.at < start || signal.evidence.at > at
      || !signal.evidence.runId || retained.has(signal.evidence.runId)) continue;
    branches.add(signal.branchId);
    occurrences++;
  }
  if (branches.size > 1 && branches.has(task.branchId)) return Object.freeze({ branches: branches.size, occurrences });
}

/** One bounded projection per control plane. No writes, shell or agent callbacks.
 * Events after attachment have a single owner: the live collector. */
export function healingDayReader(state: Pick<StateService, 'getState'>, tasks: Pick<PlatformTaskRegistry, 'list'>,
  log?: Pick<ServerEventLogSink, 'findRecent'> | null, attachedAt = Date.now(), deploymentLimit = Infinity,
  logStatus?: () => HealingLogStatus) {
  // The source ledgers rotate by count, often in less than a day. Pin only
  // pre-attachment projections, never raw logs or a second copy of live traffic.
  let baseline: Observation[] | undefined;
  let ledgerResults = new Map<string, Outcome>();
  let fullAtStartup = false;
  let archived: ReturnType<typeof readIncidents> | undefined;
  let reading = false;
  // A slow log database must not hold back the in-memory ledgers. A late
  // result can populate the next refresh, without issuing overlapping scans.
  const loadArchive = async (cutoff: number) => {
    if (!log?.findRecent || reading || archived) return;
    let timer: NodeJS.Timeout | undefined;
    const load = async () => {
      reading = true;
      try {
        const rows = await log.findRecent!({
          source: 'api-incidents', since: new Date(cutoff), before: new Date(attachedAt), limit: INCIDENT_LIMIT,
        });
        archived = readIncidents(rows, cutoff, attachedAt);
      } finally { reading = false; }
    };
    try {
      await Promise.race([load(), new Promise<void>(resolve => { timer = setTimeout(resolve, 1_200).unref(); })]);
    } catch { /* A missing archive is reported as failed and retried on the next refresh. */ }
    finally { clearTimeout(timer); }
  };
  return async (now: number): Promise<DaySnapshot> => {
    const cutoff = dayCutoff(now);
    const initial = !baseline;
    const retained = baseline?.filter(item => item.signal.evidence.at >= cutoff) ?? [];
    const outcomes = new Map<string, Outcome>();
    // Both ledgers rotate independently of the live issue store. Keep only the
    // latest outcome per branch or job fingerprint, including runs after startup.
    // This is not another observation and must never increment a counter.
    for (const [id, outcome] of ledgerResults) {
      if ((outcome.verifiedAt ?? outcome.lastSuccessAt ?? 0) >= cutoff) outcomes.set(id, outcome);
    }
    const data = state.getState();
    const coverage: HealingCoverage = {
      checkedAt: now, projects: data.projects?.length ?? 0, branches: Object.keys(data.branches).length,
      jobs: data.scheduledJobs?.filter(job => job.enabled).length ?? 0,
      tasks: tasks.list().map(({ name, status, lastFinishedAt }) => ({
        name, status, finishedAt: timestamp(lastFinishedAt) || undefined,
      })),
      // An uninitialized primary and an audit wrapper without a primary both
      // return []. Only cache an empty archive after a successful startup.
      incidents: logStatus?.() ?? (log?.findRecent ? 'available' : 'disabled'),
    };
    const counts = new Map<string, number>();
    for (const run of Object.values(data.deploymentRuns ?? {})) {
      if (initial && timestamp(run.startedAt) >= cutoff) {
        const count = (counts.get(run.projectId) ?? 0) + 1;
        counts.set(run.projectId, count);
        if (count >= deploymentLimit) fullAtStartup = true;
      }
      if (run.status === 'running') {
        // The failure may have left the ledger while its issue remains live.
        const at = timestamp(run.finishedAt);
        const key = branchKey(run.projectId, run.branchId);
        if (at >= cutoff && at <= now && at > (outcomes.get(key)?.lastSuccessAt ?? 0)) {
          outcomes.set(key, { lastSuccessAt: at });
        }
      } else if (initial && run.status === 'failed') {
        const at = timestamp(run.finishedAt || run.updatedAt);
        if (!(at >= cutoff && at < attachedAt && at <= now)) continue;
        const signal = deploymentSignal(run, at);
        retained.push({ id: fingerprint(signal), signal });
      }
    }
    for (const run of data.scheduledJobRuns ?? []) {
      const recovery = run.status === 'success' ? run.recovery : undefined;
      if (run.status !== 'failed' && !recovery) continue;
      const at = timestamp(recovery ? recovery.failedAt : run.finishedAt);
      const verifiedAt = timestamp(recovery?.verifiedAt);
      // Count observations and outcomes by their own event times. A failure
      // before the window can be verified today, including across a restart.
      const observe = initial && at >= cutoff && at < attachedAt && at <= now;
      const verified = verifiedAt >= cutoff && verifiedAt <= now && verifiedAt > at;
      if (!observe && !verified) continue;
      const signal = jobSignal(run, at);
      const id = fingerprint(signal);
      const previous = outcomes.get(id);
      // A late verification for an older failure must not replace the verdict
      // on the latest run. projectDay also checks the live row's last run ID.
      if (verified && signal.evidence.runId
        && (at > (previous?.failedAt ?? 0) || (at === previous?.failedAt && verifiedAt > (previous.verifiedAt ?? 0)))) {
        outcomes.set(id, { verifiedAt, failedAt: at, runId: signal.evidence.runId });
      }
      if (observe) retained.push({ id, signal });
    }
    baseline = retained;
    ledgerResults = outcomes;
    const observations = retained.slice();
    if (cutoff < attachedAt) {
      if (fullAtStartup) coverage.deploymentLimit = deploymentLimit;
      if (coverage.incidents === 'available') {
        await loadArchive(cutoff);
        if (!archived) coverage.incidents = 'failed';
        else {
          if (archived.limited) coverage.incidents = 'limited';
          for (const item of archived.observations) {
            // The failure can expire first. Keep its correlation evidence while
            // the later response still belongs to the rolling report.
            if (item.signal.evidence.at < cutoff && (item.successAt ?? 0) < cutoff) continue;
            observations.push(item);
          }
        }
      }
    } else archived = undefined;
    return { coverage, observations, outcomes };
  };
}

function combine(bins: HealingSlot[], added: HealingEvidence[], width: number, cutoff: number) {
  if (!added.length) return !bins.length || bins[0][0] >= cutoff ? bins : bins.filter(([at]) => at >= cutoff);
  const values = new Map(bins);
  for (const { at } of added) {
    const slot = Math.floor(at / width) * width;
    values.set(slot, (values.get(slot) ?? 0) + 1);
  }
  return [...values].filter(([at]) => at >= cutoff).sort(([a], [b]) => a - b);
}

// Retain minute precision for expiry in storage, but never ship up to
// 1,440 mostly redundant counters per card to every two-second poll.
function trend(bins: HealingSlot[], added: HealingEvidence[], start: number) {
  if (!bins.length && !added.length) return [];
  const counts = Array<number>(TREND_BINS).fill(0);
  const add = (at: number, count: number) => {
    const i = Math.floor((at - start) / DAY_TREND_MS);
    if (i >= 0 && i < TREND_BINS) counts[i] += count;
  };
  for (const bin of bins) add(bin[0], bin[1]);
  for (const event of added) add(event.at, 1);
  const result: HealingSlot[] = [];
  for (let i = 0; i < TREND_BINS; i++) if (counts[i]) result.push([start + i * DAY_TREND_MS, counts[i]]);
  return result;
}

// Previous collectors stored the two newly recognized reasons together with
// unrelated "unknown" failures. Only relabel a complete, unambiguous set of
// runs. Preserve the durable id, queue state and original agent attempts.
function correctedDeployments(rows: RecentIssue[], observations: Observation[]) {
  const corrected = new Map<string, Observation>();
  const candidates = rows.filter(r => r.source === 'deployment' && r.code === 'deploy.unknown'
    && r.count > 0 && r.count === r.references?.length);
  if (!candidates.length) return corrected;
  const byRun = new Map<string, Observation>();
  for (const item of observations) {
    const { source, evidence, code } = item.signal;
    if (source === 'deployment' && evidence.runId && deploymentReason(code)) byRun.set(evidence.runId, item);
  }
  for (const row of candidates) {
    const runs = row.references!.map(ref => byRun.get(ref));
    const first = runs[0];
    if (first && runs.every(item => item?.id === first.id)
      && fingerprint({ ...first.signal, code: 'deploy.unknown' }) === row.id) corrected.set(row.id, first);
  }
  return corrected;
}

function sameRequest(row: RecentIssue, signal: HealingSignal) {
  return row.source === 'http' && row.code === signal.code && row.operation === signal.operation
    && (!signal.projectId || signal.projectId === row.projectId) && (!signal.branchId || signal.branchId === row.branchId);
}

// A dynamic route's archived correlation ID is not the resource ID used by the
// collector. Find the unique live owner of a chain before folding its failures
// and successes. The log is newest first, so the matching failure may come last.
function matchReferences(rows: RecentIssue[], observations: Observation[]) {
  const known = new Map<string, RecentIssue | null>();
  const chains = new Map<string, RecentIssue | null>();
  if (!observations.length || !rows.length) return { known, chains };
  const associate = (index: typeof known, key: string, row: RecentIssue | null) => {
    const previous = index.get(key);
    index.set(key, previous === undefined || previous === row ? row : null);
  };
  for (const row of rows) for (const ref of row.references ?? []) associate(known, ref, row);
  for (const { id, signal } of observations) {
    const { requestId, at } = signal.evidence;
    if (signal.source !== 'http' || !requestId) continue;
    const row = known.get(requestId + '/' + at);
    if (row !== undefined) associate(chains, id, row && sameRequest(row, signal) ? row : null);
  }
  return { known, chains };
}

export function projectDay(rows: RecentIssue[], snapshot: DaySnapshot | undefined, now: number) {
  const cutoff = dayCutoff(now);
  const active = new Map(rows.map(row => [row.id, row]));
  const observations = snapshot?.observations ?? [];
  const corrected = correctedDeployments(rows, observations);
  const { known, chains } = matchReferences(rows, observations);
  const aliases = new Map<string, string>();
  for (const [id, item] of corrected) if (!active.has(item.id)) aliases.set(item.id, id);
  for (const [id, row] of chains) if (row && !active.has(id)) aliases.set(id, row.id);
  const successes = new Map<string, number>();
  const past = new Map<string, HealingEvidence[]>();
  const uncertain = new Set<string>();
  const requests = rows.filter(row => row.source === 'http');
  const incomplete = (row: RecentIssue) => row.count > (row.references?.length ?? 0);
  const evicted = requests.filter(incomplete);
  const newest = new Map<string, number>();
  for (const item of observations) {
    const { signal } = item;
    const id = aliases.get(item.id) ?? item.id;
    const { at, requestId, runId } = signal.evidence;
    // Even if the failure was already persisted, the process may have stopped
    // between logging the successful response and flushing it to the issue.
    if (item.successAt && item.successAt >= cutoff && item.successAt > at && item.successAt <= now && chains.get(item.id) !== null) {
      successes.set(id, Math.max(successes.get(id) ?? 0, item.successAt));
    }
    if (at < cutoff || at > now) continue;
    // Run ids survive a restart and classifier upgrades. Match a request id
    // together with its timestamp, since the id alone is only eight hex digits.
    const ref = runId || (requestId && requestId + '/' + at);
    if (ref && known.has(ref)) continue;
    const row = active.get(id);
    // Missing run IDs are meaningful when all the original IDs are still
    // present: the collector may have been offline between two observations.
    // With evicted evidence, avoid double counting a possible overlap. Older
    // HTTP logs can lack the target needed to reconstruct the full fingerprint.
    const overlaps = (r: RecentIssue) => at >= r.firstSeenAt && at <= r.lastSeenAt;
    const ambiguous = row?.count && overlaps(row) && (!ref || incomplete(row)) ? row
      : signal.source === 'http' && (requestId ? evicted : requests).find(r => overlaps(r) && sameRequest(r, signal));
    if (ambiguous) {
      uncertain.add(ambiguous.id);
      continue;
    }
    if (ref) known.set(ref, null);
    if (row && at > row.lastSeenAt) newest.set(id, Math.max(at, newest.get(id) ?? 0));
    if (!row) {
      const { projectId, branchId, source, code, operation, priority } = signal;
      active.set(id, { id, projectId, branchId, source, code, operation, priority, count: 0,
        state: 'watching', attempts: 0, activity: [], firstSeenAt: at, lastSeenAt: at });
    }
    const items = past.get(id) ?? [];
    items.push(signal.evidence);
    past.set(id, items);
  }
  const extras = new Map<string, HealingEvidence[]>();
  const issues: HealingLiveIssue[] = [];
  const truncated = active.size > HEALING_LIVE_LIMIT;
  // Only fold counters for visible rows. A large archive must not displace
  // a previously visible queued/active/manual item from the live board.
  const keep = (row: RecentIssue) => Number(row.state !== 'watching' && row.state !== 'diagnosed');
  const byTime = (a: RecentIssue, b: RecentIssue) => b.lastSeenAt - a.lastSeenAt || a.id.localeCompare(b.id);
  const seen = (row: RecentIssue) => newest.get(row.id) ?? row.lastSeenAt;
  const visible = truncated ? [...active.values()].sort((a, b) => keep(b) - keep(a) || seen(b) - seen(a) || a.id.localeCompare(b.id))
    .slice(0, HEALING_LIVE_LIMIT) : active.values();
  for (const { references, ...row } of visible) {
    const added = (past.get(row.id) ?? []).sort((a, b) => a.at - b.at);
    const latest = added.at(-1);
    const lastRun = latest && (!row.count || latest.at > row.lastSeenAt) ? latest.runId : references?.at(-1);
    if (uncertain.has(row.id)) row.dayIncompleteBefore = Math.max(row.dayIncompleteBefore ?? 0, cutoff);
    if (latest) {
      row.pastCount = added.length;
      row.count += added.length;
      row.firstSeenAt = Math.min(row.firstSeenAt, added[0].at);
      if (latest.at >= row.lastSeenAt) row.lastRequestId = latest.requestId;
      row.lastSeenAt = Math.max(row.lastSeenAt, latest.at);
    }
    row.activity = combine(row.activity, added, HEALING_SLOT_MS, healingCutoff(now));
    row.dayActivity = trend(row.dayActivity ?? [], added, cutoff);
    const correction = corrected.get(row.id);
    if (correction) row.code = correction.signal.code;
    const outcome = snapshot?.outcomes.get(row.source === 'deployment' && row.projectId && row.branchId
      ? branchKey(row.projectId, row.branchId) : row.id);
    const successAt = successes.get(row.id) ?? outcome?.lastSuccessAt;
    if (successAt && successAt >= cutoff && successAt > row.lastSeenAt
      && successAt > (row.lastSuccessAt ?? 0)) row.lastSuccessAt = successAt;
    if (outcome?.verifiedAt && outcome.verifiedAt >= cutoff && outcome.verifiedAt > row.lastSeenAt && outcome.runId
      && outcome.runId === lastRun) row.verifiedAt = outcome.verifiedAt;
    if (latest || outcome || successAt || correction) extras.set(row.id, added.slice(-100));
    issues.push(row);
  }
  issues.sort(byTime);
  return { issues, extras, truncated };
}

export function withPast(row: HealingLiveIssue, stored: HealingIssue | undefined, past: HealingEvidence[]): HealingIssue {
  const { activity, dayActivity, incompleteBefore, dayIncompleteBefore, startedAt, endedAt, diagnosedAt, ...summary } = row;
  const evidence = [...past, ...(stored?.evidence ?? [])].sort((a, b) => a.at - b.at).slice(-100);
  return { ...summary, ...stored, code: summary.code, count: summary.count, firstSeenAt: summary.firstSeenAt,
    lastSeenAt: summary.lastSeenAt, lastRequestId: summary.lastRequestId, lastSuccessAt: summary.lastSuccessAt,
    evidence, history: stored?.history ?? [] };
}
