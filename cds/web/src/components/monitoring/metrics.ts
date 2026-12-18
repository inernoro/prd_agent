export const metricNames = { load:'主机负载比', cpu:'CPU 利用率', memory:'内存使用率', lag:'主线程延迟', queued:'构建队列' };
export type Metric = keyof typeof metricNames;
export const metricUnits = { load:'%', cpu:'%', memory:'%', lag:' ms', queued:' 项' };

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}
