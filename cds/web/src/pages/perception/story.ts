import { recordings } from './recordings';

export type Signal = {
  ch: number;
  at: number;
  key: string;
  value: string;
  explain: string;
  row: number;
  svc: number;
  index: number;
};

export type Playback = {
  t: number;
  paused: boolean;
  pin: number | null;
  exact: number | null;
  hot: number;
  wave: number;
  zoom: number;
  shift: [number, number];
  reduce: boolean;
  speed: number;
};

export const channels = ['启动队列', '内存预算', '服务探针', '同单关联', '风险预警', '结果核验'];
export const keys = ['QUEUE', 'BUDGET', 'SERVICE', 'CORRELATE', 'WARNING', 'RECEIPT'];
export const services = ['业务 API', '管理后台', '模型网关', '模型服务', '设计服务', '网关前端'];
export const slugs = ['api', 'admin', 'llmgw', 'llmgw.serve', 'design', 'llmgw.web'];
export const modes = ['内存超时', '自行恢复', '镜像故障'];
export const dates = recordings.map((deployment) => deployment.since);
export const lead = (n: number, ms = false) =>
  Math.floor(n / 60000) + ' 分 ' + (ms ? ((n % 60000) / 1000).toFixed(3) : Math.floor((n % 60000) / 1000)) + ' 秒';
export const duration = 34;
export const stageTimes = [0, 2.65, 5.65, 8.7, 11.8, 14.95, 18.1, 21.95, 25.6, 29.85, duration];
export const clamp = (x: number, a = 0, b = 1) => Math.max(a, Math.min(b, x));
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const ease = (t: number) => clamp(t) ** 2 * (3 - 2 * clamp(t));
export const pad = (n: number) => String(n).padStart(2, '0');
export const fmt = new Intl.NumberFormat('en-US').format;
export const time = (at: number, ms = false) => new Date(at + 28800000).toISOString().slice(11, ms ? 23 : 19);
export const seconds = (n: number) => (n / 1000).toFixed(3);
export const count = (m: number) => m.toString(2).split('1').length - 1;
export const roles = (m: number) => services.map((_, j) => j).filter((j) => m & (1 << j));
export const shortTime = (n: number) => pad(Math.floor(n / 60000)) + ':' + pad(Math.floor(n / 1000) % 60);
/** 最后一条不晚于当前回放时钟的记录。相同时间的信号一起出现。 */
export function slot<T>(a: T[], n: number, field: (item: T) => number) {
  let low = 0,
    high = a.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (field(a[mid]) <= n) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}
/** 仅把同一部署的留存采样拆成可点击的事实。回放时间轴只决定何时展示事实，
 * 不参与是否受阻、是否送达、何时结束等结论的判定。 */
export function build(id: number) {
  const deployment = recordings[id],
    samples = deployment.samples.map(([at, free, need, mask, total, ops], i) => ({
      at,
      free,
      need,
      mask,
      total,
      ops,
      i,
      n: count(mask),
      other: total - count(mask),
    }));
  const first = samples.find((r) => r.at === deployment.first),
    confirm = samples.find((r) => r.at === deployment.confirmedAt);
  if (!first || !confirm) throw new Error('采样缺少首条或确认记录');
  const c = confirm.i,
    tail = samples.length - 1,
    gap = samples.findIndex((r, j) => j && r.at - samples[j - 1].at > 20000);
  const sequence = id === 0 ? [0, 1, 2, 3, 4, 1, 4, 5] : id === 1 ? [0, 1, 2, 3, 4, 2, 1, 5] : [0, 1, 2, 3, 4, 1, 2, 5];
  const zero = samples.findIndex((s) => s.free === 0);
  const at = (i: number) => samples[i].at;
  const drift = gap < 0 ? 0 : samples[gap].at - samples[gap - 1].at;
  // 横轴是播放秒数，纵轴是实测毫秒时间戳。只改变播放节奏，绝不插值出缺失的读数。
  const clock: [number, number][] = [
    [0, Math.min(at(0), deployment.since)],
    [2.65, Math.min(at(0), deployment.since)],
    [3.28, deployment.since],
    [3.9, deployment.first],
    [5.65, deployment.first],
    [6.46, deployment.first],
    [8.45, deployment.confirmedAt - 1200],
    [9.42, deployment.confirmedAt],
    [10.45, deployment.confirmedAt],
    [11.8, deployment.mode === 'resume' ? deployment.warned : deployment.confirmedAt],
    [13.5, at(c + 1)],
    [14.95, at(c + 3)],
    [15.9, at(c + 4)],
  ];
  if (deployment.mode === 'timeout')
    clock.push(
      [17.9, at(gap - 1)],
      [18.23, at(gap - 1)],
      [19.45, at(gap)],
      [20.7, at(zero)],
      [21.85, at(zero + 2)],
      [22.8, deployment.declared],
      [24.48, deployment.declared],
      [25.6, at(tail - 1)],
      [26.55, at(tail)],
      [27.25, deployment.firstErrorAt],
      [28.6, deployment.ended],
    );
  if (deployment.mode === 'resume')
    clock.push(
      [17.84, at(34)],
      [18.06, at(35)],
      [18.6, at(37)],
      [19.35, at(38)],
      [20.32, at(39)],
      [21.3, at(40)],
      [21.95, at(41)],
      [22.8, at(42)],
      [24.08, at(42)],
      [24.78, at(43)],
      [25.64, at(44)],
      [26.18, deployment.closed],
      [27.9, deployment.ended],
      [28.6, deployment.ended],
    );
  if (deployment.mode === 'artifact')
    clock.push(
      [17.85, at(49)],
      [18.7, at(65)],
      [20.37, at(86)],
      [21.95, at(92)],
      [22.91, at(93)],
      [23.72, at(94)],
      [24.51, deployment.firstErrorAt],
      [25.3, deployment.cleared],
      [26.52, at(tail)],
      [27.85, deployment.ended],
      [28.6, deployment.ended],
    );
  clock.push([29.85, deployment.ended], [duration, deployment.ended]);
  const fromAt = (v: number) => {
    let n = slot(clock, v, (k) => k[1]);
    if (n < 0) return 2.65;
    while (n > 0 && clock[n][1] === v && clock[n - 1][1] === v) n--;
    if (n === clock.length - 1 || clock[n][1] === v) return Math.max(2.65, clock[n][0]);
    return mix(clock[n][0], clock[n + 1][0], (v - clock[n][1]) / (clock[n + 1][1] - clock[n][1]));
  };
  const facts: Signal[] = [];
  const add = (ch: number, at: number, key: string, value: string, explain: string, row = -1, svc = -1) =>
    facts.push({ ch, at, key, value, explain, row, svc, index: -1 });
  add(0, deployment.since, 'queue.enter', '入队', 'CDS 开始为这笔测试部署分配启动内存');
  let old: number | undefined;
  for (const r of samples) {
    const { at, i, n, mask, free, need } = r,
      serviceList = roles(mask);
    if (gap === i) add(0, at, 'sample.gap', (drift / 1000).toFixed(1) + ' s', '两份留存记录的间隔，期间的状态未知', i);
    add(0, at, 'queue.size', r.total + ' 项', '共享队列中正在等待启动内存的服务总数', i);
    if (r.ops !== null) add(0, at, 'deploy.count', r.ops + ' 笔', '共享队列内涉及的部署数', i);
    if (free !== null) add(1, at, 'memory.free', fmt(free) + ' MB', '启动预算内可用量，不代表机器全部内存', i);
    else add(1, at, 'memory.gap', '缺测', '这次没有取得有效的内存读数，需重新复核', i);
    if (need !== null)
      add(
        1,
        at,
        'memory.need',
        fmt(need) + ' MB',
        deployment.mode === 'timeout'
          ? '单项申请 ' +
              fmt(deployment.requested) +
              ' MB，加上安全余量 ' +
              fmt(deployment.headroom) +
              ' MB。该次没有其他预留。'
          : '单项启动门槛包含当时的申请、预留和安全余量。',
        i,
      );
    for (const j of serviceList) add(2, at, slugs[j] + '.wait', '等待', services[j] + ' 等待启动内存', i, j);
    add(3, at, 'same.run', n + ' 项', '按同一操作和部署代次匹配的等待服务', i);
    add(3, at, 'other.wait', r.other + ' 项', '同一时刻等待的其他部署服务，未计入本单', i);
    if (n && free !== null && need !== null)
      add(4, at, 'budget.test', free < need ? '不足' : '复核', '按本次采样比较可用量和单项启动门槛', i);
    if (n !== old && at >= deployment.since)
      add(5, at, 'run.wait', n + ' 项', n ? '本单仍在排队，等待原单回执' : '本单离开等待队列，仍需核对部署结果', i);
    old = n;
  }
  add(3, deployment.confirmedAt, 'run.match', confirm.n + ' 项', '两次采样都出现同一笔部署的启动等待', c);
  add(
    4,
    deployment.confirmedAt,
    'risk.confirm',
    seconds(deployment.confirmedAt - deployment.since) + ' s',
    '从入队到连续采样确认内存等待',
    c,
  );
  if (deployment.mode === 'resume')
    add(
      4,
      deployment.warned,
      'warn.write',
      seconds(deployment.warned - deployment.since) + ' s',
      '已写入一条本地预警，未向客户推送',
      c,
    );
  if (deployment.mode !== 'resume')
    add(
      4,
      deployment.declared,
      'limit.at',
      time(deployment.deadline),
      '若持续排队，最早在 ' + time(deployment.deadline, true) + ' 达到上限',
    );
  if (zero >= 0) add(1, at(zero), 'budget.zero', '0 MB', '启动预算内的可用量已降至零', zero);
  if (deployment.mode === 'resume')
    for (const [done, j] of deployment.services)
      add(5, done, slugs[j] + '.up', '已启动', services[j] + ' 已返回启动完成的回执', -1, j);
  if (deployment.mode === 'resume') add(4, deployment.closed, 'warn.close', '已关闭', '连续两次有效复核，容量预警结束');
  if (deployment.mode === 'artifact') add(3, deployment.cleared, 'wait.clear', '已离队', '等待归零，部署结果仍待确认');
  if (deployment.mode !== 'resume')
    add(
      5,
      deployment.firstErrorAt,
      id === 0 ? 'start.timeout' : 'image.check',
      id === 0 ? '超时' : '未确认',
      id === 0
        ? '第一条超时记录在预告上限后 ' + (deployment.firstErrorAt - deployment.deadline) + ' 毫秒出现'
        : '网关前端的本地镜像没有通过核验',
    );
  add(
    5,
    deployment.ended,
    'run.final',
    ['内存超时', '已运行', '镜像故障'][id],
    ['CDS 判定启动内存等待超时', '原队列继续完成，本单没有重试', '原单失败。已排除内存超时，不按内存问题重试'][id],
  );
  facts.sort((a, b) => a.at - b.at);
  facts.forEach((f, i) => (f.index = i));
  const totals = channels.map((_, i) => facts.filter((f) => f.ch === i).length);
  const cumulative = [channels.map(() => 0)];
  for (const f of facts) {
    let n = cumulative[cumulative.length - 1].slice();
    n[f.ch]++;
    cumulative.push(n);
  }
  const max = Math.max(...samples.map((r) => r.need || 0), ...samples.map((r) => r.free || 0));
  return {
    deployment,
    samples,
    first,
    confirm,
    gap,
    drift,
    id,
    sequence,
    clock,
    fromAt,
    facts,
    totals,
    cumulative,
    max,
    zero,
  };
}
/** 全景包含本单的完整历史。单次采样只取该时刻已经发生的事实。 */
export function frame(model: Replay, t: number, pin: number | null = null, exact: number | null = null) {
  const { deployment, samples, id, clock, sequence, facts, first, confirm, gap, drift } = model;
  const stage = Math.min(
      9,
      slot(stageTimes, t, (x) => x),
    ),
    intro = stage === 0,
    end = stage === 9,
    wide = intro || end;
  const k = Math.min(
    clock.length - 2,
    slot(clock, t, (a) => a[0]),
  );
  const now =
    exact ?? Math.round(mix(clock[k][1], clock[k + 1][1], clamp((t - clock[k][0]) / (clock[k + 1][0] - clock[k][0]))));
  const idx = slot(samples, now, (o) => o.at),
    reading = samples[idx],
    checked = now >= deployment.confirmedAt;
  const inGap = gap > 0 && idx === gap - 1 && now > reading.at;
  const ran = now >= deployment.ended,
    error = deployment.mode !== 'resume' && now >= deployment.firstErrorAt,
    pre = deployment.mode !== 'resume' && now >= deployment.declared;
  const focus = pin ?? (wide ? -1 : sequence[stage - 1]),
    signal = slot(facts, now, (o) => o.at) + 1;
  let badge = '',
    title = '',
    sub = '',
    note = '',
    right = '';
  const passage = seconds(deployment.confirmedAt - deployment.since),
    before = shortTime(deployment.ended - deployment.confirmedAt);
  const waiting = !!reading && reading.n > 0,
    n = reading?.n || 0;
  let value = reading?.free == null ? '缺测' : fmt(reading.free) + ' MB';
  let alert = checked ? '已确认' : '待复核';
  if (now < deployment.since) alert = '未入队';
  if (deployment.mode === 'resume' && now >= deployment.closed) alert = '已关闭';
  if (!reading || inGap || reading.free === null) alert = '待复核';
  if (deployment.mode === 'artifact' && now >= deployment.cleared) alert = '已离队';
  if (ran) alert = ['已超时', '已恢复', '镜像故障'][id];
  let accent = focus;
  if (intro) {
    title = '感知全景';
    badge = '06 触手组   /   ' + samples.length + ' 次采样';
    sub = '这笔部署会等到超时吗？';
    right = '真实记录  /  只读回放';
    accent = 0;
  } else if (end) {
    badge = '回执核对   /   ' + time(deployment.ended, true);
    title =
      deployment.mode === 'timeout'
        ? '提前 ' + lead(deployment.ended - deployment.confirmedAt)
        : deployment.mode === 'resume'
          ? seconds(deployment.warned - deployment.since) + ' 秒写入预警'
          : '离队后仍失败';
    sub = ['从确认受阻到部署失败', '原部署自行完成，无需重试', '内存等待消失，镜像核验失败'][id];
    right = ['内存超时  /  原单已核对', '运行正常  /  未重试', '镜像故障  /  内存重试不适用'][id];
    accent = id === 1 ? 3 : 4;
    note = [
      time(deployment.confirmedAt) + ' 确认  →  ' + time(deployment.ended) + ' 失败',
      confirm.n + ' 项等待  →  1 条本地预警',
      '等待清零 ≠ 部署成功',
    ][id];
  } else {
    badge =
      pin === null
        ? pad(stage) + ' / 08    ' + keys[focus]
        : (idx < 0 ? '采样前' : inGap ? '留存间隔' : ran ? '原单回执' : '采样 #' + String(idx + 1).padStart(3, '0')) +
          '    ' +
          keys[focus];
    title = channels[focus];
    switch (focus) {
      case 0:
        sub = now < deployment.since ? '等待启动请求' : !reading ? '本单进入启动队列' : n + ' 项服务等待启动内存';
        right = 'MAP  /  启动请求';
        if (reading && n) note = '首采  +' + seconds(deployment.first - deployment.since) + ' 秒';
        break;
      case 1:
        sub = !reading
          ? '等待读数'
          : inGap
            ? '留存记录不连续'
            : reading.free === null
              ? '读数缺失，重新复核'
              : waiting
                ? '可用量低于启动门槛'
                : '复核可用量与等待队列';
        note = inGap
          ? '采样间隔  ' + (drift / 1000).toFixed(1) + ' 秒'
          : !reading
            ? ''
            : reading.free === null
              ? '内存读数缺失'
              : waiting && reading.need !== null
                ? fmt(reading.free) + ' / ' + fmt(reading.need) + ' MB'
                : value + ' 可用';
        right = inGap ? '间隔内状态未知' : !reading ? '等待读数' : n ? '启动预算  /  ' + value : '等待归零  /  继续复核';
        break;
      case 2:
        sub = !reading ? '等待服务信号' : checked ? '同一笔部署的等待范围' : '按服务识别受阻范围';
        note = reading ? (n !== first.n && n >= first.n ? first.n + ' 项  →  ' + n + ' 项' : n + ' 项服务等待') : '';
        if (checked && n < confirm.n) note = confirm.n + ' 项  →  ' + n + ' 项';
        right = error && id === 2 ? '网关前端  /  镜像未确认' : n ? '同单受阻  /  ' + n + ' 项' : '等待结束  /  核对原单';
        break;
      case 3:
        sub = checked ? '同一部署，共用启动预算' : '按部署操作匹配';
        note = reading ? n + ' 项等待  /  1 笔部署' : '';
        right = reading ? '排除其他部署  /  ' + reading.other + ' 项' : '等待采样';
        break;
      case 4:
        sub =
          alert === '已关闭'
            ? '连续两次复核通过'
            : pre
              ? '若持续等待，最早超时于'
              : deployment.mode === 'resume' && now >= deployment.warned
                ? confirm.n + ' 项等待合成一条本地预警'
                : checked
                  ? '连续两次采到内存等待'
                  : '单次信号，等待复核';
        note =
          deployment.mode === 'resume' && alert === '已关闭'
            ? '预警关闭  ' + time(deployment.closed)
            : pre
              ? time(deployment.deadline, true)
              : deployment.mode === 'resume' && now >= deployment.warned
                ? seconds(deployment.warned - deployment.since) + ' 秒写入'
                : checked
                  ? '入队 ' + passage + ' 秒确认'
                  : '';
        right =
          alert === '已关闭'
            ? '预警已关闭'
            : pre
              ? '持续受阻  /  超时预告'
              : checked
                ? '受阻已确认  /  继续跟踪'
                : '等待复核';
        break;
      case 5:
        sub = ran
          ? [
              '同一笔部署因内存等待超时',
              (deployment.mode === 'resume' ? deployment.services.length : 0) + ' 项服务均已启动',
              '网关前端镜像核验失败',
            ][id]
          : error
            ? id === 0
              ? '收到首条超时错误'
              : '本地镜像未确认'
            : id === 1
              ? '队列已空，核对最终状态'
              : '核对同一部署的返回记录';
        note =
          error && deployment.mode === 'timeout'
            ? '比预告上限晚 ' + (deployment.firstErrorAt - deployment.deadline) + ' 毫秒'
            : ran
              ? id === 1
                ? '原单完成 · 未重试'
                : '不应按内存重试'
              : deployment.mode === 'resume' && now >= deployment.closed
                ? '容量预警关闭'
                : '';
        right = ran ? ['启动超时  /  已核对', '原单运行  /  已核对', '非内存超时  /  已核对'][id] : '等待原单回执';
        break;
    }
  }
  if (inGap) {
    sub = '留存记录不连续';
    right = '间隔内状态未知';
    note = '采样间隔  ' + (drift / 1000).toFixed(1) + ' 秒';
  }
  return {
    t,
    stage,
    intro,
    end,
    wide,
    focus,
    accent,
    now,
    reading,
    idx,
    signal,
    checked,
    pre,
    ran,
    error,
    waiting,
    inGap,
    alert,
    passage,
    before,
    value,
    badge,
    title,
    sub,
    note,
    right,
  };
}

export type Replay = ReturnType<typeof build>;
export type ReadingFrame = ReturnType<typeof frame>;
