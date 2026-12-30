import { fieldCaption } from './meters';
import type { ReadingFrame, Playback, Replay } from './story';
import type { Paint } from './ink';
import type { Drawing } from './replayNetwork';
import { PI } from './ink';
import { time, clamp, pad, ease, duration, stageTimes, fmt } from './story';
export function header(P: Paint, model: Replay, state: ReadingFrame, ui: Playback, draw: Drawing) {
  const { c, L, rect, line, circ, label, ink, mute, bg, hair, measure, cl, text, target } = P;
  const { t } = state,
    { facts, samples, deployment } = model,
    { pad: m, w, top, desk, phone } = L;
  const tone = state.inGap ? mute : cl[draw.activeIndex],
    col = state.inGap ? mute : text[draw.activeIndex];
  const h = top * 0.665,
    cy = h * 0.52,
    z = phone ? 0.98 : desk ? 0.84 : 1;
  // Three sensing points and one incoming signal, deliberately separate from the CDS brand.
  const x = m + 22 * z;
  const a = [
    [-17, 3],
    [8, -16],
    [16, 16],
  ];
  for (let j = 0; j < 3; j++) {
    const [dx, dy] = a[j],
      [bx, by] = a[(j + 1) % 3];
    line(x + dx * z, cy + dy * z, x + bx * z, cy + by * z, ink, 1, 4.1 * z);
  }
  a.forEach(([u, v]) => circ(x + u * z, cy + v * z, 5.7 * z, ink));
  circ(x + 3 * z, cy + z, 7 * z, bg);
  circ(x + 3 * z, cy + z, 5.5 * z, tone);
  circ(x + 3 * z, cy + z, 1.86 * z, bg);
  const brand = phone ? 35 : desk ? 34 : 40;
  label('感知系统', m + 59 * z, cy - 1, brand, ink, 760);
  let xx = m + 62 * z + brand * 4 + 24 * z;
  if (!phone) {
    label('Perception', xx, cy + 2, desk ? 22 : 23, ink, 570, 'left', false);
    xx += desk ? 161 : 160;
  }
  const sz = phone ? 17.5 : desk ? 15 : 16.2;
  const tag = t >= duration ? '回放完毕' : ui.paused ? '已暂停' : state.intro ? '全景回放' : '记录回放';
  circ(xx, cy + 1, 4.4 * z, ui.paused && t < duration ? mute : tone);
  label(tag, xx + 13, cy, sz, ink, 550);
  const actionSize = phone ? 64 : desk ? 41 : 48;
  const clockX = w - m - actionSize * 2 - 20;
  const tail = clockX - (phone ? 144 : desk ? 150 : 143);
  if (!phone) {
    const pair = fmt(facts.length) + ' 节点   /   ' + samples.length + ' 次采样';
    label(pair, (xx + 96 + tail - 7) * 0.5, cy, sz - 0.72, mute, 500, 'center', true, 1, tail - xx - 118);
  }
  line(tail + 3, h * 0.22, tail + 3, h * 0.82, hair, 0.88, 1);
  const title = state.intro ? 'MAP  /  ' + pad(model.id + 1) : time(state.now);
  label(title, tail + 17, cy - 7, phone ? 20 : desk ? 18 : 19, ink, 700, 'left', true);
  label(
    new Date(deployment.since + 28800000).toISOString().slice(0, 10).replaceAll('-', '.'),
    tail + 17,
    cy + 12,
    phone ? 13.5 : desk ? 11.5 : 12,
    mute,
    450,
    'left',
    true,
  );
  const px = w - m - actionSize * 1.48,
    py = cy;
  if (t >= duration) {
    c.beginPath();
    c.arc(px, py, 10 * z, -PI * 0.6, PI * 1.14);
    c.strokeStyle = ink;
    c.lineWidth = 2.5 * z;
    c.globalAlpha = 1;
    c.stroke();
    line(px - 11 * z, cy + 2 * z, px - 11 * z, cy - 6 * z, ink, 1, 2.2 * z);
    line(px - 11 * z, cy - 6 * z, px - 4 * z, cy - 5 * z, ink, 1, 2.2 * z);
  } else if (ui.paused) {
    c.beginPath();
    c.moveTo(px - 7 * z, cy - 11 * z);
    c.lineTo(px + 11 * z, cy);
    c.lineTo(px - 7 * z, cy + 11 * z);
    c.closePath();
    c.fillStyle = ink;
    c.globalAlpha = 1;
    c.fill();
  } else {
    rect(px - 8.8 * z, cy - 10.5 * z, 5.9 * z, 21 * z);
    rect(px + 2.6 * z, cy - 10.5 * z, 5.9 * z, 21 * z);
  }
  const ax = w - m - actionSize * 0.48;
  for (let i = 0; i < 7; i++) {
    const h0 = (0.37 + Math.abs(Math.cos(i * 0.91 + ui.wave * 4)) * 0.63) * 15 * z;
    rect(ax + (i - 3) * 4.36 * z - 1, cy - h0, 2.47 * z, 2 * h0, ink);
  }
  target(
    t === duration ? '重新播放' : ui.paused ? '继续播放' : '暂停回放',
    px - actionSize * 0.5,
    cy - actionSize * 0.54,
    actionSize,
    actionSize * 1.08,
    'toggle',
  );
  target('切换记录、速度和全屏', ax - actionSize * 0.5, cy - actionSize * 0.54, actionSize, actionSize * 1.08, 'menu');
  line(m, h, w - m, h, ink, 0.96, 1.45);
  const y = (h + top) / 2;
  const wd = measure('MAP 测试部署', sz + 1, 680, true);
  label('›', m + 1, y - 1, sz + 10, ink, 710, 'left', true);
  label('MAP 测试部署', m + 28, y - 1, sz + 1, ink, 680, 'left', true);
  label('/', m + wd + 42, y - 1, sz, mute, 430, 'left', true);
  label(time(deployment.since), m + wd + 65, y - 1, sz + 1, ink, 610, 'left', true);
  const cx = m + wd + 65 + 5 * (sz + 1) + 14;
  line(cx - 5, y - 2, cx, y + 3, ink, 1, 1.6);
  line(cx, y + 3, cx + 5, y - 2, ink, 1, 1.6);
  target('选择另一笔部署记录', m, h, cx + 15 - m, top - h, 'menu');
  label(state.right, w - m, y - 1, sz, col, 650, 'right', true, 1, w - m - cx - 17);
  line(m, top, w - m, top, hair, 1, 1.32);
}
export function caption(P: Paint, model: Replay, state: ReadingFrame, ui: Playback, draw: Drawing) {
  const { L, rect, line, mute, cl } = P;
  const { pad: m, top, gw, gh } = L;
  const { t, stage, title, badge, sub, note, focus, inGap } = state;
  const shift = ui.reduce ? 0 : 6 * (1 - ease((t - stageTimes[stage]) / 0.35));
  const hi = focus >= 0 ? focus : state.accent;
  fieldCaption(P, {
    title,
    badge,
    sub,
    note,
    hi,
    inGap,
    shift,
    cam: draw.cam,
    canReset: ui.pin !== null || ui.zoom !== 1 || !!ui.shift[0] || !!ui.shift[1],
  });
  // Sampled memory and service counts drive the two perimeter strips.
  const { samples, max, deployment } = model;
  const N = 237;
  for (let j = 0; j < N; j++) {
    const x = m + (j * gw) / (N - 1),
      a = j / (N - 1),
      k = Math.min(samples.length - 1, Math.floor(a * samples.length)),
      row = samples[k],
      now = state.now;
    let amount = row.free == null ? 0 : row.free / max;
    let known = state.wide || row.at <= now;
    const color = state.inGap ? mute : cl[j % 6 === 1 ? 3 : draw.activeIndex];
    const lo = known ? 0.4 : 0.19;
    const bump = 0.36 + 0.64 * Math.abs(Math.sin(j * 0.42 + ui.wave * 3));
    const ph = known && !ui.reduce ? bump : 0.48;
    const v = 1.2 + (j % 5 === 0 ? 4 : 1);
    const h1 = v + amount * 9 * ph,
      h2 = v + row.n * 1.99 * ph;
    line(x, top, x, top + h1, color, lo, 1.06);
    line(x, top + gh, x, top + gh - h2, color, lo, 1.12);
  }
  const x0 = clamp((state.now - deployment.since) / (deployment.ended - deployment.since)) * gw + m;
  if (!state.intro)
    for (const q of [top, top + gh - 2])
      rect(clamp(x0 - 12, m, m + gw - 24), q, 24, 2.5, inGap ? mute : cl[draw.activeIndex]);
}
