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
  requireValue(/^[a-f0-9]{40}$/.test(revision) && /^prd-agent-(?!main$)[a-z0-9-]{1,110}$/.test(branch), 'configuration');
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
  return { at: time(body.checkedAt, now), ...chat, failures };
}

export function mapReader(config, { now = Date.now, request = fetch } = {}) {
  async function read(path, external) {
    const timeout = AbortSignal.timeout(12_000);
    const signal = external ? AbortSignal.any([timeout, external]) : timeout;
    try {
      const response = await request(config.origin + path, {
        method: 'GET',
        redirect: 'error',
        credentials: 'omit',
        signal,
        headers: {
          accept: 'application/health+json, application/json',
          'cache-control': 'no-cache',
          'user-agent': 'MAP-Perception/1.0',
        },
      });
      requireValue(
        response.status === 200 && /application\/(?:health\+)?json\b/i.test(response.headers.get('content-type') ?? ''),
        'source',
      );
      let length = 0;
      const chunks = [];
      for await (const chunk of response.body) {
        requireValue((length += chunk.length) <= 192 * 1024);
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      if (error instanceof ObservationError) throw error;
      throw new ObservationError(signal.aborted ? 'timeout' : 'source');
    }
  }
  const revision = config.revision;
  return {
    async version() {
      const d = await read('/api/version');
      requireValue(
        d?.service === 'prd-api' &&
          d.actualCommit === revision &&
          d.expectedCommit === revision &&
          d.commitMatch === 'match',
        'revision',
      );
      return time(d.serverTimeUtc, now());
    },
    async logs() {
      return parseLog(await read('/api/healthz/perception'), revision, now());
    },
    async ready() {
      const body = await read('/api/health/ready');
      requireValue(typeof body?.status === 'string');
      return { at: now(), ok: body.status === 'healthy' };
    },
    async sweep() {
      return parseSweep(await read('/api/healthz/deep'), revision, now());
    },
    async focus(signal) {
      return parseFocus(await read('/api/healthz/perception/literary', signal), revision, now());
    },
  };
}
