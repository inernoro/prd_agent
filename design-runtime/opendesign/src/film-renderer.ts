import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { BrowserFilmExportFailure, parseBrowserFilmCover, parseBrowserFilmExport, runBrowserFilmExport,
  type ExportIsolation } from './engine/browser-film-export.js';

// 复用本地取帧器。子进程只接收画面和音轨，不获得授权地址、配对信息或对象存储权限。
export function renderInput(shell: string, bundle: Buffer, coverTimes: number[] | null, audio?: string) {
  const marker = '__MAP_FILM_DATA__';
  if (typeof shell !== 'string' || shell.split(marker).length !== 2) throw new Error('Invalid player');
  const { aac, opus: _opus, ...frames } = JSON.parse(bundle.toString('utf8'));
  const html = shell.replace(marker, () => JSON.stringify(frames).replaceAll('<', '\\u003c'));
  return coverTimes ? parseBrowserFilmCover({ html, coverTimes })
    : parseBrowserFilmExport({ html, aac: audio ?? aac, durationSec: frames.durationSec });
}

const MiB = 1024 * 1024;
type Write = { url: string; headers: Record<string, string> };
type Order = { shell: string; coverScene: number | null; selectedScene: number | null;
  scenes: string; audio: string | null; poster: string | null };

function cosAddress(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      !/^[a-z0-9-]+\.cos\.[a-z0-9-]+\.myqcloud\.com$/.test(url.hostname) ||
      !/\/web-hosting\/(film-playback|film-covers|film-probes|video)\//.test(url.pathname) ||
      !url.searchParams.get('q-signature')) throw Error('Invalid storage grant');
  return url;
}

// 只记录有界证据，不输出地址、授权头、用户数据或上游原始异常。
async function transfer(url: string, method: 'GET' | 'PUT', signal: AbortSignal, headers?: Record<string,string>, body?: Blob) {
  let response: Response;
  try {
    response = await fetch(cosAddress(url), { method, headers, body, signal, redirect: 'error', credentials: 'omit' });
  } catch {
    console.warn('[film-render] COS', method, signal.aborted ? 'interrupted' : 'no_response');
    throw Error('Storage unavailable');
  }
  const requestId = response.headers.get('x-cos-request-id')?.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 80);
  console.log('[film-render] COS', method, response.status, requestId, response.headers.get('content-length'));
  if (response.status !== 200) {
    await response.body?.cancel();
    throw Error('Storage refused request');
  }
  return response;
}

export async function readObject(url: string, max: number, type: string, signal: AbortSignal) {
  const response = await transfer(url, 'GET', signal);
  const size = Number(response.headers.get('content-length'));
  if (!Number.isSafeInteger(size) || size <= 0 || size > max || !response.body ||
      response.headers.get('content-type')?.split(';')[0] !== type) {
    await response.body?.cancel();
    throw Error('Unexpected storage object');
  }
  const data = Buffer.allocUnsafe(size);
  let pos = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > size - pos) throw Error('Invalid length');
      data.set(value, pos);
      pos += value.length;
    }
    if (pos !== size) throw Error('Incomplete storage object');
    return data;
  } finally { await reader.cancel().catch(() => {}); }
}

export async function putObject(write: Write, blob: Blob, sha: string, md5: string, signal: AbortSignal) {
  // 不透传任意请求头。上传授权仅在摘要、长度及权限与本地文件完全一致时使用。
  const headers = {
    'content-length': String(blob.size), 'content-type': blob.type, 'content-md5': Buffer.from(md5, 'hex').toString('base64'),
    'x-cos-acl': 'private', 'x-cos-forbid-overwrite': 'true', 'x-cos-meta-sha256': sha,
  };
  if (Object.entries(headers).some(([k,v]) => write.headers[k] !== v)) throw Error('Mismatched upload');
  const response = await transfer(write.url, 'PUT', signal, headers, blob);
  await response.body?.cancel();
  if (response.headers.get('etag')?.replaceAll('"', '').toLowerCase() !== md5) throw Error('Upload integrity check failed');
}

export function captureTimes(film: { scenes: { durationSec: number }[]; openingCover?: boolean }, index: number) {
  if (!Number.isSafeInteger(index) || index < 0 || index > film.scenes.length) throw Error('Invalid scene');
  if (index === 1 && film.openingCover) return [0];
  const times: number[] = !index && film.openingCover ? [0] : [];
  let start = 0;
  for (const [i, scene] of film.scenes.entries()) {
    const d = scene.durationSec;
    if (!Number.isFinite(d) || d <= 0) throw Error('Invalid duration');
    if (!index || index === i+1) {
      if (!i || index) times.push(start + d * .35);
      times.push(start + d * .62, start + d * .88);
    }
    if (index ? index === i+1 : i === 1) break;
    start += d;
  }
  return times;
}

async function probe(write: Write, read: string, nonce: Buffer, signal: AbortSignal) {
  const sample = createHash('sha256').update(nonce).digest();
  const hash = createHash('sha256').update(sample).digest('hex');
  const md5 = createHash('md5').update(sample).digest('hex');
  const type = 'application/octet-stream';
  await putObject(write, new Blob([new Uint8Array(sample)], { type }), hash, md5, signal);
  const saved = await readObject(read, sample.length, type, signal);
  if (!sample.equals(saved)) throw Error('Readback mismatch');
  return 'verified:' + hash;
}

export async function serveOne(url: string, key: string, isolation: ExportIsolation, stopping: AbortSignal) {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const controller = new AbortController();
  const cancel = () => { controller.abort(); socket.close(); };
  const handshake = setTimeout(cancel, 45_000);
  let work: Promise<void> | undefined;
  const disconnected = new Promise<void>(resolve => {
    socket.onclose = () => { controller.abort(); resolve(); };
    socket.onerror = () => { controller.abort(); resolve(); };
  });
  stopping.addEventListener('abort', cancel, { once: true });
  let state = 'nonce';
  let challenge: Buffer;
  let receiveWrite: ((write: Write) => void) | undefined;
  socket.onmessage = ({ data }) => {
    try {
      if (state === 'nonce' && data instanceof ArrayBuffer && data.byteLength === 32) {
        challenge = Buffer.from(data);
        socket.send(createHmac('sha256', key).update(challenge).digest());
        state = 'probe';
        return;
      }
      if (typeof data !== 'string' || data.length > 512 * 1024) return cancel();
      const message = JSON.parse(data);
      if (state === 'probe' && message.kind === 'probe') {
        state = 'verifying';
        void probe(message.write, message.read, challenge, controller.signal).then(result => {
          state = 'verified';
          socket.send(result);
        }).catch(cancel);
      } else if (state === 'verified' && message.kind === 'ready') {
        clearTimeout(handshake);
        state = 'idle';
        console.log('[film-render] ready cos');
      } else if (state === 'idle' && message.kind === 'render') {
        state = 'render';
        work = execute(message).catch(cancel);
      } else if (state === 'upload' && message.kind === 'write' && receiveWrite) {
        state = 'put';
        receiveWrite(message.write);
      } else cancel();
    } catch { cancel(); }
  };

  async function execute(order: Order) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'map-film-'));
    const cover = order.coverScene !== null;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(cover ? 40_000 : 45 * 60_000)]);
    const heartbeat = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send('{"kind":"progress"}');
    }, 12_000);
    let stage = 'read';
    try {
      const [scenes, audio] = await Promise.all([
        readObject(order.scenes, 64 * MiB, 'application/json', signal),
        cover ? null : readObject(order.audio!, 12 * MiB, 'audio/mp4', signal),
      ]);
      const frames = JSON.parse(scenes.toString('utf8'));
      if (frames.version !== 1 || !Array.isArray(frames.scenes) || !frames.scenes.length) throw Error('Invalid source');
      let shell = order.shell;
      if (!cover && order.selectedScene && order.selectedScene > 1) {
        // 老封面仅有内嵌图片时，按原选幕重取，不让主站传回图像。
        const image = order.poster ? await readObject(order.poster, 96 * 1024, 'image/webp', signal)
          : await fs.promises.readFile(await runBrowserFilmExport(
            renderInput(shell, scenes, captureTimes(frames, order.selectedScene)), dir, isolation, signal));
        shell = shell.replace('__MAP_FILM_POSTER__', image.toString('base64'));
      }
      stage = 'scene';
      const times = cover ? captureTimes(frames, order.coverScene!) : null;
      stage = 'worker_stopped';
      const job = renderInput(shell, scenes, times, audio?.toString('base64'));
      const output = await runBrowserFilmExport(job, dir, isolation, signal);
      const stat = fs.lstatSync(output);
      if (!stat.isFile() || stat.size < (cover ? 24 : 32) || stat.size > (cover ? 96 * 1024 : 384 * MiB)) throw Error('Invalid size');
      const hash = createHash('sha256'), md5 = createHash('md5');
      let checked = false;
      for await (const block of fs.createReadStream(output, { signal })) {
        if (!checked) {
          if (cover ? block.toString('ascii', 0, 4) !== 'RIFF' || block.toString('ascii', 8, 12) !== 'WEBP'
            : block.toString('ascii', 4, 8) !== 'ftyp') throw Error('Unexpected output');
          checked = true;
        }
        hash.update(block);
        md5.update(block);
      }
      stage = 'write';
      const digest = { sha256: hash.digest('hex'), md5: md5.digest('hex') };
      const upload = AbortSignal.any([signal, AbortSignal.timeout(4 * 60_000)]);
      const grant = await new Promise<Write>((resolve, reject) => {
        upload.throwIfAborted();
        upload.addEventListener('abort', () => reject(Error('Upload cancelled')), { once: true });
        state = 'upload';
        receiveWrite = resolve;
        socket.send(JSON.stringify({ kind: 'upload', size: stat.size, ...digest }));
      });
      const blob = await fs.openAsBlob(output, { type: cover ? 'image/webp' : 'video/mp4' });
      await putObject(grant, blob, digest.sha256, digest.md5, upload);
      socket.send('{"kind":"stored"}');
      console.log('[film-render] uploaded', cover ? 'cover' : 'mp4', digest.sha256.slice(0,12));
    } catch (error) {
      if (error instanceof BrowserFilmExportFailure) stage = error.stage;
      const frame = error instanceof BrowserFilmExportFailure ? error.frame : undefined;
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ kind: 'failed', stage, frame }));
      console.warn('[film-render] failed', stage, frame);
    } finally {
      clearInterval(heartbeat);
      fs.rmSync(dir, { recursive: true, force: true });
      socket.close();
    }
  }
  try {
    await disconnected;
    await work;
    return work !== undefined;
  } finally {
    clearTimeout(handshake);
    stopping.removeEventListener('abort', cancel);
  }
}

// 读取仅 root 可打开的配对文件后，先永久降权，再联网和启动浏览器。
// 控制器和取帧进程同一普通用户，断线时可回收自己的进程组，不需要跨用户信号权限。
export function enterRendererUser(): ExportIsolation {
  const isolation = { uid: 1001, gid: 1001, home: '/home/open-design' };
  if (process.getuid?.() === 0) {
    process.setgroups!([]);
    process.setgid!(isolation.gid);
    process.setuid!(isolation.uid);
  }
  if (process.getuid?.() !== isolation.uid || process.getgid?.() !== isolation.gid
      || process.getgroups?.().some(group => group !== isolation.gid)) throw new Error('Invalid renderer user');
  process.env.HOME = isolation.home;
  return isolation;
}

async function main() {
  const url = new URL(process.env.MAP_FILM_ENDPOINT || '');
  const key = fs.readFileSync('/run/secrets/map-film-key', 'utf8').trim();
  if (key.length < 32 || url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/api/quick-creation/film-renderer/connect') throw new Error('Invalid film renderer configuration');
  const stop = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => stop.abort());
  const isolation = enterRendererUser();
  let delay = 500;
  while (!stop.signal.aborted) {
    const served = await serveOne(url.href, key, isolation, stop.signal).catch(() => false);
    if (stop.signal.aborted) break;
    delay = served ? 150 : Math.min(delay * 2, 15_000);
    await sleep(delay, undefined, { signal: stop.signal }).catch(() => {});
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error('[film-render] configuration unavailable'); process.exitCode = 1; });
}
