import { useEffect, useRef, useState } from 'react';
import { EXPERIENCE_PROTOCOLS, EXPERIENCE_TRACE_QUERY, experienceResource, experienceStream,
  validHttpStatus, type BrowserExperience, type ExperienceRoute, type ListReadFailure,
  type StreamStart, type StreamInterrupt } from '../../../src/shared/experience-diagnostics';
import { enqueueExperience, resumeExperience } from './experience-outbox';
import { apiUrl } from '@/lib/api';

export type { StreamStart, StreamInterrupt };

const STALL_MS = 5_000;
const TRACE_SETTING = 'cds:performance-trace';
const tasks: PerformanceEntry[] = [];
let observing = false;
let measuredDocument = false;
let view: string | undefined;
// An open drawer and its selected tab overlay the route, without another page navigation.
const surfaces = new Map<PageMark, ExperienceRoute>();
let lastTaskReport = -10_000;

type PageMark = { id: string; start: number; from: 'navigation' | 'route' | 'action'; done: boolean };
type PagePhase = Extract<BrowserExperience, {kind: 'page'}>['phase'];

function evidenceBuild(): string | undefined {
  if (typeof window === 'undefined' || new URLSearchParams(location.search).get('cdsPerf') === '0') return;
  const build = (window as { __CDS_EVIDENCE_BUILD__?: string }).__CDS_EVIDENCE_BUILD__;
  if (!build || !/^[0-9a-f]{40}$/.test(build)) return;
  try {
    if (sessionStorage.getItem(TRACE_SETTING) === '0') return;
  } catch { /* Storage restrictions do not affect page readiness. */ }
  return build;
}

function tracingEnabled(): boolean {
  const optIn = new URLSearchParams(location.search).get('cdsPerf');
  try {
    if (optIn === '1') sessionStorage.setItem(TRACE_SETTING, '1');
    if (optIn === '0') sessionStorage.setItem(TRACE_SETTING, '0');
    return sessionStorage.getItem(TRACE_SETTING) === '1';
  } catch { return optIn === '1'; }
}

function randomId(): string | undefined {
  return typeof crypto.randomUUID === 'function' ? crypto.randomUUID().replace(/-/g, '') : undefined;
}

function observeTasks() {
  if (observing || typeof PerformanceObserver === 'undefined') return;
  observing = true;
  try {
    new PerformanceObserver(list => {
      const entries = list.getEntries();
      tasks.push(...entries);
      const longest = Math.max(0, ...entries.map(task => task.duration));
      const now = performance.now();
      const current = Array.from(surfaces.entries()).at(-1);
      if (current && longest >= 250 && now - lastTaskReport >= 10_000 && document.visibilityState === 'visible') {
        lastTaskReport = now;
        reportPage(current[1], current[0], 'long-task', longest);
      }
      if (tasks.length > 60) tasks.splice(0, tasks.length - 60);
    }).observe({ type: 'longtask', buffered: true });
  } catch { /* Browser does not expose long tasks. */ }
}

function report(sample: BrowserExperience): void {
  const clientBuild = evidenceBuild();
  const id = randomId();
  if (clientBuild && id) {
    const source = navigator.webdriver ? 'automation' : tracingEnabled() ? 'diagnostic' : 'browser';
    enqueueExperience({ id, clientBuild, source, sample });
    return;
  }
  if (!tracingEnabled()) return;
  const wire = JSON.stringify(sample);
  const endpoint = apiUrl('/api/client-performance');
  try {
    if (navigator.sendBeacon?.(endpoint, new Blob([wire], { type: 'application/json' }))) return;
    void fetch(endpoint, { method: 'POST', credentials: 'include', keepalive: true,
      headers: { 'Content-Type': 'application/json' }, body: wire }).catch(() => undefined);
  } catch { /* Do not interrupt the application if observation is unavailable. */ }
}

export function resourceTimings(start: number) {
  return (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).flatMap(entry => {
    if (entry.startTime < start || entry.responseEnd < entry.startTime) return [];
    let url: URL;
    try { url = new URL(entry.name); } catch { return []; }
    const resource = url.origin === location.origin ? experienceResource(url.pathname) : null;
    if (!resource) return [];
    const protocol = EXPERIENCE_PROTOCOLS.find(p => entry.nextHopProtocol === p);
    const timed = entry.requestStart > 0 && entry.requestStart >= entry.startTime && entry.requestStart <= entry.responseEnd;
    const segment = (a: number, b: number) => timed && a > 0 && b >= a && b <= entry.requestStart;
    return [{ resource, startMs: entry.startTime - start, endMs: entry.responseEnd - start,
      ...(protocol && { protocol }),
      ...(timed && { beforeRequestMs: entry.requestStart - entry.startTime }),
      ...(segment(entry.domainLookupStart, entry.domainLookupEnd) && { dnsMs: entry.domainLookupEnd - entry.domainLookupStart }),
      ...(segment(entry.connectStart, entry.connectEnd) && { connectMs: entry.connectEnd - entry.connectStart }),
      firstByteMs: entry.responseStart > 0 ? entry.responseStart - entry.startTime : null,
      appMs: entry.serverTiming?.find(item => item.name === 'app')?.duration ?? null,
      ...(validHttpStatus(entry.responseStatus) ? { httpStatus: entry.responseStatus } : {}),
      bytes: entry.decodedBodySize }];
  }).sort((a, b) => b.endMs - a.endMs).slice(0, 8);
}

// Two animation frames bracket a paint opportunity. This measures input feedback,
// not completion of a network operation. Never inspect targets, key values or text.
function observeInput(route: ExperienceRoute, mark: PageMark, event: Event) {
  if (Array.from(surfaces.keys()).at(-1) !== mark || !event.isTrusted || document.visibilityState !== 'visible' || !view) return;
  const documentId = view;
  const start = event.timeStamp;
  const action = event.type === 'click' ? 'click' : 'input';
  window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
    if (document.visibilityState === 'visible') report({
      kind: 'interaction', view: documentId, visitId: mark.id, route, action,
      elapsedMs: Math.max(0, performance.now() - start), browserAt: Date.now(),
    });
  }));
}

// Keep the click origin through lazy imports. Matching keys stay in memory only.
let pendingAction: { route: ExperienceRoute; visit: string; start: number } | undefined;
export function beginExperience(route: ExperienceRoute, visit: string, start = performance.now()) {
  pendingAction = { route, visit, start };
}

export function useExperienceReady(route: ExperienceRoute, visit: string | null, ready: boolean,
  failed: boolean | ListReadFailure = false) {
  const mark = useRef<PageMark>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (visit === null || (!tracingEnabled() && !evidenceBuild())) return;
    const id = randomId();
    view ??= randomId();
    if (!id || !view) return;
    if (evidenceBuild()) resumeExperience();
    observeTasks();
    const nav = performance.getEntriesByType('navigation')[0];
    const isDocument = !measuredDocument && nav && new URL(nav.name).pathname === location.pathname;
    measuredDocument = true;
    const now = performance.now();
    const action = pendingAction?.route === route && pendingAction.visit === visit ? pendingAction : undefined;
    if (action) pendingAction = undefined;
    const matched = action && action.start <= now && now - action.start <= 60_000 ? action : undefined;
    const info: PageMark = { id, start: isDocument ? nav.startTime : matched?.start ?? now,
      from: isDocument ? 'navigation' : matched ? 'action' : 'route', done: document.visibilityState !== 'visible' };
    mark.current = info;
    surfaces.set(info, route);
    if (!info.done) reportPage(route, info, 'start');
    const wait = window.setTimeout(() => {
      if (!info.done && document.visibilityState === 'visible') reportPage(route, info, 'waiting');
    }, Math.max(0, STALL_MS - (performance.now() - info.start)));
    const input = (event: Event) => observeInput(route, info, event);
    const end = () => {
      if (info.done) return;
      info.done = true;
      reportPage(route, info, document.visibilityState === 'hidden' ? 'hidden' : 'abandoned');
    };
    const visibility = () => { if (document.hidden) end(); };
    window.addEventListener('pagehide', end);
    document.addEventListener('visibilitychange', visibility);
    document.addEventListener('click', input, true);
    document.addEventListener('input', input, true);
    return () => {
      window.removeEventListener('pagehide', end);
      document.removeEventListener('visibilitychange', visibility);
      document.removeEventListener('click', input, true);
      document.removeEventListener('input', input, true);
      window.clearTimeout(wait);
      end();
      if (mark.current === info) mark.current = undefined;
      surfaces.delete(info);
    };
  }, [route, visit, attempt]);

  useEffect(() => {
    const info = mark.current;
    if ((!ready && !failed) || !info || info.done) return;
    let frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(() => {
        if (info.done) return;
        info.done = true;
        reportPage(route, info, document.hidden ? 'hidden' : failed ? 'error' : 'ready', undefined,
          typeof failed === 'object' ? failed : undefined);
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [route, visit, ready, failed, attempt]);

  // A manual reread has its own action sample. Keep the original failed navigation.
  return () => {
    if (!visit) return;
    const info = mark.current;
    if (info && !info.done && failed) {
      info.done = true;
      reportPage(route, info, 'error', undefined, typeof failed === 'object' ? failed : undefined);
    }
    beginExperience(route, visit);
    setAttempt(n => n + 1);
  };
}

function reportPage(route: ExperienceRoute, mark: PageMark, phase: PagePhase, observedTask?: number, readFailure?: ListReadFailure) {
  view ??= randomId();
  if (!view) return;
  const now = performance.now();
  const longTasks = tasks.filter(task => task.startTime + task.duration >= mark.start).map(task => task.duration);
  report({ kind: 'page', route, phase, visitId: mark.id, view, from: mark.from, browserAt: Date.now(),
    ...(phase === 'error' && readFailure ? { readFailure } : {}),
    longestTaskMs: observedTask ?? (longTasks.length ? Math.max(...longTasks) : null),
    elapsedMs: observedTask ?? now - mark.start,
    resources: phase === 'start' ? [] : resourceTimings(observedTask === undefined ? mark.start : Math.max(mark.start, now - 10_000)) });
}

export function observeExperienceStream(path: string, startReason: StreamStart = 'initial') {
  const url = new URL(path, location.origin);
  const stream = url.origin === location.origin ? experienceStream(url.pathname) : null;
  const enabled = stream !== null && (tracingEnabled() || Boolean(evidenceBuild()));
  if (enabled) view ??= randomId();
  const trace = enabled && view ? randomId() : undefined;
  if (trace) url.searchParams.set(EXPERIENCE_TRACE_QUERY, trace);
  const started = performance.now();
  const startedHidden = Boolean(trace && document.visibilityState === 'hidden');
  let openedMs: number | null = null;
  let done = false;
  const reportStream = (phase: 'frame' | 'waiting' | 'error', firstFrameMs: number | null, parseMs: number | null,
    chars: number | null, interrupt?: StreamInterrupt) => {
    if (stream && trace && view && document.visibilityState === 'visible') {
      report({ kind: 'stream', stream, trace, view, phase, startReason, startedHidden, ...(interrupt && { interrupt }),
        openedMs, firstFrameMs, parseMs, chars, browserAt: Date.now() });
    }
  };
  const watch = trace ? window.setTimeout(() => reportStream('waiting', null, null, null), STALL_MS) : undefined;
  const stop = () => {
    done = true;
    if (watch !== undefined) window.clearTimeout(watch);
  };
  return {
    url: trace ? url.pathname + url.search : path,
    open() { openedMs = performance.now() - started; },
    frame<T>(body: unknown, decode: () => T): T {
      if (done || !trace) return decode();
      stop();
      const readAt = performance.now();
      try { return decode(); }
      finally {
        reportStream('frame', readAt - started, performance.now() - readAt, typeof body === 'string' ? body.length : null);
      }
    },
    error(interrupt: StreamInterrupt = 'transport') {
      if (!done) reportStream('error', null, null, null, interrupt);
      stop();
    },
    stop,
  };
}
