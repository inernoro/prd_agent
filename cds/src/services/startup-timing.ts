/** Current process only. Durations can overlap. No command lines, paths or request data. */
const timings = new Map<string, { durationMs: number; sinceProcessStartMs: number }>();

export function logStartupStage(stage: string, startedAt: number): void {
  const sample = {
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    sinceProcessStartMs: Math.round(process.uptime() * 1000),
  };
  // Keep the first observation, including the original listen time on port retries.
  if (!timings.has(stage)) timings.set(stage, sample);
  console.log(`[startup-timing] ${JSON.stringify({ stage, ...sample })}`);
}

export function startupTimingSnapshot() {
  return Object.fromEntries(Array.from(timings, ([key, value]) => [key, { ...value }]));
}
