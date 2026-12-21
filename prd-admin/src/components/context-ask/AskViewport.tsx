import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useDeferNotificationToasts } from '../notifications/toastDeferral';

// 没有浮标停靠能力时，按实际覆盖位置预留空间。
export function previewGutter(rect: DOMRect, badge?: DOMRect, viewportWidth?: number) {
  if (!badge?.width || !badge.height || !rect.width || !rect.height) return {};
  // 手机抽屉平移入场时宽度不变，ResizeObserver 不会在落位时再触发。
  // 全宽面板从第一帧就用最终横坐标，避免输入中的文字随后跳行。
  const fullWidth = Math.round(rect.width) === viewportWidth;
  const area = viewportWidth && (fullWidth || Math.abs(rect.right - viewportWidth) < 1)
    ? new DOMRect(fullWidth ? 0 : viewportWidth - rect.width, rect.top, rect.width, rect.height) : rect;
  if (badge.left >= area.right || badge.right <= area.left || badge.bottom <= area.top || badge.top >= area.bottom) return {};
  const left = Math.ceil(badge.right - area.left + 8);
  const right = Math.ceil(area.right - badge.left + 8);
  if (Math.min(left, right) < area.width / 3) return left <= right ? { left } : { right };
  // 大号的分支条或用户拖至正中的浮标，无法并排时仅让出底部实际占用。
  const bottom = Math.ceil(area.bottom - badge.top + 8);
  return bottom < area.height / 2 ? { bottom } : {};
}

// 旧版预览条遇到菜单会自行跳到屏底，连被抽屉盖住的菜单也会参与。
// 按整行预留一个空位，展开过程中不随宽度来回移动。
function legacyDockBottom(bottom: number, height: number) {
  const menus = Array.from(document.querySelectorAll('[role="menu"],[aria-haspopup="menu"],button[type="submit"],input[type="submit"]'))
    .map(node => node.getBoundingClientRect())
    .filter(r => r.width && r.height && r.left < window.innerWidth && r.right > 0 && r.top < bottom + 6)
    .sort((a, b) => b.top - a.top);
  for (const r of menus) {
    if (r.top >= height + 16 && bottom - height < r.bottom + 6 && bottom > r.top - 6) {
      bottom = Math.floor(r.top - 8);
    }
  }
  return bottom;
}

function observePreview(area: HTMLDivElement) {
  if (typeof ResizeObserver === 'undefined') return;
  // undefined 表示本次刚打开。即使悬浮标在面板隐藏时已移除，也先清除上一次的留白。
  let badge: HTMLElement | null | undefined;
  const controls = new Set<HTMLElement>();
  // 旧版 CDS 不识别输入区。手机上状态条会由圆钮展开为整行，不能让输入框跟着改宽、换行或上移。
  // 仅临时平移旧版浮标。锚点、拖动、导航边距和视口修正仍由浮标管理，新版自行停靠时立即交还。
  let shift = 0;
  const translation = (dy: number) => dy ? `translateY(${dy}px)` : '';
  const move = (dy: number) => {
    if (!badge) return;
    if (badge.style.transform === translation(shift) && dy !== shift) badge.style.transform = translation(dy);
    shift = badge.style.transform === translation(dy) ? dy : 0;
  };
  const fit = () => {
    const rect = badge?.getBoundingClientRect();
    const docked = badge?.hasAttribute('data-cds-docked');
    let dy = 0;
    let canDock = false;
    if (!docked && rect?.height && badge && badge.dataset.v !== 'top' && window.innerWidth <= 640
        && getComputedStyle(badge).position === 'fixed') {
      // 只读布局锚点。屏幕坐标同时含有本组件的 transform 和旧浮标自己的 translate，
      // 把任一临时位移算进下一次避让，两个 MutationObserver 可能在同一帧内无限互推。
      if (badge.style.transform !== translation(shift)) shift = 0;
      const bottom = badge.offsetTop + badge.offsetHeight;
      let limit = bottom;
      for (const control of controls) {
        const box = control.getBoundingClientRect();
        if (!box.width || !box.height || box.top <= 0) continue;
        canDock = badge.style.transform === translation(shift);
        limit = Math.min(limit, Math.floor(box.top - 8));
      }
      if (canDock && limit < bottom) dy = legacyDockBottom(limit, rect.height) - bottom;
    }
    move(dy);
    const gap = (docked || canDock) && rect?.height ? Math.ceil(rect.height + 16) : 0;
    const inset = previewGutter(area.getBoundingClientRect(), gap ? undefined : rect, document.documentElement.clientWidth);
    const set = (side: string, value?: number) => {
      const prop = '--ask-preview-' + side;
      if (value) area.style.setProperty(prop, value + 'px');
      else area.style.removeProperty(prop);
    };
    set('left', inset.left);
    set('right', inset.right);
    set('bottom', inset.bottom);
    set('gap', gap);
  };
  const size = new ResizeObserver(fit);
  const position = new MutationObserver(fit);
  const watchControls = () => {
    // 只跟踪输入区和技能菜单的挂载，流式回答的逐字更新无需重测浮标。
    editor.disconnect();
    editor.observe(area, { childList: true });
    const next = new Set(area.querySelectorAll<HTMLElement>('[data-cds-dock]'));
    for (const node of controls) {
      if (!next.has(node)) { size.unobserve(node); controls.delete(node); }
    }
    for (const node of next) {
      if (node.parentElement === area) editor.observe(node, { childList: true });
      if (!controls.has(node)) { size.observe(node); controls.add(node); }
    }
    fit();
  };
  const editor = new MutationObserver(watchControls);
  // 窄于视口的侧栏也可能由屏外移入，等它进入视口时再核对一次。
  const visibility = typeof IntersectionObserver === 'undefined' ? null
    : new IntersectionObserver(fit, { threshold: [0, 0.999, 1] });
  const bind = () => {
    const next = document.getElementById('cds-v13-widget')?.shadowRoot?.querySelector<HTMLElement>('.cds') ?? null;
    if (next === badge) return;
    move(0);
    if (badge) size.unobserve(badge);
    editor.disconnect();
    for (const node of controls) size.unobserve(node);
    controls.clear();
    position.disconnect();
    visibility?.disconnect();
    badge = next;
    if (badge) {
      visibility?.observe(area);
      size.observe(badge);
      position.observe(badge, { attributes: true, attributeFilter: ['style', 'class', 'data-v', 'data-cds-docked'] });
      watchControls();
      return;
    }
    fit();
  };
  const mounts = new MutationObserver(bind);
  mounts.observe(document.body, { childList: true });
  size.observe(area);
  bind();
  window.addEventListener('resize', fit);
  area.addEventListener('transitionend', fit);
  return () => {
    move(0);
    editor.disconnect();
    size.disconnect();
    position.disconnect();
    visibility?.disconnect();
    mounts.disconnect();
    window.removeEventListener('resize', fit);
    area.removeEventListener('transitionend', fit);
  };
}

/** 键盘有时只缩小 visual viewport，有时浏览器已经把整个页面缩小或平移。只补实际被挡住的部分。 */
export function AskViewport({ children, visible = true }: { children: ReactNode; visible?: boolean }) {
  useDeferNotificationToasts(visible);
  const area = useRef<HTMLDivElement>(null);
  // 网页选区或切回正文时复用隐藏的会话。再次显示时同步测量，避免首帧沿用隐藏时的零尺寸。
  useLayoutEffect(() => visible && area.current ? observePreview(area.current) : undefined, [visible]);
  useLayoutEffect(() => {
    const view = window.visualViewport;
    const box = area.current;
    if (!box || !view) return;
    let inset = 0;
    const fit = () => {
      const active = document.activeElement;
      // 点发送、手改或确认时，焦点会先离开输入框。等键盘真的收起再放回底部。
      if (!inset && !(active && box.contains(active) && active.matches('input, textarea'))) return;
      const rect = box.getBoundingClientRect();
      const covered = Math.round(rect.bottom + inset - view.offsetTop - view.height);
      const next = view.scale === 1 && covered > 0 && rect.width > 0 ? covered : 0;
      if (next === inset) return;
      inset = next;
      box.style.marginBottom = inset ? inset + 'px' : '';
    };
    fit();
    view.addEventListener('resize', fit);
    view.addEventListener('scroll', fit);
    document.addEventListener('focusin', fit);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fit) : null;
    if (box.parentElement) observer?.observe(box.parentElement);
    return () => {
      view.removeEventListener('resize', fit);
      view.removeEventListener('scroll', fit);
      document.removeEventListener('focusin', fit);
      observer?.disconnect();
      box.style.marginBottom = '';
    };
  }, []);
  return <div className="context-ask-viewport" ref={area}>{children}</div>;
}
