// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { DefaultTabKey } from '@/services/contracts/reportAgent';
import { getMyDefaultTab, updateMyDefaultTab } from '@/services';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { SettingsPanel } from './SettingsPanel';

vi.mock('@/hooks/useBreakpoint', () => ({ useIsMobile: vi.fn(() => true) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/services', () => ({
  getMyDefaultTab: vi.fn(async () => ({ success: true, data: { tab: 'team' } })),
  updateMyDefaultTab: vi.fn(async () => ({ success: true })),
}));
vi.mock('@/components/design/GlassCard', () => ({
  GlassCard: ({ children, onClick }: { children: ReactNode; onClick: () => void }) => <div onClick={onClick}>{children}</div>,
}));
vi.mock('@/stores/authStore', () => ({
  useAuthStore: (select: (state: object) => unknown) => select({ permissions: [] }),
}));
vi.mock('@/stores/reportAgentStore', () => ({
  useReportAgentStore: (select: (state: object) => unknown) => select({ teams: [{}] }),
}));
vi.mock('./PersonalSourcesPanel', () => ({ PersonalSourcesPanel: () => null }));
vi.mock('./AiPromptSettingsPanel', () => ({ AiPromptSettingsPanel: () => null }));
vi.mock('./TeamAiPromptSettingsPanel', () => ({ TeamAiPromptSettingsPanel: () => null }));
vi.mock('./TemplateManager', () => ({ TemplateManager: () => null }));
vi.mock('./TeamManager', () => ({ TeamManager: () => null }));
vi.mock('./WebhookSettingsPanel', () => ({ WebhookSettingsPanel: () => null }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function Parent() {
  const [tab, setTab] = useState<DefaultTabKey>('team');
  return <SettingsPanel defaultTab={tab} onDefaultTabChange={setTab} />;
}

it('手机默认栏目在连续保存和返回详情时沿用新选择，不用旧请求覆盖', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const pick = async (text: string) => {
    const el = [...host.querySelectorAll<HTMLElement>('div,button')].find(node => node.textContent === text);
    await act(async () => el!.click());
  };
  try {
    await act(async () => root.render(<Parent />));
    await pick('默认打开的栏目');
    await pick('周报');
    await pick('日常记录');
    expect(updateMyDefaultTab).toHaveBeenLastCalledWith({ tab: 'dailyLog' });
    expect(host.querySelector('[aria-pressed="true"]')?.textContent).toBe('日常记录');
    await pick('返回设置');
    await pick('默认打开的栏目');
    expect(host.querySelector('[aria-pressed="true"]')?.textContent).toBe('日常记录');
    expect(getMyDefaultTab).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it('PC 保存偏好后收窄到手机仍留在设置页，详情和概览都显示新选择', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  vi.mocked(useIsMobile).mockReturnValue(false);
  try {
    await act(async () => root.render(<Parent />));
    await act(async () => [...host.querySelectorAll('div')].find(e => e.textContent === '自定义登录页面')!.click());
    const report = [...host.querySelectorAll('button')].find(e => e.textContent?.includes('直接查看 / 创建周报'));
    await act(async () => report!.click());
    expect(updateMyDefaultTab).toHaveBeenLastCalledWith({ tab: 'report' });
    expect(host.textContent).toContain('自定义登录页面');
    vi.mocked(useIsMobile).mockReturnValue(true);
    await act(async () => root.render(<Parent />));
    expect(host.querySelector('[aria-pressed="true"]')?.textContent).toBe('周报');
    await act(async () => [...host.querySelectorAll('button')].find(e => e.textContent === '返回设置')!.click());
    expect([...host.querySelectorAll('span')].some(e => e.textContent === '周报')).toBe(true);
  } finally {
    await act(async () => root.unmount());
    vi.mocked(useIsMobile).mockReturnValue(true);
    vi.clearAllMocks();
  }
});
