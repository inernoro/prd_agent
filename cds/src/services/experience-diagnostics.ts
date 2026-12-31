import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';

import { EXPERIENCE_TRACE_QUERY, experienceStream, experienceTrace, parseBrowserExperience,
  type BrowserExperience, type ExperienceStream } from '../shared/experience-diagnostics.js';

interface ServerExperience {
  kind: 'stream-server';
  stream: ExperienceStream;
  trace: string;
  requestAt: number;
  status: number;
  headersMs: number | null;
  firstFrameMs: number | null;
  bytes: number | null;
  backpressure: boolean | null;
}

export type FullSnapshotReason = 'unscoped-save' | 'write-recovery' | 'pending-full' | 'explicit-save';

interface SnapshotExperience {
  kind: 'state-snapshot';
  reason: FullSnapshotReason;
  cloneMs: number;
  caller: string[];
}

interface ProjectSnapshotExperience {
  kind: 'project-snapshot';
  cloneMs: number;
  caller: string[];
}

export interface GlobalSnapshotTrace {
  scope: 'general' | 'runtime' | 'accessTimes' | 'implicit';
  projection: 'rebuild' | 'reuse-eligible' | 'timestamps';
  caller: string[];
}

interface GlobalSnapshotExperience extends GlobalSnapshotTrace {
  kind: 'global-snapshot';
  cloneMs: number;
  outcome: 'unchanged' | 'patch' | 'replace';
  groups: string[];
}

type ExperienceEvent = BrowserExperience | ServerExperience | SnapshotExperience | ProjectSnapshotExperience | GlobalSnapshotExperience;
type ExperienceSample = { receivedAt: number } & ExperienceEvent;

const capacity = 200;
const samples: ExperienceSample[] = [];
let intakeMinute = -1;
let intakeCount = 0;

function append(event: ExperienceEvent): void {
  samples.push({ ...event, receivedAt: Date.now() });
  if (samples.length > capacity) samples.shift();
}

export function collectBrowserExperience(input: unknown): void {
  const minute = Math.floor(Date.now() / 60_000);
  if (intakeMinute !== minute) {
    intakeMinute = minute;
    intakeCount = 0;
  }
  if (intakeCount >= 40) return;
  const sample = parseBrowserExperience(input);
  if (!sample) return;
  intakeCount++;
  append(sample);
}

export function getExperienceSamples(): ExperienceSample[] {
  return samples.slice();
}

export function snapshotCallers(stack: string | undefined): string[] {
  return (stack ?? '').split('\n').slice(2, 7).flatMap(frame => {
    const match = /^\s*at\s+(?:(?:async\s+)?([\w.$<>]+)\s+\()?(?:.*[\\/])?([\w.-]+\.[cm]?[jt]s):(\d+):(\d+)\)?$/.exec(frame);
    return match ? [`${match[1] ? match[1] + ' ' : ''}${match[2]}:${match[3]}:${match[4]}`] : [];
  });
}

export function recordFullSnapshot(reason: FullSnapshotReason, cloneMs: number, caller: string[]): void {
  append({ kind: 'state-snapshot', reason, cloneMs: Math.round(cloneMs), caller });
}

// Reuse the same bounded window and sanitized source frames. Partial copies are never counted as full saves.
export function recordSlowProjectSnapshot(cloneMs: number, caller: string[]): void {
  if (cloneMs >= 50) append({ kind: 'project-snapshot', cloneMs: Math.round(cloneMs), caller });
}

export function recordSlowGlobalSnapshot(trace: GlobalSnapshotTrace, cloneMs: number,
  outcome: GlobalSnapshotExperience['outcome'], groups: string[]): void {
  if (cloneMs >= 50) append({ kind: 'global-snapshot', cloneMs: Math.round(cloneMs), ...trace, outcome, groups });
}

/** Only the diagnostic subset gets an extra first-write observation. */
export function streamExperience(req: Pick<IncomingMessage, 'url' | 'headers'>, res: ServerResponse) {
  const url = req.url || '';
  const split = url.indexOf('?');
  if (split === -1) return;
  const stream = experienceStream(url.slice(0, split));
  if (!stream) return;
  const trace = new URLSearchParams(url.slice(split + 1)).get(EXPERIENCE_TRACE_QUERY);
  if (!experienceTrace(trace)) return;
  const requestAt = Date.now(), started = performance.now();
  let headersMs: number | null = null;
  let recorded = false;
  const sinceStart = () => Math.round(performance.now() - started);
  const record = (firstFrameMs: number | null, bytes: number | null, backpressure: boolean | null) => {
    if (recorded) return;
    recorded = true;
    append({ kind: 'stream-server', stream, trace, requestAt, status: res.statusCode, headersMs, firstFrameMs, bytes, backpressure });
  };
  res.once('close', () => { if (headersMs !== null) record(null, null, null); });
  return {
    headers() { headersMs ??= sinceStart(); },
    firstWrite(chunk: unknown, accepted: boolean) {
      if (recorded) return;
      if (typeof chunk === 'string' && !chunk.startsWith(':')) {
        record(sinceStart(), Buffer.byteLength(chunk), !accepted);
      } else if (Buffer.isBuffer(chunk) && chunk[0] !== 58) {
        record(sinceStart(), chunk.length, !accepted);
      }
    },
  };
}
