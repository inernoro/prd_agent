import { useLayoutEffect, useRef, useState } from 'react';

export function savedChapterWidth(): number {
  const saved = sessionStorage.getItem('doc-browser-toc-width');
  const width = saved ? parseInt(saved, 10) : 210;
  return Number.isFinite(width) ? Math.min(480, Math.max(160, width)) : 210;
}

// 给正文留出 20 个汉字和两侧的阅读留白。只看正文与章节的共同父级，收起章节不会反过来改变测量结果。
const MIN_READING_WIDTH = 360;

export function useDockedOutline(docked: boolean) {
  const column = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<'wide' | 'folded' | 'reopened'>('wide');

  useLayoutEffect(() => {
    const pane = column.current;
    if (!docked || !pane) {
      setMode('wide');
      return;
    }
    const measure = () => {
      const width = pane.clientWidth;
      if (!width) return;
      const fits = width >= MIN_READING_WIDTH + savedChapterWidth();
      setMode(last => fits ? 'wide' : last === 'wide' ? 'folded' : last);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [docked]);

  // 在同一次窄栏阅读中尊重手动展开。放宽窗口或关闭提问后恢复常规行为。
  const folded = docked && mode === 'folded';
  return { column, folded, reopen: () => setMode('reopened') };
}
