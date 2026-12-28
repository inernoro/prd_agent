import { hasMemoryHistory, hasMemorySnapshot } from '../shared/memory-validation.js';
import type { MemoryPeriod, MemoryReport } from '../shared/memory-progress.js';
import type { ServerEventLogSink } from './server-event-log-store.js';

type Reader = (projects: string[], host: boolean, global: boolean, period: MemoryPeriod | 'now') => Promise<MemoryReport>;

// Use the route's actual reader without replaying a human's credentials or sending a
// request to a configured URL. Sample 1h only. Longer ranges remain user-initiated.
export function monitorMemoryReport(read: Reader, all: () => string[], historyEnabled: boolean,
  events?: ServerEventLogSink | null, now = Date.now) {
  let lastFailure = -Infinity;
  let lastProbe: { at: number; ok: Promise<boolean> } | undefined;
  const validate = (result: MemoryReport, period: MemoryPeriod | 'now') =>
    hasMemorySnapshot(result) && (period === 'now' || (!historyEnabled && result.timeline === null)
      || hasMemoryHistory(result.timeline));
  const record = (period: MemoryPeriod | 'now') => {
    const log = now() - lastFailure >= 60_000;
    lastFailure = now();
    if (log) events?.record({ category:'system', source:'memory-report', action:'contract-invalid',
      severity:'error', message:'内存报告格式异常，请核对主控与页面版本', details:{ period } });
  };
  const memory: Reader = async (...args) => {
    const v = await read(...args);
    if (!validate(v, args[3])) record(args[3]);
    return v;
  };
  async function sample() {
    const ids = all();
    for (const period of ['now', '1h'] as const) {
      const report = await memory(ids, true, true, period);
      // JSON can lose fields or turn invalid numbers into null.
      if (!validate(JSON.parse(JSON.stringify(report)), period)) {
        record(period);
        return false;
      }
    }
    return true;
  }
  return { memory, async healthy() {
    if (!lastProbe || now() - lastProbe.at >= 60_000) lastProbe = { at:now(), ok:sample().catch(() => false) };
    return await lastProbe.ok && now() - lastFailure >= 600_000;
  } };
}
