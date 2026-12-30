import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Crosshair } from 'lucide-react';
import { createPortal } from 'react-dom';
import type { EditTarget } from './editMotion';

/** 有模态阅读器时，浮层和撤回回执都应留在它的键盘与读屏范围内。 */
export const RewritePortalHost = createContext<HTMLElement | null>(null);

/** 编辑器留在阅读器的上下文中，挂载在正文外避免受 iframe、抽屉滚动和裁切影响。 */
export function RewriteSurface({ children, locate, picking, choices, onCancel }: {
  children: ReactNode; locate?: EditTarget; picking: boolean; choices?: boolean; onCancel: () => void;
}) {
  const host = useContext(RewritePortalHost);
  const card = useRef<HTMLDivElement>(null);
  const mark = useRef<HTMLDivElement>(null);
  const reticle = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const pointer = reticle.current;
    if (!picking || !pointer) return;
    const hide = () => { pointer.hidden = true; };
    const track = (event: PointerEvent) => {
      const block = event.target instanceof Element && event.target.closest('[data-rewrite-hover]');
      if (!block || event.pointerType === 'touch' || event.buttons) return hide();
      pointer.hidden = false;
      pointer.style.left = Math.min(event.clientX + 12, window.innerWidth - 22) + 'px';
      pointer.style.top = Math.min(event.clientY + 12, window.innerHeight - 22) + 'px';
    };
    document.addEventListener('pointermove', track);
    document.addEventListener('pointerleave', hide);
    window.addEventListener('scroll', hide, true);
    return () => {
      document.removeEventListener('pointermove', track);
      document.removeEventListener('pointerleave', hide);
      window.removeEventListener('scroll', hide, true);
    };
  }, [picking]);
  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  useLayoutEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return;
      if (document.querySelector('[role="alertdialog"], [data-state="open"][role="dialog"]')) return;
      e.preventDefault(); e.stopPropagation(); cancel.current();
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, []);
  useLayoutEffect(() => {
    const box = card.current, highlight = mark.current;
    if (!box || !highlight) return;
    const viewport = window.visualViewport;
    // 选项组不需要键盘，在页尾可停靠到工具栏下。一次选择只定一次边，滚动不追着手指跑。
    let above: boolean | undefined;
    const fit = () => {
      const viewTop = viewport?.offsetTop || 0;
      const width = viewport?.width || window.innerWidth, height = viewport?.height || window.innerHeight;
      const bottom = viewTop + height, mobile = width < 768;
      const rect = locate?.();
      const target = rect && rect.width && rect.height && rect.top >= viewTop && rect.bottom <= bottom ? rect : null;
      highlight.hidden = !target;
      if (target) Object.assign(highlight.style, {
        left: target.left + 'px', top: target.top + 'px', width: target.width + 'px', height: target.height + 'px',
      });
      box.style.setProperty('--rewrite-height', Math.max(136, height - 32) + 'px');
      // 记录、差异和操作栏随时会改变高度。让浏览器同一帧贴底，避免先留下空隙、
      // 再等 ResizeObserver 补位时，预览浮标在空隙与底部导航之间反复避让。
      if (mobile && !picking) {
        box.style.left = '0px';
        if (choices && target && above === undefined) {
          const h = box.offsetHeight;
          above = target.bottom + 8 > bottom - h && target.top >= viewTop + 68 + h;
        }
        if (above && height >= box.offsetHeight + 68) {
          box.style.top = viewTop + 60 + 'px';
          box.style.bottom = 'auto';
          return;
        }
        box.style.top = 'auto';
        box.style.bottom = Math.max(0, window.innerHeight - bottom) + 'px';
        return;
      }
      box.style.bottom = '';
      const w = box.offsetWidth, h = box.offsetHeight;
      const center = (width - w) / 2;
      let left = center, top = bottom - h - 24;
      if (picking) top = viewTop + (mobile ? 66 : 84);
      else if (target) {
        left = Math.max(12, Math.min(width - w - 12, target.left));
        const below = target.bottom + 10, above = target.top - h - 10;
        top = below + h <= bottom - 12 || above < viewTop + 12 ? below : above;
      }
      box.style.top = Math.max(viewTop + 4, Math.min(bottom - h - (mobile ? 0 : 10), top)) + 'px';
      box.style.left = left + 'px';
    };
    fit();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
    observer?.observe(box);
    window.addEventListener('map-edit-position', fit);
    window.addEventListener('resize', fit);
    window.addEventListener('scroll', fit, true);
    viewport?.addEventListener('resize', fit);
    viewport?.addEventListener('scroll', fit);
    return () => {
      observer?.disconnect();
      window.removeEventListener('map-edit-position', fit);
      window.removeEventListener('resize', fit);
      window.removeEventListener('scroll', fit, true);
      viewport?.removeEventListener('resize', fit);
      viewport?.removeEventListener('scroll', fit);
    };
  }, [locate, picking, choices]);
  return createPortal(<>
    {picking && <div className="rewrite-reticle" ref={reticle} hidden aria-hidden="true"><Crosshair size={20} /></div>}
    <div className="rewrite-highlight" ref={mark} hidden aria-hidden="true" />
    <div ref={card} className="rewrite-surface" data-picking={picking || undefined}
      onClick={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}>
      {children}
    </div>
  </>, host ?? document.body);
}

export function RewriteCorner({ children }: { children: ReactNode }) {
  const host = useContext(RewritePortalHost);
  const corner = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = corner.current;
    if (!el) return;
    // 退出改写时问答可能已经恢复。回执避让输入框，不能挡住下一次发送。
    const place = () => {
      const composer = Array.from(document.querySelectorAll<HTMLElement>('.context-ask-viewport > .context-ask-input'))
        .find(node => node.offsetWidth && node.offsetHeight);
      const rect = composer?.getBoundingClientRect();
      el.style.right = rect && rect.left > 470 ? (window.innerWidth - rect.left + 14) + 'px' : '';
      el.style.paddingBottom = rect && rect.left <= 470 ? Math.max(12, window.innerHeight - rect.top + 6) + 'px' : '';
    };
    place();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    for (const node of document.querySelectorAll('.context-ask-viewport, .context-ask-input')) observer?.observe(node);
    window.addEventListener('resize', place);
    return () => { observer?.disconnect(); window.removeEventListener('resize', place); };
  }, []);
  return createPortal(<div ref={corner} className="rewrite-corner" onClick={event => event.stopPropagation()}
    onPointerDown={event => event.stopPropagation()}>{children}</div>, host ?? document.body);
}
