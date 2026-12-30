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

it('sends the same date range and cancellation signal for deferred statistics', async () => {
  const { getApiLogsReal } = await import('@/services/real/apiLogs');
  const { signal } = new AbortController();
  const params = { page: 1, excludeRunning: true, from: '2026-08-01', to: '2026-12-29' };
  for (let i = 0; i < 3; i++) archiveApi.mockResolvedValueOnce({ success: true });
  await getApiLogsReal({ ...params, phase: 'page' }, signal);
  await getApiLogsReal({ ...params, phase: 'total', previewKey: 'order' }, signal);
  await getApiLogsReal({ ...params, page: 2, historyKey: 'saved' }, signal);
  const url = '/api/logs/api?page=1&excludeRunning=true&from=2026-08-01&to=2026-12-29';
  expect(archiveApi.mock.calls).toEqual([
    [url + '&phase=page', expect.objectContaining({ signal })],
    [url + '&phase=total&previewKey=order', expect.objectContaining({ signal })],
    [url.replace('page=1', 'page=2') + '&historyKey=saved', expect.objectContaining({ signal })],
  ]);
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
  requests.list.mockImplementation(async (params) => ({ success: true, data: { items: [], total: 150, historyKey: 'old', page: params?.page ?? 1, pageSize: 30 } }));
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
  expect(filtered[0][0]?.historyKey).toBeUndefined();
});

const row = (path: string) => ({ id: path, path, method: 'GET', statusCode: 200, durationMs: 50 });
const preview = { success: true, data: { items: [row('/recent')], total: null, hasMore: true, previewKey: 'order' } };
const button = (label: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === label)!;

const pendingPage = (page: number) => ({ success: true, data: {
  items: [row('/shown-' + page)], total: null, hasMore: page < 3,
  historyKey: 'preview', previewKey: page === 1 ? 'preview' : undefined,
} });
const counted = { success: true, data: { items: [], total: 1039350, historyKey: 'verified' } };

it.each([true, false])('continues from the verified position regardless of response order (count first %s)', async countFirst => {
  let finish!: (value: unknown) => void;
  let second!: (value: unknown) => void;
  requests.list.mockImplementation(async p => {
    if (p?.status === 'running') return { success: true, data: { items: [] } };
    if (p?.phase === 'total') return new Promise(resolve => { finish = resolve; });
    if (p?.page === 2) return new Promise(resolve => { second = resolve; });
    if (p?.page === 3) return { ...counted, data: { ...counted.data, items: [row('/third')] } };
    return pendingPage(1);
  });
  await act(async () => root.render(<SystemLogsTab />));
  expect(host.textContent).toContain('第 1 页');
  expect(button('下一页').disabled).toBe(false);
  await act(async () => button('应用过滤').click());
  await act(async () => button('下一页').click());
  expect(requests.list.mock.calls.at(-1)?.[0]).toMatchObject({ historyKey: 'preview', page: 2 });
  expect(requests.list.mock.calls.find(([p]) => p?.phase === 'total')![1]?.aborted).toBe(false);
  expect(requests.meta).not.toHaveBeenCalled();
  if (countFirst) await act(async () => finish(counted));
  await act(async () => second(pendingPage(2)));
  if (!countFirst) {
    expect(host.textContent).toContain('第 2 页');
    expect(host.textContent).toContain('正在统计总数');
    expect(requests.meta).not.toHaveBeenCalled();
    await act(async () => finish(counted));
  }
  expect(host.textContent).toContain('GET /shown-2');
  expect(host.textContent).toContain('共 1039350 条 · 第 2/34645 页');
  await act(async () => button('下一页').click());
  expect(requests.list.mock.calls.at(-1)?.[0]).toMatchObject({ historyKey: 'verified', page: 3 });
  expect(host.textContent).toContain('GET /third');
  expect(requests.list.mock.calls.filter(([p]) => p?.phase === 'total')).toHaveLength(1);
  expect(requests.meta).toHaveBeenCalledTimes(1);
});

it('finishes the requested page on the verified window when a late preview expires', async () => {
  let countedPage!: (value: unknown) => void;
  let expired!: (value: unknown) => void;
  requests.list.mockImplementation(async p => {
    if (p?.status === 'running') return { success: true, data: { items: [] } };
    if (p?.phase === 'total') return new Promise(resolve => { countedPage = resolve; });
    if (p?.historyKey === 'preview') return new Promise(resolve => { expired = resolve; });
    if (p?.historyKey === 'verified') return { ...counted, data: { ...counted.data, items: [row('/verified-2')] } };
    return pendingPage(1);
  });
  await act(async () => root.render(<SystemLogsTab />));
  await act(async () => button('下一页').click());
  await act(async () => countedPage(counted));
  await act(async () => expired({ success: false, error: { code: 'LOG_HISTORY_EXPIRED' } }));
  expect(requests.list.mock.calls.filter(([p]) => p?.page === 2).map(([p]) => p?.historyKey)).toEqual(['preview', 'verified']);
  expect(host.textContent).toContain('GET /verified-2');
  expect(host.textContent).toContain('共 1039350 条 · 第 2/34645 页');
  expect(host.textContent).not.toContain('重新查询');
  expect(requests.list.mock.calls.filter(([p]) => p?.phase === 'total')).toHaveLength(1);
});

it('uses only full preview pages, retries just the count and discards an in-flight page on reordering', async () => {
  let finish!: (value: unknown) => void;
  let prev!: (value: unknown) => void;
  let retry = false;
  requests.list.mockImplementation(async p => {
    if (p?.status === 'running') return { success: true, data: { items: [] } };
    if (p?.phase === 'total') return retry ? new Promise(resolve => { finish = resolve; }) : { success: false };
    if (retry) return new Promise(resolve => { prev = resolve; });
    return pendingPage(p!.page!);
  });
  await act(async () => root.render(<SystemLogsTab />));
  await act(async () => button('下一页').click());
  await act(async () => button('下一页').click());
  expect(host.textContent).toContain('GET /shown-3');
  expect(button('下一页').disabled).toBe(true);
  retry = true;
  await act(async () => button('重试统计').click());
  expect(requests.list.mock.calls.at(-1)?.[0]).toMatchObject({ previewKey: 'preview', phase: 'total', page: 1 });
  await act(async () => button('上一页').click());
  await act(async () => finish({ success: true, data: {
    items: [row('/correct')], total: 91, historyKey: 'verified', replacePage: true,
  } }));
  expect(requests.list.mock.calls.at(-1)?.[1]?.aborted).toBe(true);
  await act(async () => prev(pendingPage(2)));
  expect(host.textContent).toContain('日志顺序已更新');
  expect(host.textContent).toContain('共 91 条 · 第 1/4 页');
  expect(host.textContent).toContain('GET /correct');
  expect(host.textContent).not.toContain('GET /shown');
});

it('offers only the current upper-bound result when filling the start and drops it on explicit refresh', async () => {
  requests.list.mockImplementation(async p => {
    if (p?.status === 'running' || !p?.to) return { success: true, data: { items: [], total: 0 } };
    if (p.phase === 'total') return counted;
    if (p.phase === 'page' && p.from && p.previewKey === 'verified') {
      return { success: true, data: { ...counted.data, previewKey: 'verified', historyKey: 'narrowed' } };
    }
    if (p.phase === 'page') return pendingPage(1);
    return { success: true, data: { ...counted.data, historyKey: 'narrowed' } };
  });
  await act(async () => root.render(<SystemLogsTab />));
  await act(async () => button('更多').click());
  const setTime = async (label: string, value: string) => {
    const input = host.querySelector<HTMLInputElement>(`input[placeholder="${label}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  await setTime('结束时间', '2026-12-29T00:00');
  await setTime('开始时间', '2026-08-01T00:00');
  expect(host.textContent).toContain('已沿用该结果');
  expect(host.textContent).toContain('共 1039350 条');
  expect(requests.list.mock.calls.filter(([p]) => p?.phase === 'total')).toHaveLength(1);
  await act(async () => button('下一页').click());
  expect(requests.list.mock.calls.at(-1)?.[0]).toMatchObject({ historyKey: 'narrowed', page: 2 });
  await act(async () => button('刷新').click());
  expect(requests.list.mock.calls.filter(([p]) => p?.phase === 'page').at(-1)?.[0]?.previewKey).toBeUndefined();
  expect(requests.list.mock.calls.filter(([p]) => p?.phase === 'total')).toHaveLength(2);
  expect(host.textContent).not.toContain('已沿用该结果');
});

it('shows a dated preview immediately and waits for the matching order before paging', async () => {
  let complete!: (value: unknown) => void;
  requests.list.mockImplementation(async params => {
    if (!params?.to || params.status === 'running') return { success: true, data: { items: [], total: 0 } };
    if (params.phase === 'page') return preview;
    if (params.phase === 'total') return new Promise(resolve => { complete = resolve; });
    return { success: true, data: { items: [row('/second')], total: 1039350, historyKey: 'ranked' } };
  });
  await act(async () => root.render(<SystemLogsTab />));
  await act(async () => button('更多').click());
  const end = host.querySelector<HTMLInputElement>('input[placeholder="结束时间"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(end, '2026-12-29T00:00');
    end.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.textContent).toContain('历史预览');
  expect(host.textContent).toContain('GET /recent');
  expect(host.textContent).not.toContain('共 0 条');
  expect(button('下一页').disabled).toBe(true);
  await act(async () => complete({ success: true, data: {
    items: [row('/correct')], total: 1039350, historyKey: 'ranked', replacePage: true,
  } }));
  expect(host.textContent).toContain('GET /correct');
  expect(host.textContent).not.toContain('历史预览');
  expect(host.textContent).toContain('共 1039350 条 · 第 1/34645 页');
  await act(async () => button('下一页').click());
  expect(requests.list.mock.calls.at(-1)?.[0]).toMatchObject({ to: end.value, historyKey: 'ranked', page: 2 });
  expect(host.textContent).toContain('GET /second');
});

it.each([false, true])('reuses the exact query for next and previous, but not refresh or polling (preview %s)', async (recent) => {
  const calls: ApiLogsListParams[] = [];
  requests.list.mockImplementation(async params => {
    const p = params!;
    calls.push(p);
    if (p.status === 'running') return { success: true, data: { items: [] } };
    if (recent && p.phase === 'page') return preview;
    return { success: true, data: { items: [row('/page' + p.page)], total: 61, historyKey: 'saved' } };
  });
  await act(async () => root.render(<SystemLogsTab />));
  expect(host.textContent).toContain('共 61 条 · 第 1/3 页');
  await act(async () => button('下一页').click());
  await act(async () => vi.advanceTimersByTime(3000));
  expect(host.textContent).toContain('共 61 条 · 第 2/3 页');
  await act(async () => button('应用过滤').click());
  expect(host.textContent).toContain('第 1/3 页');
  await act(async () => button('应用过滤').click());
  expect(calls.filter(p => p.phase === 'page')).toHaveLength(1);
  expect(calls.filter(p => p.phase === 'total')).toHaveLength(recent ? 1 : 0);
  await act(async () => button('下一页').click());
  await act(async () => button('上一页').click());
  await act(async () => button('刷新').click());
  expect(calls.filter(p => p.historyKey).map(p => [p.page, p.phase, p.historyKey])).toEqual([
    [2, undefined, 'saved'], [1, undefined, 'saved'],
    [2, undefined, 'saved'], [1, undefined, 'saved'],
  ]);
  expect(calls.filter(p => p.phase === 'page')).toHaveLength(2);
  expect(calls.filter(p => p.phase === 'total')).toHaveLength(recent ? 2 : 0);
});

it.each([true, false])('keeps the last page when continuation is rejected or ignored (expired %s)', async (expired) => {
  const pages: ApiLogsListParams[] = [];
  requests.list.mockImplementation(async p => {
    if (p?.status === 'running') return { success: true, data: { items: [] } };
    pages.push(p!);
    if (p?.page === 2) return expired ? { success: false, error: { code: 'LOG_HISTORY_EXPIRED' } }
      : { success: true, data: { items: [row('/other')], total: 43 } };
    return { success: true, data: { items: [row('/saved')], total: 42, historyKey: 'saved' } };
  });
  await act(async () => root.render(<SystemLogsTab />));
  await act(async () => button('下一页').click());
  expect(pages).toHaveLength(2);
  expect(host.textContent).toContain('GET /saved');
  expect(button('下一页').disabled).toBe(true);
  await act(async () => button('重新查询').click());
  expect(pages[2].historyKey).toBeUndefined();
  expect(pages[2].page).toBe(1);
  expect(button('下一页').disabled).toBe(false);
  expect(host.textContent).not.toContain('重新查询');
});

it('renders rows before the count, then reconciles insertion order with the exact newest page', async () => {
  let finish!: (value: unknown) => void;
  requests.list.mockImplementation(async p => {
    if (p?.status === 'running') return { success: true, data: { items: [] } };
    if (p?.phase === 'total') return new Promise(resolve => { finish = resolve; });
    return preview;
  });
  await act(async () => root.render(<SystemLogsTab />));
  const calls = requests.list.mock.calls.map(([p]) => p).filter(p => p?.status !== 'running');
  expect(calls[0]).toMatchObject({ phase: 'page', page: 1, excludeRunning: true, excludeNoise: true });
  expect(calls[1]).toEqual({ ...calls[0], phase: 'total', previewKey: 'order' });
  expect(requests.meta).not.toHaveBeenCalled();
  expect(host.textContent).toContain('GET /recent');
  expect(host.textContent).toContain('最近写入');
  expect(host.textContent).not.toContain('共 0 条');
  expect(button('下一页').disabled).toBe(true);
  await act(async () => button('下一页').click());
  expect(requests.list.mock.calls.some(([p]) => p?.page === 2)).toBe(false);
  await act(async () => finish({ success: true, data: { total: 1039350, items: [row('/first')], replacePage: true } }));
  expect(host.textContent).toContain('共 1039350 条 · 第 1/34645 页');
  expect(requests.meta).toHaveBeenCalledTimes(1);
  expect(button('下一页').disabled).toBe(false);
  expect(host.textContent).toContain('GET /first');
  expect(host.textContent).not.toContain('/recent');
});

it('allows paging during count for an already ranked page and ignores the stale total', async () => {
  let finish!: (value: unknown) => void;
  requests.list.mockImplementation(async p => {
    if (p?.status === 'running') return { success: true, data: { items: [] } };
    if (p?.phase === 'total') return new Promise(resolve => { finish = resolve; });
    if (p?.page === 2) return { success: true, data: { items: [row('/page2')], total: 42 } };
    return { success: true, data: { items: [row('/ranked')], total: null, hasMore: true } };
  });
  await act(async () => root.render(<SystemLogsTab />));
  const count = requests.list.mock.calls.find(([p]) => p?.phase === 'total')!;
  await act(async () => button('下一页').click());
  expect(count[1]?.aborted).toBe(true);
  await act(async () => finish({ success: true, data: { total: 0, items: [], replacePage: true } }));
  expect(host.textContent).toContain('共 42 条 · 第 2/2 页');
  expect(host.textContent).toContain('GET /page2');
});

it('keeps the displayed page on failed navigation or refresh, but clears it for different filters', async () => {
  let first = true;
  requests.list.mockImplementation(async p => {
    if (p?.status === 'running') return { success: true, data: { items: [] } };
    if (!first) return { success: false, error: { message: '日志查询超时' } };
    first = false;
    return { success: true, data: { items: [row('/saved')], total: 42 } };
  });
  await act(async () => root.render(<SystemLogsTab />));
  for (const action of ['下一页', '应用过滤']) {
    await act(async () => button(action).click());
    expect(host.textContent).toContain('日志查询超时');
    expect(host.textContent).toContain('GET /saved');
    expect(host.textContent).toContain('共 42 条 · 第 1/2 页');
    expect(button('下一页').disabled).toBe(false);
  }
  const path = host.querySelector<HTMLInputElement>('input[placeholder="path"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(path, '/changed');
    path.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.textContent).not.toContain('GET /saved');
  expect(host.textContent).not.toContain('共 42 条');
});

it('can retry reconciliation after a failed reload interrupts the preview count', async () => {
  let first = true;
  requests.list.mockImplementation(async p => {
    if (p?.status === 'running') return { success: true, data: { items: [] } };
    if (p?.phase === 'total') return first ? new Promise(() => {}) : { success: true, data: { total: 42, items: [] } };
    if (!first) throw new Error('timeout');
    return preview;
  });
  await act(async () => root.render(<SystemLogsTab />));
  first = false;
  await act(async () => button('应用过滤').click());
  expect(host.textContent).toContain('GET /recent');
  expect(button('下一页').disabled).toBe(true);
  await act(async () => button('重试统计').click());
  expect(host.textContent).toContain('共 42 条 · 第 1/2 页');
  expect(button('下一页').disabled).toBe(false);
});

it('drops the old preview key on filter changes and stops both old and current counts', async () => {
  const counts: { params: ApiLogsListParams; signal: AbortSignal; finish: (result: unknown) => void }[] = [];
  requests.list.mockImplementation(async (params, signal) => {
    if (params?.status === 'running') return { success: true, data: { items: [] } };
    if (params?.phase === 'total') return new Promise(finish => counts.push({ params, signal: signal!, finish }));
    if (!params?.path) return preview;
    return { success: true, data: { items: [row(params.path)], total: null, hasMore: true } };
  });
  await act(async () => root.render(<SystemLogsTab />));
  const path = host.querySelector<HTMLInputElement>('input[placeholder="path"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(path, '/filtered');
    path.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(counts).toHaveLength(2);
  expect(counts[0].signal.aborted).toBe(true);
  expect(counts[1].params.path).toBe('/filtered');
  expect(counts[1].params.previewKey).toBeUndefined();
  await act(async () => counts[0].finish({ success: true, data: { total: 42, items: [], replacePage: true } }));
  expect(host.textContent).toContain('GET /filtered');
  expect(host.textContent).not.toContain('共 42 条');
  await act(async () => root.unmount()); unmounted = true;
  expect(counts[1].signal.aborted).toBe(true);
});

it('preserves the list on a count error and retries only the count', async () => {
  let counts = 0;
  requests.list.mockImplementation(async p => {
    if (p?.status === 'running') return { success: true, data: { items: [] } };
    if (p?.phase !== 'total') return preview;
    if (++counts === 1) throw new Error('database detail');
    return { success: true, data: { items: [], total: 175 } };
  });
  await act(async () => root.render(<SystemLogsTab />));
  expect(host.textContent).toContain('GET /recent');
  expect(host.textContent).not.toContain('database detail');
  expect(requests.meta).toHaveBeenCalledTimes(1);
  expect(button('下一页').disabled).toBe(true);
  requests.list.mockClear();
  await act(async () => button('重试统计').click());
  expect(requests.list).toHaveBeenCalledTimes(1);
  expect(requests.list.mock.calls[0][0]?.phase).toBe('total');
  expect(host.textContent).toContain('共 175 条');
  expect(requests.meta).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('GET /recent');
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
