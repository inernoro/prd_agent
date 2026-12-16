import { useLayoutEffect, useRef, type ReactNode } from 'react';

/** 键盘有时只缩小 visual viewport，有时浏览器已经把整个页面缩小或平移。只补实际被挡住的部分。 */
export function AskViewport({ children }: { children: ReactNode }) {
  const area = useRef<HTMLDivElement>(null);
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
