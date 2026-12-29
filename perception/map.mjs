import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { isRecoveryReceipt, recoveryPhases } from '../cds/dist/shared/perception.js';

// 固定的 MAP 只读协议。地址和版本由运行方从 CDS 的预览记录指定，页面永远不能传入请求目标。
export class ObservationError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function requireValue(condition, code = 'invalid') {
  if (!condition) throw new ObservationError(code);
}

function count(n) {
  requireValue(Number.isSafeInteger(n) && n >= 0);
  return n;
}

function time(value, now, maxAge = 45_000) {
  const t = typeof value === 'string' && (value.endsWith('Z') || value.endsWith('+00:00')) ? Date.parse(value) : NaN;
  requireValue(Number.isFinite(t) && t > 0);
  requireValue(t <= now + 8_000 && now - t <= maxAge, 'stale');
  return t;
}

export function target(env) {
  const origin = env.PERCEPTION_MAP_ORIGIN;
  const revision = env.PERCEPTION_MAP_SHA;
  const branch = env.PERCEPTION_MAP_BRANCH;
  requireValue(
    typeof origin === 'string' &&
      /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(origin) &&
      new URL(origin).origin === origin &&
      !origin.endsWith('.localhost'),
    'configuration',
  );
  requireValue(
    /^[a-f0-9]{40}$/.test(revision) && /^prd-agent-(?!main$)[a-z0-9-]{1,110}$/.test(branch),
    'configuration',
  );
  return { origin, revision, branch };
}

export function parseLog(body, revision, now) {
  requireValue(body?.revision === revision, 'revision');
  const at = time(body.checkedAt, now);
  const p = body.polls;
  const minutes = count(p?.windowMinutes);
  requireValue(minutes > 0 && minutes <= 1440);
  const polls = count(p.count);
  const lastAt = polls ? time(p.lastAt, at, minutes * 60_000 + 60_000) : null;
  requireValue(
    polls
      ? Number.isInteger(p.status) && p.status >= 100 && p.status <= 599 && count(p.elapsedMs) >= 0
      : p.status == null && p.elapsedMs == null && p.lastAt == null,
  );
  const literary = count(body.literary?.count);
  const errors = count(body.literary?.serverErrors);
  requireValue(errors <= literary);
  return {
    at,
    minutes,
    polls,
    lastAt,
    status: p.status ?? null,
    ms: p.elapsedMs ?? null,
    requests: count(body.requests),
    exceptions: count(body.exceptions),
    literary,
    errors,
  };
}

function availability(sample) {
  requireValue(sample && typeof sample === 'object', 'incomplete');
  const total = count(sample.total);
  const available = count(sample.available);
  const unavailable = count(sample.unavailable);
  const probeEligible = count(sample.probeEligible);
  const defaultAvailable = sample.defaultAvailable;
  requireValue(
    total > 0 &&
      available + unavailable <= total &&
      probeEligible <= unavailable &&
      (defaultAvailable === null || typeof defaultAvailable === 'boolean') &&
      (defaultAvailable !== true || available > 0) &&
      (defaultAvailable !== false || unavailable > 0),
  );
  return { total, available, unavailable, probeEligible, defaultAvailable };
}

export function parseSweep(body, revision, now) {
  // /deep 的 HTTP 200 只说明响应成功。判读组件字段，不解析面向人的 output。
  const version = body?.checks?.['deployment:version-match']?.[0];
  requireValue(
    version?.componentId === 'deployment.version-match' &&
      version.status === 'pass' &&
      version.actualCommit === revision.slice(0, 8) &&
      version.expectedCommit === version.actualCommit,
    'revision',
  );
  const c = body.checks['model-catalog:selector-runtime-contract']?.[0];
  requireValue(c?.componentId === 'model-catalog.selector-runtime-contract' && c.observedUnit === 'count');
  const failures = count(c.observedValue);
  const chat = availability(c.literaryChat);
  requireValue(c.status === (failures ? 'fail' : 'pass') && (!chat.unavailable || failures > 0));
  const declared = count(c['cds:monitor']?.intervalSeconds);
  requireValue(declared > 0 && count(c.catalogEntryCount) >= chat.total && count(c.targetCount) > 0);
  return { at: time(c.time, now), ...chat, failures, declared, selectors: c.targetCount, entries: c.catalogEntryCount };
}

export function parseFocus(body, revision, now) {
  requireValue(body?.revision === revision, 'revision');
  const chat = availability(body.literaryChat);
  const failures = count(body.failures);
  requireValue(!chat.unavailable || failures > 0);
  const at = time(body.checkedAt, now);
  const row = { at, ...chat, failures };
  const r = body.recovery;
  if (r != null) {
    // 时间戳与故障都来自同一 MAP 进程。绝不转送上游原对象。
    const stamp = (v) => (v === null ? null : time(v, at, Infinity));
    const proof = {
      ...(r.modelCode != null ? { modelCode: r.modelCode } : {}),
      phase: r.phase,
      observedAt: stamp(r.observedAt),
      startedAt: stamp(r.startedAt),
      completedAt: stamp(r.completedAt),
      markers: count(r.markers),
    };
    requireValue(isRecoveryReceipt(proof, at));
    row.recovery = proof;
  }
  if (body.lastQuotaAt != null) {
    const rejectedAt = time(body.lastQuotaAt, at, 30 * 86_400_000);
    requireValue(
      rejectedAt <= at &&
        chat.unavailable === 1 &&
        chat.probeEligible === 1 &&
        failures === 1 &&
        ['waiting', 'failed', 'fallback'].includes(row.recovery?.phase),
    );
    row.lastQuotaAt = rejectedAt;
  }
  return row;
}

const limit = 192 * 1024;
const timeoutMs = 12_000;
const readyPath = '/api/health/ready';
const focusPath = '/api/healthz/perception/literary';
const hash = (input) => createHash('sha256').update(input).digest('hex');

// 单一写者已有进程锁。摘要与审计权限独立，审计不下发给浏览器。
export function evidenceLog(directory, maxBytes = 8 * 1024 * 1024) {
  const file = join(directory, 'observations.ndjson');
  const append = () =>
    open(
      file,
      constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
  return async (event) => {
    const row = JSON.stringify(event) + '\n';
    let handle = await append();
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) throw new Error('audit permissions');
      if (stat.size + Buffer.byteLength(row) > maxBytes) {
        await handle.close();
        await rename(file, file + '.1');
        handle = await append();
      }
      await handle.writeFile(row);
      await handle.sync();
    } finally {
      await handle.close();
    }
  };
}

// 只允许协议字段中的计数、状态枚举和时间。绝不序列化上游对象、自由文本或请求凭据。
function field(value) {
  if (value === undefined) return 'absent';
  if (value === null || typeof value === 'boolean' || Number.isSafeInteger(value)) return value;
  if (typeof value !== 'string') return Array.isArray(value) ? 'array' : typeof value;
  if (!value.length) return 'empty';
  if (!value.trim()) return 'blank';
  if (/^(healthy|unhealthy|pass|fail|warn|match|mismatch|prd-api|[1-5]\d\d)$/.test(value)) return value;
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]{8,17}(?:Z|\+00:00)$/.test(value) && Number.isFinite(Date.parse(value))) return value;
  return { type: 'string', length: value.length, hex: /^[a-f\d]+$/.test(value), fingerprint: hash(value).slice(0, 16) };
}

function excerpt(path, d) {
  const pick = (v, names) => Object.fromEntries(names.map((k) => [k, field(v?.[k])]));
  const common = pick(d, ['status', 'code', 'success', 'message']);
  if (path === readyPath) return common;
  if (path === '/api/version')
    return { ...common, ...pick(d, ['service', 'actualCommit', 'expectedCommit', 'commitMatch', 'serverTimeUtc']) };
  const log = { ...common, ...pick(d, ['checkedAt', 'revision']) };
  if (path === '/api/healthz/perception')
    return {
      ...log,
      ...pick(d, ['requests', 'exceptions']),
      polls: pick(d?.polls, ['windowMinutes', 'count', 'lastAt', 'status', 'elapsedMs']),
      literary: pick(d?.literary, ['count', 'serverErrors']),
    };
  const deep = path === '/api/healthz/deep';
  const c = deep ? d?.checks?.['model-catalog:selector-runtime-contract']?.[0] : d;
  return {
    ...(deep
      ? {
          ...common,
          version: pick(d?.checks?.['deployment:version-match']?.[0], ['status', 'actualCommit', 'expectedCommit']),
          catalog: pick(c, ['status', 'observedValue', 'targetCount', 'catalogEntryCount', 'time']),
          interval: field(c?.['cds:monitor']?.intervalSeconds),
        }
      : { ...log, failures: field(c?.failures), lastQuotaAt: field(c?.lastQuotaAt) }),
    ...(!deep && c?.recovery
      ? {
          recovery: {
            ...pick(c.recovery, ['observedAt', 'startedAt', 'completedAt', 'markers']),
            phase: recoveryPhases.includes(c.recovery.phase) ? c.recovery.phase : field(c.recovery.phase),
          },
        }
      : {}),
    literaryChat: pick(c?.literaryChat, ['total', 'available', 'unavailable', 'probeEligible', 'defaultAvailable']),
  };
}

export function mapReader(config, { audit, readerToken, now = Date.now, request = fetch } = {}) {
  requireValue(
    readerToken === undefined || (typeof readerToken === 'string' && /^[a-f0-9]{64}$/.test(readerToken)),
    'configuration',
  );
  requireValue(typeof audit === 'function', 'audit');
  const { branch, origin, revision } = config;
  const operations = new Map();
  const instanceId = randomUUID();
  async function read(path, consume, external) {
    const operation = operations.get(path) ?? { operationId: randomUUID(), attempt: 0 };
    operation.attempt++;
    operations.set(path, operation);
    const startedAt = now(),
      requestId = randomUUID();
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = external ? AbortSignal.any([timeout, external]) : timeout;
    let response,
      problem,
      parsed,
      stage = 'connect',
      contentType = null;
    let bytes = 0,
      truncated = false;
    const chunks = [];
    try {
      response = await request(origin + path, {
        method: 'GET',
        redirect: 'error',
        credentials: 'omit',
        signal,
        headers: {
          accept: 'application/health+json, application/json',
          'cache-control': 'no-cache',
          'user-agent': 'MAP-Perception/1.0',
          ...(readerToken && path === focusPath ? { authorization: 'Bearer ' + readerToken } : {}),
        },
      });
      stage = 'read';
      const mime = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      contentType = ['application/json', 'application/health+json', 'text/html', 'text/plain'].includes(mime)
        ? mime
        : mime
          ? 'other'
          : 'absent';
      for await (const chunk of response.body ?? []) {
        chunks.push(chunk.subarray(0, limit - bytes));
        bytes += chunk.byteLength;
        if (bytes > limit) {
          truncated = true;
          break;
        }
      }
      if (truncated) stage = 'size';
      else if (contentType !== 'application/json' && contentType !== 'application/health+json') stage = 'content-type';
      else {
        stage = 'parse';
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        stage = 'response';
      }
    } catch {
      problem = signal.aborted ? 'timeout' : 'source';
    }
    const receivedAt = now();
    const trace = response?.headers.get('x-request-id') || response?.headers.get('traceparent');
    const received = {
      requestId,
      instanceId,
      ...operation,
      method: 'GET',
      origin,
      path,
      branch,
      revision,
      startedAt,
      receivedAt,
      durationMs: receivedAt - startedAt,
      timeoutMs,
      limit,
      stage,
      received: !!response,
      status: response?.status ?? null,
      contentType,
      trace: trace ? hash(trace) : null,
      bytes,
      truncated,
      digest: response ? hash(Buffer.concat(chunks)) : null,
      summary: stage === 'response' ? excerpt(path, parsed) : null,
      problem: problem ?? (stage === 'response' ? null : 'source'),
    };
    async function persist(row) {
      try {
        await audit(row);
      } catch {
        throw new ObservationError('audit');
      }
    }
    // 在任何本地契约判读和错误归一化之前落盘。失败也有独立的 requestId。
    await persist(received);
    if (received.problem) throw new ObservationError(received.problem);
    let value;
    try {
      stage = 'http';
      requireValue(response.status === 200 || (path === readyPath && response.status === 503), 'source');
      stage = 'contract';
      value = consume(parsed, response.status);
    } catch (error) {
      const code = error instanceof ObservationError ? error.code : 'invalid';
      await persist({ requestId, stage, result: code });
      throw new ObservationError(code);
    }
    await persist({ requestId, stage, result: 'accepted' });
    operations.delete(path);
    return value;
  }
  return {
    version: () =>
      read('/api/version', (d) => {
        requireValue(
          d?.service === 'prd-api' &&
            d.actualCommit === revision &&
            d.expectedCommit === revision &&
            d.commitMatch === 'match',
          'revision',
        );
        return time(d.serverTimeUtc, now());
      }),
    logs: () => read('/api/healthz/perception', (d) => parseLog(d, revision, now())),
    ready: () =>
      read(readyPath, (body, status) => {
        requireValue(body?.status === (status === 200 ? 'healthy' : 'unhealthy'));
        return { at: now(), ok: status === 200 };
      }),
    sweep: () => read('/api/healthz/deep', (d) => parseSweep(d, revision, now())),
    focus: (signal) =>
      read(
        focusPath,
        (d) => {
          // 无专用凭据时仅使用汇总。即使旧版本公开返回回执也不构成恢复证据。
          if (!readerToken) return parseFocus({ ...d, recovery: null, lastQuotaAt: null }, revision, now());
          return parseFocus(d, revision, now());
        },
        signal,
      ),
  };
}
