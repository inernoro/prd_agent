// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compressImageToLimit, MAX_RICH_TEXT_IMAGE_BYTES } from '../imageCompress';

describe('周报和日常记录粘贴图片', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('恰好到上限时保留文件，即使是动图', async () => {
    const file = new File(['data'], 'image.gif', { type: 'image/gif' });
    expect((await compressImageToLimit(file, 4)).file).toBe(file);
    await expect(compressImageToLimit(file, 3)).rejects.toThrow('动图');
  });

  it.each([[256, 12000, 256, 12000], [1600, 20000, 327, 4096]])(
    '长图 %i × %i 也会尝试编码，尽量保留原始尺寸', async (width, height, outW, outH) => {
      vi.stubGlobal('URL', { createObjectURL: () => 'blob:local', revokeObjectURL: vi.fn() });
      vi.stubGlobal('Image', class {
        width = width;
        height = height;
        onload?: () => void;
        set src(url: string) { if (url) this.onload?.(); }
      });
      const drawImage = vi.fn();
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
      vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(cb => cb(new Blob(['ok'], { type: 'image/jpeg' })));
      const file = new File(['source'], 'long.jpg', { type: 'image/jpeg' });
      const result = await compressImageToLimit(file, 4);
      expect(result.compressed).toBe(true);
      expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, outW, outH);
    });

  it('超限动画 WebP 不静默改为首帧', async () => {
    const bytes = new Uint8Array(21);
    bytes.set([0x56, 0x50, 0x38, 0x58], 12);
    bytes[20] = 2;
    const file = {
      type: 'image/webp', size: MAX_RICH_TEXT_IMAGE_BYTES + 1,
      slice: () => ({ arrayBuffer: async () => bytes.buffer }),
    } as unknown as File;
    await expect(compressImageToLimit(file, MAX_RICH_TEXT_IMAGE_BYTES)).rejects.toThrow('动图');
  });
});
