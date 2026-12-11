// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { exportFilmInBrowser } from './filmExportRuntime';
import type { QcPlayBundle } from './types';

vi.mock('mediabunny', () => ({
  ALL_FORMATS: [],
  BlobSource: class {},
  BufferTarget: class { buffer = new ArrayBuffer(1); },
  CanvasSource: class { async add() {} },
  EncodedAudioPacketSource: class {},
  EncodedPacketSink: class { packets() { return [][Symbol.iterator](); } },
  Input: class {
    getPrimaryAudioTrack() { return { getDecoderConfig: () => ({}) }; }
    dispose() {}
  },
  WebMOutputFormat: class {},
  Output: class {
    addVideoTrack() {}
    addAudioTrack() {}
    async start() {}
    async finalize() {}
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(['', '软件字幕'])('导出只绘制播放器返回的字幕 %j', async (caption) => {
  const close = vi.fn();
  class FrameBitmap { close = close; }
  vi.stubGlobal('ImageBitmap', FrameBitmap);
  const context = {
    drawImage: vi.fn(), fillRect: vi.fn(), fillText: vi.fn(), measureText: vi.fn(() => ({ width: 28 })),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const frame = document.createElement('iframe');
  document.body.appendChild(frame);
  const frameWindow = frame.contentWindow!;
  vi.spyOn(frameWindow, 'postMessage').mockImplementation(({ id }: { id: string }) => {
    window.dispatchEvent(new MessageEvent('message', {
      source: frameWindow, data: { id, type: 'map-film-bitmap', bitmap: new FrameBitmap(), caption },
    }));
  });
  const bundle: QcPlayBundle = {
    version: 1, width: 320, height: 568, fps: 1, durationSec: 1, aac: '', opus: '', scenes: [{ durationSec: 1 }],
    captions: [{ fromSec: 0, toSec: 1, text: '不应直接使用这段原始字幕' }],
  };

  try {
    const file = await exportFilmInBrowser(bundle, frameWindow, 'webm', vi.fn(), new AbortController().signal);
    expect(file.type).toBe('video/webm');
    expect(context.drawImage).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(context.fillText.mock.calls.map(([text]) => text)).toEqual(caption ? [caption] : []);
  } finally {
    frame.remove();
  }
});
