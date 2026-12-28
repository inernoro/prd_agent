import { describe, expect, it, vi } from 'vitest';
import { frameConcurrency, prepareFrameSources, sendFrameSequence, type FrameSource } from '../src/engine/film-frame-sequence.js';

function source(failAt = -1) {
  return {
    capture: vi.fn(async (index: number, independent: boolean) => {
      if (index === failAt) throw Error('interrupted');
      return Buffer.from([index, Number(independent)]);
    }),
    close: vi.fn(async () => {}),
  } satisfies FrameSource;
}

describe('bounded parallel frame capture', () => {
  it.each([512, 1536, 3000, NaN])('stops opening tabs if memory drops to %s MiB during setup', async remaining => {
    const mib = 1024 * 1024;
    const primary = source();
    const memory = vi.fn().mockReturnValueOnce(26000 * mib).mockReturnValue(remaining * mib);
    const extra = source();
    const openExtra = vi.fn(async () => extra);
    const pages = await prepareFrameSources(primary, 18, memory, 8 * mib, openExtra);
    expect(openExtra).toHaveBeenCalledTimes(1);
    expect(pages).toHaveLength(remaining > 1536 ? 2 : 1);
    expect(extra.close).toHaveBeenCalledTimes(remaining > 1536 ? 0 : 1);
    expect(pages[0]).toBe(primary);
  });

  it('releases auxiliary pages before opening the encoder even on the last allocation', async () => {
    const mib = 1024 * 1024;
    const primary = source();
    const extra = source();
    const available = vi.fn().mockReturnValueOnce(16000 * mib).mockReturnValue(0);
    const pages = await prepareFrameSources(primary, 8, available, 8 * mib, async () => extra);
    expect(pages).toEqual([primary]);
    expect(extra.close).toHaveBeenCalledOnce();
    expect(primary.close).not.toHaveBeenCalled();
  });

  it('respects the initial CPU budget and stops on an unavailable optional page', async () => {
    const mib = 1024 * 1024;
    const openExtra = vi.fn(async () => source());
    const pages = await prepareFrameSources(source(), 12, () => 26000 * mib, 8 * mib, openExtra);
    expect(pages).toHaveLength(3);
    expect(openExtra).toHaveBeenCalledTimes(2);
    const unavailable = vi.fn(async () => null);
    const single = await prepareFrameSources(source(), 18, () => 26000 * mib, 8 * mib, unavailable);
    expect(single).toHaveLength(1);
    expect(unavailable).toHaveBeenCalledOnce();
  });

  it('does not expand the initial budget and drains a low-memory export in frame order', async () => {
    const mib = 1024 * 1024;
    const memory = vi.fn().mockReturnValueOnce(7400 * mib).mockReturnValue(26000 * mib);
    const sources = await prepareFrameSources(source(), 18, memory, 8 * mib, async () => source());
    expect(sources).toHaveLength(3);
    const frames: number[] = [];
    await sendFrameSequence(sources, 49, async (_, block) => { frames.push(block[0]); }, () => {}, () => false);
    expect(frames).toEqual(Array.from({ length: 49 }, (_, index) => index));
    expect(sources[0].close).not.toHaveBeenCalled();
    for (const extra of sources.slice(1)) {
      expect(extra.close).toHaveBeenCalledOnce();
      expect(extra.capture).not.toHaveBeenCalled();
    }
  });

  it('reserves memory for the renderer, accounts for the input and caps CPU usage', () => {
    const mib = 1024 * 1024;
    expect(frameConcurrency(18, 26000 * mib, 8 * mib)).toBe(4);
    expect(frameConcurrency(1, 26000 * mib, 8 * mib)).toBe(1);
    expect(frameConcurrency(12, 6000 * mib, 8 * mib)).toBe(2);
    expect(frameConcurrency(12, 6000 * mib, 64 * mib)).toBe(1);
    expect(frameConcurrency(18, NaN, 8 * mib)).toBe(1);
    expect(frameConcurrency(18, 3000 * mib, 8 * mib)).toBe(1);
  });

  it.each([1, 2, 3, 4])('preserves timing and frame order with %i page(s) including the short final block', async lanes => {
    const sources = Array.from({ length: lanes }, () => source());
    const indices: number[] = [];
    await sendFrameSequence(sources, 101, async (i, packet) => {
      expect(i).toBe(packet[0]);
      expect(Boolean(packet[1])).toBe(lanes > 1 && i % 12 === 0);
      indices.push(i);
    }, () => {}, () => true);
    expect(indices).toEqual(Array.from({ length: 101 }, (_, i) => i));
    expect(sources.every(s => s.capture.mock.calls.length > 0)).toBe(true);
  });

  it('discards incomplete blocks on a failed optional page and resumes at the exact missing keyframe', async () => {
    const sources = [source(), source(), source(32), source()];
    const packets: Buffer[] = [];
    await sendFrameSequence(sources, 56, async (_, data) => { packets.push(data); }, () => {}, () => true);
    expect(packets.map(p => p[0])).toEqual(Array.from({ length: 56 }, (_, i) => i));
    expect(sources[0].capture.mock.calls[12]).toEqual([24, true]);
    expect(sources[0].capture.mock.calls[13]).toEqual([25, false]);
    expect(sources.slice(1).every(s => s.close.mock.calls.length === 1)).toBe(true);
  });

  it('releases secondary pages under memory pressure and propagates primary or pipe failures', async () => {
    const first = source(32);
    const second = source();
    const memory = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    await expect(sendFrameSequence([first, second], 40, async () => {}, () => {}, memory)).rejects.toThrow('interrupted');
    expect(first.capture.mock.calls[12]).toEqual([24, true]);
    expect(second.close).toHaveBeenCalledOnce();
    const brokenPipe = vi.fn(async () => { throw Error('encoder failed'); });
    await expect(sendFrameSequence([source(), source()], 35, brokenPipe, () => {}, memory)).rejects.toThrow('encoder failed');
    expect(brokenPipe).toHaveBeenCalledOnce();
  });
});
