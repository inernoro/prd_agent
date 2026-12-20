// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { usePublicationSync } from './usePublicationSync';

const { check } = vi.hoisted(() => ({ check: vi.fn() }));
vi.mock('@/services/real/webPages', () => ({ readPublishedVersion: check }));
const refresh = vi.fn(async () => {});
const source = { mode: 'site', siteId: 'example' } as const;
const view = document.createElement('div');
let root: ReturnType<typeof createRoot>;
function Reader({ enabled = true }: { enabled?: boolean }) {
  usePublicationSync(enabled ? source : null, '639123310005123000', refresh);
  return null;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(view);
});
afterEach(() => {
  act(() => root.unmount());
  vi.clearAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals();
});
it('断线重试，旧版本和相同版本不刷新，恢复联网检查新版本，固定页不跟随', async () => {
  check.mockRejectedValueOnce(new Error('离线'))
    .mockResolvedValueOnce({ success: true, data: { contentVersionKey: '639123310005122999' } })
    .mockResolvedValueOnce({ success: true, data: { contentVersionKey: '639123310005123000' } })
    .mockResolvedValue({ success: true, data: { contentVersionKey: '639123310005123001' } });
  act(() => root.render(<Reader />));
  await vi.advanceTimersByTimeAsync(15000);
  expect(check).toHaveBeenCalledTimes(3);
  expect(refresh).not.toHaveBeenCalled();
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(refresh).toHaveBeenCalledOnce();
  act(() => root.render(<Reader enabled={false} />));
  await vi.advanceTimersByTimeAsync(15000);
  expect(check).toHaveBeenCalledTimes(4);
});
it('慢请求不重叠，切到历史时丢弃迟到的响应', async () => {
  let done!: () => void;
  check.mockReturnValueOnce(new Promise(resolve => {
    done = () => resolve({ success: true, data: { contentVersionKey: '639123310005133000' } });
  }));
  act(() => root.render(<Reader />));
  await vi.advanceTimersByTimeAsync(12000);
  expect(check).toHaveBeenCalledOnce();
  act(() => root.render(<Reader enabled={false} />));
  await act(async () => done());
  expect(refresh).not.toHaveBeenCalled();
  expect(check).toHaveBeenCalledOnce();
});

it('聚焦、恢复可见和轮询不重复查询，限流时退避，成功后恢复五秒同步', async () => {
  check.mockResolvedValueOnce({ success: false, error: { code: 'RATE_LIMITED' } })
    .mockResolvedValueOnce({ success: false, error: { code: 'RATE_LIMITED' } })
    .mockResolvedValue({ success: true, data: { contentVersionKey: '639123310005123000' } });
  act(() => root.render(<Reader />));
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
  await vi.advanceTimersByTimeAsync(9999);
  expect(check).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(check).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(5001);
  expect(check).toHaveBeenCalledTimes(4);
});

it('聚焦补查不能吞掉在途的新发布通知，多个同站通知只补查一次', async () => {
  const channel: { onmessage?: (message: { data: string }) => void; close: () => void } = { close: vi.fn() };
  vi.stubGlobal('BroadcastChannel', vi.fn().mockReturnValue(channel));
  let done!: () => void;
  check.mockReturnValueOnce(new Promise(resolve => {
    done = () => resolve({ success: true, data: { contentVersionKey: '639123310005123000' } });
  })).mockResolvedValue({ success: true, data: { contentVersionKey: '639123310005123001' } });
  act(() => root.render(<Reader />));
  window.dispatchEvent(new Event('focus'));
  channel.onmessage!({ data: 'example' });
  channel.onmessage!({ data: 'example' });
  expect(check).toHaveBeenCalledOnce();
  await act(async () => done());
  expect(check).toHaveBeenCalledTimes(2);
  expect(refresh).toHaveBeenCalledOnce();
});
