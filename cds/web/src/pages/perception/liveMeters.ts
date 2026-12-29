import { activityMeter, channelStrip, fieldCaption, pathMeter } from './meters';
import { clamp, PI, T, type Paint } from './ink';
import type { Camera } from './geometry';
import { guardState, latest, seconds, timeOf, titleFor, type Feed } from './liveData';
import { lanes, routeFor, type LiveEvent, type LiveScene } from './signalField';

const code = ['PROBE', 'CATALOG', 'LITERARY', 'RECHECK', 'RISK', 'HEALING'];
const pad = (n: number) => String(n).padStart(2, '0');

function eventLabel(e: LiveEvent) {
  const v = e.value,
    x = e.extra;
  return {
    version: '版本一致',
    ready: v ? '应用就绪' : '未就绪',
    poll: 'HTTP ' + v,
    traffic: x + ' 次文学请求',
    sweep: v + '/' + x + ' 不可用',
    risk: '首次命中',
    warning: '合并预警',
    queue: '进入队列',
    start: '自愈接手',
    guard: v + ' 秒复查',
    focus: v + '/' + x + ' 不可用',
    quota: '历史额度拒绝',
    attempt: '原模型生成',
    saved: '已保存 ' + v + ' 项',
    fallback: '使用替代结果',
    failed: '保留预警',
    verified: '原线路通过',
    restored: '已恢复',
    interrupted: '采集中断',
    resumed: '恢复采集',
    expedite: '提前盘查',
    gap: '探活缺失',
  }[e.kind];
}

export function liveMeters(
  P: Paint,
  scene: LiveScene,
  feed: Feed,
  cam: Camera,
  focus: number | null,
  active: number,
  wave: number,
  reset: boolean,
  remaining: number,
  flowing: boolean,
) {
  const { L, cl, ink, bg, text, mute, hair, line, rect, circ, label, target, mark } = P;
  const { pad: m, gw, gh, w, h, tableY, tables, foot, desk, phone } = L;
  const { layout, channels, counts, traced, ports, quiet } = scene;
  const s = feed.data,
    model = latest(s),
    i = s.incident,
    j = s.ticket,
    logs = s.logs;
  const tone = quiet ? mute : text[active],
    accent = quiet ? mute : cl[active];
  const current = titleFor(feed);
  const selected = focus != null ? layout[lanes[focus]] : null;
  const online = traced.filter(Boolean).length;
  const hi = focus ?? active;
  fieldCaption(P, {
    title: selected?.text ?? (quiet ? current.tag : '感知全景'),
    sub: selected?.label ?? (quiet ? '保留上次采集' : online + ' 组触手有证据 · ' + s.events.length + ' 条记录'),
    badge: quiet ? 'MAP  /  LAST' : focus == null ? 'MAP  /  LIVE' : pad(focus + 1) + ' / 06    ' + code[focus],
    note: '',
    hi,
    inGap: quiet || !traced[hi],
    shift: 0,
    cam,
    canReset: reset,
  });
  // 横向标尺编码留存事件的次序与关联触手数，缺失位置留白。
  const events = scene.samples;
  for (let k = 0; k < 240; k++) {
    const x = m + (gw * k) / 239,
      event = events[Math.floor(k / 5)];
    const route = event ? routeFor(event) : [];
    const color = route.length ? cl[route.at(-1)!] : mute;
    const a = event && !quiet ? 0.54 : 0.13;
    line(x, 0, x, k % 5 === 0 ? 6 + 2 * route.length : 2, color, a);
    line(x, gh, x, gh - (k % 5 === 0 ? 6 + 2 * route.length : 2), color, a);
  }
  line(m, 0, w - m, 0, hair, 1, 1.5);
  const fractions = ports.map((group, k) => (traced[k] ? group.filter((p) => p.on).length / group.length : 0));
  channelStrip(P, channels, fractions, active, -1, wave, quiet, traced);
  const cols = phone ? 2 : 3,
    rw = gw / cols,
    rh = tables / (6 / cols);
  const fs = phone ? 18 : desk ? Math.min(15.3, rh * 0.129) : 16;
  if (tables) line(m, tableY, w - m, tableY, ink, 0.92, 1.2);
  const interval = i?.alertedAt ? seconds(i.alertedAt, i.detectedAt) : null;
  const path =
    events
      .slice()
      .reverse()
      .map(routeFor)
      .find((pair) => pair.length === 2) ??
    (i?.closedAt ? [3, 4] : j?.verifiedAt ? [3, 5] : j?.appliedAt ? [5, 3] : j ? [4, 5] : i ? [1, 4] : undefined);
  const readings = events.filter((e) => e.kind === 'sweep' || e.kind === 'focus');
  const heading = ['信号日志', '触手活动', '关联路径', '交叉核对', '文学对话目录', '自愈处置'];
  const legends = [
    s.events.length + ' 条',
    '近 ' + s.events.length + ' 条',
    quiet ? '待核实' : path ? '最近关联' : '等待关联',
    quiet ? '上次采集' : current.tag,
    model ? model.available + ' / ' + model.total + ' 可用' : '等待盘查',
    quiet ? '回执待更新' : guardState(s),
  ];
  for (let n = 0; tables && n < 6; n++) {
    const col = n % cols,
      row = Math.floor(n / cols),
      xx = m + col * rw,
      yy = tableY + row * rh;
    if (col) line(xx, yy, xx, yy + rh, hair, 0.96, 1);
    if (row) line(xx, yy, xx + rw, yy, hair, 0.93, 1);
    const x = xx + (col === 0 ? 3 : 16),
      y = yy + rh * 0.25,
      inner = rw - (x - xx) - (col === cols - 1 ? 3 : 16),
      height = rh * 0.69;
    label(pad(n + 1), x, yy + rh * 0.135, fs * 0.85, mute, 550, 'left', true);
    label(heading[n], x + fs * 1.68, yy + rh * 0.135, fs, ink, 690);
    const tint = quiet ? mute : n === 4 ? text[1] : n === 5 && j ? text[j.verifiedAt ? 3 : 4] : tone;
    label(legends[n], x + inner - 2, yy + rh * 0.135, fs * 0.91, tint, 610, 'right', true, 1, inner * 0.48);
    if (n === 0) {
      const step = height / 5;
      s.events.slice(0, 5).forEach((e, k) => {
        const at = y + step * (k + 0.44),
          ch = routeFor(e).at(-1),
          color = quiet || ch == null ? mute : text[ch];
        if (!k) rect(x - 2, at - step * 0.48, inner + 3, step, color, 0.09);
        label(timeOf(e.at), x, at, fs * 0.87, k ? mute : color, 550, 'left', true, 1, inner * 0.29);
        label(e.kind, x + inner * 0.328, at, fs * 0.91, ink, k ? 510 : 730, 'left', true, 1, inner * 0.31);
        label(eventLabel(e), x + inner, at, fs * 0.84, k ? mute : color, k ? 520 : 690, 'right', true, 1, inner * 0.34);
        target(e.kind, x, at - step * 0.5, inner, step, 'event', e.id);
      });
      if (!s.events.length) label('等待第一条日志', x, y + height * 0.43, fs, mute);
    } else if (n === 1) {
      activityMeter(P, channels, counts, Math.max(1, ...counts), active, x, y, inner, height, fs);
    } else if (n === 2) {
      if (path) pathMeter(P, channels, path[0], path[1], wave, quiet || !flowing, x, y, inner, height, fs);
      else label('等待独立证据', x, y + height * 0.42, fs, mute);
    } else if (n === 3) {
      const items = [
        ['应用就绪', layout.ready.label],
        ['首次信号到预警', interval ?? '待复核'],
        ['客户发现提前量', '未接入反馈'],
      ];
      items.forEach(([name, value], k) => {
        const cy = y + (height * (k + 0.48)) / 3;
        label(name, x, cy, fs * 0.93, mute, 500);
        label(value, x + inner, cy, fs * 0.96, k === 2 || quiet ? mute : ink, 620, 'right', true, 1, inner * 0.54);
        if (k !== 1) target(name, x, cy - height / 6, inner, height / 3, 'source', k === 0 ? 0 : 1);
      });
    } else if (n === 4) {
      const lineY = y + height * 0.7,
        bar = inner / Math.max(18, readings.length);
      line(x, lineY, x + inner, lineY, hair, 0.99, 1);
      readings.forEach((r, k) => {
        if (r.extra == null || r.value == null || !r.extra) return;
        const left = x + bar * k,
          full = height * 0.615;
        const bad = full * clamp(r.value / r.extra);
        rect(left, lineY - full, bar * 0.78, bad, quiet ? mute : cl[4], 0.96);
        rect(left, lineY - full + bad, bar * 0.78, full - bad, quiet ? mute : r.kind === 'focus' ? cl[3] : cl[1], 0.72);
        target(r.kind, left, y, bar, height * 0.71, 'event', r.id);
      });
      const unknown = model ? model.total - model.available - model.unavailable : 0;
      const detail = unknown
        ? model!.unavailable + ' 项不可用 · ' + unknown + ' 项未核实'
        : model
          ? model.unavailable +
            ' 项不可用 · ' +
            (model.defaultAvailable == null ? '默认项待核实' : model.defaultAvailable ? '默认项可用' : '默认项不可用')
          : '等待核对目录';
      label(detail, x, y + height * 0.883, fs * 0.88, ink, 550, 'left', false, 1, inner * 0.79);
      label(readings.length + ' 次', x + inner, y + height * 0.883, fs * 0.84, mute, 510, 'right', true);
    } else {
      const next = s.next;
      const due = next && !quiet;
      const time = due
        ? remaining <= 0
          ? '读取中'
          : pad(Math.floor(remaining / 60)) + ':' + pad(remaining % 60)
        : '—';
      const legend = due
        ? { focus: '专项复查', confirm: '第二次盘查', retry: '重新采集', sweep: '全量盘查' }[next.kind]
        : '等待检查';
      label(time, x, y + height * 0.369, fs * 2.35, ink, 650, 'left', true, 1, inner * 0.625);
      label(
        legend + (j ? ' · 已复查 ' + j.readings + ' 次' : ''),
        x,
        y + height * 0.847,
        fs * 0.87,
        mute,
        550,
        'left',
        false,
        1,
        inner * 0.75,
      );
      const radius = Math.min(height * 0.339, inner * 0.105),
        cx = x + inner - radius - 7,
        cy = y + height * 0.49;
      const reached = [
        i?.detectedAt,
        i?.alertedAt,
        j?.startedAt,
        s.focus?.recovery?.startedAt,
        s.focus?.recovery?.markers,
        j?.verifiedAt,
      ];
      for (let k = 0; k < 48; k++) {
        const angle = (T * k) / 48 - PI / 2,
          num = Math.floor(k / 8);
        const dx = Math.cos(angle),
          dy = Math.sin(angle);
        line(
          cx + dx * radius * 0.73,
          cy + dy * radius * 0.73,
          cx + dx * radius,
          cy + dy * radius,
          quiet ? mute : cl[[1, 4, 5, 5, 3, 3][num]],
          reached[num] && !quiet ? 1 : 0.14,
          2.2,
        );
      }
      circ(cx, cy, radius * 0.67, bg);
      mark(active, cx, cy, radius * 0.48, accent, wave * 0.26);
    }
  }
  // 页脚波形按最近信号分组。没有采样时不插值补齐。
  const y = h - foot * 0.49;
  line(m, h - foot, w - m, h - foot, ink, 0.91, 1.12);
  const z = phone ? 16 : desk ? 12.8 : 13.6;
  label('风起于青萍之末，浪成于微澜之间', m, y, z, ink, 570);
  const right = logs
    ? '探活 ' + logs.polls + ' 次   /   业务请求 ' + logs.requests + ' 次   /   近 ' + logs.minutes / 60 + ' 小时'
    : '等待日志窗口';
  label(right, w - m, y, z, mute, 510, 'right', true, 1, gw * 0.45);
  if (!phone) {
    const step = (gw * (desk ? 0.31 : 0.23)) / 48;
    for (let k = 0; k < 48; k++) {
      const route = events[k] ? routeFor(events[k]) : [];
      const x = w * (desk ? 0.5 : 0.465) + (k - 24) * step;
      const d = route.length ? 3 + 2 * route.length : 1;
      line(
        x,
        y - d,
        x,
        y + d,
        route.length && !quiet ? cl[route.at(-1)!] : mute,
        route.length ? 0.84 : 0.24,
        step * 0.55,
      );
    }
  }
}
