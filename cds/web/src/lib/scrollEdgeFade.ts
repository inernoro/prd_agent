import { scrollEdgeScanDelayMs } from '../../../src/shared/scroll-edge';

/**
 * CDS 全站动态滚动边缘隐没阴影控制器（Scroll Edge Fade Runtime）。
 *
 * 目标：
 * 1. 配合全局隐藏桌面粗重原生滚动条（零 `◀ ━━ ▶` 噪音、零切换内容导致的高度跳动），
 *    为全站任意发生横向或纵向溢出的可滚动容器动态挂载 `data-cds-fade-x` / `data-cds-fade-y`。
 * 2. 仅在对应方向确实仍有未展示内容时显示柔和末尾/双侧渐变隐没（mask-image），
 *    滚到尽头或未溢出时自动归零，不误遮有效内容。
 * 3. 含 sticky 顶栏的纵向容器（如 `.cds-main`、带 sticky toolbar/thead 的列表）
 *    只对底部加隐没，绝不淡化吸顶栏。
 * 4. 紧凑横向单行条（高度 <= 120px 且仅横向溢出、无自管滚轮的页签/筛选条）自动支持
 *    桌面鼠标准垂直滚轮平滑横移，隐藏滚动条后依然好滑。
 */

export type FadeXState = 'left' | 'right' | 'both' | null;
export type FadeYState = 'top' | 'bottom' | 'both' | null;

const OVERFLOW_EPS = 3;
const EDGE_EPS = 2;

const SKIP_TAGS = new Set([
  'HTML',
  'BODY',
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'OPTION',
  'OPTGROUP',
  'IFRAME',
  'SVG',
  'CANVAS',
  'VIDEO',
  'AUDIO',
  'IMG',
  'SCRIPT',
  'STYLE',
]);

function isScrollableOverflow(val: string): boolean {
  return val === 'auto' || val === 'scroll' || val === 'overlay';
}

export function computeFadeXState(
  scrollLeft: number,
  clientWidth: number,
  scrollWidth: number,
): FadeXState {
  if (scrollWidth <= clientWidth + OVERFLOW_EPS) return null;
  const canLeft = scrollLeft > EDGE_EPS;
  const canRight = scrollLeft + clientWidth < scrollWidth - EDGE_EPS;
  if (canLeft && canRight) return 'both';
  if (canLeft) return 'left';
  if (canRight) return 'right';
  return null;
}

export function computeFadeYState(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  bottomOnly: boolean,
): FadeYState {
  if (scrollHeight <= clientHeight + OVERFLOW_EPS) return null;
  const canTop = !bottomOnly && scrollTop > EDGE_EPS;
  const canBottom = scrollTop + clientHeight < scrollHeight - EDGE_EPS;
  if (canTop && canBottom) return 'both';
  if (canTop) return 'top';
  if (canBottom) return 'bottom';
  return null;
}

function setOrRemoveAttr(el: HTMLElement, name: string, value: string | null): void {
  const prev = el.getAttribute(name);
  if (value === null) {
    if (prev !== null) el.removeAttribute(name);
  } else if (prev !== value) {
    el.setAttribute(name, value);
  }
}

function shouldSkipElement(el: HTMLElement): boolean {
  if (SKIP_TAGS.has(el.tagName)) return true;
  if (el.id === 'root') return true;
  if (el.isContentEditable) return true;
  if (el.hasAttribute('data-cds-no-scroll-fade')) return true;
  return false;
}

function detectStickyTopDescendant(el: HTMLElement): boolean {
  if (
    el.classList.contains('cds-main') ||
    el.dataset.cdsFadeYMode === 'bottom-only' ||
    el.hasAttribute('data-cds-fade-bottom-only')
  ) {
    return true;
  }
  const stickyCandidate = el.querySelector('.sticky');
  if (stickyCandidate instanceof HTMLElement) {
    const s = window.getComputedStyle(stickyCandidate);
    if (s.position === 'sticky' && s.top !== 'auto' && stickyCandidate.closest('[data-cds-fade-y], .cds-main') !== stickyCandidate) {
      // 确保该吸顶元素属于当前滚动容器而非更内层的子滚动容器
      let ancestor = stickyCandidate.parentElement;
      let belongsToCurrent = true;
      while (ancestor && ancestor !== el) {
        if (isScrollableOverflow(window.getComputedStyle(ancestor).overflowY)) {
          belongsToCurrent = false;
          break;
        }
        ancestor = ancestor.parentElement;
      }
      if (belongsToCurrent) return true;
    }
  }
  const directChildren = el.children;
  for (let i = 0; i < directChildren.length && i < 12; i += 1) {
    const child = directChildren[i];
    if (!(child instanceof HTMLElement)) continue;
    const pos = window.getComputedStyle(child).position;
    if (pos === 'sticky') return true;
    if (child.tagName === 'TABLE') {
      const thead = child.querySelector('thead');
      if (thead instanceof HTMLElement && window.getComputedStyle(thead).position === 'sticky') {
        return true;
      }
    }
    const nested = child.firstElementChild;
    if (nested instanceof HTMLElement && window.getComputedStyle(nested).position === 'sticky') {
      return true;
    }
  }
  return false;
}

let installed = false;
let uninstallFn: (() => void) | null = null;

/**
 * 立即刷新指定元素（及其可选外层阴影宿主）的边缘隐没状态。
 */
export function syncScrollEdgeFade(el: HTMLElement, stickyTopCache?: WeakMap<HTMLElement, boolean>): boolean {
  if (!el.isConnected || shouldSkipElement(el)) {
    setOrRemoveAttr(el, 'data-cds-fade-x', null);
    setOrRemoveAttr(el, 'data-cds-fade-y', null);
    return false;
  }

  const clientW = el.clientWidth;
  const clientH = el.clientHeight;
  if (clientW <= 0 || clientH <= 0) {
    setOrRemoveAttr(el, 'data-cds-fade-x', null);
    setOrRemoveAttr(el, 'data-cds-fade-y', null);
    return false;
  }

  const hasGeomX = el.scrollWidth > clientW + OVERFLOW_EPS;
  const hasGeomY = el.scrollHeight > clientH + OVERFLOW_EPS;

  if (el.classList.contains('cds-main')) {
    // `.cds-main` 内部存在未 portal 挂载的全屏 fixed 浮层（如 MonitoringDialog），
    // 直接给 `.cds-main` 加 mask-image 会把这些浮层裁切在页面容器内并淡化底部；
    // 改由外层 `.cds-app-shell[data-main-fade-bottom='true']::after` 渲染不拦截点击的底缘渐变。
    setOrRemoveAttr(el, 'data-cds-fade-x', null);
    setOrRemoveAttr(el, 'data-cds-fade-y', null);
    const shell = el.closest<HTMLElement>('.cds-app-shell');
    if (shell) {
      const style = hasGeomY ? window.getComputedStyle(el) : null;
      const showBottom =
        hasGeomY &&
        style !== null &&
        isScrollableOverflow(style.overflowY) &&
        el.scrollTop + clientH < el.scrollHeight - EDGE_EPS;
      setOrRemoveAttr(shell, 'data-main-fade-bottom', showBottom ? 'true' : null);
    }
    return true;
  }

  // 加载占位会借用真实内容的滚动容器。不要让扫描时序改变占位结构；
  // 复用节点进入或退出忙碌状态时，下面的属性监听会重新计算。
  if ((!hasGeomX && !hasGeomY) || el.closest('[role="status"][aria-busy="true"]')) {
    setOrRemoveAttr(el, 'data-cds-fade-x', null);
    setOrRemoveAttr(el, 'data-cds-fade-y', null);
    if (el.hasAttribute('data-cds-fade-host-target')) {
      const host = el.closest<HTMLElement>('[data-cds-fade-host]');
      if (host) {
        setOrRemoveAttr(host, 'data-fade-left', null);
        setOrRemoveAttr(host, 'data-fade-right', null);
      }
    }
    return false;
  }

  const style = window.getComputedStyle(el);
  const canScrollX = hasGeomX && isScrollableOverflow(style.overflowX);
  const canScrollY = hasGeomY && isScrollableOverflow(style.overflowY);

  const fadeX = canScrollX ? computeFadeXState(el.scrollLeft, clientW, el.scrollWidth) : null;
  let bottomOnly = true;
  if (canScrollY) {
    if (stickyTopCache?.has(el)) {
      bottomOnly = stickyTopCache.get(el) === true;
    } else {
      bottomOnly = detectStickyTopDescendant(el);
      stickyTopCache?.set(el, bottomOnly);
    }
  }
  const fadeY = canScrollY
    ? computeFadeYState(el.scrollTop, clientH, el.scrollHeight, bottomOnly)
    : null;

  setOrRemoveAttr(el, 'data-cds-fade-x', fadeX);
  setOrRemoveAttr(el, 'data-cds-fade-y', fadeY);

  if (el.hasAttribute('data-cds-fade-host-target')) {
    const host = el.closest<HTMLElement>('[data-cds-fade-host]');
    if (host) {
      const showLeft = fadeX === 'left' || fadeX === 'both';
      const showRight = fadeX === 'right' || fadeX === 'both';
      setOrRemoveAttr(host, 'data-fade-left', showLeft ? 'true' : null);
      setOrRemoveAttr(host, 'data-fade-right', showRight ? 'true' : null);
    }
  }

  return canScrollX || canScrollY;
}

/**
 * 安装全站滚动边缘隐没监听器（幂等，在 main.tsx 启动时调用一次）。
 */
export function installScrollEdgeFades(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }
  if (installed && uninstallFn) return uninstallFn;
  installed = true;

  const tracked = new Set<HTMLElement>();
  const stickyTopCache = new WeakMap<HTMLElement, boolean>();
  const wheelTargets = new Map<
    HTMLElement,
    { pos: number; target: number; lastWrittenActual: number; raf: number | null }
  >();
  let scanTimer: number | null = null;
  let scanRaf: number | null = null;
  let scrollRaf: number | null = null;
  const dirtyScrollEls = new Set<HTMLElement>();

  function cancelWheelForAncestors(start: EventTarget | null): void {
    let cur: Element | null = start instanceof Element ? start : null;
    while (cur && cur !== document.body) {
      if (cur instanceof HTMLElement) {
        const state = wheelTargets.get(cur);
        if (state) {
          if (state.raf !== null) window.cancelAnimationFrame(state.raf);
          wheelTargets.delete(cur);
        }
      }
      cur = cur.parentElement;
    }
  }

  const ro =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(entries => {
          for (const entry of entries) {
            if (entry.target instanceof HTMLElement) {
              dirtyScrollEls.add(entry.target);
            }
          }
          scheduleDirtyFlush();
        })
      : null;

  function trackEl(el: HTMLElement): void {
    if (tracked.has(el)) return;
    tracked.add(el);
    ro?.observe(el);
  }

  function untrackDisconnected(): void {
    for (const el of tracked) {
      if (!el.isConnected) {
        tracked.delete(el);
        ro?.unobserve(el);
      }
    }
  }

  function scheduleDirtyFlush(): void {
    if (scrollRaf !== null) return;
    scrollRaf = window.requestAnimationFrame(() => {
      scrollRaf = null;
      for (const el of dirtyScrollEls) {
        if (el.isConnected) {
          const active = syncScrollEdgeFade(el, stickyTopCache);
          if (active) trackEl(el);
        }
      }
      dirtyScrollEls.clear();
    });
  }

  function runFullScan(): void {
    untrackDisconnected();
    for (const el of tracked) {
      stickyTopCache.delete(el);
      syncScrollEdgeFade(el, stickyTopCache);
    }
    const root = document.body;
    if (!root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode();
    while (node) {
      if (node instanceof HTMLElement && !shouldSkipElement(node)) {
        const explicit =
          node.hasAttribute('data-cds-scroll-fade') || node.classList.contains('cds-main');
        const hasOverflow =
          node.scrollWidth > node.clientWidth + OVERFLOW_EPS ||
          node.scrollHeight > node.clientHeight + OVERFLOW_EPS;
        if (explicit || hasOverflow || node.hasAttribute('data-cds-fade-x') || node.hasAttribute('data-cds-fade-y')) {
          stickyTopCache.delete(node);
          const active = syncScrollEdgeFade(node, stickyTopCache);
          if (active || explicit) trackEl(node);
        }
      }
      node = walker.nextNode();
    }
  }

  function scheduleScan(delayMs = 70): void {
    if (scanTimer !== null) return;
    scanTimer = window.setTimeout(() => {
      scanTimer = null;
      if (scanRaf !== null) window.cancelAnimationFrame(scanRaf);
      scanRaf = window.requestAnimationFrame(() => {
        scanRaf = null;
        runFullScan();
      });
    }, delayMs);
  }

  const onScrollCapture = (event: Event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (shouldSkipElement(target)) return;
    dirtyScrollEls.add(target);
    scheduleDirtyFlush();
  };

  // 为紧凑单行横向条（非自管滚轮的页签/筛选条）补齐桌面竖滚轮平滑横滑
  const onWheel = (event: WheelEvent) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) {
      // 原生横向滚轮或触摸板双指横滑：立刻取消旧竖滚轮追随动画，绝不反向拉扯
      if (event.deltaX !== 0) cancelWheelForAncestors(event.target);
      return;
    }
    if (event.deltaY === 0) return;
    let cur: Element | null = event.target instanceof Element ? event.target : null;
    while (cur && cur !== document.body) {
      if (!(cur instanceof HTMLElement)) {
        cur = cur.parentElement;
        continue;
      }
      if (cur.hasAttribute('data-cds-own-wheel') || cur.hasAttribute('data-cds-no-scroll-fade')) {
        return;
      }
      const clientH = cur.clientHeight;
      const clientW = cur.clientWidth;
      if (
        clientH > 0 &&
        clientH <= 120 &&
        cur.scrollWidth > clientW + OVERFLOW_EPS &&
        cur.scrollHeight <= clientH + OVERFLOW_EPS
      ) {
        const style = window.getComputedStyle(cur);
        if (isScrollableOverflow(style.overflowX)) {
          const maxScroll = cur.scrollWidth - clientW;
          const delta =
            event.deltaMode === 1
              ? event.deltaY * 32
              : event.deltaMode === 2
                ? event.deltaY * clientW
                : event.deltaY;
          const atStart = cur.scrollLeft <= 1 && delta < 0;
          const atEnd = cur.scrollLeft >= maxScroll - 1 && delta > 0;
          if (atStart || atEnd) return;

          event.preventDefault();
          const el = cur;
          const prev = wheelTargets.get(el) ?? {
            pos: el.scrollLeft,
            target: el.scrollLeft,
            lastWrittenActual: el.scrollLeft,
            raf: null,
          };
          const base = prev.raf !== null ? prev.target : el.scrollLeft;
          if (prev.raf === null) {
            prev.pos = el.scrollLeft;
            prev.lastWrittenActual = el.scrollLeft;
          }
          const nextTarget = Math.max(0, Math.min(maxScroll, base + delta * 1.1));
          prev.target = nextTarget;
          wheelTargets.set(el, prev);

          const reduced =
            typeof window.matchMedia === 'function' &&
            window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          if (reduced) {
            if (prev.raf !== null) window.cancelAnimationFrame(prev.raf);
            wheelTargets.delete(el);
            el.scrollLeft = nextTarget;
            syncScrollEdgeFade(el, stickyTopCache);
            return;
          }

          if (prev.raf === null) {
            const step = () => {
              const state = wheelTargets.get(el);
              if (!state || !el.isConnected) {
                wheelTargets.delete(el);
                return;
              }
              // 若键盘焦点 / scrollIntoView / 外部脚本改变了实际滚位，立即让出控制权不回拉
              if (Math.abs(el.scrollLeft - state.lastWrittenActual) > 1.5) {
                wheelTargets.delete(el);
                syncScrollEdgeFade(el, stickyTopCache);
                return;
              }
              const liveMax = Math.max(0, el.scrollWidth - el.clientWidth);
              state.target = Math.max(0, Math.min(liveMax, state.target));
              const diff = state.target - state.pos;
              if (Math.abs(diff) <= 0.6) {
                el.scrollLeft = state.target;
                wheelTargets.delete(el);
                syncScrollEdgeFade(el, stickyTopCache);
                return;
              }
              state.pos += diff * 0.24;
              el.scrollLeft = state.pos;
              state.lastWrittenActual = el.scrollLeft;
              syncScrollEdgeFade(el, stickyTopCache);
              state.raf = window.requestAnimationFrame(step);
            };
            prev.raf = window.requestAnimationFrame(step);
          }
          return;
        }
      }
      cur = cur.parentElement;
    }
  };

  const onDirectInteract = (event: Event) => {
    cancelWheelForAncestors(event.target);
  };

  const onResize = () => scheduleScan(40);
  const onMediaLoad = () => scheduleScan(scrollEdgeScanDelayMs);

  const mo =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => scheduleScan(scrollEdgeScanDelayMs))
      : null;

  document.addEventListener('scroll', onScrollCapture, { capture: true, passive: true });
  document.addEventListener('wheel', onWheel, { passive: false });
  document.addEventListener('pointerdown', onDirectInteract, { capture: true, passive: true });
  document.addEventListener('touchstart', onDirectInteract, { capture: true, passive: true });
  document.addEventListener('load', onMediaLoad, { capture: true, passive: true });
  window.addEventListener('resize', onResize, { passive: true });

  if (document.body && mo) {
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'open', 'data-state', 'data-present-scope', 'role', 'aria-busy'],
    });
  }

  scheduleScan(0);

  uninstallFn = () => {
    installed = false;
    uninstallFn = null;
    document.removeEventListener('scroll', onScrollCapture, true);
    document.removeEventListener('wheel', onWheel);
    document.removeEventListener('pointerdown', onDirectInteract, true);
    document.removeEventListener('touchstart', onDirectInteract, true);
    document.removeEventListener('load', onMediaLoad, true);
    window.removeEventListener('resize', onResize);
    mo?.disconnect();
    ro?.disconnect();
    for (const state of wheelTargets.values()) {
      if (state.raf !== null) window.cancelAnimationFrame(state.raf);
    }
    wheelTargets.clear();
    if (scanTimer !== null) window.clearTimeout(scanTimer);
    if (scanRaf !== null) window.cancelAnimationFrame(scanRaf);
    if (scrollRaf !== null) window.cancelAnimationFrame(scrollRaf);
    tracked.clear();
    dirtyScrollEls.clear();
  };

  return uninstallFn;
}
