import { useState } from 'react';
import { SidebarResizeHandle } from '@/components/ui/SidebarResizeHandle';
import { useBreakpoint } from '@/hooks/useBreakpoint';

const WIDTH_KEY = 'hosted-review-sidebar-width';
const DEFAULT_WIDTH = 440;
const MIN_WIDTH = 320;
const MAX_WIDTH = 640;

export function useReviewSidebarWidth(containerWidth?: number) {
  const { width: viewportWidth } = useBreakpoint();
  const available = containerWidth ?? viewportWidth;
  const maxWidth = containerWidth && available >= 1280 ? MAX_WIDTH : containerWidth && available >= 1024 ? 400 :
    Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.floor(available * .55)));
  const [preferredWidth, setPreferredWidth] = useState(() => {
    try {
      const saved = Number(sessionStorage.getItem(WIDTH_KEY));
      return Number.isFinite(saved) && saved >= MIN_WIDTH ? Math.min(saved, MAX_WIDTH) : DEFAULT_WIDTH;
    } catch { return DEFAULT_WIDTH; }
  });
  const setWidth = (value: number) => {
    const next = Math.max(MIN_WIDTH, Math.min(maxWidth, value));
    setPreferredWidth(next);
    try { sessionStorage.setItem(WIDTH_KEY, String(next)); } catch { /* 存储受限仍允许调宽。 */ }
  };
  return { width: Math.min(preferredWidth, maxWidth), minWidth: MIN_WIDTH, maxWidth, setWidth };
}

export function ReviewSidebarResizeHandle({ width, minWidth, maxWidth, setWidth }: ReturnType<typeof useReviewSidebarWidth>) {
  return <SidebarResizeHandle label="调整批注侧栏宽度" className="review-resize-handle" width={width}
    minWidth={minWidth} maxWidth={maxWidth} setWidth={setWidth} reset={() => setWidth(DEFAULT_WIDTH)} />;
}
