// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { EmergenceWork } from '@/services/contracts/emergence';
import { triedOf } from '../model';
import { useWorkbench } from '../store';
import { TrialSheet } from '../TrialSheet';

const api = vi.hoisted(() => ({ mark: vi.fn(), settle: vi.fn(), detail: vi.fn() }));
vi.mock('@/services', async (load) => ({ ...await load<object>(), markEmergenceTrial: api.mark, settleEmergenceTrial: api.settle, getEmergenceDetail: api.detail }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isMobile: false }) }));

const row = (id: string, held?: boolean) => ({ id, ask: `${id} 能不能成`, how: '找三位客户试', from: '还不知道', held });
const trial = (over: Partial<EmergenceWork> = {}): EmergenceWork => ({ id: 'w', treeId: 't', nodeId: 'n', kind: 'trial', title: '两问选套餐', state: 'running', stateLabel: '还有 1 件没写结果', createdAt: '', rows: [row('a', true), row('b')], ...over });
const $ = <T extends HTMLElement>(id: string) => document.querySelector<T>(`[data-testid=${id}]`);
const put = (work: EmergenceWork) => useWorkbench.setState((s) => ({ trying: 'w', session: { ...s.session, id: 't', works: [work] } }));

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('没写完不能写回；点完最后一件马上写回，也等结果存完再写', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let saved!: () => void;
  const done = trial({ rows: [row('a', true), row('b', false)] });
  api.mark.mockImplementation(() => new Promise((r) => { saved = () => r({ success: true, data: { work: done } }); }));
  api.settle.mockResolvedValue({ success: true, data: {} });
  api.detail.mockResolvedValue({ success: false, data: null, error: null });
  put(trial());
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  await act(async () => root.render(<TrialSheet />));
  expect($('trial')!.dataset.left).toBe('1');
  expect($<HTMLButtonElement>('trial-settle')!.disabled).toBe(true);
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid=failed]')].at(-1)!.click());
  expect(api.mark).toHaveBeenCalledWith('w', 'b', false);
  expect($<HTMLButtonElement>('trial-settle')!.disabled).toBe(false);
  await act(async () => $('trial-settle')!.click());
  expect(api.settle, '最后一件还没存完').not.toHaveBeenCalled();
  await act(async () => saved());
  expect(api.settle).toHaveBeenCalledWith('w');
  await act(async () => root.unmount());
  host.remove();
});

it('写回以后只能看，改不了当时的结果', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  put(trial({ settledAt: '2026-12-04T00:00:00Z', rows: [row('a', true), row('b', false)] }));
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  await act(async () => root.render(<TrialSheet />));
  expect($('trial-settle')).toBeNull();
  expect([...document.querySelectorAll<HTMLButtonElement>('[data-testid=held], [data-testid=failed]')].every((b) => b.disabled)).toBe(true);
  await act(async () => root.unmount());
  host.remove();
});

it('写回以后，方向上才看得到试过的结果', () => {
  expect(triedOf({ works: [trial()] }, 'n')).toBeUndefined();
  expect(triedOf({ works: [trial({ settledAt: '2026-12-04T00:00:00Z' })] }, 'n')).toHaveLength(2);
  expect(triedOf({ works: [trial({ settledAt: '2026-12-04T00:00:00Z' })] }, 'other')).toBeUndefined();
});
