// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writingMediaTimeReached } from '../writingView';
import { InformationDeliveryReaderPage } from '../InformationDeliveryPage';
import { readInformationDeliveryArchive, downloadInformationDeliveryMedia } from '@/services/real/webPages';

vi.mock('@/services/real/webPages', () => ({
  readInformationDeliveryArchive: vi.fn(), downloadInformationDeliveryMedia: vi.fn(),
}));
vi.mock('@/hooks/useApplyDocumentTheme', () => ({ useApplyDocumentTheme: vi.fn() }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: (pick: (state: object) => unknown) => pick({ user: { userId: 'reader' } }) }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const chapters = Array.from({ length: 5 }, (_, i) => ({
  title: '第' + (i + 1) + '章', narration: '讲稿 ' + (i + 1), steps: ['行动'], basis: ['资料 A'], start: i * 32.5818, duration: 32.5818,
  cues: [{ start: i * 32.5818, offset: 0, length: 4 }],
}));
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  URL.createObjectURL = vi.fn(() => 'blob:lesson');
  URL.revokeObjectURL = vi.fn();
  vi.mocked(readInformationDeliveryArchive).mockResolvedValue({
    success: true, error: null, data: {
      title: '课程', confirmedAt: '2026-11-20T08:00:00Z', resultHash: 'fixed', sources: [], html: '',
      course: JSON.stringify({ chapters, openQuestions: [] }), media: [{ format: 'video', chapters }, { format: 'audio', chapters }],
    },
  });
  vi.mocked(downloadInformationDeliveryMedia).mockResolvedValue({ blob: new Blob(), fileName: 'lesson.mp4', contentType: 'video/mp4' });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
async function renderRun(runId: string) {
  await act(async () => root.render(<MemoryRouter key={runId} initialEntries={['/read/store/' + runId]}>
    <Routes><Route path="/read/:storeId/:runId" element={<InformationDeliveryReaderPage />} /></Routes>
  </MemoryRouter>));
}
it('读者直达页使用当前主题的不透明底色，避免白天深色文字叠在黑底上', async () => {
  await renderRun('a');
  expect(container.querySelector('main')?.classList.contains('bg-[var(--bg-primary)]')).toBe(true);
});

it('点击第五章后媒体时钟取整不会退回第四章，刷新只恢复同一份课程', async () => {
  await renderRun('a');
  const click = async (label: string) => {
    const button = Array.from(container.querySelectorAll('button')).find(node => node.textContent === label);
    expect(button).toBeTruthy();
    await act(async () => button!.click());
  };
  await click('打开视频教程');
  await click('第5章');
  const player = container.querySelector('video')!;
  // The first decoded frame of our 12 fps MP4 follows its segment boundary by 21 ms.
  const seek = player.currentTime;
  expect(seek).toBeGreaterThanOrEqual(chapters[4].start + 0.021);
  expect(seek).toBeLessThan(chapters[4].start + 1 / 12);
  act(() => {
    player.currentTime = 130.327;
    player.dispatchEvent(new Event('timeupdate'));
  });
  expect(container.querySelector('[aria-current="step"]')?.textContent).toBe('第5章');
  expect(container.querySelector('[aria-label="本段字幕"]')?.textContent).toBe('讲稿 5');
  await renderRun('b');
  expect(container.querySelector('video')).toBeNull();
  await renderRun('a');
  const resumed = container.querySelector('video');
  expect(resumed).not.toBeNull();
  act(() => { resumed!.dispatchEvent(new Event('loadedmetadata')); });
  expect(resumed!.currentTime).toBe(seek);
  expect(container.querySelector('[aria-current="step"]')?.textContent).toBe('第5章');
});

it('时间差超过播放器一毫秒取整范围时不提前换章', () => {
  expect(writingMediaTimeReached(130.326, chapters[4].start)).toBe(false);
  expect(writingMediaTimeReached(130.327, chapters[4].start)).toBe(true);
  expect(writingMediaTimeReached(Number.NaN, chapters[4].start)).toBe(false);
});

it('暂停跳章落入新视频画面，音频和第一章仍精确从原标记开始', async () => {
  await renderRun('seek');
  const click = async (name: string) => {
    const button = Array.from(container.querySelectorAll('button')).find(b => b.textContent === name);
    await act(async () => button!.click());
  };
  await click('打开视频教程');
  const video = container.querySelector('video')!;
  for (const index of [1, 3, 4, 2, 0]) {
    await click(chapters[index].title);
    const start = chapters[index].start;
    if (index === 0) expect(video.currentTime).toBe(0);
    else {
      expect(video.currentTime).toBeGreaterThanOrEqual(start + 0.021);
      expect(video.currentTime).toBeLessThan(start + 1 / 12);
    }
  }
  await click('打开音频讲解');
  await click('第5章');
  expect(container.querySelector('audio')!.currentTime).toBe(chapters[4].start);
});
