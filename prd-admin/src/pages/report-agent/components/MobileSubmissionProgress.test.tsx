// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MobileSubmissionProgress } from './MobileSubmissionProgress';

vi.mock('@/components/mobile/MobileBottomSheet', () => ({
  MobileBottomSheet: ({ open, children }: { open: boolean; children: ReactNode }) => open ? <section role="dialog">{children}</section> : null,
}));
vi.mock('@/components/ui/UserAvatar', () => ({ UserAvatar: () => null }));
vi.mock('@/lib/avatar', () => ({ resolveAvatarUrl: () => undefined }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it.each(['周报', '月报'] as const)('%s 待交名单只对获准查看的用户开放，已交齐时没有无效入口', async kind => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const stats = { kind, total: 3, expected: 2, submitted: 1, pending: 1, period: '测试周期' };
  const members = [{ userId: 'a', userName: '待交成员' }];
  try {
    await act(async () => root.render(<MobileSubmissionProgress {...stats} />));
    expect(host.textContent).toContain('还有 1 人未交');
    expect(host.querySelector('button')).toBeNull();
    await act(async () => root.render(<MobileSubmissionProgress {...stats} members={members} />));
    expect(host.textContent).not.toContain('待交成员');
    await act(async () => host.querySelector('button')!.click());
    expect(host.querySelector('[role=dialog]')?.textContent).toContain('待交成员');
    await act(async () => root.render(<MobileSubmissionProgress {...stats} pending={0} submitted={2} members={[]} />));
    expect(host.querySelector('button, [role=dialog]')).toBeNull();
    expect(host.textContent).toContain('已交齐');
  } finally {
    await act(async () => root.unmount());
  }
});
