// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import InformationDeliveryPage from '../InformationDeliveryPage';
import { generateSpeech } from '@/services/real/mcpSpeech';
import { restartDesignArtifactRun } from '@/services/real/webPages';

const session = vi.hoisted(() => ({ status: 'Queued', phase: '等待作者补答', deliveryWaitingSince: '2026-12-17T00:01:00Z' }));
vi.mock('@/services/real/webPages', () => ({
  restartDesignArtifactRun: vi.fn(),
  getDesignArtifactRun: async () => ({ success: true, data: {
    runId: 'original', deliveryTemplateId: 'team-tutorial', ...session,
    ...(session.status === 'Done' ? { deliveryResultHash: 'fixed', deliveryMediaFormats: ['video'] } : {}),
  } }),
  streamDesignArtifactRun: () => new Promise(() => {}),
  readInformationDeliveryFiles: async (_runId: string, path: string) => ({ success: true, data: {
    files: [{ path: 'index.html', draft: true }, { path: 'assets/delivery.json', draft: true }],
    content: path === 'index.html' ? '<p>提交规则</p>' : JSON.stringify(session.status === 'Done' ? {
      chapters: [{ title: '限制', narration: '首次提交当天关闭。'.repeat(165), steps: [], basis: [] }], openQuestions: [],
    } : { chapters: [], openQuestions: ['恰好 200 条怎么提交？'] }),
  } }),
}));
vi.mock('@/services/real/mcpSpeech', () => ({
  getSpeechCapabilities: async () => ({ success: true, data: { profiles: [
    { id: 'small', name: '短句', revision: 1, formats: ['mp3'], isDefault: true, available: true, maxTextChars: 5, dailyCharacterQuota: 5000 },
    { id: 'long', name: '长文', revision: 3, formats: ['mp3'], available: true, maxTextChars: 88, dailyCharacterQuota: 5000 },
  ] } }),
  generateSpeech: vi.fn(async () => ({ success: false, error: { code: 'UNAVAILABLE', message: '语音暂停' } })),
}));
vi.mock('@/hooks/useApplyDocumentTheme', () => ({ useApplyDocumentTheme: vi.fn() }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: (pick: (state: object) => unknown) => pick({
  user: { userId: 'author' }, permissions: ['document-store.write', 'web-pages.write'],
}) }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function renderTask(status: 'Queued' | 'Error' | 'Done') {
  session.status = status;
  session.deliveryWaitingSince = status === 'Queued' ? '2026-12-17T00:01:00Z' : '';
  await act(async () => root.render(<MemoryRouter initialEntries={['/store/a?run=original']}>
    <Routes><Route path="/store/:storeId" element={<InformationDeliveryPage />} /></Routes>
  </MemoryRouter>));
}
it('等待补答时直接展示待裁定的问题，作者不必切换文件查找', async () => {
  await renderTask('Queued');
  expect(container.querySelector('form')?.textContent).toContain('恰好 200 条怎么提交？');
  expect(container.querySelector('iframe')).toBeTruthy();
});
it('节点明确拒绝后重试使用新请求，网络结果未知时保持原编号', async () => {
  await renderTask('Error');
  const retry = vi.mocked(restartDesignArtifactRun);
  retry.mockResolvedValueOnce({ success: false, error: { code: 'RUNTIME_NOT_READY', message: '暂不可用' }, data: null as never })
    .mockResolvedValue({ success: false, error: { code: 'TIMEOUT', message: '等待超时' }, data: null as never });
  for (let i = 0; i < 3; i++) {
    await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('用原资料'))!.click());
  }
  expect(retry).toHaveBeenCalledTimes(3);
  const keys = retry.mock.calls.map(call => call[1]);
  expect(keys[0]).not.toBe(keys[1]);
  expect(keys[1]).toBe(keys[2]);
});

it('默认配音分段过多时先提示，作者可明确选择能容纳整份讲稿的配置', async () => {
  await renderTask('Done');
  expect(generateSpeech).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain('确认并归档');
  const alternative = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('长文'));
  expect(alternative).toBeTruthy();
  await act(async () => alternative!.click());
  expect(generateSpeech).toHaveBeenCalledWith(expect.objectContaining({ profileId: 'long', profileRevision: 3 }));
  expect(container.textContent).not.toContain('确认并归档');
});
