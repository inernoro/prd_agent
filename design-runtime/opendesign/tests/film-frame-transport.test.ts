import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFrameTransport, ivfFrame } from '../src/engine/film-frame-transport.js';

describe('frame transport to the MP4 encoder', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('leaves the existing PNG path available without WebCodecs or a supported encoder', async () => {
    vi.stubGlobal('VideoEncoder', undefined);
    expect(await createFrameTransport(24)).toBeNull();
    vi.stubGlobal('VideoFrame', class {});
    vi.stubGlobal('VideoEncoder', { isConfigSupported: async () => ({ supported: false }) });
    expect(await createFrameTransport(24)).toBeNull();
    vi.stubGlobal('VideoEncoder', { isConfigSupported: async () => { throw Error('unsupported'); } });
    expect(await createFrameTransport(24)).toBeNull();
  });

  it.each([[1920, 1080], [1080, 1920]])('preserves %i x %i, 24 FPS and one presentation time per frame', (width, height) => {
    const data = Buffer.from([1, 2, 3]);
    const first = ivfFrame(data, 0, width, height, 24, 721);
    expect(first.toString('ascii', 0, 4)).toBe('DKIF');
    expect(first.toString('ascii', 8, 12)).toBe('VP80');
    expect(first.readUInt16LE(12)).toBe(width);
    expect(first.readUInt16LE(14)).toBe(height);
    expect(first.readUInt32LE(16)).toBe(24);
    expect(first.readUInt32LE(20)).toBe(1);
    expect(first.readUInt32LE(24)).toBe(721);
    expect(first.readUInt32LE(32)).toBe(data.length);
    expect(first.readBigUInt64LE(36)).toBe(0n);
    const last = ivfFrame(data, 720, width, height, 24, 721);
    expect(last.length).toBe(12 + data.length);
    expect(last.readBigUInt64LE(4)).toBe(720n);
    expect(last.subarray(12)).toEqual(data);
    expect(() => ivfFrame(Buffer.alloc(0), 1, width, height, 24, 721)).toThrow();
    expect(() => ivfFrame(data, 721, width, height, 24, 721)).toThrow();
  });

  it('retries a dropped frame once with the same timestamp and rejects a second drop', async () => {
    const requests: [number, boolean][] = [];
    const close = vi.fn();
    vi.stubGlobal('VideoFrame', class {
      constructor(_canvas: HTMLCanvasElement, public timing: { timestamp: number }) {}
      close = close;
    });
    vi.stubGlobal('VideoEncoder', class {
      static async isConfigSupported() { return { supported: true }; }
      state = 'configured';
      configure() {}
      encode(frame: { timing: { timestamp: number } }, opts: { keyFrame: boolean }) {
        requests.push([frame.timing.timestamp, opts.keyFrame]);
      }
      async flush() {}
      close() { this.state = 'closed'; }
    });
    const encode = await createFrameTransport(24);
    await expect(encode!({ width: 1080, height: 1920 } as HTMLCanvasElement, 24)).rejects.toThrow('Missing video frame');
    expect(requests).toEqual([[1_000_000, false], [1_000_000, true]]);
    expect(close).toHaveBeenCalledOnce();
  });
});
