// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserExport } from './BrowserExport';
import type { QcRun } from './types';

const api = vi.hoisted(() => ({
  detect: vi.fn(), render: vi.fn(), read: vi.fn(), status: vi.fn(), queue: vi.fn(), download: vi.fn(),
}));
vi.mock('@/services/real/quickCreation', () => ({
  readQuickCreationExport: api.read, getCloudFilmExport: api.status,
  queueCloudFilmExport: api.queue, downloadCloudFilmExport: api.download,
}));
vi.mock('./filmExportRuntime', () => ({
  detectBrowserExport: api.detect, exportFilmInBrowser: api.render,
}));

const run = { id: 'original', title: '原片', aspect: 'portrait' } as QcRun;
let host: HTMLDivElement;
let root: Root;
const render = () => act(async () => { root.render(<BrowserExport run={run} />); });
const find = (label: string) => Array.from(host.querySelectorAll('button')).find(el => el.textContent === label);
const click = async (label: string) => {
  const button = find(label);
  expect(button?.disabled).toBe(false);
  await act(async () => { button!.click(); });
};
const status = (value: string) => ({ success: true, data: { status: value, ahead: 0, downloadAvailable: value === 'done' } });

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  api.detect.mockResolvedValue('mp4');
  api.read.mockResolvedValue({ html: '<!doctype html><canvas></canvas>', bundle: {} });
  api.status.mockResolvedValue(status('none'));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('在视口内单独挂载不可交互的绘制沙箱，取消时回收，不自动发起云端导出', async () => {
  host.hidden = true;
  await render();
  expect(document.querySelector('iframe')).toBeNull();
  await click('导出 MP4 文件');
  const frame = document.querySelector('iframe')!;
  expect(frame.parentNode).toBe(document.body);
  expect(frame.hidden).toBe(false);
  expect(frame.classList.contains('fixed')).toBe(true);
  expect(frame.classList.contains('opacity-0')).toBe(true);
  expect(frame.classList.contains('pointer-events-none')).toBe(true);
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
  expect(frame.tabIndex).toBe(-1);
  expect(frame.inert).toBe(true);
  expect(find('请服务器导出')).toBeUndefined();
  await click('取消导出');
  expect(document.querySelector('iframe')).toBeNull();
  expect(api.read.mock.calls[0][2].aborted).toBe(true);
  expect(api.queue).not.toHaveBeenCalled();
});

it('只接受本次沙箱的就绪通知，取帧失败后可以直接使用服务器', async () => {
  await render();
  api.render.mockRejectedValue(new Error('本机导出等待画面超时'));
  await click('导出 MP4 文件');
  const frame = document.querySelector('iframe')!;
  const ready = (source: Window) => act(async () => {
    window.dispatchEvent(new MessageEvent('message', { source, data: { type: 'map-film-ready' } }));
  });
  await ready(window);
  expect(api.render).not.toHaveBeenCalled();
  await ready(frame.contentWindow!);
  expect(api.render).toHaveBeenCalledOnce();
  expect(document.querySelector('iframe')).toBeNull();
  expect(host.textContent).toContain('画面超时');
  expect(find('请服务器导出')).toBeDefined();
  expect(api.queue).not.toHaveBeenCalled();
});

it('本机可编码也可以直接选择服务器，排队后不重复提交', async () => {
  api.status.mockResolvedValueOnce(status('none')).mockResolvedValue(status('running'));
  api.queue.mockResolvedValue(status('queued'));
  await render();
  expect(find('导出 MP4 文件')).toBeDefined();
  expect(api.queue).not.toHaveBeenCalled();
  await click('请服务器导出');
  expect(api.queue.mock.calls).toEqual([[run.id]]);
  expect(api.read).not.toHaveBeenCalled();
  expect(host.textContent).toContain('服务器正在合成');
  expect(find('请服务器导出')).toBeUndefined();
});

it('查不到状态时只允许重新查询，确认已有文件后直接下载', async () => {
  api.status.mockResolvedValueOnce({ success: false }).mockResolvedValue(status('done'));
  api.download.mockResolvedValue(undefined);
  await render();
  expect(find('请服务器导出')).toBeUndefined();
  await click('重新查询');
  await click('下载云端导出的 MP4');
  expect(api.download.mock.calls).toEqual([[run.id, run.title]]);
  expect(api.queue).not.toHaveBeenCalled();
  expect(api.read).not.toHaveBeenCalled();
});
