import type { BrowserArea, BrowserFailure } from '../../../src/shared/healing';

type Observation = { area: BrowserArea; code: BrowserFailure; projectId?: string };
let endpoint: string | null | undefined;
let waiting: Observation[] = [];
const reported = new WeakSet<object>();
const sent = new Map<string, number[]>();

function areaFor(path: string, query: URLSearchParams): BrowserArea {
  if (/^\/branch-(panel|relations)(\/|$)/.test(path) || (path.startsWith('/branches/') && query.has('branch'))) return 'branch-detail';
  if (/^\/(?:project-list|projects)(\/|$)/.test(path)) return 'projects';
  if (/^\/(?:branches|branch-list)(\/|$)/.test(path)) return 'branches';
  if (/^\/status(\/|$)/.test(path)) return 'status';
  if (/^\/design/.test(path)) return 'design';
  if (/^\/(?:deployments|releases|release-center|release-console)/.test(path)) return 'deployments';
  if (/^\/(?:settings|cds-settings)/.test(path)) return 'settings';
  return 'other';
}

// Do not use apiRequest here. A failed observation must never observe itself.
function send(observation: Observation) {
  if (!endpoint) return;
  try {
    void fetch(endpoint, {
      method: 'POST', credentials: 'same-origin', keepalive: true, referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(observation),
    }).catch(() => undefined);
  } catch { /* reporting is always best effort */ }
}

export function setHealingEndpoint(url: string | null) {
  endpoint = url;
  waiting.forEach(send);
  waiting = [];
}

export function observeBrowserFailure(code: BrowserFailure, error?: unknown) {
  try { record(code, error); } catch { /* even an exceptional rejection payload must not break the page */ }
}

function record(code: BrowserFailure, error?: unknown) {
  if (typeof window === 'undefined' || endpoint === null) return;
  if (error && typeof error === 'object') {
    const name = (error as { name?: string }).name;
    if (name === 'AbortError' || name === 'ApiError' || reported.has(error)) return;
    reported.add(error);
  }
  const { pathname = '', search } = window.location;
  const query = new URLSearchParams(search);
  if (/^\/status\/?$/.test(pathname) && query.get('view') === 'healing') return;
  const area = areaFor(pathname, query);
  // Only known project routes supply an identifier. Never forward the path, query, error or stack.
  const projectId = /^\/(?:branches|settings|status)\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,95})\/?$/.exec(pathname)?.[1];
  const key = area + '/' + code;
  const now = Date.now();
  const recent = (sent.get(key) ?? []).filter(t => t > now - 60_000);
  if (recent.length >= 10) return;
  sent.set(key, [...recent, now]);
  if (endpoint) send({ area, code, projectId });
  else if (waiting.length < 10) waiting.push({ area, code, projectId });
}

export function observeTransportFailure(url: string, error?: unknown) {
  if (!/^\/(?:_cds\/)?api\//.test(url)
    || /\/api\/(?:healing|client-performance|client-events|cds-system\/diagnostics\/browser-evidence)(?:[/?]|$)/.test(url)) {
    if (error && typeof error === 'object') reported.add(error);
    return;
  }
  observeBrowserFailure(error === undefined ? 'gateway' : 'network', error);
}

export function installBrowserObservations() {
  window.addEventListener('error', event => {
    if (event.error) observeBrowserFailure('script', event.error);
  });
  window.addEventListener('unhandledrejection', event => observeBrowserFailure('promise', event.reason));
}
