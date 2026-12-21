import { useLayoutEffect } from 'react';
import { create } from 'zustand';

// 只有可见的输入区需要让出右下角。问答面板可能隐藏后复用，也可能有多个先后挂载。
export const useToastDeferrals = create<number>(() => 0);

export function useDeferNotificationToasts(visible: boolean) {
  useLayoutEffect(() => {
    if (!visible) return;
    useToastDeferrals.setState(count => count + 1);
    return () => useToastDeferrals.setState(count => count - 1);
  }, [visible]);
}
