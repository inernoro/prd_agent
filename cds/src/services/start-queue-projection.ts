import { DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS } from './deployment-phase-budget.js';
import { previewRoles, type PreviewCooling, type StartAction, type StartQueue, type StartResult } from '../shared/perception-duty.js';

const positive = (n: unknown, max: number, min = 0): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max;
const amount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n < 2 ** 40;

function projectAction(action: StartAction, now: number): StartAction | undefined {
  if (action.stage === 'unknown') return { stage: 'unknown' };
  const { at, sha, stage, total, running, passes } = action;
  if (!positive(at, now + 5000, 1) || typeof sha !== 'string' || !/^[0-9a-f]{9}$/.test(sha)
      || !['dispatch', 'accepted', 'observe', 'verified', 'handoff'].includes(stage)
      || !positive(total, 256, 1) || !positive(running, total) || !positive(passes, 2)
      || (stage === 'verified') !== (passes === 2) || (passes && running !== total)) return { stage: 'unknown' };
  if (now - at > 86_400_000) return;
  if (now - at > 180_000 && !['verified', 'handoff'].includes(stage)) return { stage: 'unknown' };
  return { at, sha, stage, total, running, passes };
}

/** A faulty or late receipt must never hide a current admission warning. */
function projectResult(result: StartResult, now: number): StartResult | undefined {
  const { since, first, confirmedAt, last, ended, outcome, waitingSince, firstErrorAt } = result;
  if (!positive(ended, now, now - 600000) || !positive(last, ended, now - 600000) ||
      !positive(confirmedAt, last, 1) || !positive(first, confirmedAt - 5000, 1) ||
      !positive(since, first, 1) || !['memory', 'running', 'failed', 'cancelled'].includes(outcome)) return;
  const view: StartResult = { since, first, confirmedAt, last, ended, outcome };
  if (outcome === 'failed' && result.reason === 'artifact') view.reason = 'artifact';
  if (outcome === 'memory' && positive(waitingSince, last, Math.max(since, last - DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS - 5000))) {
    view.waitingSince = waitingSince;
    view.deadlineAt = waitingSince + DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS;
    if (positive(firstErrorAt, ended, last)) view.firstErrorAt = firstErrorAt;
  }
  return view;
}

function projectCooling(sample: PreviewCooling, at: number, now: number): PreviewCooling | undefined {
  const { idleSeconds, outcome, eligible, busy, recent, unknown, unobserved } = sample;
  if (!positive(sample.at, at, Math.max(now, at) - 90000) || !positive(idleSeconds, 315360000) ||
      !['no-candidate', 'cooled', 'failed'].includes(outcome) || (outcome === 'no-candidate') !== (eligible === 0) ||
      ![eligible, busy, recent, unknown, unobserved, sample.protected].every(n => positive(n, 100000))) return;
  return { at: sample.at, idleSeconds, outcome, eligible, busy, recent, unknown, unobserved, protected: sample.protected };
}

/** No deployment ID, branch, raw response or action from an unrelated project is exposed. */
export function projectStartQueue(queue: StartQueue, now: number): StartQueue {
  const primary = projectOne(queue, now);
  const others = queue.others;
  if (!primary.since || !Array.isArray(others) || !others.length || others.length !== primary.operations - 1) return primary;
  // A bad secondary series must not hide a valid warning. Never accept nested results or identifiers.
  try {
    const { at, starts, operations, unknown, slots, cooling } = primary;
    const timelines = others.map(row => projectOne({ ...row, at, starts, operations, unknown, slots, cooling,
      recent: undefined, action: undefined, others: undefined }, now));
    const stamps = new Set([primary.since]);
    let total = primary.roles.length;
    for (const row of timelines) {
      if (!row.since || stamps.has(row.since) || row.history.length !== primary.history.length
          || row.history.some(([t, , n], i) => t !== primary.history[i][0] || n !== primary.history[i][2])) return primary;
      stamps.add(row.since);
      total += row.roles.length;
    }
    if (total === starts) primary.others = timelines;
  } catch { /* The primary queue is independently verified. */ }
  return primary;
}

function projectOne(queue: StartQueue, now: number): StartQueue {
  const { at, state, roles, starts, operations, unknown, first, since, slots, available, history } = queue;
  if (!positive(at, now + 5000) || !['observed', 'confirmed', 'clear', 'gap'].includes(state)
      || !positive(starts, 64) || !positive(operations, starts) || !positive(unknown, 64 - starts)
      || !Array.isArray(roles) || roles.length > starts || !roles.every(r => previewRoles.includes(r))
      || !Array.isArray(history) || history.length > 48) throw Error('invalid preview queue');
  const action = queue.action && projectAction(queue.action, now);
  if (now - at > 45000 || state === 'gap') {
    return { at, state: 'gap', roles: [], starts: 0, operations: 0, history: [], unknown, action };
  }
  if (!positive(slots, 256, 1) || !amount(available) || !history.length || history.at(-1)?.[0] !== at
      || history.at(-1)?.[2] !== starts || history.at(-1)?.[1] !== available
      || history.some((point, i) => !Array.isArray(point) || point.length !== 3
        || !positive(point[0], at, i ? history[i - 1][0] + 1 : 1)
        || !(point[1] === null || amount(point[1])) || !positive(point[2], 64))) throw Error('invalid readings');
  const view: StartQueue = { at, state, slots, starts, operations, roles: roles.slice(), unknown, available, action,
    history: history.map(([t, free, queued]) => [t, free, queued]) };
  const recent = queue.recent && projectResult(queue.recent, now);
  if (recent) view.recent = recent;
  if (state === 'clear') {
    if (starts || unknown || (queue.rechecking !== undefined && typeof queue.rechecking !== 'boolean')) {
      throw Error('invalid empty queue');
    }
    if (queue.rechecking) view.rechecking = true;
    return view;
  }
  const { requested, headroom, reserved, required, confirmedAt } = queue;
  const cooling = queue.cooling && projectCooling(queue.cooling, at, now);
  if (cooling) view.cooling = cooling;
  if (!roles.length || !operations || !positive(first, at, 1) || !positive(since, first, 1)
      || (state === 'confirmed') !== (at - first >= 5000)
      || (confirmedAt !== undefined && !positive(confirmedAt, at, first + 5000))
      || !(history.some(p => p[0] === first && p[2] > 0)
        || (first < history[0][0] && history.length === 48 && history.every(p => p[2] > 0)))
      || !amount(requested) || !amount(headroom) || !amount(reserved) || !amount(required)
      || !requested || !headroom || Math.abs(requested + headroom + reserved - required) > .001
      || available >= required) throw Error('invalid blocked start');
  // Prior failures do not prove that the associated containers have exited.
  if (state === 'confirmed' && !unknown && positive(queue.failedReservedMB, reserved, 1)) {
    view.failedReservedMB = queue.failedReservedMB;
  }
  // A single clear sample can interrupt a confirmed deployment. This is historical
  // evidence only. Keep the current streak and deadline independently validated.
  const initial = queue.initial;
  if (initial && positive(initial.clearAt, first - 1, Math.max(since, first - 45000))
      && positive(initial.confirmedAt, initial.clearAt - 1, since + 5000)
      && positive(initial.first, initial.confirmedAt - 5000, since)
      && (initial.clearAt < history[0][0] || history.some((p, i) =>
        p[0] === initial.clearAt && history[i + 1]?.[0] === first))) {
    view.initial = { first: initial.first, confirmedAt: initial.confirmedAt, clearAt: initial.clearAt };
  }
  if (queue.waitingSince !== undefined) {
    if (!positive(queue.waitingSince, at, Math.max(since, at - DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS - 5000))) {
      throw Error('invalid queued request time');
    }
    view.waitingSince = queue.waitingSince;
    view.deadlineAt = queue.waitingSince + DEPLOYMENT_PHASE_WAIT_TIMEOUT_MS;
  }
  // A role changing between two samples must remain visible even when the count stays constant.
  const waiting = queue.waiting;
  if (waiting !== undefined) {
    const points = history.filter(row => row[0] >= first);
    if (!Array.isArray(waiting) || waiting.length !== points.length) throw Error('incomplete starts');
    view.waiting = waiting.map((sample, index) => {
      const [t, free, count] = points[index];
      if (sample.at !== t || !amount(sample.need) || free === null || sample.need <= free ||
          !Array.isArray(sample.roles) || !sample.roles.length || sample.roles.length > count ||
          sample.roles.some(r => !previewRoles.includes(r))) throw Error('invalid history of starts');
      return { at: t, roles: sample.roles.slice(), need: sample.need };
    });
    const latest = view.waiting.at(-1)!;
    if (latest.need !== required || latest.roles.join() !== roles.join()) throw Error('inconsistent starts');
  }
  return { ...view, requested, headroom, reserved, required, first, since, confirmedAt };
}
