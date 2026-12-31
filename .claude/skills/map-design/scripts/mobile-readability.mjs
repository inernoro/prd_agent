// 保持为可直接 page.evaluate 的函数。原型和已登录的预览都量浏览器实际画出的 CSS 像素。
// 只读，不触发点击，不返回正文、输入值或数据格的 title。
export function probeMobileReadability() {
  // 窄屏表格把表头只留给读屏软件。看实际裁剪，不按类名跳过宽屏时重新显示的表头。
  const hidden = new WeakMap();
  const visuallyHidden = (el) => {
    if (!el) return false;
    if (hidden.has(el)) return hidden.get(el);
    const style = getComputedStyle(el);
    const clipped = /^(absolute|fixed)$/.test(style.position) &&
      (style.clip === 'rect(0px, 0px, 0px, 0px)' || style.clipPath === 'inset(50%)');
    const value = clipped || visuallyHidden(el.parentElement);
    hidden.set(el, value);
    return value;
  };
  const visible = (el) => {
    if (el.closest('[inert], [aria-hidden="true"], [hidden]')) return false;
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < innerHeight && !visuallyHidden(el);
  };
  const layers = [...document.querySelectorAll('dialog:modal, [aria-modal="true"]')].filter(visible);
  const root = layers.at(-1) ?? document.body;
  const controls = [], charts = [], deferred = [];
  const selector = 'button, a[href], summary, input, select, textarea, [role="button"], [role="tab"], [role="menuitem"]';
  const point = (box) => `(${Math.round(box.left)},${Math.round(box.top)})`;
  const horizontalClip = (el, box) => {
    // 逐层看真实裁剪边。页签轨道能横滑，内部过宽且滑不全的单个控件仍需报告。
    for (let parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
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
  // 内容经过固定栏时留到滚动后复查。已到对应边界仍被挡住则报错。
  const canScrollPast = (el, hit, y) => {
    let cover = hit;
    while (cover && !/^(fixed|sticky)$/.test(getComputedStyle(cover).position)) cover = cover.parentElement;
    if (!cover) return false;
    const { top, bottom } = cover.getBoundingClientRect();
    if (top < innerHeight / 2 && bottom > innerHeight / 2) return false;
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (p === document.scrollingElement || /^(auto|scroll)$/.test(getComputedStyle(p).overflowY)) {
        if (top >= innerHeight / 2 && p.scrollHeight - p.clientHeight - p.scrollTop >= y - top + 22) return true;
        if (bottom <= innerHeight / 2 && p.scrollTop >= bottom - y + 22) return true;
      }
      if (getComputedStyle(p).position === 'fixed') break;
    }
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
    if (clip === 'scroll' || y < 0 || y >= innerHeight) continue;
    const tag = (el.getAttribute('role') || el.localName) + point(box);
    tested++;
    if (clip) { controls.push(`${tag} 横向被裁`); continue; }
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
    const short = (length, dx, dy) => length < 43.5 &&
      (!hits(el, x - dx, y - dy) || !hits(el, x + dx, y + dy));
    if (short(box.width, 21.5, 0) || (y >= 22 && y <= innerHeight - 22 && short(box.height, 0, 21.5))) {
      controls.push(`${tag} ${Math.round(box.width)}×${Math.round(box.height)}，触区不足`);
    }
  }

  // 只检查有数据语义的矩形单元，避开图例、图标、坐标轴和分组标题。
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
      if (box.right <= 0 || box.left >= innerWidth) continue;
      cells++;
      const label = group.querySelector(':scope > text');
      const text = label?.textContent.trim();
      if (!text || !visible(label)) counts.blank++;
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
