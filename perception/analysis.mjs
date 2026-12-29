// 事件时间来自 MAP 或队列。接收时间只用于过期检查和显示到达顺序。
export const LOG_INTERVAL = 4_000;
export const SWEEP_INTERVAL = 90_000;
export const CONFIRM_INTERVAL = 18_000;
export const GUARD_INTERVAL = 15_000;
export const MAX_GAP = 55_000;

export function emptySnapshot({ branch, revision }, now) {
  return {
    schema: 1,
    branch,
    revision,
    startedAt: now,
    asOf: now,
    versionAt: null,
    logs: null,
    ready: null,
    sweep: null,
    focus: null,
    incident: null,
    ticket: null,
    fault: null,
    serial: 0,
    events: [],
  };
}

export function note(state, kind, at, value = null, extra = null) {
  state.events = [{ id: ++state.serial, kind, at, value, extra }, ...state.events].slice(0, 48);
}

export function acceptLogs(state, reading) {
  const prev = state.logs;
  if (prev && reading.at <= prev.at) return false;
  state.logs = reading;
  if (reading.lastAt && reading.lastAt > (prev?.lastAt ?? 0)) {
    note(state, 'poll', reading.lastAt, reading.status, reading.ms);
  }
  if (!prev || prev.requests !== reading.requests || prev.literary !== reading.literary || prev.errors !== reading.errors) {
    note(state, 'traffic', reading.at, reading.requests, reading.literary);
  }
  if (reading.lastAt && reading.at - reading.lastAt > 150_000 && (!prev?.lastAt || prev.at - prev.lastAt <= 150_000))
    note(state, 'gap', reading.at);
  return true;
}

export function acceptReady(state, reading) {
  if (!state.ready || state.ready.ok !== reading.ok) note(state, 'ready', reading.at, Number(reading.ok));
  state.ready = reading;
}

function confirmsHealth(row) {
  return (
    row.unavailable === 0 &&
    row.total > 0 &&
    row.available === row.total &&
    row.defaultAvailable === true &&
    row.failures === 0
  );
}

// 一次弱信号先展示。两个不同时间的全量盘查都命中才合并为一条预警。
// 模型不可用、探针缺数据和人工介入是三件不同的事。
export function acceptSweep(state, row, receivedAt) {
  if (row.at <= (state.sweep?.at ?? 0)) return false;
  state.sweep = row;
  note(state, 'sweep', row.at, row.unavailable, row.total);
  const issue = state.incident;
  if (!row.unavailable) {
    if (issue && !issue.alertedAt) state.incident = null;
    return true;
  }
  if (!issue || issue.closedAt || (!issue.alertedAt && row.at - issue.firstAt > MAX_GAP)) {
    state.incident = {
      firstAt: row.at,
      detectedAt: receivedAt,
      lastBadAt: row.at,
      alertedAt: null,
      strikes: 1,
      firstGoodAt: null,
      closedAt: null,
    };
    state.focus = null;
    state.ticket = null;
    note(state, 'risk', receivedAt, row.unavailable, row.total);
    return true;
  }
  issue.firstGoodAt = null;
  issue.lastBadAt = Math.max(issue.lastBadAt, row.at);
  if (!issue.alertedAt && row.at - issue.firstAt >= CONFIRM_INTERVAL - 1000) {
    issue.strikes++;
    issue.alertedAt = receivedAt;
    note(state, 'warning', receivedAt, row.unavailable, row.total);
  }
  return true;
}

export function interruptChecks(state, code, now) {
  if (!state.fault || state.fault.code !== code) {
    state.fault = { at: now, code };
    note(state, 'interrupted', now);
  }
  if (state.incident && !state.incident.alertedAt) state.incident = null;
  if (state.incident && !state.incident.closedAt) state.incident.firstGoodAt = null;
  if (state.ticket && !state.ticket.verifiedAt) state.ticket.firstProbeAt = null;
}

export function acceptFocus(state, row) {
  const issue = state.incident;
  const job = state.ticket;
  if (
    !issue?.alertedAt ||
    issue.closedAt ||
    !job ||
    row.at <= (state.focus?.at ?? 0) ||
    row.at < issue.lastBadAt ||
    row.at < issue.alertedAt - 1_000
  )
    return false;
  const previous = state.focus?.at;
  state.focus = row;
  job.readings++;
  note(state, 'focus', row.at, row.unavailable, row.total);
  if (!previous || row.at - previous > MAX_GAP) {
    if (!job.verifiedAt) job.firstProbeAt = null;
    issue.firstGoodAt = null;
  }
  if (!job.firstProbeAt) job.firstProbeAt = row.at;
  if (row.unavailable) issue.lastBadAt = row.at;
  // 只有专项复查能结束这次业务预警。HTTP 200、普通探活、第二次读缓存都不算。
  if (!confirmsHealth(row)) issue.firstGoodAt = null;
  else if (!issue.firstGoodAt) issue.firstGoodAt = row.at;
  return true;
}

export function confirmRecovery(state) {
  const { incident: issue, focus, ticket } = state;
  if (
    issue?.alertedAt &&
    !issue.closedAt &&
    ticket?.verifiedAt &&
    issue.firstGoodAt &&
    focus &&
    focus.at - issue.firstGoodAt >= 12_000 &&
    confirmsHealth(focus)
  ) {
    issue.closedAt = focus.at;
    note(state, 'restored', focus.at, focus.available, focus.total);
  }
}

export function nextSweepDelay(state) {
  return state.incident && !state.incident.alertedAt ? CONFIRM_INTERVAL : SWEEP_INTERVAL;
}

export function nextGuardDelay(state) {
  // 连续异常只保留一个任务。首轮密集验证后逐渐减载。
  return state.ticket?.readings >= 8 ? 30_000 : GUARD_INTERVAL;
}
