import { hasMemorySnapshot, validSleepEstimate, hasMemoryHistory, type MemoryReport, type MemoryPeriod } from './memory-progress.js';

// History is optional for a live-only endpoint or a controller without storage.
// The panels independently validate each half so a missing history keeps live data visible.
export function validMemoryResponse(report: MemoryReport, period: MemoryPeriod | 'now', historyEnabled: boolean) {
  if (!hasMemorySnapshot(report)) return false;
  if (report.current.sleep !== undefined && !validSleepEstimate(report.current.sleep)) return false;
  if (period === 'now') return true;
  if (!historyEnabled && report.timeline === null) return true;
  return hasMemoryHistory(report.timeline);
}
