import { useEffect, useRef, useState } from 'react';

/**
 * 宽屏判定走**实测宽度**而不是媒体查询：表格放不放得下，看的是内容区。
 * 媒体查询量的是视口，左侧还有一条图标栏，两者对不上。
 */
export function useMeasuredWide(threshold: number): [React.RefObject<HTMLDivElement>, boolean] {
  const ref = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(true);
  useEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    const apply = (): void => setWide(node.offsetWidth >= threshold);
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(node);
    return () => observer.disconnect();
  }, [threshold]);
  return [ref, wide];
}
