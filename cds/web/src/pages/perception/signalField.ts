import type { ObservationKind } from '../../../../src/shared/perception';
import { wires, type FieldPoint } from './geometry';
import { describe, intervalLabel, timeOf, type Feed, type Live } from './liveData';

export const nodes = ['poll', 'ready', 'traffic', 'catalog', 'risk', 'queue', 'focus', 'customer'] as const;
export type PointName = (typeof nodes)[number];
type Ink = 'blue' | 'teal' | 'gold' | 'ember' | 'dim' | 'violet';
export type Vertex = { tone: Ink; text: string; label: string; hint: string };
export type Layout = Record<PointName, Vertex>;
export function describeNodes(s: Live, inactive: boolean): Layout {
  const { logs: l, incident: i, ticket: j, sweep: c, focus: f } = s;
  const late = l?.lastAt && l.at - l.lastAt > 150_000;
  const v = (tone: Ink, text: string, label: string, hint: string): Vertex => ({
    tone: inactive ? 'dim' : tone,
    text,
    label,
    hint,
  });
  return {
    poll: v(
      !l?.lastAt ? 'dim' : late || (l.status ?? 0) >= 500 ? 'ember' : 'blue',
      '探活日志',
      l?.lastAt ? (late ? '日志已过期' : 'HTTP ' + l.status + ' · ' + l.ms + ' ms') : '未收到探活',
      'CDS 每分钟访问 MAP 根路径。收到响应说明进程可达，404 表示根路径不存在。此类请求单独计数。',
    ),
    ready: v(
      !s.ready ? 'dim' : s.ready.ok ? 'teal' : 'ember',
      '应用就绪',
      s.ready ? (s.ready.ok ? '检查通过' : '未就绪') : '等待读取',
      '就绪检查回答应用能否接受请求。它没有逐个验证文学对话模型。',
    ),
    traffic: v(
      !l?.literary ? 'dim' : l.errors ? 'ember' : 'blue',
      '文学接口',
      l ? (l.literary ? l.literary + ' 次 · ' + l.errors + ' 次 5xx' : '暂无业务样本') : '等待日志',
      '仅汇总文学创作相关路由的 HTTP 完成日志。零样本不能证明用户体验正常。',
    ),
    catalog: v(
      !c ? 'dim' : c.unavailable ? 'gold' : c.available === c.total ? 'teal' : 'dim',
      '目录盘查',
      c ? c.unavailable + ' / ' + c.total + ' 项不可用' : '等待盘查',
      '按文学对话的稳定模型标识，逐项对照选择器与运行时目录。去重后的失配类型数不等于不可用项数。',
    ),
    risk: v(
      i?.closedAt ? 'teal' : i?.alertedAt ? 'ember' : i ? 'gold' : c ? 'blue' : 'dim',
      i?.closedAt ? '预警已解除' : i?.alertedAt ? '风险预警' : i ? '弱信号' : '关联判断',
      i?.closedAt
        ? '两次可用'
        : i?.alertedAt
          ? '2 次命中 · 1 条预警'
          : i
            ? '首次命中 · 待复核'
            : c && c.available === c.total
              ? '未发现目录异常'
              : '等待交叉核验',
      '按同一测试分支、版本和业务目标关联。两次独立盘查命中才开单，未确认的单次波动不发恢复通知。',
    ),
    queue: v(
      !j ? 'dim' : j.state === 'needs-human' ? 'ember' : j.appliedAt ? 'teal' : 'violet',
      '自愈中心',
      i?.closedAt
        ? '已结束专项监测'
        : j?.appliedAt
          ? '专项探测已启用'
          : j
            ? j.state === 'queued'
              ? '已入队'
              : j.state === 'needs-human'
                ? '待人工接手'
                : '已接手'
            : '等待预警',
      '队列领取诊断租约，读取独立的专项探针。动作限于调整感知进程的复查频率，不切换业务模型。',
    ),
    focus: v(
      !f ? 'dim' : f.unavailable ? 'gold' : f.available === f.total ? 'teal' : 'dim',
      '专项复查',
      f ? (j?.readings ?? 0) + ' 次 · ' + f.unavailable + ' 项不可用' : '尚未启动',
      '单独复查文学对话目录。首次密集复查间隔为 15 秒，缓存命中不会增加次数。两次有效读数验证监测覆盖。',
    ),
    customer: v('dim', '客户反馈', '未接入', '还没有带时间戳的客户反馈，无法计算发现提前量。'),
  };
}

// 主触手按视觉网络中的方位排序。就绪与客户反馈是输入，保留独立的查看入口。
export const lanes = ['poll', 'catalog', 'traffic', 'focus', 'risk', 'queue'] as const;
export type LiveEvent = Live['events'][number];
const routes: Record<ObservationKind, number[]> = {
  version: [0],
  poll: [0],
  gap: [0],
  ready: [0],
  traffic: [2],
  sweep: [1],
  expedite: [2, 1],
  risk: [1, 4],
  warning: [1, 4],
  queue: [4, 5],
  start: [5],
  guard: [5, 3],
  focus: [3],
  verified: [3, 5],
  restored: [3, 4],
  interrupted: [],
  resumed: [0],
};
export const routeFor = (e: LiveEvent) => (e.kind === 'expedite' && !e.value ? [0, 1] : routes[e.kind]);
export const stopped = (feed: Feed) => feed.status === 'stale' || !!feed.data.fault;
export const sameRun = (a: Live, b: Live) =>
  a.startedAt === b.startedAt && a.branch === b.branch && a.revision === b.revision;

export function newEvents(before: Feed | undefined, next: Feed) {
  if (stopped(next)) return [];
  const s = next.data;
  // 初次打开时只有概览。仅跟随刚从源头产生的证据，不把留存记录表演成新事件。
  if (!before || !sameRun(before.data, s) || stopped(before)) return [];
  return s.events.filter((e) => e.id > before.data.serial).reverse();
}

export type FieldReading = { key: string; value: string; on: boolean; node: PointName; at?: number | null };
function readings(s: Live): FieldReading[][] {
  const { logs: l, sweep: m, ready, incident: i, focus: f, ticket: j } = s;
  function source(node: PointName, at?: number | null) {
    return (key: string, value?: string | null): FieldReading => ({
      node,
      key,
      at,
      value: value ?? '暂无证据',
      on: value != null,
    });
  }
  const poll = source('poll', l?.lastAt),
    app = source('ready', ready?.at),
    traffic = source('traffic', l?.at),
    check = source('catalog', m?.at),
    focus = source('focus', f?.at),
    warn = source('risk', i?.alertedAt ?? i?.detectedAt);
  const items = (n?: number) => (n == null ? null : n + ' 项');
  const total = (n?: number) => (n == null ? null : n + ' 次');
  return [
    [
      poll('root.http', l?.status == null ? null : 'HTTP ' + l.status),
      poll('root.latency', l?.ms == null ? null : l.ms + ' ms'),
      source('poll', l?.at)('probe.count', total(l?.polls)),
      app('app.ready', ready ? (ready.ok ? '已就绪' : '未就绪') : null),
      source('poll', s.versionAt)('map.version', s.versionAt ? s.revision.slice(0, 8) : null),
    ],
    [
      check('selector.count', m ? m.selectors + ' 个场景' : null),
      check('catalog.size', m ? '目录 ' + items(m.entries) : null),
      check('chat.total', m ? '对话 ' + items(m.total) : null),
      check('chat.available', m ? '可用 ' + items(m.available) : null),
      check('chat.unavailable', m ? '不可用 ' + items(m.unavailable) : null),
      check('chat.default', m?.defaultAvailable == null ? null : m.defaultAvailable ? '默认项可用' : '默认项不可用'),
      check('probe.eligible', m ? '可复测 ' + items(m.probeEligible) : null),
    ],
    [
      traffic('logs.window', l ? intervalLabel(l.minutes * 60) : null),
      traffic('http.requests', l ? '全部 ' + total(l.requests) : null),
      traffic('http.exception', l ? '例外 ' + total(l.exceptions) : null),
      traffic('literary.http', l ? '文学 ' + total(l.literary) : null),
      traffic('literary.5xx', l?.literary ? '5xx · ' + total(l.errors) : null),
      source('customer')('customer.voc'),
    ],
    [
      focus('probe.at', f ? timeOf(f.at) : null),
      focus('probe.readings', f ? '已复查 ' + total(j?.readings) : null),
      focus('chat.available', f ? '可用 ' + items(f.available) : null),
      focus('chat.unavailable', f ? '不可用 ' + items(f.unavailable) : null),
      focus('probe.eligible', f ? '可复测 ' + items(f.probeEligible) : null),
      focus('chat.default', f?.defaultAvailable == null ? null : f.defaultAvailable ? '默认项可用' : '默认项不可用'),
      source('focus', j?.verifiedAt)('probe.verified', j?.verifiedAt ? '监测已核验' : null),
    ],
    [
      source('risk', i?.detectedAt)('risk.first', i ? '首见 ' + timeOf(i.detectedAt) : null),
      warn('risk.strikes', i ? '命中 ' + total(i.strikes) : null),
      source('risk', i?.alertedAt)('risk.alert', i?.alertedAt ? '预警 ' + timeOf(i.alertedAt) : null),
      source('risk', i?.lastBadAt)('risk.last', i ? '最近异常 ' + timeOf(i.lastBadAt) : null),
      source('risk', i?.closedAt)('risk.closed', i?.closedAt ? '已关闭' : null),
    ],
    [
      source('queue', j?.queuedAt)('queue.id', j ? '#' + j.id.slice(0, 8) : null),
      source('queue', j?.startedAt)('job.start', j?.startedAt ? '接手 ' + timeOf(j.startedAt) : null),
      source('queue', j?.appliedAt)('job.applied', j?.appliedAt ? '已补专项探针' : null),
      source('queue', j?.verifiedAt)('job.verified', j?.verifiedAt ? '已核验 ' + timeOf(j.verifiedAt) : null),
    ],
  ];
}

export type LivePoint = FieldPoint & { reading: FieldReading };
export function liveScene(feed: Feed) {
  const s = feed.data,
    quiet = stopped(feed),
    layout = describeNodes(s, quiet);
  const ports = readings(s);
  const channels = lanes.map((k) => layout[k].text);
  const traced = lanes.map((k) => layout[k].tone !== 'dim');
  const facts: LivePoint[] = [];
  // 窗口计数按点编码，点只引用窗口摘要。绝不补造请求时间、请求体、模型身份或故障。
  // 每个计数设置绘制上限，显示和检查时仍然使用原始值。
  function count(ch: number, svc: number, n = 0) {
    const reading = ports[ch][svc];
    for (let k = 0; k < Math.min(n, 360); k++) facts.push({ ch, svc, key: reading.key, row: -1, reading });
  }
  const l = s.logs,
    m = s.sweep;
  count(0, 2, l?.polls);
  count(2, 1, l ? l.requests - l.literary : 0);
  count(2, 3, l?.literary);
  count(1, 0, m?.selectors);
  count(1, 1, m ? m.entries - m.total : 0);
  count(1, 2, m?.total);
  count(3, 1, s.focus ? s.ticket?.readings : 0);
  ports.forEach((group, ch) =>
    group.forEach((reading, svc) => {
      if (reading.on) facts.push({ ch, svc, key: reading.key, row: -1, reading });
    }),
  );
  const samples = s.events.slice().reverse();
  const counts = lanes.map(() => 0);
  samples.forEach((e, row) => {
    for (const ch of routeFor(e)) {
      counts[ch]++;
      const node = e.kind === 'ready' ? 'ready' : lanes[ch];
      const reading: FieldReading = { key: e.kind, value: describe(e), node, at: e.at, on: true };
      // 将每份盘查的目录项数映射到该次聚合读数，不能从聚合值推断单个模型身份。
      if ((e.kind === 'focus' || e.kind === 'sweep') && e.extra != null) {
        for (let unit = 0; unit < Math.min(e.extra, 32); unit++) {
          facts.push({ ch, svc: -1, row, key: 'chat.total', reading });
        }
      }
      facts.push({ ch, svc: -1, row, key: e.kind, reading });
    }
  });
  const links: [number, number][] = [
    [0, 1],
    [2, 1],
    [1, 4],
    [4, 5],
    [5, 3],
    [3, 4],
  ];
  const placed = new Map<string, number>();
  for (const p of facts) {
    const eventId = samples[p.row]?.id ?? 0;
    const base = [p.ch, p.svc, eventId].join('/');
    const order = placed.get(base) ?? 0;
    placed.set(base, order + 1);
    p.seed = eventId ? 100000 + eventId * 256 + p.ch * 40 + order : p.ch * 11000 + (p.svc + 1) * 1000 + order;
  }
  const graph = wires({ facts, samples }, links);
  return { channels, ports, layout, traced, facts, counts, graph, quiet, samples };
}
export type LiveScene = ReturnType<typeof liveScene>;
