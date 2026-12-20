import { useLayoutEffect, useRef, type ReactNode } from 'react';

// 预览工具可能在问答打开后才挂载。只读实际占用，避免改动用户拖动的位置或影响普通站点。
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

function observePreview(area: HTMLDivElement) {
  if (typeof ResizeObserver === 'undefined') return;
  // undefined 表示本次刚打开。即使悬浮标在面板隐藏时已移除，也先清除上一次的留白。
  let badge: HTMLElement | null | undefined;
  const fit = () => {
    // 支持避让的浮标始终在输入区上方。只给消息列表底部留空，展开告警时不推走光标。
    // 老版本预览仍按真实边界避让，不改动浮标本身。
    const rect = badge?.getBoundingClientRect();
    const gap = badge?.hasAttribute('data-cds-docked') && rect?.height ? Math.ceil(rect.height + 16) : 0;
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
  // 窄于视口的侧栏也可能由屏外移入，等它进入视口时再核对一次。
  const visibility = typeof IntersectionObserver === 'undefined' ? null
    : new IntersectionObserver(fit, { threshold: [0, 0.999, 1] });
  const bind = () => {
    const next = document.getElementById('cds-v13-widget')?.shadowRoot?.querySelector<HTMLElement>('.cds') ?? null;
    if (next === badge) return;
    if (badge) size.unobserve(badge);
    position.disconnect();
    visibility?.disconnect();
    badge = next;
    if (badge) {
      visibility?.observe(area);
      size.observe(badge);
      position.observe(badge, { attributes: true, attributeFilter: ['style', 'class', 'data-cds-docked'] });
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
