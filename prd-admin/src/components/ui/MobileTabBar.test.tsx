// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import { MobileTabBar } from './MobileTabBar';
import { MobileCreateSlot } from '@/components/mobile/createSlot';
import { CreatePaletteFab } from '@/components/doc-browser/CreatePaletteFab';

vi.mock('@/hooks/useBreakpoint', () => ({ useIsMobile: () => true }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function Navigation({ create }: { create: () => void }) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const location = useLocation();
  return <>
    <MobileTabBar createSlotRef={setSlot} />
    <output>{location.pathname}{location.search}</output>
    <MobileCreateSlot.Provider value={slot}>
      <CreatePaletteFab items={[{ key: 'upload', label: '上传文件', onClick: create }]} />
    </MobileCreateSlot.Provider>
  </>;
}

const container = document.createElement('div');
let root: ReturnType<typeof createRoot>;
async function mount() {
  const create = vi.fn();
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<MemoryRouter initialEntries={['/document-store?store=a&entry=b']}>
    <Navigation create={create} />
  </MemoryRouter>));
  return create;
}
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

describe('知识库移动导航', () => {
  it('阅读时再点知识库，清除库和文章参数', async () => {
    await mount();
    expect(container.querySelector('output')?.textContent).toBe('/document-store?store=a&entry=b');
    const tab = container.querySelector<HTMLButtonElement>('nav [aria-current="page"]')!;
    expect(tab.textContent).toBe('知识库');
    await act(async () => tab.click());
    expect(container.querySelector('output')?.textContent).toBe('/document-store');
  });

  it('把新增停靠到底栏，同一面板能访问当前库操作和全局快捷创建', async () => {
    const create = await mount();
    const dock = container.querySelector<HTMLButtonElement>('nav [data-tour-id="doc-create-fab"]')!;
    expect(document.querySelector('.create-fab')).toBeNull();
    await act(async () => dock.click());
    const sheet = document.querySelector('[role="dialog"]')!;
    expect(sheet.textContent).toContain('快捷创建');
    expect(sheet.querySelector('[data-mobile-entry="defect"]')).toBeTruthy();
    const upload = [...sheet.querySelectorAll('button')].find(item => item.textContent === '上传文件')!;
    await act(async () => upload.click());
    expect(create).toHaveBeenCalledOnce();
    expect(dock.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('手机快捷操作', () => {
  it.each([
    { permissions: ['access'], label: '接入客户端', path: '/mcp-console?create=1', excluded: '添加 PR' },
    { permissions: ['pr-review.use'], label: '添加 PR', path: '/pr-review?create=1', excluded: '接入客户端' },
  ])('在加号里按权限显示 $label，点击后直达表单', async ({ permissions, label, path, excluded }) => {
    useAuthStore.setState({ permissions, isRoot: false });
    try {
      await mount();
      await act(async () => container.querySelector<HTMLButtonElement>('nav [data-tour-id="doc-create-fab"]')!.click());
      const sheet = document.querySelector('[role="dialog"]')!;
      expect(sheet.textContent).not.toContain(excluded);
      const target = [...sheet.querySelectorAll('button')].find(item => item.textContent === label);
      expect(target).toBeTruthy();
      await act(async () => target!.click());
      expect(container.querySelector('output')?.textContent).toBe(path);
    } finally {
      useAuthStore.setState({ permissions: [] });
    }
  });
});
