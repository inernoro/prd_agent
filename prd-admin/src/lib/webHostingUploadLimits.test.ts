import { describe, expect, it } from 'vitest';
import { getWebHostingUploadError, WEB_HOSTING_UPLOAD_ACCEPT, WEB_HOSTING_UPLOAD_EXTENSIONS } from './webHostingUploadLimits';

describe('网页托管容量', () => {
  it('上传选择器包含所有已支持图片扩展名，并保留现有文件格式', () => {
    expect(WEB_HOSTING_UPLOAD_ACCEPT.split(',')).toEqual(WEB_HOSTING_UPLOAD_EXTENSIONS);
    for (const ext of ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.avif', '.ico', '.bmp', '.zip', '.html', '.pdf']) {
      expect(WEB_HOSTING_UPLOAD_EXTENSIONS).toContain(ext);
    }
    expect(getWebHostingUploadError({ name: 'photo.webp', size: 4 * 1024 * 1024 })).toBeNull();
  });

  it.each([600, 5000])('允许 %s MB 的 ZIP 包', mb => {
    expect(getWebHostingUploadError({ name: 'site.ZIP', size: mb * 1024 * 1024 })).toBeNull();
  });
  it('拒绝超过 5000 MB 的 ZIP 包', () => {
    expect(getWebHostingUploadError({ name: 'site.zip', size: 5000 * 1024 * 1024 + 1 })).toContain('5000 MB');
  });
  it.each(['.mp4', '.webm', '.mov', '.m4v', '.ogg', '.ogv'])('允许单个 %s 视频到 2 GiB，超过一个字节即拒绝', extension => {
    const name = 'lesson' + extension.toUpperCase();
    expect(WEB_HOSTING_UPLOAD_EXTENSIONS).toContain(extension);
    expect(getWebHostingUploadError({ name, size: 0 })).toContain('非空');
    expect(getWebHostingUploadError({ name, size: 500 * 1024 * 1024 + 1 })).toBeNull();
    expect(getWebHostingUploadError({ name, size: 2 ** 31 })).toBeNull();
    expect(getWebHostingUploadError({ name, size: 2 ** 31 + 1 })).toContain('2 GB');
  });
  it.each(['photo.png', 'index.html', 'lesson.mp4.pdf', 'notes.md', 'demo.avi'])('保留 %s 的 500 MB 边界', name => {
    expect(getWebHostingUploadError({ name, size: 500 * 1024 * 1024 })).toBeNull();
    expect(getWebHostingUploadError({ name, size: 500 * 1024 * 1024 + 1 })).toContain('500 MB');
  });
});
