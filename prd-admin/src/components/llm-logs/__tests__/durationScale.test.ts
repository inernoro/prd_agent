import { expect, it } from 'vitest';
import { durationBins, durationStep, filterDuration } from '../durationScale';

const rows = [
  { durationMs: 0 }, { durationMs: 999 }, { durationMs: 1000, statusCode: 500 },
  { durationMs: 90000, status: 'timeout' }, { durationMs: null }, { durationMs: 2000, status: 'running' },
];

it('按包含下界的耗时筛本页，全部保留未完成与无耗时记录', () => {
  expect(filterDuration(rows, 1000)).toEqual(rows.slice(2, 4));
  expect(filterDuration(rows, 0)).toBe(rows);
  expect(filterDuration(rows, 90001)).toEqual([]);
});

it('分桶不丢超长请求，不把缺测值当作零耗时', () => {
  const bins = durationBins(rows, 100);
  expect(bins[0]).toEqual({ count: 1, failed: 0 });
  expect(bins[9].count).toBe(1);
  expect(bins[10].failed).toBe(1);
  expect(bins[39].failed).toBe(1);
  expect(bins.reduce((n, b) => n + b.count, 0)).toBe(4);
  expect(durationBins(rows, 10)[39].count).toBe(3);
});

it('适配毫秒级 API 和长调用，极端值不挤压常规请求', () => {
  const short = Array.from({ length: 30 }, () => ({ durationMs: 60 }));
  expect(durationStep(short, 0)).toBe(2);
  expect(durationStep([...short, { durationMs: 90000 }], 0)).toBe(2);
  expect(durationStep([{ durationMs: 14000 }], 0)).toBe(500);
  expect(durationStep(short, 15000) * 39).toBeGreaterThanOrEqual(15000);
  expect(durationStep([], 0)).toBe(1);
});
