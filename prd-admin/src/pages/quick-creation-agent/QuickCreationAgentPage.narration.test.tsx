// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QuickCreationAgentPage } from './QuickCreationAgentPage';
import type { QcRun } from './types';

const api = vi.hoisted(() => ({ run: vi.fn(), replace: vi.fn(), info: vi.fn(), success: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { info: api.info, success: api.success } }));
vi.mock('./BrowserExport', async importOriginal => ({
  ...await importOriginal<typeof import('./BrowserExport')>(), BrowserExport: () => null,
}));
vi.mock('@/services/real/quickCreation', () => ({
  getQuickCreationRun: api.run,
  replaceQuickCreationNarration: api.replace,
  readQuickCreationPlayer: async () => '<canvas></canvas>',
  listQuickCreationTemplates: async () => ({ success: true, data: {
    items: [{ id: 'caption-news', name: '字幕新闻' }], categories: [], browserFilm: true,
  } }),
  getQuickCreationPreferences: async () => ({ success: true, data: { aspect: 'landscape' } }),
  listQuickCreationWorks: async () => ({ success: true, data: { items: [] } }),
  getQuickCreationNarration: async () => ({ success: true, data: { options: {
    profileId: 'profile', profileRevision: 1, defaultVoiceId: 'voice', minSpeed: 0.5, maxSpeed: 2,
    voices: [{ id: 'voice', name: '小何' }],
  } } }),
}));

const film: QcRun = {
  id: 'film', title: '原片', kind: 'video', status: 'done', templateId: 'sketchnote', ask: '',
  attachments: [], stages: [], elapsedSec: 60, bundleUrl: '/film.json', publish: { status: 'done' },
  narration: { profileId: 'profile', profileRevision: 1, voiceId: 'voice', speed: 1 },
  narrationRevision: 'original', voice: '小何', createdAt: '', updatedAt: '',
};
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('不应访问网络')));
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  window.dispatchEvent(new Event('resize'));
  vi.resetAllMocks();
});
async function open(previous: QcRun, updated = previous) {
  api.run.mockResolvedValue({ success: true, data: previous });
  api.replace.mockResolvedValue({ success: true, data: updated });
  await act(async () => root.render(<MemoryRouter initialEntries={['/quick-creation-agent?run=film']}><QuickCreationAgentPage /></MemoryRouter>));
}
async function click(label: string) {
  const button = [...host.querySelectorAll('button')].find(item => item.textContent === label);
  expect(button?.disabled).toBe(false);
  await act(async () => button!.click());
}

const captions = [{ fromSec: 0, toSec: 2, text: '第一幕' }];
const previewCases: [string, Partial<QcRun>, boolean][] = [
  ['横屏成片', { captions }, true],
  ['竖屏试看', { captions, aspect: 'portrait', status: 'trial-ready', trial: { status: 'ready', scenes: 2, restScenes: 8 } }, true],
  ['已印字幕', { captionsBurnedIn: true }, true],
  ['无字幕原片', { captions: [] }, false],
  ['未提供字幕的原片', {}, false],
  ['项目原片', { project: { sessionId: 'ride', path: 'ride.html', revision: 'draft' } }, true],
];
it.each(previewCases)('任务页预览%s时，控制区按影片字幕与来源留位', async (_, change, below) => {
  vi.stubGlobal('innerWidth', 390);
  window.dispatchEvent(new Event('resize'));
  await open({ ...film, templateId: 'caption-news', aspect: 'landscape', captionsBurnedIn: false, hasSubtitleFreePreview: false, ...change });
  await click('预览');
  const stage = host.querySelector('[data-qc="run-stage"]')!;
  const frame = stage.querySelector('iframe')!;
  expect(frame.name).toBe(below ? 'map-film-controls-below' : 'map-quick-film');
  expect(frame.allowFullscreen).toBe(true);
  expect(frame.parentElement?.classList.contains(change.aspect === 'portrait' ? 'aspect-[9/16]' : 'aspect-video')).toBe(true);
  expect(frame.parentElement?.classList.contains('mb-[84px]')).toBe(below);
  if (below) expect(stage.classList.contains('max-lg:overflow-y-auto')).toBe(true);
});

it('原样提交且服务端沿用原配音时，明确提示未变，不声称字幕已重新对齐', async () => {
  await open(film, film);
  await click('换音色');
  await click('只换配音');
  expect(api.success).not.toHaveBeenCalled();
  expect(api.info).toHaveBeenCalledWith('配音未变', expect.any(String));
});

it('对话中指定当前音色时，告知已在使用并保留可修改的要求', async () => {
  await open(film, film);
  const input = host.querySelector<HTMLTextAreaElement>('[data-qc="run-note-composer"] textarea')!;
  const text = '把配音换成小何';
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('发送');
  expect(api.replace).toHaveBeenCalledOnce();
  expect(host.querySelector('[data-qc="run-note-composer"] [role="status"]')?.textContent).toContain('已在使用');
  expect(input.value).toBe(text);
});

it('同一音色因字幕需要刷新而生成新配音时，仍允许提交并提示成功', async () => {
  await open(film, { ...film, narrationRevision: 'updated' });
  await click('换音色');
  await click('只换配音');
  expect(api.replace).toHaveBeenCalledWith(film.id, film.narration, false);
  expect(api.success).toHaveBeenCalledWith('已换配音', expect.any(String));
});

it('首次配音失败后仍能用原设置重试', async () => {
  await open({ ...film, narrationRevision: null, narrationError: '配音失败' }, film);
  await click('重试配音');
  expect(api.replace).toHaveBeenCalledWith(film.id, film.narration, false);
  expect(api.success).toHaveBeenCalledWith('已换配音', expect.any(String));
});
