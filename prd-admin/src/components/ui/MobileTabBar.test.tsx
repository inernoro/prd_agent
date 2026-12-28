// @vitest-environment jsdom
import { act, StrictMode, useContext, useImperativeHandle, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import { MobileTabBar } from './MobileTabBar';
import { MobileCreateSlot, MobileHomeDock, useHomeDock, type HomeDockActions } from '@/components/mobile/createSlot';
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

describe('首页先显示底栏，随后挂载内容', () => {
  function Home({ actions }: { actions: HomeDockActions }) {
    const dock = useContext(MobileHomeDock);
    useImperativeHandle(dock, () => actions, [actions]);
    return null;
  }

  function Shell({ viewer, actions }: { viewer: string | null; actions?: HomeDockActions }) {
    const dock = useHomeDock(viewer);
    return <>
      <MobileTabBar onHomeAction={dock?.request} />
      <MobileHomeDock.Provider value={dock?.connect ?? null}>
        {actions && <Home actions={actions} />}
      </MobileHomeDock.Provider>
    </>;
  }

  async function open() {
    document.body.appendChild(container);
    root = createRoot(container);
    const render = async (viewer: string | null, actions?: HomeDockActions) =>
      act(async () => root.render(<StrictMode><MemoryRouter>
        <Shell viewer={viewer} actions={actions} />
      </MemoryRouter></StrictMode>));
    await render('first');
    const press = async (label: string) => {
      const button = [...container.querySelectorAll<HTMLButtonElement>('nav button')].find(b =>
        b.textContent === label || b.getAttribute('aria-label') === label);
      await act(async () => button!.click());
    };
    return { render, press, actions: { browse: vi.fn(), create: vi.fn(), scrollTop: vi.fn() } };
  }

  it.each([['浏览', 'browse'], ['新建', 'create']] as const)('首次轻点%s，在首页挂载时只执行一次', async (label, key) => {
    const { render, press, actions } = await open();
    await press(label);
    await render('first', actions);
    expect(actions[key]).toHaveBeenCalledOnce();
    await render('first', { ...actions });
    expect(actions[key]).toHaveBeenCalledOnce();
    await press(label);
    expect(actions[key]).toHaveBeenCalledTimes(2);
  });

  it('内容加载前连续点不同入口只响应最后一次', async () => {
    const { render, press, actions } = await open();
    await press('浏览');
    await press('新建');
    await render('first', actions);
    expect(actions.browse).not.toHaveBeenCalled();
    expect(actions.create).toHaveBeenCalledOnce();
  });

  it('离开首页再返回或更换账号，不带入原来的点击', async () => {
    const { render, press, actions } = await open();
    await press('浏览');
    await render(null);
    await render('first', actions);
    expect(actions.browse).not.toHaveBeenCalled();
    await render('first');
    await press('新建');
    await render('second', actions);
    expect(actions.create).not.toHaveBeenCalled();
    await press('首页');
    expect(actions.scrollTop).toHaveBeenCalledOnce();
  });
});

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

describe('底栏镜片', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function start() {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? Array.from(this.parentElement.children).indexOf(this) - 1 : 0;
      return new DOMRect(Math.max(0, index) * 64, 0, this.classList.contains('mobile-dock-rail') ? 320 : 64, 50);
    });
    await mount();
    expect(container.querySelector<HTMLElement>('.mobile-dock-marker')?.style.width).toBe('64px');
    const tab = container.querySelector<HTMLButtonElement>('.mobile-dock-tab[aria-current]')!;
    tab.setPointerCapture = vi.fn();
    const point = (type: string, clientX: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX });
      Object.assign(event, { pointerId: 1, isPrimary: true });
      tab.dispatchEvent(event);
    };
    point('pointerdown', 224);
    point('pointermove', 160);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    point('pointermove', 32);
    expect(container.querySelector('[data-under-lens]')?.textContent).toBe('首页');
    expect(tab.getAttribute('aria-current')).toBe('page');
    return { point, tab };
  }

  it('横跨加号，松手才跳转，忽略浏览器补发给起点的点击', async () => {
    const { point, tab } = await start();
    await act(async () => {
      point('pointerup', 32);
      // 路由尚未提交时，镜片也不能先退回原页。
      expect(tab.getAttribute('aria-current')).toBe('page');
      expect(container.querySelector('[data-under-lens]')?.textContent).toBe('首页');
    });
    await act(async () => { tab.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })); });
    expect(container.querySelector('output')?.textContent).toBe('/');
    expect(container.querySelector('[aria-current]')?.textContent).toBe('首页');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('手势取消后镜片复位，不离开当前文章', async () => {
    const { point, tab } = await start();
    point('pointercancel', 32);
    expect(container.querySelector('[data-under-lens]')).toBe(tab);
    expect(container.querySelector('output')?.textContent).toBe('/document-store?store=a&entry=b');
  });
});
