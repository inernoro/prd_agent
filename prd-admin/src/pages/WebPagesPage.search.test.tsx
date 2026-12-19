// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WebPagesPage from './WebPagesPage';

const { listSites, viewport } = vi.hoisted(() => ({
  listSites: vi.fn(),
  viewport: { isMobile: false },
}));

vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => viewport,
  useIsMobile: () => viewport.isMobile,
}));
vi.mock('@/services', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services')>(),
  listSites,
  listSiteFolders: async () => ({ success: true, data: { folders: [] } }),
  listSiteTags: async () => ({ success: true, data: { tags: [] } }),
  listWebFolders: async () => ({ success: true, data: { items: [] } }),
  listSiteShares: async () => ({ success: true, data: { items: [] } }),
}));
vi.mock('@/services/real/teams', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/real/teams')>(),
  listMyTeams: async () => ({ success: true, data: { items: [] } }),
}));
vi.mock('@/services/real/quickCreation', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/real/quickCreation')>(),
  listQuickCreationTemplates: async () => ({ success: true, data: [] }),
}));
vi.mock('@/components/web-hosting/useRelatedSummaries', () => ({ useRelatedSummaries: () => ({}) }));
vi.mock('@/components/web-hosting/useSitePreviewHtml', () => ({
  useSitePreviewHtml: () => ({ srcDoc: '<input autofocus>' }),
}));

vi.mock('@/services/real/webPages', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/real/webPages')>(),
  getSite: async () => ({ success: true, data: { ...site, id: 'film', sourceType: 'quick-creation', isCodeVideo: true } }),
}));
vi.mock('@/components/web-hosting/SitePreviewModal', () => ({
  default: ({ onClose }: { onClose: () => void }) => <button data-close-film onClick={onClose}>关闭影片</button>,
}));

const site = {
  id: 'site-1', title: '架构', siteUrl: 'https://example.test/index.html', files: [],
  tags: [], teamIds: [], sourceType: 'upload', visibility: 'private',
  createdAt: '2026-11-27T00:00:00Z', updatedAt: '2026-11-27T00:00:00Z',
};
const preview = 'iframe[title="preview"]';
const viewModePreference = 'webpages.pref.viewMode';
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe() {
      this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    disconnect() {}
  });
  listSites.mockReset().mockImplementation(async ({ keyword }) => ({
    success: true,
    data: {
      items: keyword === '架构' ? [site] : [{ ...site, id: 'initial', title: '初始网页' }],
      total: 1,
    },
  }));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.removeItem(viewModePreference);
  vi.unstubAllGlobals();
});

function inputText(input: HTMLInputElement, value: string, isComposing = false) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing }));
}

it('手机托管列表仍在加载时，生成按钮只在 CDS 浮条存在时上移，并能立即进入快速创作', async () => {
  viewport.isMobile = true;
  listSites.mockImplementationOnce(() => new Promise(() => {}));
  const router = createMemoryRouter([
    { path: '/web-pages', element: <WebPagesPage /> },
    { path: '/quick-creation-agent', element: <div /> },
  ], { initialEntries: ['/web-pages'] });
  const style = document.createElement('style');
  style.textContent = readFileSync(path.resolve(__dirname, '../components/web-hosting/web-hosting-toolbar.css'), 'utf8');
  const widget = document.createElement('div');
  widget.id = 'cds-v13-widget';
  document.head.append(style);
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const page = host.querySelector<HTMLElement>('[data-tour-id="webpages-root"]')!;
    expect(page.classList.contains('overflow-auto')).toBe(true);
    const button = host.querySelector<HTMLButtonElement>('[data-tour-id="webpages-mobile-generate"]')!;
    expect(host.textContent).toContain('加载中');
    const fullHeight = getComputedStyle(page).maxHeight;
    const normal = getComputedStyle(button).marginBottom;
    expect(parseFloat(normal) || 0).toBe(0);
    document.body.append(widget);
    expect(getComputedStyle(page).maxHeight).toBe('calc(100% - 48px)');
    expect(getComputedStyle(button).marginBottom).toBe('48px');
    widget.remove();
    expect(getComputedStyle(page).maxHeight).toBe(fullHeight);
    expect(getComputedStyle(button).marginBottom).toBe(normal);
    document.body.append(widget);
    await act(async () => button.click());
    expect(router.state.location).toMatchObject({ pathname: '/quick-creation-agent', search: '?from=web-pages' });
  } finally {
    widget.remove();
    style.remove();
    router.dispose();
  }
});

it('手机网格只报一次数量，点多选后整张封面用于勾选，取消后恢复浏览', async () => {
  viewport.isMobile = true;
  localStorage.setItem(viewModePreference, 'grid');
  await act(async () => root.render(<MemoryRouter initialEntries={['/web-pages']}><WebPagesPage /></MemoryRouter>));
  const button = (label: string) => Array.from(host.querySelectorAll('button')).find(item => item.textContent === label)!;
  expect(host.textContent?.match(/1 个站点/g)).toHaveLength(1);
  expect(host.querySelector('[data-site-select]')).toBeNull();
  expect(host.querySelector('[data-site-details-button]')).not.toBeNull();
  expect(host.querySelector('[data-site-card-meta]')).toBeNull();
  await act(async () => button('多选').click());
  expect(host.querySelector('[data-site-select]')?.getAttribute('aria-pressed')).toBe('false');
  await act(async () => host.querySelector<HTMLElement>('[data-site-card-thumbnail]')!.click());
  expect(host.querySelector('[data-site-select]')?.getAttribute('aria-pressed')).toBe('true');
  await act(async () => button('取消选择').click());
  expect(host.querySelector('[data-site-select]')).toBeNull();
});

it.each([
  ['桌面网格', false, 'grid', '搜索标题、描述、标签'],
  ['桌面列表', false, 'list', '搜索标题、描述、标签'],
  ['移动端网格', true, 'grid', '搜索站点名称、描述...'],
  ['移动端列表', true, 'list', '搜索站点名称、描述...'],
] as const)('%s仅用已确认的拼音选词搜索，实时预览在输入期间暂停', async (_name, mobile, viewMode, placeholder) => {
  viewport.isMobile = mobile;
  localStorage.setItem(viewModePreference, viewMode);
  await act(async () => root.render(<MemoryRouter initialEntries={['/web-pages']}><WebPagesPage /></MemoryRouter>));
  const input = host.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
  const previewCount = host.querySelectorAll(preview).length;
  expect(previewCount).toBeGreaterThan(0);
  const initialRequests = listSites.mock.calls.length;

  await act(async () => {
    input.focus();
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    inputText(input, 'jiagou', true);
  });
  expect(input.value).toBe('jiagou');
  expect(listSites).toHaveBeenCalledTimes(initialRequests);
  expect(host.querySelector(preview)).toBeNull();
  expect(document.activeElement).toBe(input);

  await act(async () => {
    inputText(input, '架构', true);
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '架构' }));
  });
  expect(listSites).toHaveBeenCalledTimes(initialRequests + 1);
  expect(listSites).toHaveBeenLastCalledWith(expect.objectContaining({ keyword: '架构' }));
  expect(host.querySelector('[data-site-selection-surface] [data-hosted-site-id="site-1"]')?.textContent).toContain('架构');
  expect(host.querySelector(preview)).toBeNull();
  expect(document.activeElement).toBe(input);

  await act(async () => inputText(input, ''));
  expect(listSites).toHaveBeenLastCalledWith(expect.objectContaining({ keyword: undefined }));
  await act(async () => input.blur());
  expect(host.querySelectorAll(preview)).toHaveLength(previewCount);
});

it.each(['grid', 'list'])('从关联打开影片期间暂停背景网页预览，关闭后恢复（%s）', async viewMode => {
  viewport.isMobile = false;
  localStorage.setItem(viewModePreference, viewMode);
  await act(async () => root.render(<MemoryRouter initialEntries={['/web-pages?openSite=film']}><WebPagesPage /></MemoryRouter>));
  const close = host.querySelector<HTMLButtonElement>('[data-close-film]')!;
  expect(close).not.toBeNull();
  expect(host.querySelector(preview)).toBeNull();
  await act(async () => close.click());
  expect(host.querySelector(preview)).not.toBeNull();
});
