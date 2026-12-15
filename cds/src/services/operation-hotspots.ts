/** 主控 HTTP 请求在服务端停留的时间，含异步等待。并发请求会重叠，不能当作 CPU 用量。 */
import type { LoadContext } from '../shared/ops-history.js';
interface OperationRow {
  name: string;
  count: number;
  totalMs: number;
  maxMs: number;
  errors: number;
  aborted: number;
}
interface OperationWindow {
  startedAt: string;
  durationMs: number;
  rows: OperationRow[];
}
export interface OperationHotspots {
  current: OperationWindow;
  previous: OperationWindow | null;
  active: { name: string; count: number }[];
}

// 固定动作白名单。只读 Express 已剥离查询串的 req.path，不接收请求对象或日志。
// 常驻事件流、诊断面板和未识别路径不计入。有限的部署进度流单列，不混入页面请求。
const reads = [
  [/^\/api\/branches\/?$/i, '项目分支列表'],
  [/^\/api\/branches\/[^/]+\/metrics\/?$/i, '分支指标'],
  [/^\/api\/branches\/[^/]+\/metrics\/series\/?$/i, '分支指标历史'],
  [/^\/api\/branches\/[^/]+\/logs\/?$/i, '分支部署日志'],
  [/^\/api\/branches\/[^/]+\/activity-logs\/?$/i, '分支活动日志'],
  [/^\/api\/branches\/[^/]+\/git-log\/?$/i, '分支提交历史'],
  [/^\/api\/branches\/[^/]+\/resources\/?$/i, '分支资源'],
  [/^\/api\/branches\/[^/]+\/resources\/[^/]+\/metrics\/?$/i, '资源指标'],
  [/^\/api\/branches\/[^/]+\/resources\/[^/]+\/logs\/?$/i, '资源日志'],
  [/^\/api\/branches\/[^/]+\/failure-diagnosis\/?$/i, '分支失败诊断'],
  [/^\/api\/branches\/(?!(?:stream|state-audit)\/?$)[^/]+\/?$/i, '分支详情'],
  [/^\/api\/projects\/?$/i, '项目列表'],
  [/^\/api\/projects\/[^/]+\/activity-logs\/?$/i, '项目活动日志'],
  [/^\/api\/remote-branches\/?$/i, '远端分支列表'],
  [/^\/api\/deployment-runs(?:\/[^/]+)?\/?$/i, '部署记录'],
  [/^\/api\/deployment-runs\/[^/]+\/diagnosis\/?$/i, '部署诊断'],
  [/^\/api\/deployment-versions(?:\/[^/]+)?\/?$/i, '部署版本'],
  [/^\/api\/build-profiles\/?$/i, '构建配置'],
  [/^\/api\/releases\/center\/?$/i, '发布中心'],
  [/^\/api\/releases\/(?:runs|batches)(?:\/[^/]+)?\/?$/i, '发布记录'],
] as const;
const writes = [
  [/^\/api\/branches\/[^/]+\/container-logs\/?$/i, '容器日志'],
  [/^\/api\/branches\/[^/]+\/pull\/?$/i, '拉取分支代码'],
  [/^\/api\/branches\/[^/]+\/force-rebuild\/[^/]+\/?$/i, '强制重新构建'],
  [/^\/api\/branches\/[^/]+\/deploy(?:\/[^/]+)?\/?$/i, '分支部署进度流'],
  [/^\/api\/branches\/[^/]+\/prebuilt-image\/claim\/?$/i, '认领预构建镜像'],
  [/^\/api\/releases\/(?:branches|batches)\/[^/]+\/preflight\/?$/i, '发布预检'],
  [/^\/api\/releases\/(?:branches\/[^/]+\/runs|batches\/[^/]+\/start|runs\/[^/]+\/retry)\/?$/i, '发起发布'],
  [/^\/api\/releases\/runs\/[^/]+\/rollback\/?$/i, '回滚发布'],
] as const;
type Operation = (typeof reads | typeof writes)[number][1];
type Bucket = Map<Operation, OperationRow>;
const windowMs = 60_000;
const origin = performance.now();
const startedAt = Date.now();
const active = new Map<Operation, number>();
let windowStart = 0;
let current: Bucket = new Map();
let previous: Bucket | null = null;

// 使用单调钟。请求结束或读取时才滚动两个固定窗口，空闲跨越多分钟也只做一次切换。
function advance(now: number): void {
  if (now - windowStart < windowMs) return;
  const next = Math.floor(now / windowMs) * windowMs;
  previous = next - windowStart === windowMs ? current : new Map();
  current = new Map();
  windowStart = next;
}

// Integral of concurrent in-flight requests per operation. Split long requests
// at sampling boundaries instead of charging their whole lifetime on finish.
let sampleStart = origin;
const occupancy = new Map<Operation, { at:number; busyMs:number; completed:number; failed:number; aborted:number }>();
function accrue(name: Operation, now:number) {
  let row=occupancy.get(name);
  if (!row) {
    row={ at:sampleStart, busyMs:0, completed:0, failed:0, aborted:0 };
    occupancy.set(name,row);
  }
  row.busyMs += Math.max(0, now-row.at)*(active.get(name) ?? 0);
  row.at=now;
  return row;
}

/** Called only by the background sampler. Dashboard reads never reset counters. */
export function collectOperationLoad(): Pick<LoadContext,'spanMs'|'actions'> {
  const now=performance.now();
  const spanMs=Math.round(Math.max(0,now-sampleStart));
  const actions: LoadContext['actions']=[];
  for (const [name,count] of active) {
    const {busyMs,completed,failed,aborted}=accrue(name,now);
    if (busyMs || count || completed || aborted) {
      actions.push({name,busyMs:Math.round(busyMs),active:count,completed,failed,aborted});
    }
  }
  occupancy.clear();
  sampleStart=now;
  actions.sort((a,b)=>b.busyMs-a.busyMs || b.active-a.active || b.completed-a.completed);
  return { spanMs, actions:actions.slice(0,3) };
}

function begin(name: Operation) {
  const start = performance.now();
  accrue(name,start);
  active.set(name, (active.get(name) ?? 0) + 1);
  let ended = false;
  // 响应的 finish 与 close 共用一次结算。断开也消耗服务时间，计入总数并另外标记。
  return (status?: number) => {
    if (ended) return;
    ended = true;
    const now = performance.now();
    const cost=accrue(name,now);
    if (status === undefined) cost.aborted++;
    else {
      cost.completed++;
      if (status>=500 && status<600) cost.failed++;
    }
    active.set(name, active.get(name)! - 1);
    advance(now - origin);
    let row = current.get(name);
    if (!row) {
      row = { name, count: 0, totalMs: 0, maxMs: 0, errors: 0, aborted: 0 };
      current.set(name, row);
    }
    const elapsed = Math.max(0, now - start);
    row.count++;
    row.totalMs += elapsed;
    row.maxMs = Math.max(row.maxMs, elapsed);
    if (status === undefined) row.aborted++;
    else if (status >= 500 && status < 600) row.errors++;
  };
}

/** 只有匹配固定动作才创建回调，回调只捕获动作名、单调时间和结束标志。 */
export function beginOperationRequest(method: string, path: string): ((status?: number) => void) | undefined {
  const routes = method === 'GET' ? reads : method === 'POST' ? writes : undefined;
  if (!routes || !/^\/api\//i.test(path)) return;
  for (const [pattern, name] of routes) {
    if (pattern.test(path)) return begin(name);
  }
}

function snapshot(bucket: Bucket, offset: number, durationMs: number): OperationWindow {
  return {
    startedAt: new Date(startedAt + offset).toISOString(),
    durationMs: Math.floor(durationMs),
    rows: Array.from(bucket.values(), row => ({
      ...row, totalMs: Math.round(row.totalMs * 1000) / 1000, maxMs: Math.round(row.maxMs * 1000) / 1000,
    })).sort((a, b) => b.totalMs - a.totalMs || b.count - a.count),
  };
}

export function getOperationHotspots(): OperationHotspots {
  const now = performance.now() - origin;
  advance(now);
  return {
    current: snapshot(current, windowStart, now - windowStart),
    previous: previous && snapshot(previous, windowStart - windowMs, windowMs),
    active: Array.from(active, ([name, count]) => ({ name, count }))
      .filter(item => item.count > 0).sort((a, b) => b.count - a.count),
  };
}
