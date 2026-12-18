// 设计执行协议 map-design-executor-v1 的请求契约（POST /v1/tasks）。
// 协议说明见 doc/spec.platform.design-runtime.protocol.md；本文件是它在代码里的唯一判据。
import { publicTransfer } from './artifact/public-package.js';
import { AgentWorkspaceRuntimeError } from './errors.js';
import type { DesignTaskInput } from './executor.js';
import {
  SESSION_ID_RE,
  derivePreviewUrl,
  normalizeWorkspaceTransfer,
  validateModelAuthority,
  validateTransferUrl,
  type OpenDesignModelAuthority,
} from './workspace/transfer.js';
import { sha256 } from './workspace/primitives.js';

export const EXECUTOR_PROTOCOL = 'map-design-executor-v1';
const MAP_DESIGN_COMMAND_SCHEMA = 'map-design-artifact-command-v2';
const DEFAULT_TASK_TIMEOUT_SECONDS = 900;
const MIN_TASK_TIMEOUT_SECONDS = 30;
const MAX_TASK_TIMEOUT_SECONDS = 7_200;
const MAX_CODE_FILM_TIMEOUT_SECONDS = 14_400;

export interface NormalizedTaskRequest extends DesignTaskInput {
  /** 第几次尝试。同一 taskId 只有在上一次尝试以失败 / 取消结束后才能以更大的 attempt 重新提交。 */
  attempt: number;
  /** 不含任何密钥的请求指纹：同一 taskId + 同一 attempt 的重复提交靠它判断是不是同一个请求。 */
  fingerprint: string;
}

function invalid(message: string): never {
  throw new AgentWorkspaceRuntimeError('task_request_invalid', message);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${field} must be an object`);
  return value as Record<string, unknown>;
}

/**
 * MAP 的任务信封（DesignArtifactPromptBuilder.BuildRemoteEnvelope 产出的 map-design-artifact-command-v2）。
 * 服务按 MAP 的字段顺序原样序列化成交给 OpenDesign 的第一轮指令，与经 CDS 转交时的文本一致。
 */
function normalizeEnvelope(value: unknown, taskId: string): string {
  const envelope = record(value, 'envelope');
  if (envelope.schemaVersion !== MAP_DESIGN_COMMAND_SCHEMA) invalid(`envelope.schemaVersion must be ${MAP_DESIGN_COMMAND_SCHEMA}`);
  if (envelope.runId !== taskId) invalid('envelope.runId must equal taskId');
  if (envelope.workspaceTask !== '/workspace/brief/task.json') invalid('envelope.workspaceTask must be /workspace/brief/task.json');
  if (typeof envelope.command !== 'string' || !envelope.command.trim()) invalid('envelope.command is required');
  if (envelope.runtimeProtocol !== undefined && typeof envelope.runtimeProtocol !== 'string') {
    invalid('envelope.runtimeProtocol must be a string when present');
  }
  const serialized = JSON.stringify({
    schemaVersion: envelope.schemaVersion,
    ...(envelope.runtimeProtocol !== undefined ? { runtimeProtocol: envelope.runtimeProtocol } : {}),
    runId: envelope.runId,
    workspaceTask: envelope.workspaceTask,
    command: envelope.command,
  });
  if (serialized.length > 12_000) invalid('envelope must serialize to at most 12000 characters');
  return serialized;
}

function normalizeModel(
  value: unknown,
  taskId: string,
  trustedLlmGwBaseUrl: string,
  inputPackageUrl: string,
): OpenDesignModelAuthority {
  const model = record(value, 'model');
  if (typeof model.baseUrl !== 'string' || typeof model.apiKey !== 'string' || typeof model.model !== 'string') {
    invalid('model.baseUrl, model.apiKey, and model.model must be strings');
  }
  if (model.protocol !== 'openai') invalid('model.protocol must be openai');
  if (model.apiKey.length > 8_192 || /[\0\r\n]/.test(model.apiKey)) invalid('model.apiKey is malformed');
  if (model.model.length > 200) invalid('model.model is too long');
  const directLlmGw = model.baseUrl.replace(/\/$/, '') === trustedLlmGwBaseUrl.replace(/\/$/, '');
  if (directLlmGw && model.sourceSystem !== 'map') invalid('model.sourceSystem must be map');
  const appCallerCode = typeof model.appCallerCode === 'string' ? model.appCallerCode.trim() : '';
  const userId = typeof model.userId === 'string' ? model.userId.trim() : '';
  const runId = typeof model.runId === 'string' ? model.runId.trim() : '';
  if (directLlmGw && (!appCallerCode || appCallerCode.length > 200 || /[\0\r\n]/.test(appCallerCode))) invalid('model.appCallerCode is malformed');
  if (directLlmGw && (!userId || userId.length > 200 || /[\0\r\n]/.test(userId))) invalid('model.userId is malformed');
  if (directLlmGw && runId !== taskId) invalid('model.runId must equal taskId');
  const normalized: OpenDesignModelAuthority = {
    baseUrl: model.baseUrl,
    protocol: 'openai',
    apiKey: model.apiKey,
    model: model.model,
    sourceSystem: 'map',
    appCallerCode,
    userId,
    runId: runId || taskId,
  };
  validateModelAuthority(normalized, inputPackageUrl, trustedLlmGwBaseUrl);
  return normalized;
}

export function normalizeTaskRequest(body: unknown, trustedLlmGwBaseUrl = 'http://gateway/gw/v1'): NormalizedTaskRequest {
  const request = record(body, 'request body');
  const taskId = typeof request.taskId === 'string' ? request.taskId.trim() : '';
  if (!SESSION_ID_RE.test(taskId)) invalid('taskId must match ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$');
  const attempt = request.attempt === undefined ? 1 : request.attempt;
  if (!Number.isSafeInteger(attempt) || Number(attempt) < 1 || Number(attempt) > 100) invalid('attempt must be an integer in [1, 100]');
  const rawTransfer = record(request.transfer, 'transfer');
  const { previewUrl: rawPreviewUrl, ...transferFields } = rawTransfer;
  const envelope = record(request.envelope, 'envelope');
  const codeFilm = envelope.schemaVersion === 'map-code-film-command-v1';
  if (codeFilm && (envelope.runId !== taskId || typeof envelope.command !== 'string'
      || !envelope.command.trim() || envelope.command.length > 4_000)) invalid('invalid code film envelope');
  const webNotes = !codeFilm && envelope.webNotes === true;
  const includeOpenDesignPrompt = envelope.includeOpenDesignPrompt === true;
  if (envelope.includeOpenDesignPrompt != null &&
      (!codeFilm || typeof envelope.includeOpenDesignPrompt !== 'boolean')) {
    invalid('invalid code film prompt mode');
  }
  const resumeFilmFrom = envelope.resumeFilmFrom;
  if (resumeFilmFrom !== undefined && resumeFilmFrom !== null
      && (!codeFilm || typeof resumeFilmFrom !== 'string' || !SESSION_ID_RE.test(resumeFilmFrom) || resumeFilmFrom === taskId)) {
    invalid('invalid code film checkpoint identity');
  }
  const retryFilmScene = envelope.retryFilmScene;
  if (retryFilmScene !== undefined && retryFilmScene !== null
      && (typeof resumeFilmFrom !== 'string' || typeof retryFilmScene !== 'number' || !Number.isInteger(retryFilmScene)
        || retryFilmScene < 1 || retryFilmScene > 100)) invalid('invalid code film retry scene');
  let browserFilm: DesignTaskInput['browserFilm'];
  if (envelope.browserFilm != null) {
    const raw = record(envelope.browserFilm, 'browserFilm');
    if (!codeFilm || typeof raw.target !== 'number' || ![60, 120, 180, 300, 600].includes(raw.target)
        || typeof raw.scenes !== 'number' || !Number.isInteger(raw.scenes) || raw.scenes < 4 || raw.scenes > 40
        || typeof raw.trial !== 'boolean'
        || (raw.defaultCaptions != null && typeof raw.defaultCaptions !== 'boolean')
        || (raw.aspect !== undefined && raw.aspect !== 'landscape' && raw.aspect !== 'portrait')) invalid('invalid browser film contract');
    browserFilm = { target: raw.target, scenes: raw.scenes, trial: raw.trial,
      ...(raw.aspect === 'portrait' ? { aspect: 'portrait' } : {}),
      ...(raw.defaultCaptions === false ? { defaultCaptions: false } : {}) };
  }
  let filmRevision: DesignTaskInput['filmRevision'];
  if (envelope.filmRevision != null) {
    const raw = record(envelope.filmRevision, 'filmRevision');
    if (!browserFilm || browserFilm.trial || typeof resumeFilmFrom !== 'string' || retryFilmScene != null
      || typeof raw.scene !== 'number' || !Number.isInteger(raw.scene) || raw.scene < 1
      || typeof raw.scenes !== 'number' || !Number.isInteger(raw.scenes) || raw.scenes < raw.scene || raw.scenes > 100
      || typeof raw.text !== 'string' || !raw.text.trim()) invalid('invalid film scene revision');
    filmRevision = { scene: raw.scene, scenes: raw.scenes, text: raw.text };
  }
  const transfer = normalizeWorkspaceTransfer(transferFields, codeFilm, browserFilm !== undefined);
  let previewUrl: string | undefined;
  if (rawPreviewUrl !== undefined && rawPreviewUrl !== null) {
    const parsed = validateTransferUrl(rawPreviewUrl, 'transfer.previewUrl');
    if (parsed.origin !== new URL(transfer.resultCommitUrl).origin) {
      throw new AgentWorkspaceRuntimeError(
        'workspace_transfer_origin_mismatch',
        'transfer.previewUrl must share the MAP origin of the other transfer URLs',
      );
    }
    previewUrl = parsed.toString();
  } else {
    previewUrl = derivePreviewUrl(transfer.resultCommitUrl);
  }
  const model = normalizeModel(request.model, taskId, trustedLlmGwBaseUrl, transfer.inputPackageUrl);
  const timeoutSeconds = request.timeoutSeconds === undefined ? DEFAULT_TASK_TIMEOUT_SECONDS : request.timeoutSeconds;
  const maxTimeout = codeFilm ? MAX_CODE_FILM_TIMEOUT_SECONDS : MAX_TASK_TIMEOUT_SECONDS;
  if (
    !Number.isSafeInteger(timeoutSeconds)
    || Number(timeoutSeconds) < MIN_TASK_TIMEOUT_SECONDS
    || Number(timeoutSeconds) > maxTimeout
  ) {
    invalid(`timeoutSeconds must be an integer in [${MIN_TASK_TIMEOUT_SECONDS}, ${maxTimeout}]`);
  }
  const instruction = codeFilm ? envelope.command as string : normalizeEnvelope(envelope, taskId);
  if (request.deliveryCorrections !== undefined && typeof request.deliveryCorrections !== 'boolean')
    invalid('deliveryCorrections must be a boolean');
  const deliveryCorrections = request.deliveryCorrections === true;
  if (codeFilm && deliveryCorrections) invalid('film tasks cannot accept delivery corrections');
  const fingerprint = sha256(JSON.stringify({
    taskId,
    attempt,
    transfer: publicTransfer(transfer),
    previewUrl: previewUrl ?? null,
    model: {
      baseUrl: model.baseUrl,
      protocol: model.protocol,
      model: model.model,
      sourceSystem: model.sourceSystem,
      appCallerCode: model.appCallerCode,
      userId: model.userId,
      runId: model.runId,
    },
    timeoutSeconds,
    ...(codeFilm ? { codeFilm, includeOpenDesignPrompt } : {}),
    ...(browserFilm ? { browserFilm } : {}),
    ...(webNotes ? { webNotes } : {}),
    ...(typeof resumeFilmFrom === 'string' ? { resumeFilmFrom } : {}),
    ...(typeof retryFilmScene === 'number' ? { retryFilmScene } : {}),
    ...(filmRevision ? { filmRevision } : {}),
    instruction,
    ...(deliveryCorrections ? { deliveryCorrections } : {}),
  }));
  return {
    taskId,
    attempt: Number(attempt),
    fingerprint,
    transfer,
    ...(previewUrl ? { previewUrl } : {}),
    model,
    timeoutSeconds: Number(timeoutSeconds),
    ...(codeFilm ? { codeFilm, includeOpenDesignPrompt } : {}),
    ...(browserFilm ? { browserFilm } : {}),
    ...(webNotes ? { webNotes } : {}),
    ...(typeof resumeFilmFrom === 'string' ? { resumeFilmFrom } : {}),
    ...(typeof retryFilmScene === 'number' ? { retryFilmScene } : {}),
    ...(filmRevision ? { filmRevision } : {}),
    instruction,
    ...(deliveryCorrections ? { deliveryCorrections } : {}),
  };
}
