/** 屏幕坐标始终以工作台为原点。标题来自原来的排版，终点来自实际量好的树。 */
export type Point = { x: number; y: number };
type Sign = Point & { text: string; size?: number };
export type Idea = { prompt: string; glyphs: Sign[]; size: number; weight: string };

export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
/** 星体与文字用同一条曲线。先留一小段给想法旋入，再移向画面中央。 */
export function orbitProgress(launch: number, growing = false) {
  const t = growing ? (launch - .28) / .72 : launch / .6;
  return t < 0 ? 0 : t > 1 ? 1 : t * t * t * (t * (6 * t - 15) + 10);
}
export function ease(start: number, duration: number, now: number) {
  const t = Math.max(0, Math.min(1, (now - start) / duration));
  return t * t * (3 - 2 * t);
}
export const between = (a: Point, b: Point, t: number) => ({ x: mix(a.x, b.x, t), y: mix(a.y, b.y, t) });

export function captureIdea(el: HTMLElement | null, prompt: string): Idea | undefined {
  const title = el?.querySelector('h1[data-tour-id="emergence-hero-title"]');
  if (!el || !title) return;
  const base = el.getBoundingClientRect(), style = getComputedStyle(title);
  const glyphs: Sign[] = [];
  const marks = title.querySelectorAll<HTMLElement>('[data-mark]');
  if (marks.length) {
    for (const mark of marks) {
      const r = mark.getBoundingClientRect();
      glyphs.push({ text: mark.dataset.mark!, x: r.left - base.left + r.width / 2, y: r.top - base.top + r.height / 2,
        size: parseFloat(getComputedStyle(mark).fontSize) || undefined });
    }
    return { glyphs, size: parseFloat(style.fontSize) || 72, weight: style.fontWeight, prompt: prompt.trim() };
  }
  const range = document.createRange();
  if (typeof range.getBoundingClientRect !== 'function') return;
  title.querySelectorAll('span').forEach(part => {
    const line = part.getBoundingClientRect(), text = part.firstChild;
    if (!text || text.nodeType !== Node.TEXT_NODE) return;
    for (let i = 0; i < (text.textContent?.length ?? 0); i++) {
      range.setStart(text, i); range.setEnd(text, i + 1);
      const r = range.getBoundingClientRect();
      glyphs.push({ text: range.toString(), x: r.left - base.left + r.width / 2, y: line.top - base.top + line.height / 2 });
    }
  });
  return { glyphs, size: parseFloat(style.fontSize) || 72, weight: style.fontWeight, prompt: prompt.trim() };
}

/** 同一帧到达三条时依序绽开。流式慢到的方向只从它真正到达时算起。 */
export function arrivalTimes(roots: { id: string }[], born: Map<string, number>, now: number) {
  let previous = 1830;
  return roots.map(({ id }) => {
    const at = born.get(id) ?? Math.max(now, previous + 400);
    born.set(id, at);
    previous = at;
    return at;
  });
}

/** 思考时只有一个焦点。收到第一条方向后才把星体和问题一起抬高。 */
export function growthLayout(w: number, h: number, phone: boolean, open = 1) {
  const base = phone ? Math.min(56, h * .091, w * .15) : Math.min(108, h * .119, w * .13);
  const r = base * mix(1.14, .9, open);
  const core = { x: w / 2, y: h * mix(.38, .267, open), r };
  const caption = { x: w / 2, y: core.y + r + Math.min(phone ? 64 : 98, h * mix(.106, .081, open)) };
  const spots = [-1, 0, 1].map(side => ({
    x: w * (.5 + (phone ? .308 : .28) * side),
    y: h * (phone ? .624 : .651) + (side ? 0 : h * .042),
  }));
  return { core, caption, spots };
}

/** 从星盘边缘出发。用问题排版后的宽度留出两侧的轨道，同时收住窄屏上的弧顶。 */
export function directionArc(sun: Point, radius: number, end: Point, side: number, width: number, captionWidth: number, size: number, phone: boolean) {
  const reach = Math.min(width * .49, Math.max(width * (phone ? .48 : .26), captionWidth * .64 + size));
  const start = { x: sun.x + side * radius * .91, y: sun.y + radius * (side ? -.08 : .91) };
  const x = sun.x + side * reach;
  const a = start.y - side * Math.min(reach * .14, radius);
  const b = end.y - (end.y - start.y) * .3;
  return (t: number) => {
    const s = 1 - t;
    return {
      x: s*s*s*start.x + 3*s*t*x + t*t*t*end.x,
      y: s*s*s*start.y + 3*s*t*(s*a + t*b) + t*t*t*end.y,
    };
  };
}

export type Destination = Point & { width: number };
export type Landing = { sun: Destination; title: Destination; branch: Point; cards: { planet: Destination; name: Destination }[] };

/** React Flow 在 0..1 次方向刷新时尚未完成首次测量，不能把未定位的卡当成终点。 */
export function destination(el: HTMLElement, ids: string[], phone: boolean): Landing | undefined {
  // 画布上方还有工具条。按整个工作台取原点，保留响应式工具条的实际高度。
  const base = (el.closest('.emw') ?? el).getBoundingClientRect();
  const box = (e?: Element | null): Destination | undefined => {
    if (!e) return;
    const b = e.getBoundingClientRect();
    if (!b.width || !b.height) return;
    return { x: b.x + b.width / 2 - base.x, y: b.y + b.height / 2 - base.y, width: b.width };
  };
  const title = box(el.querySelector(phone ? '.emw-list-origin' : '.emw-origin-title h2'));
  const sun = phone ? box(el.closest('.emw')?.querySelector('.emw-core')) : box(el.querySelector('.emw-sun > .emw-star'));
  if (!title || !sun) return;
  const items = el.querySelectorAll<HTMLElement>(phone ? '[data-testid="direction-item"]' : '[data-testid="direction-card"]');
  const cards = [];
  for (const id of ids) {
    const item = Array.from(items).find(n => n.dataset.id === id);
    const planet = box(item?.querySelector(phone ? '.emw-planet' : '.emw-face'));
    const name = box(item?.querySelector(phone ? 'strong' : 'h3'));
    if (!planet || !name) return;
    cards.push({ planet, name });
  }
  const trunk = el.querySelector('.emw-origin')?.getBoundingClientRect();
  const branch = trunk ? { x: trunk.left + trunk.width / 2 - base.left, y: trunk.bottom - base.top } : title;
  return { sun, title, branch, cards };
}
