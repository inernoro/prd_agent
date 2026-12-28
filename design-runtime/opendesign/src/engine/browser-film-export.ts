import { execFile, fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium, type Page } from 'playwright-core';
import { resolveBrowserExecutablePath } from '../quality/browser-runner.js';
import { canContinueParallelFrames, prepareFrameSources, sendFrameSequence, type FrameSource } from './film-frame-sequence.js';
import { createFrameTransport, ivfFrame } from './film-frame-transport.js';

const exec = promisify(execFile);
const fps = 24;
const MiB = 1024 * 1024;
// The 80 MiB wire workspace package wraps the playback bundle in Base64.
// Decoded playback JSON is under 60 MiB. The export also sends AAC separately.
const MaxPlaybackHtmlBytes = 64 * MiB;
export const MAX_BROWSER_FILM_COVER_REQUEST_BYTES = MaxPlaybackHtmlBytes + 2 * MiB;
const MaxExportAacChars = 16 * MiB;
export const MAX_BROWSER_FILM_EXPORT_REQUEST_BYTES = MaxPlaybackHtmlBytes + MaxExportAacChars + 2 * MiB;
export interface BrowserFilmExportRequest {
  html: string;
  aac: string;
  durationSec: number;
}
interface BrowserFilmCoverRequest { html: string; coverTimes: number[] }
export interface ExportIsolation { uid: number; gid: number; home: string }

type ExportStage = 'initialize' | 'renderer_ready' | 'capture_frame' | 'encode_frame' | 'finish_encoder' | 'verify_tracks' | 'worker_stopped';
type ExportResult = { ok: true } | { ok: false; frame?: number; stage?: ExportStage };

export class BrowserFilmExportFailure extends Error {
  constructor(readonly stage: ExportStage, readonly frame?: number) {
    super('云端无法完成视频渲染');
  }
}

export function parseBrowserFilmCover(value: unknown): BrowserFilmCoverRequest {
  const request = value as Partial<BrowserFilmCoverRequest> | null;
  if (request == null || typeof request.html !== 'string' || !request.html.startsWith('<!doctype html>')
      || Buffer.byteLength(request.html) > MaxPlaybackHtmlBytes || !Array.isArray(request.coverTimes)
      || request.coverTimes.length < 1 || request.coverTimes.length > 6
      || request.coverTimes.some(time => !Number.isFinite(time) || time < 0 || time > 690)) {
    throw new Error('Browser film cover input is invalid');
  }
  return { html: request.html, coverTimes: request.coverTimes };
}

export function parseBrowserFilmExport(value: unknown): BrowserFilmExportRequest {
  const request = value as Partial<BrowserFilmExportRequest> | null;
  if (request == null || typeof request.html !== 'string' || !request.html.startsWith('<!doctype html>')
      || Buffer.byteLength(request.html) > MaxPlaybackHtmlBytes || typeof request.aac !== 'string' || request.aac.length > MaxExportAacChars
      || !/^[A-Za-z0-9+/=]+$/.test(request.aac) || typeof request.durationSec !== 'number'
      || !Number.isFinite(request.durationSec) || request.durationSec <= 0 || request.durationSec > 690) {
    throw new Error('Browser film export input is invalid');
  }
  return { html: request.html, aac: request.aac, durationSec: request.durationSec };
}

export async function runBrowserFilmExport(job: BrowserFilmExportRequest | BrowserFilmCoverRequest, work: string, isolation: ExportIsolation, signal: AbortSignal) {
  signal.throwIfAborted();
  if (process.getuid?.() === 0) fs.chownSync(work, isolation.uid, isolation.gid);
  const browserWorker = fork(new URL('./browser-film-export.js', import.meta.url), [], {
    detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { PATH: process.env.PATH ?? '', HOME: isolation.home, MAP_FILM_EXPORT: '1',
      ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}),
      ...(process.env.DESIGN_RUNTIME_BROWSER_EXECUTABLE_PATH
        ? { DESIGN_RUNTIME_BROWSER_EXECUTABLE_PATH: process.env.DESIGN_RUNTIME_BROWSER_EXECUTABLE_PATH } : {}) },
    ...(process.getuid?.() === 0 ? { uid: isolation.uid, gid: isolation.gid } : {}),
  });
  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    // 浏览器被系统回收或编码器无响应时，父进程及时释放整组工作进程。
    let lastFrame: number | undefined;
    const stopped = () => finish(new BrowserFilmExportFailure('worker_stopped', lastFrame));
    let watchdog = setTimeout(stopped, 60_000);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      signal.removeEventListener('abort', abort);
      if (browserWorker.connected) browserWorker.disconnect();
      if (browserWorker.pid) {
        try { process.kill(-browserWorker.pid, 'SIGKILL'); } catch { /* already closed */ }
      }
      if (error) reject(error);
      else resolve(path.join(work, 'coverTimes' in job ? 'cover.webp' : 'film.mp4'));
    };
    const abort = () => finish(new DOMException('Film export cancelled', 'AbortError'));
    signal.addEventListener('abort', abort, { once: true });
    browserWorker.once('error', error => finish(error));
    browserWorker.once('exit', () => finish(new BrowserFilmExportFailure('worker_stopped')));
    browserWorker.on('message', (message: unknown) => {
      // 最后一次写帧之后仍需编码器刷盘和移动 MP4 索引。单独限时，不能靠心跳无限续期。
      if (message === 'finish_encoder' || message === 'verify_tracks') {
        clearTimeout(watchdog);
        watchdog = setTimeout(stopped, message === 'finish_encoder' ? 180_000 : 60_000);
        return;
      }
      if (typeof message === 'number') {
        lastFrame = message;
        watchdog.refresh();
        return;
      }
      const result = message as ExportResult;
      finish(result.ok ? undefined : new BrowserFilmExportFailure(result.stage ?? 'initialize', result.frame));
    });
    if (signal.aborted) abort();
    else browserWorker.send({ job, work });
  });
}

// Chromium 158 在 about:blank 上直接 setContent 后加载 sandbox srcdoc 会终止浏览器。
// 先提交一个完全由 Playwright 本地响应的父文档，其余请求仍由 context 全部拦截。
async function openFrameHost(page: Page, width: number, height: number) {
  const url = 'https://frame.map.invalid/';
  // 画面模块可以等待动画帧。让沙箱在视口内参与布局，避免 Chromium 挂起取帧和封面绘制。
  const body = `<!doctype html><iframe sandbox="allow-scripts" inert tabindex="-1" aria-hidden="true"
    style="position:fixed;left:0;top:0;width:8px;height:8px;border:0;opacity:0;pointer-events:none"></iframe>
    <canvas width="${width}" height="${height}"></canvas>`;
  await page.route(url, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body }), { times: 1 });
  await page.goto(url);
}

async function renderCover(job: BrowserFilmCoverRequest, work: string) {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutablePath(),
    args: ['--disable-dev-shm-usage', '--disable-background-networking'] });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', route => route.abort());
    const page = await context.newPage();
    await openFrameHost(page, 480, 270);
    const cover = await page.evaluate(async ({ html, times }) => {
      const iframe = document.querySelector('iframe')!;
      const canvas = document.querySelector('canvas')!;
      const context = canvas.getContext('2d', { willReadFrequently: true })!;
      type FrameMessage = { type?: string; id?: string; bitmap?: ImageBitmap };
      const waitFor = (accept: (data: FrameMessage | undefined) => boolean, start: () => void) => new Promise<ImageBitmap | undefined>((resolve, reject) => {
        const cleanup = () => { clearTimeout(timeout); removeEventListener('message', receive); };
        const timeout = setTimeout(() => { cleanup(); reject(new Error('Cover frame timed out')); }, 4_000);
        const receive = (event: MessageEvent<FrameMessage>) => {
          if (event.source !== iframe.contentWindow || !accept(event.data)) return;
          cleanup(); resolve(event.data.bitmap);
        };
        addEventListener('message', receive); start();
      });
      await waitFor(data => data?.type === 'map-film-ready', () => { iframe.srcdoc = html; });
      let best = { score: 0, data: '' };
      for (const [index, time] of times.entries()) {
        const id = String(index);
        const bitmap = await waitFor(data => data?.id === id,
          () => iframe.contentWindow!.postMessage({ type: 'map-film-frame', id, time }, '*')).catch(() => undefined);
        if (!(bitmap instanceof ImageBitmap)) continue;
        const portrait = bitmap.height > bitmap.width;
        canvas.width = portrait ? 270 : 480;
        canvas.height = portrait ? 480 : 270;
        context.fillStyle = '#131416'; context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height); bitmap.close();
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        let score = 0;
        for (let y = 8; y < canvas.height - 8; y += 4) {
          for (let x = 8; x < canvas.width - 8; x += 4) {
            const a = (y * canvas.width + x) * 4;
            const b = a + 8;
            const contrast = Math.abs(data[a] - data[b]) + Math.abs(data[a + 1] - data[b + 1]) + Math.abs(data[a + 2] - data[b + 2]);
            score += Math.max(0, Math.min(120, contrast) - 30);
          }
        }
        if (score > best.score) best = { score, data: canvas.toDataURL('image/webp', .8).split(',')[1] };
        if (time === 0 && best.score > 0) break;
      }
      return best.data;
    }, { html: job.html, times: job.coverTimes });
    const bytes = Buffer.from(cover, 'base64');
    if (bytes.length < 24 || bytes.length > 96 * 1024 || bytes.toString('ascii', 8, 12) !== 'WEBP') throw Error('Browser film cover is empty or invalid');
    fs.writeFileSync(path.join(work, 'cover.webp'), bytes, { flag: 'wx' });
    return { ok: true };
  } finally { await browser.close(); }
}

async function createFrameSource(page: Page, html: string, count: number): Promise<FrameSource & { useVideo: boolean }> {
  await openFrameHost(page, 1920, 1080);
  const transport = await page.evaluateHandle(createFrameTransport, fps);
  const useVideo = await transport.evaluate(encode => encode !== null);
  await page.evaluate(html => new Promise<void>((resolve, reject) => {
    const iframe = document.querySelector('iframe')!;
    const timeout = setTimeout(() => { removeEventListener('message', ready); reject(new Error('Playback renderer unavailable')); }, 15_000);
    const ready = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow || event.data?.type !== 'map-film-ready') return;
      clearTimeout(timeout); removeEventListener('message', ready); resolve();
    };
    addEventListener('message', ready);
    iframe.srcdoc = html;
  }), html);
  return {
    useVideo,
    close: () => page.close(),
    async capture(frame, independent) {
      const packet = await page.evaluate(({ time, id, index, independent, encode }) => new Promise<{ data: string; width: number; height: number }>((resolve, reject) => {
        const iframe = document.querySelector('iframe')!;
        const canvas = document.querySelector('canvas')!;
        const context = canvas.getContext('2d')!;
        const cleanup = () => { clearTimeout(timeout); removeEventListener('message', receive); };
        const timeout = setTimeout(() => { cleanup(); reject(new Error('Playback frame timed out')); }, 15_000);
        const receive = (event: MessageEvent) => {
          if (event.source !== iframe.contentWindow || event.data?.id !== id) return;
          cleanup();
          const bitmap = event.data.bitmap;
          if (event.data.type !== 'map-film-bitmap' || !(bitmap instanceof ImageBitmap)) { reject(new Error('Invalid frame')); return; }
          try {
            if (!bitmap.width || !bitmap.height || bitmap.width > 1920 || bitmap.height > 1920) throw Error('Invalid frame size');
            if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
              canvas.width = bitmap.width;
              canvas.height = bitmap.height;
            }
            context.drawImage(bitmap, 0, 0);
            const cue: string = typeof event.data.caption === 'string' ? event.data.caption : '';
            context.font = '36px sans-serif'; context.textAlign = 'center'; context.textBaseline = 'middle';
            for (const [index, line] of cue.split('\n').filter(Boolean).entries()) {
              const y = canvas.height * .91 + index * 40;
              const width = Math.min(canvas.width * .8, context.measureText(line).width) + 34;
              context.fillStyle = '#171819e6'; context.fillRect((canvas.width - width) / 2, y - 22, width, 44);
              context.fillStyle = '#fff'; context.fillText(line, canvas.width / 2, y, canvas.width * .8);
            }
            const { width, height } = canvas;
            if (encode) encode(canvas, index, independent).then(data => resolve({ data, width, height }), reject);
            else resolve({ data: canvas.toDataURL('image/png').split(',')[1], width, height });
          } catch (error) {
            reject(error);
          } finally { bitmap.close(); }
        };
        addEventListener('message', receive);
        iframe.contentWindow!.postMessage({ type: 'map-film-frame', id, time }, '*');
      }), { time: frame / fps, id: randomUUID(), index: frame, independent, encode: transport });
      const bytes = Buffer.from(packet.data, 'base64');
      return useVideo ? ivfFrame(bytes, frame, packet.width, packet.height, fps, count) : bytes;
    },
  };
}

async function renderInIsolatedWorker(job: BrowserFilmExportRequest, work: string): Promise<ExportResult> {
  const audio = Buffer.from(job.aac, 'base64');
  if (audio.toString('ascii', 4, 8) !== 'ftyp') throw new Error('Invalid film audio');
  const audioPath = path.join(work, 'voice.m4a');
  fs.writeFileSync(audioPath, audio, { flag: 'wx' });
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutablePath(),
    args: ['--disable-dev-shm-usage', '--disable-background-networking'] });
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1920, height: 1080 } });
  await context.route('**/*', route => route.abort());
  const page = await context.newPage();
  const output = path.join(work, 'film.mp4');
  const openEncoder = (useVideo: boolean) => spawn('ffmpeg', ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe',
    '-threads', '2', ...(useVideo ? ['-f', 'ivf'] : ['-f', 'image2pipe', '-framerate', String(fps), '-vcodec', 'png']),
    '-i', 'pipe:0', '-i', audioPath,
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
    '-pix_fmt', 'yuv420p', '-threads', '2', '-c:a', 'copy', '-movflags', '+faststart', '-t', String(job.durationSec), output],
    { stdio: ['pipe', 'ignore', 'ignore'] });
  let child: ReturnType<typeof openEncoder> | undefined;
  let frame = 0;
  let stage: ExportStage = 'renderer_ready';
  try {
    const count = Math.ceil(job.durationSec * fps);
    const primary = await createFrameSource(page, job.html, count);
    // Host free memory can exceed this container's limit on older runtimes.
    const available = () => process.availableMemory?.() ?? 0;
    const openExtra = async () => {
      const extra = await context.newPage().catch(() => null);
      if (!extra) return null;
      const source = await createFrameSource(extra, job.html, count).catch(() => null);
      if (!source?.useVideo) {
        await extra.close().catch(() => {});
        return null;
      }
      return source;
    };
    const sources = primary.useVideo && count >= fps
      ? await prepareFrameSources(primary, availableParallelism(), available, Buffer.byteLength(job.html), openExtra)
      : [primary];
    const ffmpeg = child = openEncoder(primary.useVideo);
    const encoderDone = once(ffmpeg, 'exit');
    ffmpeg.stdin.on('error', () => { /* encoderDone reports the cause */ });
    await sendFrameSequence(sources, count, async (index, input) => {
      frame = index;
      stage = 'encode_frame';
      await new Promise<void>((resolve, reject) => ffmpeg.stdin.write(input, error => error ? reject(error) : resolve()));
    }, index => {
      frame = index;
      stage = 'capture_frame';
      process.send?.(index);
    }, () => canContinueParallelFrames(available()));
    stage = 'finish_encoder';
    process.send?.(stage);
    ffmpeg.stdin.end();
    const [exit] = await encoderDone;
    if (exit !== 0) throw new Error('FFmpeg could not finish the video');
    stage = 'verify_tracks';
    process.send?.(stage);
    const probe = await exec('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_entries',
      'stream=codec_type,codec_name,duration', '-of', 'json', output], { timeout: 8_000, maxBuffer: 16_384 });
    verifyTracks(probe.stdout, job.durationSec);
    return { ok: true };
  } catch {
    return { ok: false, frame, stage };
  } finally {
    child?.kill('SIGKILL');
    await browser.close();
  }
}

export function verifyTracks(probe: string, duration: number) {
  const { streams } = JSON.parse(probe) as { streams: { codec_type: string; codec_name: string; duration: string }[] };
  const valid = (type: string, codec: string) => streams.some(s => s.codec_type === type && s.codec_name === codec
    && Number.isFinite(Number(s.duration)) && Math.abs(Number(s.duration) - duration) <= 0.15);
  if (!valid('video', 'h264') || !valid('audio', 'aac')) throw new Error('Export track duration or format is invalid');
}

if (process.env.MAP_FILM_EXPORT === '1') {
  process.once('disconnect', () => process.exit(1));
  process.once('message', async (value: { job: BrowserFilmExportRequest | BrowserFilmCoverRequest; work: string }) => {
    const result = await ('coverTimes' in value.job ? renderCover(value.job, value.work)
      : renderInIsolatedWorker(value.job, value.work)).catch(() => ({ ok: false }));
    process.send?.(result);
  });
}
