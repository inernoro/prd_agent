// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVisualAgentHandoffPayload, stageVisualReference } from '@/lib/visualAgentHandoff';
import { useVisualAgentHandoff } from '../useVisualAgentHandoff';

const upload = vi.hoisted(() => vi.fn());
vi.mock('@/services', () => ({ uploadVisualAgentWorkspaceAsset: upload }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

const asset = { id: 'asset', url: '/local-assets/photo.jpg', sha256: 'a'.repeat(64), width: 640, height: 480 };
const key = 'visual_agent_init_ws';
let received: ReturnType<typeof useVisualAgentHandoff>;
function Editor() {
  received = useVisualAgentHandoff('ws');
  return null;
}

describe('参考图交接', () => {
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(document.createElement('div'));
    upload.mockReset();
    sessionStorage.setItem(key, JSON.stringify(createVisualAgentHandoffPayload({
      prompt: '换背景', size: '1024x768', modelId: 'pool_test', hasLocalImage: true, imageSize: { w: 640, h: 480 },
    })));
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  async function open(withFile = true) {
    if (withFile) stageVisualReference('ws', new File(['original'], 'photo.jpg', { type: 'image/jpeg' }));
    await act(async () => root.render(<StrictMode><Editor /></StrictMode>));
    if (withFile) {
      await act(async () => {
        await vi.waitFor(() => expect(upload).toHaveBeenCalled());
      });
    }
  }

  it('严格模式只上传一次，交给生成的是已保存的图片和原提示词', async () => {
    upload.mockResolvedValue({ success: true, data: { asset } });
    await open();
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({
      id: 'ws', file: expect.any(File), width: 640, height: 480,
    }));
    expect(upload.mock.calls[0][0].file.name).toBe('photo.jpg');
    expect(upload.mock.calls[0][0]).not.toHaveProperty('data');
    expect(received).toMatchObject({
      status: 'ready', asset, handoff: {
        assetId: asset.id, modelId: 'pool_test',
        prompt: { text: '换背景', size: '1024x768', inlineImage: { src: asset.url, name: 'photo.jpg' } },
      },
    });
  });

  it('中途刷新导致原文件丢失时保留提示词，不交给自动发送', async () => {
    await open(false);
    expect(upload).not.toHaveBeenCalled();
    expect(received).toMatchObject({ status: 'failed', handoff: { prompt: { text: '换背景' } } });
  });

  it.each([
    { success: false, error: { message: '上传失败' } },
    { success: true, data: { asset: { ...asset, sha256: '' } } },
  ])('上传失败或返回不完整时不交给自动发送 %#', async result => {
    upload.mockResolvedValue(result);
    await open();
    expect(received?.status).toBe('failed');
  });

  it('没有选图时仍支持纯文字', async () => {
    sessionStorage.setItem(key, JSON.stringify({ messageText: '画一朵花' }));
    await open(false);
    expect(upload).not.toHaveBeenCalled();
    expect(received).toMatchObject({ status: 'ready', handoff: { prompt: { text: '画一朵花' } } });
  });
});
