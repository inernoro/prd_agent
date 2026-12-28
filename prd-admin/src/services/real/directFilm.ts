import type { QcPlayBundle } from '@/pages/quick-creation-agent/types';
import { fail, ok, type ApiResponse } from '@/types/api';

// 与沙箱内的音轨选择一致。无法判断时保留旧协议，只有影片预览主动请求单轨。
export function preferredFilmAudio() {
  if (typeof document === 'undefined') return undefined;
  const audio = document.createElement('audio');
  if (audio.canPlayType('audio/mp4; codecs="mp4a.40.2"')) return 'aac';
  return audio.canPlayType('audio/webm; codecs="opus"') ? 'opus' : undefined;
}

export type FilmGrant =
  | { state: 'preparing' | 'failed' | 'busy' }
  | { state: 'ready'; codec: 'aac' | 'opus'; scenesUrl: string; audioUrl: string; posterUrl?: string | null; shell: string };

export class FilmDeliveryError extends Error {}
class ExpiredGrant extends Error {}
class GrantRejected extends Error {
  constructor(readonly response: Extract<ApiResponse<never>, { success: false }>) { super(); }
}

const TRANSFER_MS = 45_000;
const POLL_MS = 1_500;
// 单次授权无响应、后台准备播放副本、从 COS 取片是三个独立阶段。
const GRANT_TIMEOUT_MS = 65_000;
const PREPARATION_MS = 3 * 60_000; // 快速创作和托管共用 QuickCreationFilmDelivery 的准备窗口。

// 绝不向对象存储转发 MAP 的会话、来源或业务请求头。地址不写浏览器存储，也不传给分幕脚本。
export function filmAddress(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/^[a-z0-9-]+\.cos\.[a-z0-9-]+\.myqcloud\.com$/.test(url.hostname) || !url.searchParams.has('q-signature')) {
    throw new FilmDeliveryError('视频存储地址无效，请重新打开影片。');
  }
  return url.href;
}

async function part(url: string, signal?: AbortSignal) {
  const response = await fetch(filmAddress(url), {
    signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error',
  });
  if (response.status === 403) throw new ExpiredGrant();
  if (!response.ok) throw new FilmDeliveryError('暂时无法从存储服务读取影片，请稍后重新打开。');
  return response;
}

function base64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new FilmDeliveryError('配音读取失败，请重新打开影片。'));
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(blob);
  });
}

// 在父页面拉取私有封面。沙箱只接收图像，不获得 COS 地址；封面失败不影响影片。
async function posterPart(url: string | null | undefined, signal: AbortSignal) {
  if (!url) return '';
  try {
    const response = await part(url, signal);
    const size = Number(response.headers.get('content-length'));
    if (response.headers.get('content-type') !== 'image/webp' || !(size >= 24 && size <= 96 * 1024)) return '';
    const image = await response.blob();
    return image.size === size ? await base64(image) : '';
  } catch { return ''; }
}

async function ready(grant: Extract<FilmGrant, { state: 'ready' }>, signal: AbortSignal | undefined, timeout: number) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timer = setTimeout(stop, timeout);
  signal?.addEventListener('abort', stop, { once: true });
  // 封面与必需资源同时请求，只在画面、音轨齐备后开始限制额外等待时间。
  const posterRequest = posterPart(grant.posterUrl, controller.signal);
  const [frames, audio, poster] = await Promise.all([
    part(grant.scenesUrl, controller.signal).then(res => res.json() as Promise<QcPlayBundle>),
    part(grant.audioUrl, controller.signal).then(res => res.blob()).then(base64),
  ]).then(async ([frames, audio]) => {
    const grace = setTimeout(stop, 1000);
    try { return [frames, audio, await posterRequest] as const; }
    finally { clearTimeout(grace); }
  }).catch(error => {
    signal?.throwIfAborted();
    if (controller.signal.aborted) throw new FilmDeliveryError('存储服务响应超时，请稍后重新打开影片。');
    if (error instanceof ExpiredGrant || error instanceof FilmDeliveryError) throw error;
    throw new FilmDeliveryError('无法直连视频存储，请检查网络后重新打开。');
  }).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    stop();
  });
  signal?.throwIfAborted();
  if (frames.version !== 1 || !frames.scenes?.length || !audio || !grant.shell.includes('__MAP_FILM_DATA__')) {
    throw new FilmDeliveryError('播放资料不完整，请稍后重新打开。');
  }
  const bundle = { ...frames, aac: '', opus: '', [grant.codec]: audio };
  const payload = JSON.stringify(bundle).replace(/</g, '\\u003c');
  const html = grant.shell.replace('src="data:image/webp;base64,__MAP_FILM_POSTER__"',
    () => poster ? 'src="data:image/webp;base64,' + poster + '"' : 'hidden')
    .replace('__MAP_FILM_DATA__', () => payload);
  return { html, bundle };
}

function wait(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function readDirectFilm(
  grant: FilmGrant, renew: () => Promise<FilmGrant>, signal?: AbortSignal, hosted = false,
) {
  const prepareUntil = Date.now() + PREPARATION_MS;
  let refreshed = false;
  let polls = 0;
  for (;;) {
    signal?.throwIfAborted();
    if (grant.state === 'failed') throw new FilmDeliveryError('未能准备好播放文件，请稍后重新打开。');
    if (grant.state === 'busy') throw new FilmDeliveryError('正在准备其他影片，请稍后重新打开。');
    if (grant.state === 'ready') {
      try { return await ready(grant, signal, TRANSFER_MS); }
      catch (error) {
        if (!(error instanceof ExpiredGrant)) throw error;
        if (refreshed) throw new FilmDeliveryError('影片链接已失效，请重新打开并确认访问权限。');
        refreshed = true;
      }
    } else {
      // 只对 preparing 轮询。快速创作在原先的一分钟后降低频率，给后台完整的准备时间。
      if (grant.state !== 'preparing') throw new FilmDeliveryError('播放资料不完整，请重新打开影片。');
      const remaining = prepareUntil - Date.now();
      if (remaining <= 0) {
        throw new FilmDeliveryError('等待影片就绪超时，请重新打开查看最新进度。');
      }
      const delay = polls >= (hosted ? 6 : 40) ? 5_000 : POLL_MS;
      polls++;
      await wait(Math.min(delay, remaining), signal);
    }
    signal?.throwIfAborted();
    grant = await renew();
  }
}

function hostedFrame(html: string) {
  // 只嵌入当前版本的受限播放器，沿用外层页面和影片各自的沙箱。
  const src = html.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body,iframe{margin:0;width:100%;height:100%;border:0}</style></head>'
    + '<body><iframe title="影片" sandbox="allow-scripts" allow="autoplay *" srcdoc="' + src + '" allowfullscreen></iframe></body></html>';
}

// 只取消本次请求。重试、切换作品和用户取消均沿用外层信号，不能把超时当作主动取消。
export async function withFilmRequestTimeout<T>(request: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const stop = () => controller.abort(signal?.reason);
  const timer = setTimeout(() => controller.abort(new FilmDeliveryError('请求影片超时，请检查网络后重试。')), GRANT_TIMEOUT_MS);
  signal?.addEventListener('abort', stop, { once: true });
  // 即使请求仍在等待会话刷新、尚未进入 fetch，界面也能及时退出等待。
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
  });
  try {
    return await Promise.race([request(controller.signal), aborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

async function requestFilmGrant<T>(request: (signal?: AbortSignal) => Promise<ApiResponse<T>>, signal?: AbortSignal) {
  if (!signal) return request();
  try {
    return await withFilmRequestTimeout(request, signal);
  } catch (error) {
    if (signal.aborted) return fail('INVALID_FORMAT', '影片加载已中止，请重新打开。');
    if (error instanceof FilmDeliveryError) return fail('INVALID_FORMAT', error.message);
    throw error;
  }
}

export async function readHostedFilm<T extends { html: string }>(
  request: (signal?: AbortSignal) => Promise<ApiResponse<T & { directFilm?: FilmGrant }>>, signal?: AbortSignal,
): Promise<ApiResponse<T>> {
  const response = await requestFilmGrant(request, signal);
  if (!response.success || !response.data.directFilm) return response;
  try {
    const value = await readDirectFilm(response.data.directFilm, async () => {
      const retry = await requestFilmGrant(request, signal);
      signal?.throwIfAborted();
      if (!retry.success) throw new GrantRejected(retry);
      if (!retry.data.directFilm) throw new FilmDeliveryError('影片已更新，请重新打开。');
      return retry.data.directFilm;
    }, signal, true);
    return ok({ ...response.data, directFilm: undefined, html: hostedFrame(value.html) });
  } catch (error) {
    if (signal?.aborted) return fail('INVALID_FORMAT', '影片加载已中止，请重新打开。');
    if (error instanceof GrantRejected) return error.response;
    return fail('INVALID_FORMAT', error instanceof FilmDeliveryError ? error.message : '无法直连视频存储，请检查网络后重新打开。');
  }
}
