type TimedRequest = {
  durationMs?: number | null;
  status?: string | null;
  statusCode?: number | null;
};

export function filterDuration<T extends TimedRequest>(rows: T[], minimum: number) {
  if (!minimum) return rows;
  return rows.filter(row => row.status !== 'running' && row.durationMs != null && row.durationMs >= minimum);
}

// 用本页第 90 百分位确定量程，避免单个超长请求把其余样本压成一根柱。
// 阈值存毫秒，翻页后仍能保留选中的实际耗时。末格合并超长尾部。
export function durationStep(rows: TimedRequest[], minimum: number) {
  const sorted = rows.flatMap(({ status, durationMs }) =>
    status !== 'running' && durationMs != null && Number.isFinite(durationMs) && durationMs > 0 ? [durationMs] : []
  ).sort((a, b) => a - b);
  const p90 = sorted[Math.ceil(sorted.length * 0.9) - 1] ?? 0;
  const target = Math.max(1, p90 / 32, minimum / 39);
  const unit = 10 ** Math.floor(Math.log10(target));
  return Math.ceil(target / unit) * unit;
}

export function durationBins(rows: TimedRequest[], step: number) {
  const bins = Array.from({ length: 40 }, () => ({ count: 0, failed: 0 }));
  for (const { durationMs, status, statusCode } of rows) {
    if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 0 || status === 'running') continue;
    const bin = bins[Math.min(bins.length - 1, Math.floor(durationMs / step))];
    bin.count++;
    if (status === 'failed' || status === 'timeout' || (statusCode ?? 0) >= 400) bin.failed++;
  }
  return bins;
}
