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
  expect(readFileSync('src/pages/emergence/workbench/workbench.css', 'utf8'), '太阳真的按它挪').toContain('.emw[data-mode=map] .emw-core { translate: 0 var(--slide, 0px); }');
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
