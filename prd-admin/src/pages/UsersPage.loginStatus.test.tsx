// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import UsersPage from './UsersPage';
import { useAuthStore } from '@/stores/authStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { getUsers, getMiduoSsoConfig, updateLoginPage } = vi.hoisted(() => ({ getUsers: vi.fn(), getMiduoSsoConfig: vi.fn(), updateLoginPage: vi.fn() }));
vi.mock('@/services', () => ({ getUsers, getMiduoSsoConfig, updateLoginPage }));
const viewport = vi.hoisted(() => ({ isMobile: false }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => viewport, useIsMobile: () => viewport.isMobile }));
vi.mock('@/components/ui/UserProfilePopover', () => ({ UserProfilePopover: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/components/ui/AvatarEditDialog', () => ({ AvatarEditDialog: () => null }));
const user = { userId: 'existing-memory-user', username: 'existing_user', displayName: '已有账号', role: 'ADMIN', status: 'Active', createdAt: '2026-01-01', isLocked: false, lockoutRemainingSeconds: 0 };
const response = (patch = {}) => ({ success: true, data: { items: [{ ...user, ...patch }], total: 1 } });
let host: HTMLDivElement;
let root: Root;
async function mount() { await act(async () => { root.render(<MemoryRouter><UsersPage /></MemoryRouter>); }); }
async function focus() { await act(async () => { window.dispatchEvent(new Event('focus')); }); }

beforeEach(() => {
  viewport.isMobile = false;
  useAuthStore.setState({ permissions: [] });
  vi.clearAllMocks();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  getUsers.mockResolvedValue(response());
  window.matchMedia = vi.fn().mockImplementation(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe('用户页登录限制快照（无网络、无真实账户）', () => {
  it('首次只保存文案保留临时不可用的入口，关闭密码必须留有可重新验证的方式', async () => {
    useAuthStore.setState({ permissions: ['users.write'] });
    getMiduoSsoConfig.mockResolvedValue({ success: true, data: {
      deployment: 'site-B', label: '企业登录', availableMethods: ['miduo-planet', 'passkey'], passwordLoginDisabled: true,
    } });
    updateLoginPage.mockResolvedValue({ success: true });
    await mount();
    const open = [...host.querySelectorAll('button')].find(button => button.textContent === 'SSO 接入')!;
    await act(async () => open.click());
    const save = [...document.querySelectorAll('button')].find(button => button.textContent === '保存登录页')!;
    const enterprise = document.querySelector<HTMLInputElement>('[aria-label="启用企业登录"]')!;
    expect(document.querySelector<HTMLInputElement>('[aria-label="启用Google 登录"]')?.checked).toBe(true);
    await act(async () => enterprise.click());
    expect(save.disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('重新验证');
    await act(async () => enterprise.click());
    await act(async () => save.click());
    expect(updateLoginPage.mock.calls[0][0].page.methodOrder).toContain('google');
  });

  it('登录页保存独立于企业密钥，保留当前部署的开关、名称、主次和提示', async () => {
    useAuthStore.setState({ permissions: ['users.write'] });
    let config = { deployment: 'site-A', availableMethods: ['google', 'miduo-planet', 'passkey', 'cds'], label: '企业登录',
      loginPage: { title: '业务平台', notice: '请使用企业账号', methodOrder: ['google', 'miduo-planet', 'passkey', 'cds'] },
      passwordLoginDisabled: true, hasAppSecret: true };
    getMiduoSsoConfig.mockImplementation(async () => ({ success: true, data: config }));
    updateLoginPage.mockImplementation(async data => {
      config = { ...config, loginPage: data.page, passwordLoginDisabled: data.passwordLoginDisabled };
      return { success: true, data };
    });
    await mount();
    const click = async (name: string) => act(async () => {
      [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === name || b.getAttribute('aria-label') === name)!.click();
    });
    await click('SSO 接入');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('site-A');
    await click('上移企业登录');
    await act(async () => document.querySelector<HTMLInputElement>('[aria-label="启用CDS 一键登录"]')!.click());
    await act(async () => {
      const input = document.querySelector<HTMLInputElement>('[aria-label="企业登录入口名称"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '组织账号');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('保存登录页');
    expect(updateLoginPage).toHaveBeenCalledWith({
      page: { title: '业务平台', notice: '请使用企业账号', methodLabels: { 'miduo-planet': '组织账号' },
        methodOrder: ['miduo-planet', 'google', 'passkey'] },
      passwordLoginDisabled: true,
    });
    await click('SSO 接入');
    expect(document.querySelector<HTMLInputElement>('[aria-label="企业登录入口名称"]')?.value).toBe('组织账号');
    expect(document.querySelector<HTMLInputElement>('[aria-label="启用CDS 一键登录"]')?.checked).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('[aria-label="上移企业登录"]')?.disabled).toBe(true);
    for (const name of ['企业登录', 'Google 登录', '通行密钥']) {
      await act(async () => document.querySelector<HTMLInputElement>(`[aria-label="启用${name}"]`)!.click());
    }
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('至少保留一种');
    expect([...document.querySelectorAll('button')].find(b => b.textContent === '保存登录页')?.disabled).toBe(true);
  });

  it('手机把全员操作收进管理面板，创建和搜索留在列表页', async () => {
    viewport.isMobile = true;
    await mount();
    expect(host.querySelector('input[aria-label="搜索用户名或昵称"]')).toBeTruthy();
    expect(host.textContent).toContain('创建用户');
    expect(host.textContent).not.toContain('一键过期');
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-label="筛选与管理"]')!;
    await act(async () => toggle.click());
    const panel = document.querySelector('[role="dialog"]')!;
    expect(panel.textContent).toContain('一键过期');
    expect(panel.textContent).toContain('刷新状态');
    expect(panel.querySelectorAll('[role="combobox"]')).toHaveLength(2);
    await act(async () => [...panel.querySelectorAll('button')].find(b => b.textContent === '查看用户')!.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('账号启用与登录锁定同时呈现，重新聚焦读取新限制，过期须服务端确认', async () => {
    await mount();
    expect(host.textContent).toContain('已有账号');
    getUsers.mockResolvedValue(response({ isLocked: true, lockoutRemainingSeconds: 821 }));
    await focus();
    expect(host.textContent).toContain('登录暂时锁定');
    expect(host.textContent).toContain('状态读取于');
    expect(host.textContent).toContain('已启用');
    getUsers.mockResolvedValue(response());
    await focus();
    expect(host.textContent).not.toContain('登录暂时锁定');
    expect(host.textContent).toContain('读取时未锁定');
  });

  it('刷新失败保留且标明旧快照，手动重试可恢复，禁用与锁定互不遮盖', async () => {
    await mount();
    getUsers.mockResolvedValue({ success: false, error: { message: 'private diagnostic must not render' } });
    await focus();
    expect(host.querySelector('[role=alert]')?.textContent).toContain('当前展示上次读取结果');
    expect(host.textContent).not.toContain('private diagnostic');
    getUsers.mockResolvedValue(response({ status: 'Disabled', isLocked: true, lockoutRemainingSeconds: 30 }));
    const refresh = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('刷新状态'))!;
    await act(async () => refresh.click());
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(host.textContent).toContain('已禁用');
    expect(host.textContent).toContain('登录暂时锁定');
  });

  it('较早请求迟到不能覆盖最新结果，初次读取失败不显示暂无数据', async () => {
    getUsers.mockResolvedValueOnce({ success: false, error: { message: 'private network error' } });
    await mount();
    expect(host.textContent).toContain('暂未读取到用户');
    expect(host.textContent).not.toContain('暂无数据');
    let resolveOld!: (value: ReturnType<typeof response>) => void;
    getUsers.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    await focus();
    getUsers.mockResolvedValue(response({ isLocked: true, lockoutRemainingSeconds: 60 }));
    await focus();
    await act(async () => resolveOld(response()));
    expect(host.textContent).toContain('登录暂时锁定');
  });
});
