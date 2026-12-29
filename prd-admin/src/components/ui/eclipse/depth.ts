// 只读一遍当前布局。两张静止的 SVG 蒙版仅用于特效层，页面元素无需改样式或重新分层。
export function eclipseDepth(box: DOMRect) {
  const width = window.innerWidth,
    height = window.innerHeight;
  const x = box.right - box.height / 2,
    y = box.top + box.height / 2;
  const shade: string[] = [];
  const edges: string[] = [];
  const gradients: string[] = [];

  function cover(rect: DOMRect, radius: number, opacity: number, reflect: boolean) {
    const geometry = `x="${rect.x}" y="${rect.y}" width="${rect.width}" height="${rect.height}" rx="${radius}"`;
    shade.push(`<rect ${geometry} fill="black" fill-opacity="${opacity}"/>`);
    if (!reflect) return;
    // 受光面按光源相对卡片的方向计算，背光面没有整圈描边。
    const dx = (x - rect.x) / rect.width - 0.5;
    const dy = (y - rect.y) / rect.height - 0.5;
    const id = 'edge' + edges.length;
    const horizontal = Math.abs(dx) > Math.abs(dy);
    const a = horizontal ? Math.sign(dx) : 0,
      b = horizontal ? 0 : Math.sign(dy);
    const inside = Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5;
    if (!inside) {
      gradients.push(
        `<linearGradient id="${id}" x1="${(1 + a) / 2}" y1="${(1 + b) / 2}" x2="${(1 - a) / 2}" y2="${(1 - b) / 2}"><stop stop-color="white"/><stop offset="0.65" stop-color="white" stop-opacity="0"/></linearGradient>`,
      );
    }
    const stroke = inside ? 'white' : `url(#${id})`;
    edges.push(
      `<g fill="none" stroke="${stroke}"><rect ${geometry} stroke-width="14" opacity=".045"/><rect ${geometry} stroke-width="6" opacity=".11"/><rect ${geometry} stroke-width="1.5" opacity=".95"/></g>`,
    );
  }

  function collect(selector: string, opacity: number, reflect = false) {
    for (const node of document.querySelectorAll(selector)) {
      const rect = node.getBoundingClientRect();
      if (
        !rect.width ||
        !rect.height ||
        rect.top >= height ||
        rect.bottom <= 0 ||
        rect.left >= width ||
        rect.right <= 0
      )
        continue;
      const radius = Math.min(
        parseFloat(getComputedStyle(node).borderTopLeftRadius) || 0,
        rect.width / 2,
        rect.height / 2,
      );
      cover(rect, radius, opacity, reflect);
    }
  }
  collect(
    '[data-eclipse-surface], .app-rail, .side-nav-item[aria-pressed="true"], .mobile-dock-rail',
    0.94,
    true,
  );
  collect('.mobile-home .mh-block', 0.63, true);
  collect('[data-eclipse-label], .side-nav, .mobile-home .mh-heading h2, .mobile-home .mh-shelf-art', 0.76);
  cover(box, box.height / 2, 1, false);

  function mask(content: string) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${content}</svg>`;
    return 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")';
  }
  const full = 'width="100%" height="100%"';
  return {
    trails: mask(
      `<mask id="cut"><rect ${full} fill="white"/>${shade.join('')}</mask><rect ${full} mask="url(#cut)"/>`,
    ),
    reflection: edges.length ? mask(`<defs>${gradients.join('')}</defs>${edges.join('')}`) : '',
  };
}
