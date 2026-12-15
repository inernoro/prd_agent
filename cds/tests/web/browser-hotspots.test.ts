import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserHotspots } from '../../web/src/components/monitoring/browserHotspots.js';

const origin = 'https://cds.example';
const sample = (path: string, fields: Partial<PerformanceResourceTiming> = {}) => ({
  name: origin + path, initiatorType: 'fetch', nextHopProtocol: 'h2', transferSize: 500,
  startTime: 80_000, requestStart: 80_010, responseStart: 80_030, responseEnd: 80_100, ...fields,
});
function read(...entries: ReturnType<typeof sample>[]) {
  const getEntriesByType = vi.fn(() => entries);
  vi.stubGlobal('window', { location: { origin }, performance: { getEntriesByType, now: () => 90_000 } });
  const rows = browserHotspots();
  expect(getEntriesByType).toHaveBeenCalledTimes(1);
  expect(getEntriesByType).toHaveBeenCalledWith('resource');
  return rows;
}

afterEach(() => vi.unstubAllGlobals());
describe('本标签页浏览器耗时', () => {
  it('同一操作聚合不同分支和直通入口，保留最慢一笔的各段与协议', () => {
    const path = '/api/branches/private-id/metrics?token=sensitive';
    const rows = read(
      sample(path, { requestStart: 80_053, responseStart: 80_071 }),
      sample('/_cds/api/branches/another/metrics', {
        requestStart: 80_010, responseStart: 80_048, responseEnd: 80_700, nextHopProtocol: 'http/1.1',
      }),
      sample(path, { responseStart: 80_500, responseEnd: 80_580 }),
      sample(path.replace('metrics?', 'metrics/series?'), { initiatorType: 'xmlhttprequest', nextHopProtocol: 'private-id' }),
    );
    expect(rows).toEqual([
      { name: '分支指标', count: 3, beforeMs: 10, ttfbMs: 38, totalMs: 700, protocol: 'http/1.1' },
      { name: '分支指标历史', count: 1, beforeMs: 10, ttfbMs: 20, totalMs: 100, protocol: '未知' },
    ]);
  });

  it('只取耗时最长的五类，保留非流式部署诊断、活动和日志', () => {
    const paths = ['/api/server-events', '/api/branches', '/api/deployment-runs',
      '/api/branches/id/logs', '/api/branches/id/activity-logs', '/api/deployment-runs/id/diagnosis'];
    expect(read(...paths.map((path, i) => sample(path, { responseEnd: 80_100 + i }))).map(r => r.name))
      .toEqual(['部署诊断', '分支活动日志', '分支部署日志', '部署记录', '项目分支列表']);
  });

  it('只计算近一分钟完成、同源且具备有效网络时点的请求', () => {
    const path = '/api/branches?project=private';
    const invalid: Partial<PerformanceResourceTiming>[] = [
      { name: undefined }, { name: origin + '.other' + path }, { name: origin + '@other.invalid' + path }, { initiatorType: 'eventsource' },
      { transferSize: 0 }, { startTime: -10 }, { requestStart: 0 }, { responseStart: 0 }, { responseEnd: 0 },
      { requestStart: 79_999 }, { requestStart: 80_031 }, { responseStart: 80_101 }, { responseEnd: 90_001 },
      { responseStart: NaN }, { responseEnd: Infinity },
    ];
    const long = { startTime: 20_000, requestStart: 25_000, responseStart: 26_000, nextHopProtocol: 'h3' };
    expect(read(...invalid.map(fields => sample(path, fields)),
      sample(path, { ...long, responseEnd: 29_999 }), sample(path, { ...long, responseEnd: 30_000 })))
      .toEqual([{ name: '项目分支列表', count: 1, beforeMs: 5000, ttfbMs: 1000, totalMs: 10000, protocol: 'h3' }]);
  });

  it('忽略事件流、性能诊断、遥测与非白名单请求', () => {
    const paths = ['/api/branches/stream', '/api/activity-stream', '/api/cds-events',
      '/api/deployment-runs/secret/stream', '/api/deployment-runs/secret/diagnosis/stream?ai=1', '/api/client-performance',
      '/api/cds-system/perf-health', '/assets/private.js', '/api/branches/secret/metrics/export'];
    expect(read(...paths.map(path => sample(path)))).toEqual([]);
  });

  it('无浏览器或计时读取被关闭时返回空列表', () => {
    vi.stubGlobal('window', undefined);
    expect(browserHotspots()).toEqual([]);
    vi.stubGlobal('window', { performance: { getEntriesByType() { throw new Error('denied'); } } });
    expect(browserHotspots()).toEqual([]);
  });
});
