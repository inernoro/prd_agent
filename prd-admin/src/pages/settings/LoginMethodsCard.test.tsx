// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LoginMethodsCard } from './LoginMethodsCard';

const service = vi.hoisted(() => ({
  getLoginMethods: vi.fn(), bindGoogle: vi.fn(), createPasskey: vi.fn(), removeLoginMethod: vi.fn(),
  cancelPasskey: vi.fn(), supportsPasskeys: vi.fn(() => true),
}));
vi.mock('@/services/real/loginMethods', () => service);
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const data = {
  available: true, verified: true, passkeyEnabled: true, googleEnabled: true,
  items: [{ bindingId: 'local-id', provider: 'google', maskedEmail: 'm***@example.org', createdAt: '2026-01-01' }],
};
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  service.getLoginMethods.mockResolvedValue({ success: true, data });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
});
function Address() {
  const location = useLocation();
  return <output>{location.pathname + location.search}</output>;
}
async function render(query = '') {
  await act(async () => root.render(<StrictMode>
    <MemoryRouter initialEntries={['/settings?tab=account' + query]}><LoginMethodsCard /><Address /></MemoryRouter>
  </StrictMode>));
}
const click = (text: string) => act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === text)!.click());

it('绑定前提供隐私说明，查看说明无需开始绑定', async () => {
  service.getLoginMethods.mockResolvedValue({ success: true, data: { ...data, items: [] } });
  await render();
  expect(host.textContent).toContain('脱敏邮箱');
  expect(host.querySelector<HTMLAnchorElement>('a[href="/privacy.html"]')?.target).toBe('_blank');
  expect(service.bindGoogle).not.toHaveBeenCalled();
});

it('Google 暂停时保留已有绑定的说明，仍可移除', async () => {
  service.getLoginMethods.mockResolvedValue({ success: true, data: { ...data, googleEnabled: false } });
  await render();
  expect(host.textContent).not.toContain('绑定 Google 账号');
  expect(host.textContent).toContain('移除');
  expect(host.querySelector('a[href="/privacy.html"]')).not.toBeNull();
});

it('只提供通行密钥时不显示 Google 说明', async () => {
  service.getLoginMethods.mockResolvedValue({ success: true, data: { ...data, googleEnabled: false, items: [] } });
  await render();
  expect(host.querySelector('a[href="/privacy.html"]')).toBeNull();
});

it('Google 绑定回调只消费一次，保留账户管理页签', async () => {
  service.bindGoogle.mockResolvedValue({ success: true });
  await render('&googleBind=complete');
  expect(service.bindGoogle).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('已绑定 Google 账号');
  expect(host.querySelector('output')?.textContent).toBe('/settings?tab=account');
});

it('未近期验证时只能回原登录方式验证', async () => {
  service.getLoginMethods.mockResolvedValue({ success: true, data: { ...data, verified: false } });
  await render();
  expect(host.querySelectorAll('button')).toHaveLength(1);
  await click('重新验证 MAP 账号以管理登录方式');
  expect(host.querySelector('output')?.textContent).toBe('/login?returnUrl=%2Fsettings%3Ftab%3Daccount');
});

it('移除必须二次确认且只提交选定的绑定编号', async () => {
  service.removeLoginMethod.mockResolvedValue({ success: true });
  await render();
  expect(host.textContent).toContain('m***@example.org');
  await click('移除');
  await click('取消');
  expect(service.removeLoginMethod).not.toHaveBeenCalled();
  await click('移除');
  const confirm = [...host.querySelectorAll('button')].find(b => b.textContent === '确认移除')!;
  await act(async () => { confirm.click(); confirm.click(); });
  expect(service.removeLoginMethod).toHaveBeenCalledWith('local-id');
  expect(service.removeLoginMethod).toHaveBeenCalledTimes(1);
});

it('添加过程中验证过期会收起修改入口', async () => {
  service.createPasskey.mockResolvedValue({ success: false, error: { code: 'LOGIN_REAUTH', message: '请重新验证' } });
  await render();
  await click('添加通行密钥');
  expect(host.textContent).toContain('重新验证 MAP');
  expect(host.textContent).not.toContain('添加通行密钥');
});

it('不支持绑定的账号不显示入口', async () => {
  service.getLoginMethods.mockResolvedValue({ success: true, data: { available: false } });
  await render();
  expect(host.querySelector('button')).toBeNull();
});
