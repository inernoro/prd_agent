import { curve, path, clamp, type Paint } from './ink';

export function pathMeter(
  P: Paint,
  channels: string[],
  one: number,
  two: number,
  wave: number,
  silent: boolean,
  x: number,
  y: number,
  w: number,
  h: number,
  fs: number,
) {
  const { cl, ink, active, circ, mark, c, label } = P;
  const a = [x + w * 0.14, y + h * 0.38],
    q = [x + w * 0.86, y + h * 0.38];
  const col = cl[one],
    finish = cl[two],
    r = Math.min(h * 0.215, w * 0.073);
  for (let i = -3; i < 4; i++) {
    const u = [a[0] + w * 0.285, a[1] + i * h * 0.103],
      v = [q[0] - w * 0.25, q[1] - i * h * 0.068];
    curve(c, a, q, u, v, i < 0 ? col : finish, 0.43, 0.86);
    if (!silent)
      for (let k = 0; k < 4; k++) {
        const pos = (wave * (0.29 + 0.013 * i) + i * 0.163 + k * 0.25 + 1) % 1;
        if (pos < 0.08 || pos > 0.93) continue;
        const pt = path(c, a, q, u, v, pos);
        circ(pt[0], pt[1], fs * 0.125, pos > 0.53 ? finish : col, 0.9);
      }
  }
  for (let j = 0; j < 2; j++) {
    const p = j ? q : a,
      n = j ? two : one;
    circ(p[0], p[1], r, cl[n], 0.95, 1.7);
    mark(n, p[0], p[1], r * 0.62, active[n], wave * 0.32);
    label(channels[n], p[0], y + h * 0.84, fs * 0.93, ink, 600, 'center');
  }
}

export function channelStrip(
  P: Paint,
  channels: string[],
  fractions: number[],
  tone: number,
  hot: number,
  wave: number,
  inGap: boolean,
  traced?: boolean[],
) {
  const { L, cl, ink, text, mute, hair, line, rect, label, mark, target } = P;
  const { pad: m, w, gw, phone, desk, tabs, tabsY } = L;
  const cells = phone ? 3 : 6,
    tw = gw / cells,
    th = phone ? tabs * 0.5 : tabs;
  line(m, tabsY, w - m, tabsY, ink, 0.94, 1.18);
  for (let i = 0; i < 6; i++) {
    const x = m + (i % cells) * tw,
      y = tabsY + Math.floor(i / cells) * th;
    const sel = i === tone,
      hover = hot === i;
    const tx = phone ? 23 : desk ? 17.4 : 19.6;
    const shade = inGap || traced?.[i] === false ? mute : cl[i];
    if (sel || hover) {
      rect(x, y, tw, th, shade, sel ? 0.088 : 0.042);
      rect(x, y - 1, tw, 3, shade, 0.96);
    }
    if (i % cells !== 0) line(x, y + 5, x, y + th - 5, hair, 0.8, 0.94);
    const L1 = (tw - tx * (channels[i].length + 1.5)) * 0.5;
    mark(i, x + L1 + tx * 0.55, y + 0.426 * th, tx * 0.52, shade, sel ? wave * 0.55 : 0);
    label(
      channels[i],
      x + L1 + tx * 1.48,
      y + 0.425 * th,
      tx,
      sel && traced?.[i] !== false ? text[i] : ink,
      sel ? 720 : 575,
    );
    const width = (tw * 0.84) / 6;
    for (let j = 0; j < 6; j++) {
      const f = clamp(6 * fractions[i] - j);
      rect(x + tw * 0.08 + width * j, y + th * 0.812, width - 3, 3.25, shade, 0.16);
      rect(x + tw * 0.08 + width * j, y + th * 0.812, (width - 3) * f, 3.25, shade, 0.96);
    }
    target('查看' + channels[i], x, y, tw, th, 'tab', i);
  }
}
export function activityMeter(
  P: Paint,
  channels: string[],
  counts: number[],
  limit: number,
  tone: number,
  x: number,
  y: number,
  inner: number,
  height: number,
  fs: number,
) {
  const { cl, ink, mute, rect, label } = P;
  for (let j = 0; j < 6; j++) {
    const height1 = height / 6,
      yy2 = y + (j + 0.415) * height1;
    const barX = x + inner * 0.275,
      barW = inner * 0.565;
    label(channels[j], x, yy2, fs * 0.804, j === tone ? ink : mute, j === tone ? 650 : 500);
    let value = counts[j] / limit;
    const denom = 34;
    for (let k = 0; k < denom; k++) {
      const start = barX + (k * barW) / denom;
      rect(start, yy2 - height1 * 0.284, barW / denom - 1.03, height1 * 0.557, cl[j], 0.102);
      const grow = clamp(value * denom - k);
      if (grow)
        rect(start, yy2 - height1 * 0.284, Math.max(0.84, (barW / denom - 1.03) * grow), height1 * 0.557, cl[j], 0.87);
    }
    label(String(counts[j]).padStart(2, '0'), x + inner, yy2, fs * 0.83, ink, 600, 'right', true);
  }
}
export function fieldCaption(
  P: Paint,
  {
    title,
    badge,
    sub,
    note,
    hi,
    inGap,
    shift,
    cam,
    canReset,
  }: {
    title: string;
    badge: string;
    sub: string;
    note: string;
    hi: number;
    inGap: boolean;
    shift: number;
    cam: { az: number; scale: number };
    canReset: boolean;
  },
) {
  const { c, L, rect, label, ink, bg, mute, text, active, measure } = P;
  const { pad: m, top, w, gw, phone, desk } = L;
  const bar = inGap ? mute : active[hi],
    cap = inGap ? mute : text[hi];
  const z = desk ? 0.89 : phone ? 1.03 : 1;
  const x = m + 2,
    y = top + 26 * z,
    body = note ? 130 * z : 100 * z;
  const fs = (title.length > 7 ? 35 : 42) * z,
    ss = (phone ? 18.5 : 17) * z;
  const field = Math.max(
    measure(title, fs, 680),
    measure(badge, 15 * z, 600, true),
    measure(sub, ss, 500),
    measure(note, 16 * z, 630, true) + 22 * z,
  );
  const width = field + 32 * z,
    safe = Math.min(gw * 0.7, width + 48);
  const fade = c.createLinearGradient(x, y, x + safe, y);
  fade.addColorStop(0, bg);
  fade.addColorStop(0.84, bg + 'f3');
  fade.addColorStop(1, bg + '00');
  rect(x - 1, y - 5, safe, body + 7, fade, 0.98);
  rect(x, y, 3.6 * z, body, bar);
  label(badge, x + 15 * z, y + 12 * z, 15 * z, cap, 680, 'left', true);
  label(title, x + 14 * z + shift, y + 52 * z, fs, ink, 705);
  label(sub, x + 15 * z, y + 87 * z, ss, mute, 510);
  if (note) {
    const a = 16.1 * z;
    const wid = measure(note, a, 620, true) + 24 * z;
    rect(x, y + 102 * z, wid, 29 * z, bar);
    label(note, x + 11 * z, y + 116 * z, a, P.reverse, 620, 'left', true);
  }
  const az = (cam.az * 180) / Math.PI;
  const f = desk ? 12.5 : phone ? 15.7 : 14.2;
  const ax = w - m - 9,
    ay = top + 32 * z;
  const info = cam.scale.toFixed(2) + '×';
  label('ZOOM  ' + info, ax, ay, f, mute, 510, 'right', true, 0.92);
  label('AZ ' + (az >= 0 ? '+' : '') + az.toFixed(1) + '°', ax, ay + 20 * z, f, mute, 510, 'right', true, 0.92);
  if (canReset) {
    rect(ax - 118, ay + 39 * z, 119, 31 * z, bg, 0.92);
    label('回到全景 ↗', ax, ay + 54 * z, 15 * z, ink, 620, 'right');
    P.target('回到全景', ax - 125, ay + 31 * z, 134, 43 * z, 'reset');
  }
}
