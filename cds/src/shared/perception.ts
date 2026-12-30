// 感知进程与 CDS 的单向契约。只允许可验证的枚举、计数、时间、版本和选择器中的公开编码，不透传日志、地址和诊断文本。
export const observationKinds = [
  'version',
  'poll',
  'traffic',
  'ready',
  'gap',
  'sweep',
  'risk',
  'warning',
  'queue',
  'start',
  'guard',
  'focus',
  'quota',
  'attempt',
  'saved',
  'fallback',
  'failed',
  'verified',
  'restored',
  'interrupted',
  'resumed',
  'expedite',
] as const;
export type ObservationKind = (typeof observationKinds)[number];
export const observationFaults = [
  'source',
  'audit',
  'stale',
  'invalid',
  'incomplete',
  'timeout',
  'revision',
  'queue',
  'manual',
] as const;
export type ObservationFault = (typeof observationFaults)[number];

export const recoveryPhases = ['waiting', 'running', 'failed', 'fallback', 'delivered', 'confirmed'] as const;
export interface RecoveryReceipt {
  modelCode?: string;
  phase: (typeof recoveryPhases)[number];
  observedAt: number;
  startedAt: number | null;
  completedAt: number | null;
  markers: number;
}

export interface Reading {
  at: number;
  total: number;
  unavailable: number;
  available: number;
  probeEligible: number;
  defaultAvailable: boolean | null;
  failures: number;
}

export interface PerceptionSnapshot {
  schema: 1;
  branch: string;
  revision: string;
  startedAt: number;
  asOf: number;
  versionAt: number | null;
  logs: {
    at: number;
    minutes: number;
    polls: number;
    lastAt: number | null;
    status: number | null;
    ms: number | null;
    requests: number;
    exceptions: number;
    literary: number;
    errors: number;
  } | null;
  ready: { at: number; ok: boolean } | null;
  sweep: (Reading & { declared: number; selectors: number; entries: number }) | null;
  focus: (Reading & { recovery?: RecoveryReceipt; lastQuotaAt?: number }) | null;
  incident: {
    firstAt: number;
    detectedAt: number;
    lastBadAt: number;
    alertedAt: number | null;
    strikes: number;
    firstGoodAt: number | null;
    closedAt: number | null;
  } | null;
  ticket: {
    id: string;
    state: 'watching' | 'queued' | 'diagnosing' | 'diagnosed' | 'needs-human';
    queuedAt: number;
    attempts: number;
    startedAt: number | null;
    appliedAt: number | null;
    firstProbeAt: number | null;
    readings: number;
    verifiedAt: number | null;
  } | null;
  fault: { at: number; code: ObservationFault } | null;
  next?: { kind: 'focus' | 'sweep' | 'confirm' | 'retry'; at: number } | null;
  serial: number;
  events: Array<{ id: number; kind: ObservationKind; at: number; value: number | null; extra: number | null }>;
}

export type PerceptionLive =
  | { status: 'idle' | 'unavailable' | 'restricted' }
  | { status: 'live' | 'stale'; data: PerceptionSnapshot; ageMs: number };

const record = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
// All numeric fields may reach DateTimeFormat or counters. Reject out-of-range timestamps at the boundary.
const n = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0 && (x as number) <= 8.64e15;
const option = (x: unknown) => x === null || n(x);
const numbers = (x: Record<string, unknown>, required: string[], optional: string[] = []) =>
  required.every((k) => n(x[k])) && optional.every((k) => option(x[k]));
const reading = (x: unknown) =>
  record(x) &&
  numbers(x, ['at', 'total', 'available', 'unavailable', 'probeEligible', 'failures']) &&
  n(x.total) &&
  x.total > 0 &&
  n(x.available) &&
  n(x.unavailable) &&
  x.available + x.unavailable <= x.total &&
  n(x.probeEligible) &&
  x.probeEligible <= x.unavailable &&
  (x.unavailable === 0 || (x.failures as number) > 0) &&
  (x.defaultAvailable === null ||
    (x.defaultAvailable === true && x.available > 0) ||
    (x.defaultAvailable === false && x.unavailable > 0));
const oneOf = (values: readonly string[], value: unknown) => typeof value === 'string' && values.includes(value);

// 固定字段以外的一律拒绝。即使状态文件被误换成其它服务的 JSON，也不允许以它为任意文件读取通道。
function fields(x: Record<string, unknown>, names: string) {
  const keys = names.split(' ');
  return Object.keys(x).length === keys.length && keys.every((k) => Object.hasOwn(x, k));
}
const modelKeys = 'at total available unavailable probeEligible defaultAvailable failures';

export function isRecoveryReceipt(x: unknown, at: number): x is RecoveryReceipt {
  if (
    !record(x) ||
    !(
      fields(x, 'phase observedAt startedAt completedAt markers') ||
      (fields(x, 'phase observedAt startedAt completedAt markers modelCode') &&
        typeof x.modelCode === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/.test(x.modelCode))
    ) ||
    !oneOf(recoveryPhases, x.phase) ||
    !n(x.observedAt) ||
    !x.observedAt ||
    x.observedAt > at ||
    !n(x.markers)
  )
    return false;
  if (x.phase === 'waiting') return x.startedAt === null && x.completedAt === null && x.markers === 0;
  if (!n(x.startedAt) || x.startedAt < x.observedAt || x.startedAt > at || x.startedAt - x.observedAt > 60_000)
    return false;
  if (x.phase === 'running') return x.completedAt === null && x.markers === 0;
  if (!n(x.completedAt) || x.completedAt < x.startedAt || x.completedAt > at) return false;
  return x.phase === 'confirmed' || x.phase === 'delivered' ? x.markers > 0 : x.markers === 0;
}

// 两个时间点都须证明同一次真实保存后的原物理线路健康；目录数恢复不能替代业务凭证。
export function hasBusinessProof(row: unknown, firstAt: number): boolean {
  return (
    record(row) &&
    n(row.at) &&
    row.unavailable === 0 &&
    row.total === row.available &&
    row.defaultAvailable === true &&
    row.failures === 0 &&
    isRecoveryReceipt(row.recovery, row.at) &&
    row.recovery.phase === 'confirmed' &&
    row.recovery.observedAt >= firstAt
  );
}

export function isPerceptionSnapshot(x: unknown): x is PerceptionSnapshot {
  if (!record(x)) return false;
  if (
    x.next != null &&
    (!record(x.next) ||
      !fields(x.next, 'kind at') ||
      !n(x.next.at) ||
      !oneOf(['focus', 'sweep', 'confirm', 'retry'], x.next.kind))
  )
    return false;
  if (
    !fields(
      x,
      'schema branch revision startedAt asOf versionAt logs ready sweep focus incident ticket fault serial events' +
        (Object.hasOwn(x, 'next') ? ' next' : ''),
    ) ||
    x.schema !== 1 ||
    typeof x.branch !== 'string' ||
    !/^prd-agent-(?!main$)[a-z0-9-]{1,110}$/.test(x.branch) ||
    typeof x.revision !== 'string' ||
    !/^[a-f0-9]{40}$/.test(x.revision) ||
    !numbers(x, ['startedAt', 'asOf', 'serial'], ['versionAt'])
  )
    return false;
  const { logs, ready, sweep, focus, incident, ticket, fault, events } = x;
  if (
    logs !== null &&
    (!record(logs) ||
      !fields(logs, 'at minutes polls lastAt status ms requests exceptions literary errors') ||
      !numbers(
        logs,
        ['at', 'minutes', 'polls', 'requests', 'exceptions', 'literary', 'errors'],
        ['lastAt', 'status', 'ms'],
      ) ||
      (logs.errors as number) > (logs.literary as number) ||
      !(logs.minutes as number) ||
      (logs.minutes as number) > 1440 ||
      (logs.polls === 0
        ? logs.lastAt !== null || logs.ms !== null || logs.status !== null
        : !n(logs.status) || logs.status < 100 || logs.status > 599 || !n(logs.lastAt) || !n(logs.ms)))
  )
    return false;
  if (ready !== null && (!record(ready) || !fields(ready, 'at ok') || !n(ready.at) || typeof ready.ok !== 'boolean'))
    return false;
  if (
    sweep !== null &&
    (!record(sweep) ||
      !fields(sweep, modelKeys + ' declared selectors entries') ||
      !reading(sweep) ||
      !numbers(sweep, ['declared', 'selectors', 'entries']) ||
      !sweep.declared ||
      !sweep.selectors ||
      (sweep.entries as number) < (sweep.total as number))
  )
    return false;
  if (
    focus !== null &&
    (!record(focus) ||
      !reading(focus) ||
      !(
        fields(focus, modelKeys) ||
        (isRecoveryReceipt(focus.recovery, focus.at as number) &&
          (fields(focus, modelKeys + ' recovery') ||
            (fields(focus, modelKeys + ' recovery lastQuotaAt') &&
              n(focus.lastQuotaAt) &&
              focus.lastQuotaAt > 0 &&
              focus.lastQuotaAt <= (focus.at as number) &&
              (focus.at as number) - focus.lastQuotaAt <= 30 * 86_400_000 &&
              focus.unavailable === 1 &&
              focus.probeEligible === 1 &&
              focus.failures === 1 &&
              oneOf(['waiting', 'failed', 'fallback'], focus.recovery.phase))))
      ))
  )
    return false;
  if (
    incident !== null &&
    (!record(incident) ||
      !fields(incident, 'firstAt detectedAt lastBadAt alertedAt strikes firstGoodAt closedAt') ||
      !numbers(incident, ['firstAt', 'detectedAt', 'lastBadAt', 'strikes'], ['alertedAt', 'firstGoodAt', 'closedAt']) ||
      (incident.closedAt !== null && !incident.alertedAt))
  )
    return false;
  if (
    ticket !== null &&
    (!record(incident) ||
      !incident.alertedAt ||
      !record(ticket) ||
      !fields(ticket, 'id state queuedAt attempts startedAt appliedAt firstProbeAt readings verifiedAt') ||
      !oneOf(['watching', 'queued', 'diagnosing', 'diagnosed', 'needs-human'], ticket.state) ||
      typeof ticket.id !== 'string' ||
      !/^[0-9a-f]{64}$/.test(ticket.id) ||
      !numbers(
        ticket,
        ['queuedAt', 'attempts', 'readings'],
        ['startedAt', 'appliedAt', 'firstProbeAt', 'verifiedAt'],
      ) ||
      (ticket.verifiedAt !== null && (!ticket.appliedAt || (ticket.readings as number) < 2)))
  )
    return false;
  if (record(incident) && incident.closedAt !== null) {
    if (
      !record(ticket) ||
      !record(focus) ||
      ticket.verifiedAt !== incident.closedAt ||
      focus.at !== incident.closedAt ||
      !n(incident.firstGoodAt) ||
      !n(focus.at) ||
      focus.at - incident.firstGoodAt < 12_000 ||
      !hasBusinessProof(focus, incident.firstAt as number)
    )
      return false;
  } else if (record(ticket) && ticket.verifiedAt !== null) return false;
  if (
    fault !== null &&
    (!record(fault) || !fields(fault, 'at code') || !n(fault.at) || !oneOf(observationFaults, fault.code))
  )
    return false;
  return (
    Array.isArray(events) &&
    events.length === Math.min(x.serial as number, 48) &&
    events.every(
      (v, i) =>
        record(v) &&
        v.id === (x.serial as number) - i &&
        fields(v, 'id kind at value extra') &&
        oneOf(observationKinds, v.kind) &&
        (v.kind !== 'quota' || (n(v.value) && v.value > 0 && n(v.at) && v.value <= v.at && v.extra === null)) &&
        numbers(v, ['id', 'at'], ['value', 'extra']),
    )
  );
}
