export const metricNames = { load:'主机负载比', cpu:'CPU 利用率', memory:'内存使用率', lag:'主线程延迟', queued:'构建队列' };
export type Metric = keyof typeof metricNames;
export const metricUnits = { load:'%', cpu:'%', memory:'%', lag:' ms', queued:' 项' };
