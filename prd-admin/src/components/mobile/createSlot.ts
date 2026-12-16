import { createContext } from 'react';

// 页面可以把自己的新增入口停靠在底栏。独立阅读页没有底栏，继续使用原有入口。
export const MobileCreateSlot = createContext<HTMLDivElement | null>(null);
