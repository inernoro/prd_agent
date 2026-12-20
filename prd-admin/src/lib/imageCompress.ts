/**
 * 通用图片压缩工具
 * 提取自 ReportEditor，供周报编辑器、日常记录粘贴图片等场景共享。
 */

export const MAX_RICH_TEXT_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_COMPRESS_DIMENSION = 4096;
const MIN_COMPRESS_SCALE = 0.4;
const SCALE_REDUCE_FACTOR = 0.86;
const MIN_COMPRESS_QUALITY = 0.4;
const QUALITY_REDUCE_STEP = 0.08;
export const MARKDOWN_IMAGE_REGEX = /!\[[^\]]*]\(([^)]+)\)/;

export function hasMarkdownImage(content: string): boolean {
  return MARKDOWN_IMAGE_REGEX.test(content);
}

function inferExtFromMime(mime: string): string {
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('png')) return 'png';
  if (mime.includes('gif')) return 'gif';
  return 'jpg';
}

async function toBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob | null> {
  return await new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

async function loadImage(file: File): Promise<HTMLImageElement> {
  return await new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('图片解码失败，请重试'));
    };
    img.src = objectUrl;
  });
}

function buildOutputFile(blob: Blob, originFile: File): File {
  const mimeType = blob.type || 'image/jpeg';
  const ext = inferExtFromMime(mimeType);
  const rawName = (originFile.name || '').trim();
  const baseName = rawName ? rawName.replace(/\.[^/.]+$/, '') : `pasted-image-${Date.now()}`;
  return new File([blob], `${baseName}.${ext}`, { type: mimeType, lastModified: Date.now() });
}

// 超过富文本上限时必须先识别动画。WebP 的 VP8X 标记和 PNG 的 acTL 都位于图像数据之前。
async function isAnimated(file: File): Promise<boolean> {
  if (file.type === 'image/gif' || file.type === 'image/apng') return true;
  if (file.type !== 'image/webp' && file.type !== 'image/png') return false;
  const header = new DataView(await file.slice(0, 64 * 1024).arrayBuffer());
  if (file.type === 'image/webp') {
    return header.byteLength >= 21 && header.getUint32(12) === 0x56503858 && !!(header.getUint8(20) & 2);
  }
  for (let i = 8; i + 8 <= header.byteLength; i += 12 + header.getUint32(i)) {
    const type = header.getUint32(i + 4);
    if (type === 0x6163544c) return true; // acTL
    if (type === 0x49444154) return false; // IDAT
  }
  // 元数据超出读取窗口，不确定时不做可能丢帧的转换。
  throw new Error('无法确认这张图片能否保留动画，请缩小文件后再粘贴');
}

export async function compressImageToLimit(file: File, maxBytes: number): Promise<{ file: File; compressed: boolean }> {
  if (file.size <= maxBytes) return { file, compressed: false };
  if (await isAnimated(file)) throw new Error('动图超过 5 MB，请缩小文件后重新粘贴');
  const image = await loadImage(file);
  // 长截图往往并不占太多像素。像素预算允许时，先尝试保留全部文字分辨率。
  const edge = Math.max(image.width, image.height);
  const canKeepSize = image.width * image.height <= MAX_COMPRESS_DIMENSION ** 2 && edge <= 16383;
  const ratio = canKeepSize ? 1 : Math.min(1, MAX_COMPRESS_DIMENSION / edge);
  const mimeType = file.type === 'image/jpeg' ? 'image/jpeg' : 'image/webp';

  for (let scale = ratio; scale >= ratio * MIN_COMPRESS_SCALE; scale *= SCALE_REDUCE_FACTOR) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(image.width * scale));
    canvas.height = Math.max(1, Math.floor(image.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('当前浏览器不支持图片压缩，请更换浏览器重试');
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (let quality = 0.92; quality >= MIN_COMPRESS_QUALITY; quality -= QUALITY_REDUCE_STEP) {
      const blob = await toBlob(canvas, mimeType, quality);
      if (!blob) break;
      if (blob.size <= maxBytes) return { file: buildOutputFile(blob, file), compressed: true };
      if (blob.type !== mimeType) break;
    }
  }
  throw new Error('图片压缩后仍超过 5 MB，请分段截图后重试');
}
