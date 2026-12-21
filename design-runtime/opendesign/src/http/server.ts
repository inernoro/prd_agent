// map-design-executor-v1 的 HTTP 翻译层。状态全部在 TaskManager 里，这里只做鉴权、解析与序列化。
//
//   GET  /v1/capabilities                       匿名；能力、健康与不健康的原因
//   GET  /healthz/ready                         匿名；引擎就绪 200，否则 503（部署平台的就绪探针用）
//   POST /v1/tasks                              Bearer；提交任务（忙 409 + retryAfterSeconds，同 taskId 幂等）
//   GET  /v1/tasks/{taskId}                     Bearer；任务状态
//   GET  /v1/tasks/{taskId}/events?afterSeq=N   Bearer；JSON 一次性拉取，或 SSE（Accept: text/event-stream 或 stream=1）
//   POST /v1/tasks/{taskId}/cancel              Bearer；取消（已结束的任务原样返回）
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { BrowserFilmExportFailure, MAX_BROWSER_FILM_COVER_REQUEST_BYTES, MAX_BROWSER_FILM_EXPORT_REQUEST_BYTES, parseBrowserFilmCover, parseBrowserFilmExport, runBrowserFilmExport, type ExportIsolation } from '../engine/browser-film-export.js';

import { describeCapabilities, type CapabilitiesContext } from '../capabilities.js';
import { renderCondition } from '../conditions.js';
import { AgentWorkspaceRuntimeError } from '../errors.js';
import { normalizeTaskRequest } from '../protocol.js';
import type { TaskManager } from '../tasks.js';
import type { FilmRecoveryStore } from '../engine/film-recovery.js';
import { MAX_CHECKPOINT_BYTES, type FilmProjectCheckpointStore } from '../engine/film-project-checkpoint.js';
import { sha256 } from '../workspace/primitives.js';

const MAX_REQUEST_BODY_BYTES = 256 * 1024;
const SSE_KEEPALIVE_MS = 15_000;

export interface ServerContext extends CapabilitiesContext {
  apiKey: string;
  llmgwBaseUrl: string;
  tasks: TaskManager;
  filmRecovery?: FilmRecoveryStore;
  filmProjects?: FilmProjectCheckpointStore;
  exportIsolation?: ExportIsolation;
  exportBusy?: boolean;
  coverBusy?: boolean;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function sendError(
  res: http.ServerResponse,
  status: number,
  error: { code: string; message: string; retryable?: boolean; details?: unknown },
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): void {
  sendJson(res, status, { error, ...extra }, headers);
}

function authorized(req: http.IncomingMessage, apiKey: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const actual = Buffer.from(header, 'utf8');
  const expected = Buffer.from(`Bearer ${apiKey}`, 'utf8');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

async function readBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > maxBytes) {
      throw new AgentWorkspaceRuntimeError('request_too_large', `request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = MAX_REQUEST_BODY_BYTES): Promise<unknown> {
  const bytes = await readBody(req, maxBytes);
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new AgentWorkspaceRuntimeError('task_request_invalid', 'request body is not valid JSON');
  }
}

export function createServer(context: ServerContext): http.Server {
  return http.createServer((req, res) => {
    handle(context, req, res).catch((error) => {
      if (!res.headersSent) {
        sendError(res, 500, {
          code: 'internal_error',
          message: `设计执行服务处理请求时出错：${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}`,
          retryable: true,
        });
      } else {
        res.end();
      }
    });
  });
}

async function handle(context: ServerContext, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://design-runtime.local');
  const method = req.method || 'GET';

  if (method === 'GET' && url.pathname === '/v1/capabilities') {
    sendJson(res, 200, await describeCapabilities(context));
    return;
  }
  if (method === 'GET' && url.pathname === '/healthz/ready') {
    const capabilities = await describeCapabilities(context);
    const engineReason = capabilities.conditions.find((condition) => condition.code !== 'api_key_not_configured') ?? null;
    sendJson(res, capabilities.engineReady ? 200 : 503, { ready: capabilities.engineReady, reason: engineReason });
    return;
  }

  const taskMatch = /^\/v1\/tasks(?:\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})(?:\/(events|cancel|film-recovery|film-project|film-preview))?)?$/.exec(url.pathname);
  const filmExport = method === 'POST' && url.pathname === '/v1/film-exports';
  const filmCover = method === 'POST' && url.pathname === '/v1/film-covers';
  if (!taskMatch && !filmExport && !filmCover) {
    sendError(res, 404, { code: 'not_found', message: `没有这个接口：${method} ${url.pathname}` });
    return;
  }

  if (!context.apiKey) {
    const condition = (await describeCapabilities(context)).conditions.find((item) => item.code === 'api_key_not_configured');
    sendError(res, 503, condition ?? { code: 'api_key_not_configured', message: 'DESIGN_RUNTIME_API_KEY is not configured', retryable: false });
    return;
  }
  if (!authorized(req, context.apiKey)) {
    sendError(res, 401, renderCondition({
      code: 'unauthorized',
      actor: { kind: 'caller' },
      event: '没有带正确的 Authorization: Bearer <DESIGN_RUNTIME_API_KEY>',
      impact: '请求被拒绝，没有产生任何副作用',
      urgency: { kind: 'act', action: '核对调用方配置的 key 与本服务部署的 DESIGN_RUNTIME_API_KEY 是否为同一把' },
      retryable: false,
      technical: {},
    }), {}, { 'WWW-Authenticate': 'Bearer' });
    return;
  }

  if (filmCover) {
    if (!context.exportIsolation) { sendError(res, 503, { code: 'cover_unavailable', message: '云端封面未启用' }); return; }
    if (context.coverBusy || context.exportBusy) { sendError(res, 409, { code: 'cover_busy', message: '另一张封面正在生成' }); return; }
    context.coverBusy = true;
    let work: string | undefined;
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const payload = parseBrowserFilmCover(await readJsonBody(req, MAX_BROWSER_FILM_COVER_REQUEST_BYTES));
      work = fs.mkdtempSync(path.join(os.tmpdir(), 'map-browser-cover-'));
      const output = await runBrowserFilmExport(payload, work, context.exportIsolation,
        AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]));
      const data = fs.readFileSync(output);
      res.writeHead(200, { 'Content-Type': 'image/webp', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
      res.end(data);
    } catch {
      if (!res.headersSent && !res.destroyed) sendError(res, 422, { code: 'cover_failed', message: '无法取得清晰的影片封面' });
    } finally {
      if (work) fs.rmSync(work, { recursive: true, force: true });
      context.coverBusy = false;
    }
    return;
  }

  if (filmExport) {
    if (!context.exportIsolation) { sendError(res, 503, { code: 'export_unavailable', message: '云端导出未启用' }); return; }
    if (context.exportBusy || context.coverBusy) { sendError(res, 409, { code: 'export_busy', message: '云端导出排队中' }); return; }
    context.exportBusy = true;
    let work: string | undefined;
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const payload = parseBrowserFilmExport(await readJsonBody(req, MAX_BROWSER_FILM_EXPORT_REQUEST_BYTES));
      work = fs.mkdtempSync(path.join(os.tmpdir(), 'map-browser-export-'));
      const output = await runBrowserFilmExport(payload, work, context.exportIsolation,
        AbortSignal.any([controller.signal, AbortSignal.timeout(45 * 60 * 1000)]));
      const file = fs.lstatSync(output);
      if (!file.isFile() || file.size < 32 || file.size > 384 * 1024 * 1024) throw new Error('导出文件大小不符合要求');
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': file.size, 'Cache-Control': 'no-store' });
      await pipeline(fs.createReadStream(output), res);
    } catch (error) {
      if (!res.headersSent && !res.destroyed) sendError(res, 422, { code: 'export_failed', message: '云端导出未完成',
        ...(error instanceof BrowserFilmExportFailure ? { details: { stage: error.stage, frame: error.frame } } : {}) });
    } finally {
      if (work) fs.rmSync(work, { recursive: true, force: true });
      context.exportBusy = false;
    }
    return;
  }

  const [, taskId, action] = taskMatch!;
  const { tasks } = context;

  if (!taskId) {
    if (method !== 'POST') {
      sendError(res, 405, { code: 'method_not_allowed', message: `${method} /v1/tasks is not supported` });
      return;
    }
    let normalized;
    try {
      normalized = normalizeTaskRequest(await readJsonBody(req), context.llmgwBaseUrl);
    } catch (error) {
      if (error instanceof AgentWorkspaceRuntimeError) {
        sendError(res, error.code === 'request_too_large' ? 413 : 400, {
          code: error.code,
          message: error.message,
          retryable: false,
        });
        return;
      }
      throw error;
    }
    // 槽位空闲、但引擎本身不可用（镜像不对、引擎没通过健康检查）时不接新任务，原因与能力接口同一份。
    // 已有记录的 taskId 照常走幂等判定（重放不依赖引擎健康）；启动中与清空失败由 submit 自己报 503。
    if (!tasks.get(normalized.taskId) && tasks.slotState() === 'idle') {
      const capabilities = await describeCapabilities(context);
      if (!capabilities.engineReady) {
        const reason = capabilities.conditions.find((condition) => condition.code !== 'api_key_not_configured');
        if (reason) {
          sendError(res, 503, reason);
          return;
        }
      }
    }
    const outcome = tasks.submit(normalized);
    switch (outcome.kind) {
      case 'accepted':
        sendJson(res, 202, { task: outcome.task });
        return;
      case 'replayed':
        sendJson(res, 200, { task: outcome.task, replayed: true });
        return;
      case 'conflict':
        sendError(res, 409, outcome.error);
        return;
      case 'busy':
        sendError(res, 409, outcome.error, { retryAfterSeconds: outcome.retryAfterSeconds }, {
          'Retry-After': String(outcome.retryAfterSeconds),
        });
        return;
      case 'unavailable':
        sendError(res, 503, outcome.error);
        return;
    }
  }

  if (action === 'film-recovery' && method === 'GET') {
    const bytes = context.filmRecovery?.read(taskId);
    if (!bytes) {
      sendError(res, 404, { code: 'film_not_retained', message: '没有可恢复的完整影片' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': bytes.length,
      'Cache-Control': 'no-store',
      'X-Content-Sha256': sha256(bytes),
    });
    res.end(bytes);
    return;
  }

  if (action === 'film-preview' && method === 'GET') {
    const owner = req.headers['x-film-owner-sha256'];
    const progress = url.searchParams.get('retained') === 'true'
      ? context.filmProjects?.preview(taskId, typeof owner === 'string' ? owner : '')
      : tasks.activeFilmProgress(taskId);
    const scene = url.searchParams.get('scene');
    const revision = url.searchParams.get('revision');
    if (progress && scene === null) {
      sendJson(res, 200, { scenes: progress.snapshot() });
      return;
    }
    const source = progress && scene && /^[1-9][0-9]?$/.test(scene) && revision
      ? progress.read(Number(scene), revision) : undefined;
    if (!source) {
      sendError(res, 404, { code: 'film_preview_unavailable', message: '这一幕的预览暂未就绪' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': source.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(source);
    return;
  }

  if (action === 'film-project' && method === 'PUT') {
    try {
      const bytes = await readBody(req, MAX_CHECKPOINT_BYTES);
      const capturedAt = req.headers['x-film-captured-at'];
      if (req.headers['x-content-sha256'] === sha256(bytes)
          && context.filmProjects?.importSnapshot(taskId, bytes, capturedAt === undefined ? undefined : Number(capturedAt))) {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
    } catch (error) {
      if (!(error instanceof AgentWorkspaceRuntimeError) || error.code !== 'request_too_large') throw error;
      sendError(res, 413, { code: error.code, message: '影片项目检查点超过恢复容量' });
      return;
    }
    sendError(res, 422, { code: 'checkpoint_invalid', message: '影片项目检查点无法验证' });
    return;
  }

  if (action === 'film-project' && method === 'GET') {
    if (url.searchParams.get('snapshot') === 'true') {
      const bytes = context.filmProjects?.exportSnapshot(taskId);
      if (!bytes || !context.filmProjects) {
        sendError(res, 404, { code: 'checkpoint_not_retained', message: '没有可用的影片项目检查点' });
        return;
      }
      const digest = sha256(bytes);
      if (req.headers['if-none-match'] === `"${digest}"`) {
        res.writeHead(304, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      const checkpoint = context.filmProjects.inspectSnapshot(bytes);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length,
        'Cache-Control': 'no-store', 'X-Content-Sha256': digest,
        'X-Completed-Scenes': checkpoint.completedScenes,
        'X-Narration-Clips': checkpoint.narrationClips,
        ...(checkpoint.incompleteScene ? { 'X-Incomplete-Scene': checkpoint.incompleteScene } : {}) });
      res.end(bytes);
      return;
    }
    const checkpoint = context.filmProjects?.inspect(taskId);
    if (!checkpoint) {
      sendError(res, 404, { code: 'checkpoint_not_retained', message: '没有可用的影片项目检查点' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    sendJson(res, 200, { checkpoint });
    return;
  }

  const view = tasks.get(taskId);
  if (!view) {
    sendError(res, 404, { code: 'task_not_found', message: `这个实例上没有 taskId=${taskId} 的任务记录（可能从未提交到本实例，或已超出保留条数）` });
    return;
  }

  if (!action) {
    if (method !== 'GET') {
      sendError(res, 405, { code: 'method_not_allowed', message: `${method} is not supported here` });
      return;
    }
    sendJson(res, 200, { task: view });
    return;
  }

  if (action === 'cancel') {
    if (method !== 'POST') {
      sendError(res, 405, { code: 'method_not_allowed', message: `${method} is not supported here` });
      return;
    }
    const waitForFilm = !!tasks.activeFilmProgress(taskId);
    let task = tasks.cancel(taskId);
    // MAP fetches the last snapshot immediately after cancellation. Give the executor's
    // abort handler time to retain it, without waiting for the subsequent workspace reset.
    if (waitForFilm) {
      const deadline = Date.now() + 1500;
      while (task?.state === 'running' && Date.now() < deadline) {
        const seq = task.lastSeq;
        if (!await tasks.waitForEvent(taskId, seq, deadline - Date.now())) break;
        task = tasks.get(taskId);
        if (tasks.eventsAfter(taskId, seq)?.some(evt => evt.payload.reason === 'code_film_workspace_retained')) break;
      }
    }
    sendJson(res, 200, { task });
    return;
  }

  // events
  if (method !== 'GET') {
    sendError(res, 405, { code: 'method_not_allowed', message: `${method} is not supported here` });
    return;
  }
  const requestedAfterSeq = Number(url.searchParams.get('afterSeq') || 0);
  let afterSeq = Number.isSafeInteger(requestedAfterSeq) && requestedAfterSeq >= 0 ? requestedAfterSeq : 0;
  const wantsStream = (req.headers.accept || '').includes('text/event-stream')
    || url.searchParams.get('stream') === '1' || url.searchParams.get('stream') === 'true';
  if (!wantsStream) {
    const current = tasks.get(taskId)!;
    sendJson(res, 200, {
      taskId,
      attempt: current.attempt,
      state: current.state,
      terminal: current.state !== 'running',
      lastSeq: current.lastSeq,
      events: tasks.eventsAfter(taskId, afterSeq) ?? [],
    });
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  res.flushHeaders();
  let disconnected = false;
  res.once('close', () => { disconnected = true; });
  // 先按 afterSeq 回放，再保持连接等待新事件；任务结束（done / error 已发出）后关闭。
  while (!disconnected) {
    for (const event of tasks.eventsAfter(taskId, afterSeq) ?? []) {
      if (disconnected || res.writableEnded) break;
      res.write(`id: ${event.seq}\n`);
      res.write(`event: ${event.type}\n`);
      res.write(`data: ${JSON.stringify(event)}\n\n`);
      afterSeq = event.seq;
    }
    const current = tasks.get(taskId);
    if (disconnected || !current || current.state !== 'running') break;
    const arrived = await tasks.waitForEvent(taskId, afterSeq, SSE_KEEPALIVE_MS);
    if (!arrived && !disconnected && !res.writableEnded) {
      res.write('event: keepalive\n');
      res.write(`data: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
    }
  }
  if (!disconnected && !res.writableEnded) res.end();
}
