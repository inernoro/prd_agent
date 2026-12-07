// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readQuickCreationScenePreview } from '@/services/real/quickCreation';
import { ProgressPreview } from './ResultPanel';
import type { QcRun, QcTemplate } from './types';

vi.mock('@/services/real/quickCreation', () => ({
  readQuickCreationScenePreview: vi.fn(async () => ({ success: true, data: { html: '<p>真实分镜</p>' } })),
}));

const template: QcTemplate = {
  id: 'sketchnote', name: '视觉笔记', nameEn: 'Sketchnote', categoryId: '01',
  posterUrl: '', film: '', line: '', durationSec: 60, promptRef: '', frame: 'visual-note',
};
const run: QcRun = {
  id: 'video-run', kind: 'video', title: '测试视频', templateId: template.id,
  status: 'running', aspect: 'portrait', ask: '', attachments: [], elapsedSec: 0,
  publish: { status: 'none' }, createdAt: '', updatedAt: '',
  stages: [{ key: 'preparing-workspace', label: '准备', status: 'running' }],
};

let root: Root;
let host: HTMLDivElement;
let preference: EventTarget & { matches: boolean };
let previewVisible: boolean;
let reportVisibility: (visible: boolean) => void;

beforeEach(() => {
  vi.useFakeTimers();
  preference = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => preference);
  previewVisible = true;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe() {
      reportVisibility = visible => this.callback([{ isIntersecting: visible } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      reportVisibility(previewVisible);
    }
    disconnect() {}
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const render = (overrides: Partial<QcRun> = {}) => act(async () => root.render(<ProgressPreview run={{ ...run, ...overrides }} template={template} />));
const cursors = () => host.querySelectorAll('.qc-build-pointer');
const skip = () => host.querySelector<HTMLButtonElement>('button');

it('开始生成才逐块搭建，轮询不重播，结束后保留原比例骨架', async () => {
  await render({ status: 'queued' });
  expect(host.querySelector('[role="status"]')?.textContent).toBe('排队中');
  expect(cursors()).toHaveLength(0);

  await render();
  expect(host.querySelector('[role="status"]')?.textContent).toBe('正在准备');
  expect(cursors()).toHaveLength(6);
  expect(host.querySelector('[data-qc="video-preview-skeleton"] [aria-hidden]')?.className).toContain('aspect-[9/16]');
  await act(async () => vi.advanceTimersByTime(2000));
  await render({ elapsedSec: 2 });
  await act(async () => vi.advanceTimersByTime(1200));
  expect(cursors()).toHaveLength(0);
  expect(skip()).toBeNull();
  expect(host.querySelectorAll('[data-piece]')).toHaveLength(5);
});

it('能用按钮、点击画布或 Esc 提前结束动效', async () => {
  await render();
  expect(skip()?.textContent).toBe('跳过动效');
  await act(async () => skip()?.click());
  expect(cursors()).toHaveLength(0);

  await render({ id: 'another-run' });
  expect(cursors()).toHaveLength(6);
  await act(async () => host.querySelector('[data-qc="video-preview-skeleton"]')?.dispatchEvent(new Event('pointerdown', { bubbles: true })));
  expect(cursors()).toHaveLength(0);

  await render({ id: 'third-run' });
  await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(cursors()).toHaveLength(0);
  expect(host.querySelectorAll('[data-piece]')).toHaveLength(5);
});

it('开启减少动态效果时保留静态骨架，切换偏好时收起正在播放的动效', async () => {
  preference.matches = true;
  await render();
  expect(cursors()).toHaveLength(0);
  expect(skip()).toBeNull();
  expect(host.querySelectorAll('[data-piece]')).toHaveLength(5);

  preference.matches = false;
  await render({ id: 'animated-run' });
  expect(cursors()).toHaveLength(6);
  await act(async () => preference.dispatchEvent(Object.assign(new Event('change'), { matches: true })));
  expect(cursors()).toHaveLength(0);
});

it('预览页签隐藏时不消耗入场时间，显示后才播放', async () => {
  previewVisible = false;
  await render();
  await act(async () => vi.advanceTimersByTime(5000));
  expect(cursors()).toHaveLength(0);
  await act(async () => reportVisibility(true));
  expect(cursors()).toHaveLength(6);
});

it('首幕实时预览出现即可接管骨架，失败和网页也不播放入场动效', async () => {
  await render({ aspect: 'landscape' });
  expect(cursors()).toHaveLength(6);
  expect(host.querySelector('[data-qc="video-preview-skeleton"] [aria-hidden]')?.className).toContain('aspect-video');
  await render({ scenes: [{ index: 1, title: '片头', status: 'drawing', previewRevision: 'r1' }] });
  expect(cursors()).toHaveLength(0);
  expect(host.querySelector('iframe[data-qc="live-scene-frame"]')?.getAttribute('srcdoc')).toBe('<p>真实分镜</p>');
  expect(readQuickCreationScenePreview).toHaveBeenCalledWith(run.id, 1, 'r1', expect.any(AbortSignal));
  await render({ status: 'failed' });
  expect(cursors()).toHaveLength(0);
  await render({ kind: 'web' });
  expect(cursors()).toHaveLength(0);
  expect(host.querySelector('[data-qc="outline-preview"]')).not.toBeNull();
});
