import { createContext } from 'react';

// 只有带固定顶栏的手机页面会接管 PageHeader 标题，独立页仍在原处显示。
export type MobileHeader = { title: string; switcher?: { label: string; run: () => void; expanded: boolean }; back?: { label: string; run: () => void } };
export const MobilePageTitle = createContext<((header: MobileHeader | null) => void) | null>(null);

// 顶栏、抽屉和「我的」共用手机入口名，桌面导航可继续使用短名称。
export const mobileTitles: Partial<Record<string, string>> = { '/notifications': '通知', '/profile': '我的', '/team-activity': '团队动态', '/daily-post': '米多早报', '/weekly-poster': '海报工坊' };
