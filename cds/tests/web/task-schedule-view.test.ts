import { describe, it, expect } from 'vitest';
import {
  buildOverview, buildTimeline, computeHealth, countdownTo, formatClock, formatDuration,
  groupJobs, groupKeyOf, scheduleLabel, taskHealthTone, msUntil, startOfNextDay, startOfToday,
} from '../../web/src/lib/task-schedule-view.js';
import type { ScheduledJob, ScheduledJobRun } from '../../web/src/types/task-schedule.js';

/*
 * 任务调度页第一屏的状态数、24 小时轴的位置换算、健康度的成功率与 P50，
 * 全是算术：写错了页面照样渲染、类型照样过，只有断言能抓住。
 */

const T = (iso: string) => Date.parse(iso);
const NOW = T('2026-08-31T14:30:00.000Z');

const job = (over: Partial<ScheduledJob> & { id: string }): ScheduledJob => ({
  projectId: 'demo',
  name: over.id,
  enabled: true,
  schedule: { type: 'daily', timeOfDay: '03:00', timezone: 'UTC' },
  timeoutSeconds: 300,
  retryCount: 0,
  ...over,
} as ScheduledJob);

const run = (over: Partial<ScheduledJobRun> & { id: string; jobId: string }): ScheduledJobRun => ({
  projectId: 'demo',
  trigger: 'schedule',
  status: 'success',
  queuedAt: '2026-08-31T10:00:00.000Z',
  ...over,
} as ScheduledJobRun);

describe('倒计时与耗时格式', () => {
  it('倒计时按秒走，超过一天换量纲而不是给 743:12:05', () => {
    expect(countdownTo('2026-08-31T14:30:10.000Z', NOW)).toBe('00:00:10');
    expect(countdownTo('2026-08-31T15:31:05.000Z', NOW)).toBe('1 小时 1 分');
    // 已经过去的时刻不给负数
    expect(countdownTo('2026-08-31T14:00:00.000Z', NOW)).toBe('00:00:00');
    expect(countdownTo('2026-09-03T14:30:00.000Z', NOW)).toBe('3 天后');
    expect(countdownTo(null, NOW)).toBe('—');
    expect(countdownTo('不是时间', NOW)).toBe('—');
    expect(msUntil(undefined, NOW)).toBeNull();
  });

  it('耗时在毫秒 / 秒 / 分三段各自换量纲', () => {
    expect(formatDuration(0)).toBe('0ms');
    expect(formatDuration(940)).toBe('940ms');
    expect(formatDuration(1240)).toBe('1.2s');
    expect(formatDuration(252_000)).toBe('4m12s');
    expect(formatDuration(null)).toBe('—');
    expect(formatDuration(undefined)).toBe('—');
  });
});

describe('运行流的时钟列', () => {
  /*
   * 红绿闭环：把 RunRow 改回 `formatTime(iso).slice(-5)`，或让 formatClock 走
   * toLocaleString 再截尾，本用例立刻红 —— 截出来的是秒和 AM/PM（`05 AM`），不是 `HH:MM`。
   * 这不是样式问题：读到的值和想要的值不是同一个，页面照常渲染、类型照常过。
   */
  it('只给 HH:MM 两位补零，不带秒也不带 AM/PM', () => {
    const at = (h: number, m: number) => {
      const d = new Date(2026, 7, 31, h, m, 19);
      return d.toISOString();
    };
    expect(formatClock(at(9, 5))).toBe('09:05');
    expect(formatClock(at(0, 0))).toBe('00:00');
    expect(formatClock(at(23, 59))).toBe('23:59');
    // 午后必须是 24 小时制的 13:07，不是 01:07，更不是 `07 PM`
    expect(formatClock(at(13, 7))).toBe('13:07');
    for (const bad of [null, undefined, '不是时间']) {
      expect(formatClock(bad)).toBe('--:--');
    }
  });
});

describe('健康度', () => {
  it('成功率只统计已判定样本，跳过既不算成功也不算失败', () => {
    const list: ScheduledJobRun[] = [
      run({ id: 'r1', jobId: 'j', status: 'success', durationMs: 1000 }),
      run({ id: 'r2', jobId: 'j', status: 'skipped' }),
      run({ id: 'r3', jobId: 'j', status: 'failed', durationMs: 3000 }),
      run({ id: 'r4', jobId: 'j', status: 'success', durationMs: 2000 }),
    ];
    const health = computeHealth(list);
    // 已判定 3 条（跳过不计），成功 2 → 67%
    expect(health.successRate).toBe(67);
    expect(health.total).toBe(4);
    // P50 取中位：1000 / 2000 / 3000 → 2000
    expect(health.p50Ms).toBe(2000);
    // 连续成功从最新往回数，遇到 failed 才断；skipped 不算断也不加分
    expect(health.streak).toBe(1);
    // 条形图越靠右越新，所以是输入的倒序
    expect(health.bars).toEqual(['success', 'failed', 'skipped', 'success']);
  });

  /*
   * Codex #1471 第三轮 P2。跳过的运行被写成 durationMs = 0（任务停用 / 上一轮未结束），
   * 混进中位数会把一个真跑二十分钟的任务显示成 P50 接近 0ms。
   * 红绿闭环：把 durations 的来源换回 recent，本条报 `expected 0 to be 600000`。
   */
  it('P50 只看真的跑过的样本，跳过写的 durationMs=0 不许压低中位数', () => {
    // 一个每 5 分钟触发、实际跑 10 分钟的任务：大部分调度被并发策略跳过。
    const list: ScheduledJobRun[] = [
      run({ id: 'r1', jobId: 'j', status: 'skipped', durationMs: 0 }),
      run({ id: 'r2', jobId: 'j', status: 'skipped', durationMs: 0 }),
      run({ id: 'r3', jobId: 'j', status: 'success', durationMs: 600_000 }),
      run({ id: 'r4', jobId: 'j', status: 'skipped', durationMs: 0 }),
      run({ id: 'r5', jobId: 'j', status: 'skipped', durationMs: 0 }),
    ];
    expect(computeHealth(list).p50Ms).toBe(600_000);
  });

  it('没有已判定样本时成功率是 null，不是 0% —— 别把「没数据」画成「全挂」', () => {
    const health = computeHealth([run({ id: 'r1', jobId: 'j', status: 'queued' })]);
    expect(health.successRate).toBeNull();
    expect(health.p50Ms).toBeNull();
    expect(computeHealth([]).total).toBe(0);
  });
});

describe('状态数', () => {
  const stats = (jobs: ScheduledJob[], runs: ScheduledJobRun[]) =>
    Object.fromEntries(buildOverview(jobs, runs, NOW).stats.map((stat) => [stat.key, stat.value]));

  it('启用、需处理、停用和今天的结果分开数，停用的任务不算下一次触发', () => {
    const jobs = [
      job({ id: 'a', consecutiveFailureCount: 3, autoDisabledReason: '连续 3 次失败', enabled: false, nextRunAt: '2026-08-31T14:31:00.000Z' }),
      job({ id: 'b', consecutiveFailureCount: 2 }),
      job({ id: 'c', nextRunAt: '2026-08-31T14:35:00.000Z' }),
    ];
    const runs = [
      run({ id: 'r1', jobId: 'c', status: 'success', queuedAt: '2026-08-31T09:00:00.000Z' }),
      run({ id: 'r2', jobId: 'a', status: 'failed', queuedAt: '2026-08-31T09:10:00.000Z' }),
      run({ id: 'r3', jobId: 'b', status: 'skipped', queuedAt: '2026-08-31T09:20:00.000Z' }),
    ];
    expect(stats(jobs, runs)).toEqual({ enabled: 2, attention: 2, paused: 1, today: 3, success: 1, failed: 1, skipped: 1, upcoming: 0 });
    expect(buildOverview(jobs, runs, NOW).next?.id).toBe('c');
  });

  it('没有任务时全是 0，值为 0 不上红色', () => {
    const overview = buildOverview([], [], NOW);
    expect(overview.next).toBeNull();
    for (const stat of overview.stats) expect([stat.value, stat.tone]).toEqual([0, 'text-muted-foreground']);
  });

  it('全部停用时启用是 0，不当成一切正常', () => {
    expect(stats([job({ id: 'a', enabled: false }), job({ id: 'b', enabled: false })], [])).toMatchObject({ enabled: 0, paused: 2, attention: 0 });
  });

  it('只数 6 小时窗口内的触发', () => {
    const jobs = [job({
      id: 'ok',
      nextRuns: [
        '2026-08-31T15:00:00.000Z', // 窗口内
        '2026-08-31T19:00:00.000Z', // 窗口内（4.5h）
        '2026-08-31T23:00:00.000Z', // 窗口外（8.5h）
        '2026-08-31T13:00:00.000Z', // 已过去
      ],
    })];
    expect(stats(jobs, []).upcoming).toBe(2);
  });

  // 后端对「跳过」也清零连续失败计数，只看那个计数会把没修好的任务当成恢复。
  it('失败之后只有跳过，仍要处理；成功跑过一次才算恢复；删掉的任务不算', () => {
    const failed = run({ id: 'r1', jobId: 'a', status: 'failed', queuedAt: '2026-08-31T09:00:00.000Z' });
    const skipped = run({ id: 'r2', jobId: 'a', status: 'skipped', queuedAt: '2026-08-31T10:00:00.000Z' });
    const success = run({ id: 'r3', jobId: 'a', status: 'success', queuedAt: '2026-08-31T11:00:00.000Z' });
    expect(stats([job({ id: 'a' })], [failed, skipped]).attention).toBe(1);
    expect(stats([job({ id: 'a' })], [failed, skipped, success]).attention).toBe(0);
    // 失败之前的成功不算恢复
    expect(stats([job({ id: 'a' })], [{ ...success, queuedAt: '2026-08-31T08:00:00.000Z' }, failed]).attention).toBe(1);
    expect(stats([job({ id: 'other' })], [failed])).toMatchObject({ attention: 0, failed: 1 });
  });
});

describe('触发条件', () => {
  it('推送触发写明分支，不当成每天定时', () => {
    expect(scheduleLabel(job({ id: 'p', schedule: { type: 'push', event: 'push', branchPattern: 'main' } }))).toContain('推送 main');
  });
});

describe('今日调度轴', () => {
  const dayStart = new Date(NOW);
  dayStart.setHours(0, 0, 0, 0);
  const at = (h: number, m = 0) => new Date(dayStart.getTime() + (h * 60 + m) * 60_000).toISOString();
  // NOW 的 ISO 字面量表达绝对时刻，不是所有宿主时区下的本地 14:30。
  // 调度轴按本地日投影，因此本组显式固定“本地 14:30”，避免把 UTC 当本地时间。
  const timelineNow = Date.parse(at(14, 30));

  it('已发生的来自运行记录、待触发的来自服务端投影，且都换算成当天的百分比', () => {
    const jobs = [job({ id: 'daily', schedule: { type: 'daily', timeOfDay: '06:00' }, nextRuns: [at(18)] })];
    const runsByJob = new Map([[ 'daily', [run({ id: 'r1', jobId: 'daily', status: 'success', queuedAt: at(6) })] ]]);
    const timeline = buildTimeline(jobs, runsByJob, timelineNow, '');

    expect(timeline.lanes).toHaveLength(1);
    const events = timeline.lanes[0].events;
    expect(events).toHaveLength(2);
    // 06:00 → 25%，18:00 → 75%
    expect(Math.round(events[0].leftPct)).toBe(25);
    expect(events[0].status).toBe('success');
    expect(Math.round(events[1].leftPct)).toBe(75);
    expect(events[1].status).toBe('pending');
    expect(timeline.lanes[0].dense).toBe(false);
  });

  it('间隔 ≤15 分钟的任务画成连续带，只保留失败标记，不把 288 个点糊成一片', () => {
    const jobs = [job({ id: 'hot', schedule: { type: 'interval', intervalMinutes: 5 } })];
    const runsByJob = new Map([[ 'hot', [
      run({ id: 'r1', jobId: 'hot', status: 'success', queuedAt: at(1) }),
      run({ id: 'r2', jobId: 'hot', status: 'success', queuedAt: at(2) }),
      run({ id: 'r3', jobId: 'hot', status: 'failed', queuedAt: at(3) }),
    ] ]]);
    const timeline = buildTimeline(jobs, runsByJob, timelineNow, '');
    expect(timeline.lanes[0].dense).toBe(true);
    expect(timeline.lanes[0].events).toHaveLength(1);
    expect(timeline.lanes[0].events[0].status).toBe('failed');
  });

  it('泳道有上限，出问题的任务排在前面，其余计入未展开数', () => {
    const jobs = [
      ...Array.from({ length: 8 }, (_, i) => job({ id: `n${i}` })),
      job({ id: 'broken', autoDisabledReason: '连续失败已停用', enabled: false }),
    ];
    const timeline = buildTimeline(jobs, new Map(), timelineNow, '');
    expect(timeline.lanes).toHaveLength(6);
    expect(timeline.lanes[0].id).toBe('broken');
    expect(timeline.lanes[0].disabled).toBe(true);
    expect(timeline.lanes[0].tag).toBe('已停用');
    expect(timeline.hiddenCount).toBe(3);
  });

  it('泳道先给今天真有动静的任务：手动任务不能把马上要跑的日常任务挤出轴', () => {
    // 列表接口按 `nextRunAt || ''` 升序排，空串排头——所以没有下次触发的手动任务
    // 天然排在最前。稳定排序会把这个顺序原样带进泳道，6 条槽位可能全是「今天什么
    // 都不会发生」的任务。
    const jobs = [
      ...Array.from({ length: 6 }, (_, i) => job({ id: `manual${i}`, schedule: { type: 'manual' }, nextRuns: [] })),
      job({ id: 'daily', schedule: { type: 'daily', timeOfDay: '20:00' }, nextRuns: [at(20)] }),
      job({ id: 'ran', schedule: { type: 'daily', timeOfDay: '06:00' }, nextRuns: [] }),
    ];
    const runsByJob = new Map([[ 'ran', [run({ id: 'r1', jobId: 'ran', status: 'success', queuedAt: at(6) })] ]]);
    const timeline = buildTimeline(jobs, runsByJob, timelineNow, '');

    const ids = timeline.lanes.map((lane) => lane.id);
    expect(ids).toContain('daily'); // 今天还要跑
    expect(ids).toContain('ran');   // 今天跑过了
    expect(ids.slice(0, 2)).toEqual(['daily', 'ran']);
    expect(timeline.hiddenCount).toBe(2);
  });

  it('越界的投影时刻不画：昨天的、明天的、已经过去的都不进轴', () => {
    const jobs = [job({
      id: 'x',
      nextRuns: [
        at(20),                                   // 今天，画
        at(30),                                   // 明天，不画
        at(2),                                    // 已过去，不画
      ],
    })];
    const timeline = buildTimeline(jobs, new Map(), timelineNow, '');
    expect(timeline.lanes[0].events).toHaveLength(1);
    expect(Math.round(timeline.lanes[0].events[0].leftPct)).toBe(83);
  });

  it('现在这条线的位置就是当前时刻在当天的占比', () => {
    const timeline = buildTimeline([job({ id: 'x' })], new Map(), timelineNow, '');
    const expected = ((timelineNow - dayStart.getTime()) / (24 * 3600_000)) * 100;
    expect(timeline.nowRatio).toBeCloseTo(expected, 5);
  });
});


describe('选中态的单泳道细带', () => {
  /*
   * 红绿闭环：把 buildTimeline 里的 onlyJobId 改成「先取前 6 再按 id 过滤」
   * （或直接在页面里写 lanes.filter(l => l.selected)），第一条断言立刻红 ——
   * 排名第 7 的任务过滤后是空数组，细带在页面上静默消失、其余部分照常渲染。
   * 这正是 predicate-and-wiring 形状 2：删掉不会红的链路必须有守卫。
   */
  // 排名把「连续失败」排在「选中」前面，所以只要失败的任务够多，
  // 选中的那个就会被挤出展示上限——这不是构造的极端值，而是这一页最常见的一天：
  // 一批任务在报错，你点开的偏偏是一个正常的。
  const many = [
    ...Array.from({ length: 6 }, (_, i) => job({ id: `sjob_bad_${i}`, name: `失败任务 ${i}`, consecutiveFailureCount: 3 })),
    job({ id: 'sjob_ok', name: '正常任务' }),
  ];
  const empty = new Map<string, ScheduledJobRun[]>();

  it('选中的任务排在展示上限之外时，细带仍然只有它这一条', () => {
    const all = buildTimeline(many, empty, NOW, 'sjob_ok');
    // 前提成立：不加 onlyJobId 时它确实不在被展示的 6 条里
    expect(all.lanes.some((lane) => lane.id === 'sjob_ok')).toBe(false);

    const strip = buildTimeline(many, empty, NOW, 'sjob_ok', { onlyJobId: 'sjob_ok' });
    expect(strip.lanes.map((lane) => lane.id)).toEqual(['sjob_ok']);
    expect(strip.lanes[0].selected).toBe(true);
    // 只画一条时不该再说「另有 N 个任务未展开」——那是概览态的文案
    expect(strip.hiddenCount).toBe(0);
  });

  it('不传 onlyJobId 时行为不变：按排名取前 6 条并给出未展开计数', () => {
    const all = buildTimeline(many, empty, NOW, 'sjob_ok');
    expect(all.lanes).toHaveLength(6);
    expect(all.hiddenCount).toBe(1);
  });
});


describe('本地日边界', () => {
  /*
   * Codex #1471 P2。时间轴此前把一天写死成 24 小时，而 DST 切换那两天的本地日
   * 是 23 或 25 小时：点位会相对 00-24 刻度整体偏移，春季那天还会把次日凌晨的
   * 事件放进来，秋季那天会丢掉当天最后一小时的事件。
   *
   * 这条用例只在**真的处于有 DST 的时区**时断言 23/25，否则只断言「等于两个
   * 本地零点之差」——不打印跳过原因的空跑用例比没有用例更糟（形状 4），
   * 所以两条路都有断言，没有静默跳过。
   * 红绿闭环：把 dayMs 换回写死的 24h，`不变量` 那条在任何时区都红。
   */
  it('一天的长度取两个本地零点之差，不是写死的 24 小时', () => {
    // CI 跑在 UTC，而 UTC 没有 DST——不切时区的话这条用例把 24h 的错误实现也判绿
    // （形状 4：passing for the wrong reason）。这里显式切到一个有 DST 的时区再断言。
    const saved = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      const hours = (iso: string) => (startOfNextDay(Date.parse(iso)) - startOfToday(Date.parse(iso))) / 3_600_000;
      // 2026-03-08 春季前移 = 23 小时；11-01 秋季回拨 = 25 小时；平常日 24 小时
      expect(hours('2026-03-08T12:00:00Z'), '春季前移那天不是 23 小时').toBe(23);
      expect(hours('2026-11-01T12:00:00Z'), '秋季回拨那天不是 25 小时').toBe(25);
      expect(hours('2026-06-15T12:00:00Z'), '平常日不是 24 小时').toBe(24);

      // 归零彻底：跨过 DST 之后仍落在本地 00:00:00.000
      for (const iso of ['2026-03-08T12:00:00Z', '2026-11-01T12:00:00Z']) {
        const d = new Date(startOfNextDay(Date.parse(iso)));
        expect([d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()], `${iso} 的下一个零点没有归零`)
          .toEqual([0, 0, 0, 0]);
      }
    } finally {
      if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
    }
  });
});

describe('调度轴刻度与事件同一套时间基准', () => {
  /*
   * Codex #1471 P2。上一轮把事件与「现在」游标改成按真实本地日长度换算，
   * 却把刻度留在 hour/24 —— DST 那两天点位挪了、刻度没挪，两者对不上。
   * 那次修复只做了一半。
   * 判据必须在有 DST 的时区里断言，否则 UTC 下 hour/24 与真实基准恰好相等，
   * 错误实现照样判绿（形状 4，本 PR 里第三次踩）。
   * 红绿闭环：把刻度换回 `(hour / 24) * 100`，本用例报 03 刻度是 12.5 而不是 8.7。
   */
  it('夏令时那天刻度按真实经过时间放置，不是按 hour/24', () => {
    const saved = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      // 2026-03-08 本地 12:00（春季前移那天，本地日只有 23 小时）
      const now = new Date(2026, 2, 8, 12, 0, 0).getTime();
      const tl = buildTimeline([job({ id: 'a', name: 'a' })], new Map(), now, '');
      const tick = (h: number) => tl.hourTicks.find((t) => t.hour === h)!.leftPct;

      // 本地 03:00 距当天零点只过了 2 小时（02:00 那一小时不存在），23 小时的日子里 = 8.70%
      expect(Math.round(tick(3) * 100) / 100, '03 刻度没按真实经过时间放').toBe(8.7);
      // 按 hour/24 会是 12.5——明确钉死不许回去
      expect(tick(3)).not.toBe(12.5);
      // 两端仍然是 0 与 100
      expect(tick(0)).toBe(0);
      expect(tick(24)).toBe(100);
      // 单调递增
      const pcts = tl.hourTicks.map((t) => t.leftPct);
      expect(pcts.every((v, i) => i === 0 || v > pcts[i - 1]), '刻度不是单调递增').toBe(true);
    } finally {
      if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
    }
  });

  it('平常日刻度与 hour/24 一致，改动不影响非 DST 的日子', () => {
    const saved = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      const now = new Date(2026, 5, 15, 12, 0, 0).getTime();
      const tl = buildTimeline([job({ id: 'a', name: 'a' })], new Map(), now, '');
      for (const t of tl.hourTicks) {
        expect(Math.round(t.leftPct * 100) / 100, `平常日 ${t.hour} 点刻度偏了`).toBe(Math.round((t.hour / 24) * 10000) / 100);
      }
    } finally {
      if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
    }
  });
});

describe('任务分组', () => {
  const j = (id: string, over: Partial<ScheduledJob> = {}) => job({ id, name: id, ...over });

  /*
   * Codex #1471 P2。已过点还没跑的任务 msUntil 返回负数，它同样满足
   * 「<= 2 小时」，于是被归进「即将触发」——而它恰恰最该被看见。
   * 调度器 tick 是逐个 await 的，前面一个跑很久就会把后面的顶过点。
   * 红绿闭环：去掉 `delta < 0 → attention` 那一支，本用例报
   * `expected 'soon' to be 'attention'`。
   */
  it('已过点还没跑的任务归「需处理」，不是「即将触发」', () => {
    const jobs = [
      j('overdue', { nextRunAt: '2026-08-31T14:00:00.000Z' }),  // NOW 是 14:30，已过点 30 分钟
      j('soon', { nextRunAt: '2026-08-31T15:00:00.000Z' }),     // 30 分钟后
      j('later', { nextRunAt: '2026-08-31T20:00:00.000Z' }),    // 5.5 小时后
    ];
    const g = groupJobs(jobs, NOW);
    expect(g.attention.map((x) => x.id)).toEqual(['overdue']);
    expect(g.soon.map((x) => x.id)).toEqual(['soon']);
    expect(g.normal.map((x) => x.id)).toEqual(['later']);
    // 人停用的单独一组，不算故障；系统因连续失败停用的仍要处理
    expect(groupKeyOf(job({ id: 'off', enabled: false, nextRunAt: '2026-08-31T15:00:00.000Z' }), NOW)).toBe('paused');
    expect(groupKeyOf(job({ id: 'auto', enabled: false, autoDisabledReason: '连续 3 次失败' }), NOW)).toBe('attention');
    // 没有 nextRunAt（仅手动）落「已启用」，不许被当成过期
    expect(groupKeyOf(job({ id: 'manual', nextRunAt: undefined }), NOW)).toBe('normal');
  });
});

it('健康指示色使用定时健康，手动成功不会把漏跑标绿', () => {
  expect(taskHealthTone(job({ id: 'missed', lastRunStatus: 'success', health: { state: 'missed', message: '漏跑', recoveryRequired: false } }))).toBe('bg-bad');
  expect(taskHealthTone(job({ id: 'waiting', lastRunStatus: 'failed', health: { state: 'waiting', message: '未到执行时间', recoveryRequired: false } }))).toBe('bg-ok');
  expect(taskHealthTone(job({ id: 'paused', enabled: false, lastRunStatus: 'success' }))).toBe('bg-muted-foreground');
});
