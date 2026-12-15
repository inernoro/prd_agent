export interface BrowserHotspot {
  name: string;
  count: number;
  /** 发出请求前的时间，含连接建立、重定向等。 */
  beforeMs: number;
  /** 从发出请求到收到首字节，含网络往返。 */
  ttfbMs: number;
  totalMs: number;
  protocol: string;
}

// 只返回固定名称，不向视图传递地址、路径参数或查询串。流式端点不在白名单内。
const operations: [RegExp, string][] = [
  [/^\/api\/branches$/, '项目分支列表'],
  [/^\/api\/branches\/[^/]+\/metrics$/, '分支指标'],
  [/^\/api\/branches\/[^/]+\/metrics\/series$/, '分支指标历史'],
  [/^\/api\/branches\/[^/]+\/activity-logs$/, '分支活动日志'],
  [/^\/api\/branches\/[^/]+\/logs$/, '分支部署日志'],
  [/^\/api\/projects\/[^/]+\/activity-logs$/, '项目活动日志'],
  [/^\/api\/server-events$/, '系统事件日志'],
  [/^\/api\/branches\/[^/]+\/container-logs$/, '容器日志'],
  [/^\/api\/branches\/[^/]+\/git-log$/, '分支提交历史'],
  [/^\/api\/branches\/[^/]+\/resources$/, '分支资源'],
  [/^\/api\/deployment-runs(?:\/[^/]+)?$/, '部署记录'],
  [/^\/api\/deployment-runs\/[^/]+\/diagnosis$/, '部署诊断'],
  [/^\/api\/deployment-versions(?:\/[^/]+)?$/, '部署版本'],
  [/^\/api\/branches\/[^/]+\/resources\/[^/]+\/metrics$/, '资源指标'],
  [/^\/api\/branches\/[^/]+\/resources\/[^/]+\/logs$/, '资源日志'],
];
const protocols = new Set(['http/1.0', 'http/1.1', 'h2', 'h3']);

function aggregate(entries: PerformanceResourceTiming[], origin: string, now: number): BrowserHotspot[] {
  if (!origin || origin === 'null' || !Number.isFinite(now)) return [];
  const groups = new Map<string, BrowserHotspot>();
  for (const entry of entries) {
    if (!entry || (entry.initiatorType !== 'fetch' && entry.initiatorType !== 'xmlhttprequest')) continue;
    const { startTime, requestStart, responseStart, responseEnd } = entry;
    if (![startTime, requestStart, responseStart, responseEnd].every(Number.isFinite)
      || responseEnd < now - 60_000 || responseEnd > now || startTime < 0 || requestStart <= 0
      || requestStart < startTime || responseStart < requestStart || responseEnd < responseStart
      || responseEnd <= startTime || entry.transferSize === 0) continue;
    // Resource Timing 给出规范化的绝对地址。原点后必须紧跟斜线，拒绝同名前缀的外站。
    if (typeof entry.name !== 'string' || !entry.name.startsWith(origin + '/')) continue;
    const path = entry.name.slice(origin.length).split(/[?#]/, 1)[0].replace(/^\/_cds(?=\/api\/)/, '').replace(/\/$/, '');
    const name = operations.find(([pattern]) => pattern.test(path))?.[1];
    if (!name) continue;

    const totalMs = responseEnd - startTime;
    const prior = groups.get(name);
    if (prior && prior.totalMs >= totalMs) {
      prior.count++;
      continue;
    }
    groups.set(name, {
      name, count: (prior?.count ?? 0) + 1, totalMs,
      beforeMs: requestStart - startTime, ttfbMs: responseStart - requestStart,
      protocol: protocols.has(entry.nextHopProtocol) ? entry.nextHopProtocol : '未知',
    });
  }
  return [...groups.values()].sort((a, b) => b.totalMs - a.totalMs).slice(0, 5);
}

/** 仅读取本标签页已有的资源记录，按过去一分钟完成的请求统计。 */
export function browserHotspots(): BrowserHotspot[] {
  try {
    const { performance, location } = window;
    const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
    return aggregate(entries, location.origin, performance.now());
  } catch {
    return [];
  }
}
