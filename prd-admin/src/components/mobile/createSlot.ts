import { createContext, type RefObject } from 'react';

// 页面可以把自己的新增入口停靠在底栏。独立阅读页没有底栏，继续使用原有入口。
export const MobileCreateSlot = createContext<HTMLDivElement | null>(null);

// 首页与工作页共用常驻底栏，首页挂载时接管三个原有的本地操作。
export interface HomeDockActions {
  browse: () => void;
  create: () => void;
  scrollTop: () => void;
}
export const MobileHomeDock = createContext<RefObject<HomeDockActions> | null>(null);
