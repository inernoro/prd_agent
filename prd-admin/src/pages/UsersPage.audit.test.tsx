// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import { useMobileThemeStore } from '@/stores/mobileThemeStore';
import { ViewingNotice } from '@/app/ViewingNotice';
import UsersPage from './UsersPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({
  getUsers: vi.fn(), bulkDeleteUsers: vi.fn(), prepareAccounts: vi.fn(), queryAccounts: vi.fn(), restoreAccounts: vi.fn(),
  getAdminAuthzMe: vi.fn(), getAdminGroups: vi.fn(), endView: vi.fn(), investigateAccount: vi.fn(),
}));
vi.mock('@/services', () => mocks);
vi.mock('@/services/real/accountSafety', () => mocks);
vi.mock('@/components/daily-tips/TipsEntryButton', () => ({ TipsEntryButton: () => <span>个人教程</span> }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isMobile: false }), useIsMobile: () => false }));
vi.mock('@/components/ui/UserProfilePopover', () => ({ UserProfilePopover: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/components/ui/AvatarEditDialog', () => ({ AvatarEditDialog: () => null }));
let host: HTMLDivElement;
let root: Root;
const target = { userId: 'b', username: 'synthetic_b', displayName: '合成乙', role: 'QA', status: 'Active', createdAt: '2026-01-01' };
const button = (title: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === title)!;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = vi.fn().mockImplementation(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  useAuthStore.setState({ permissions: ['users.read', 'users.write', 'users.remove', 'users.audit.read', 'users.restore'] });
  mocks.getUsers.mockResolvedValue({ success: true, data: { items: [target], total: 1 } });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  useMobileThemeStore.setState({ mode: 'dark' });
  useAuthStore.setState({ permissions: [] });
  host.remove();
  vi.unstubAllGlobals();
});

it('审计员从移除事件进入只读调查，不能触发恢复或预申请', async () => {
  useAuthStore.setState({ permissions: ['users.read', 'users.audit.read'] });
  const event = { eventId: 'evt', targetId: 'b', operationId: 'op', stage: 'completion', action: 'account.remove',
    result: 'removed', at: '2026-01-01', identity: { actorId: 'a', effectiveId: 'a', source: 'map', sessionRef: 'r' } };
  mocks.queryAccounts.mockResolvedValue({ success: true, data: { head: 1, gaps: [], events: [event] } });
  mocks.investigateAccount.mockResolvedValue({ success: true, data: {
    targetId: 'b', summary: '原 ID 仍保留', advice: '需单独确认', canReview: true, limits: [], findings: [],
  } });
  await act(async () => root.render(<MemoryRouter><UsersPage /></MemoryRouter>));
  await act(async () => button('操作审计').click());
  const investigate = [...document.querySelectorAll('article button')].find(b => b.textContent === '让 Agent 调查') as HTMLButtonElement;
  await act(async () => investigate.click());
  expect(mocks.investigateAccount).toHaveBeenCalledWith({ targetId: 'b', eventId: 'evt' });
  expect(document.body.textContent).toContain('原 ID 仍保留');
  expect(button('核对并恢复')).toBeUndefined();
  expect(mocks.prepareAccounts).not.toHaveBeenCalled();
  expect(mocks.restoreAccounts).not.toHaveBeenCalled();
});

it('无须记住内部编号即可查找移除记录和登录方式变更', async () => {
  mocks.queryAccounts.mockResolvedValue({ success: true, data: { head: 3, gaps: [], events: [] } });
  await act(async () => root.render(<MemoryRouter><UsersPage /></MemoryRouter>));
  await act(async () => button('操作审计').click());
  await act(async () => button('移除账号记录').click());
  expect(mocks.queryAccounts).toHaveBeenLastCalledWith('action', 'account.remove', undefined);
  mocks.queryAccounts.mockResolvedValue({ success: true, data: { head: 4, gaps: [], events: [
    { eventId: 'event', operationId: 'op', action: 'login.configure', stage: 'completion', result: 'saved',
      targetId: 'login-id', before: 'password.inherit.methods.inherit', after: 'password.on.methods.passkey.google',
      identity: { actorId: 'actor-a', effectiveId: 'actor-a', source: 'map', sessionRef: 'ref' }, at: '2026-01-01' },
  ] } });
  await act(async () => button('修改登录方式记录').click());
  expect(mocks.queryAccounts).toHaveBeenLastCalledWith('action', 'login.configure', undefined);
  expect(document.body.textContent).toContain('密码登录开启，其他入口通行密钥、Google');
});

it('从用户管理选人、核对名单、输入确认、查看回执并展开关联事件', async () => {
  const review = { operationId: 'operation', confirmation: '移除 1 个账号' };
  mocks.prepareAccounts.mockResolvedValue({ success: true, data: { ...review, items: [{ ...target, state: 'Active.QA' }] } });
  mocks.bulkDeleteUsers.mockResolvedValue({ success: true, data: { operationId: 'operation', items: [{ userId: 'b', result: 'removed' }] } });
  const base = { operationId: 'operation', action: 'account.remove', targetId: 'b', at: '2026-01-01',
    identity: { actorId: 'actor-a', effectiveId: 'actor-a', source: 'map', sessionRef: 'ref' } };
  const events = [
    { ...base, eventId: 'work', stage: 'work', result: 'persisted' },
    { ...base, eventId: 'event', parentId: 'work', stage: 'completion', result: 'removed' },
  ];
  mocks.queryAccounts.mockResolvedValueOnce({ success: true, data: { head: 4, gaps: ['delivery:work'], events } })
    .mockResolvedValue({ success: true, data: { head: 8, gaps: ['delivery:work-c'], events: [...events,
      { ...base, eventId: 'retry', parentId: 'work', stage: 'retry', result: 'resuming' },
      { ...base, eventId: 'delivery', parentId: 'event', stage: 'delivery', result: 'redelivered' },
      { ...base, targetId: 'c', eventId: 'work-c', stage: 'work', result: 'persisted' },
      { ...base, targetId: 'c', eventId: 'event-c', parentId: 'work-c', stage: 'completion', result: 'removed' },
    ] } });
  await act(async () => root.render(<MemoryRouter><UsersPage /></MemoryRouter>));
  await act(async () => host.querySelector<HTMLInputElement>('[aria-label="选择 合成乙"]')!.click());
  await act(async () => button('核对并移除 (1)').click());
  expect(mocks.prepareAccounts).toHaveBeenCalledWith('account.remove', ['b']);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('合成乙');
  expect(button(review.confirmation).disabled).toBe(true);
  expect(mocks.bulkDeleteUsers).not.toHaveBeenCalled();
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, review.confirmation);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button(review.confirmation).click());
  expect(mocks.bulkDeleteUsers).toHaveBeenCalledWith(['b'], review);
  expect(document.body.textContent).toContain('已移除');
  await act(async () => button('查看整次操作').click());
  expect(mocks.queryAccounts).toHaveBeenCalledWith('operationId', 'operation', undefined);
  expect(document.body.textContent).toContain('发起人 actor-a');
  expect(document.body.textContent).toContain('送达待确认');
  expect(document.body.textContent).not.toContain('双份回执已确认');
  await act(async () => button('查询').click());
  expect(document.body.textContent).toContain('目标 b · 后台接手 1 次 · 双份回执已确认');
  expect(document.body.textContent).toContain('目标 c · 后台接手 0 次 · 送达待确认');
  expect(button('调查送达异常').parentElement?.textContent).toContain('目标 c');
  expect(document.body.textContent).toContain('其他下游结果未知');
  const recovery = { operationId: 'recovery', confirmation: '恢复账号' };
  mocks.prepareAccounts.mockResolvedValue({ success: true, data: { ...recovery, items: [{ ...target, state: 'removed' }] } });
  mocks.restoreAccounts.mockResolvedValue({ success: true, data: { operationId: 'recovery', items: [{ userId: 'b', result: 'restored' }] } });
  await act(async () => button('核对并恢复').click());
  expect(mocks.prepareAccounts).toHaveBeenLastCalledWith('account.restore', ['b']);
  expect(button(recovery.confirmation).disabled).toBe(true);
  expect(mocks.restoreAccounts).not.toHaveBeenCalled();
  const restoreInput = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(restoreInput, recovery.confirmation);
    restoreInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button(recovery.confirmation).click());
  expect(mocks.restoreAccounts).toHaveBeenCalledWith(['b'], recovery);
  expect(document.body.textContent).toContain('已恢复');
});

it('翻页保留先前的缺口提示，只有新查询才能重置', async () => {
  mocks.queryAccounts.mockResolvedValueOnce({ success: true, data: { head: 60, events: [], gaps: ['partial'], next: 20 } })
    .mockResolvedValue({ success: true, data: { head: 61, events: [], gaps: [] } });
  await act(async () => root.render(<MemoryRouter><UsersPage /></MemoryRouter>));
  await act(async () => button('操作审计').click());
  await act(async () => button('加载更早记录').click());
  expect(document.body.textContent).toContain('完整性待独立核验');
  await act(async () => button('移除账号记录').click());
  expect(document.body.textContent).not.toContain('完整性待独立核验');
});

it('有恢复权限但没有审计读取权限时，按回执 ID 核对并独立确认', async () => {
  useAuthStore.setState({ permissions: ['users.read', 'users.write', 'users.restore'] });
  const proof = { operationId: 'restore-one', confirmation: '恢复账号' };
  mocks.prepareAccounts.mockResolvedValue({ success: true, data: { ...proof, items: [{ ...target, state: 'removed' }] } });
  mocks.restoreAccounts.mockResolvedValue({ success: true, data: { operationId: proof.operationId, items: [{ userId: 'b', result: 'restored' }] } });
  await act(async () => root.render(<MemoryRouter><UsersPage /></MemoryRouter>));
  expect(button('操作审计')).toBeUndefined();
  await act(async () => button('按 ID 恢复').click());
  expect(mocks.prepareAccounts).not.toHaveBeenCalled();
  const fill = (value: string) => act(async () => {
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await fill('a,b');
  expect(button('核对账号').disabled).toBe(true);
  await fill(' b ');
  await act(async () => button('核对账号').click());
  expect(mocks.prepareAccounts).toHaveBeenCalledWith('account.restore', ['b']);
  expect(button('恢复账号').disabled).toBe(true);
  expect(mocks.restoreAccounts).not.toHaveBeenCalled();
  await fill(proof.confirmation);
  await act(async () => button('恢复账号').click());
  expect(mocks.restoreAccounts).toHaveBeenCalledWith(['b'], proof);
  expect(mocks.queryAccounts).not.toHaveBeenCalled();
});

it('没有审计和移除权限时不显示相关操作', async () => {
  useAuthStore.setState({ permissions: ['users.read'] });
  await act(async () => root.render(<MemoryRouter><UsersPage /></MemoryRouter>));
  expect(button('操作审计')).toBeUndefined();
  expect(host.querySelector('[aria-label="选择 合成乙"]')).toBeNull();
  expect(button('按 ID 恢复')).toBeUndefined();
});

it('查看身份只显示本人有权读取的群组，退出前撤销委托', async () => {
  useAuthStore.setState({ user: { ...target, role: 'QA', viewing: {
    actorId: 'actor-a', operationId: 'grant', expiresAt: Date.now() + 60000,
  } }, isAuthenticated: true });
  mocks.getAdminAuthzMe.mockResolvedValue({ success: true, data: { userId: 'b', effectivePermissions: ['groups.read'] } });
  mocks.getAdminGroups.mockResolvedValue({ success: true, data: {
    items: [{ groupId: 'p', groupName: '合成项目', memberCount: 1, inviteCode: 'hidden-invite' }], total: 1,
  } });
  mocks.endView.mockResolvedValue({ success: true, data: { ended: true } });
  useMobileThemeStore.setState({ mode: 'light' });
  await act(async () => root.render(<MemoryRouter initialEntries={['/daily-post']}><ViewingNotice /></MemoryRouter>));
  expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  expect(host.textContent).toContain('发起人 actor-a');
  expect(host.textContent).toContain('当前身份 合成乙（b）');
  expect(host.textContent).toContain('合成项目');
  expect(host.textContent).not.toContain('hidden-invite');
  expect(host.textContent).not.toContain('个人教程');
  await act(async () => button('退出查看并重新登录').click());
  expect(mocks.endView).toHaveBeenCalledTimes(1);
  expect(useAuthStore.getState().isAuthenticated).toBe(false);
});
