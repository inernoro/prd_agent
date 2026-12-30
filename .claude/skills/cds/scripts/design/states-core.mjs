/**
 * 在页面里量的判据，原型和线上页面共用，跑法在 states.mjs。
 *
 * 边缘：一个东西实际画到的范围（边框、描边加偏移、外阴影、伸出去的角标、放大以后的尺寸），有没有被外面哪一层切掉。
 * 滚到外面是正常的，所以滚动区按「滚到头还看不看得到」判；切得掉又滚不出来的才报。
 * 其余几个函数量选中以后露没露全、字有多大、字有没有叠在一起、要求减少动态时还动不动。
 * 这些函数都整段送进页面执行，不引用外面的变量。边缘判据来自涌现工作台（#2216）。
 */

/**
 * @param {{ scope: string, allow: {what:string,by?:string,why:string}[], only?: string, focused?: boolean }} opts
 *   only 是只看哪几个元素（带着它们的内部和相邻的），不给就看整页
 */
export const EDGE_FN = (opts) => {
  const TOLERANCE = 0.75, found = [], excused = {};
  const styleOf = new Map(), css = (el) => styleOf.get(el) ?? (styleOf.set(el, getComputedStyle(el)), styleOf.get(el));
  const num = (v) => parseFloat(v) || 0;
  const alpha = (color) => { const m = /rgba?\(([^)]+)\)/.exec(color); if (!m) return /transparent/.test(color) ? 0 : 1; const p = m[1].split(/[\s,/]+/).filter(Boolean); return p.length > 3 ? num(p[3]) * (p[3].endsWith('%') ? 0.01 : 1) : 1; };
  const alphaOf = (color) => { const slash = /\/\s*([\d.]+)(%?)\s*\)/.exec(color); return slash ? num(slash[1]) * (slash[2] ? 0.01 : 1) : alpha(color); };
  const box = (r) => ({ l: r.left, t: r.top, r: r.right, b: r.bottom });
  const join = (a, b) => ({ l: Math.min(a.l, b.l), t: Math.min(a.t, b.t), r: Math.max(a.r, b.r), b: Math.max(a.b, b.b) });
  const cut = (a, b) => ({ l: Math.max(a.l, b.l), t: Math.max(a.t, b.t), r: Math.min(a.r, b.r), b: Math.min(a.b, b.b) });
  const grow = (a, e) => ({ l: a.l - e.l, t: a.t - e.t, r: a.r + e.r, b: a.b + e.b });
  const empty = (a) => a.r - a.l < 1 || a.b - a.t < 1;
  const label = (el) => {
    const said = (el.getAttribute?.('data-testid') || el.getAttribute?.('aria-label') || '').slice(0, 24);
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter((c) => !/^(nodrag|group|relative|flex)$/.test(c)).slice(0, 2).join('.') : el.getAttribute?.('class') ?? '';
    return `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ''}${said ? `[${said}]` : ''}`;
  };
  const words = (el) => (el.innerText ?? '').trim().replace(/\s+/g, ' ').slice(0, 18);

  /* ── 看得见吗 ── */
  const seen = new Map();
  const visible = (el) => {
    if (seen.has(el)) return seen.get(el);
    const s = css(el), up = el.parentElement;
    const yes = s.display !== 'none' && s.visibility !== 'hidden' && num(s.opacity) > 0.02 && !/rect\(0px,? 0px,? 0px,? 0px\)/.test(s.clip) && (!up || visible(up));
    seen.set(el, yes);
    return yes;
  };

  /* ── 实际画到哪 ── */
  const scaleOf = (el, r) => el.offsetWidth ? r.width / el.offsetWidth : 1;
  /** 阴影往四边伸多远。模糊的那一圈越往外越淡，只算看得出来的一半 */
  const shadows = (text, k, solidOnly) => {
    const out = { l: 0, t: 0, r: 0, b: 0 };
    if (!text || text === 'none') return out;
    for (const part of text.split(/,(?![^(]*\))/)) {
      if (/inset/.test(part)) continue;
      const color = /(rgba?|color|oklab|oklch|hsla?)\([^)]*\)/.exec(part)?.[0] ?? 'rgb(0,0,0)', n = part.replace(color, '').match(/-?[\d.]+px/g)?.map(num) ?? [];
      if (alphaOf(color) < 0.06 || n.length < 2) continue;
      const [x, y, blur = 0, spread = 0] = n;
      if (solidOnly && blur > 1) continue;
      const reach = spread + blur * 0.45;
      out.l = Math.max(out.l, (reach - x) * k); out.r = Math.max(out.r, (reach + x) * k); out.t = Math.max(out.t, (reach - y) * k); out.b = Math.max(out.b, (reach + y) * k);
    }
    return out;
  };
  const ring = (s) => s.outlineStyle !== 'none' && num(s.outlineWidth) > 0 && alphaOf(s.outlineColor) > 0.05 ? Math.max(0, num(s.outlineWidth) + num(s.outlineOffset)) : 0;
  const paints = (el, s) => /^(img|video|canvas|iframe|svg|input|textarea|select)$/i.test(el.tagName) || alphaOf(s.backgroundColor) > 0.02 || s.backgroundImage !== 'none' || s.boxShadow !== 'none' || ring(s) > 0
    || ['Top', 'Right', 'Bottom', 'Left'].some((side) => num(s[`border${side}Width`]) > 0 && s[`border${side}Style`] !== 'none' && alphaOf(s[`border${side}Color`]) > 0.03);
  /** 图形画到哪：svg 不裁的时候，里面伸出来的也算；渐变到透明的光晕只算看得出来的那一段 */
  const drawn = (svg) => {
    let at = null;
    for (const el of svg.querySelectorAll('path, circle, rect, ellipse, line, polygon, polyline, image, text')) {
      if (el.closest('clipPath, defs, mask, pattern, symbol') || el.closest('[clip-path]') || !visible(el)) continue;
      const s = css(el), none = (s.fill === 'none' || alphaOf(s.fill) < 0.03) && (s.stroke === 'none' || num(s.strokeWidth) === 0);
      if (none && !/^url/.test(s.fill)) continue;
      const r = el.getBoundingClientRect(), b = box(r);
      const fade = /^url/.test(s.fill) && el.hasAttribute('data-halo') ? r.width * 0.13 : 0;
      if (r.width && r.height) at = at ? join(at, { l: b.l + fade, t: b.t + fade, r: b.r - fade, b: b.b - fade }) : { l: b.l + fade, t: b.t + fade, r: b.r - fade, b: b.b - fade };
    }
    return at;
  };
  const painted = (el) => {
    const s = css(el), r = el.getBoundingClientRect(), k = scaleOf(el, r), o = ring(s) * k;
    let at = box(r);
    const sh = shadows(s.boxShadow, k), drop = /drop-shadow/.test(s.filter) ? shadows([...s.filter.matchAll(/drop-shadow\(((?:[^()]|\([^)]*\))*)\)/g)].map((m) => m[1]).join(','), k) : { l: 0, t: 0, r: 0, b: 0 };
    const solid = shadows(s.boxShadow, k, true), e = { l: 0, t: 0, r: 0, b: 0 }, hard = { l: 0, t: 0, r: 0, b: 0 };
    for (const side of ['l', 't', 'r', 'b']) { e[side] = Math.max(o, sh[side], drop[side], 0); hard[side] = Math.max(o, solid[side], 0); }
    const line = grow(at, hard);
    at = grow(at, e);
    if (el.tagName.toLowerCase() === 'svg' && s.overflow === 'visible') { const d = drawn(el); if (d) at = join(at, d); }
    return { box: box(r), at, line };
  };

  /* ── 谁会切它 ── */
  const holds = (s, kind) => s.transform !== 'none' || s.perspective !== 'none' || (s.filter !== 'none') || /paint|layout|strict|content/.test(s.contain) || /transform|filter|perspective/.test(s.willChange) || (kind === 'absolute' && s.position !== 'static');
  const clippers = function* (el, self) {
    let kind = self ? 'static' : css(el).position;
    for (let up = self ? el : el.parentElement; up && up !== document.documentElement; up = up.parentElement) {
      const s = css(up);
      if (kind === 'absolute' || kind === 'fixed') { if (!holds(s, kind)) continue; kind = s.position; } else if (/absolute|fixed/.test(s.position)) kind = s.position;
      if (up === document.body && s.overflow !== 'visible' && getComputedStyle(document.documentElement).overflow === 'visible') break;
      const paint = /paint|strict|content/.test(s.contain), shape = s.clipPath !== 'none', x = paint || shape || s.overflowX !== 'visible', y = paint || shape || s.overflowY !== 'visible';
      if (!x && !y) continue;
      const r = up.getBoundingClientRect(), k = scaleOf(up, r), edge = { l: r.left + up.clientLeft * k, t: r.top + up.clientTop * k };
      const inner = shape && !paint && s.overflowX === 'visible' ? box(r) : { ...edge, r: edge.l + up.clientWidth * k, b: edge.t + up.clientHeight * k };
      const margin = /clip/.test(s.overflowX) ? num(s.overflowClipMargin) * k : 0;
      yield {
        el: up, x, y, k, inner: grow(inner, { l: margin, t: margin, r: margin, b: margin }),
        scrollX: /auto|scroll/.test(s.overflowX) && up.scrollWidth > up.clientWidth + 1, scrollY: /auto|scroll/.test(s.overflowY) && up.scrollHeight > up.clientHeight + 1,
        pan: up.matches('.react-flow, [data-pannable]'),
        ellipsis: s.textOverflow === 'ellipsis', clamp: s.webkitLineClamp !== 'none' && s.webkitLineClamp !== '',
      };
    }
    yield { el: document.documentElement, x: true, y: true, k: 1, inner: { l: 0, t: 0, r: innerWidth, b: innerHeight }, scrollX: document.documentElement.scrollWidth > innerWidth + 1, scrollY: document.documentElement.scrollHeight > innerHeight + 1, pan: false };
  };
  const report = (rule, el, by, side, px, at, more = '') => {
    for (const a of opts.allow ?? []) if (el.closest(a.what) && (!a.by || by?.closest(a.by))) { excused[a.why] = (excused[a.why] ?? 0) + 1; return; }
    found.push({ rule, what: label(el), words: words(el) || words(el.closest('button, a, li, article') ?? el), by: by ? label(by) : '', side, px: Math.round(px * 10) / 10, more, at: { l: Math.round(at.l), t: Math.round(at.t), r: Math.round(at.r), b: Math.round(at.b) } });
  };
  const SIDES = [['l', 'x', '左'], ['r', 'x', '右'], ['t', 'y', '上'], ['b', 'y', '下']];
  const past = (a, c, side) => side === 'l' || side === 't' ? c[side] - a[side] : a[side] - c[side];

  /** 一个元素：往上一层层看，画到的范围有没有超出可见框 */
  const check = (el) => {
    const { box: own, at, line } = painted(el);
    if (empty(own)) return;
    let left = at;
    for (const c of clippers(el)) {
      if (c.pan && opts.focused && el === document.activeElement) for (const [side, , name] of SIDES) if (past(own, c.inner, side) > TOLERANCE) report('焦点走到了没露出来的地方', el, c.el, name, past(own, c.inner, side), left);
      if (empty(cut(own, c.inner))) return;                                        // 整个都在外面：滚走了，或者还没进来
      for (const [side, axis, name] of SIDES) {
        if (!c[axis]) continue;
        const over = past(left, c.inner, side);
        if (over <= TOLERANCE) continue;
        const inside = past(own, c.inner, side) <= TOLERANCE;
        /* 比框还大、两边都超出，或者是铺满框的图：它就是这个框里的画面 */
        const [a, b] = axis === 'x' ? ['l', 'r'] : ['t', 'b'];
        const fill = /^(img|video|iframe|canvas|svg)$/i.test(el.tagName) ? -TOLERANCE : TOLERANCE;
        if (past(own, c.inner, a) > fill && past(own, c.inner, b) > fill) continue;
        if (c.ellipsis && axis === 'x' || c.clamp && axis === 'y') continue;
        /* 窗口边上只有一层虚影出去，不算切；画布上的连线和图形跟着画布走 */
        if (c.el === document.documentElement && past(line, c.inner, side) <= TOLERANCE) continue;
        if (c.pan && el.tagName.toLowerCase() === 'svg') continue;
        if (c.pan) { if (inside) report('贴着画布边，外圈被切', el, c.el, name, over, left); continue; }
        if (axis === 'x' ? c.scrollX : c.scrollY) {
          /* 滚到头还看不到的才算切掉；键盘聚焦时浏览器刚把它滚进来，外圈就该看得全 */
          const [pos, size] = axis === 'x' ? [c.el.scrollLeft, c.el.scrollWidth] : [c.el.scrollTop, c.el.scrollHeight];
          const lost = side === a ? -((left[a] - c.inner[a]) / c.k + pos) : (left[b] - c.inner[a]) / c.k + pos - size;
          if (lost > TOLERANCE) report('滚到头也看不全', el, c.el, name, lost * c.k, left);
          else if (opts.focused && inside && el === document.activeElement) report('聚焦时滚进来了，外圈还在外面', el, c.el, name, over, left);
          continue;
        }
        report(!inside ? '本身被切' : past(line, c.inner, side) > TOLERANCE ? '外圈被切' : '阴影被切', el, c.el, name, over, left);
      }
      left = { l: c.x ? Math.max(left.l, c.inner.l) : left.l, r: c.x ? Math.min(left.r, c.inner.r) : left.r, t: c.y ? Math.max(left.t, c.inner.t) : left.t, b: c.y ? Math.min(left.b, c.inner.b) : left.b };
    }
  };

  /* ── 文字：切掉半行、切掉下伸部分、横着切断没有省略号 ── */
  const pen = document.createElement('canvas').getContext('2d');
  const checkText = (el) => {
    const s = css(el);
    for (const node of el.childNodes) {
      if (node.nodeType !== 3 || !node.textContent.trim()) continue;
      const range = document.createRange(); range.selectNodeContents(node);
      const r0 = el.getBoundingClientRect(), k = scaleOf(el, r0) || 1;
      pen.font = `${s.fontStyle} ${s.fontWeight} ${num(s.fontSize) * k}px ${s.fontFamily}`;
      const m = pen.measureText(node.textContent.trim().slice(0, 200));
      for (const r of [...range.getClientRects()].slice(0, 40)) {
        if (r.width < 1) continue;
        /* 行框的顶是字体的上沿，字实际画到哪按字形算 */
        const base = r.top + m.fontBoundingBoxAscent; let ink = { l: r.left, r: r.right, t: base - m.actualBoundingBoxAscent, b: base + m.actualBoundingBoxDescent };
        for (const c of clippers(el, true)) {
          if (empty(cut(ink, c.inner))) break;
          if (c.y && !c.scrollY && !c.pan) for (const [side, name] of [['t', '上'], ['b', '下']]) { const over = past(ink, c.inner, side); if (over > 1) report(over > (ink.b - ink.t) * 0.3 ? '文字被切掉半行' : '文字的上下沿被切', el, c.el, name, over, ink); }
          if (c.x && !c.scrollX && !c.pan && !c.ellipsis && !c.clamp && past(ink, c.inner, 'r') > 1.5) report('文字横着被切断', el, c.el, '右', past(ink, c.inner, 'r'), ink);
          if (c.scrollX || c.scrollY || c.pan) break;
          ink = { l: c.x ? Math.max(ink.l, c.inner.l) : ink.l, r: c.x ? Math.min(ink.r, c.inner.r) : ink.r, t: c.y ? Math.max(ink.t, c.inner.t) : ink.t, b: c.y ? Math.min(ink.b, c.inner.b) : ink.b };
        }
      }
    }
  };

  /* ── 圆角里露出直角 ── */
  const checkCorners = (el) => {
    const s = css(el);
    if (s.overflow !== 'visible' || s.clipPath !== 'none' || !(alphaOf(s.backgroundColor) > 0.02 || num(s.borderTopWidth) > 0)) return;
    const r = el.getBoundingClientRect(), k = scaleOf(el, r);
    for (const [corner, x, y] of [['TopLeft', 'l', 't'], ['TopRight', 'r', 't'], ['BottomRight', 'r', 'b'], ['BottomLeft', 'l', 'b']]) {
      const want = Math.min(num(s[`border${corner}Radius`]) * k, r.width / 2, r.height / 2);
      if (want < 5) continue;
      for (const kid of el.children) {
        const t = css(kid), q = kid.getBoundingClientRect();
        if (!visible(kid) || q.width < 8 || q.height < 8 || !(alphaOf(t.backgroundColor) > 0.06 || /^(img|video|iframe)$/i.test(kid.tagName)) || Math.abs(box(q)[x] - box(r)[x]) > 1.5 || Math.abs(box(q)[y] - box(r)[y]) > 1.5) continue;
        const has = num(t[`border${corner}Radius`]) * k;
        if (has < want - 3) report('圆角里露出直角', kid, el, corner, want - has, box(q));
      }
    }
  };

  /* ── 描边被旁边的盖住 ── */
  const level = (el, root) => {
    let at = null;
    for (let up = el; up && up !== root; up = up.parentElement) { const s = css(up); if (s.position !== 'static' || s.zIndex !== 'auto' || s.transform !== 'none' || num(s.opacity) < 1) at = s.zIndex === 'auto' ? 0 : num(s.zIndex); }
    return at ?? -0.5;
  };
  const checkCovered = (el) => {
    const s = css(el), r = el.getBoundingClientRect(), k = scaleOf(el, r);
    const solid = /(^|,)\s*(rgba?|color|oklab)\([^)]*\) 0px 0px 0px ([\d.]+)px(?!.*inset)/.exec(s.boxShadow), o = ring(s) * k || (solid ? num(solid[3]) * k : 0);
    if (o < 1.5) return;
    const q = box(r), mid = o / 2, w = r.width, h = r.height;
    const spots = [0.25, 0.5, 0.75].flatMap((f) => [['上', q.l + w * f, q.t - mid], ['下', q.l + w * f, q.b + mid], ['左', q.l - mid, q.t + h * f], ['右', q.r + mid, q.t + h * f]]);
    const hit = {};
    const clips = [...clippers(el)];
    for (const [name, x, y] of spots) {
      if (clips.some((c) => c.x && (x < c.inner.l || x > c.inner.r) || c.y && (y < c.inner.t || y > c.inner.b))) continue;   // 这一点已经被切掉，上面报过了
      const top = document.elementsFromPoint(x, y).find((t) => t !== document.documentElement && (paints(t, css(t)) && alphaOf(css(t).backgroundColor) > 0.5 || /^(IMG|VIDEO|IFRAME)$/.test(t.tagName)));
      if (!top || top.contains(el) || el.contains(top)) continue;
      const size = top.getBoundingClientRect(); if (Math.max(size.width, size.height) <= 28) continue;                              // 压在边上的小圆点、角标是有意的
      if (clips.some((c) => c.pan && !c.el.querySelector('.react-flow__viewport')?.contains(top))) continue;                        // 画布拖到了浮着的面板下面
      /* 连它自己都盖住一大块的，是上面开了一层东西，不是描边被邻居压住 */
      const over = cut(q, box(top.getBoundingClientRect()));
      if (!empty(over) && (over.r - over.l) * (over.b - over.t) > w * h * 0.25) continue;
      let root = el.parentElement; while (root && !root.contains(top)) root = root.parentElement;
      const mine = level(el, root), other = level(top, root), later = Boolean(el.compareDocumentPosition(top) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (other > mine || (other === mine && later && (other > -0.5 || !ring(s)))) hit[name] = top;
    }
    for (const [name, top] of Object.entries(hit)) report('描边被旁边的盖住', el, top, name, o, grow(q, { l: o, t: o, r: o, b: o }));
  };

  const roots = opts.only ? [...document.querySelectorAll(opts.only)] : [...document.querySelectorAll(opts.scope)];
  const list = new Set();
  for (const root of roots) {
    list.add(root);
    for (const el of root.querySelectorAll('*')) list.add(el);
    if (opts.only) for (const el of root.parentElement?.children ?? []) list.add(el);
    /* 点进输入框，亮起来的常常是外面那个框 */
    if (opts.focused) for (let up = root.parentElement; up && up !== document.body; up = up.parentElement) if (ring(css(up)) > 0) list.add(up);
  }
  for (const el of list) {
    if (el.namespaceURI.includes('svg') && el.tagName.toLowerCase() !== 'svg' || !visible(el)) continue;
    const s = css(el);
    if (paints(el, s)) { check(el); checkCorners(el); }
    if ([...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) checkText(el);
    if (ring(s) > 0 || /0px 0px 0px/.test(s.boxShadow)) checkCovered(el);
  }
  return { found, excused, scanned: list.size };
};

/** 每个竖着滚的区域滚到头，看最后一个能点的有没有被底部的东西压住 */
export const BOTTOM_FN = (scope) => {
  const out = [], ok = (el) => { const s = getComputedStyle(el), r = el.getBoundingClientRect(); return s.visibility !== 'hidden' && Number(s.opacity) > 0.05 && r.width > 4 && r.height > 4; };
  for (const box of [...document.querySelectorAll(scope)].flatMap((root) => [root, ...root.querySelectorAll('*')])) {
    if (!/auto|scroll/.test(getComputedStyle(box).overflowY) || box.scrollHeight <= box.clientHeight + 4 || box.clientHeight < 40 || !ok(box)) continue;
    const frame0 = box.getBoundingClientRect(), mid = document.elementFromPoint(frame0.left + frame0.width / 2, frame0.top + Math.min(frame0.height, innerHeight - frame0.top) / 2);
    if (!mid || !box.contains(mid)) continue;                       // 上面开着别的东西
    /* 外面套着的也滚到头：人会接着往下滑 */
    const outer = []; for (let at = box; at; at = at.parentElement) if (at === box || /auto|scroll/.test(getComputedStyle(at).overflowY)) outer.push([at, at.scrollTop]);
    box.style.scrollBehavior = 'auto'; for (const [at] of outer) at.scrollTop = at.scrollHeight;
    const frame = box.getBoundingClientRect(), last = [...box.querySelectorAll('button, a[href], input, textarea, p, li, strong')].filter(ok).filter((el) => el.getBoundingClientRect().bottom <= frame.bottom + 1 && el.getBoundingClientRect().top >= frame.top).sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0];
    if (last) {
      const r = last.getBoundingClientRect(), x = r.left + Math.min(r.width / 2, 60), y = r.bottom - Math.min(6, r.height / 3), top = document.elementFromPoint(x, y);
      const floats = (el) => { for (let at = el; at && at !== box; at = at.parentElement) if (/fixed|sticky/.test(getComputedStyle(at).position)) return true; return false; };
      if (top && !last.contains(top) && !top.contains(last) && (!box.contains(top) || floats(top))) out.push({ rule: '滚到头，最后一项被压住', what: `${last.tagName.toLowerCase()}.${String(last.className).split(' ')[0]}`, words: last.innerText.trim().slice(0, 18), by: `${top.tagName.toLowerCase()}.${String(top.className).split(' ')[0]}`, side: '下', px: Math.round(r.bottom - top.getBoundingClientRect().top), more: '', at: { l: r.left, t: r.top, r: r.right, b: r.bottom } });
    }
    for (const [at, was] of outer) at.scrollTop = was;
  }
  return out;
};

/** 选中以后：它自己和外圈要整个露出来，也不能压在浮层下面。比窗口还大的方向不算 */
export const SELECTED_FN = (only) => {
  const el = document.querySelector(only); if (!el) return [];
  const r = el.getBoundingClientRect(), out = [];
  if (r.width < 4 || r.height < 4) return out;                                   // 点完就收起来了
  const tell = (rule, by, side, px) => out.push({ rule, what: `${el.tagName.toLowerCase()}.${String(el.className?.baseVal ?? el.className).split(' ')[0]}`, words: (el.innerText ?? '').trim().replace(/\s+/g, ' ').slice(0, 18), by, side, px: Math.round(px * 10) / 10, more: '', at: { l: r.left, t: r.top, r: r.right, b: r.bottom } });
  const name = (at) => `${at.tagName.toLowerCase()}.${String(at.className?.baseVal ?? at.className).split(' ')[0]}`;
  const frame = (el.closest('.react-flow, [data-pannable]') ?? document.documentElement).getBoundingClientRect();
  const view = { l: Math.max(0, frame.left), t: Math.max(0, frame.top), r: Math.min(innerWidth, frame.right), b: Math.min(innerHeight, frame.bottom) };
  if (r.width < view.r - view.l) { if (view.l - r.left > 2) tell('选中的没有整个露出来', '窗口', '左', view.l - r.left); if (r.right - view.r > 2) tell('选中的没有整个露出来', '窗口', '右', r.right - view.r); }
  if (r.height < view.b - view.t) { if (view.t - r.top > 2) tell('选中的没有整个露出来', '窗口', '上', view.t - r.top); if (r.bottom - view.b > 2) tell('选中的没有整个露出来', '窗口', '下', r.bottom - view.b); }
  const spots = [['上', r.left + r.width / 2, r.top + 4], ['下', r.left + r.width / 2, r.bottom - 4], ['左', r.left + 4, r.top + r.height / 2], ['右', r.right - 4, r.top + r.height / 2]];
  for (const [side, x, y] of spots) {
    if (x < view.l || x > view.r || y < view.t || y > view.b) continue;
    const top = document.elementFromPoint(x, y);
    if (!top || el.contains(top) || top.contains(el)) continue;
    /* 只认浮在外面的一层：同一组里的邻居挨着是正常的 */
    let root = el.parentElement; while (root && !root.contains(top)) root = root.parentElement;
    let float = top; while (float && float !== root && !/absolute|fixed|sticky/.test(getComputedStyle(float).position)) float = float.parentElement;
    const f = float?.getBoundingClientRect();
    if (float && float !== root && Math.max(f.width, f.height) > 28 && !float.matches('[role=dialog], [role=dialog] *')) tell('选中的被浮层盖住', name(float), side, 4);
  }
  return out;
};

/** 字：缩放以后不到 9 像素的读不了；几段字叠在同一个地方的没法读 */
export const TEXT_FN = (scope) => {
  const out = [], rows = [], num = (v) => parseFloat(v) || 0;
  const seen = (el) => { for (let at = el; at; at = at.parentElement) { const s = getComputedStyle(at); if (s.display === 'none' || s.visibility === 'hidden' || num(s.opacity) < 0.15) return false; } return true; };
  const solid = (el, root) => { for (let at = el; at && at !== root; at = at.parentElement) { const s = getComputedStyle(at), m = /rgba?\(([^)]+)\)/.exec(s.backgroundColor), p = m?.[1].split(/[\s,/]+/) ?? []; if (s.backgroundImage !== 'none' || (m && (p.length < 4 || num(p[3]) > 0.5)) || (!m && !/transparent/.test(s.backgroundColor))) return true; } return false; };
  /* 滚走了、被裁掉的部分看不见，不算 */
  const shown = (el, q) => { let l = Math.max(0, q.left), t = Math.max(0, q.top), r = Math.min(innerWidth, q.right), b = Math.min(innerHeight, q.bottom); for (let at = el; at && at !== document.body; at = at.parentElement) { const s = getComputedStyle(at); if (s.overflowX === 'visible' && s.overflowY === 'visible') continue; const c = at.getBoundingClientRect(); l = Math.max(l, c.left); t = Math.max(t, c.top); r = Math.min(r, c.right); b = Math.min(b, c.bottom); } return { left: l, top: t, right: r, bottom: b, width: r - l, height: b - t }; };
  const label = (el) => `${el.tagName.toLowerCase()}.${String(el.className?.baseVal ?? el.className).trim().split(/\s+/).slice(0, 2).join('.')}`;
  const tell = (rule, el, by, px, r) => out.push({ rule, what: label(el), words: el.textContent.trim().slice(0, 18), by, side: '', px: Math.round(px * 10) / 10, more: '', at: { l: r.left, t: r.top, r: r.right, b: r.bottom } });
  for (const root of document.querySelectorAll(scope)) {
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode(); node; node = walk.nextNode()) {
      const el = node.parentElement, text = node.textContent.trim();
      if (text.length < 2 || !el || el.closest('[aria-hidden=true], .sr-only, svg defs') || !seen(el)) continue;
      const range = document.createRange(); range.selectNodeContents(node); const r = shown(el, range.getBoundingClientRect());
      if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
      const box = el.getBoundingClientRect(), size = num(getComputedStyle(el).fontSize) * (el.offsetWidth ? box.width / el.offsetWidth : 1);
      if (size < 8.9) tell('字太小', el, '', size, r);
      rows.push({ el, r });
    }
  }
  for (let a = 0; a < rows.length && rows.length < 1500; a++) for (let b = a + 1; b < rows.length; b++) {
    const A = rows[a], B = rows[b]; if (A.el.contains(B.el) || B.el.contains(A.el)) continue;
    const w = Math.min(A.r.right, B.r.right) - Math.max(A.r.left, B.r.left), h = Math.min(A.r.bottom, B.r.bottom) - Math.max(A.r.top, B.r.top);
    if (w < 8 || h < 6 || w * h < 0.4 * Math.min(A.r.width * A.r.height, B.r.width * B.r.height)) continue;
    let root = A.el.parentElement; while (root && !root.contains(B.el)) root = root.parentElement;
    if (solid(A.el, root) || solid(B.el, root)) continue;                        // 中间隔着一层底色，是正常的上下层
    const x = Math.max(A.r.left, B.r.left) + w / 2, y = Math.max(A.r.top, B.r.top) + h / 2, top = document.elementFromPoint(x, y);
    if (top && !root.contains(top)) continue;                                    // 两段都在别的东西下面
    tell('两段字叠在一起', A.el, label(B.el), h, A.r);
  }
  return out;
};

/** 系统要求减少动态时，还有没有东西在移动。小于 32 像素的等待图标不算 */
export const MOVING_FN = async (scope) => {
  const out = [], names = /^(transform|translate|rotate|scale|left|top|right|bottom|backgroundPosition.*|offset.*|width|height|margin.*)$/;
  for (const a of document.getAnimations()) {
    const el = a.effect?.target, timing = a.effect?.getComputedTiming?.(); if (!el || a.playState !== 'running' || timing?.iterations !== Infinity || !el.closest(scope)) continue;
    const r = el.getBoundingClientRect();
    if (Math.max(r.width, r.height) < 32 || !a.effect.getKeyframes().some((k) => Object.keys(k).some((key) => names.test(key)))) continue;
    out.push({ rule: '要求减少动态，还在动', what: `${el.tagName.toLowerCase()}.${String(el.className?.baseVal ?? el.className).split(' ')[0]}`, words: '', by: a.animationName ?? '', side: '', px: Math.round(r.width), more: '', at: { l: r.left, t: r.top, r: r.right, b: r.bottom } });
  }
  return out;
};

/** 手机上打字：输入框和它旁边的按钮要留在剩下的那半截屏幕里 */
export const TYPING_FN = (only) => {
  const el = document.querySelector(only); if (!el) return [];
  const r = el.getBoundingClientRect(), what = `${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]}`, words = (el.placeholder || el.getAttribute('aria-label') || '').slice(0, 18), at = { l: r.left, t: r.top, r: r.right, b: r.bottom };
  if (r.bottom > innerHeight + 2 || r.top < -2 && r.height < innerHeight) return [{ rule: '打字时输入框不在屏幕里', what, words, by: '手机键盘', side: r.top < 0 ? '上' : '下', px: Math.round(Math.max(r.bottom - innerHeight, -r.top)), more: '', at }];
  let box = el.parentElement, near = [];
  for (let n = 0; box && n < 4 && !near.length; n += 1, box = box.parentElement) near = [...box.querySelectorAll('button')].filter((b) => { const q = b.getBoundingClientRect(); return q.width > 4 && b.innerText.trim() && Math.abs(q.bottom - r.bottom) < 240; });
  if (near.length && near.every((b) => b.getBoundingClientRect().bottom > innerHeight + 2)) return [{ rule: '打字时旁边的按钮被键盘盖住', what, words, by: near[0].innerText.trim().slice(0, 12), side: '下', px: Math.round(near[0].getBoundingClientRect().bottom - innerHeight), more: '', at }];
  return [];
};

/** 这一屏的指纹：内容，加上会作用到它的每一条样式（含悬停、聚焦、按下）。指纹没变，就不用再逐个控件试一遍 */
export const PRINT_FN = (scope) => {
  const rules = [], bare = /::?(hover|focus-visible|focus-within|focus|active|before|after|placeholder|selection|disabled|checked|-webkit-[\w-]+|-moz-[\w-]+)\b/g;
  const read = (list, wrap) => { for (const rule of list) { if (rule.selectorText) { let hit; try { hit = document.querySelector(rule.selectorText.replace(bare, '') || '*'); } catch { hit = true; } if (hit) rules.push(wrap + rule.cssText); } else if (rule.cssRules) read(rule.cssRules, `${wrap}${rule.conditionText ?? rule.name ?? ''}|`); } };
  for (const sheet of document.styleSheets) { try { read(sheet.cssRules, ''); } catch { /* 读不到的外部样式 */ } }
  return [...document.querySelectorAll(scope)].map((el) => el.outerHTML).join('').replace(/\s(data-edge)="\d+"/g, '').replace(/[:«_]r[0-9a-z]+[:»_]/g, '') + rules.join('');
};

/**
 * 375px 移动端美学比例硬公约机检（全仓公共底座 .design/mobile-common · M-01 ~ M-11 · Apple HIG 对齐）。
 * 整段可送进页面执行（不引用外部变量），量出九项客观比例与秩序指标：
 * 1. 顶部栏 + 工具条总高 <= 112；
 * 2. 行内/分页/工具栏按钮视觉高度 <= 38（豁免底部全宽主 CTA）；
 * 3. 字阶单调性（禁止正文字号/指标字号反超同区块标题）；
 * 4. 首屏上部（y <= 220）禁止出现重复图标按钮（如双刷新图标）；
 * 5. 禁止裸露原生字符三角 ▶/▼/▸/▾（统一使用线性 SVG 图标）；
 * 6. 单左对齐基线收敛（375 视口内顶级块左边界漂移档数 <= 3）；
 * 7. 单搜索铁律（375 首屏可见搜索/过滤输入框 <= 1，禁双搜索框套娃）；
 * 8. 多页签禁折行（[role="tablist"] 内页签不得折出 >= 2 行）；
 * 9. 单屏实心主 CTA <= 1（禁止卡片列表重复堆砌多颗高饱和主按钮）。
 */
export const MOBILE_AESTHETIC_FN = (scope = 'body', opts = {}) => {
  const maxHeaderBudget = Number(opts.maxHeaderBudget ?? 112);
  const maxInlineButtonHeight = Number(opts.maxInlineButtonHeight ?? 38);
  const maxBottomCtaHeight = Number(opts.maxBottomCtaHeight ?? 48);
  const fullWidthRatio = Number(opts.fullWidthRatio ?? 0.72);
  const topBandMaxY = Number(opts.topBandMaxY ?? 220);
  const maxBaselineBuckets = Number(opts.maxBaselineBuckets ?? 3);
  const maxPrimaryCtas = Number(opts.maxPrimaryCtas ?? 1);

  const root = typeof scope === 'string' ? document.querySelector(scope) : scope;
  if (!root) {
    return {
      passed: false,
      status: 'missing_target',
      score: 0,
      total: 9,
      metrics: { targetFound: false, scope: typeof scope === 'string' ? scope : null },
      issues: [{
        ruleId: 'M-00-MISSING-TARGET',
        severity: 'error',
        summary: `未找到移动端审计目标容器（${typeof scope === 'string' ? scope : 'element'}），已按未通过处理以防止静默放行`,
      }],
    };
  }

  const num = (v) => parseFloat(v) || 0;
  const visible = (el) => {
    for (let at = el; at && at !== document.documentElement; at = at.parentElement) {
      if (at.hidden || at.getAttribute?.('aria-hidden') === 'true') return false;
      const s = getComputedStyle(at);
      if (s.display === 'none' || s.visibility === 'hidden' || num(s.opacity) < 0.05) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const isVisuallyHidden = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const cls = typeof el.getAttribute === 'function' ? (el.getAttribute('class') || '') : '';
    if (/\bsr-only\b|\bvisually-hidden\b/.test(cls)) return true;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || num(s.opacity) < 0.05) return true;
    if (s.position === 'absolute' && (num(s.width) <= 1 || num(s.height) <= 1)) return true;
    return false;
  };
  const visibleText = (el) => {
    let acc = '';
    const walk = (n) => {
      for (const c of n.childNodes || []) {
        if (c.nodeType === 3) {
          acc += c.textContent || '';
        } else if (c.nodeType === 1) {
          const tag = c.tagName.toLowerCase();
          if (tag === 'svg' || tag === 'title' || tag === 'desc' || c.hidden || c.getAttribute?.('aria-hidden') === 'true' || isVisuallyHidden(c)) continue;
          walk(c);
        }
      }
    };
    walk(el);
    return acc.trim();
  };
  const label = (el) => {
    const id = el.getAttribute?.('data-testid') || el.getAttribute?.('aria-label') || '';
    const txt = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 20);
    return `${el.tagName.toLowerCase()}${id ? `[${id}]` : ''}${txt ? `(${txt})` : ''}`;
  };

  const rootRect = root.getBoundingClientRect();
  const winW = typeof innerWidth === 'number' && innerWidth > 0 ? innerWidth : 375;
  const winH = typeof innerHeight === 'number' && innerHeight > 0 ? innerHeight : 812;
  const vpW = rootRect.width > 0 ? Math.min(rootRect.width, winW) : winW;
  const vpH = rootRect.height > 0 ? Math.min(rootRect.height, winH) : winH;
  const rootTop = Math.max(rootRect.top || 0, 0);
  const issues = [];

  // 1. 顶栏与工具条总高预算（<= 112），区分页面级顶栏与区块内标题栏，仅统计顶部连续叠层栏栈
  const isExplicitPageChrome = (el) =>
    Boolean(
      el.hasAttribute?.('data-mobile-header') ||
      el.hasAttribute?.('data-mobile-toolbar') ||
      el.getAttribute?.('role') === 'banner' ||
      (el.getAttribute?.('class') || '').split(/\s+/).includes('cds-topbar'),
    );
  const candidateHeaders = [...root.querySelectorAll('header, [role="banner"], .cds-topbar, [data-mobile-header], [data-mobile-toolbar], [role="tablist"], [role="toolbar"]')].filter((el) => {
    if (!visible(el)) return false;
    const anc = el.closest?.('section, article, main, [role="tabpanel"]');
    if (!isExplicitPageChrome(el) && anc && anc !== root && root.contains(anc)) return false;
    const r = el.getBoundingClientRect();
    return (r.top - rootTop) <= maxHeaderBudget + 80 && r.height > 0;
  }).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
  const headerEls = [];
  let stackBottom = rootTop;
  for (const el of candidateHeaders) {
    const r = el.getBoundingClientRect();
    if (headerEls.length === 0) {
      headerEls.push(el);
      stackBottom = r.bottom;
    } else if (r.top <= stackBottom + 16) {
      headerEls.push(el);
      stackBottom = Math.max(stackBottom, r.bottom);
    }
  }
  if (headerEls.length > 0) {
    let grew = true;
    while (grew) {
      grew = false;
      for (const el of root.querySelectorAll('div, nav')) {
        if (headerEls.includes(el) || !visible(el)) continue;
        if (headerEls.some((h) => h.contains(el) || el.contains(h))) continue;
        const anc = el.closest?.('section, article, form, table, ul, ol');
        if (anc && anc !== root && root.contains(anc)) continue;
        const r = el.getBoundingClientRect();
        const isAdjacent = r.top >= stackBottom - 2 && r.top <= stackBottom + 8;
        const isBarSized = r.width >= vpW * 0.8 && r.height >= 28 && r.height <= 88;
        const hasBarHint = Boolean(el.querySelector('button, [role="button"], select, input')) || num(getComputedStyle(el).borderBottomWidth) > 0;
        if (isAdjacent && isBarSized && hasBarHint) {
          headerEls.push(el);
          stackBottom = Math.max(stackBottom, r.bottom);
          grew = true;
        }
      }
    }
  }
  let headerStackHeight = 0;
  if (headerEls.length > 0) {
    const minTop = Math.min(...headerEls.map((el) => el.getBoundingClientRect().top));
    const maxBottom = Math.max(...headerEls.map((el) => el.getBoundingClientRect().bottom));
    headerStackHeight = Math.round(maxBottom - minTop);
    if (headerStackHeight > maxHeaderBudget) {
      issues.push({
        ruleId: 'M-02-HEADER-BUDGET',
        rule: '顶部栏与工具条叠层过高',
        measured: headerStackHeight,
        limit: maxHeaderBudget,
        what: headerEls.map(label).slice(0, 4).join(' + '),
      });
    }
  }

  // 2. 行内/分页/工具栏按钮视觉高度（<= 38）：仅豁免位于屏幕下半区（或显式标记 data-mobile-primary-cta）
  //    且高度 <= 48、非页头/工具栏内的底部全宽主 CTA，严禁任意宽按钮或超高按钮绕过拦截。
  const bloatedButtons = [];
  for (const btn of root.querySelectorAll('button, [role="button"]')) {
    if (!visible(btn) || btn.hasAttribute('data-allow-tall-cta')) continue;
    if (btn.closest('[role="listbox"], [role="menu"], [data-mobile-sheet-list]')) continue;
    const r = btn.getBoundingClientRect();
    const inHeaderChrome = Boolean(btn.closest('header, [role="banner"], .cds-topbar, [data-mobile-header], [data-mobile-toolbar], [role="toolbar"]'));
    const isBottomFullWidthCta =
      !inHeaderChrome &&
      r.width >= vpW * fullWidthRatio &&
      r.height <= maxBottomCtaHeight &&
      ((r.top - rootTop) >= vpH * 0.55 || btn.hasAttribute('data-mobile-primary-cta'));
    if (!isBottomFullWidthCta && r.height > maxInlineButtonHeight) {
      bloatedButtons.push({ what: label(btn), height: Math.round(r.height), width: Math.round(r.width) });
    }
  }
  if (bloatedButtons.length > 0) {
    issues.push({
      ruleId: 'M-03-BLOATED-BUTTON',
      rule: '行内或次级按钮视觉高度超标（应 32-36 外观 + 44 透明触区）',
      measured: Math.max(...bloatedButtons.map((b) => b.height)),
      limit: maxInlineButtonHeight,
      what: bloatedButtons.slice(0, 4).map((b) => `${b.what}=${b.height}`).join(', '),
    });
  }

  // 3. 字阶单调性：同时扫描根容器直属内容与每个独立 section/article，按最近所属容器划分标题与正文，
  //    避免新增合规子区块屏蔽根容器倒挂，也不受嵌套 h4/h5/h6 微标题误伤。
  const typeInversions = [];
  const containers = [...root.querySelectorAll('section, article, [data-mobile-section]')].filter(visible);
  const scanContainers = containers.includes(root) ? containers : [root, ...containers];
  const nearestSection = (el) => {
    for (let at = el.parentElement; at && at !== root; at = at.parentElement) {
      if (containers.includes(at)) return at;
    }
    return root;
  };
  for (const sec of scanContainers) {
    const ownedHeadings = [...sec.querySelectorAll('h1, h2, h3, [data-section-title]')].filter(
      (h) => visible(h) && nearestSection(h) === sec,
    );
    if (ownedHeadings.length === 0) continue;
    const ownerHeadingSize = Math.max(...ownedHeadings.map((h) => num(getComputedStyle(h).fontSize)));
    if (ownerHeadingSize <= 0) continue;
    for (const child of sec.querySelectorAll('p, span, div, button, li')) {
      if (!visible(child) || nearestSection(child) !== sec) continue;
      if (ownedHeadings.some((h) => h === child || h.contains(child) || child.contains(h))) continue;
      const directText = [...child.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
      if (!directText) continue;
      const fs = num(getComputedStyle(child).fontSize);
      if (fs > ownerHeadingSize + 1.5) {
        typeInversions.push({ what: label(child), bodySize: Math.round(fs * 10) / 10, headingSize: Math.round(ownerHeadingSize * 10) / 10 });
      }
    }
  }
  if (typeInversions.length > 0) {
    issues.push({
      ruleId: 'M-04-TYPE-INVERSION',
      rule: '正文字号或按钮字号反超所属区块标题（字阶倒挂）',
      measured: typeInversions.length,
      limit: 0,
      what: typeInversions.slice(0, 4).map((t) => `${t.what}:${t.bodySize}>${t.headingSize}`).join(', '),
    });
  }

  // 4. 首屏上部重复动作图标（如上下双刷新图标）：使用可见文本判定，不被 sr-only 或 SVG <title> 蒙蔽
  const topIconSigs = new Map();
  const duplicateIcons = [];
  for (const btn of root.querySelectorAll('button, [role="button"]')) {
    if (!visible(btn)) continue;
    const r = btn.getBoundingClientRect();
    if ((r.top - rootTop) > topBandMaxY) continue;
    const txt = visibleText(btn);
    const svg = btn.querySelector('svg');
    if (txt.length > 0 || !svg) continue;
    const sig = btn.getAttribute('data-icon-name') || [...svg.querySelectorAll('path, circle, line, polyline, polygon, rect, ellipse')].map((p) => {
      const tag = p.tagName.toLowerCase();
      const attrs = ['d', 'points', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'width', 'height']
        .map((k) => {
          const v = p.getAttribute(k);
          return v != null ? `${k}=${v}` : '';
        })
        .filter(Boolean)
        .join(',');
      return attrs ? `${tag}(${attrs})` : tag;
    }).join('|');
    if (!sig) continue;
    const prev = topIconSigs.get(sig);
    if (prev) duplicateIcons.push(`${prev} <-> ${label(btn)}`);
    else topIconSigs.set(sig, label(btn));
  }
  if (duplicateIcons.length > 0) {
    issues.push({
      ruleId: 'M-02-DUPLICATE-ICON',
      rule: '首屏上部出现重复动作图标',
      measured: duplicateIcons.length,
      limit: 0,
      what: duplicateIcons.slice(0, 3).join('; '),
    });
  }

  // 5. 裸露原生字符三角 ▶ / ▼ / ▸ / ▾
  const rawTriHits = [];
  const rawTriRe = /[▶▼▸▾►◄]/;
  for (const el of root.querySelectorAll('summary, button, span, div, p, a')) {
    if (!visible(el)) continue;
    const directText = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('');
    if (rawTriRe.test(directText)) rawTriHits.push(label(el));
  }
  if (rawTriHits.length > 0) {
    issues.push({
      ruleId: 'M-06-RAW-TRIANGLE',
      rule: '混用原生字符三角（应统一使用 Lucide Chevron 线性图标）',
      measured: rawTriHits.length,
      limit: 0,
      what: rawTriHits.slice(0, 4).join(', '),
    });
  }

  // 6. 左对齐基线漂移档数（375 视口顶级区块左缘按 4px 桶聚类，超过 3 档即漂移）
  const leftBuckets = new Set();
  for (const el of root.querySelectorAll('header, section, article, h1, h2, h3, [data-mobile-header], [data-mobile-toolbar], [data-mobile-block]')) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < vpW * 0.45) continue;
    const relLeft = Math.round((r.left - rootRect.left) / 4) * 4;
    if (relLeft >= 0 && relLeft <= vpW * 0.3) leftBuckets.add(relLeft);
  }
  if (leftBuckets.size > maxBaselineBuckets) {
    issues.push({
      ruleId: 'M-05-BASELINE-DRIFT',
      rule: '同屏左对齐基线漂移过多',
      measured: leftBuckets.size,
      limit: maxBaselineBuckets,
      what: `left buckets: ${[...leftBuckets].sort((a, b) => a - b).join(', ')}`,
    });
  }

  // 7. 单搜索铁律（M-07）：首屏可视范围内严禁出现 >= 2 个搜索或过滤输入框
  const searchInputs = [];
  const searchHintRe = /搜|过滤|search|filter/i;
  for (const el of root.querySelectorAll('input, [role="searchbox"]')) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom <= rootTop || r.top >= rootTop + vpH) continue;
    const typ = (el.getAttribute('type') || '').toLowerCase();
    if (typ === 'hidden' || typ === 'checkbox' || typ === 'radio' || typ === 'submit' || typ === 'button') continue;
    const isSearch =
      typ === 'search' ||
      el.getAttribute('role') === 'searchbox' ||
      searchHintRe.test(`${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''}`);
    if (isSearch) searchInputs.push(label(el));
  }
  if (searchInputs.length > 1) {
    issues.push({
      ruleId: 'M-07-DOUBLE-SEARCH',
      rule: '同屏出现多个搜索或过滤输入框（375 移动端只允许唯一搜索入口）',
      measured: searchInputs.length,
      limit: 1,
      what: searchInputs.slice(0, 4).join(', '),
    });
  }

  // 8. 多页签禁折行（M-08）：横向 [role="tablist"] / [data-mobile-tabs] 内部页签不得换行成 >= 2 行；
  //    显式纵向导航（aria-orientation="vertical" / flex-direction: column / 单列垂直排列）不误报。
  const wrappedTablists = [];
  for (const list of root.querySelectorAll('[role="tablist"], [data-mobile-tabs]')) {
    if (!visible(list)) continue;
    if (list.getAttribute('aria-orientation') === 'vertical') continue;
    const listStyle = getComputedStyle(list);
    if ((listStyle.flexDirection || '').startsWith('column')) continue;
    const tabs = [...list.querySelectorAll('[role="tab"], button, a')].filter(visible);
    if (tabs.length < 2) continue;
    const tops = tabs.map((t) => Math.round(t.getBoundingClientRect().top));
    const lefts = tabs.map((t) => Math.round(t.getBoundingClientRect().left));
    const isMultiRow = Math.max(...tops) - Math.min(...tops) >= 20;
    const hasHorizontalSpread = Math.max(...lefts) - Math.min(...lefts) >= 16;
    if (isMultiRow && hasHorizontalSpread) {
      wrappedTablists.push(`${label(list)}(${tabs.length}项折行)`);
    }
  }
  if (wrappedTablists.length > 0) {
    issues.push({
      ruleId: 'M-08-WRAPPED-TABS',
      rule: '移动端页签栏折成多行（超过 4 项须单行无滚条横滑，严禁折行吃首屏）',
      measured: wrappedTablists.length,
      limit: 0,
      what: wrappedTablists.slice(0, 3).join(', '),
    });
  }

  // 9. 单屏实心主 CTA <= 1（M-09）：覆盖 CDS/MAP/LLMGW 真实主按钮类（含 bg-primary / ep-button--primary /
  //    cr-button-primary / map-btn-primary / is-primary 等），严格排除 bg-primary/10 等半透明软底变体。
  const primaryCtas = [];
  const primaryClassRe = /(?:^|\s)(?:bg-primary|ep-button--primary|ep-button-primary|cr-button-primary|map-btn-primary|btn-primary|is-primary|cds-btn-primary|primary-cta)(?:\s|$)/;
  for (const el of root.querySelectorAll('button, a, [role="button"]')) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom <= rootTop || r.top >= rootTop + vpH) continue;
    const cls = el.getAttribute('class') || '';
    const isPrimary =
      el.hasAttribute('data-primary-cta') ||
      el.hasAttribute('data-mobile-primary-cta') ||
      el.getAttribute('data-variant') === 'primary' ||
      el.getAttribute('data-tone') === 'primary' ||
      primaryClassRe.test(cls);
    if (isPrimary) primaryCtas.push(label(el));
  }
  if (primaryCtas.length > maxPrimaryCtas) {
    issues.push({
      ruleId: 'M-09-MULTI-PRIMARY-CTA',
      rule: '首屏出现多颗实心主操作按钮（列表内按钮应降级浅底或轻描边）',
      measured: primaryCtas.length,
      limit: maxPrimaryCtas,
      what: primaryCtas.slice(0, 4).join(', '),
    });
  }

  const total = 9;
  const score = Math.max(0, total - issues.length);
  return {
    passed: issues.length === 0,
    score,
    total,
    metrics: {
      headerStackHeight,
      bloatedButtonCount: bloatedButtons.length,
      typeInversionCount: typeInversions.length,
      duplicateIconCount: duplicateIcons.length,
      rawTriangleCount: rawTriHits.length,
      leftBaselineBucketCount: leftBuckets.size,
      searchInputCount: searchInputs.length,
      wrappedTablistCount: wrappedTablists.length,
      primaryCtaCount: primaryCtas.length,
    },
    issues,
  };
};
