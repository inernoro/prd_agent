import { ObservationError } from './map.mjs';
import {
  acceptLogs,
  acceptReady,
  acceptSweep,
  interruptChecks,
  nextSweepDelay,
  nextGuardDelay,
  note,
  LOG_INTERVAL,
} from './analysis.mjs';
import { handoff } from './handoff.mjs';

export function watcher({ state, reader, filename, save, now = Date.now }) {
  const healing = handoff({ state, reader, filename, save, now });
  let nextSweep = 0;
  let retry = 0;
  let consecutive = 0;
  let working;
  function plan() {
    if (retry > now()) return { kind: 'retry', at: retry };
    const issue = state.incident;
    if (state.ticket?.appliedAt && !issue.closedAt) {
      const at = (state.focus?.at ?? now()) + nextGuardDelay(state);
      if (at < nextSweep) return { kind: 'focus', at };
    }
    return { kind: issue && !issue.alertedAt ? 'confirm' : 'sweep', at: nextSweep };
  }
  async function sample() {
    try {
      if (now() < retry) return;
      const inspect = now() >= nextSweep;
      if (inspect) {
        state.versionAt = await reader.version();
        if (!state.events.length) {
          note(state, 'version', state.versionAt);
          await save();
        }
      }
      const prior = state.logs;
      const log = await reader.logs();
      if (!acceptLogs(state, log)) throw new ObservationError('stale');
      // 只对新增完成日志即时响应。历史错误仍在窗口内不能反复触发。
      const moreErrors = prior && log.errors > prior.errors;
      const transitioned = prior && prior.status < 500 && log.status >= 500 && log.lastAt > prior.lastAt;
      if ((moreErrors || transitioned) && !inspect) {
        // 高频故障合并到同一轮。尚在冷却时也要前移下次检查，不能丢掉这次变化。
        nextSweep = Math.min(nextSweep, (state.sweep?.at ?? 0) + 12_000);
        note(state, 'expedite', log.at, moreErrors ? log.errors - prior.errors : 0, transitioned ? log.status : null);
      }
      const urgent = !inspect && now() >= nextSweep;
      if (urgent) state.versionAt = await reader.version();
      if (inspect || urgent) {
        state.next = null;
        await save();
        const ready = await reader.ready();
        acceptReady(state, ready);
        await save();
        const row = await reader.sweep();
        if (!acceptSweep(state, row, now())) throw new ObservationError('stale');
        const due = now() + nextSweepDelay(state);
        nextSweep =
          state.incident && !state.incident.alertedAt
            ? Math.min(due, state.incident.detectedAt + nextSweepDelay(state))
            : due;
        await save();
      }
      await healing.step();
      // 断流后不因为仅有心跳回来了就宣告业务或专项复查恢复。
      if (
        state.fault &&
        state.sweep?.at > state.fault.at &&
        (!state.incident?.alertedAt || state.incident.closedAt || state.focus?.at > state.fault.at)
      ) {
        state.fault = null;
        note(state, 'resumed', now());
      }
      consecutive = 0;
      retry = 0;
    } catch (error) {
      const code = error instanceof ObservationError ? error.code : 'queue';
      interruptChecks(state, code, now());
      retry = now() + Math.min(90_000, 4000 * 2 ** Math.min(5, consecutive++));
      if (code === 'manual') retry = now() + 90_000;
      nextSweep = 0;
    }
    state.next = plan();
    await save();
  }
  return {
    tick() {
      return (working ??= sample().finally(() => {
        working = undefined;
      }));
    },
    delay() {
      if (retry > now()) return retry - now();
      return Math.min(LOG_INTERVAL, Math.max(250, plan().at - now()));
    },
    detail: healing.detail,
    async close() {
      await working;
      await healing.close();
    },
  };
}
