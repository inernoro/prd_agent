// 保持为可直接 page.evaluate 的函数。原型和已登录的预览都量浏览器实际画出的 CSS 像素。
// 只读，不触发点击，不返回正文、输入值或数据格的 title。
export function probeMobileReadability() {
  // checkVisibility 不判断祖先滚动区的裁切。求每层和视口共同可见的矩形。
  const viewport = { top: 0, bottom: innerHeight, left: 0, right: innerWidth };
  const cache = new WeakMap();
  // 定位弹层可以越过中间的滚动区。沿浏览器实际选择的定位包含块走，
  // 固定到视口时 offsetParent 为 null，受 transform 约束时仍需检查该层。
  const clipParent = (el) => el instanceof HTMLElement && /^(absolute|fixed)$/.test(getComputedStyle(el).position)
    ? el.offsetParent : el.parentElement;
  // 内联 svg 自身仍有视口，不能像普通行内文字一样跳过。
  const clips = (el, style) => style.display !== 'contents' && (style.display !== 'inline' || el instanceof SVGSVGElement);
  const contentBounds = (el) => {
    if (!el || el === document.documentElement) return viewport;
    if (cache.has(el)) return cache.get(el);
    const style = getComputedStyle(el);
    // 窄屏表格只给读屏软件的表头。按实际裁剪判断，宽屏重新显示后照常检查。
    // clip 只作用于绝对定位元素，clip-path 也作用于普通流里的聚焦后显示按钮。
    const clipped = style.clipPath === 'inset(50%)' ||
      (/^(absolute|fixed)$/.test(style.position) && style.clip === 'rect(0px, 0px, 0px, 0px)');
    let value = contentBounds(clipParent(el));
    if (clipped) value = { top: 0, bottom: 0, left: 0, right: 0 };
    else if ((style.overflowY !== 'visible' || style.overflowX !== 'visible') && clips(el, style)) {
      const box = el.getBoundingClientRect();
      const top = box.top + el.clientTop, left = box.left + el.clientLeft;
      value = { ...value };
      if (style.overflowY !== 'visible') {
        value.top = Math.max(value.top, top);
        value.bottom = Math.min(value.bottom, top + el.clientHeight);
      }
      if (style.overflowX !== 'visible') {
        value.left = Math.max(value.left, left);
        value.right = Math.min(value.right, left + el.clientWidth);
      }
    }
    cache.set(el, value);
    return value;
  };
  const painted = (el) => {
    if (el.closest('[inert], [aria-hidden="true"], [hidden]')) return false;
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    return true;
  };
  const visible = (el) => {
    if (!painted(el)) return false;
    const box = el.getBoundingClientRect(), bounds = contentBounds(el);
    return box.width > 0 && box.height > 0 && Math.min(box.bottom, bounds.bottom) > Math.max(box.top, bounds.top);
  };
  const layers = [...document.querySelectorAll('dialog:modal, [aria-modal="true"]')].filter(visible);
  const root = layers.at(-1) ?? document.body;
  const controls = [], charts = [], deferred = [];
  const selector = 'button, a[href], summary, input, select, textarea, [role="button"], [role="tab"], [role="menuitem"]';
  const point = (box) => `(${Math.round(box.left)},${Math.round(box.top)})`;
  const horizontalClip = (el, box) => {
    // 逐层看真实裁剪边。页签轨道能横滑，内部过宽且滑不全的单个控件仍需报告。
    for (let parent = clipParent(el); parent && parent !== document.body; parent = clipParent(parent)) {
      const style = getComputedStyle(parent);
      if (style.overflowX === 'visible' || !parent.clientWidth) continue;
      const left = parent.getBoundingClientRect().left + parent.clientLeft;
      if (box.left >= left - 1 && box.right <= left + parent.clientWidth + 1) continue;
      if (/^(auto|scroll)$/.test(style.overflowX) && parent.scrollWidth > parent.clientWidth &&
          box.width <= parent.clientWidth + 1) return 'scroll';
      return 'clip';
    }
    return box.left < -1 || box.right > innerWidth + 1 ? 'clip' : '';
  };
  const hits = (el, x, y) => {
    const hit = document.elementFromPoint(x, y);
    return hit && (el === hit.closest(selector) || hit.closest('label')?.control === el);
  };
  // 首行已贴顶时，向回滚到起点最多让它回到内容开头。前方还有普通行时，
  // 吸顶可以解除，留到实际回滚后复查。不能在 sticky 处跳过外层裁切。
  const firstRowTop = (el) => {
    const parent = el.parentElement, style = getComputedStyle(parent);
    if (style.display !== 'block' || style.alignContent !== 'normal') return Infinity;
    for (let n = el.previousSibling; n; n = n.previousSibling) {
      if (n.nodeType === Node.TEXT_NODE && n.textContent.trim()) return Infinity;
      if (n.nodeType === Node.ELEMENT_NODE && getComputedStyle(n).display !== 'none' &&
          !/^(absolute|fixed)$/.test(getComputedStyle(n).position)) return Infinity;
    }
    return parent.getBoundingClientRect().top + parent.clientTop - parent.scrollTop +
      parseFloat(style.paddingTop) + (parseFloat(getComputedStyle(el).marginTop) || 0);
  };
  // 从内向外推算一个点可以到达的纵向区间。外层能滚，不代表内层被裁掉的点能移出来。
  const reachable = (el, y, min = 0, max = innerHeight, cover = null, radius = 0) => {
    let from = y, to = y, pinned = 0;
    for (let child = el, p = clipParent(child); p; child = p, p = clipParent(child)) {
      const position = getComputedStyle(child);
      if (position.position === 'sticky' && position.top !== 'auto') {
        pinned = Math.max(pinned, child.getBoundingClientRect().top - firstRowTop(child));
      }
      const style = getComputedStyle(p);
      const page = p === document.scrollingElement;
      const scrolls = /^(auto|scroll)$/.test(style.overflowY) || (page && style.overflowY === 'visible');
      if (scrolls) {
        from -= Math.max(0, p.scrollHeight - p.clientHeight - p.scrollTop);
        to += Math.max(0, p.scrollTop - pinned);
      }
      if (page || /^(auto|scroll|hidden)$/.test(style.overflowY)) pinned = 0;
      if (!page && style.overflowY !== 'visible' && clips(p, style)) {
        const top = p.getBoundingClientRect().top + p.clientTop;
        from = Math.max(from, top + radius);
        to = Math.min(to, top + p.clientHeight - radius - 0.5);
        if (from > to) return false;
      }
      // 吸顶栏与内容一同移动的外层，不能增加两者之间的距离。
      if (scrolls && cover && p.contains(cover) && getComputedStyle(cover).position === 'sticky') break;
    }
    return Math.max(from, min) < max && to >= min;
  };
  const canScrollPast = (el, hit, y) => {
    let cover = hit;
    while (cover && !/^(fixed|sticky)$/.test(getComputedStyle(cover).position)) cover = cover.parentElement;
    if (!cover) return false;
    const { top, bottom } = cover.getBoundingClientRect();
    if (top >= innerHeight / 2) return reachable(el, y, 0, top - 21.5, cover);
    if (bottom <= innerHeight / 2) return reachable(el, y, bottom + 22, innerHeight, cover);
    return false;
  };
  let tested = 0;
  for (const el of root.querySelectorAll('h1,h2,h3,h4,th,label,[role="heading"],[role="columnheader"],[role="menu"],[role="dialog"]')) {
    if (!visible(el)) continue;
    const box = el.getBoundingClientRect(), clip = horizontalClip(el, box);
    if (clip === 'scroll') continue;
    const tag = (el.getAttribute('role') || el.localName) + point(box);
    tested++;
    if (clip) controls.push(`${tag} 横向被裁`);
    const style = getComputedStyle(el);
    if (!el.childElementCount && el.textContent.trim().length >= 3 && style.writingMode === 'horizontal-tb' &&
        box.width < parseFloat(style.fontSize) * 1.6 && box.height >= parseFloat(style.fontSize) * 3) {
      controls.push(`${tag} 标题挤成窄列`);
    }
  }
  for (const el of root.querySelectorAll(selector)) {
    if (el.closest('svg, :disabled, [aria-disabled="true"]') || !visible(el)) continue;
    const style = getComputedStyle(el);
    if (style.pointerEvents === 'none' || (el.matches('a') && style.display === 'inline')) continue;
    const box = el.getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2;
    const clip = horizontalClip(el, box);
    if (clip === 'scroll') continue;
    const tag = (el.getAttribute('role') || el.localName) + point(box);
    const { top, bottom } = contentBounds(el);
    tested++;
    if (clip) { controls.push(`${tag} 横向被裁`); continue; }
    if (y < top || y >= bottom) {
      if (reachable(el, y)) { tested--; deferred.push(tag); }
      else controls.push(`${tag} 纵向被裁`);
      continue;
    }
    if (!hits(el, x, y)) {
      // 非模态菜单会暂时盖住后面的正常控件，只查打开的菜单自身。
      const hit = document.elementFromPoint(x, y);
      const menu = hit?.closest('[role="menu"], [role="listbox"], :popover-open');
      if (menu && !menu.contains(el)) { tested--; continue; }
      if (canScrollPast(el, hit, y)) { tested--; deferred.push(tag); continue; }
      controls.push(`${tag} 中心被挡`);
      continue;
    }
    // 外观可以比手指小。沿不足的轴检查命中点，计入 label 和伪元素扩出的透明触区。
    // 靠边时将采样线移入视口，允许透明触区向内扩展。随滚动露出一半的项要复查。
    const cx = Math.max(22, Math.min(x, innerWidth - 22));
    const cy = Math.max(22, Math.min(y, innerHeight - 22));
    const narrow = box.width < 43.5 && (!hits(el, cx - 21.5, y) || !hits(el, cx + 21.5, y));
    const shownHeight = Math.min(box.bottom, bottom) - Math.max(box.top, top);
    const low = shownHeight < 43.5 && (!hits(el, x, cy - 21.5) || !hits(el, x, cy + 21.5));
    const atEdge = y - 21.5 < top || y + 21.5 >= bottom;
    if (!narrow && low && atEdge && reachable(el, y, 22, innerHeight - 21.5, null, 21.5)) {
      tested--; deferred.push(tag); continue;
    }
    if (narrow || low) {
      controls.push(`${tag} ${Math.round(box.width)}×${Math.round(shownHeight)}，触区不足`);
    }
  }

  // 只检查有数据语义的矩形单元，避开图例、图标、坐标轴和分组标题。
  const inWidth = (el, box) => {
    const { left, right } = contentBounds(el);
    return Math.min(right, box.right) > Math.max(left, box.left);
  };
  let cells = 0;
  for (const svg of root.querySelectorAll('svg')) {
    if (!visible(svg) || svg.closest('button, a, [role="button"]')) continue;
    const groups = [...svg.querySelectorAll('g')].filter(g => g.querySelector(':scope > rect') &&
      (g.querySelector(':scope > title') || g.matches('[role="button"], [role="link"]')));
    if (!groups.length) continue;
    const counts = { blank: 0, short: 0, small: 0, tiny: 0 };
    for (const group of groups) {
      const tile = group.querySelector(':scope > rect');
      if (!visible(tile)) continue;
      const box = tile.getBoundingClientRect();
      if (!inWidth(tile, box)) continue;
      cells++;
      const label = group.querySelector(':scope > text');
      const text = label?.textContent.trim();
      const ink = label?.getBoundingClientRect();
      // 部分露出的格子，其文字可能还在滚动区内。只把确实没有或无法显示的标签算作缺名。
      if (!text || !painted(label) || !ink.width || !ink.height || !inWidth(label, ink) ||
          (!visible(label) && !reachable(label, ink.top + ink.height / 2))) counts.blank++;
      else {
        if (/^.{0,2}(?:…|\.\.\.)$/u.test(text)) counts.short++;
        const matrix = label.getScreenCTM();
        const scale = matrix ? Math.hypot(matrix.c, matrix.d) : 1;
        if (parseFloat(getComputedStyle(label).fontSize) * scale < 10.95) counts.small++;
      }
      const action = group.matches('[role="button"], [role="link"]') || getComputedStyle(tile).cursor === 'pointer';
      if (action && Math.min(box.width, box.height) < 43.5) counts.tiny++;
    }
    const reasons = [[counts.blank, '缺名'], [counts.short, '残缺短名'], [counts.small, '字小于 11px'], [counts.tiny, '可点格不足 44px']]
      .filter(([n]) => n).map(([n, reason]) => `${reason} ${n} 格`);
    if (reasons.length) charts.push(`svg${point(svg.getBoundingClientRect())} ${reasons.join('、')}`);
  }
  return { tested, controls, cells, charts, deferred };
}
