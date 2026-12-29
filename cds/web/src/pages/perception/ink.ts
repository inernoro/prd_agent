export const clamp = (x: number, a = 0, b = 1) => Math.max(a, Math.min(b, x));
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const ease = (t: number) => clamp(t) ** 2 * (3 - 2 * clamp(t));
export const PI = Math.PI,
  T = PI * 2;
export const SANS = '"Inter Variable","PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif';
export const MONO =
  '"JetBrains Mono Variable","SFMono-Regular","Consolas","Noto Sans Mono","Noto Sans CJK SC",monospace';

export type TargetKind =
  | 'menu'
  | 'toggle'
  | 'reset'
  | 'event'
  | 'source'
  | 'fact'
  | 'port'
  | 'tab'
  | 'hub'
  | 'samples'
  | 'step'
  | 'scrub';
export type Target = {
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  kind: TargetKind;
  value?: number | [number, number];
};
export type Paint = ReturnType<typeof paint>;
export type Layout = ReturnType<typeof layout>;
export type Palette = ReturnType<typeof readPalette>;

export function readPalette(node: HTMLElement) {
  const styles = getComputedStyle(node);
  // Gradient stops append alpha to these tokens. Expand shorthand from CSS minifiers first.
  const token = (key: string) =>
    styles
      .getPropertyValue('--signal-' + key)
      .trim()
      .replace(/^#([\da-f])([\da-f])([\da-f])$/i, '#$1$1$2$2$3$3');
  const family = (key: string) => Array.from({ length: 6 }, (_, i) => token(key + i));
  return {
    bg: token('bg'),
    ink: token('ink'),
    mute: token('mute'),
    hair: token('hair'),
    medium: token('medium'),
    reverse: token('reverse'),
    cl: family('cl'),
    text: family('text'),
    active: family('active'),
  };
}
export function layout(W: number, H: number, externalHeader = false) {
  const ratio = W / H,
    phone = ratio < 0.68,
    desk = ratio > 1.2,
    compact = ratio > 1.9;
  // 矮横屏优先给信号图、六个入口和时间轴留出可操作的高度。
  // 采样详情仍可通过节点打开，避免把六块辅助仪表缩成几像素的小字。
  const short = H < 500 && ratio > 1.35;
  const w = short
      ? Math.max(1050, ratio * 450)
      : phone
        ? 740
        : desk
          ? Math.max(1500, ratio * 840)
          : Math.max(1080, ratio * 1100),
    h = w / ratio;
  const pad = phone ? 17 : desk ? 24 : 26;
  const top = externalHeader ? 0 : phone ? 124 : desk ? 86 : 112;
  const foot = phone ? 59 : desk ? 33 : 44;
  const tabs = phone ? 146 : desk ? 58 : 76;
  const tables = short
    ? 0
    : phone
      ? Math.min(h * 0.345, 585)
      : desk
        ? compact
          ? 198
          : Math.min(h * 0.26, 264)
        : Math.min(h * 0.24, 313);
  const gh = h - top - foot - tables - tabs,
    gw = w - 2 * pad;
  return { w, h, pad, top, gh, gw, foot, tables, tabs, desk, phone, compact, tabsY: top + gh, tableY: top + gh + tabs };
}
export function paint(ctx: CanvasRenderingContext2D, L: Layout, dark: boolean, palette: Palette) {
  const { ink } = palette;
  const c = ctx;
  const targets: Target[] = [];
  function font(sz: number, weight = 500, mono = false) {
    c.font = weight + ' ' + sz + 'px ' + (mono ? MONO : SANS);
  }
  function rect(x: number, y: number, w: number, h: number, color: string | CanvasGradient = ink, a = 1) {
    if (!a) return;
    c.fillStyle = color;
    c.globalAlpha = a;
    c.fillRect(x, y, w, h);
  }
  function line(x: number, y: number, v: number, u: number, color = ink, a = 1, sw = 1) {
    if (!a) return;
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(v, u);
    c.strokeStyle = color;
    c.globalAlpha = a;
    c.lineWidth = sw;
    c.stroke();
  }
  function circ(x: number, y: number, r: number, color = ink, a = 1, sw = 0) {
    if (!(a > 0 && r > 0)) return;
    c.beginPath();
    c.arc(x, y, r, 0, T);
    c.globalAlpha = a;
    if (sw === 0) {
      c.fillStyle = color;
      c.fill();
    } else {
      c.lineWidth = sw;
      c.strokeStyle = color;
      c.stroke();
    }
  }
  function label(
    str: string,
    x: number,
    y: number,
    sz = 16,
    color = ink,
    weight = 500,
    align: CanvasTextAlign = 'left',
    mono = false,
    a = 1,
    limit = 0,
  ) {
    if (!str || !a) return;
    c.globalAlpha = a;
    c.fillStyle = color;
    c.textAlign = align;
    c.textBaseline = 'middle';
    font(sz, weight, mono);
    if (limit) c.fillText(str, x, y, limit);
    else c.fillText(str, x, y);
  }
  function measure(str: string, sz = 16, weight = 500, mono = false) {
    font(sz, weight, mono);
    return c.measureText(str).width;
  }
  function halo(x: number, y: number, r: number, color: string, alpha: number) {
    if (!alpha || r < 0.1) return;
    const g = c.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, color);
    g.addColorStop(1, color + '00');
    rect(x - r, y - r, r * 2, r * 2, g, alpha);
  }
  function mark(i: number, x: number, y: number, r: number, col: string, rot = 0, a = 1) {
    c.save();
    c.globalAlpha = a;
    c.translate(x, y);
    c.rotate(rot);
    c.fillStyle = col;
    c.strokeStyle = col;
    c.lineCap = 'round';
    c.lineWidth = r * 0.154;
    function poly(m: number, r: number, o = 0, fill = false) {
      c.beginPath();
      for (let j = 0; j < m; j++) {
        let v = (j * T) / m + o;
        c.lineTo(r * Math.cos(v), r * Math.sin(v));
      }
      c.closePath();
      fill ? c.fill() : c.stroke();
    }
    if (i === 0) {
      c.beginPath();
      for (let j = 0; j < 12; j++) {
        let ang = (j * T) / 12;
        let d = j % 3 === 0 ? r : r * 0.86;
        c.moveTo(r * 0.32 * Math.cos(ang), r * 0.32 * Math.sin(ang));
        c.lineTo(d * Math.cos(ang), d * Math.sin(ang));
      }
      c.stroke();
      circ(0, 0, r * 0.18, col, a);
    } else if (i === 1) {
      c.lineWidth = r * 0.11;
      for (let j = 0; j < 3; j++) {
        c.rotate(PI / 3);
        c.beginPath();
        c.ellipse(0, 0, r * 0.97, r * 0.47, 0, 0, T);
        c.stroke();
      }
      circ(0, 0, r * 0.18, col, a);
    } else if (i === 2) {
      for (let j = 0; j < 4; j++) {
        c.rotate(PI / 2);
        c.fillRect(r * 0.135, r * 0.135, r * 0.68, r * 0.68);
      }
    } else if (i === 3) {
      for (let j = 0; j < 10; j++) {
        c.rotate(PI / 5);
        circ(0, -r * 0.762, r * 0.184, col, a);
      }
      circ(0, 0, r * 0.25, col, a, r * 0.113);
    } else if (i === 4) {
      c.lineWidth = r * 0.2;
      c.lineJoin = 'round';
      poly(3, r * 1.04, PI / 2);
      circ(0, -r * 0.065, r * 0.135, col, a);
    } else {
      poly(6, r);
      c.lineWidth = r * 0.102;
      poly(3, r, -PI / 3);
      poly(3, r);
    }
    c.restore();
  }
  function target(
    name: string,
    x: number,
    y: number,
    w: number,
    h: number,
    kind: TargetKind,
    value?: number | [number, number],
  ) {
    targets.push({ name, x, y, w, h, kind, value });
  }
  return { c, L, ...palette, dark, rect, line, circ, label, measure, halo, mark, target, targets };
}
export function path(_c: CanvasRenderingContext2D, a: number[], b: number[], u: number[], v: number[], t: number) {
  const x = 1 - t;
  return [
    a[0] * x * x * x + 3 * u[0] * x * x * t + 3 * v[0] * x * t * t + b[0] * t * t * t,
    a[1] * x * x * x + 3 * u[1] * x * x * t + 3 * v[1] * x * t * t + b[1] * t * t * t,
  ];
}
export function curve(
  c: CanvasRenderingContext2D,
  a: number[],
  b: number[],
  u: number[],
  v: number[],
  color: string,
  alpha: number,
  weight: number,
) {
  c.beginPath();
  c.moveTo(a[0], a[1]);
  c.bezierCurveTo(u[0], u[1], v[0], v[1], b[0], b[1]);
  c.lineWidth = weight;
  c.globalAlpha = alpha;
  c.strokeStyle = color;
  c.stroke();
}
