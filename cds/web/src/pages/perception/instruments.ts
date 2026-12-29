import type { ReadingFrame, Playback, Replay } from './story';
import type { Paint } from './ink';
import type { Drawing } from './replayNetwork';
import { channels, stageTimes, fmt, clamp, time, duration, pad, shortTime, lead } from './story';
import { T, PI } from './ink';
import { pathMeter, channelStrip, activityMeter } from './meters';
function link(
  P: Paint,
  model: Replay,
  state: ReadingFrame,
  ui: Playback,
  x: number,
  y: number,
  w: number,
  h: number,
  fs: number,
) {
  const stage = state.stage,
    final = state.ran && stage >= 8;
  let one = state.focus >= 0 ? state.focus : Math.floor((ui.wave * 2) % 6);
  let two =
    state.stage > 0 && state.stage <= 7 && model.sequence[state.stage] !== one
      ? model.sequence[stage]
      : one === 5
        ? 4
        : one + 1;
  if (one === 5 || (final && state.focus === -1)) {
    one = 4;
    two = 5;
  }
  pathMeter(P, channels, one, two, ui.wave, state.inGap, x, y, w, h, fs);
}
function memory(P: Paint, model: Replay, state: ReadingFrame, x: number, y: number, w: number, h: number) {
  const { c, cl, mute, line, rect, ink } = P;
  const { samples, max } = model;
  const xx = (at: number) => x + (w * (at - samples[0].at)) / (samples[samples.length - 1].at - samples[0].at);
  const colWidth = clamp((w / (samples.length + 1)) * 0.76, 1.02, 7);
  const y1 = y + h * 0.92;
  line(x - 2, y1, x + w + 1, y1, mute, 0.3, 0.92);
  for (let i = 0; i < samples.length; i++) {
    const a = samples[i],
      on = state.intro || state.idx >= i,
      px = xx(a.at);
    const prev = samples[i - 1];
    if (prev && a.at - prev.at > 20000) {
      const u = xx(prev.at);
      rect(u + colWidth * 0.5, y + 3, px - u - colWidth, h * 0.89, mute, 0.08);
      c.save();
      c.beginPath();
      c.rect(u + 1, y + 3, px - u - 2, h * 0.88);
      c.clip();
      for (let s = u - 2; s < px + h; s += 5) line(s, y + 3, s - h * 0.33, y1, mute, 0.25, 0.91);
      c.restore();
    }
    const val = a.free;
    const yy = y1 - (h * 0.81 * (val || 0)) / max;
    const col = val === null ? mute : a.need && val === 0 ? cl[4] : !a.need ? cl[3] : a.total >= 17 ? cl[1] : cl[2];
    if (val === null) {
      line(px, y1 - 2, px, y + 5, mute, 0.6, 0.9);
      continue;
    }
    rect(px - 0.5 * colWidth, yy - 1, colWidth, Math.max(2.3, y1 - yy) + 1, col, on ? 0.85 : 0.17);
    if (a.need !== null) {
      const by = y1 - (h * 0.81 * a.need) / max;
      line(px - colWidth * 0.62, by, px + colWidth * 0.62, by, cl[4], on ? 0.93 : 0.25, 1.56);
    }
  }
  if (!state.intro && state.idx >= 0) {
    const current = xx(state.inGap ? state.now : state.reading.at);
    line(current, y - 1, current, y1 + 2, ink, 0.86, 1.14);
    P.circ(current, y1, 2.83, ink);
  }
  P.target('沿采样时间轴核对内存读数', x - 4, y - 7, w + 8, h + 14, 'samples');
}
function round(P: Paint, model: Replay, state: ReadingFrame, ui: Playback, x: number, y: number, w: number, h: number) {
  const { cl, ink, mark, line, rect, label } = P;
  const { deployment } = model;
  const n = state.intro ? 1 : clamp((state.now - deployment.since) / (deployment.ended - deployment.since));
  const percentage = state.intro
    ? shortTime(deployment.ended - deployment.since)
    : shortTime(Math.max(0, state.now - deployment.since));
  const q = state.end ? 5 : state.focus === -1 ? 0 : state.focus;
  const radical = Math.min(h * 0.32, w * 0.12),
    x0 = x + w - radical * 1.02,
    y0 = y + h * 0.405;
  label(percentage, x - 2, y + h * 0.413, Math.min(h * 0.49, w * 0.178), ink, 650, 'left', true, 0.99, w * 0.641);
  for (let i = 0; i < 54; i++) {
    const a = (T * i) / 54 - PI / 2,
      j = Math.floor(i / 9),
      act = i / 54 < n;
    const r1 = radical * (0.7 + 0.03 * Math.sin(ui.wave * 4 + i / 4));
    line(
      x0 + Math.cos(a) * r1,
      y0 + Math.sin(a) * r1,
      x0 + Math.cos(a) * radical,
      y0 + Math.sin(a) * radical,
      cl[j],
      act || state.intro ? 0.92 : 0.18,
      1.83,
    );
  }
  mark(q, x0, y0, radical * 0.47, cl[q], ui.wave * 0.31);
  for (let i = 0; i < 8; i++) {
    const u = x + (w * i) / 8,
      sz = w / 8 - 2,
      col = cl[model.sequence[i]];
    rect(u, y + h * 0.85, sz, 5.3, col, state.intro ? 0.85 : 0.17);
    if (!state.intro)
      rect(
        u,
        y + h * 0.85,
        sz * clamp((state.t - stageTimes[i + 1]) / (stageTimes[i + 2] - stageTimes[i + 1])),
        5.3,
        col,
      );
  }
  P.target('定位到另一段回放', x - 4, y + h * 0.69, w + 8, h * 0.38, 'scrub');
}
export function instruments(P: Paint, model: Replay, state: ReadingFrame, ui: Playback, draw: Drawing) {
  const { L, cl, ink, text, mute, hair, line, rect, circ, label, target } = P;
  const { w, h, pad: m, gw, phone, desk, tableY, tables, foot } = L;
  const { idx, reading, stage, signal, intro, ran, alert, pre, inGap, passage } = state,
    { deployment, samples, totals, cumulative, facts, id } = model;
  const n = state.intro ? facts.length : signal;
  const counts = cumulative[n],
    tone = draw.activeIndex;
  channelStrip(
    P,
    channels,
    counts.map((count, i) => (intro ? 1 : count / totals[i])),
    tone,
    ui.hot,
    ui.wave,
    inGap,
  );
  const columns = phone ? 2 : 3;
  const rw = gw / columns,
    rh = tables / (phone ? 3 : 2);
  const fs = phone ? 17.4 : desk ? Math.min(14.66, rh * 0.123) : 16;
  const labels = ['信号日志', '触手活动', '关联路径', '本单证据', '启动预算', '部署用时'];
  const rightText = [
    n + ' / ' + facts.length,
    '',
    state.inGap ? '待复核' : state.intro ? '全景' : ui.pin !== null ? '采样定位' : pad(Math.min(8, stage)) + ' / 08',
    state.intro ? '按同单匹配' : alert,
    state.intro ? 'MB' : inGap || !reading || reading.free == null ? '—' : fmt(reading.free) + ' MB',
    state.intro ? '累计时长' : state.ran ? '原单结束' : state.t < duration ? '进行中' : '结束',
  ];
  if (tables) line(m, tableY, w - m, tableY, ink, 0.94, 1.28);
  for (let i = 0; tables && i < labels.length; i++) {
    const col = i % columns,
      row = Math.floor(i / columns),
      xx = m + col * rw,
      yy = tableY + rh * row;
    if (col) line(xx, yy, xx, yy + rh, hair, 0.96, 1);
    if (row) line(xx, yy, xx + rw, yy, hair, 0.93, 0.95);
    let x = xx + (col === 0 ? 3 : 16),
      y = yy + rh * 0.255;
    const inner = rw - (col === 0 ? 3 : 16) - (col === columns - 1 ? 3 : 16),
      height = rh * 0.689;
    const yy1 = yy + rh * 0.14;
    label(pad(i + 1), x, yy1, fs * 0.838, mute, 550, 'left', true);
    label(labels[i], x + fs * 1.68, yy1, fs, ink, 690);
    const face = i === 3 && state.ran ? (id === 1 ? text[3] : text[4]) : i === 4 ? text[1] : text[tone];
    label(rightText[i], x + inner - 2, yy1, fs * 0.92, face, 610, 'right', true, 1, inner * 0.47);
    if (i === 0) {
      const rows = 5;
      const lh = height / rows;
      for (let j = 0; j < rows; j++) {
        const f = facts[n - 1 - j];
        if (!f) break;
        let ypos = y + (j + 0.43) * lh;
        let color = text[f.ch];
        if (!j) rect(x - 2, ypos - lh * 0.5, inner + 4, lh, cl[f.ch], 0.089);
        label(time(f.at), x, ypos, fs * 0.856, j ? mute : color, 500, 'left', true);
        label(f.key, x + inner * 0.313, ypos, fs * 0.873, ink, j ? 480 : 700, 'left', true, 1, inner * 0.419);
        label(
          f.value,
          x + inner - 1,
          ypos,
          fs * 0.829,
          j ? mute : color,
          j ? 500 : 675,
          'right',
          true,
          1,
          inner * 0.255,
        );
        target('查看第 ' + (f.index + 1) + ' 个信号', x, ypos - lh * 0.5, inner, lh, 'fact', f.index);
      }
      if (!n) label('等待第一条信号', x, y + height * 0.4, fs, mute);
    } else if (i === 1) {
      activityMeter(P, channels, counts, Math.max(...totals), tone, x, y, inner, height, fs);
    } else if (i === 2) link(P, model, state, ui, x, y, inner, height, fs);
    else if (i === 3) {
      const items = intro
        ? [
            ['采样区间', time(samples[0].at) + ' – ' + time(samples[samples.length - 1].at)],
            ['监测对象', 'MAP 测试部署'],
            ['数据来源', 'CDS 启动队列'],
          ]
        : ran
          ? deployment.mode === 'timeout'
            ? [
                ['确认受阻', time(deployment.confirmedAt, true)],
                ['整单失败', time(deployment.ended, true)],
                ['发现提前量', lead(deployment.ended - deployment.confirmedAt, true)],
              ]
            : deployment.mode === 'resume'
              ? [
                  ['写入预警', time(deployment.warned, true)],
                  ['原单完成', time(deployment.ended, true)],
                  ['额外重试', '0 次'],
                ]
              : [
                  ['内存等待', '已解除'],
                  ['失败原因', '镜像未确认'],
                  ['内存重试', '不适用'],
                ]
          : inGap
            ? [
                ['上次记录', time(reading.at, true)],
                ['下次记录', time(samples[idx + 1].at, true)],
                ['期间状态', '未知'],
              ]
            : deployment.mode === 'resume' && idx >= 41
              ? [
                  ['在队服务', '0 项'],
                  ['内存读数', reading.free === null ? '缺测' : fmt(reading.free) + ' MB'],
                  ['复核状态', state.now >= deployment.closed ? '已关闭预警' : idx === 42 ? '重新计次' : '等待确认'],
                ]
              : id === 2 && state.error
                ? [
                    ['镜像核验', '未通过'],
                    ['等待服务', reading.n + ' 项'],
                    ['部署结果', '等待回执'],
                  ]
                : pre && deployment.mode === 'timeout'
                  ? [
                      ['预告上限', time(deployment.deadline, true)],
                      ['首条错误', state.error ? time(deployment.firstErrorAt, true) : '等待回执'],
                      ['时间偏差', state.error ? deployment.firstErrorAt - deployment.deadline + ' ms' : '待核对'],
                    ]
                  : [
                      ['本单等待', (reading?.n || 0) + ' 项'],
                      ['其他部署', (reading?.other || 0) + ' 项'],
                      ['入队至确认', state.checked ? passage + ' 秒' : '待复核'],
                    ];
      for (let j = 0; j < 3; j++) {
        let y2 = y + (0.126 + j * 0.256) * height;
        label(items[j][0], x, y2, fs * 0.874, mute, 520);
        label(items[j][1], x + inner * 0.354, y2, fs * 0.89, j === 2 ? face : ink, 635, 'left', true, 1, inner * 0.636);
      }
      const yp = y + 0.944 * height;
      line(x + 7, yp, x + inner - 8, yp, hair, 0.99, 1.55);
      for (let k = 1; k <= 8; k++) {
        let xp = x + 7 + ((inner - 15) * (k - 1)) / 7;
        if (k === stage) circ(xp, yp, 6.4, cl[tone], 0.89, 1.2);
        circ(xp, yp, 3.66, intro || k <= stage ? cl[model.sequence[k - 1]] : hair);
      }
      target('逐步查看本单证据', x, y + height * 0.72, inner, height * 0.43, 'step');
    } else if (i === 4) memory(P, model, state, x, y, inner, height);
    else round(P, model, state, ui, x, y, inner, height);
  }
  const y = h - foot;
  line(m, y, w - m, y, ink, 1, 1.22);
  const fs1 = desk ? 13.2 : phone ? 16.5 : 15.3;
  const cy = y + foot * 0.5,
    a = m + gw * (phone ? 0.38 : 0.352),
    v = gw * (phone ? 0.32 : 0.31);
  label('风起于青萍之末', m, cy, fs1, ink, 650);
  label('浪成于微澜之间', m + fs1 * 7.6, cy, fs1, mute, 500);
  for (let i = 0; i < 96; i++) {
    const j = Math.floor((i / 96) * samples.length),
      sample = samples[j],
      x = a + (v * i) / 96;
    const spike = (sample.free == null ? 0.2 : 1 - sample.free / model.max) * 0.6 + 0.24;
    const height = spike * foot * 0.328 * (1 + Math.sin(j * 3 + ui.wave * 3) * 0.4);
    rect(
      x,
      cy - height,
      Math.max(1, v / 96 - 1.77),
      height * 2,
      state.inGap ? mute : cl[tone],
      intro || i / 96 <= state.t / duration ? 0.86 : 0.18,
    );
  }
  target('拖动回放进度', a, y, v, foot, 'scrub');
  label(phone ? '采样  /  只读回放' : '真实采样  /  只读回放', w - m, cy, fs1, mute, 505, 'right', true);
}
