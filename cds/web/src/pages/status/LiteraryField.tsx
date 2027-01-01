import { useEffect, useMemo, useRef, useState } from 'react';
import type { JourneyStep, LiteraryEvent, LiteraryLane } from '../../../../src/shared/perception-duty';

export const steps: Record<JourneyStep, string> = {
  request: '发起创作', route: '模型路由', firstToken: '首段输出', stream: '流式生成',
  save: '写入回执', verify: '写后核验', readback: '刷新回读',
};
export const reasons: Record<LiteraryEvent['reason'], string> = {
  ok: '通过', interrupted: '流中断', model_error: '模型异常', empty: '没有输出', fallback: '使用备用结果',
  conflict: '版本冲突', write_error: '写入失败', read_error: '读取失败', superseded: '已有新版',
  missing: '未取得结果', version_mismatch: '版本落后', content_mismatch: '正文不一致', output_mismatch: '生成结果不一致',
};
const layout = [[10, 49], [24, 28], [36, 62], [51, 33], [65, 58], [78, 28], [89, 58]];
const compact = [[17, 14], [64, 12], [80, 35], [30, 37], [49, 57], [19, 78], [80, 78]];
const draft = [[14, 48], [40, 42], [70, 22], [82, 62]];
const compactDraft = [[24, 14], [58, 36], [23, 70], [78, 72]];
const tau = 2 * Math.PI;
function randomStream(seed: number) {
  let x = seed;
  return () => {
    x = (Math.imul(1664525, x) + 1013904223) >>> 0;
    return x / 4294967296;
  };
}

type Node = { stage: JourneyStep; sample?: LiteraryEvent; total: number; x: number; y: number; index: number };
type Point = { x: number; y: number };
type Layer = { paint: HTMLCanvasElement; x: number; y: number; start: number; duration: number };

function dot(c: CanvasRenderingContext2D, x: number, y: number, radius: number) {
  c.beginPath();
  c.arc(x, y, radius, 0, tau);
  c.fill();
}

/** A filament bundle is a glyph for a measured stage. Only a shared task can grow a link.
 * Branches are grown in three dimensions and projected to a fixed camera. Cache each crown:
 * drawing stops after the last incoming observation, including in a background tab. */
function crown(radius: number, color: string, index: number, density: number, scale: number) {
  const surface = document.createElement('canvas');
  const size = Math.ceil(radius * 3.2);
  surface.width = surface.height = Math.round(size * scale);
  const c = surface.getContext('2d')!;
  c.scale(scale, scale);
  c.translate(size / 2, size / 2);
  const random = randomStream(791 + index * 97);
  c.lineCap = 'round';
  c.strokeStyle = c.fillStyle = color;
  const haze = c.createRadialGradient(0, 0, 1, 0, 0, radius * 1.36);
  haze.addColorStop(0, color);
  haze.addColorStop(1, 'transparent');
  c.globalAlpha = .23;
  c.fillStyle = haze;
  dot(c, 0, 0, radius * 1.36);
  c.fillStyle = color;
  function grow(x: number, y: number, z: number, angle: number, tilt: number, length: number, depth: number) {
    const x2 = x + length * Math.cos(angle) * Math.cos(tilt);
    const y2 = y + length * Math.sin(angle) * Math.cos(tilt);
    const z2 = z + length * Math.sin(tilt);
    const k = 3 * radius / (3 * radius - z);
    const p = 3 * radius / (3 * radius - z2);
    const a = x * k, b = y * k, u = x2 * p, v = y2 * p;
    c.globalAlpha = Math.min(.86, (.15 + random() * .32) * p * p);
    c.lineWidth = (.26 + depth * .16) * p;
    c.beginPath();
    c.moveTo(a, b);
    c.quadraticCurveTo((a + u) / 2 + (random() - .5) * length * .52, (b + v) / 2 + (random() - .5) * length * .52, u, v);
    c.stroke();
    if (random() > .36 || !depth) {
      const r = (.36 + random() ** 3 * 1.38) * p;
      c.globalAlpha = Math.min(.92, (.23 + random() * .6) * p);
      dot(c, u, v, r);
      if (r > 1.35) { c.globalAlpha = .1; dot(c, u, v, r * 2.9); }
    }
    if (!depth) return;
    const lift = tilt + (random() - .5) * .66;
    grow(x2, y2, z2, angle + (random() - .5) * .94, lift, length * (.61 + random() * .33), depth - 1);
    if (random() < .84) grow(x2, y2, z2, angle + (random() > .5 ? 1 : -1) * (.42 + random() * .96),
      lift + (random() - .5) * 1.35, length * (.54 + random() * .38), depth - 1);
  }
  const count = 18 + Math.min(17, density * 3);
  for (let i = 0; i < count; i++) {
    grow(0, 0, 0, tau * (i + random()) / count, (random() - .5) * 1.32, radius * (.14 + random() * .18), 5);
  }
  return surface;
}

function pathBetween(a: Point, b: Point, bend: number) {
  const dx = b.x - a.x, dy = b.y - a.y;
  return (t: number) => ({
    x: a.x + dx * t - dy * bend * 4 * t * (1 - t),
    y: a.y + dy * t + dx * bend * 4 * t * (1 - t),
  });
}

function draw(canvas: HTMLCanvasElement, nodes: Node[], fresh: Set<JourneyStep>) {
  const c = canvas.getContext('2d');
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!c || !w || !h) return;
  const scale = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.ceil(w * scale);
  canvas.height = Math.ceil(h * scale);
  c.scale(scale, scale);
  const style = getComputedStyle(canvas);
  const tone = (name: string) => 'hsl(' + style.getPropertyValue('--' + name).trim() + ')';
  const palette = [tone('info'), tone('info'), tone('ok'), tone('info'), tone('ok'), tone('ok'), tone('info')];
  const layers: Layer[] = [];
  const paths: { at(t: number): Point; start: number; color: string; joined: boolean; seed: number }[] = [];
  const points = nodes.map(n => ({ x: n.x * w / 100, y: n.y * h / 100 }));
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let delay = 0;
  nodes.forEach((n, i) => {
    const color = n.sample?.outcome === 'fail' ? tone('bad') : n.sample?.outcome === 'unknown' ? tone('warn')
      : n.sample ? palette[i] : tone('muted-foreground');
    const entering = !reduce && fresh.has(n.stage);
    const start = entering ? delay : -1200;
    const prev = n.stage === 'readback' ? i - 2 : i - 1;
    if (prev >= 0) {
      const joined = !!n.sample && nodes[prev].sample?.task === n.sample.task;
      paths.push({ at: pathBetween(points[prev], points[i], i % 2 ? -.14 : .13),
        color, joined, start, seed: 12 + i * 111 });
    }
    if (!n.sample) return;
    const radius = Math.max(30, Math.min(w * (w < 660 ? .19 : .098), h * .32, 194)) * (n.sample.outcome === 'fail' ? 1.2 : 1);
    layers.push({ paint: crown(radius, color, i, n.total, scale), ...points[i], start: start + (i ? 180 : 0), duration: 690 });
    if (entering) delay += 195;
  });
  const began = performance.now();
  let frame = 0;
  function paint(ctx: CanvasRenderingContext2D) {
    const ms = performance.now() - began;
    ctx.clearRect(0, 0, w, h);
    for (const layer of layers) {
      const t = Math.min(1, Math.max(0, (ms - layer.start) / layer.duration));
      if (!t) continue;
      const size = layer.paint.width / scale * (1 - (1 - t) ** 3);
      ctx.globalAlpha = Math.sqrt(t);
      ctx.drawImage(layer.paint, layer.x - size / 2, layer.y - size / 2, size, size);
    }
    for (const { at, start, color, joined, seed } of paths) {
      const random = randomStream(seed);
      const t = joined ? Math.min(1, Math.max(0, (ms - start) / 380)) : 1;
      if (!t) continue;
      const a = at(0), b = at(t), m = at(t / 2);
      ctx.strokeStyle = joined ? color : tone('muted-foreground');
      ctx.setLineDash(joined ? [] : [3, 7]);
      for (let j = 0; j < (joined ? 20 : 1); j++) {
        ctx.globalAlpha = j ? .085 : joined ? .94 : .38;
        ctx.lineWidth = j ? .69 : joined ? 1.65 : 1;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        const spread = j ? 52 * t : 0;
        ctx.quadraticCurveTo(2 * m.x - (a.x + b.x) / 2 + spread * (random() - .5),
          2 * m.y - (a.y + b.y) / 2 + spread * (random() - .5), b.x, b.y);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      if (joined && t < 1) {
        ctx.fillStyle = color;
        for (const r of [13, 7, 3]) { ctx.globalAlpha = (3 / r) ** 1.6; dot(ctx, b.x, b.y, r); }
      }
    }
    if (ms < delay + 900 && delay > 0) frame = requestAnimationFrame(() => paint(ctx));
  }
  paint(c);
  return () => cancelAnimationFrame(frame);
}

export function LiteraryField({ lane, events, inspect, selected }: {
  lane: LiteraryLane; events: LiteraryEvent[]; inspect(stage: JourneyStep): void; selected?: JourneyStep;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [narrow, setNarrow] = useState(false);
  const id = JSON.stringify([lane.signal, lane.stages, events]);
  const nodes = useMemo(() => {
    const pos = lane.flow === 'draft' ? (narrow ? compactDraft : draft) : (narrow ? compact : layout);
    return lane.stages.map(({ stage, ok, fail, unknown }, i) => ({
      stage, x: pos[i][0], y: pos[i][1], index: i, total: ok + fail + unknown, sample: events.find(x => x.stage === stage),
    }));
  }, [id, narrow]);
  const previous = useRef(new Set<string>());
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const fresh = new Set<JourneyStep>();
    const seen = new Set<string>();
    for (const node of nodes) {
      if (!node.sample) continue;
      const key = lane.signal + '/' + node.stage + '/' + node.sample.task;
      if (!previous.current.has(key)) fresh.add(node.stage);
      seen.add(key);
    }
    previous.current = seen;
    let stop: ReturnType<typeof draw>;
    let size = '';
    const redraw = (force = false) => {
      setNarrow(el.clientWidth < 660);
      const dim = el.clientWidth + 'x' + el.clientHeight;
      if (!force && size === dim) return;
      stop?.();
      stop = draw(el, nodes, size ? new Set() : fresh);
      size = dim;
    };
    redraw();
    const ro = new ResizeObserver(() => redraw());
    const mo = new MutationObserver(() => redraw(true));
    ro.observe(el);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    return () => { stop?.(); ro.disconnect(); mo.disconnect(); };
  }, [nodes, lane.signal]);
  return <div className="lf-field" role="group" aria-label="按同一任务关联的观测结果">
    <canvas ref={canvas} aria-hidden="true" />
    {nodes.map(n => {
      const label = n.stage === 'request' && lane.flow === 'draft' ? '提交草稿' : steps[n.stage];
      return <button key={n.stage} type="button" className="lf-node" style={{ left: n.x + '%', top: n.y + '%' }}
        aria-pressed={selected === n.stage} data-outcome={n.sample?.outcome || 'none'} onClick={() => inspect(n.stage)}>
        <i key={n.sample?.at} aria-hidden="true" />
        <span>{label}<small>{n.sample ? n.stage === 'save' && n.sample.outcome === 'ok' ? '成功' : reasons[n.sample.reason] : n.total ? '本次未见' : '暂无样本'}</small></span>
      </button>;
    })}
  </div>;
}
