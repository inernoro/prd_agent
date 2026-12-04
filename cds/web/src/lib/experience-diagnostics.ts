import { useEffect, useRef } from 'react';
import { EXPERIENCE_TRACE_QUERY, experienceResource, experienceStream,
  type BrowserExperience, type ExperienceRoute } from '../../../src/shared/experience-diagnostics';
import { apiUrl } from '@/lib/api';

const STALL_MS = 5_000;
const TRACE_SETTING = 'cds:performance-trace';
const tasks: PerformanceEntry[] = [];
let observing = false;
let measuredDocument = false;
let view: string | undefined;
let visibleRoute: { route: ExperienceRoute; mark: PageMark } | undefined;
let lastTaskReport = -10_000;

type PageMark = { start: number; from: 'navigation' | 'route'; done: boolean };

function tracingEnabled(): boolean {
  const optIn = new URLSearchParams(location.search).get('cdsPerf');
  try {
    if (optIn === '1') sessionStorage.setItem(TRACE_SETTING, '1');
    if (optIn === '0') sessionStorage.removeItem(TRACE_SETTING);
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
      if (visibleRoute && longest >= 250 && now - lastTaskReport >= 10_000 && document.visibilityState === 'visible') {
        lastTaskReport = now;
        reportPage(visibleRoute.route, visibleRoute.mark, 'long-task', longest);
      }
      if (tasks.length > 60) tasks.splice(0, tasks.length - 60);
    }).observe({ type: 'longtask', buffered: true });
  } catch { /* Browser does not expose long tasks. */ }
}

function report(sample: BrowserExperience): void {
  const wire = JSON.stringify(sample);
  const endpoint = apiUrl('/api/client-performance');
  try {
    if (navigator.sendBeacon?.(endpoint, new Blob([wire], { type: 'application/json' }))) return;
    void fetch(endpoint, { method: 'POST', credentials: 'include', keepalive: true,
      headers: { 'Content-Type': 'application/json' }, body: wire }).catch(() => undefined);
  } catch { /* Do not interrupt the application if observation is unavailable. */ }
}

function resourceTimings(start: number) {
  return (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).flatMap(entry => {
    if (entry.startTime < start || entry.responseEnd < entry.startTime) return [];
    const url = new URL(entry.name);
    const resource = url.origin === location.origin ? experienceResource(url.pathname) : null;
    return resource ? [{ resource, startMs: entry.startTime - start, endMs: entry.responseEnd - start,
      firstByteMs: entry.responseStart > 0 ? entry.responseStart - entry.startTime : null,
      appMs: entry.serverTiming?.find(item => item.name === 'app')?.duration ?? null,
      bytes: entry.decodedBodySize }] : [];
  }).sort((a, b) => b.endMs - a.endMs).slice(0, 8);
}

export function useExperienceReady(route: ExperienceRoute, visit: string, ready: boolean): void {
  const mark = useRef<PageMark>();
  useEffect(() => {
    if (!tracingEnabled()) return;
    observeTasks();
    const nav = performance.getEntriesByType('navigation')[0];
    const isDocument = !measuredDocument && nav && new URL(nav.name).pathname === location.pathname;
    measuredDocument = true;
    const info = { start: isDocument ? nav.startTime : performance.now(),
      from: isDocument ? 'navigation' as const : 'route' as const, done: false };
    mark.current = info;
    visibleRoute = { route, mark: info };
    const wait = window.setTimeout(() => {
      if (!info.done && document.visibilityState === 'visible') reportPage(route, info, 'waiting');
    }, Math.max(0, STALL_MS - (performance.now() - info.start)));
    return () => {
      window.clearTimeout(wait);
      if (mark.current === info) mark.current = undefined;
      if (visibleRoute?.mark === info) visibleRoute = undefined;
    };
  }, [route, visit]);

  useEffect(() => {
    const info = mark.current;
    if (!ready || !info || info.done) return;
    const frame = window.requestAnimationFrame(() => {
      info.done = true;
      if (document.visibilityState === 'visible') reportPage(route, info, 'ready');
    });
    return () => window.cancelAnimationFrame(frame);
  }, [route, visit, ready]);
}

function reportPage(route: ExperienceRoute, mark: PageMark, phase: 'ready' | 'waiting' | 'long-task', observedTask?: number) {
  view ??= randomId();
  if (!view) return;
  const now = performance.now();
  const longTasks = tasks.filter(task => task.startTime + task.duration >= mark.start).map(task => task.duration);
  report({ kind: 'page', route, phase, view, from: mark.from, browserAt: Date.now(),
    longestTaskMs: observedTask ?? (longTasks.length ? Math.max(...longTasks) : null),
    elapsedMs: observedTask ?? now - mark.start,
    resources: resourceTimings(observedTask === undefined ? mark.start : Math.max(mark.start, now - 10_000)) });
}

export function observeExperienceStream(path: string) {
  const url = new URL(path, location.origin);
  const stream = url.origin === location.origin ? experienceStream(url.pathname) : null;
  const enabled = stream !== null && tracingEnabled();
  if (enabled) view ??= randomId();
  const trace = enabled && view ? randomId() : undefined;
  if (trace) url.searchParams.set(EXPERIENCE_TRACE_QUERY, trace);
  const started = performance.now();
  let openedMs: number | null = null;
  let done = false;
  const reportStream = (phase: 'frame' | 'waiting' | 'error', firstFrameMs: number | null, parseMs: number | null, chars: number | null) => {
    if (stream && trace && view && document.visibilityState === 'visible') {
      report({ kind: 'stream', stream, trace, view, phase, openedMs, firstFrameMs, parseMs, chars, browserAt: Date.now() });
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
    error() {
      if (!done) reportStream('error', null, null, null);
      stop();
    },
    stop,
  };
}
