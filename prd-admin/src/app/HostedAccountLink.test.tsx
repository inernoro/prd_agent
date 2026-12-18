// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { HostedAccountLink } from './HostedAccountLink';

const auth = vi.hoisted(() => ({
  epoch: 1,
  getHostedAccountConfirmation: vi.fn(),
  getHostedAccountLink: vi.fn(),
  completeCdsBinding: vi.fn(),
  cancelHostedAccountLink: vi.fn(),
}));
vi.mock('@/services/real/auth', () => auth);
vi.mock('@/stores/authStore', () => ({
  useAuthStore: (select: (state: object) => unknown) => select({ isAuthenticated: true, authSessionEpoch: auth.epoch }),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot>;
afterEach(async () => {
  await act(async () => root.unmount());
  auth.epoch = 1;
  vi.resetAllMocks();
});

function Route() {
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  return <><output>{pathname + search + hash}</output>
    <button aria-label="下一节" onClick={() => navigate({ pathname, search, hash: '#next' })} /></>;
}

async function openConfirmation() {
  auth.getHostedAccountConfirmation.mockResolvedValue({ success: true, data: { account: 'editor', cdsAccount: 'owner' } });
  auth.getHostedAccountLink.mockResolvedValue({ success: true, data: { eligible: true, linked: true, account: 'editor' } });
  const host = document.createElement('div');
  root = createRoot(host);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/notes?id=4&cdsPanelBinding=complete#today']}>
        <HostedAccountLink />
        <Route />
      </MemoryRouter>,
    );
  });
  return host;
}

it.each([
  [{ success: true, data: { linked: true } }, true],
  [{ success: true, data: { linked: false } }, false],
  [{ success: true, data: {} }, null],
  [{ success: false, error: { code: 'CDS_BINDING_DENIED' } }, false],
  [{ success: false, error: { code: 'CDS_BINDING_EXPIRED' } }, false],
  [{ success: false, error: { code: 'CDS_BINDING_UNAVAILABLE' } }, null],
  [new Error('lost response'), null],
] as const)('只回报本次保存结果，后台查到的旧绑定不影响结果 %o', async (response, saved) => {
  const host = await openConfirmation();
  if (response instanceof Error) auth.completeCdsBinding.mockRejectedValue(response);
  else auth.completeCdsBinding.mockResolvedValue(response);
  const complete = vi.fn(() => host.textContent);
  await act(async () => {
    for (let i = 0; i < 2; i++) {
      document.dispatchEvent(new CustomEvent('cds:account-link-confirm', { detail: { complete } }));
    }
  });
  expect(auth.completeCdsBinding).toHaveBeenCalledTimes(1);
  expect(complete).toHaveBeenCalledTimes(1);
  expect(complete).toHaveBeenCalledWith({ saved });
  expect(complete.mock.results[0].value).toContain('cdsPanelBinding=complete');
  expect(host.textContent).toBe('/notes?id=4#today');
});

it('取消不写入，兼容旧浮窗没有回调的普通事件', async () => {
  const host = await openConfirmation();
  auth.cancelHostedAccountLink.mockResolvedValue({ success: true });
  await act(async () => { document.dispatchEvent(new Event('cds:account-link-cancel')); });
  expect(auth.completeCdsBinding).not.toHaveBeenCalled();
  expect(host.textContent).toBe('/notes?id=4#today');
});

it('旧浮窗确认后正常回跳', async () => {
  const host = await openConfirmation();
  auth.completeCdsBinding.mockResolvedValue({ success: true, data: { linked: true } });
  await act(async () => { document.dispatchEvent(new Event('cds:account-link-confirm')); });
  expect(auth.completeCdsBinding).toHaveBeenCalledTimes(1);
  expect(host.textContent).toBe('/notes?id=4#today');
});

it.each([false, true])('保存中切换锚点只提交一次，跨登录会话不交付旧结果 %s', async (changeSession) => {
  const host = await openConfirmation();
  const complete = vi.fn();
  let release!: () => void;
  auth.completeCdsBinding.mockImplementation(() => new Promise(resolve => {
    release = () => resolve({ success: true, data: { linked: true } });
  }));
  const confirm = () => document.dispatchEvent(new CustomEvent('cds:account-link-confirm', { detail: { complete } }));
  await act(async () => { confirm(); });
  if (changeSession) {
    auth.epoch++;
    auth.getHostedAccountConfirmation.mockResolvedValue({ success: false });
  }
  await act(async () => { host.querySelector('button')!.click(); });
  await act(async () => { confirm(); release(); });
  expect(auth.completeCdsBinding).toHaveBeenCalledTimes(1);
  expect(complete).toHaveBeenCalledTimes(changeSession ? 0 : 1);
  if (!changeSession) {
    expect(auth.getHostedAccountConfirmation).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith({ saved: true });
  }
  expect(host.textContent).toBe('/notes?id=4#next');
});
