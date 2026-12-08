/**
 * 边缘检查的判据：一个东西实际画到的范围，有没有被外面哪一层切掉。
 *
 * 量的是画出来的范围，不是盒子：边框、描边加偏移、外阴影、伸到外面的角标、放大以后的尺寸都算。
 * 滚动到外面是正常的，所以滚动区按「滚到头还看不看得到」判；切得掉又滚不出来的才报。
 * 这里的 EDGE_FN 在页面里执行，不引用外面的变量。跑法和报告在 edge-audit.mjs。
 */

/** 有意这样画的，逐条写明原因。选择器对上「被切的」和「切它的」才算 */
export const ALLOW = [
  { what: '.emw-cover .emw-planet', by: '.emw-cover', why: '历史封面是一张画，行星有意伸出画框' },
  { what: '.emw-hero-fx > img', by: '.emw-hero-fx', why: '首页垫底的静态图，四周本来就渐隐到看不见' },
  { what: '.emw-ignite, .emw-hero-fx', by: '.emw', why: '首页的太阳跟着内容一起滚走' },
];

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
