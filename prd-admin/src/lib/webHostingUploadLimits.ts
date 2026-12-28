/** 与后端 HostedSiteUploadLimits 对齐。视频上限仅适用于独立上传的视频。 */
export const HOSTED_SITE_MAX_PACKAGE_BYTES = 5000 * 1024 * 1024;
export const HOSTED_SITE_MAX_VIDEO_BYTES = 2 * 1024 ** 3;
export const HOSTED_SITE_MAX_FILE_BYTES = 500 * 1024 * 1024;

const VIDEO_EXTENSIONS = ['.mp4', '.webm', '.mov', '.m4v', '.ogg', '.ogv'] as const;

/** 所有托管上传入口共用，图片与后端 WebPagesController.ImageExtensions 保持一致。 */
export const WEB_HOSTING_UPLOAD_EXTENSIONS = [
  '.html', '.htm', '.zip', '.md', '.markdown', '.pdf',
  ...VIDEO_EXTENSIONS,
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.avif', '.ico', '.bmp',
] as const;
export const WEB_HOSTING_UPLOAD_ACCEPT = WEB_HOSTING_UPLOAD_EXTENSIONS.join(',');

export function isWebHostingVideo(file: Pick<File, 'name'>): boolean {
  const name = file.name.toLowerCase();
  return VIDEO_EXTENSIONS.some(extension => name.endsWith(extension));
}

export function getWebHostingUploadError(file: Pick<File, 'name' | 'size'>): string | null {
  if (file.size <= 0) return '请选择非空文件';
  if (file.name.toLowerCase().endsWith('.zip'))
    return file.size > HOSTED_SITE_MAX_PACKAGE_BYTES ? 'ZIP 包不能超过 5000 MB，请缩小文件后再上传' : null;
  if (isWebHostingVideo(file))
    return file.size > HOSTED_SITE_MAX_VIDEO_BYTES ? '单个视频不能超过 2 GB，请压缩或剪短后再上传' : null;
  return file.size > HOSTED_SITE_MAX_FILE_BYTES ? '单个文件不能超过 500 MB，请拆分大文件后再上传' : null;
}
