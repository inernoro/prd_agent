// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { uploadQuickCreationStyle } from '@/services/real/quickCreation';
import { StylePickerChip } from './StyleLibrary';

vi.mock('@/services/real/quickCreation', () => ({ uploadQuickCreationStyle: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

it('不指定风格仍可选择，只有合法格式的文件才发给上传接口', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const unstyled = { id: 'unstyled', name: '不指定风格', nameEn: '', categoryId: 'default',
    posterUrl: '', film: '', line: '', durationSec: 0, promptRef: '' };
  const uploaded = { ...unstyled, id: 'own-test', name: '工程手册', categoryId: 'personal' };
  vi.mocked(uploadQuickCreationStyle).mockResolvedValueOnce({ success: true, data: uploaded, error: null });
  const onUploaded = vi.fn();
  try {
    await act(async () => root.render(<StylePickerChip templates={[unstyled]} categories={[]} selected={unstyled}
      onSelect={vi.fn()} onBrowse={vi.fn()} onUploaded={onUploaded} />));
    const trigger = host.querySelector<HTMLButtonElement>('[data-qc="style-chip"]')!;
    expect(trigger.dataset.template).toBe('unstyled');
    await act(async () => trigger.click());
    const input = document.querySelector<HTMLInputElement>('input[type=file]')!;
    const select = (file: File) => act(async () => {
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await select(new File(['invalid'], 'format.zip'));
    expect(document.querySelector('[role=alert]')?.textContent).toContain('Markdown');
    expect(uploadQuickCreationStyle).not.toHaveBeenCalled();
    const valid = new File(['# 工程手册\n\n只使用简单两栏。'], 'style.md');
    await select(valid);
    expect(uploadQuickCreationStyle).toHaveBeenCalledWith(valid);
    expect(onUploaded).toHaveBeenCalledWith(uploaded);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
