import { createHash } from 'node:crypto';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import type { Browser, Page, Route } from 'playwright';
import { scrollEdgeScanDelayMs } from '../shared/scroll-edge.js';
import { designPixelDifference } from '../shared/design-pixels.js';
import { runDesignHandoffSteps } from './design-handoff-browser.js';
import type { DesignHandoffCase, DesignHandoffCaseResult } from '../shared/design-handoff.js';
import previewContract from '../shared/design-preview-contract.json' with { type: 'json' };
import { DESIGN_CAPTURE_PATHS, RELEASE_CAPTURE_PATH, designSmokeFailures, designViewports, isDesignRecordDelivery, type DesignRule, type DesignScreen,
  type DesignSmokeEnvironment, type DesignSmokeFailure, type DesignTheme } from '../shared/design-workspace.js';
import { designBrowserPath, designPrototypePageTimeoutMs, launchDesignBrowser, readPrototypeScreen } from './design-framework-browser.js';
import { designDigest, localDesignPath } from './design-package.js';
import { decorateDesignPrototype, designPrototypeCsp } from './design-prototype.js';
import { compareDesignObservations, designLayoutIssues, measureDesignPage, observeDesignRules } from './design-acceptance-observations.js';
import { rejectPlanning } from './engineering-planning-input.js';
import { archivedRecordRun, isRecordedDemoStep, prepareDesignFixtureSnapshot, type DesignFixtureSnapshot as FixtureSnapshot } from './design-acceptance-fixtures.js';

type PreviewBuildInput = { projectId: string; commit: string; preview: { pullRequest: number; url: string } };
type DesignBuild = { read: (file: string) => Promise<Buffer | undefined>; current: () => Promise<boolean> };
export type OpenDesignPreviewBuild = (input: PreviewBuildInput) => Promise<DesignBuild | undefined>;

export type ProgramCaptureInput = {
  prototype: Buffer; screen: DesignScreen; theme: DesignTheme; rules: DesignRule[];
  commit: string; projectId: string; preview?: PreviewBuildInput['preview'];
  version: { createdAt: string; delivery?: { files: Array<{ path: string }> } };
  comparisonImages?: Array<{ source: 'last' | 'production'; png: string; fixtureDigest: string }>;
  programCase?: DesignHandoffCase;
  measureSmoke?: boolean;
  /** Independent rechecks must render again instead of reading an earlier capture. */
  fresh?: boolean;
};
export type ProgramCapture = {
  fixtureDigest: string; reference: Buffer; implementation: Buffer;
  checks: ReturnType<typeof compareDesignObservations>; rules: ReturnType<typeof observeDesignRules>;
  readyMs?: number;
  smokeFailure?: DesignSmokeFailure;
  pixelDifference?: number;
  layoutIssues?: string[];
  comparisons?: Partial<Record<'last' | 'production', number>>;
  played?: { result: DesignHandoffCaseResult; image: string };
  /** Set when identical inputs were captured earlier and that result was used. */
  takenAt?: string;
};
export type DesignCaptureOutcome = { value: ProgramCapture | undefined } | { error: unknown };
export type DesignAcceptanceCapture = ((input: ProgramCaptureInput) => Promise<ProgramCapture | undefined>) & {
  readonly smokeEnvironment?: DesignSmokeEnvironment;
  /** Render several screens in a few shared browsers. A missing outcome was not attempted. */
  readonly batch?: (inputs: readonly ProgramCaptureInput[]) => Promise<Array<DesignCaptureOutcome | undefined>>;
};
type InstalledCaptureShared = { prototype: string; buildDigest: string } & Pick<ProgramCaptureInput, 'commit' | 'projectId' | 'version'>;
export type InstalledDesignCaptureRequest = InstalledCaptureShared & Omit<ProgramCaptureInput, 'prototype' | 'preview' | 'fresh'> & { kind: 'installed-acceptance' };
export type InstalledDesignCaptureJob = Pick<ProgramCaptureInput, 'screen' | 'theme' | 'rules' | 'comparisonImages' | 'programCase' | 'measureSmoke'>;
/** The prototype is compressed because several batches share one command pool with a fixed input budget. */
export type InstalledDesignCaptureBatch = Omit<InstalledCaptureShared, 'prototype'> & { kind: 'installed-acceptance-batch'; prototypeGzip: string;
  jobs: InstalledDesignCaptureJob[]; budgetMs: number };
export type EncodedCapture = Omit<ProgramCapture, 'reference' | 'implementation' | 'takenAt'> & { reference: string; implementation: string };
export type InstalledDesignCaptureReply = { ok: true; result: EncodedCapture }
  | { ok: false; code: string; message: string };

const renderOrigin = 'https://cds-design-implementation.invalid';
const snapshotLimit = 2 * 1024 * 1024;
/* How long to wait for a page before giving up on its picture. It is not the speed standard: the measured time is
 * compared with designSmokeLimits, so a slow host gives a slow answer instead of no picture at all. */
const captureTimeout = 15_000;
// The reference and the implementation each load and settle within their own limits.
const captureBrowserLifetimeMs = 2 * designPrototypePageTimeoutMs + 3 * captureTimeout;
const fixtureDigestOf = ({ responses, artifacts }: FixtureSnapshot) => designDigest(JSON.stringify({ responses, artifacts }));
const screenshotOptions = { animations: 'disabled', caret: 'hide', timeout: captureTimeout } as const;
const sceneParameters = ['tab', 'full', 'check', 'pane', 'panel', 'part', 'view', 'mode', 'side', 'status', 'log', 'demo', 'compare-screen', 'compare-slot'];
const recordDeliveryParameters = [...sceneParameters, 'fb', 'file', 'about'];
// Rounded subpixel borders can rasterize differently across compositor runs.
// Use the same software rendering path for the two images and their exact replay.
const evidenceRenderArgs = [
  '--disable-gpu', '--disable-gpu-compositing', '--disable-partial-raster',
  '--disable-skia-runtime-opts', '--force-color-profile=srgb', '--run-all-compositor-stages-before-draw',
];
// Waiting for every compositor stage makes pixels repeatable, but a page that swaps an embedded prototype can wait for ever:
// the page then draws no more frames and the next click never lands. Flows are judged by their steps, not by pixels.
const flowRenderArgs = evidenceRenderArgs.filter(arg => arg !== '--run-all-compositor-stages-before-draw');
const mimeTypes: Record<string, string> = {
  '.js': 'text/javascript', '.css': 'text/css', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon',
};

function acceptanceSceneQuery(url: URL) {
  const query = new URLSearchParams(url.searchParams);
  const tab = query.get('tab');
  if (isDesignRecordDelivery(query, url.hash)) {
    query.set('tab', 'log');
    query.set('log', 'delivery');
    if (query.get('full') === 'delivery') query.delete('full');
  } else if (tab === 'preview' || tab === null) {
    query.set('tab', 'delivery');
  } else if (tab === 'rationale' || tab === 'spec') {
    query.set('tab', 'notes');
  } else if (tab === 'delivery' && query.has('part') && !query.has('full')) {
    query.set('full', 'delivery');
  }
  return query;
}

function sameAcceptanceScene(target: URL, bound: URL, recordDelivery: boolean) {
  const expected = acceptanceSceneQuery(target);
  const actual = acceptanceSceneQuery(bound);
  const parameters = recordDelivery ? recordDeliveryParameters : sceneParameters;
  return parameters.every(name => actual.get(name) === expected.get(name))
    && (!recordDelivery || target.hash === bound.hash);
}

// Limit release evidence to the three read-only project views. A deep link
// opening an operation, a different environment or an order is a different scene.
function releaseView(url: URL) {
  const query = url.searchParams;
  if (url.hash || query.getAll('project').length !== 1 || query.getAll('view').length > 1
    || [...query.keys()].some(key => key !== 'project' && key !== 'view')) return;
  const view = query.get('view') ?? 'versions';
  return view === 'versions' || view === 'environments' || view === 'orders' ? view : undefined;
}

function hubReadySelector(target: URL) {
  return `[data-hub-root][data-hub-ready="${releaseView(target)}"]:not([aria-busy="true"])`;
}

const hubPath = '/api/releases/hub';
const hubFixturePath = (project: string) => hubPath + '?project=' + encodeURIComponent(project);

function recordDeliveryReady(target: URL) {
  const panel = '.dr-delivery .dw-delivery-panel';
  const part = target.searchParams.get('part');
  return (part === 'files' || part === 'feedback') && !target.searchParams.has('fb') && !target.hash
    ? `${panel} .dw-dl-parts [data-part="${part}"][aria-selected="true"]` : panel;
}

export async function takeScreenshot(page: Page) {
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('.dw-frame-loading')).some(element => {
    const box = element.getBoundingClientRect();
    return box.height > 0 && box.width > 0 && box.top < innerHeight && box.bottom > 0
      && getComputedStyle(element).visibility === 'visible';
  }), undefined, { timeout: captureTimeout });
  await page.evaluate(async scanDelayMs => {
    await document.fonts.ready;
    const images = Array.from(document.images).filter(image => {
      const box = image.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && box.left < innerWidth && box.right > 0
        && box.top < innerHeight && box.bottom > 0 && getComputedStyle(image).visibility === 'visible';
    });
    // Chromium can postpone lazy loads in a background capture context.
    for (const image of images) {
      if (image.loading === 'lazy') image.loading = 'eager';
    }
    await Promise.all(images.map(image => image.decode().catch(() => undefined)));
    // Give load/mutation listeners a frame to queue the scroll-edge scan. Its timer
    // can outlast two fast frames. Let the scan and the following paint finish on
    // both sides of the comparison, without changing the page or masking pixels.
    await new Promise(resolve => requestAnimationFrame(resolve));
    await new Promise(resolve => setTimeout(resolve, scanDelayMs));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, scrollEdgeScanDelayMs);
  return page.screenshot(screenshotOptions);
}

async function readDemoFixtures(page: Page, project: string, release: boolean): Promise<FixtureSnapshot> {
  return page.evaluate(async ({ project, snapshotLimit, hub }) => {
    const base = '/api/projects/' + project + '/design';
    const reader = {
      async read(path: string) {
        const response = await fetch(path);
        if (!response.ok) return undefined;
        const value = await response.text();
        if (value.length > snapshotLimit) throw new Error('Fixture exceeds size limit');
        return JSON.parse(value) as unknown;
      },
    };
    const paths = ['/api/auth/status', '/api/auth/public-status', '/api/instance-mode',
      '/api/cluster/identity/status', '/api/self-status', '/api/projects', '/api/design-review-notices',
      '/api/preview-access/notices', '/cds-instances.json',
      ...(hub ? [hub] : [base, base + '/reviewers', base + '/intake', base + '/boards'])];
    const responses = (await Promise.all(paths.map(async path => [path, await reader.read(path)] as [string, unknown])))
      .filter(([, value]) => value !== undefined);
    if (hub) {
      const data = responses.find(([path]) => path === hub)?.[1] as {
        project?: { id?: string }; environments?: unknown[]; versions?: unknown[]; orders?: unknown[];
      } | undefined;
      const projects = (responses.find(([path]) => path === '/api/projects')?.[1] as { projects?: { id?: string }[] } | undefined)?.projects;
      const auth = responses.find(([path]) => path === '/api/auth/status')?.[1] as { authenticated?: boolean; user?: unknown } | undefined;
      // The real CDS shell represents a signed-in session by user, while older demo fixtures use authenticated.
      const signedIn = auth?.user === undefined ? auth?.authenticated === true
        : auth.authenticated !== false && !!auth.user && typeof auth.user === 'object' && !Array.isArray(auth.user);
      if (!signedIn || !Array.isArray(projects) || projects.filter(p => p?.id === project).length !== 1
        || data?.project?.id !== project || ![data.versions, data.environments, data.orders].every(Array.isArray)
        || JSON.stringify(responses).length > snapshotLimit) throw new Error('Release fixture unavailable');
      return { responses, artifacts: {} };
    }
    const artifacts = (window as { __CDS_ARTIFACTS__?: Record<string, string> }).__CDS_ARTIFACTS__ ?? {};
    const workspace = responses.find(([path]) => path === base)?.[1] as {
      projectId?: string;
      designs?: Array<{ versions?: Array<{ delivery?: { files: Array<{ id: string; text: boolean }> } }> }>;
    } | undefined;
    if (workspace?.projectId !== project || !Array.isArray(workspace.designs)
      || !responses.some(([path]) => path === '/api/auth/status') || !responses.some(([path]) => path === '/api/projects')) {
      throw new Error('Fixture workspace unavailable');
    }
    const files = [...new Set(workspace.designs.flatMap(draft => (draft.versions ?? []).flatMap(version =>
      (version.delivery?.files ?? []).filter(file => file.text).map(file => file.id))))];
    for (const id of files.slice(0, 160)) {
      if (!/^[a-z0-9_.-]{1,160}$/i.test(id)) continue;
      const path = base + '/artifacts/' + id;
      const value = await reader.read(path + '?view=text&offset=0');
      if (value !== undefined) responses.push([path + '?view=text&offset=0', value]);
    }
    const demoTime = (window as { __CDS_NOW__?: number }).__CDS_NOW__;
    const snapshot = { responses, artifacts, ...(typeof demoTime === 'number' && Number.isFinite(demoTime) ? { now: demoTime } : {}) };
    if (Object.keys(artifacts).length > 240 || JSON.stringify(snapshot).length > snapshotLimit) {
      throw new Error('Fixture exceeds size limit');
    }
    return snapshot;
  }, { project, snapshotLimit, hub: release ? hubFixturePath(project) : undefined });
}

function fixtureAsset(value: unknown): { body: string; contentType: string } | undefined {
  if (typeof value !== 'string' || value.length > 320 * 1024) return undefined;
  const prefix = ['data:text/html;charset=utf-8,', 'data:image/svg+xml,', 'data:image/svg+xml;charset=utf-8,']
    .find(format => value.startsWith(format));
  if (!prefix) return undefined;
  const body = decodeURIComponent(value.slice(prefix.length));
  return prefix.startsWith('data:text/html')
    ? { body: decorateDesignPrototype(body), contentType: 'text/html; charset=utf-8' }
    : { body, contentType: 'image/svg+xml' };
}

async function openInstalledBuild(webDist: string, commit: string): Promise<DesignBuild | undefined> {
  const dist = await realpath(webDist).catch(() => undefined);
  if (!dist) return undefined;
  const read: DesignBuild['read'] = async file => {
    const path = await realpath(resolve(dist, file)).catch(() => undefined);
    return path?.startsWith(dist + sep) ? readFile(path).catch(() => undefined) : undefined;
  };
  return { read, current: async () => (await read('.build-sha'))?.toString('utf8').trim() === commit };
}

// Compare the actual installed output with the immutable renderer image without a host mount.
export async function fingerprintInstalledDesignBuild(webDist: string, commit: string): Promise<string | undefined> {
  const build = await openInstalledBuild(webDist, commit);
  if (!build || !await build.current() || !await build.read('index.html')) return undefined;
  const root = await realpath(webDist);
  const readAsset = build.read;
  const digest = createHash('sha256');
  async function visit(directory: string) {
    const entries = await readdir(resolve(root, directory), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const key = directory ? directory + '/' + entry.name : entry.name;
      // Source-mode installs add bookkeeping that is never served as a frontend asset.
      if (key === '.build-sha' || key === '.web-input-sha') continue;
      if (entry.isDirectory()) {
        await visit(key);
      } else {
        const file = entry.isFile() && await readAsset(key);
        if (!file) throw new Error('Invalid installed build asset');
        digest.update(JSON.stringify([key, designDigest(file)]) + '\n');
      }
    }
  }
  await visit('');
  return await build.current() ? digest.digest('hex') : undefined;
}

async function serveImplementation(route: Route, target: URL, build: DesignBuild, project: string, fixtures: FixtureSnapshot) {
  const request = route.request();
  const url = new URL(request.url());
  if (url.origin !== renderOrigin || request.method() !== 'GET') return route.abort();
  if (request.isNavigationRequest() && url.href === target.href.split('#')[0]) {
    const body = await build.read('index.html');
    return body ? route.fulfill({ body, contentType: 'text/html; charset=utf-8' }) : route.abort();
  }
  const name = url.pathname.replace(/^\/_cds(?=\/api\/)/, '');
  const base = '/api/projects/' + project + '/design';
  if (name.startsWith(base + '/artifacts/')) {
    const id = name.slice((base + '/artifacts/').length);
    if (!/^[a-z0-9_.-]{1,160}$/i.test(id)) return route.abort();
    if (url.searchParams.get('view') !== 'text') {
      const file = Object.hasOwn(fixtures.artifacts, id) ? fixtureAsset(fixtures.artifacts[id]) : undefined;
      if (!file) return route.fulfill({ status: 404 });
      return route.fulfill({ ...file, headers: { 'Content-Security-Policy': designPrototypeCsp, 'X-Content-Type-Options': 'nosniff' } });
    }
  }
  if (name.startsWith('/api/') || name === '/cds-instances.json') {
    const key = url.searchParams.get('view') === 'text'
      ? name + '?view=text&offset=' + (url.searchParams.get('offset') ?? '0') : name;
    const found = fixtures.responses.find(([path]) => path === key);
    return route.fulfill(found ? { json: found[1] } : { status: 404, json: { error: 'fixture_only' } });
  }
  const type = mimeTypes[extname(name)];
  if (!type || !/^\/(?:assets\/)?[a-z0-9_.-]+$/i.test(name)) return route.abort();
  const body = await build.read(name.slice(1));
  return body ? route.fulfill({ body, contentType: type }) : route.abort();
}

function isPlaywrightServiceWorkerBlockError(error: Error) {
  const message = "Failed to read the 'serviceWorker' property from 'Navigator': "
    + "Service worker is disabled because the context is sandboxed and lacks the 'allow-same-origin' flag.";
  if (error.name !== 'SecurityError' || error.message !== message) return false;
  // Playwright 1.61.0 injects its Service Worker guard without a source URL.
  // Page scripts can produce the same message, so also require the guard's exact call sites.
  const frames = error.stack?.split('\n').slice(1).map(line => line.trim());
  return frames?.length === 2 && frames[0] === 'at <anonymous>:3:15' && frames[1] === 'at <anonymous>:5:7';
}

export function designImplementationReadySelector(target: URL,
  screen: Pick<DesignScreen, 'readySelector' | 'entryReadySelector'>): string {
  if (screen.readySelector != null) return screen.readySelector;
  if (target.pathname === RELEASE_CAPTURE_PATH) return hubReadySelector(target);
  if (screen.entryReadySelector && !screen.entryReadySelector.startsWith('[data-cds-design-ready=')) {
    return screen.entryReadySelector;
  }
  const tab = target.searchParams.get('tab');
  if (target.searchParams.has('design')) {
    if (tab === 'accept') return '.dw-acceptance';
    if (tab === 'diff') return '.dw-compare';
    if (tab === 'need') return '.dw-need';
    return target.searchParams.get('part') ? '.dw-delivery-panel' : '.dw-head--draft';
  }
  if (target.searchParams.has('framework')) {
    // Match the requested board, not the shell that appears while its contents are still loading.
    const board = tab === 'rules' ? 'principles'
      : tab && ['principles', 'tokens', 'components', 'states', 'adoption', 'history'].includes(tab) ? tab : 'overview';
    return `.fw2-shell [data-fw-screen="${board}"], .dw-fw-head`;
  }
  return target.searchParams.has('brief') ? '.dw-brief' : '.dw-library';
}

async function readImplementation(browser: Browser, build: DesignBuild, target: URL, project: string,
  runtime: ProgramCaptureInput, fixtures: FixtureSnapshot, reference: Buffer, date: Date, expectRecordDelivery: boolean,
  onFailure: (message: string, smokeFailure?: DesignSmokeFailure) => void) {
  const { screen, theme } = runtime;
  const original = fixtures;
  const release = target.pathname === RELEASE_CAPTURE_PATH;
  const implementation = release ? fixtures : prepareDesignFixtureSnapshot(fixtures, project);
  const hub = release ? fixtures.responses.find(([path]) => path === hubFixturePath(project)) : undefined;
  const context = await browser.newContext({
    viewport: designViewports[screen.viewport], hasTouch: screen.viewport === 'phone', colorScheme: theme,
    locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce',
    offline: true, serviceWorkers: 'block', deviceScaleFactor: 1,
  });
  let problem = '无法打开已部署的实现页面。';
  let mainPending = true;
  let scriptError = false;
  let page: Page | undefined;
  const unavailable = (smokeFailure?: DesignSmokeFailure) => { onFailure(problem, smokeFailure); return undefined; };
  try {
    let blockedMutation = false;
    let readHub = false;
    let unavailableReleaseData = false;
    await context.route('**/*', route => {
      const request = route.request();
      const method = request.method();
      const url = new URL(request.url());
      const path = url.pathname.replace(/^\/_cds(?=\/api\/)/, '');
      if (method !== 'GET') {
        if (!release && method === 'POST' && url.origin === renderOrigin && !url.search && path === `/api/projects/${project}/design/viewed`) {
          // Acknowledge the read marker inside the isolated browser without storing it.
          return route.fulfill({ status: 204 });
        }
        blockedMutation = true;
        return route.abort();
      }
      // Never drop the project query for a release read. A periodic refresh
      // may send the ETag with "since", but it still uses the same snapshot.
      if (release && path.startsWith('/api/releases/')) {
        const query = url.searchParams;
        if (!hub || url.origin !== renderOrigin || path !== hubPath || request.frame() !== page?.mainFrame()
          || !['fetch', 'xhr'].includes(request.resourceType()) || query.get('project') !== project
          || query.getAll('project').length !== 1 || query.getAll('since').length > 1
          || [...query.keys()].some(k => k !== 'project' && k !== 'since')) {
          unavailableReleaseData = true;
          return route.abort();
        }
        readHub = true;
        return route.fulfill({ json: hub[1] });
      }
      return serveImplementation(route, target, build, project, implementation).catch(() => route.abort());
    });
    await context.addInitScript(value => {
      try { localStorage.setItem('cds_theme', value); } catch { /* sandboxed documents have no storage */ }
    }, theme);
    page = await context.newPage();
    page.on('pageerror', error => {
      if (!isPlaywrightServiceWorkerBlockError(error)) scriptError = true;
    });
    await page.clock.setFixedTime(implementation === original || implementation.now === undefined ? date : new Date(implementation.now));
    const loadStarted = performance.now();
    await page.goto(target.href, { timeout: captureTimeout, waitUntil: 'domcontentloaded' });
    // Reuse the implementation's ordinary entry controls. The browser has no connection to a write API.
    const entered = new URL(target);
    const deadline = Date.now() + (screen.entryTimeoutMs ?? Math.max(captureTimeout, previewContract.entryTimeoutMs));
    const remaining = () => Math.max(1, deadline - Date.now());
    // The record's ready control exists before leaving the page. Check both ends of a
    // declared cross-tab entry, without letting a successful click stand in for arrival.
    const archived = screen.entryActions?.includes('[data-accept-link]')
      && screen.readySelector === '.rt [data-next]' && screen.entryReadySelector
      ? archivedRecordRun(implementation, project, target) : undefined;
    let recordDestination: 'accept' | 'proof' | undefined;
    if (archived) {
      problem = '未找到记录页声明的后续计划入口。';
      await page.locator('css=' + screen.readySelector).first().waitFor({ state: 'visible', timeout: remaining() });
    }
    for (const [index, selector] of (screen.entryActions ?? []).entries()) {
      if (implementation !== original && isRecordedDemoStep(implementation, target, project, selector)) continue;
      problem = `实现页面第 ${index + 1} 步进入动作未完成。请核对控件、遮挡和稿件的进入时限。`;
      const control = page.locator('css=' + selector);
      const transition = await control.evaluate(node => {
        const comparison = node.closest('.dw-vs-row[data-compare-slot]');
        const topic = node.closest('[data-topic]')?.getAttribute('data-topic');
        return {
          action: node.getAttribute('data-action'),
          openAcceptance: node.matches('.rt [data-accept-link]'),
          proofRun: node.matches('[data-snapshot-proof]') ? node.closest('[data-archived-round]')?.getAttribute('data-archived-round') : null,
          nextScreen: node.closest('.dw-sp-thumbs') ? node.getAttribute('data-screen') : null,
          comparedScreen: comparison?.getAttribute('data-screen'),
          comparedSlot: comparison?.getAttribute('data-compare-slot'),
          recordFeedback: topic?.startsWith('f:') ? topic.slice(2) : undefined,
        };
      }, undefined, { timeout: remaining() });
      await control.click({ timeout: remaining() });
      if (transition.nextScreen) {
        entered.searchParams.set('screen', transition.nextScreen);
        entered.searchParams.delete('comment');
        await control.and(page.locator('[aria-current="step"]')).waitFor({ state: 'visible', timeout: remaining() });
      } else if (transition.action === 'history-timeline') {
        entered.searchParams.set('log', 'timeline');
        await page.locator('[data-history-view="timeline"]').waitFor({ state: 'visible', timeout: remaining() });
      } else if (transition.action === 'record-open' && transition.recordFeedback) {
        // The record opens the selected feedback in the embedded delivery panel.
        for (const key of ['full', 'file', 'about', 'compare', 'thread']) entered.searchParams.delete(key);
        entered.searchParams.set('tab', 'log');
        entered.searchParams.set('log', 'delivery');
        entered.searchParams.set('part', 'feedback');
        entered.searchParams.set('fb', transition.recordFeedback);
        entered.hash = '';
      } else if (archived && transition.openAcceptance && entered.searchParams.get('tab') === 'log') {
        for (const key of ['full', 'part', 'fb', 'file', 'about', 'compare', 'log', 'thread', 'recordProof']) entered.searchParams.delete(key);
        entered.searchParams.set('tab', 'accept');
        recordDestination = 'accept';
        problem = '验收历史摘要没有显示记录所指的同一轮。';
        await page.waitForFunction(id => document.querySelector('[data-archived-round]')?.getAttribute('data-archived-round') === id,
          archived, { timeout: remaining() });
      } else if (archived && recordDestination === 'accept' && transition.proofRun === archived) {
        for (const key of ['check', 'run', 'log', 'thread']) entered.searchParams.delete(key);
        entered.searchParams.set('tab', 'log');
        entered.searchParams.set('recordProof', archived);
        recordDestination = 'proof';
        problem = '同轮图证中的设计图或实拍未加载。';
        await page.waitForFunction(() => ['设计图', '实拍'].every(label => {
          const image = document.querySelector<HTMLImageElement>('dialog[aria-label="同轮图证"] img[alt="' + label + '"]');
          return image?.complete && image.naturalWidth > 0 && image.getClientRects().length > 0;
        }), undefined, { timeout: remaining() });
      } else if (transition.action === 'disable-method') {
        entered.searchParams.set('panel', 'disable-method');
        await page.locator('.dw-disable-dialog').waitFor({ state: 'visible', timeout: remaining() });
      } else if (transition.action === 'show-demo' && target.searchParams.has('check')) {
        entered.searchParams.set('demo', target.searchParams.get('check')!);
      } else if (transition.action === 'visual-open' && transition.comparedScreen && transition.comparedSlot) {
        entered.searchParams.set('compare-screen', transition.comparedScreen);
        entered.searchParams.set('compare-slot', transition.comparedSlot);
        await page.locator('.dw-vc').waitFor({ state: 'visible', timeout: remaining() });
      }
    }
    // A custom selector can narrow a view, but cannot replace its readiness,
    // project identity and fixture checks with a generic shell element.
    if (release) {
      problem = '发布中心未就绪。请核对当前提交的发布中心页面、演示项目和所选视图。';
      await page.locator(hubReadySelector(target)).waitFor({ state: 'visible', timeout: remaining() });
    }
    const ready = recordDestination ? screen.entryReadySelector! : designImplementationReadySelector(target, screen);
    problem = '实现页面在稿件的进入时限内未显示声明的就绪状态。';
    await page.locator('css=' + ready).first().waitFor({ state: 'visible', timeout: remaining() });
    if (expectRecordDelivery) {
      await page.locator('css=' + recordDeliveryReady(target)).first().waitFor({ state: 'visible', timeout: remaining() });
    }
    problem = '实现页面未显示指定版本，或页面内容仍在加载。';
    const expectedVersion = target.searchParams.get('version');
    if (target.searchParams.has('design') && expectedVersion) {
      await page.waitForFunction(version => document.querySelector<HTMLSelectElement>('.dw-version-select')?.value === version,
        expectedVersion, { timeout: captureTimeout });
    }
    await page.waitForFunction(() => document.fonts.status === 'loaded'
      && !Array.from(document.querySelectorAll('[data-content-loading],.dw-frame[data-preview-state="loading"]'))
        .some(element => element.getClientRects().length > 0), undefined, { timeout: captureTimeout });
    entered.searchParams.sort();
    const implementationPage = page;
    const samePage = () => {
      const current = new URL(implementationPage.url());
      current.searchParams.sort();
      return current.href === entered.href;
    };
    problem = '实现页面的实际地址或预览状态与稿件声明的画面不一致。';
    if (!samePage() || await page.locator('.dw-frame[data-preview-state="failed"]').count()) return unavailable('content');
    const releaseReady = async () => readHub && !blockedMutation && !unavailableReleaseData
      && await implementationPage.locator(hubReadySelector(target)).isVisible()
      && !await implementationPage.locator('[data-hub-error],[data-project-missing]').count();
    if (release && !await releaseReady()) {
      problem = '发布中心未按演示项目读取只读数据，或出现未提供的发布操作。请核对稿件中的发布中心数据。';
      return unavailable('content');
    }
    mainPending = false;
    const readyMs = Math.round(performance.now() - loadStarted);
    problem = '已进入目标实现画面，截图或测量未完成。';
    const image = await takeScreenshot(page);
    const difference = await page.evaluate(designPixelDifference, {
      before: `data:image/png;base64,${reference.toString('base64')}`, after: `data:image/png;base64,${image.toString('base64')}`,
    });
    const observed = await measureDesignPage(page, theme);
    problem = '取证期间实现页面离开了目标地址。';
    const comparisons: ProgramCapture['comparisons'] = {};
    const fixtureDigest = fixtureDigestOf(fixtures);
    for (const { source, png, fixtureDigest: beforeDigest } of runtime.comparisonImages ?? []) {
      if (fixtureDigest !== beforeDigest) continue;
      const measured = await page.evaluate(designPixelDifference, {
        before: 'data:image/png;base64,' + png, after: 'data:image/png;base64,' + image.toString('base64'),
      }).catch(() => undefined);
      if (measured) comparisons[source] = measured.area;
    }
    if (!samePage() || (release && !await releaseReady())) return unavailable();
    const smokeFailure = scriptError ? 'script' as const : undefined;
    let played: ProgramCapture['played'];
    if (runtime.programCase) {
      blockedMutation = false;
      const outcome = await runDesignHandoffSteps(page, page.mainFrame(), runtime.programCase);
      const result = blockedMutation || unavailableReleaseData ? { caseId: runtime.programCase.id, status: 'unavailable' as const, code: 'host-capability' as const } : outcome;
      const screenshot = await takeScreenshot(page).catch(() => undefined);
      if (screenshot && screenshot.length <= 1536 * 1024) played = { result, image: screenshot.toString('base64') };
    }
    return { observed, image, pixelDifference: difference.area, readyMs, comparisons, played, smokeFailure };
  } catch (error) {
    const onImplementation = browser.isConnected() && page && !page.isClosed() && page.url().startsWith(renderOrigin + '/');
    const smokeFailure = onImplementation && (scriptError ? 'script' : mainPending && (error as Error)?.name === 'TimeoutError' ? 'content' : undefined);
    return unavailable(smokeFailure || undefined);
  } finally {
    await context.close();
  }
}

export function createDesignAcceptanceBrowser(webDist: string, executablePath?: string,
  openPreviewBuild?: OpenDesignPreviewBuild, launchBrowser = launchDesignBrowser,
  smokeEnvironment: DesignSmokeEnvironment = 'browser'): DesignAcceptanceCapture | undefined {
  const executable = designBrowserPath(executablePath);
  if (!executable) return undefined;
  const capture: DesignAcceptanceCapture = async input => {
    const { prototype, screen, theme, version, projectId, commit, rules, preview } = input;
    const accepted = new Set(version.delivery?.files.map(file => file.path));
    if (!accepted.has('src/fixtures.ts') || !accepted.has('src/data-design.ts')) {
      return rejectPlanning(422, 'design_capture_missing_fixture', '设计方需补齐稿件的两份虚构演示数据源。');
    }
    const demoPath = screen.route.replace(/^#/, '');
    localDesignPath(demoPath.split(/[?#]/, 1)[0]);
    if (!demoPath || !screen.impl) return undefined;
    const target = new URL(demoPath, renderOrigin);
    const project = target.searchParams.get('project') ?? '';
    const bound = new URL(screen.impl, renderOrigin);
    const release = target.pathname === RELEASE_CAPTURE_PATH;
    if (!DESIGN_CAPTURE_PATHS.includes(target.pathname) || target.origin !== renderOrigin
      || bound.pathname !== target.pathname || bound.origin !== renderOrigin
      || project === projectId || !/^[a-z0-9-]{1,100}$/.test(project)) {
      return rejectPlanning(422, 'design_capture_invalid_scene', '设计方需提供不同于实际项目的演示场景，且与实现绑定使用同一入口。');
    }
    const recordDelivery = !release && isDesignRecordDelivery(target.searchParams, target.hash);
    if (release) {
      if (!releaseView(target)) {
        return rejectPlanning(422, 'design_capture_invalid_scene', '发布中心演示须指向一个虚构项目的版本、环境或发布单视图。');
      }
      if (!screen.impl.startsWith(RELEASE_CAPTURE_PATH + '?') || bound.searchParams.get('project') !== projectId
        || releaseView(bound) !== releaseView(target)) {
        return rejectPlanning(422, 'design_capture_binding_mismatch', '发布中心须显式绑定当前项目的同一视图。');
      }
    } else if (bound.href !== target.href && (bound.searchParams.get('project') !== projectId
      || !sameAcceptanceScene(target, bound, recordDelivery))) {
      return rejectPlanning(422, 'design_capture_binding_mismatch', '实现方需核对绑定的页签或面板，与稿件演示场景对齐后再运行。');
    }
    const date = new Date(version.createdAt);
    if (!Number.isFinite(date.valueOf())) return undefined;
    const build = preview ? await openPreviewBuild?.({ projectId, commit, preview }) : await openInstalledBuild(webDist, commit);
    if (!build || !await build.current()) {
      if (preview) return rejectPlanning(409, 'design_capture_preview_build_unavailable', '当前 PR 预览的 CDS 构建无法核对。请从同一提交部署受管的 CDS 预览后重试。');
      return undefined;
    }
    const browser = await launchBrowser(executable, input.programCase ? flowRenderArgs : evidenceRenderArgs);
    const expires = setTimeout(() => { void browser.close().catch(() => {}); }, captureBrowserLifetimeMs);
    try {
      let referenceFailure = '原型未到达声明画面。';
      let referenceTimedOut = false;
      let missingHub = false;
      const prior = await readPrototypeScreen(browser, decorateDesignPrototype(prototype.toString('utf8')), screen, theme,
        async page => {
          missingHub = release;
          const fixtures = await readDemoFixtures(page, project, release);
          missingHub = false;
          const image = await takeScreenshot(page);
          return { fixtures, observed: await measureDesignPage(page), image };
        }, date, (message, timedOut) => { referenceFailure = message; referenceTimedOut = timedOut; });
      if (!prior && missingHub) {
        return rejectPlanning(422, 'design_capture_missing_fixture', '请在原型中提供同一虚构项目的登录状态、项目列表和发布中心只读数据（/api/releases/hub）。');
      }
      if (!prior) return rejectPlanning(422, referenceTimedOut ? 'design_capture_reference_timeout'
        : 'design_capture_reference_unavailable', referenceFailure);
      // An explicit record entry must render the embedded panel. Older bindings can still use the original overlay.
      const expectRecordDelivery = recordDelivery && [target, bound].some(url => url.searchParams.get('tab') === 'log');
      let implementationFailure = '实现未到达同数据画面。';
      let smokeFailure: DesignSmokeFailure | undefined;
      const actual = await readImplementation(browser, build, target, project, input, prior.fixtures, prior.image, date,
        expectRecordDelivery, (message, failure) => { implementationFailure = message; smokeFailure = failure; });
      if (!await build.current()) return rejectPlanning(409, 'design_capture_commit_changed', '实现提交在截图时变化，请创建新的验收运行。');
      if (!actual) return smokeFailure && input.measureSmoke
        ? rejectPlanning(422, 'design_capture_smoke_' + smokeFailure, designSmokeFailures[smokeFailure])
        : rejectPlanning(422, 'design_capture_implementation_unavailable', implementationFailure);
      return { fixtureDigest: fixtureDigestOf(prior.fixtures), reference: prior.image, implementation: actual.image,
        checks: compareDesignObservations(prior.observed, actual.observed, actual.pixelDifference, theme === 'light' && screen.themes.includes('dark')),
        rules: observeDesignRules(rules, actual.observed), readyMs: actual.readyMs, pixelDifference: actual.pixelDifference,
        layoutIssues: designLayoutIssues(actual.observed, prior.observed),
        comparisons: actual.comparisons, played: actual.played, smokeFailure: actual.smokeFailure };
    } finally {
      clearTimeout(expires);
      await browser.close().catch(() => {});
    }
  };
  return Object.assign(capture, { smokeEnvironment });
}
