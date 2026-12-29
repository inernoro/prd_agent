import { useLayoutEffect, useRef, useState } from 'react';

type Rect = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;

// 只让出与操作区相交的一行。浮球停在侧栏、已拖走或当前列隐藏时不占空间。
export function projectBottomInset(area: Rect, bar: Rect) {
  if (area.left >= area.right || bar.left >= bar.right || bar.bottom <= bar.top
    || bar.right <= area.left || bar.left >= area.right
    || bar.top >= area.bottom || bar.bottom <= Math.max(area.top, area.bottom - 48)) return 0;
  return Math.min(88, Math.ceil(area.bottom - bar.top + 8));
}

export function useProjectBottomInset() {
  const chat = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLElement>(null);
  const [insets, setInsets] = useState({ chat: 0, canvas: 0 });

  useLayoutEffect(() => {
    const left = chat.current, right = canvas.current;
    if (!left || !right || typeof ResizeObserver === 'undefined') return;
    // CDS 是可选的预览挂件。只读取它的可见边界，不改变挂件位置或用户的收起偏好。
    let bar: Element | null | undefined;
    const update = () => {
      const rect = bar?.getBoundingClientRect();
      const a = rect ? projectBottomInset(left.getBoundingClientRect(), rect) : 0;
      const b = rect ? projectBottomInset(right.getBoundingClientRect(), rect) : 0;
      setInsets(old => old.chat === a && old.canvas === b ? old : { chat: a, canvas: b });
    };
    // 观察列的外框。内边距随遮挡调整，外框保持不动，避免反复触发避让。
    const resize = new ResizeObserver(update);
    const drag = new MutationObserver(update);
    const connect = () => {
      const next = document.getElementById('cds-v13-widget')?.shadowRoot?.querySelector('.cds-bar') ?? null;
      if (bar === next) return;
      resize.disconnect();
      drag.disconnect();
      bar = next;
      if (bar) {
        for (const element of [bar, left, right]) resize.observe(element, { box: 'border-box' });
        if (bar.parentElement) drag.observe(bar.parentElement, { attributes: true, attributeFilter: ['style'] });
      }
      update();
    };
    // CDS 可能先插入空外壳，再挂载浮钮。只观察这两层，避免对话内容变化触发重算。
    const widget = new MutationObserver(connect);
    const trackWidget = () => {
      widget.disconnect();
      const root = document.getElementById('cds-widget');
      if (root) widget.observe(root, { childList: true });
      connect();
    };
    const mount = new MutationObserver(trackWidget);
    mount.observe(document.body, { childList: true });
    trackWidget();
    return () => { mount.disconnect(); widget.disconnect(); drag.disconnect(); resize.disconnect(); };
  }, []);

  return {
    chatInset: { ref: chat, style: { paddingBottom: insets.chat } },
    canvasInset: { ref: canvas, style: { paddingBottom: insets.canvas } },
  };
}
