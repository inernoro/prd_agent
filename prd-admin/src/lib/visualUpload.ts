import { readImageSizeFromFile } from './visualAgentPromptUtils';
import type { ImageAsset } from '@/services/contracts/visualAgent';
import type { ApiResponse } from '@/types/api';

export function visualFileError(file: File): string | null {
  if (!file.type.startsWith('image/') || !file.size) return '请选择可打开的图片';
  if (file.size > 15 * 1024 * 1024) return '原图超过 15 MB，请裁剪后再上传';
  return null;
}

/** 三个入口都保留同一个 File。首页已获得尺寸时不再解码。 */
export async function prepareVisualUpload(file: File, knownSize?: { w: number; h: number } | null) {
  const error = visualFileError(file);
  if (error) throw new Error(error);
  const size = knownSize ?? await readImageSizeFromFile(file);
  if (!size?.w || !size.h) throw new Error('图片无法读取，请换一张图片');
  if (size.w * size.h > 64 * 1024 * 1024) throw new Error('参考图像素过多，请裁剪后再上传');
  return { file, width: size.w, height: size.h, prompt: file.name || '参考图' };
}

export function requireVisualAsset(result: ApiResponse<{ asset: ImageAsset }>): ImageAsset {
  if (!result.success) throw new Error(result.error?.message || '上传失败，请重试');
  const asset = result.data?.asset;
  if (!asset?.id || !asset.url || !/^[0-9a-f]{64}$/i.test(asset.sha256)) {
    throw new Error('未能确认原图已保存，请重新上传');
  }
  return asset;
}
