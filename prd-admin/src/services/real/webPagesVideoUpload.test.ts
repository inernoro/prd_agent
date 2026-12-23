import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiRequest } from './apiClient';
import { resumePendingSiteOptimization, reuploadSite, uploadSite } from './webPages';

vi.mock('./apiClient', () => ({ apiRequest: vi.fn() }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: { getState: () => ({}) } }));

const request = vi.mocked(apiRequest);
const ok = <T>(data: T) => ({ success: true as const, data, error: null });
const unavailable = (code: string) => ({ success: false as const, data: null, error: { code, message: '暂时无法连接' } });
const base = '/api/web-pages/optimization/uploads';
const site = { id: 'site1', wrappedAssetType: 'video' };
const chunks: Array<[string, number]> = [];

beforeEach(() => {
  vi.stubEnv('VITE_API_BASE_URL', '');
  vi.stubGlobal('XMLHttpRequest', class {
    upload = {};
    url = '';
    responseText = JSON.stringify(ok({ uploaded: true }));
    onload!: () => void;
    open(_method: string, url: string) { this.url = url; }
    setRequestHeader() {}
    send(body: FormData) {
      chunks.push([this.url, (body.get('chunk') as File).size]);
      this.onload();
    }
  });
});

afterEach(() => {
  vi.useRealTimers();
  chunks.length = 0;
  request.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('上传后查询保存进度', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', globalThis);
  });

  function uploadVideo(signal?: AbortSignal, onStage?: (stage: string) => void) {
    return uploadSite({ file: new File(['1234'], 'clip.mp4'), signal, onStage });
  }

  function startUpload() {
    return request.mockResolvedValueOnce(ok({ sessionId: 's', chunkSize: 4, totalChunks: 1 }))
      .mockResolvedValueOnce(ok({ queued: true }));
  }

  it('服务和网络短暂异常时仅重查同一会话，读取进度后重新计算连续失败次数', async () => {
    startUpload()
      .mockResolvedValueOnce(unavailable('SERVER_UNAVAILABLE'))
      .mockResolvedValueOnce(unavailable('NETWORK_ERROR'))
      .mockResolvedValueOnce(ok({ status: 'saving', stage: '正在保存' }))
      .mockResolvedValueOnce(unavailable('NETWORK_ERROR'))
      .mockResolvedValueOnce(unavailable('SERVER_UNAVAILABLE'))
      .mockResolvedValueOnce(unavailable('NETWORK_ERROR'))
      .mockResolvedValueOnce(ok({ status: 'saved', review: { outcome: 'saved', site } }));
    const onStage = vi.fn();
    const upload = uploadVideo(undefined, onStage);
    await vi.runAllTimersAsync();
    expect(await upload).toEqual(ok(site));
    expect(chunks).toEqual([[`${base}/s/chunks/0`, 4]]);
    expect(request.mock.calls.slice(2).map(([path, opts]) => [path, opts?.method ?? 'GET']))
      .toEqual(Array(7).fill([`${base}/s`, 'GET']));
    expect(onStage).toHaveBeenCalledWith(expect.stringContaining('重新查询'));
  });

  it('连续中断达到上限后提示刷新确认，不取消已经提交的任务', async () => {
    startUpload().mockResolvedValue(unavailable('NETWORK_ERROR'));
    const upload = uploadVideo();
    await vi.runAllTimersAsync();
    expect(await upload).toMatchObject({
      success: false, error: { code: 'NETWORK_ERROR', message: expect.stringContaining('刷新') },
    });
    expect(request.mock.calls.slice(2).map(([path]) => path)).toEqual(Array(5).fill(`${base}/s`));
    expect(chunks).toHaveLength(1);
  });

  it('重查间隔内停止新上传，立即取消会话并停止查询', async () => {
    startUpload().mockResolvedValueOnce(unavailable('SERVER_UNAVAILABLE'))
      .mockResolvedValueOnce(ok({ cancelled: true }));
    const controller = new AbortController();
    const upload = uploadVideo(controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(await upload).toMatchObject({ success: false, error: { code: 'ABORTED' } });
    expect(request.mock.calls.slice(2).map(([path, opts]) => [path, opts?.method ?? 'GET']))
      .toEqual([[`${base}/s`, 'GET'], ['/api/web-pages/optimization/s', 'DELETE']]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('恢复查询时停止等待保留原会话，重开后能继续查到保存结果', async () => {
    const removeItem = vi.fn();
    vi.stubGlobal('sessionStorage', { getItem: () => JSON.stringify({ sessionId: 'pending' }), removeItem });
    request.mockResolvedValueOnce(unavailable('NETWORK_ERROR'))
      .mockResolvedValueOnce(unavailable('SERVER_UNAVAILABLE'))
      .mockResolvedValueOnce(ok({ status: 'saving' }))
      .mockResolvedValueOnce(ok({ status: 'saved', review: { outcome: 'saved', site } }));
    const controller = new AbortController();
    const first = resumePendingSiteOptimization({ signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(await first).toMatchObject({ success: false, error: { code: 'ABORTED' } });
    expect(removeItem).not.toHaveBeenCalled();
    const reopened = resumePendingSiteOptimization();
    await vi.runAllTimersAsync();
    expect(await reopened).toEqual(ok({ outcome: 'saved', site }));
    expect(removeItem).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.map(([path]) => path)).toEqual(Array(4).fill(`${base}/pending`));
    expect(chunks).toHaveLength(0);
  });

  it('会话已失效时立即清除恢复记录并返回原错误', async () => {
    const removeItem = vi.fn();
    vi.stubGlobal('sessionStorage', { getItem: () => JSON.stringify({ sessionId: 'pending' }), removeItem });
    request.mockResolvedValueOnce(unavailable('NOT_FOUND'));
    expect(await resumePendingSiteOptimization()).toEqual(unavailable('NOT_FOUND'));
    expect(removeItem).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('网页托管视频分片', () => {
  it('新建时按服务端的分片大小切到 2 GiB，保存完成后才返回网页', async () => {
    const chunkSize = 2 * 1024 * 1024;
    const totalChunks = 1024;
    request.mockResolvedValueOnce(ok({ sessionId: 's', chunkSize, totalChunks }))
      .mockResolvedValueOnce(ok({ queued: true }))
      .mockResolvedValueOnce(ok({ status: 'saved', review: { outcome: 'saved', site } }));

    // 复用一个分片模拟大文件，测试不需要分配 2 GiB。
    const file = new File([], '录屏.MP4');
    Object.defineProperty(file, 'size', { value: 2 ** 31 });
    const slice = vi.spyOn(file, 'slice').mockReturnValue(new Blob([new Uint8Array(chunkSize)]));
    const onProgress = vi.fn();
    const result = await uploadSite({ file, onProgress });

    expect(request.mock.calls[0]).toEqual([base, expect.objectContaining({
      method: 'POST', body: expect.objectContaining({ fileName: file.name, fileSize: file.size, targetSiteId: undefined }),
    })]);
    expect(slice.mock.calls).toEqual(Array.from({ length: totalChunks }, (_, i) => [i * chunkSize, (i + 1) * chunkSize]));
    expect(chunks).toEqual(Array.from({ length: totalChunks }, (_, i) => [`${base}/s/chunks/${i}`, chunkSize]));
    expect(onProgress).toHaveBeenLastCalledWith(file.size, file.size);
    expect(request.mock.calls.slice(1).map(([path]) => path)).toEqual([`${base}/s/complete`, `${base}/s`]);
    expect(result).toEqual(ok(site));
  });

  it('替换小视频同样保留目标网页和末尾不足一片的字节，保存失败时返回原因', async () => {
    request.mockResolvedValueOnce(ok({ sessionId: 's', chunkSize: 4, totalChunks: 2 }))
      .mockResolvedValueOnce(ok({ queued: true }))
      .mockResolvedValueOnce(ok({ status: 'failed', error: '视频未保存，请重试' }));
    const result = await reuploadSite(site.id, new File(['12345'], 'clip.mov'));
    expect(request.mock.calls[0][1]?.body).toMatchObject({ fileName: 'clip.mov', fileSize: 5, targetSiteId: site.id });
    expect(chunks).toEqual([[`${base}/s/chunks/0`, 4], [`${base}/s/chunks/1`, 1]]);
    expect(result).toMatchObject({ success: false, error: { message: '视频未保存，请重试' } });
  });

  it('停止替换后不再上传后续分片，也不提交保存', async () => {
    request.mockResolvedValueOnce(ok({ sessionId: 's', chunkSize: 4, totalChunks: 2 }))
      .mockResolvedValueOnce(ok({ cancelled: true }));
    const controller = new AbortController();
    const result = await reuploadSite(site.id, new File(['12345'], 'clip.webm'), undefined, controller.signal, {
      onProgress: () => controller.abort(),
    });
    expect(chunks).toHaveLength(1);
    expect(request.mock.calls.map(([path]) => path)).toEqual([base, '/api/web-pages/optimization/s']);
    expect(result).toMatchObject({ success: false, error: { code: 'ABORTED' } });
  });

  it('超限视频新建与替换都不发送请求', async () => {
    const file = new File([], 'clip.m4v');
    Object.defineProperty(file, 'size', { value: 2 ** 31 + 1 });
    const error = { success: false, error: { message: expect.stringContaining('2 GB') } };
    expect(await uploadSite({ file })).toMatchObject(error);
    expect(await reuploadSite(site.id, file)).toMatchObject(error);
    expect(request).not.toHaveBeenCalled();
    expect(chunks).toHaveLength(0);
  });
});
