import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgentWorkspaceRuntimeError } from '../errors.js';
import { sha256 } from '../workspace/primitives.js';

const maxAudioBytes = 8 * 1024 * 1024;
const maxTextBytes = 4 * 1024;
const maxTextChars = 600;
const maxCalls = 96;
const maxTotalChars = 24_000;

export interface FilmSpeechTool {
  endpoint: string;
  token: string;
  includesAudioSha256: (digest: string) => boolean;
  close: () => Promise<void>;
}

/** The only new tool is scoped to one film. Neither the transfer ticket nor arbitrary outbound URLs reach the agent. */
export async function startFilmSpeechTool(resultUrl: string, transferToken: string, fetchImpl: typeof fetch,
  signal?: AbortSignal): Promise<FilmSpeechTool> {
  const upstream = new URL(resultUrl);
  const suffix = '/workspace/result';
  if (!upstream.pathname.endsWith(suffix))
    throw new AgentWorkspaceRuntimeError('workspace_transfer_invalid', 'Film narration route is unavailable');
  upstream.pathname = upstream.pathname.slice(0, -suffix.length) + '/workspace/film-narration';
  // The result URL already passed transfer URL validation in the task parser.
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${token}`);
  const produced = new Set<string>();
  const controller = new AbortController();
  let totalChars = 0;
  let calls = 0;
  let active = false;
  let last: { text: string; wav: Buffer } | undefined;
  const answer = (res: http.ServerResponse, status: number) => { res.writeHead(status); res.end(); };
  const server = http.createServer(async (req, res) => {
    const provided = Buffer.from(req.headers.authorization ?? '');
    if (req.method !== 'POST' || req.url !== '/narration') return answer(res, 404);
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return answer(res, 401);
    if (active) return answer(res, 429);
    active = true;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxTextBytes) { answer(res, 413); return; }
        chunks.push(chunk);
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)).trim();
      if (!text || text.length > maxTextChars || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return answer(res, 400);
      if (last?.text === text) {
        res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(last.wav); return;
      }
      if (calls >= maxCalls || totalChars + text.length > maxTotalChars) return answer(res, 429);
      calls++;
      totalChars += text.length;
      const requestSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]);
      const response = await fetchImpl(upstream, {
        method: 'POST', headers: { Authorization: `Bearer ${transferToken}`, 'content-type': 'text/plain; charset=utf-8' },
        body: text, signal: requestSignal, redirect: 'error',
      });
      if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'audio/wav' || !response.body) {
        await response.body?.cancel();
        return answer(res, response.status === 429 ? 429 : 503);
      }
      const reader = response.body.getReader();
      const audioChunks: Uint8Array[] = [];
      let audioBytes = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          audioBytes += chunk.value.length;
          if (audioBytes > maxAudioBytes) { await reader.cancel(); return answer(res, 503); }
          audioChunks.push(chunk.value);
        }
      } finally { reader.releaseLock(); }
      const wav = Buffer.concat(audioChunks);
      if (wav.length <= 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE')
        return answer(res, 503);
      last = { text, wav };
      produced.add(sha256(wav));
      res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(wav);
    } catch {
      if (!res.headersSent && !res.destroyed) answer(res, 503);
    } finally { active = false; }
  });
  server.requestTimeout = 15_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/narration`, token,
    includesAudioSha256: digest => produced.has(digest),
    close: async () => {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
