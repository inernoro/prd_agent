// @vitest-environment jsdom
import { act, type ComponentProps, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ApiLogsListParams } from '@/services/contracts/apiLogs';

const archiveApi = vi.hoisted(() => vi.fn((_path: string, _options?: { signal?: AbortSignal }): Promise<unknown> => new Promise<never>(() => {})));
vi.mock('@/services/real/apiClient', () => ({ apiRequest: archiveApi, apiDownload: vi.fn() }));

const requests = vi.hoisted(() => ({
  list: vi.fn((_params?: ApiLogsListParams, _signal?: AbortSignal): Promise<unknown> => new Promise<never>(() => {})),
  meta: vi.fn((_signal?: AbortSignal, _options?: { filtersOnly: boolean }): Promise<unknown> =>
    Promise.resolve({ success: true, data: { clientTypes: [], methods: [], appNames: [] } })),
}));
vi.mock('@/services', () => ({ getApiLogs: requests.list, getApiLogsMeta: requests.meta, getApiLogDetail: vi.fn(), getLlmLogs: vi.fn() }));
vi.mock('react-router-dom', () => ({ useSearchParams: () => [new URLSearchParams()] }));
vi.mock('./LogArchivePanel', () => ({ default: () => null }));
vi.mock('@/components/UserSearchSelect', () => ({ UserSearchSelect: () => null }));
vi.mock('@/components/design/SearchableSelect', () => ({ SearchableSelect: () => null }));
vi.mock('@/components/ui/Dialog', () => ({ Dialog: () => null }));
vi.mock('@/components/ui/VideoLoader', () => ({ MapSpinner: () => null }));
vi.mock('@/components/design/GlassCard', () => ({ GlassCard: ({ children }: PropsWithChildren) => <div>{children}</div> }));
vi.mock('@/components/design/Badge', () => ({ Badge: ({ children }: PropsWithChildren) => <span>{children}</span> }));
vi.mock('@/components/design/Button', () => ({ Button: ({ children, onClick, disabled }: ComponentProps<'button'>) => <button onClick={onClick} disabled={disabled}>{children}</button> }));
import SystemLogsTab from './SystemLogsTab';

let host: HTMLDivElement;
let root: Root;
let unmounted: boolean;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  vi.useFakeTimers();
  vi.clearAllMocks();
  requests.list.mockImplementation(() => new Promise<never>(() => {}));
  host = document.createElement('div'); document.body.append(host);
  root = createRoot(host); unmounted = false;
});
afterEach(async () => {
  if (!unmounted) await act(async () => root.unmount());
  host.remove(); vi.useRealTimers();
});

it('requests compact metadata only when the caller opts in and forwards cancellation', async () => {
  const { getApiLogsMetaReal } = await import('@/services/real/apiLogs');
  const { signal } = new AbortController();
  archiveApi.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: true });
  await getApiLogsMetaReal();
  await getApiLogsMetaReal(signal, { filtersOnly: true });
  expect(archiveApi.mock.calls[0][0]).toBe('/api/logs/api/meta');
  expect(archiveApi.mock.calls[1]).toEqual(['/api/logs/api/meta?filtersOnly=true', expect.objectContaining({ signal })]);
});

it('keeps one pending poll, loads the page once, and cancels work when leaving', async () => {
  await act(async () => root.render(<SystemLogsTab />));
  await act(async () => vi.advanceTimersByTime(30000));
  expect(requests.list.mock.calls.filter(([p]) => p?.status === 'running')).toHaveLength(1);
  expect(requests.list.mock.calls.filter(([p]) => p?.status !== 'running')).toHaveLength(1);
  const signals = requests.list.mock.calls.map(([, signal]) => signal);
  expect(signals.every((s) => s && !s.aborted)).toBe(true);
  await act(async () => root.unmount()); unmounted = true;
  expect(signals.every((s) => s?.aborted)).toBe(true);
  expect(requests.meta).not.toHaveBeenCalled();
});

it('shows history before reading filter values, ignores an obsolete page and cancels pending options on exit', async () => {
  const pending: ((result: unknown) => void)[] = [];
  requests.list.mockImplementation((p) => p?.status === 'running' ? Promise.resolve({ success: true, data: { items: [] } })
    : new Promise((resolve) => pending.push(resolve)));
  requests.meta.mockImplementationOnce(() => new Promise<never>(() => {}));
  await act(async () => root.render(<SystemLogsTab />));
  expect(requests.meta).not.toHaveBeenCalled();
  const path = host.querySelector<HTMLInputElement>('input[placeholder="path"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(path, '/test');
    path.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const page = { success: true, data: { items: [], total: 42 } };
  await act(async () => pending[0](page));
  expect(requests.meta).not.toHaveBeenCalled();
  await act(async () => pending[1](page));
  expect(host.textContent).toContain('共 42 条');
  expect(requests.meta).toHaveBeenCalledWith(expect.any(AbortSignal), { filtersOnly: true });
  await act(async () => root.unmount()); unmounted = true;
  expect(requests.meta.mock.calls[0][0]?.aborted).toBe(true);
});

it('lets users retry just the options after a timeout, even if the first history query also failed', async () => {
  requests.list.mockResolvedValue({ success: false, error: { message: '日志查询超时' } });
  requests.meta.mockResolvedValueOnce({ success: false, error: { message: 'database diagnostics' } });
  await act(async () => root.render(<SystemLogsTab />));
  expect(host.textContent).toContain('日志查询超时');
  expect(host.textContent).not.toContain('database diagnostics');
  const retry = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '重试筛选项')!;
  expect(retry).toBeDefined();
  requests.list.mockClear();
  await act(async () => retry.click());
  expect(requests.meta).toHaveBeenCalledTimes(2);
  expect(requests.list).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain('重试筛选项');
  expect(host.textContent).toContain('日志查询超时');
});

it('resets changed filters to the first page while retaining normal pagination', async () => {
  requests.list.mockImplementation(async (params) => ({ success: true, data: { items: [], total: 150, page: params?.page ?? 1, pageSize: 30 } }));
  await act(async () => root.render(<SystemLogsTab />));
  const next = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '下一页')!;
  await act(async () => next.click());
  expect(requests.list.mock.calls.filter(([p]) => p?.status !== 'running').at(-1)?.[0]?.page).toBe(2);
  requests.list.mockClear();
  const path = host.querySelector<HTMLInputElement>('input[placeholder="path"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(path, '/changed');
    path.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const filtered = requests.list.mock.calls.filter(([p]) => p?.status !== 'running' && p?.path === '/changed');
  expect(filtered).toHaveLength(1);
  expect(filtered[0][0]?.page).toBe(1);
});

it('cancels obsolete archive queries and ignores late results after filters, close and unmount', async () => {
  const { default: ArchivePanel } = await vi.importActual<typeof import('./LogArchivePanel')>('./LogArchivePanel');
  const pending: { signal?: AbortSignal; resolve: (value: unknown) => void }[] = [];
  archiveApi.mockImplementation((path, options) => {
    if (path.includes('/policy')) return Promise.resolve({ success: true, data: { ready: true, enabled: false, hotDays: 30, error: '' } });
    return new Promise((resolve) => pending.push({ signal: options?.signal, resolve }));
  });
  await act(async () => root.render(<ArchivePanel />));
  const toggle = () => host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click();
  await act(async () => toggle());
  expect(pending).toHaveLength(1);
  await act(async () => vi.advanceTimersByTime(30000));
  expect(pending).toHaveLength(1);
  expect(pending[0].signal?.aborted).toBe(false);
  const request = host.querySelector<HTMLInputElement>('input[aria-label="请求标识"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(request, 'new-query');
    request.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(pending[0].signal?.aborted).toBe(true);
  expect(pending).toHaveLength(2);
  await act(async () => {
    pending[1].resolve({ success: true, data: { items: [] } });
    pending[0].resolve({ success: false, error: { message: 'obsolete failure' } });
  });
  expect(host.textContent).not.toContain('obsolete failure');
  await act(async () => vi.advanceTimersByTime(15000));
  expect(pending).toHaveLength(3);
  await act(async () => toggle());
  expect(pending[2].signal?.aborted).toBe(true);
  await act(async () => pending[2].resolve({ success: false, error: { message: 'closed failure' } }));
  await act(async () => toggle());
  expect(host.textContent).not.toContain('closed failure');
  expect(pending).toHaveLength(4);
  await act(async () => root.unmount()); unmounted = true;
  expect(pending[3].signal?.aborted).toBe(true);
});
