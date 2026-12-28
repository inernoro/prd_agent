// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ok, fail } from '@/types/api';
import { ApiDownloadError, apiDownload, apiRequest } from './apiClient';
import { filmAddress, FilmDeliveryError, readDirectFilm, readHostedFilm, type FilmGrant } from './directFilm';
import { downloadCloudFilmExport, readCloudFilmFile, readQuickCreationExport, readQuickCreationPlayer } from './quickCreation';

vi.mock('./apiClient', () => ({ ApiDownloadError: class extends Error {}, apiDownload: vi.fn(), apiRequest: vi.fn(), resolveApiUrl: vi.fn() }));
vi.mock('@/lib/useSseStream', () => ({ connectSse: vi.fn() }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: vi.fn() }));

const host = 'https://film-1234.cos.ap-shanghai.myqcloud.com/';
const scenesUrl = host + 'scenes.json?q-signature=example';
const audioUrl = host + 'audio?q-signature=example';
const grant = { state: 'ready', codec: 'aac', scenesUrl, audioUrl, shell: '<script type="application/json">__MAP_FILM_DATA__</script>' } as const;
const frames = { version: 1, scenes: [{ durationSec: 1 }], captions: [{ text: '</script>$&' }] };
const serve = (url: string) => Promise.resolve({ ok: true, status: 200,
  json: async () => url === scenesUrl ? frames : undefined, blob: async () => new Blob(['ab']) });

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

describe('影片只用短时 COS 地址分发', () => {
  it('私有封面随画面并行获取，签名不进入播放器，封面损坏仍可播放', async () => {
    const posterUrl = host + 'cover.webp?q-signature=poster';
    const withCover = { ...grant, posterUrl, shell: '<img src="data:image/webp;base64,__MAP_FILM_POSTER__">' + grant.shell };
    const image = new Blob([new Uint8Array(32)], { type: 'image/webp' });
    let available = true;
    const fetchPart = vi.fn((url: string) => url === posterUrl ? Promise.resolve({
      ok: available, status: available ? 200 : 404, blob: async () => image,
      headers: new Headers({ 'content-type': 'image/webp', 'content-length': '32' }),
    }) : serve(url));
    vi.stubGlobal('fetch', fetchPart);
    const result = await readDirectFilm(withCover, vi.fn());
    expect(result.html).toContain('src="data:image/webp;base64,AAAA');
    expect(result.html).not.toMatch(/q-signature|__MAP_FILM_POSTER__/);
    expect(fetchPart).toHaveBeenCalledWith(posterUrl, expect.objectContaining({ credentials: 'omit', redirect: 'error' }));
    available = false;
    expect((await readDirectFilm(withCover, vi.fn())).html).toContain('<img hidden>');
  });

  it('慢网络下先等待画面和配音，封面仍未返回时只多等一秒', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      // 固定文件解码耗时，单独检验网络等待窗口，不让真实 FileReader 事件落在模拟时钟之后。
      vi.stubGlobal('FileReader', class {
        result = 'data:audio/mp4;base64,YWI=';
        onload?: () => void;
        readAsDataURL() { this.onload?.(); }
      });
      const posterUrl = host + 'slow.webp?q-signature=poster';
      const aborted = vi.fn();
      vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
        if (url !== posterUrl) return serve(url).then(res => url === scenesUrl ? {
          ...res, json: () => new Promise(resolve => setTimeout(() => resolve(frames), 5000)),
        } : res);
        return new Promise((_, reject) => init.signal?.addEventListener('abort', () => {
          aborted();
          reject(new Error('stopped'));
        }));
      });
      const read = readDirectFilm({ ...grant, posterUrl }, vi.fn());
      await vi.advanceTimersByTimeAsync(5500);
      expect(aborted).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(501);
      expect((await read).html).toContain('YWI=');
      expect(aborted).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('分享页分开读取画面和兼容配音，不附带 MAP 凭据，播放器内不含签名', async () => {
    const remote = vi.fn(serve);
    vi.stubGlobal('fetch', remote);
    const response = await readHostedFilm(() => Promise.resolve(ok({ html: '', directFilm: grant })));
    expect(remote).toHaveBeenCalledTimes(2);
    for (const url of [scenesUrl, audioUrl]) {
      expect(remote).toHaveBeenCalledWith(url, expect.objectContaining({
        credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error',
      }));
    }
    expect(response.success).toBe(true);
    if (!response.success) return;
    expect(JSON.stringify(response.data)).not.toContain('q-signature');
    expect(response.data.html).toContain('YWI=');
    expect(response.data.html).toContain('sandbox="allow-scripts"');
    expect(response.data.html).not.toContain('__MAP_FILM_DATA__');
    expect(response.data.html).not.toContain('&lt;/script&gt;$');
  });

  it('过期重新鉴权一次，撤销后停止', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403 }));
    const renew = vi.fn(async (): Promise<FilmGrant> => grant);
    await expect(readDirectFilm(grant, renew)).rejects.toThrow('已失效');
    expect(renew).toHaveBeenCalledTimes(1);
    const share = vi.fn().mockResolvedValueOnce(ok({ html: '', directFilm: grant }))
      .mockResolvedValueOnce(fail('INVALID_FORMAT', '撤销'));
    const response = await readHostedFilm(share);
    expect(response.success).toBe(false);
    expect(share).toHaveBeenCalledTimes(2);
  });

  it('快速创作准备一分钟时拿到的签名仍可用，若已过期还能续签一次', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const fetchPart = vi.fn(serve).mockResolvedValueOnce({ ...await serve(scenesUrl), ok: false, status: 403 });
      vi.stubGlobal('fetch', fetchPart);
      let n = 0;
      const renew = vi.fn(async (): Promise<FilmGrant> => ++n < 40 ? { state: 'preparing' } : grant);
      const result = readDirectFilm({ state: 'preparing' }, renew);
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await result).bundle.aac).toBe('YWI=');
      expect(renew).toHaveBeenCalledTimes(41);
    } finally { vi.useRealTimers(); }
  });

  it('快速创作在后台准备满三分钟时取得素材，保留最后一次就绪结果', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      vi.stubGlobal('fetch', vi.fn(serve));
      const start = Date.now();
      const renew = vi.fn(async (): Promise<FilmGrant> =>
        Date.now() - start >= 180_000 ? grant : { state: 'preparing' });
      const result = readDirectFilm({ state: 'preparing' }, renew);
      await vi.advanceTimersByTimeAsync(180_000);
      expect((await result).bundle.aac).toBe('YWI=');
      expect(renew).toHaveBeenCalledTimes(64);
    } finally { vi.useRealTimers(); }
  });

  it('获取播放资料也有独立超时，底层请求未响应取消也能退出并重试', async () => {
    vi.useFakeTimers();
    try {
      const parent = new AbortController();
      vi.mocked(apiDownload).mockImplementationOnce(() => new Promise<never>(() => {}));
      const result = expect(readQuickCreationExport('run', 'mp4', parent.signal)).rejects.toThrow('请求影片超时');
      await vi.advanceTimersByTimeAsync(65_000);
      await result;
      expect(vi.mocked(apiDownload).mock.calls[0][4]?.aborted).toBe(true);
      expect(parent.signal.aborted).toBe(false);
      vi.mocked(apiDownload).mockResolvedValueOnce({
        fileName: '', contentType: 'text/html', blob: { text: async () => '<p>预览</p>' } as Blob,
      });
      expect(await readQuickCreationPlayer('run', parent.signal)).toBe('<p>预览</p>');
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('预览和导出读取失败时提供重试提示，不暴露原始网络错误', async () => {
    vi.mocked(apiDownload).mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(readQuickCreationPlayer('run')).rejects.toThrow('请检查网络后重试');
    await expect(readQuickCreationExport('run', 'mp4', new AbortController().signal)).rejects.toThrow('请检查网络后重试');
  });

  it('托管影片持续准备超过 65 秒后自行就绪，COS 读取仍有完整时间', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      vi.stubGlobal('FileReader', class {
        result = 'data:audio/mp4;base64,YWI=';
        onload?: () => void;
        readAsDataURL() { this.onload?.(); }
      });
      const remote = vi.fn((url: string, init: RequestInit) => new Promise((resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        setTimeout(() => resolve(serve(url)), 40_000);
      }));
      vi.stubGlobal('fetch', remote);
      const start = Date.now();
      const request = vi.fn(async () => ok({ html: '', directFilm:
        Date.now() - start >= 178_000 ? grant : { state: 'preparing' } as const }));
      const result = readHostedFilm(request, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(75_000);
      expect(remote).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(150_000);
      expect((await result).data?.html).toContain('YWI=');
      expect(remote).toHaveBeenCalledTimes(2);
      expect(request.mock.calls.length).toBeLessThan(50);
    } finally { vi.useRealTimers(); }
  });

  it('连续准备三分钟仍未就绪才提示重试，不推测原片状态，也不再轮询', async () => {
    vi.useFakeTimers();
    try {
      const preparing = ok({ html: '', directFilm: { state: 'preparing' } as const });
      const request = vi.fn().mockResolvedValue(preparing).mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 5000));
        return preparing;
      });
      const started = Date.now();
      const result = readHostedFilm(request).then(res => ({ res, elapsed: Date.now() - started }));
      await vi.advanceTimersByTimeAsync(190_000);
      const { res, elapsed } = await result;
      expect(res.error?.message).toContain('重新打开');
      expect(res.error?.message).not.toContain('原片');
      expect(elapsed).toBe(185_000);
      expect(request.mock.calls.length).toBeLessThan(50);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('等待期间分享权限被撤销后立即停止，不继续直连', async () => {
    vi.useFakeTimers();
    try {
      const remote = vi.fn();
      vi.stubGlobal('fetch', remote);
      const denied = fail('FORBIDDEN', '分享已撤销');
      const request = vi.fn().mockResolvedValueOnce(ok({ html: '', directFilm: { state: 'preparing' } }))
        .mockResolvedValue(denied);
      const read = readHostedFilm(request, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(190_000);
      expect(await read).toEqual(denied);
      expect(request).toHaveBeenCalledTimes(2);
      expect(remote).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('单次授权无响应仍在 65 秒终止，不把网络故障算成后台准备', async () => {
    vi.useFakeTimers();
    try {
      const parent = new AbortController();
      const request = vi.fn((signal?: AbortSignal) => new Promise<ReturnType<typeof fail>>((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason));
      }));
      const result = readHostedFilm(request, parent.signal);
      await vi.advanceTimersByTimeAsync(65_000);
      expect((await result).error?.message).toContain('请求影片超时');
      expect(parent.signal.aborted).toBe(false);
      expect(request).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('取消时中止正在进行的授权，关闭后不再重试', async () => {
    const parent = new AbortController();
    const stop = vi.fn();
    const result = readHostedFilm(signal => new Promise<ReturnType<typeof fail>>(resolve => {
      signal?.addEventListener('abort', () => { stop(); resolve(fail('NETWORK_ERROR', '网络失败')); });
    }), parent.signal);
    parent.abort();
    expect((await result).error?.message).toContain('已中止');
    expect(stop).toHaveBeenCalledOnce();
  });

  it('分享续签遇到断网或取消不会误报权限丢失', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403 }));
    const first = ok({ html: '', directFilm: grant });
    const offline = fail('NETWORK_ERROR', '网络已断开');
    const request = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(offline);
    expect(await readHostedFilm(request)).toEqual(offline);
    const controller = new AbortController();
    request.mockResolvedValueOnce(first).mockImplementationOnce(async () => {
      controller.abort();
      return offline;
    });
    const result = await readHostedFilm(request, controller.signal);
    expect(result.error?.message).toContain('已中止');
  });

  it('某一资源请求失去响应时终止两条直连，不让页面始终等待', async () => {
    vi.useFakeTimers();
    const aborted = vi.fn();
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => { aborted(); reject(new Error('abort')); });
    }));
    try {
      const result = expect(readDirectFilm(grant, vi.fn())).rejects.toThrow('响应超时');
      await vi.advanceTimersByTimeAsync(45_000);
      await result;
      expect(aborted).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('拒绝任意地址或未签名链接', () => {
    for (const url of [host + 'private', 'https://example.net/a?q-signature=1', audioUrl.replace('https:', 'http:')]) {
      expect(() => filmAddress(url)).toThrow('存储地址无效');
    }
  });

  it('离开时取消等待，不继续轮询或读取', async () => {
    const controller = new AbortController();
    const renew = vi.fn();
    const playing = readDirectFilm({ state: 'preparing' }, renew, controller.signal);
    controller.abort();
    await expect(playing).rejects.toMatchObject({ name: 'AbortError' });
    expect(renew).not.toHaveBeenCalled();
  });

  it('浏览器导出仅取一次播放包，选用导出容器对应的音轨', async () => {
    vi.stubGlobal('fetch', vi.fn(serve));
    vi.mocked(apiDownload).mockResolvedValueOnce({
      contentType: 'application/vnd.map.film+json; charset=utf-8', fileName: '', headers: new Headers(),
      blob: { text: async () => JSON.stringify({ ...grant, codec: 'opus' }) } as Blob,
    });
    const { signal } = new AbortController();
    const result = await readQuickCreationExport('run', 'webm', signal);
    expect(apiDownload).toHaveBeenCalledTimes(1);
    expect(apiDownload).toHaveBeenCalledWith(expect.stringContaining('filmAudio=opus'), expect.any(String), false, false, expect.any(AbortSignal));
    expect(result.bundle).toMatchObject({ opus: 'YWI=', aac: '' });
    expect(result.html).not.toContain('</script>$');
  });

  it('本地存储保留已处理的失败原因，屏蔽未知错误和未就绪的下载', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.mocked(apiRequest).mockResolvedValue(ok({ url: null }));
    vi.mocked(apiDownload).mockRejectedValueOnce(new ApiDownloadError('没有权限下载影片。', 'FORBIDDEN', 403))
      .mockResolvedValueOnce({ contentType: 'application/json', fileName: '', blob: new Blob(['{}']) })
      .mockRejectedValueOnce(new Error('secret'));
    for (const reason of ['没有权限', '还没就绪', '下载未完成']) {
      const error = await downloadCloudFilmExport('run', '月报').catch((e: Error) => e);
      expect(error).toBeInstanceOf(FilmDeliveryError);
      expect(String(error)).toContain(reason);
    }
    expect(click).not.toHaveBeenCalled();
  });

  it('下载点击时才重新取签名，拒绝鉴权时不走二次代理', async () => {
    const mp4 = host + 'film.mp4?q-signature=example';
    vi.mocked(apiRequest).mockResolvedValueOnce(ok({ url: mp4 })).mockResolvedValueOnce(fail('INVALID_FORMAT', '拒绝'));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.href).toBe(mp4);
      expect(this.referrerPolicy).toBe('no-referrer');
    });
    await downloadCloudFilmExport('run', '月报');
    await expect(downloadCloudFilmExport('run', '月报')).rejects.toThrow();
    expect(click).toHaveBeenCalledTimes(1);
    expect(apiDownload).not.toHaveBeenCalled();
    expect(apiRequest).toHaveBeenCalledTimes(2);
  });
});

describe('在页面中直接下载已导出的 MP4', () => {
  // Node 24 的 Response 使用全局 Blob，jsdom 的 Blob 切片缺少浏览器的 text()。
  beforeEach(() => { vi.stubGlobal('Blob', NodeBlob); });

  const url = host + 'movie.mp4?q-signature=short';
  const movie = '0000ftyp' + 'a'.repeat(24);
  const mp4 = (body: string, length = body.length, status = 200) => new Response(body, {
    status, headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(length) },
  });

  it('备用下载在授权通过后重新开始计时，首字节仍有完整的等待时间', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(apiRequest).mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 40_000));
        return ok({ url });
      });
      vi.stubGlobal('fetch', vi.fn(async () => {
        await new Promise(resolve => setTimeout(resolve, 20_000));
        return mp4(movie);
      }));
      const download = readCloudFilmFile('one', new AbortController().signal, vi.fn());
      const check = expect(download).resolves.toMatchObject({ size: 32 });
      await vi.advanceTimersByTimeAsync(60_000);
      await check;
    } finally { vi.useRealTimers(); }
  });

  it('仅直连指定对象，不带登录态与来源信息，完成后才提供文件', async () => {
    vi.mocked(apiRequest).mockResolvedValueOnce(ok({ url }));
    const direct = vi.fn(async (_url: string, _init: RequestInit) => mp4(movie));
    vi.stubGlobal('fetch', direct);
    const progress = vi.fn();
    const file = await readCloudFilmFile('one', new AbortController().signal, progress);
    expect(file.size).toBe(32);
    expect(direct.mock.calls[0][1].signal?.aborted).toBe(false);
    expect(progress).toHaveBeenLastCalledWith(100);
    expect(direct).toHaveBeenCalledWith(url, expect.objectContaining({
      credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
    }));
    expect(apiDownload).not.toHaveBeenCalled();
  });

  it('下载中断、分段内容、伪装文件或过期签名都不保存，也不走应用代理', async () => {
    const direct = vi.fn().mockResolvedValueOnce(mp4(movie, 40)).mockResolvedValueOnce(mp4(movie, 32, 206))
      .mockResolvedValueOnce(mp4('a'.repeat(32))).mockResolvedValueOnce(mp4('', 0, 403));
    vi.stubGlobal('fetch', direct);
    for (const failure of ['不完整', '不完整', '不完整', '已失效']) {
      vi.mocked(apiRequest).mockResolvedValueOnce(ok({ url }));
      await expect(readCloudFilmFile('one', new AbortController().signal, vi.fn())).rejects.toThrow(failure);
    }
    expect(apiRequest).toHaveBeenCalledTimes(4);
    expect(apiDownload).not.toHaveBeenCalled();
  });

  it('没有权限、错误地址和已经取消的操作均不读取文件', async () => {
    vi.mocked(apiRequest).mockResolvedValueOnce(fail('DENIED', '拒绝')).mockResolvedValueOnce(ok({ url: 'https://bad.invalid' }));
    const direct = vi.fn();
    vi.stubGlobal('fetch', direct);
    const controller = new AbortController();
    await expect(readCloudFilmFile('one', controller.signal, vi.fn())).rejects.toThrow('授权');
    await expect(readCloudFilmFile('one', controller.signal, vi.fn())).rejects.toThrow('地址无效');
    controller.abort();
    await expect(readCloudFilmFile('one', controller.signal, vi.fn())).rejects.toThrow();
    expect(direct).not.toHaveBeenCalled();
    expect(apiDownload).not.toHaveBeenCalled();
  });
});
