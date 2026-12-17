// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { MobileCreateSlot } from '@/components/mobile/createSlot';
import { MobilePrHeader } from './MobilePrHeader';

const addItem = vi.fn();
vi.mock('./usePrReviewStore', () => ({
  usePrReviewStore: (select: (state: object) => unknown) => select({
    authStatus: { connected: true, login: 'tester' }, total: 1, addItem,
  }),
}));
vi.mock('@/components/design/PageHeader', () => ({ PageHeader: () => null }));
vi.mock('@/components/mobile/MobileCreateSheet', () => ({
  MobileCreateSheet: ({ open, items }: { open: boolean; items: { onClick: () => void }[] }) =>
    open ? <button id="choose-pr" onClick={items[0].onClick}>添加 PR</button> : null,
}));
vi.mock('@/components/mobile/MobileBottomSheet', () => ({
  MobileBottomSheet: ({ open, children, onClose }: { open: boolean; children: ReactNode; onClose: () => void }) =>
    open ? <section>{children}<button id="dismiss" onClick={onClose}>关闭</button></section> : null,
}));

function Query() { return <output>{useLocation().search}</output>; }

it('快捷创建只打开表单，保留其他参数，关闭后可从加号重新打开', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const slot = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <MemoryRouter initialEntries={['/pr-review?create=1&source=test']}>
        <MobileCreateSlot.Provider value={slot}><MobilePrHeader goBack={vi.fn()} /></MobileCreateSlot.Provider>
        <Query />
      </MemoryRouter>,
    ));
    expect(host.querySelector('output')?.textContent).toBe('?source=test');
    expect(host.querySelector('input[type=url]')).toBeTruthy();
    await act(async () => host.querySelector<HTMLButtonElement>('#dismiss')!.click());
    expect(host.querySelector('input[type=url]')).toBeNull();
    await act(async () => slot.querySelector('button')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('#choose-pr')!.click());
    expect(host.querySelector('input[type=url]')).toBeTruthy();
    expect(addItem).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
