import { createContext, useMemo, type RefCallback } from 'react';

// 页面可以把自己的新增入口停靠在底栏。独立阅读页没有底栏，继续使用原有入口。
export const MobileCreateSlot = createContext<HTMLDivElement | null>(null);

// 首页与工作页共用常驻底栏，首页挂载时接管三个原有的本地操作。
export interface HomeDockActions {
  browse: () => void;
  create: () => void;
  scrollTop: () => void;
}
export const MobileHomeDock = createContext<RefCallback<HomeDockActions> | null>(null);

// 底栏先于懒加载的首页可点。只保留本次首页的最后一次操作，离开首页或切换账号即丢弃。
export function useHomeDock(viewer: string | null) {
  return useMemo(() => {
    if (!viewer) return null;
    let actions: HomeDockActions | null = null;
    let pending: keyof HomeDockActions | undefined;
    return {
      request(action: keyof HomeDockActions) {
        if (actions) actions[action]();
        else pending = action;
      },
      connect(next: HomeDockActions | null) {
        actions = next;
        if (!next || !pending) return;
        const action = pending;
        pending = undefined;
        next[action]();
      },
    };
  }, [viewer]);
}
