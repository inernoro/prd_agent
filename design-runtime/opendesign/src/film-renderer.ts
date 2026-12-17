import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { BrowserFilmExportFailure, parseBrowserFilmCover, parseBrowserFilmExport, runBrowserFilmExport,
  type ExportIsolation } from './engine/browser-film-export.js';

// 复用本地取帧器。控制进程不启动设计引擎，不接受外部地址、存储路径或任意任务。
export function renderInput(shell: string, bundle: Buffer, coverTimes: number[] | null) {
  const marker = '__MAP_FILM_DATA__';
  if (typeof shell !== 'string' || shell.split(marker).length !== 2) throw new Error('Invalid player');
  const { aac, opus: _opus, ...frames } = JSON.parse(bundle.toString('utf8'));
  const html = shell.replace(marker, () => JSON.stringify(frames).replaceAll('<', '\\u003c'));
  return coverTimes ? parseBrowserFilmCover({ html, coverTimes })
    : parseBrowserFilmExport({ html, aac, durationSec: frames.durationSec });
}

async function sendFile(socket: WebSocket, file: string, cover: boolean, signal: AbortSignal) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size < 24 || stat.size > (cover ? 96 * 1024 : 384 * 1024 * 1024)) throw new Error('Invalid size');
  const sha = createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { signal })) sha.update(chunk);
  socket.send(JSON.stringify({ ok: true, size: stat.size, sha256: sha.digest('hex') }));
  for await (const chunk of fs.createReadStream(file, { signal, highWaterMark: 128 * 1024 })) {
    while (socket.bufferedAmount > 512 * 1024) await sleep(15, undefined, { signal });
    signal.throwIfAborted();
    socket.send(chunk);
  }
  while (socket.bufferedAmount > 0) await sleep(15, undefined, { signal });
}

export async function serveOne(url: string, key: string, isolation: ExportIsolation, stopping: AbortSignal) {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const controller = new AbortController();
  const cancel = () => { controller.abort(); socket.close(); };
  const handshake = setTimeout(cancel, 15_000);
  let work: Promise<void> | undefined;
  const disconnected = new Promise<void>(resolve => {
    socket.onclose = () => { controller.abort(); resolve(); };
    socket.onerror = () => { controller.abort(); resolve(); };
  });
  stopping.addEventListener('abort', cancel, { once: true });
  let next = 'nonce';
  let bytes: Buffer;
  let received = 0;
  let header: { shell: string; coverTimes: number[] | null; bytes: number };
  socket.onmessage = ({ data }) => {
    try {
      if (next === 'nonce' && data instanceof ArrayBuffer && data.byteLength === 32) {
        socket.send(createHmac('sha256', key).update(new Uint8Array(data)).digest());
        next = 'auth';
      } else if (next === 'auth' && data === 'ready') {
        clearTimeout(handshake);
        next = 'meta';
        console.log('[film-render] ready');
      } else if (next === 'meta' && typeof data === 'string' && data.length <= 512 * 1024) {
        header = JSON.parse(data);
        if (!Number.isSafeInteger(header.bytes) || header.bytes <= 0 || header.bytes > 64 * 1024 * 1024) return cancel();
        bytes = Buffer.alloc(header.bytes);
        next = 'bundle';
      } else if (next === 'bundle' && data instanceof ArrayBuffer && data.byteLength > 0 &&
          received + data.byteLength <= bytes.length) {
        bytes.set(new Uint8Array(data), received);
        received += data.byteLength;
        if (received === bytes.length) {
          next = 'render';
          work = execute().catch(cancel);
        }
      } else cancel();
    } catch { cancel(); }
  };
  async function execute() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'map-film-'));
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(header.coverTimes ? 30_000 : 45 * 60_000)]);
    const heartbeat = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send('{"progress":true}');
    }, 12_000);
    try {
      const job = renderInput(header.shell, bytes, header.coverTimes);
      const output = await runBrowserFilmExport(job, dir, isolation, signal);
      clearInterval(heartbeat);
      await sendFile(socket, output, !!header.coverTimes, signal);
      console.log('[film-render] sent', header.coverTimes ? 'cover' : 'mp4');
    } catch (error) {
      const stage = error instanceof BrowserFilmExportFailure ? error.stage : 'worker_stopped';
      const frame = error instanceof BrowserFilmExportFailure ? error.frame : undefined;
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ ok: false, stage, frame }));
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
    return next === 'render';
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
