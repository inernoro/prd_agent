import { journeyReasons, journeySteps, readerIssues, type LiteraryActivity, type ActivityTask, type LiteraryLane, type LiteraryView } from '../shared/perception-duty.js';

function check(ok: boolean) {
  if (!ok) throw new Error('invalid literary view');
}
const laneKeys: LiteraryLane['signal'][] = ['literary.creation', 'literary.draft', 'literary.probe', 'literary.probe-draft'];
const count = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 12000;

/** Rebuild each field at the boundary. Never forward a log, an account, a task key or a notification target. */
export function projectLiterary(view: LiteraryView, now: number): LiteraryView {
  const stamp = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= now + 5000;
  const { at, feed, windowMs, lanes } = view;
  check(stamp(at) && windowMs === 900000 && ['ok', 'off', 'missing', 'partial', 'invalid', 'timeout', 'stale'].includes(feed));
  check(Array.isArray(lanes) && lanes.length === 4);
  // Older workers omit issue. Never copy an HTTP error, response or address from the producer.
  const issue = feed === 'invalid' && (view.issue === 'access' || view.issue === 'endpoint' || view.issue === 'audit') ? view.issue
    : feed === 'partial' && view.issue === 'loss' ? view.issue : undefined;
  return { at, feed: feed === 'ok' && now - at > 45000 ? 'stale' : feed, windowMs, ...(issue ? { issue } : {}),
    lanes: lanes.map(({ origin, flow, signal, tasks, complete, pending, stages, events, last }, index) => {
      check(signal === laneKeys[index] && origin === (index < 2 ? 'business' : 'probe')
        && flow === (index % 2 ? 'draft' : 'creation'));
      const steps = flow === 'creation' ? journeySteps : [journeySteps[0], ...journeySteps.slice(4)];
      check(count(tasks) && count(complete) && count(pending) && complete + pending <= tasks
        && Array.isArray(stages) && stages.length === steps.length && Array.isArray(events) && events.length <= 36);
      if (last !== null) {
        check(typeof last.id === 'string' && /^[a-f0-9]{12}$/.test(last.id) && stamp(last.opened)
          && (last.closed === null || stamp(last.closed) && last.closed >= last.opened)
          && (last.takenAt == null || last.taken && stamp(last.takenAt) && last.takenAt >= last.opened
            && (last.closed === null || last.takenAt <= last.closed))
          && (last.firstConfirmedAt == null || stamp(last.firstConfirmedAt)
            && (last.confirmedAt == null || last.firstConfirmedAt < last.confirmedAt))
          && (last.confirmedAt == null || last.closed !== null && stamp(last.confirmedAt) && last.confirmedAt <= last.closed)
          && typeof last.taken === 'boolean' && Array.isArray(last.deliveries) && last.deliveries.length <= 4);
      }
      return { origin, signal, flow, tasks, complete, pending,
        stages: stages.map(({ stage, ok, fail, unknown }, i) => {
          check(stage === steps[i] && count(ok) && count(fail) && count(unknown) && ok + fail + unknown <= tasks);
          return { stage, ok, fail, unknown };
        }),
        events: events.map(({ task, stage, at, outcome, reason }) => {
          check(Number.isSafeInteger(task) && task > 0 && stamp(at) && steps.includes(stage)
            && ['ok', 'fail', 'unknown'].includes(outcome) && journeyReasons.includes(reason)
            && (reason === 'ok') === (outcome === 'ok'));
          return { task, stage, at, outcome, reason };
        }),
        last: last && { id: last.id, opened: last.opened, closed: last.closed, taken: last.taken, takenAt: last.takenAt,
          firstConfirmedAt: last.firstConfirmedAt, confirmedAt: last.confirmedAt,
          deliveries: last.deliveries.map(({ role, kind, status, acceptedAt, receivedAt }) => {
            check(['primary', 'backup'].includes(role) && ['alert', 'recovery'].includes(kind)
              && ['pending', 'sending', 'accepted', 'received', 'failed', 'cancelled'].includes(status)
              && (acceptedAt === null || stamp(acceptedAt)) && (receivedAt === null || stamp(receivedAt)));
            return { role, kind, status, acceptedAt, receivedAt };
          }) },
      };
    }) };
}

/** More expensive than the overview. Only return on explicit request under the same MAP subscription. */
export function projectActivity(activity: LiteraryActivity, view: LiteraryView, now: number): LiteraryActivity {
  const stamp = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= now + 5000;
  check(Array.isArray(activity.tasks) && activity.tasks.length <= 1000);
  check(Array.isArray(activity.runs) && activity.runs.length <= 48);
  const remaining = new Map(view.lanes.map(lane => [lane.signal, lane.tasks]));
  const linked = new Set<string>();
  const tasks = activity.tasks.map(({ task, signal, complete, incident, gapAt, samples }, i) => {
    const lane = view.lanes.find(l => l.signal === signal);
    if (!lane) throw new Error('invalid lane');
    const available = remaining.get(signal) ?? 0;
    check(available > 0 && Number.isSafeInteger(task) && task > 0 && (i === 0 || task > activity.tasks[i - 1].task)
      && typeof complete === 'boolean' && Array.isArray(samples) && samples.length > 0 && samples.length <= lane.stages.length);
    remaining.set(signal, available - 1);
    const seen = new Set<string>();
    const projected = samples.map((sample, j): ActivityTask['samples'][number] => {
      check(Array.isArray(sample) && sample.length === 4);
      const [at, stage, outcome, reason] = sample;
      check(stamp(at) && (j === 0 || at >= samples[j - 1][0]) && !seen.has(stage)
        && lane.stages.some(s => s.stage === stage) && journeyReasons.includes(reason)
        && ['ok', 'fail', 'unknown'].includes(outcome) && (reason === 'ok') === (outcome === 'ok'));
      seen.add(stage);
      return [at, stage, outcome, reason];
    });
    if (complete) check(lane.stages.every(s => s.stage === 'route' || projected.some(r => r[1] === s.stage && r[2] === 'ok')));
    if (incident !== undefined) {
      check(incident === lane.last?.id && !linked.has(incident)
        && projected.some(r => r[2] === 'fail' && ['stream', 'save', 'verify', 'readback'].includes(r[1])));
      linked.add(incident);
    }
    if (gapAt !== undefined) {
      const save = projected.find(r => r[1] === 'save' && r[2] === 'ok');
      check(stamp(gapAt) && !seen.has('verify') && !!save && gapAt === save[0] + 30000);
    }
    return { task, signal, complete, ...(incident && { incident }), ...(gapAt && { gapAt }), samples: projected };
  });
  const runs = activity.runs.map(({ opened, issue, last, attempts, retry, first, closed }, index) => {
    check(stamp(opened) && stamp(last) && last >= opened && readerIssues.includes(issue)
      && Number.isSafeInteger(attempts) && attempts >= 0
      && (retry === null ? attempts === 0 && last === opened : stamp(retry) && attempts > 0 && retry >= opened && retry <= last)
      && (first === null || stamp(first) && retry !== null && first > opened && first >= retry && first <= last)
      && (closed === null || stamp(closed) && first !== null && closed > first && closed === last && attempts >= 2)
      && (index === 0 || closed !== null && closed < activity.runs[index - 1].opened));
    return { opened, issue, last, attempts, retry, first, closed };
  });
  return { tasks, runs };
}
