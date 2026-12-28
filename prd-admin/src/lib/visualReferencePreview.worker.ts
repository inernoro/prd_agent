// 原图只在工作线程解码。界面显示 56 CSS 像素，最多保留三倍像素供高分屏使用。
export type ReferencePreview = { thumbnail: Blob; size: { w: number; h: number } };

self.onmessage = async ({ data: file }: MessageEvent<File>) => {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    try {
      const size = { w: bitmap.width, h: bitmap.height };
      const scale = Math.min(1, 168 / Math.max(size.w, size.h));
      const canvas = new OffscreenCanvas(Math.max(1, Math.round(size.w * scale)), Math.max(1, Math.round(size.h * scale)));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas unavailable');
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const thumbnail = await canvas.convertToBlob();
      self.postMessage({ thumbnail, size } satisfies ReferencePreview);
    } finally {
      bitmap.close();
    }
  } catch {
    // 浏览器对部分格式（如 SVG）的 ImageBitmap 支持不完整，交给原生 img。
    self.postMessage(null);
  }
};
