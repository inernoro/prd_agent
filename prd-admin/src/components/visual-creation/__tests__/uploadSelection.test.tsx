// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VisualCreationMiniPanel } from '../VisualCreationMiniPanel';
import { FrontEndScreenshotInput, type ScreenshotAttachment } from '@/pages/front-end-agent/FrontEndScreenshotInput';

const { generate, read } = vi.hoisted(() => ({ generate: vi.fn(), read: vi.fn() }));
vi.mock('@/services/real/visualCreation', () => ({
  generateVisualImage: generate,
  listVisualModels: async () => ({ success: true, data: [] }),
  fileToDataUri: read,
}));
vi.mock('@/services/real/agentUniverse', () => ({ invokeAgent: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }));

function Screenshots() {
  const [items, setItems] = useState<ScreenshotAttachment[]>([]);
  return <FrontEndScreenshotInput notes="" onNotesChange={() => {}} screenshots={items}
    onScreenshotsChange={setItems} placeholder="" />;
}

describe('选图、换图与粘贴', () => {
  let root: ReturnType<typeof createRoot>;
  let container: HTMLDivElement;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    read.mockReset();
    generate.mockReset().mockResolvedValue({ success: true, data: { url: '/result.png' } });
    container = document.createElement('div');
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const button = (label: string) => Array.from(container.querySelectorAll('button'))
    .find(b => b.textContent?.includes(label))!;
  const choose = (name: string) => {
    const input = container.querySelector('input[type=file]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['x'], name, { type: 'image/png' })] });
    act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  };
  const renderPanel = async () => {
    await act(async () => root.render(<VisualCreationMiniPanel docTitle="稿件" docContent="正文"
      initialPrompt="换背景" onInsertImage={() => {}} />));
  };

  it('读取期间不能发空图或旧图，迟到的结果不能覆盖新图', async () => {
    await renderPanel();
    let finishFirst!: (uri: string) => void;
    read.mockImplementationOnce(() => new Promise<string>(resolve => { finishFirst = resolve; }));
    choose('A.png');
    expect(button('生成图片').disabled).toBe(true);
    button('生成图片').click();
    expect(generate).not.toHaveBeenCalled();

    read.mockResolvedValueOnce('B');
    await act(async () => choose('B.png'));
    await act(async () => finishFirst('A'));
    expect(container.querySelector('img')?.getAttribute('src')).toBe('B');

    let finishLast!: (uri: string) => void;
    read.mockImplementationOnce(() => new Promise<string>(resolve => { finishLast = resolve; }));
    choose('C.png');
    expect(button('生成图片').disabled).toBe(true);
    button('生成图片').click();
    expect(generate).not.toHaveBeenCalled();
    await act(async () => finishLast('C'));
    await act(async () => button('生成图片').click());
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ images: ['C'] }));
  });

  it('失败后必须显式移除才允许纯文字生成', async () => {
    await renderPanel();
    read.mockRejectedValueOnce(new Error('读取失败'));
    await act(async () => choose('bad.png'));
    expect(button('生成图片').disabled).toBe(true);
    act(() => button('移除').click());
    expect(button('生成图片').disabled).toBe(false);
  });

  it.each([false, true])('选图后立即粘贴，异步完成时保序且不复活删除项 remove=%s', async remove => {
    const jobs: (() => void)[] = [];
    vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader, file) {
      jobs.push(() => {
        Object.defineProperty(this, 'result', { value: (file as File).name });
        this.dispatchEvent(new ProgressEvent('load'));
      });
    });
    await act(async () => root.render(<Screenshots />));
    await act(async () => choose('A.png'));
    const paste = new Event('paste', { bubbles: true });
    const file = new File(['y'], 'B.png', { type: 'image/png' });
    Object.defineProperty(paste, 'clipboardData', { value: { items: [{ type: file.type, getAsFile: () => file }] } });
    act(() => { container.querySelector('textarea')!.dispatchEvent(paste); });
    expect(container.querySelectorAll('[role=status]')).toHaveLength(2);
    if (remove) act(() => container.querySelector<HTMLButtonElement>('[aria-label="移除截图"]')!.click());
    expect(jobs).toHaveLength(1);
    await act(async () => jobs.shift()!());
    await act(async () => jobs.shift()!());
    expect(Array.from(container.querySelectorAll('img'), img => img.alt)).toEqual(remove ? ['B.png'] : ['A.png', 'B.png']);
  });
});
