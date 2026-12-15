import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SelfUpdateHistoryDetail, summariseHistory } from '../../web/src/pages/cds-settings/tabs/MaintenanceTab.js';
const records = (values: Array<number | undefined>) => values.map((durationMs, index) => ({ ts: `2026-11-15T00:00:${String(index).padStart(2, '0')}Z`, branch: 'fixture', fromSha: '1111111', toSha: '2222222', trigger: 'manual' as const, status: 'success' as const, durationMs }));
describe('自更新历史真实耗时统计', () => {
  it('无耗时样本不制造零值', () => { const stats = summariseHistory([]); expect(stats).toMatchObject({total:0,avgMs:null,medianMs:null,p95Ms:null,fastestMs:null}); });
  it('单个样本可核算且保留显式零耗时', () => { expect(summariseHistory(records([1200]))).toMatchObject({avgMs:1200,medianMs:1200,p95Ms:1200}); expect(summariseHistory(records([0,undefined]))).toMatchObject({medianMs:0,p95Ms:0,fastestMs:0}); });
  it('两个样本中位取均值，P95沿用服务端最近秩法，不低于中位', () => { expect(summariseHistory(records([45000,20000]))).toMatchObject({avgMs:32500,medianMs:32500,p95Ms:45000,fastestMs:20000}); });
  it('大量可核算样本与次序无关', () => { const stats = summariseHistory(records(Array.from({length:100},(_,index)=>100-index))); expect(stats).toMatchObject({total:100,medianMs:50.5,p95Ms:95,fastestMs:1}); });
});

describe('自更新详情的计时口径', () => {
  type Record = Parameters<typeof SelfUpdateHistoryDetail>[0]['selected'];
  const show = (fields: Partial<Record>) => {
    const selected = { ...records([2400])[0], ...fields };
    return renderToStaticMarkup(createElement(SelfUpdateHistoryDetail, { selected })).replace(/<[^>]*>/g, '');
  };

  it('旧版只标注写入到监听的历史间隔，不混算更新总耗时', () => {
    const text = show({ totalElapsedMs: 1800 });
    expect(text).toContain('历史记录至监听1.8 s');
    expect(text).not.toMatch(/体感耗时|合计|进程交接/);
    expect(show({})).toContain('历史记录至监听未知');
  });

  it('仅重启也区分流程、交接和已核对的合计，统计仍只计流程', () => {
    const row = { ...records([2400])[0], timingVersion: 2, updateMode: 'restart-only', handoffMs: 1300, totalElapsedMs: 3700 } as const;
    const text = show(row);
    expect(text).toContain('仅重启');
    expect(text).toContain('流程耗时2.4 s进程交接1.3 s合计3.7 s');
    expect(text).toContain('不含浏览器重连和页面加载');
    expect(summariseHistory([row]).avgMs).toBe(2400);
  });

  it('缺失、无效或矛盾的监听回执不补零，也不拿阶段耗时冒充合计', () => {
    const row = { timingVersion: 2, updateMode: 'prebuilt', timings: { fetchMs: 100 } } as const;
    expect(show(row)).toContain('进程交接未知合计未知');
    expect(show({ ...row, totalElapsedMs: 2400 })).toContain('合计未知');
    expect(show({ ...row, handoffMs: 125, totalElapsedMs: 2400 })).toContain('合计未知');
    expect(show({ ...row, handoffMs: 0, totalElapsedMs: 2400 })).toContain('进程交接0 ms合计2.4 s');
    expect(show({ ...row, handoffMs: -1, totalElapsedMs: 2399 })).toContain('进程交接未知合计未知');
    expect(show({ ...row, durationMs: undefined, totalElapsedMs: Infinity })).not.toMatch(/Infinity|NaN|总计/);
  });

  it('无需重启或执行中止时，只显示有依据的流程与合计', () => {
    for (const fields of [{ updateMode: 'doc-only' }, { status: 'aborted' }] as const) {
      const text = show({ ...fields, timingVersion: 2, totalElapsedMs: 2400 });
      expect(text).toContain('流程耗时2.4 s合计2.4 s');
      expect(text).not.toMatch(/历史记录至监听|进程交接/);
    }
  });
});
