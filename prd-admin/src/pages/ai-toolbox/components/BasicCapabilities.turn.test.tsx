// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BasicCapabilities } from './BasicCapabilities';

const api = vi.hoisted(() => ({
  uploadAttachment: vi.fn(), streamCapabilityChat: vi.fn(), stop: vi.fn(), error: vi.fn(),
}));
vi.mock('@/services/real/aiToolbox', () => api);
vi.mock('@/lib/toast', () => ({ toast: { error: api.error } }));
vi.mock('./ToolboxShell', () => ({ ToolboxPageShell: ({ children }: React.PropsWithChildren) => children }));
vi.mock('@/stores/toolboxStore', () => ({ useToolboxStore: () => ({ pageTab: 'capabilities' }) }));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  api.streamCapabilityChat.mockReturnValue(api.stop);
});
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

async function mount() {
  const node = document.createElement('div');
  const root = createRoot(node);
  await act(async () => { root.render(<BasicCapabilities />); });
  const field = node.querySelector('input[type="file"]')!;
  const action = node.querySelector<HTMLButtonElement>('.ai-submit')!;
  const file = new File(['image'], '样图.png', { type: 'image/png' });
  Object.defineProperty(field, 'files', { value: [file] });
  await act(async () => { field.dispatchEvent(new Event('change', { bubbles: true })); });
  return { node, action, file, unmount: () => act(async () => { root.unmount(); }) };
}

it('passes the selected image through even without a caption, and ignores late chunks after stop', async () => {
  api.uploadAttachment.mockResolvedValue({ success: true, data: { attachmentId: 'asset' } });
  const { node, action, file, unmount } = await mount();
  try {
    expect(action.disabled).toBe(false);
    await act(async () => { action.click(); });
    expect(api.uploadAttachment).toHaveBeenCalledWith(file, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(api.streamCapabilityChat).toHaveBeenCalledWith('image-gen', expect.objectContaining({ message: '', attachmentIds: ['asset'] }));
    const turn = api.streamCapabilityChat.mock.calls[0][1];
    await act(async () => { turn.onText('先到的内容'); });
    await act(async () => { action.click(); });
    await act(async () => { turn.onText('不该出现'); });
    expect(api.stop).toHaveBeenCalledOnce();
    expect(node.textContent).toContain('先到的内容');
    expect(node.textContent).not.toContain('不该出现');
  } finally { await unmount(); }
});

it.each(['stop', 'unmount', 'failure'])('does not send without the promised attachment after %s', async mode => {
  let resume!: (result: unknown) => void;
  api.uploadAttachment.mockImplementation(() => new Promise(resolve => { resume = resolve; }));
  const { node, action, unmount } = await mount();
  try {
    await act(async () => { action.click(); });
    expect(action.getAttribute('aria-label')).toBe('取消发送');
    const { signal, onProgress } = api.uploadAttachment.mock.calls[0][1];
    if (mode === 'unmount') await unmount();
    if (mode === 'stop') await act(async () => { action.click(); });
    expect(signal.aborted).toBe(mode !== 'failure');
    await act(async () => {
      onProgress(1, 2);
      resume(mode === 'failure' ? { success: false, error: { message: '文件过大' } } : { success: true, data: { attachmentId: 'late' } });
    });
    expect(api.streamCapabilityChat).not.toHaveBeenCalled();
    if (mode !== 'unmount') {
      expect(action.getAttribute('aria-label')).toBe('发送');
      expect(node.textContent).toContain('样图.png');
    }
    expect(api.error).toHaveBeenCalledTimes(mode === 'failure' ? 1 : 0);
  } finally { if (mode !== 'unmount') await unmount(); }
});
