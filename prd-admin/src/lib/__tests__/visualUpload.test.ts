// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { ImageAsset } from '@/services/contracts/visualAgent';
import { prepareVisualUpload, requireVisualAsset, visualFileError } from '../visualUpload';
import { visionFilesError } from '../attachmentFiles';
import { canvasToPersistedV1, persistedV1ToCanvas } from '../visualAgentCanvasPersist';
import { uploadVisualAgentWorkspaceAssetReal } from '@/services/real/visualAgent';

const multipart = vi.hoisted(() => vi.fn());
vi.mock('@/services/real/apiClient', () => ({ apiMultipartRequest: multipart }));
vi.mock('@/lib/toast', () => ({ toast: {} }));

describe('画板原图与显示副本', () => {
  it('高分辨率图片直接上传原始文件，重试也不重编码', async () => {
    const file = new File(['original'], 'chart.png', { type: 'image/png' });
    const prepared = await prepareVisualUpload(file, { w: 4032, h: 3024 });
    expect(prepared.file).toBe(file);
    await uploadVisualAgentWorkspaceAssetReal({ id: 'ws', ...prepared, idempotencyKey: 'home' });
    const [path, options] = multipart.mock.calls[0];
    expect(path).toBe('/api/visual-agent/image-master/workspaces/ws/assets/file');
    expect(options.headers['Idempotency-Key']).toBe('home');
    const form = options.createFormData();
    expect(form.get('file')).toBe(file);
    expect(form.get('width')).toBe('4032');
    expect(form.get('height')).toBe('3024');
    expect(form.has('data')).toBe(false);
    expect(options.createFormData()).not.toBe(form);
  });

  it('刷新后保留原身份和显示地址，副本不进入保存的原图字段', () => {
    const asset = { id: 'id', sha256: 'a'.repeat(64), url: 'https://cdn/original.png', canvasPreviewUrl: 'https://cdn/preview.webp' };
    const saved = canvasToPersistedV1([{
      key: 'ref', createdAt: 0, assetId: asset.id, sha256: asset.sha256, src: asset.url, prompt: '图',
      status: 'done', canvasPreviewUrl: asset.canvasPreviewUrl, naturalW: 4032, naturalH: 3024,
    }]);
    expect(JSON.stringify(saved.state)).not.toContain(asset.canvasPreviewUrl);
    const { canvas } = persistedV1ToCanvas(saved.state, [asset]);
    expect(canvas[0]).toMatchObject({ src: asset.url, canvasPreviewUrl: asset.canvasPreviewUrl, sha256: asset.sha256, naturalW: 4032 });
  });

  it('空文件、超限与不完整结果不能进入生成', async () => {
    const file = new File(['original'], 'ref.png', { type: 'image/png' });
    expect(visualFileError(new File([], 'empty.png', { type: file.type }))).toBeTruthy();
    expect(visualFileError({ type: file.type, size: 15 * 1024 * 1024 } as File)).toBeNull();
    expect(visualFileError({ type: file.type, size: 15 * 1024 * 1024 + 1 } as File)).toBeTruthy();
    await expect(prepareVisualUpload(file, { w: 9000, h: 9000 })).rejects.toThrow('像素');
    expect(() => requireVisualAsset({ success: true, data: { asset: { id: 'a', url: 'x', sha256: '' } as ImageAsset }, error: null })).toThrow();
  });

  it('识图按整批编码体积和张数校验', () => {
    const png = { type: 'image/png', size: 7135114 } as File;
    expect(visionFilesError([png, png, png])).toBeNull();
    expect(visionFilesError([png, png, png, png])).toContain('分批');
    expect(visionFilesError(Array(11).fill(png))).toContain('10 张');
  });
});
