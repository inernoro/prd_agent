// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { useHistoryBackedView } from '../useHistoryBackedView';

// 即使还有站内上一页，深链也不能退到不相关的页面。
vi.mock('../useSmartBack', () => ({ canGoBackInApp: () => true }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function Photo() {
  const [photo, select] = useState<string | null>(null);
  useHistoryBackedView({
    param: 'workPhoto',
    rememberPushedEntry: true,
    value: photo,
    onExit: () => select(null),
    onRestore: value => select(value),
  });
  return <button onClick={() => select(photo ? null : '1')}>{photo ? '关闭' : '放大'}</button>;
}

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

async function renderPhoto(initial: string[]) {
  const router = createMemoryRouter([{ path: '*', element: <Photo /> }], { initialEntries: initial });
  const host = document.createElement('div');
  const root = createRoot(host);
  cleanup = () => {
    act(() => root.unmount());
    router.dispose();
  };
  await act(async () => { root.render(<RouterProvider router={router} />); });
  const tap = () => act(async () => { host.querySelector('button')!.click(); });
  return { router, host, tap };
}

it('返回、前进后手动关闭放大图，只退一层就回到原作品，再返回能回列表', async () => {
  const { router, host, tap } = await renderPhoto(['/list', '/work']);
  const original = router.state.location.key;
  await tap();
  await act(async () => { await router.navigate(-1); });
  expect(host.textContent).toBe('放大');
  await act(async () => { await router.navigate(1); });
  expect(host.textContent).toBe('关闭');
  await tap();
  expect(router.state.location.key).toBe(original);
  await act(async () => { await router.navigate(-1); });
  expect(router.state.location.pathname).toBe('/list');
});

it('直接打开带相同查询值的链接时，关闭只清掉参数', async () => {
  const { router, host, tap } = await renderPhoto(['/other', '/work?workPhoto=1']);
  expect(host.textContent).toBe('关闭');
  await tap();
  expect(router.state.location.pathname).toBe('/work');
  expect(router.state.location.search).toBe('');
  expect(router.state.historyAction).toBe('REPLACE');
});
