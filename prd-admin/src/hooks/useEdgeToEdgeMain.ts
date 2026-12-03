import { useEffect } from 'react';
import { useLayoutStore } from '@/stores/layoutStore';

/**
 * 本页自带左右分栏、自己就是一整屏（知识库库内、市场、网页托管、设置）：
 * 主区那圈 16px 外边距只会把它衬成又一个框，挂载期间去掉，离开时还原。
 * 手机端主区边距另有规则，不受影响。
 */
export function useEdgeToEdgeMain(enabled = true): void {
  const setEdgeToEdgeMain = useLayoutStore(state => state.setEdgeToEdgeMain);
  useEffect(() => {
    if (!enabled) return;
    setEdgeToEdgeMain(true);
    return () => setEdgeToEdgeMain(false);
  }, [enabled, setEdgeToEdgeMain]);
}
