// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import { BUILTIN_TOOLS, useToolboxStore } from '@/stores/toolboxStore';
import AiToolboxPage from './AiToolboxPage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const toolbox = useToolboxStore.getState();
const auth = useAuthStore.getState();
let root: ReturnType<typeof createRoot>;
let node: HTMLDivElement;
function Location() {
  return <output>{useLocation().pathname}</output>;
}
function resize(width: number) {
  vi.stubGlobal('innerWidth', width);
  window.dispatchEvent(new Event('resize'));
}
function tiles() {
  return Array.from(node.querySelectorAll<HTMLButtonElement>('.tool-tile-name'));
}

beforeEach(async () => {
  resize(375);
  useAuthStore.setState({ permissions: ['access', 'web-pages.read'], isRoot: false });
  useToolboxStore.setState({
    items: [], loadItems: vi.fn(() => new Promise<void>(() => {})), trackRecentlyUsed: vi.fn(),
    recentlyUsedIds: ['builtin-quick-creation', 'builtin-web-pages'],
  });
  node = document.createElement('div');
  document.body.append(node);
  root = createRoot(node);
  await act(async () => root.render(<MemoryRouter initialEntries={['/ai-toolbox']}><AiToolboxPage /><Location /></MemoryRouter>));
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  useAuthStore.setState(auth);
  useToolboxStore.setState(toolbox);
  vi.unstubAllGlobals();
  window.dispatchEvent(new Event('resize'));
});

it('加载中也能直接打开两张卡，响应到达后不会重复，手机顶部与卡片一起滚动', async () => {
  expect(tiles().slice(0, 2).map((el) => el.textContent)).toEqual(['快速创作', '网页托管']);
  expect(node.querySelector('.toolbox-content')?.classList.contains('overflow-auto')).toBe(false);
  expect(node.querySelector('.task-discovery-recent')).toBeNull();
  await act(async () => tiles()[0].click());
  expect(node.querySelector('output')?.textContent).toBe('/quick-creation-agent');
  await act(async () => tiles()[1].click());
  expect(node.querySelector('output')?.textContent).toBe('/web-pages');
  await act(async () => useToolboxStore.setState({ items: BUILTIN_TOOLS }));
  expect(tiles().filter((el) => ['快速创作', '网页托管'].includes(el.textContent ?? ''))).toHaveLength(2);
  expect(node.querySelectorAll('[aria-label="创作与托管"] .tool-tile-mark')).toHaveLength(2);
});

it('搜索、分类和权限按原规则过滤，切回桌面恢复原有分组和滚动区', async () => {
  await act(async () => useToolboxStore.setState({ searchQuery: '网页托管' }));
  expect(tiles()[0].textContent).toBe('网页托管');
  expect(node.querySelector('[aria-label="创作与托管"]')).toBeNull();
  await act(async () => useToolboxStore.setState({ category: 'mine', searchQuery: '' }));
  expect(tiles()).toHaveLength(0);
  await act(async () => {
    useAuthStore.setState({ permissions: ['access'] });
    useToolboxStore.setState({ category: 'all' });
  });
  expect(tiles()[0].textContent).toBe('快速创作');
  expect(tiles()[0].closest('.tool-tile')?.getAttribute('data-display-mode')).toBe('list');
  expect(tiles().some((el) => el.textContent === '网页托管')).toBe(false);
  await act(async () => resize(1280));
  expect(node.querySelector('[aria-label="创作与托管"]')).toBeNull();
  expect(node.querySelector('.toolbox-content')?.classList.contains('overflow-auto')).toBe(true);
});
