import { useCallback, useLayoutEffect, useRef, useState } from 'react';

const collapsedKey = 'doc-browser-right-collapsed';

export function readTocWidth() {
  const n = parseInt(sessionStorage.getItem('doc-browser-toc-width') ?? '', 10);
  return Number.isFinite(n) ? Math.min(480, Math.max(160, n)) : 210;
}

/** 问答临时占用右侧空间时，把章节列让给正文。手动开关仅在这一轮并排阅读中生效。 */
export function useDocRightPanel(dockedEntry: string | undefined, commentsOpen: boolean) {
  const columnsRef = useRef<HTMLDivElement>(null);
  const [saved, setSaved] = useState(() => sessionStorage.getItem(collapsedKey) === '1');
  const [tight, setTight] = useState(false);
  const [override, setOverride] = useState<boolean>();

  useLayoutEffect(() => {
    setOverride(undefined);
    const columns = columnsRef.current;
    if (!dockedEntry || !columns) return;
    // 量正文和章节的总宽，避免章节自身的收起/显示反过来改变测量结果。
    const measure = () => {
      const available = columns.clientWidth;
      const toc = readTocWidth();
      // 正文至少可排约 28 个汉字，另留两侧内边距。章节列不超过两列宽度的四成。
      setTight(available - toc < 28 * 16 + 2 * 24 || toc > available * 0.4);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(columns);
    return () => observer.disconnect();
  }, [dockedEntry]);

  const collapsed = dockedEntry ? override ?? (saved || (tight && !commentsOpen)) : saved;
  const setCollapsed = useCallback((next: boolean) => {
    if (dockedEntry) {
      setOverride(next);
      return;
    }
    setSaved(next);
    sessionStorage.setItem(collapsedKey, next ? '1' : '0');
  }, [dockedEntry]);

  return { columnsRef, collapsed, setCollapsed };
}
