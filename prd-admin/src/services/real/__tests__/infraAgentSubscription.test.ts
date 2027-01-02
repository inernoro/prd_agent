import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { streamInfraAgentEvents } from '../infraAgentSessions';

const state = vi.hoisted(() => ({ authSessionEpoch: 0 }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: { getState: () => state } }));

const renew = 'event: error\ndata: {"code": "STREAM_RECONNECT"}\n\n';
const message = (seq: number) => `id: ${seq}\nevent: progress\ndata: {}\n\n`;
beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'https://map.example.test' } });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('在交接时接着最后已处理的事件续读，忽略重复事件和正常结束', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(message(3) + renew))
    .mockResolvedValueOnce(new Response(message(3) + message(4) + renew))
    .mockResolvedValueOnce(new Response(message(5)));
  vi.stubGlobal('fetch', fetch);
  const events: number[] = [];
  await streamInfraAgentEvents('job', 2, 20, evt => events.push(evt.seq), new AbortController().signal);
  expect(events).toEqual([3, 4, 5]);
  expect(fetch.mock.calls.map(([url]) => url.split('?')[1])).toEqual([
    'afterSeq=2&limit=20', 'afterSeq=3&limit=20', 'afterSeq=4&limit=20',
  ]);
});

it.each(['cancel', 'account'])('交接时停止已取消或已切换账号的订阅 %s', async (action) => {
  const controller = new AbortController();
  const fetch = vi.fn().mockResolvedValueOnce(new Response(renew)).mockResolvedValueOnce(new Response(''));
  vi.stubGlobal('fetch', fetch);
  await streamInfraAgentEvents('job', 0, 20, vi.fn(), controller.signal, () => {
    if (action === 'cancel') controller.abort();
    else state.authSessionEpoch++;
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('普通服务错误仍向调用者报告', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response('event: error\ndata: {"code":"FAILED"}\n\n'));
  vi.stubGlobal('fetch', fetch);
  await expect(streamInfraAgentEvents('job', 0, 20, vi.fn(), new AbortController().signal)).rejects.toThrow('FAILED');
  expect(fetch).toHaveBeenCalledTimes(1);
});
