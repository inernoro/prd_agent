/** Fixed diagnostic labels. No request URLs, payloads, project IDs, or identity fields. */
export const EXPERIENCE_ROUTES = ['projects', 'branches', 'design'] as const;
export const EXPERIENCE_STREAMS = ['cds-events', 'branches-stream', 'activity-stream'] as const;
export const EXPERIENCE_RESOURCES = ['projects', 'project', 'branches', 'design', 'config', 'profiles', 'infra', 'preview-mode'] as const;
export const EXPERIENCE_TRACE_QUERY = '_cdsTrace';

type Label<T extends readonly string[]> = T[number];
export type ExperienceRoute = Label<typeof EXPERIENCE_ROUTES>;
export type ExperienceStream = Label<typeof EXPERIENCE_STREAMS>;
type ExperienceResource = Label<typeof EXPERIENCE_RESOURCES>;

export interface ExperienceResourceTiming {
  resource: ExperienceResource;
  startMs: number;
  firstByteMs: number | null;
  endMs: number;
  appMs: number | null;
  bytes: number;
}

export type BrowserExperience =
  | { kind: 'page'; route: ExperienceRoute; phase: 'ready' | 'waiting' | 'long-task'; view: string; from: 'navigation' | 'route'; elapsedMs: number; browserAt: number; longestTaskMs: number | null; resources: ExperienceResourceTiming[] }
  | { kind: 'stream'; trace: string; view: string; stream: ExperienceStream; phase: 'frame' | 'error' | 'waiting'; openedMs: number | null; firstFrameMs: number | null; parseMs: number | null; browserAt: number; chars: number | null };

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
      openedMs: ms(data.openedMs), firstFrameMs: ms(data.firstFrameMs), parseMs: ms(data.parseMs),
      chars: number(data.chars, 20_000_000) };
  }
  const elapsedMs = ms(data.elapsedMs);
  if (data.kind !== 'page' || elapsedMs === null || !label(EXPERIENCE_ROUTES, data.route)
      || !label(['ready', 'waiting', 'long-task'] as const, data.phase) || !label(['navigation', 'route'] as const, data.from)) return null;
  const resources: ExperienceResourceTiming[] = [];
  for (const input of Array.isArray(data.resources) ? data.resources.slice(0, 8) : []) {
    const row = object(input);
    const startMs = ms(row.startMs), endMs = ms(row.endMs), bytes = number(row.bytes, 30_000_000);
    if (label(EXPERIENCE_RESOURCES, row.resource) && startMs !== null && endMs !== null && bytes !== null && endMs >= startMs) {
      resources.push({ resource: row.resource, startMs, endMs, bytes, firstByteMs: ms(row.firstByteMs), appMs: ms(row.appMs) });
    }
  }
  return { kind: 'page', route: data.route, phase: data.phase, view, from: data.from, elapsedMs, browserAt,
    longestTaskMs: ms(data.longestTaskMs), resources };
}
