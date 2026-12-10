// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { CdsBindingCard } from './CdsBindingCard';

const auth = vi.hoisted(() => ({
  completeCdsBinding: vi.fn(),
  getCdsBinding: vi.fn(),
  isCdsHostedLoginReady: vi.fn(),
  startCdsBinding: vi.fn(),
}));
vi.mock('@/services/real/auth', () => auth);
vi.mock('@/services', () => ({
  getSsoOptions: async () => ({ success: true, data: { cdsEnabled: true } }),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  vi.resetAllMocks();
});

function CurrentQuery() {
  return <output aria-label="当前查询参数">{useLocation().search}</output>;
}

async function renderReturn(result = 'complete') {
  const container = document.createElement('div');
  document.body.append(container);
  host = container;
  const mounted = createRoot(container);
  root = mounted;
  await act(async () => {
    mounted.render(
      <StrictMode>
        <MemoryRouter initialEntries={['/settings?tab=account&cdsBinding=' + result]}>
          <CdsBindingCard />
          <CurrentQuery />
        </MemoryRouter>
      </StrictMode>,
    );
  });
  return container;
}

it('在预览状态查询失败时仍仅确认一次回跳交接', async () => {
  auth.isCdsHostedLoginReady.mockResolvedValue(false);
  auth.completeCdsBinding.mockResolvedValue({ success: true, data: { linked: true } });

  const container = await renderReturn();

  expect(auth.completeCdsBinding).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('CDS 账号已绑定');
  expect(container.querySelector('[aria-label="当前查询参数"]')?.textContent).toBe('?tab=account');
});

it('状态查询失败也会显示回跳验证失效，并保留账户管理选项', async () => {
  auth.isCdsHostedLoginReady.mockResolvedValue(false);
  auth.completeCdsBinding.mockResolvedValue({ success: false, error: { code: 'CDS_BINDING_EXPIRED' } });

  const container = await renderReturn();

  expect(container.querySelector('[role="status"]')?.textContent).toContain('绑定验证已失效');
  expect(container.querySelector('[aria-label="当前查询参数"]')?.textContent).toBe('?tab=account');
});

it('状态查询失败时仍显示用户取消绑定的结果', async () => {
  auth.isCdsHostedLoginReady.mockResolvedValue(false);

  const container = await renderReturn('cancelled');

  expect(auth.completeCdsBinding).not.toHaveBeenCalled();
  expect(container.querySelector('[role="status"]')?.textContent).toContain('已取消绑定');
  expect(container.querySelector('[aria-label="当前查询参数"]')?.textContent).toBe('?tab=account');
});
