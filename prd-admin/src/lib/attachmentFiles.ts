import { toast } from '@/lib/toast';

export function validDefectFiles(files: File[]) {
  return files.filter(file => {
    if (file.size > 0 && file.size <= 10 * 1024 * 1024) return true;
    toast.warning(`${file.name} 未添加`, '附件为空或超过 10 MB，请重新选择。');
    return false;
  });
}

export function fileToDataUri(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = reader.onabort = () => reject(new Error('请重新选择图片'));
    reader.readAsDataURL(file);
  });
}

// 模型实验室在同一 JSON 请求中发送所有图片。按原始二进制的编码长度提前校验，
// 最终序列化时再把提示词、模型及其他参数一并算进去。
export const MAX_VISION_REQUEST_BYTES = 30_000_000;
export function visionFilesError(files: File[]): string | null {
  if (files.length > 10) return '一次最多添加 10 张图片，请分批选择';
  let bytes = 0;
  for (const file of files) {
    if (!file.type.startsWith('image/') || !file.size) return `${file.name} 不是有效图片，请重新选择`;
    if (file.size > 20 * 1024 * 1024) return `${file.name} 超过 20 MB，请重新选择`;
    bytes += 4 * Math.ceil(file.size / 3) + `data:${file.type};base64,`.length;
  }
  return bytes > MAX_VISION_REQUEST_BYTES ? '这批图片编码后超过 30 MB，请分批识图' : null;
}
