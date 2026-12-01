// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { listQuickCreationAssets } from '@/services/real/quickCreation';
import { VideoShelf } from './VideoShelf';

vi.mock('@/services/real/quickCreation', () => ({
  listQuickCreationAssets: vi.fn(),
  getQuickCreationRun: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('作品广场读取已发布视频，卡片可预览并链接到广场的视频分类', async () => {
  vi.mocked(listQuickCreationAssets).mockResolvedValue({
    success: true,
    error: null,
    data: {
      total: 1,
      items: [{
        id: 'film', runId: 'film', title: '架构决策记录', kind: 'video',
        templateId: 'sketchnote', templateName: '视觉笔记', ownerName: '团队成员',
        mine: false, durationSec: 57, publishStatus: 'done', updatedAt: '2026-12-01T06:00:00Z',
      }],
    },
  });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const watch = vi.fn();
  try {
    await act(async () => root.render(
      <MemoryRouter><VideoShelf scope="showcase" compact onWatch={watch} /></MemoryRouter>,
    ));
    expect(listQuickCreationAssets).toHaveBeenCalledWith('showcase', 'video');
    expect(container.querySelector('a')?.getAttribute('href')).toBe('/showcase?type=video');
    const card = container.querySelector<HTMLButtonElement>('[data-video-card="film"]');
    expect(card?.textContent).toContain('团队成员');
    await act(async () => card?.click());
    expect(watch).toHaveBeenCalledWith('film');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
