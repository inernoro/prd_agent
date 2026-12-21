import { describe, expect, it, vi } from 'vitest';
import { frameConcurrency, sendFrameSequence, type FrameSource } from '../src/engine/film-frame-sequence.js';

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
