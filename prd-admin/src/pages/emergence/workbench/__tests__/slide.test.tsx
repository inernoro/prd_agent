// @vitest-environment jsdom
/** 手机上太阳画在内容后面：往下滚时跟着滚走，换一屏回到原处 */
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { EmergenceWorkbench } from '../EmergenceWorkbench';
import type { Direction } from '../model';
import { useWorkbench } from '../store';

const fail = vi.hoisted(() => vi.fn(async () => ({ success: false, data: null, error: { code: 'X', message: '' } })));
vi.mock('@/services', async (load) => ({ ...await load<object>(), listEmergenceTrees: fail, getEmergenceTree: fail, listEmergenceLenses: fail }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isMobile: true }), useIsMobile: () => true }));

const direction = (id: string): Direction => ({ id, parentId: 'origin', title: `方向${id}`, description: '', task: '', audience: '', unknown: '', refs: [], notes: [], inherited: [], value: 3, difficulty: 2, status: 'idea', face: 0 });

it('方向页往下滚，太阳跟着走；打开一条再回来，从原处看起', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  Element.prototype.scrollIntoView = vi.fn();
  const now = useWorkbench.getState();
  useWorkbench.setState({ view: 'map', opening: 'idle', selected: undefined, session: { ...now.session, id: 't', directions: [direction('1'), direction('2')], origin: { title: '目标', refs: [], notes: [] } } });
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={['/emergence?tree=t']}><EmergenceWorkbench /></MemoryRouter>));
  await act(async () => useWorkbench.setState({ view: 'map', opening: 'idle', session: { ...useWorkbench.getState().session, id: 't', directions: [direction('1'), direction('2')], origin: { title: '目标', refs: [], notes: [] } } }));
  const page = host.querySelector<HTMLElement>('.emw')!, slid = () => page.style.getPropertyValue('--slide'), list = () => host.querySelector<HTMLElement>('[data-testid=direction-list]')!;
  expect(page.dataset.mode).toBe('map');
  await act(async () => { Object.defineProperty(list(), 'scrollTop', { value: 160, configurable: true }); list().dispatchEvent(new Event('scroll', { bubbles: true })); });
  expect(slid()).toBe('-160px');
  await act(async () => useWorkbench.setState({ selected: '1' }));
  await act(async () => useWorkbench.setState({ selected: undefined }));
  expect(slid()).toBe('0px');
  // 从列表点开时保留卡片的位置，详情期间前面多出一项也要跟着原卡返回。
  const measure = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const parent = this.closest<HTMLElement>('.emw-list');
    const index = parent ? [...parent.querySelectorAll('[data-testid=direction-item]')].indexOf(this) : -1;
    const top = parent && index !== -1 ? 100 + index * 120 - parent.scrollTop : 0;
    return new DOMRect(0, top, 390, 120);
  });
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  try {
    list().scrollTop = 160;
    await act(async () => { list().querySelector<HTMLElement>('[data-id="2"]')!.click(); });
    expect(slid()).toBe('0px');
    await act(async () => useWorkbench.setState(s => ({ session: { ...s.session, directions: [direction('new'), ...s.session.directions] } })));
    await act(async () => { host.querySelector<HTMLElement>('[aria-label="收起方向"]')!.click(); });
    expect(list().scrollTop).toBe(280);
    expect(slid()).toBe('-280px');
  } finally {
    measure.mockRestore();
    height.mockRestore();
  }
  expect(readFileSync('src/pages/emergence/workbench/workbench.css', 'utf8'), '太阳真的按它挪').toContain('.emw[data-mode=map] .emw-core { translate: 0 var(--slide, 0px); }');
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
