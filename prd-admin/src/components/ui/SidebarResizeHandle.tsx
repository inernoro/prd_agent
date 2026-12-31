import { useRef, useState } from 'react';

export type SidebarSize = {
  width: number;
  minWidth: number;
  maxWidth: number;
  setWidth: (value: number) => void;
  reset: () => void;
};

/** 左右侧栏统一支持拖边、方向键、双击恢复。指针跨过 iframe 仍属于本次拖动。 */
export function SidebarResizeHandle({ width, minWidth, maxWidth, setWidth, reset, label, className, side = 'right' }: SidebarSize & {
  label: string; className: string; side?: 'left' | 'right';
}) {
  const direction = side === 'left' ? -1 : 1;
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  return <div role="separator" aria-orientation="vertical" aria-label={label} tabIndex={0}
    aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={Math.round(width)}
    title="拖动或用左右方向键调宽，双击恢复默认"
    className={`${className}${dragging ? ' is-dragging' : ''}`}
    onPointerDown={event => {
      if (event.button !== 0 || drag.current) return;
      event.preventDefault();
      drag.current = { id: event.pointerId, x: event.clientX, width };
      event.currentTarget.setPointerCapture(event.pointerId); setDragging(true);
    }}
    onPointerMove={event => {
      const start = drag.current;
      if (start?.id === event.pointerId) setWidth(Math.max(minWidth, Math.min(maxWidth, start.width + (start.x - event.clientX) * direction)));
    }}
    onPointerUp={event => {
      if (drag.current?.id !== event.pointerId) return;
      drag.current = null; setDragging(false); event.currentTarget.releasePointerCapture(event.pointerId);
    }}
    onPointerCancel={() => { drag.current = null; setDragging(false); }}
    onLostPointerCapture={() => { drag.current = null; setDragging(false); }}
    onDoubleClick={reset}
    onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      setWidth(event.key === 'Home' ? minWidth : event.key === 'End' ? maxWidth
        : Math.max(minWidth, Math.min(maxWidth, width + (event.key === 'ArrowLeft' ? 32 : -32) * direction)));
    }}><span aria-hidden="true" /></div>;
}
