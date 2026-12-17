// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ok, fail } from '@/types/api';
import { apiDownload, apiRequest } from './apiClient';
import { filmAddress, readDirectFilm, readHostedFilm, type FilmGrant } from './directFilm';
import { downloadCloudFilmExport, readQuickCreationExport } from './quickCreation';

vi.mock('./apiClient', () => ({ apiDownload: vi.fn(), apiRequest: vi.fn(), resolveApiUrl: vi.fn() }));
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

  it('最后一次准备轮询拿到的签名仍可用，若已过期还能续签一次', async () => {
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

  it('托管冷片给下载留出时间，首次鉴权和轮询都计时', async () => {
    vi.useFakeTimers();
    try {
      const preparing = ok({ html: '', directFilm: { state: 'preparing' } as const });
      const request = vi.fn().mockResolvedValue(preparing).mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 5000));
        return preparing;
      });
      const started = Date.now();
      const result = readHostedFilm(request).then(res => ({ res, elapsed: Date.now() - started }));
      await vi.advanceTimersByTimeAsync(65_000);
      const { res, elapsed } = await result;
      expect(res.error?.message).toContain('仍在后台准备');
      expect(elapsed + 45_000).toBeLessThan(65_000);
      expect(request.mock.calls.length).toBeGreaterThan(1);
    } finally { vi.useRealTimers(); }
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
    const result = await readQuickCreationExport('run', 'webm', new AbortController().signal);
    expect(apiDownload).toHaveBeenCalledTimes(1);
    expect(apiDownload).toHaveBeenCalledWith(expect.stringContaining('filmAudio=opus'), expect.any(String));
    expect(result.bundle).toMatchObject({ opus: 'YWI=', aac: '' });
    expect(result.html).not.toContain('</script>$');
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
