/** Fixed diagnostic labels. No request URLs, payloads, project IDs, or identity fields. */
export const EXPERIENCE_ROUTES = ['projects', 'branches', 'design', 'branch-detail', 'system-logs'] as const;
export const EXPERIENCE_STREAMS = ['cds-events', 'branches-stream', 'activity-stream'] as const;
export const EXPERIENCE_RESOURCES = ['projects', 'project', 'branches', 'design', 'config', 'profiles', 'infra', 'preview-mode', 'system-logs', 'deployments', 'versions', 'logs'] as const;
export const EXPERIENCE_TRACE_QUERY = '_cdsTrace';
export const STREAM_INTERRUPTS = ['transport', 'handshake-timeout', 'first-frame-timeout', 'heartbeat-timeout'] as const;
export const STREAM_STARTS = ['initial', 'resume', 'online', 'resubscribe', ...STREAM_INTERRUPTS] as const;
export const EXPERIENCE_PROTOCOLS = ['http/1.0', 'http/1.1', 'h2', 'h3'] as const;

type Label<T extends readonly string[]> = T[number];
export type ExperienceRoute = Label<typeof EXPERIENCE_ROUTES>;
export type ExperienceStream = Label<typeof EXPERIENCE_STREAMS>;
export type StreamStart = Label<typeof STREAM_STARTS>;
export type StreamInterrupt = Label<typeof STREAM_INTERRUPTS>;
type ExperienceResource = Label<typeof EXPERIENCE_RESOURCES>;

export interface ExperienceResourceTiming {
  resource: ExperienceResource;
  httpStatus?: number;
  startMs: number;
  firstByteMs: number | null;
  /** Browser time before requestStart includes connection setup and scheduling.
   * Missing timings stay absent. Never infer queueing from TTFB alone. */
  beforeRequestMs?: number;
  connectMs?: number;
  dnsMs?: number;
  protocol?: Label<typeof EXPERIENCE_PROTOCOLS>;
  endMs: number;
  appMs: number | null;
  bytes: number;
}

export type ListReadFailure = {
  resource: 'project' | 'projects' | 'branches';
  httpStatus?: number;
  requestId?: string;
};

// Match createRequestId() only. No URL, raw headers, response text or exception message.
export function listReadFailure(resource: ListReadFailure['resource'], status: unknown, id: unknown): ListReadFailure {
  if (!validHttpStatus(status) || status < 400) return { resource };
  return { resource, httpStatus: status,
    ...(typeof id === 'string' && /^[0-9a-f]{8}$/.test(id) ? { requestId: id } : {}) };
}

export function validHttpStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599;
}

const PAGE_PHASES = ['start', 'ready', 'waiting', 'long-task', 'error', 'abandoned', 'hidden'] as const;

export interface EvidenceInput {
  id: string;
  clientBuild: string;
  source: 'browser' | 'automation' | 'diagnostic';
  sample: BrowserExperience;
}

export type BrowserExperience =
  | { kind: 'interaction'; route: ExperienceRoute; visitId: string; view: string; action: 'click' | 'input'; elapsedMs: number; browserAt: number }
  | { kind: 'page'; route: ExperienceRoute; phase: Label<typeof PAGE_PHASES>; visitId?: string; view: string; from: 'navigation' | 'route' | 'action'; elapsedMs: number; browserAt: number; longestTaskMs: number | null; resources: ExperienceResourceTiming[]; readFailure?: ListReadFailure }
  | { kind: 'stream'; trace: string; view: string; stream: ExperienceStream; phase: 'frame' | 'error' | 'waiting';
      startReason?: StreamStart; interrupt?: StreamInterrupt; startedHidden?: boolean;
      openedMs: number | null; firstFrameMs: number | null; parseMs: number | null; browserAt: number; chars: number | null };

export function experienceTrace(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

export function experienceStream(path: string): ExperienceStream | null {
  switch (path.replace(/^\/_cds(?=\/api\/)/, '').replace(/\/$/, '')) {
    case '/api/cds-events': return 'cds-events';
    case '/api/branches/stream': return 'branches-stream';
    case '/api/activity-stream': return 'activity-stream';
    default: return null;
  }
}

export function experienceResource(path: string): ExperienceResource | null {
  const resource = path.replace(/^\/_cds(?=\/api\/)/, '');
  if (resource === '/api/projects') return 'projects';
  if (resource === '/api/branches') return 'branches';
  if (resource === '/api/deployment-runs') return 'deployments';
  if (resource === '/api/deployment-versions') return 'versions';
  if (/^\/api\/branches\/[^/]+\/activity-logs$/.test(resource)) return 'system-logs';
  if (/^\/api\/branches\/[^/]+\/logs$/.test(resource)) return 'logs';
  if (resource === '/api/config') return 'config';
  if (resource === '/api/build-profiles') return 'profiles';
  if (resource === '/api/infra') return 'infra';
  if (/^\/api\/projects\/[^/]+\/design$/.test(resource)) return 'design';
  if (/^\/api\/projects\/[^/]+\/preview-mode$/.test(resource)) return 'preview-mode';
  if (/^\/api\/projects\/[^/]+$/.test(resource)) return 'project';
  return null;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function number(value: unknown, max: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? Math.round(value) : null;
}

function label<T extends readonly string[]>(values: T, value: unknown): value is T[number] {
  return typeof value === 'string' && values.includes(value);
}

export function parseBrowserExperience(input: unknown): BrowserExperience | null {
  const data = object(input);
  const browserAt = number(data.browserAt, 9_000_000_000_000);
  if (browserAt === null || !experienceTrace(data.view)) return null;
  const view = data.view;
  const ms = (value: unknown) => number(value, 180_000);
  if (data.kind === 'stream' && experienceTrace(data.trace) && label(EXPERIENCE_STREAMS, data.stream)
      && label(['frame', 'error', 'waiting'] as const, data.phase)) {
    return { kind: 'stream', trace: data.trace, view, stream: data.stream, phase: data.phase, browserAt,
      ...(label(STREAM_STARTS, data.startReason) && { startReason: data.startReason }),
      ...(data.phase === 'error' && label(STREAM_INTERRUPTS, data.interrupt) && { interrupt: data.interrupt }),
      ...(typeof data.startedHidden === 'boolean' && { startedHidden: data.startedHidden }),
      openedMs: ms(data.openedMs), firstFrameMs: ms(data.firstFrameMs), parseMs: ms(data.parseMs),
      chars: number(data.chars, 20_000_000) };
  }
  const elapsedMs = number(data.elapsedMs, 86_400_000);
  if (data.kind === 'interaction' && elapsedMs !== null && experienceTrace(data.visitId)
      && label(EXPERIENCE_ROUTES, data.route) && (data.action === 'click' || data.action === 'input')) {
    return { kind: 'interaction', route: data.route, visitId: data.visitId, view, action: data.action, elapsedMs, browserAt };
  }
  if (data.kind !== 'page' || elapsedMs === null || !label(EXPERIENCE_ROUTES, data.route)
      || !label(PAGE_PHASES, data.phase) || !label(['navigation', 'route', 'action'] as const, data.from)) return null;
  const resources: ExperienceResourceTiming[] = [];
  for (const input of Array.isArray(data.resources) ? data.resources.slice(0, 8) : []) {
    const row = object(input);
    const startMs = ms(row.startMs), endMs = ms(row.endMs), bytes = number(row.bytes, 30_000_000);
    if (label(EXPERIENCE_RESOURCES, row.resource) && startMs !== null && endMs !== null && bytes !== null && endMs >= startMs) {
      const before = number(row.beforeRequestMs, endMs - startMs + 1);
      const dns = number(row.dnsMs, before ?? -1), connect = number(row.connectMs, before ?? -1);
      resources.push({ resource: row.resource, startMs, endMs, bytes, firstByteMs: ms(row.firstByteMs), appMs: ms(row.appMs),
        ...(before !== null && { beforeRequestMs: before }),
        ...(dns !== null && { dnsMs: dns }),
        ...(connect !== null && { connectMs: connect }),
        ...(label(EXPERIENCE_PROTOCOLS, row.protocol) && { protocol: row.protocol }),
        ...(validHttpStatus(row.httpStatus) ? { httpStatus: row.httpStatus } : {}) });
    }
  }
  const failure = object(data.readFailure);
  const readFailure = data.phase === 'error' &&
    ((data.route === 'projects' && failure.resource === 'projects') ||
      (data.route === 'branches' && (failure.resource === 'project' || failure.resource === 'branches')))
    ? listReadFailure(failure.resource, failure.httpStatus, failure.requestId) : null;
  return { kind: 'page', route: data.route, phase: data.phase, ...(experienceTrace(data.visitId) ? { visitId: data.visitId } : {}), view, from: data.from, elapsedMs, browserAt,
    ...(readFailure ? { readFailure } : {}),
    longestTaskMs: ms(data.longestTaskMs), resources };
}

// Reconstruct the allowlist, including nested resource timings. Never archive a request body.
export function parseEvidence(input: unknown): EvidenceInput | null {
  const data = object(input);
  if (!experienceTrace(data.id) || typeof data.clientBuild !== 'string' || !/^[0-9a-f]{40}$/.test(data.clientBuild)
      || !label(['browser', 'automation', 'diagnostic'] as const, data.source)) return null;
  const sample = parseBrowserExperience(data.sample);
  if (!sample || (sample.kind === 'page' && !sample.visitId)) return null;
  return { id: data.id, source: data.source, clientBuild: data.clientBuild, sample };
}
