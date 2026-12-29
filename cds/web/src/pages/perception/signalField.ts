import type { Live } from './liveData';

export const nodes = ['poll', 'ready', 'traffic', 'catalog', 'risk', 'queue', 'focus', 'customer'] as const;
export type PointName = (typeof nodes)[number];
type Point = [number, number];
type Ink = 'blue' | 'teal' | 'gold' | 'ember' | 'dim' | 'violet';
export type Vertex = { x: number; y: number; r: number; tone: Ink; text: string; label: string; hint: string };
export type Layout = Record<PointName, Vertex>;
const wide: Record<PointName, Point> = {
  poll: [0.087, 0.245],
  ready: [0.277, 0.175],
  traffic: [0.105, 0.675],
  catalog: [0.302, 0.627],
  risk: [0.507, 0.4],
  queue: [0.714, 0.18],
  focus: [0.903, 0.445],
  customer: [0.716, 0.705],
};
const narrow: Record<PointName, Point> = {
  poll: [0.236, 0.062],
  ready: [0.759, 0.062],
  traffic: [0.196, 0.274],
  catalog: [0.8, 0.274],
  risk: [0.5, 0.46],
  queue: [0.225, 0.657],
  focus: [0.77, 0.657],
  customer: [0.5, 0.863],
};

export function makeLayout(s: Live, slim: boolean, inactive: boolean): Layout {
  const pos = slim ? narrow : wide;
  const { logs: l, incident: i, ticket: j, sweep: c, focus: f } = s;
  const late = l?.lastAt && l.at - l.lastAt > 150_000;
  const v = (name: PointName, tone: Ink, text: string, label: string, hint: string): Vertex => ({
    x: pos[name][0],
    y: pos[name][1],
    r: name === 'risk' ? 31 : name === 'catalog' || name === 'focus' ? 21 : 17,
    tone: inactive ? 'dim' : tone,
    text,
    label,
    hint,
  });
  return {
    poll: v(
      'poll',
      !l?.lastAt ? 'dim' : late || (l.status ?? 0) >= 500 ? 'ember' : 'blue',
      '探活日志',
      l?.lastAt ? (late ? '日志已过期' : 'HTTP ' + l.status + ' · ' + l.ms + ' ms') : '未收到探活',
      'CDS 每分钟访问 MAP 根路径。收到响应说明进程可达，404 表示根路径不存在。此类请求单独计数。',
    ),
    ready: v(
      'ready',
      !s.ready ? 'dim' : s.ready.ok ? 'teal' : 'ember',
      '应用就绪',
      s.ready ? (s.ready.ok ? '检查通过' : '未就绪') : '等待读取',
      '就绪检查回答应用能否接受请求。它没有逐个验证文学对话模型。',
    ),
    traffic: v(
      'traffic',
      !l?.literary ? 'dim' : l.errors ? 'ember' : 'blue',
      '文学接口',
      l ? (l.literary ? l.literary + ' 次 · ' + l.errors + ' 次 5xx' : '暂无业务样本') : '等待日志',
      '仅汇总文学创作相关路由的 HTTP 完成日志。零样本不能证明用户体验正常。',
    ),
    catalog: v(
      'catalog',
      !c ? 'dim' : c.unavailable ? 'gold' : c.available === c.total ? 'teal' : 'dim',
      '目录盘查',
      c ? c.unavailable + ' / ' + c.total + ' 项不可用' : '等待盘查',
      '按文学对话的稳定模型标识，逐项对照选择器与运行时目录。去重后的失配类型数不等于不可用项数。',
    ),
    risk: v(
      'risk',
      i?.closedAt ? 'teal' : i?.alertedAt ? 'ember' : i ? 'gold' : 'blue',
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
      'queue',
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
      'focus',
      !f ? 'dim' : f.unavailable ? 'gold' : f.available === f.total ? 'teal' : 'dim',
      '专项复查',
      f ? (j?.readings ?? 0) + ' 次 · ' + f.unavailable + ' 项不可用' : '尚未启动',
      '单独复查文学对话目录。首次密集复查间隔为 15 秒，缓存命中不会增加次数。两次有效读数验证监测覆盖。',
    ),
    customer: v('customer', 'dim', '客户反馈', '未接入', '还没有带时间戳的客户反馈，无法计算发现提前量。'),
  };
}

type Curve = [Point, Point, Point, Point];
type Link = [PointName, PointName, number];
const links: Link[] = [
  ['poll', 'ready', -0.063],
  ['poll', 'risk', -0.025],
  ['traffic', 'catalog', 0.035],
  ['traffic', 'risk', 0.118],
  ['ready', 'risk', -0.13],
  ['catalog', 'risk', 0.035],
  ['risk', 'queue', -0.17],
  ['queue', 'focus', -0.15],
  ['focus', 'risk', 0.12],
  ['risk', 'customer', 0.107],
];

const lerp = (x: number, y: number, f: number) => x + (y - x) * f;
function spot([a, b, c, d]: Curve, t: number): Point {
  const u = 1 - t,
    j = u * u * u,
    k = 3 * t * u * u,
    l = 3 * t * t * u,
    m = t * t * t;
  return [a[0] * j + b[0] * k + c[0] * l + d[0] * m, a[1] * j + b[1] * k + c[1] * l + d[1] * m];
}
function curve(a: Point, b: Point, bend: number, spread = 0, phase = 0): Curve {
  const dx = b[0] - a[0],
    dy = b[1] - a[1],
    len = Math.max(1, Math.hypot(dx, dy));
  const point = (t: number, offset: number): Point => [
    lerp(a[0], b[0], t) - (dy * offset) / len,
    lerp(a[1], b[1], t) + (dx * offset) / len,
  ];
  return [
    a,
    point(0.34 + 0.095 * Math.cos(phase), len * bend + spread),
    point(0.69 + 0.08 * Math.sin(phase), len * bend * 0.74 + spread * 0.75),
    b,
  ];
}
function stroke(ctx: CanvasRenderingContext2D, [a, b, c, d]: Curve, color: string, alpha: number, width = 1) {
  ctx.strokeStyle = color;
  ctx.globalAlpha = alpha;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(...a);
  ctx.bezierCurveTo(...b, ...c, ...d);
  ctx.stroke();
}
function glow(ctx: CanvasRenderingContext2D, [x, y]: Point, r: number, color: string, a: number) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color);
  g.addColorStop(1, color + '00');
  ctx.globalAlpha = a;
  ctx.fillStyle = g;
  ctx.fillRect(x - r, y - r, r * 2, r * 2);
}
function dot(ctx: CanvasRenderingContext2D, [x, y]: Point, r: number, color: string, a: number) {
  ctx.fillStyle = color;
  ctx.globalAlpha = a;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

// 线束表示关系，只有日志、盘查或队列产生新读数才传递脉冲。布局保持固定，不做镜头旋转。
export function paintField(
  canvas: HTMLCanvasElement,
  layout: Layout,
  state: Live,
  slim: boolean,
  moved: Set<PointName>,
  reduceMotion: boolean,
) {
  const { width: w, height: h } = canvas.getBoundingClientRect();
  if (w < 1 || h < 1) return;
  const ratio = Math.min(2, devicePixelRatio);
  const bg = document.createElement('canvas');
  bg.width = canvas.width = Math.round(w * ratio);
  bg.height = canvas.height = Math.round(h * ratio);
  const g = bg.getContext('2d'),
    ctx = canvas.getContext('2d');
  if (!g || !ctx) return;
  const css = getComputedStyle(canvas);
  const color = (key: PointName) => css.getPropertyValue('--ps-' + layout[key].tone).trim();
  const xy = (key: PointName): Point => [layout[key].x * w, layout[key].y * h];
  const scale = slim ? 0.82 : Math.min(1.25, Math.max(0.82, h / 490));
  const livePaths: { path: Curve; ink: string }[] = [];
  g.scale(ratio, ratio);
  g.lineCap = 'round';
  for (const [from, to, bend] of links) {
    const a = xy(from),
      b = xy(to);
    const inactive = layout[from].tone === 'dim' || layout[to].tone === 'dim';
    const ink = color(inactive && layout[from].tone !== 'dim' ? to : from);
    const main = curve(a, b, bend);
    if (inactive) {
      g.setLineDash([3, 6]);
      stroke(g, main, ink, 0.48, 1.1);
      g.setLineDash([]);
      continue;
    }
    const spread = Math.min(58 * scale, Math.hypot(b[0] - a[0], b[1] - a[1]) * 0.158);
    const weight = from === 'catalog' || from === 'risk' || from === 'focus' ? 1 : 0.74;
    for (let m = -14; m <= 14; m++) {
      const t = m / 14,
        angle = 4.3 * m + a[1];
      const path = curve(a, b, bend, spread * (t * t * t + 0.22 * Math.sin(angle)), angle);
      stroke(g, path, ink, weight * (0.08 + 0.12 * (1 - Math.abs(t))), m % 4 === 0 ? 0.95 : 0.58);
      for (let q = 0; q < 3; q++) {
        const p = 0.5 + 0.467 * Math.cos(1.43 * m + q * 3.71 + b[0]);
        dot(g, spot(path, p), 0.55 + q * 0.2, ink, 0.25 + q * 0.11);
      }
    }
    stroke(g, main, ink, 0.68 * weight, 1.1);
    if (moved.has(from)) livePaths.push({ path: main, ink });
  }
  // 模型的每个外圈刻度只对应一个实测目录项。灰色表示缺失的判据。
  for (const key of nodes) {
    const p = xy(key),
      tone = layout[key].tone,
      ink = color(key);
    const r = layout[key].r * (slim ? 0.84 : 1);
    const halo = (key === 'risk' ? 145 : 90) * scale;
    glow(g, p, halo, ink, tone === 'dim' ? 0.04 : 0.17);
    const extent = (key === 'risk' ? 125 : 82) * scale;
    if (tone !== 'dim') {
      // 曲线从不同深度收拢到同一节点，纹理不参与计数。
      for (let i = 0; i < 34; i++) {
        const alpha = i * 2.39996 + p[0] * 0.053;
        const d = r + 8 + (extent - r - 8) * (0.51 + 0.49 * Math.sin(i * 4.7126 + key.length));
        const tip: Point = [p[0] + d * Math.cos(alpha) * 1.21, p[1] + d * Math.sin(alpha) * 0.73];
        if (tip[1] > p[1] + r && Math.abs(tip[0] - p[0]) < 70) continue;
        const path = curve(p, tip, Math.sin(i * 9) * 0.26);
        const near = i % 5 === 0;
        stroke(g, path, ink, near ? 0.23 : 0.12, near ? 1 : 0.7);
        const joint = spot(path, 0.72);
        const end: Point = [tip[0] + Math.sin(i * 17) * 12, tip[1] + Math.cos(i * 11) * 10];
        stroke(g, curve(joint, end, 0.13), ink, 0.17, 0.6);
        dot(g, tip, near ? 1.65 : 0.83, ink, near ? 0.74 : 0.5);
        dot(g, end, 0.8, ink, 0.34);
      }
    }
    const model = key === 'catalog' ? state.sweep : key === 'focus' ? state.focus : null;
    const rings = key === 'risk' ? [r + 6, r + 13, r + 25] : [r + 6];
    for (const [i, radius] of rings.entries()) {
      g.beginPath();
      g.strokeStyle = ink;
      g.lineWidth = i === 0 ? 1.1 : 0.8;
      g.globalAlpha = tone === 'dim' ? 0.27 : 0.5 - 0.13 * i;
      g.arc(...p, radius, 0, Math.PI * 2);
      g.stroke();
    }
    if (model) {
      const ticks = Math.min(100, model.total);
      for (let i = 0; i < ticks; i++) {
        const angle = (Math.PI * 2 * i) / ticks - Math.PI / 2;
        const col =
          tone === 'dim'
            ? ink
            : css
                .getPropertyValue(
                  '--ps-' + (i < model.unavailable ? 'ember' : i < model.unavailable + model.available ? 'teal' : 'dim'),
                )
                .trim();
        const end: Point = [p[0] + Math.cos(angle) * (r + 12), p[1] + Math.sin(angle) * (r + 12)];
        dot(g, end, 2.8, col, 1);
      }
    }
  }
  const started = performance.now();
  let frame = 0;
  function paint(at: number) {
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, bg.width, bg.height);
    ctx.drawImage(bg, 0, 0);
    const f = Math.min(1, (at - started) / 2350);
    if (reduceMotion || f >= 1 || !moved.size) return;
    ctx.scale(ratio, ratio);
    for (const { path, ink } of livePaths) {
      const t = f * f * (3 - 2 * f);
      for (let i = 25; i >= 0; i--) {
        const frac = t - i * 0.005;
        if (frac <= 0) continue;
        dot(ctx, spot(path, frac), 2.7 - i * 0.096, ink, 0.93 - i * 0.036);
      }
      const end = spot(path, t);
      glow(ctx, end, 14, ink, 0.79);
      dot(ctx, end, 2.55, '#ffffff', 0.9);
    }
    for (const key of moved) {
      const p = xy(key);
      ctx.beginPath();
      ctx.strokeStyle = color(key);
      ctx.lineWidth = 1.5;
      ctx.globalAlpha = 0.7 * (1 - f);
      ctx.arc(...p, layout[key].r + 7 + f * 52 * scale, 0, Math.PI * 2);
      ctx.stroke();
    }
    frame = requestAnimationFrame(paint);
  }
  paint(started);
  return () => cancelAnimationFrame(frame);
}
