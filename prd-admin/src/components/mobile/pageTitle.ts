import { createContext } from 'react';

// 只有带固定顶栏的手机页面会接管 PageHeader 标题，独立页仍在原处显示。
export type MobileHeader = { title: string; back?: { label: string; run: () => void } };
export const MobilePageTitle = createContext<((header: MobileHeader | null) => void) | null>(null);
