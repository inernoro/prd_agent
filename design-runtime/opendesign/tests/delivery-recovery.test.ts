import { describe, expect, it, vi } from 'vitest';
import { DesignTaskExecutor } from '../src/executor.js';
import { OpenDesignClient } from '../src/engine/client.js';

const task = { transfer: {
  resultCommitUrl: 'https://map.example.test/api/design-artifacts/runtime/r1/workspace/result',
  transferToken: 'test',
} };
const sync = (fetchImpl: typeof fetch, signal = new AbortController().signal) => {
  const executor = new DesignTaskExecutor({
    paths: {} as never, daemon: { current: () => undefined } as never, fetchImpl,
    relayPort: 0, llmgwBaseUrl: 'http://gw/gw/v1',
  });
  return (executor as any).syncDeliveryCorrections(task, 2, true, Date.now() + 10_000, signal);
};
const interrupted = () => new TypeError('fetch failed', { cause: Object.assign(new Error('interrupted'), { code: 'ECONNRESET' }) });
describe('delivery receipt recovery', () => {
  it('resumes the same applied revision after a disconnected response and a busy gateway', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(interrupted())
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ closed: false, messages: [
        { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', revision: 3, text: '去掉新增的范围' },
      ] }));
    const r = await sync(fetchImpl);
    expect(r.messages.map((m: { revision: number }) => m.revision)).toEqual([3]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    for (const [url, options] of fetchImpl.mock.calls) {
      expect(url).toBe(task.transfer.resultCommitUrl.replace('/result', '/corrections'));
      expect(options?.redirect).toBe('manual');
      expect(JSON.parse(String(options?.body))).toEqual({ appliedRevision: 2, close: true });
    }
  });
  it('re-reads a lost final acknowledgement without creating a new run', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(new ReadableStream({
      start(c) { c.error(new TypeError('terminated')); },
    }))).mockResolvedValueOnce(Response.json({ closed: true, messages: [] }));
    expect((await sync(fetchImpl)).closed).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it.each([401, 403, 404, 307])('never retries rejected credentials, inactive tasks or redirects (%s)', async status => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status }));
    await expect(sync(fetchImpl)).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('keeps the existing conflict handling and respects cancellation', async () => {
    const conflict = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('', { status: 409 }));
    expect(await sync(conflict)).toBeUndefined();
    expect(conflict).toHaveBeenCalledTimes(1);
    const stop = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => { stop.abort(); throw interrupted(); });
    await expect(sync(fetchImpl, stop.signal)).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('has a finite retry budget and identifies the failing transfer without leaking input', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(interrupted());
    await expect(sync(fetchImpl)).rejects.toMatchObject({ message: 'workspaceTransfer.corrections: response interrupted after 3 attempts' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
  it('only repeats a status GET on the same local run', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(interrupted())
      .mockResolvedValueOnce(Response.json({ status: 'succeeded' }));
    const client = new OpenDesignClient(fetchImpl, 'http://daemon', 'test', 10);
    const r = await client.waitForRun('current', Date.now() + 5_000, undefined, () => undefined);
    expect(r.deliverableValid).toBe(true);
    expect(fetchImpl.mock.calls.map(([url, o]) => [url, o?.method])).toEqual(Array(2).fill(['http://daemon/api/runs/current', 'GET']));
  });
});
