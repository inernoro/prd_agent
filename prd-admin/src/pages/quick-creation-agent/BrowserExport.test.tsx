// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserExport, BrowserFilmPlayer } from './BrowserExport';
import type { QcRun } from './types';

const api = vi.hoisted(() => ({
  player: vi.fn(), detect: vi.fn(), render: vi.fn(), read: vi.fn(), status: vi.fn(), queue: vi.fn(), download: vi.fn(), file: vi.fn(),
}));
vi.mock('@/services/real/quickCreation', () => ({
  readQuickCreationPlayer: api.player, readQuickCreationExport: api.read, getCloudFilmExport: api.status,
  queueCloudFilmExport: api.queue, downloadCloudFilmExport: api.download, readCloudFilmFile: api.file,
}));
vi.mock('./filmExportRuntime', () => ({
  detectBrowserExport: api.detect, exportFilmInBrowser: api.render,
}));

const run = { id: 'original', title: '原片', aspect: 'portrait' } as QcRun;
let host: HTMLDivElement;
let root: Root;
const render = (item = run) => act(async () => { root.render(<BrowserExport run={item} />); });
const ready = (source = document.querySelector('iframe')!.contentWindow!) => act(async () => {
  window.dispatchEvent(new MessageEvent('message', { source, data: { type: 'map-film-ready' } }));
});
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
  await ready(window);
  expect(api.render).not.toHaveBeenCalled();
  await ready();
  expect(api.render).toHaveBeenCalledOnce();
  expect(document.querySelector('iframe')).toBeNull();
  expect(host.textContent).toContain('画面超时');
  expect(find('请服务器导出')).toBeDefined();
  expect(api.queue).not.toHaveBeenCalled();
});

it.each([
  ['换配音', { narrationRevision: 'new' }],
  ['换封面', { cover: { revision: 'new' } }],
  ['换作品', { id: 'other' }],
] as const)('%s 后释放旧文件，同一版本刷新仍可下载', async (_, change) => {
  const revoke = vi.fn();
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:old', revokeObjectURL: revoke });
  api.render.mockResolvedValue(new Blob(['old']));
  await render();
  await click('导出 MP4 文件');
  await ready();
  await render({ ...run });
  expect(host.querySelector('a')?.href).toBe('blob:old');
  expect(revoke).not.toHaveBeenCalled();
  await render({ ...run, ...change });
  expect(host.querySelector('a')).toBeNull();
  expect(revoke).toHaveBeenCalledWith('blob:old');
  expect(find('导出 MP4 文件')?.disabled).toBe(false);
  expect(api.queue).not.toHaveBeenCalled();
});

it('合成中换配音会中止旧任务，旧任务晚返回也不能再提供旧文件', async () => {
  let finish!: (blob: Blob) => void;
  const create = vi.fn(() => 'blob:old');
  vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: vi.fn() });
  api.render.mockImplementationOnce(() => new Promise<Blob>(resolve => { finish = resolve; }));
  await render({ ...run, narrationRevision: 'old' });
  await click('导出 MP4 文件');
  await ready();
  await render({ ...run, narrationRevision: 'new' });
  expect(api.render.mock.calls[0][4].aborted).toBe(true);
  expect(document.querySelector('iframe')).toBeNull();
  await act(async () => finish(new Blob(['old'])));
  expect(create).not.toHaveBeenCalled();
  expect(find('导出 MP4 文件')?.disabled).toBe(false);
});

it('读取素材出错时退出准备状态，保留重试和服务器导出入口', async () => {
  api.read.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await render();
  await click('导出 MP4 文件');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('请重试导出');
  expect(host.textContent).not.toContain('Failed to fetch');
  expect(find('导出 MP4 文件')?.disabled).toBe(false);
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
  expect(api.download).toHaveBeenCalledWith(run.id, run.title, expect.any(AbortSignal));
  expect(api.queue).not.toHaveBeenCalled();
  expect(api.read).not.toHaveBeenCalled();
});

it.each(['查询', '提交'])('%s 返回已完成但文件不可下载时，只允许重新查询云端状态', async action => {
  const unavailable = { success: true, data: { status: 'done', ahead: 0, downloadAvailable: false } };
  if (action === '查询') api.status.mockResolvedValueOnce(unavailable);
  else api.queue.mockResolvedValueOnce(unavailable);
  await render();
  if (action === '提交') await click('请服务器导出');
  expect(find('下载云端导出的 MP4')).toBeUndefined();
  expect(find('请服务器导出')).toBeUndefined();
  expect(find('重试服务器导出')).toBeUndefined();
  api.status.mockResolvedValue(status('done'));
  await click('重新查询');
  expect(find('下载云端导出的 MP4')).toBeDefined();
  expect(api.queue).toHaveBeenCalledTimes(action === '提交' ? 1 : 0);
  expect(api.download).not.toHaveBeenCalled();
});

it('已完成的响应缺少下载标记时仍保留下载入口', async () => {
  api.status.mockResolvedValue({ success: true, data: { status: 'done', ahead: 0 } });
  await render();
  await click('下载云端导出的 MP4');
  expect(api.download).toHaveBeenCalledWith(run.id, run.title, expect.any(AbortSignal));
});

it('下载被浏览器拦住后可手动读取，支持取消和重试，换作品会释放临时文件', async () => {
  api.status.mockResolvedValue(status('done'));
  api.download.mockResolvedValue(true);
  const revoke = vi.fn();
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:test', revokeObjectURL: revoke });
  api.file.mockImplementationOnce((_: string, signal: AbortSignal, progress: (percent: number) => void) => {
    progress(32);
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  }).mockRejectedValueOnce(new Error('interrupted')).mockResolvedValue(new Blob(['film']));
  await render();
  await click('下载云端导出的 MP4');
  expect(api.file).not.toHaveBeenCalled();
  await click('换一种方式下载');
  expect(host.querySelector('progress')?.value).toBe(32);
  expect(find('下载云端导出的 MP4')).toBeUndefined();
  await click('取消下载');
  expect(api.file.mock.calls[0][1].aborted).toBe(true);
  await click('换一种方式下载');
  expect(host.querySelector('a')).toBeNull();
  await click('重试下载');
  const link = host.querySelector('a')!;
  expect(link.href).toBe('blob:test');
  expect(link.download).toBe('原片.mp4');
  expect(api.queue).not.toHaveBeenCalled();
  await act(async () => { root.render(null); });
  expect(revoke).toHaveBeenCalledWith('blob:test');
});

it('排队转为完成时停止查询，保留可用的下载操作', async () => {
  api.status.mockResolvedValueOnce(status('running')).mockResolvedValueOnce(status('done')).mockResolvedValue({ success: false });
  await render();
  expect(find('下载云端导出的 MP4')).toBeDefined();
  expect(api.status).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain('暂时无法查询');
});

it('本机导出 WebM 后仍然可以重试失败的服务器 MP4 任务', async () => {
  api.detect.mockResolvedValue('webm');
  api.status.mockResolvedValue(status('failed'));
  api.render.mockResolvedValue(new Blob(['film']));
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:test', revokeObjectURL: vi.fn() });
  await render();
  await click('导出 WebM 文件');
  await ready();
  expect(host.querySelector('a')?.download).toBe('原片.webm');
  expect(find('重试服务器导出')).toBeDefined();
  expect(api.queue).not.toHaveBeenCalled();
});

it('下载完成与卸载重叠时不遗留影片地址', async () => {
  api.status.mockResolvedValue(status('done'));
  api.download.mockResolvedValue(true);
  api.file.mockResolvedValue(new Blob(['film']));
  const create = vi.fn(() => 'blob:film');
  const revoke = vi.fn();
  vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke });
  await render();
  await click('下载云端导出的 MP4');
  await act(async () => {
    find('换一种方式下载')!.click();
    await Promise.resolve();
    root.render(null);
  });
  expect(revoke.mock.calls.length).toBe(create.mock.calls.length);
});

it('项目影片为控制条单独留位，原快速创作仍按原比例加载同一份沙盒', async () => {
  const html = '<!doctype html><html><body>预览</body></html>';
  api.player.mockResolvedValue(html);
  for (const aspect of ['landscape', 'portrait'] as const) {
    const film = { ...run, aspect };
    await act(async () => { root.render(<BrowserFilmPlayer run={film} controlsBelow />); });
    const project = host.querySelector('iframe')!;
    expect(project.name).toBe('map-film-controls-below');
    expect(project.parentElement?.classList.contains('mb-[84px]')).toBe(true);
    expect(project.srcdoc).toBe(html);
    expect(project.getAttribute('sandbox')).toBe('allow-scripts');
    expect(project.allowFullscreen).toBe(true);
    expect(project.parentElement?.classList.contains(aspect === 'portrait' ? 'aspect-[9/16]' : 'aspect-video')).toBe(true);
    // 同一影片从快速创作任务页回看也要为字幕腾出位置，不能只在项目作品页有效。
    const source = { sessionId: 'ride', revision: 'draft', path: 'ride.html' };
    await act(async () => { root.render(<BrowserFilmPlayer run={{ ...film, project: source }} />); });
    expect(host.querySelector('iframe')?.name).toBe('map-film-controls-below');
    await act(async () => { root.render(<BrowserFilmPlayer run={film} />); });
    const regular = host.querySelector('iframe')!;
    expect(regular.name).toBe('map-quick-film');
    expect(regular.srcdoc).toBe(html);
    expect(regular.parentElement?.parentElement?.dataset.qc).toBe('browser-player');
    expect(regular.parentElement?.classList.contains(aspect === 'portrait' ? 'aspect-[9/16]' : 'aspect-video')).toBe(true);
  }
  expect(api.player).toHaveBeenCalledTimes(1);
});

it.each(['点播', '项目点播', '撤销', '切换作品', '更换配音', '换封面', '未点击'])('播放包未到时先显示真实封面，只向同一版本交接一次明确的点播操作 · %s', async action => {
  const project = action === '项目点播';
  const requested = project || action === '点播';
  const item = { ...run, cover: { posterUrl: 'https://example.test/film.webp', revision: 'c1' } };
  let finish!: (html: string) => void;
  api.player.mockImplementation(() => new Promise<string>(resolve => { finish = resolve; }));
  await act(async () => { root.render(<BrowserFilmPlayer run={item} controlsBelow={project} />); });
  const cover = host.querySelector('[data-film-start]')!;
  expect(cover?.querySelector('img')?.src).toBe(item.cover.posterUrl);
  expect(host.querySelector('iframe')).toBeNull();
  if (action !== '未点击') await act(async () => cover.querySelector('button')!.click());
  if (action === '撤销') await act(async () => cover.querySelector('button')!.click());
  if (action === '切换作品') await act(async () => root.render(<BrowserFilmPlayer run={{ ...item, id: 'another' }} />));
  if (action === '更换配音') await act(async () => root.render(<BrowserFilmPlayer run={{ ...item, narrationRevision: 'v2' }} />));
  if (action === '换封面') await act(async () => root.render(<BrowserFilmPlayer run={{ ...item, cover: { revision: 'c2' } }} />));
  const send = vi.fn();
  const frameWindow = vi.spyOn(HTMLIFrameElement.prototype, 'contentWindow', 'get')
    .mockReturnValue({ postMessage: send, focus: vi.fn() } as unknown as Window);
  try {
    await act(async () => finish('<p>就绪</p>'));
    const frame = host.querySelector('iframe')!;
    expect(frame.name).toBe(project ? 'map-film-controls-below' : 'map-quick-film');
    await act(async () => { frame.dispatchEvent(new Event('load')); });
    await act(async () => { frame.dispatchEvent(new Event('load')); });
    expect(frame.getAttribute('allow')?.includes('autoplay') ?? false).toBe(requested);
  } finally { frameWindow.mockRestore(); }
  expect(send).toHaveBeenCalledTimes(requested ? 1 : 0);
  if (requested) expect(send).toHaveBeenCalledWith({ type: 'map-film-play' }, '*');
  expect(host.querySelector('[data-film-start]')).toBeNull();
  expect(api.queue).not.toHaveBeenCalled();
});

it('播放包读取失败时撤销点播，保留重新打开的入口', async () => {
  let fail!: () => void;
  api.player.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error()); }))
    .mockResolvedValue('<p>重试成功</p>');
  await act(async () => { root.render(<BrowserFilmPlayer run={run} />); });
  expect(host.querySelector('[data-film-title-cover]')).not.toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>('[data-film-start] button')!.click());
  await act(async () => fail());
  expect(host.querySelector('[data-film-start]')).toBeNull();
  await click('重新打开');
  expect(host.querySelector('iframe')!.hasAttribute('allow')).toBe(false);
  expect(api.queue).not.toHaveBeenCalled();
});

it('预览慢时可以单独重新读取，旧的响应不能覆盖新画面，不重复生成或导出', async () => {
  vi.useFakeTimers();
  try {
    let finish!: (html: string) => void;
    api.player.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; })).mockResolvedValue('<p>最新画面</p>');
    await act(async () => { root.render(<BrowserFilmPlayer run={run} />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    await click('重新读取预览');
    expect(api.player.mock.calls[0][1].aborted).toBe(true);
    await act(async () => finish('<p>旧画面</p>'));
    expect(host.querySelector('iframe')?.srcdoc).toContain('最新画面');
    expect(api.queue).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
it('本机 MP4 成功后仍可查找此前已生成的云端文件', async () => {
  api.status.mockResolvedValueOnce({ success: false }).mockResolvedValue(status('done'));
  api.render.mockResolvedValue(new Blob(['film']));
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:test', revokeObjectURL: vi.fn() });
  await render();
  await click('导出 MP4 文件');
  await ready();
  expect(host.querySelector('a')?.download).toBe('原片.mp4');
  await click('重新查询');
  expect(find('下载云端导出的 MP4')).toBeDefined();
  expect(api.queue).not.toHaveBeenCalled();
});
