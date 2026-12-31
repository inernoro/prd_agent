import incident from './startup.case.json';

/** The archive is a projection of one deployment and its recovery. All evidence clocks
 * are UTC milliseconds. Only the playhead is compressed. A seek recomputes from scratch. */
export const trace = incident;
export const first = trace.samples[0][0];
export const confirmation = trace.samples[1][0];
export const earliestWindow = trace.recoveryReadings[0][0];
export const checkStart = trace.checks[0][0];
export const serving = trace.verified[1];
export const last = trace.tests.at(-1)!.at;
export const budget = trace.requested + trace.headroom + trace.reserved;
export const wave = trace.slots * trace.requested + trace.headroom + trace.reserved;
export const runtime = ((trace.ended - trace.accepted) / 1000).toFixed(1);
export const roles: Record<string, string> = {
  api: '业务 API', admin: '管理后台', llmgw: '模型网关', 'llmgw-serve': '模型服务',
  'design-opendesign': '设计服务', 'llmgw-web': '网关前端', other: '其他服务',
};
export const kinds: Record<string, string> = {
  page: '首页', ready: '就绪检查', version: '版本核对', js: '脚本', css: '样式',
};
export const stamp = (at: number) => new Date(at + 8 * 3600_000).toISOString().slice(11, 19);
const formatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export const count = (n: number) => formatter.format(n);
export const span = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(seconds / 60) + ' 分 ' + String(seconds % 60).padStart(2, '0') + ' 秒';
};

const stops = [
  [0, trace.capacityAt], [850, trace.serviceAt], [3250, first], [6200, confirmation],
  [8250, trace.samples[2][0]], [8890, trace.samples[3][0]], [9550, trace.samples[4][0]],
  [10100, trace.samples[5][0]], [10900, trace.samples[6][0]], [12000, trace.timeout],
  [15600, earliestWindow], [17900, trace.oldChecks[0][0]], [18800, trace.oldChecks[2][0]], [18900, trace.declined],
  [22200, checkStart], [23500, trace.checks[1][0]], [24900, trace.dispatched], [26900, trace.accepted],
  [28000, Math.min(...trace.services.map(s => s.started))], [34400, trace.ended],
  [36200, trace.verified[0]], [37700, serving], [39900, trace.denied],
  [42500, trace.tests[0].at], [46600, last], [52000, last],
];
export const duration = stops.at(-1)![0];
export const moment = (ms: number) => playbackTime(ms, stops);
export function playbackTime(ms: number, stops: number[][]) {
  const i = stops.findIndex(([t]) => t > ms);
  if (i < 0) return stops.at(-1)![1];
  if (i === 0) return stops[0][1];
  const [x, a] = stops[i - 1], [y, b] = stops[i];
  return a + Math.floor((b - a) * (ms - x) / (y - x));
}
export const chapters: [number, string][] = [
  [0, '容量预警'], [3250, '采到缺口'], [6200, '关联判断'], [12000, '原单超时'],
  [15600, '等待余量'], [18900, '核对拒绝'], [22200, '重新核验'], [26900, '同版重试'],
  [34400, '复查服务'], [39900, '验证入口'], [46600, '处置结果'],
];
export type Tone = 'signal' | 'warn' | 'bad' | 'ok' | 'muted' | 'normal';
export type Evidence = { at: number; source: string; text: string; value: string; tone: Tone };
const log: Evidence[] = [];
const add = (at: number, source: string, text: string, value: string, tone: Tone) => {
  log.push({ at, source, text, value, tone });
};
add(trace.readyAt, '构建产物', '镜像核验通过', '6 / 6', 'signal');
add(trace.capacityAt, '容量预警', '宿主机运行容器超过参考数', trace.containers.join(' / '), 'warn');
add(trace.serviceAt, '部署计划', '首批 5 个服务准备启动', '共 6 项', 'signal');
for (const [at, wait, available] of trace.samples) {
  add(at, '启动队列', '5 个服务等待内存 · 已排队 ' + wait + ' 秒', available + ' MB 可用', 'warn');
}
add(confirmation, '关联分析', '同一次部署、同一启动限制', '1 条预警', 'warn');
for (const service of trace.services) {
  const dependent = service.role === 'llmgw-web';
  add(service.error, roles[service.role], dependent ? '本地产物核验未通过' : '等待启动额度超时', dependent ? '另行核对' : '1,200 秒', 'bad');
  add(service.started, roles[service.role], '进入新一轮构建与启动', '处理中', 'signal');
  add(service.done, roles[service.role], '启动阶段通过', '已启动', 'ok');
}
add(trace.timeout, '部署单', '启动内存不足 · 原部署终止', '失败', 'bad');
add(earliestWindow, '宿主机', '重新采到可用的启动内存', count(trace.recoveryReadings[0][1]) + ' MB', 'signal');
for (const [at, free] of trace.oldChecks) add(at, '初次检查', '核对并发额度和安全余量', count(free) + ' MB', 'signal');
add(trace.declined, '受理回执', 'HTTP 200 · 事件流返回 rejected', '未启动', 'bad');
for (const [i, [at, free]] of trace.checks.entries()) {
  add(at, '重新核验', '同一执行器 · 启动队列空闲', count(free) + ' MB', 'ok');
  if (i === 2) add(trace.dispatched, '自愈进程', '绑定原失败单，提交同一版本', trace.sha, 'signal');
}
add(trace.accepted, '部署单', '预构建产物核验通过 · 新单获受理', '6 / 6', 'ok');
add(trace.ended, '部署单', '全部服务已运行 · 耗时 ' + runtime + ' 秒', '已完成', 'ok');
trace.verified.forEach((at, i) => add(at, '版本清单', '服务、镜像摘要和运行版本一致', (i + 1) + ' / 2', 'ok'));
add(trace.denied, '公网探测', 'Python 请求被边缘节点拦截', 'HTTP 403', 'warn');
for (const test of trace.tests) add(test.at, test.entry === 'map' ? 'MAP 公网' : '网关公网',
  kinds[test.kind] + ' · 响应内容已核对', 'HTTP ' + test.http, 'ok');
log.sort((a, b) => b.at - a.at);
export function frame(at: number) {
  const samples = trace.samples.filter(([t]) => t <= at);
  const checks = (at < trace.declined ? trace.oldChecks : trace.checks).filter(([t]) => t <= at);
  const capacity = [ ...trace.recoveryReadings, ...trace.oldChecks, ...trace.checks ].filter(([t]) => t <= at)
    .sort(([a], [b]) => a - b);
  const verified = trace.verified.filter(t => t <= at).length;
  const done = trace.services.filter(s => s.done <= at).length;
  const external = trace.tests.filter(t => t.at <= at);
  const signal = at >= first;
  const expired = at >= trace.timeout;
  const active = at >= trace.accepted;
  const events = log.filter(e => e.at <= at);
  const liveBudget = capacity.at(-1)?.[1] ?? samples.at(-1)?.[2];
  return { at, samples, capacity, checks, verified, done, external, signal, expired, active, events, liveBudget };
}
export type Frame = ReturnType<typeof frame>;
