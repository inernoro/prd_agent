import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import express from 'express';
import { BSON } from 'mongodb';
import { chromium, errors, type Browser, type Page } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDesignWorkspaceRouter } from '../../src/routes/design-workspace.js';
import { AcceptanceTaskService } from '../../src/services/acceptance-tasks.js';
import { createDesignAcceptanceBrowser, designImplementationReadySelector, takeScreenshot, type DesignAcceptanceCapture, type OpenDesignPreviewBuild } from '../../src/services/design-acceptance-browser.js';
import { designBrowserPath, readPrototypeScreen } from '../../src/services/design-framework-browser.js';
import { runDesignHandoff, type DesignHandoffExecutor } from '../../src/services/design-handoff-browser.js';
import { DesignWorkspaceService, designRecheckAttempts, type DesignActor, type DesignWorkspaceCommit } from '../../src/services/design-workspace.js';
import { PlanningError } from '../../src/services/engineering-planning-input.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';
import { StateService } from '../../src/services/state.js';
import type { DesignVisualChecks } from '../../src/shared/design-visual.js';
import type { DesignRun, DesignVersion } from '../../src/shared/design-workspace.js';
import { crc32 } from '../../src/utils/zip.js';

const projectId = 'fixture-program-proof';
const designId = 'DSN-program-proof';
const runId = 'RUN-program-proof';
const commit = 'c'.repeat(40);
const frozenAt = '2026-11-25T02:00:00.000Z';
const previewUrl = 'https://fixture-proof.test/';
const privatePreview = { pullRequest: 184, url: 'https://private-preview.test/' };
const implementation = '/design?screen=main';
const slot = 'desktop-light';
const comparison = { screenId: 'main', slot };
const fixtureDigest = 'f'.repeat(64);
const dataset = '9'.repeat(64);
const demoData = { files: ['src/fixtures.ts', 'src/data-design.ts'], sha256: dataset };
const provenance = { dataset, commit, capturedBy: 'cds' };
const prototype = Buffer.from('<main data-ready="fixture">合成验收原型</main>');
const implementer: DesignActor = {
  kind: 'human', id: 'implementer', label: '合成实现成员', permissions: ['read', 'write', 'approve'],
};
const designer: DesignActor = {
  kind: 'human', id: 'designer', label: '合成设计成员', permissions: ['read', 'write', 'approve'],
};
const designCredential: DesignActor = {
  ...designer, kind: 'agent', permissions: ['read', 'write'], gitPublishOnly: true,
};
const member: DesignActor = { ...implementer, label: '合成项目成员', id: 'member' };
const notApplicable = { applicable: false, reason: '这个合成稿件只验证程序证据门槛。' };
const directories: string[] = [];
const checks: DesignVisualChecks = {
  'V-01': { status: 'passed', evidence: '页头、标签、主体、浮层与底部同处对应区域。' },
  'V-02': { status: 'passed', evidence: '同排按钮 y 坐标偏差 0 px。' },
  'V-03': { status: 'passed', evidence: '浮层与内容重叠面积 0 px。' },
  'V-04': { status: 'passed', evidence: '实测宽度 1280 px，横向溢出 0 px。' },
  'V-05': { status: 'passed', evidence: '合成页面正文无原样内容。' },
  'V-06': { status: 'passed', evidence: '徽标和列表均为同样的数据。' },
  'V-07': { status: 'passed', evidence: '夹具正文与背景对比度为 5.2。' },
  'V-08': { status: 'passed', evidence: '当前视口画面的主体完整显示。' },
  'V-09': { status: 'passed', evidence: '画面显示清单已加载状态。' },
  'V-10': { status: 'passed', evidence: '合成清单完整显示长标题。' },
};

function screenshot() {
  const chunk = (name: string, data: Buffer) => {
    const bytes = Buffer.alloc(data.length + 12);
    bytes.writeUInt32BE(data.length);
    bytes.write(name, 4);
    data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, data.length + 8)), data.length + 8);
    return bytes;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1280, 0);
  header.writeUInt32BE(800, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((1280 * 3 + 1) * 800))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

function observed() {
  const pixels = screenshot();
  return {
    fixtureDigest, reference: pixels, implementation: pixels, checks,
    rules: { 'A-1': { status: 'passed' as const, actual: '实际宽度 1280 px，横向溢出 0 px。' } },
  };
}

afterEach(async () => {
  const finished = directories.splice(0);
  await Promise.all(finished.map(directory => rm(directory, { recursive: true, force: true })));
});

function published(version: number): DesignVersion {
  const acceptance: DesignVersion['acceptance'] = [{
    id: 'A-1', rule: '主区无横向溢出', how: 'measure', priority: 'high',
    screenId: 'main', slots: ['desktop-light'], expected: '检查：主区宽度不超过视口。',
  }];
  if (version >= 22) acceptance.push({
    id: 'A-71', rule: '对照证据来自程序', how: 'human', priority: 'high',
    screenId: 'main', slots: ['desktop-light'],
    expected: '证据只认程序产生的。同一份演示数据和提交。签收前设计方独立重跑。',
  });
  return {
    version, title: '程序取证合成稿件', sourceCommit: 'a'.repeat(40), sha256: 'd'.repeat(64),
    prototypeId: 'test-prototype', createdAt: frozenAt, publisher: { id: designer.id, label: designer.label },
    prototypeSha256: createHash('sha256').update(prototype).digest('hex'),
    acceptanceMode: 'objective',
    ...(version === 23 ? { demoData, goals: [{ id: 'G-01', goal: '完整显示主区', doneWhen: '主区滑动正常。', items: ['A-1'] }] } : {}),
    acceptancePlan: { mece: notApplicable, compare: notApplicable, visual: notApplicable, regress: notApplicable },
    screens: [{ id: 'main', name: '主区', route: '#main', viewport: 'desktop', themes: ['light'], impl: implementation }],
    acceptance, rationale: '合成的验收范围。', spec: {}, tags: [], decisionIds: [], resolves: {},
  };
}

async function setup(version = 22, captureAcceptance?: DesignAcceptanceCapture,
  options: { bothThemes?: boolean; unbound?: boolean; privatePreview?: boolean; scoped?: boolean; visual?: boolean; programPrototype?: Buffer;
    handoffCheck?: DesignHandoffExecutor; declaredDataset?: boolean; scopedProbe?: boolean; framework?: string;
    seedProgramEvidence?: boolean;
    scenes?: NonNullable<DesignVersion['handoffPlan']>['cases'] } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cds-design-evidence-'));
  directories.push(directory);
  const store = new FileProjectRevisionStore<DesignWorkspaceCommit>(directory);
  const draft = published(version);
  if (options.framework) draft.framework = options.framework;
  if (options.declaredDataset) draft.demoData = demoData;
  if (options.scenes) draft.handoffPlan = { cases: options.scenes };
  const source = options.programPrototype ?? prototype;
  if (options.scoped) {
    draft.acceptancePlan = { ...draft.acceptancePlan, compare: { applicable: true } };
    if (options.scopedProbe !== false) draft.acceptance[0].probe = { type: 'horizontal-overflow' };
  }
  if (options.visual) draft.acceptancePlan = { ...draft.acceptancePlan, visual: { applicable: true } };
  if (options.programPrototype) {
    draft.prototypeSha256 = createHash('sha256').update(source).digest('hex');
    draft.screens[0] = { ...draft.screens[0], route: '#/design?project=fixture-virtual',
      impl: '/design?project=' + projectId, entryReadySelector: 'main[data-ready]' };
    draft.delivery = { archiveId: 'fixture-archive', archiveRoot: '', warnings: [],
      files: demoData.files.map(file => ({ id: file, path: file, kind: 'source', size: 0, sha256: dataset, text: true })) };
  }
  if (options.unbound) draft.screens[0] = { ...draft.screens[0], route: '#/design?project=fixture-virtual', impl: null };
  if (options.bothThemes) {
    draft.screens[0].themes.push('dark');
    draft.acceptance[0].slots = ['desktop-light', 'desktop-dark'];
  }
  const run: DesignRun = {
    id: runId, version, target: 'installed', commit, previewUrl, createdAt: frozenAt, verdict: 'passed', issues: {},
    ...(options.seedProgramEvidence ? {
      programEvidence: {
        'main/desktop-light': { commit, fixtureDigest, digest: 'a'.repeat(64), by: implementer.id, at: frozenAt },
      },
    } : {}),
    cells: draft.acceptance.flatMap(rule => rule.slots.map(slot => ({
      itemId: rule.id, slot,
      ...(version === 23 ? { status: 'unverified' as const, actual: '待程序取证。' } : {
        status: 'passed' as const, actual: '合成旧式手工验收结果', recordedBy: implementer.label, imageId: 'manual-shot',
        measured: { width: 1280, height: 800, theme: slot.endsWith('-light') ? 'light' as const : 'dark' as const, path: implementation },
      }),
    }))),
  };
  await store.append({
    projectId, revision: 1,
    request: { key: 'published', fingerprint: 'published', result: { type: 'fixture' } },
    assets: [{ id: draft.prototypeId, mime: 'text/html', base64: source.toString('base64') }],
    design: { id: designId, version: draft, frozen: version, run,
      ...(options.privatePreview ? { pullRequest: privatePreview.pullRequest } : {}) },
  });
  let installedCommit = commit;
  let previewBuild = { commit, url: privatePreview.url };
  let acceptanceTasks: AcceptanceTaskService | undefined;
  if (options.scoped) {
    const state = new StateService(path.join(directory, 'acceptance-state.json'));
    state.load();
    state.addProject({ id: projectId, slug: projectId, name: '合成取证项目', kind: 'git', createdAt: '', updatedAt: '' });
    await state.flush();
    acceptanceTasks = new AcceptanceTaskService(state);
  }
  const service = new DesignWorkspaceService(store, {
    ...(captureAcceptance && { captureAcceptance }),
    ...(options.handoffCheck && { handoff: { check: options.handoffCheck } }),
    ...(acceptanceTasks && { acceptanceTasks }),
    resolveInstalled: async id => id === projectId && !options.privatePreview ? { commit: installedCommit, url: previewUrl } : undefined,
    resolvePreview: async (id, number, expectedCommit) => options.privatePreview && id === projectId
      && number === privatePreview.pullRequest && (!expectedCommit || expectedCommit === previewBuild.commit) ? previewBuild : undefined,
  });
  let sequence = 0;
  return {
    store,
    service,
    acceptanceTasks,
    deploy(nextCommit: string) { installedCommit = nextCommit; },
    publishPreview(next: { commit: string; url: string }) { previewBuild = next; },
    async startPreview(scope?: 'all' | 'changed', requestId = `proof-${++sequence}`, targetVersion = version) {
      const started = await service.command(projectId, implementer, {
        type: 'acceptance.start', designId, requestId, version: targetVersion, pullRequest: privatePreview.pullRequest, commit: previewBuild.commit,
        ...(scope && { scope }),
      });
      return { ...comparison, runId: started.result.runId };
    },
    command(type: string, actor = implementer, fields: Record<string, unknown> = {}) {
      return service.command(projectId, actor, { designId, runId, type, requestId: `proof-${++sequence}`, ...fields });
    },
    async entry() {
      return (await service.workspace(projectId, implementer)).designs[0];
    },
  };
}

async function withDesignApi(service: DesignWorkspaceService, actors: Record<string, DesignActor>,
  exercise: (post: (endpoint: string, actor: string, body: Record<string, unknown>) => Promise<Response>) => Promise<void>) {
  const app = express();
  app.use('/api', createDesignWorkspaceRouter({
    service,
    resolveAccess: (req, id) => id === projectId ? actors[req.get('x-draft-member') ?? ''] ?? null : null,
  }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/${projectId}/design`;
    await exercise((endpoint, actor, body) => fetch(origin + endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-draft-member': actor },
      body: JSON.stringify(body),
    }));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

async function expectRecheckStatus(response: Response, expected: 200 | 201) {
  if (response.status === expected) return;
  // Keep stage codes from the API. Never log a response body, preview URL or recorded evidence.
  const body: unknown = await response.json().catch(() => null);
  const code = body && typeof body === 'object' && 'error' in body ? body.error : null;
  const reason = typeof code === 'string' && /^design_[a-z_]{1,72}$/.test(code) ? code : 'unknown';
  expect(response.status, 'acceptance.recheck ' + reason).toBe(expected);
}

it('独立复验失败时保留取证阶段，省略响应正文和不受支持的字段', async () => {
  const payload = { error: 'design_capture_reference_timeout', message: 'PRIVATE_DETAIL' };
  const error = await expectRecheckStatus(Response.json(payload, { status: 422 }), 201).catch(e => e);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toContain('design_capture_reference_timeout');
  expect(error.message).not.toContain('PRIVATE_DETAIL');
  const invalid = Response.json({ error: 'unexpected/PRIVATE_DETAIL' }, { status: 422 });
  await expect(expectRecheckStatus(invalid, 200)).rejects.toThrow('acceptance.recheck unknown');
  await expect(expectRecheckStatus(new Response('PRIVATE_DETAIL', { status: 500 }), 200)).rejects.not.toThrow('PRIVATE_DETAIL');
});

async function recheckOverHttp(service: DesignWorkspaceService, selectedRunId = runId) {
  await withDesignApi(service, { publisher: designCredential }, async post => {
    const request = () => post('/acceptance/recheck', 'publisher', {
      type: 'acceptance.recheck', requestId: 'recheck-over-http', designId, runId: selectedRunId, ...comparison,
    });
    const recorded = await request();
    await expectRecheckStatus(recorded, 201);
    expect(recorded.headers.get('cache-control')).toBe('private, no-store');
    const result = await recorded.json();
    expect(result).toMatchObject({ reused: false, result: { type: 'acceptance.recheck', designId, runId: selectedRunId, ...comparison } });
    const replay = await request();
    await expectRecheckStatus(replay, 200);
    expect(await replay.json()).toEqual({ ...result, reused: true });
  });
}

describe('V28 记录中的反馈和资料取证', () => {
  it('只解码视口内的图片，并在解码前触发可见图片的懒加载', async () => {
    const picture = (left: number, top: number) => {
      const box = { left, top, width: 20, height: 20, right: left + 20, bottom: top + 20 };
      return { loading: 'lazy', decode: vi.fn(async () => undefined), getClientRects: () => [box], getBoundingClientRect: () => box };
    };
    const image = picture(30, 30);
    const loadingAtDecode: string[] = [];
    image.decode.mockImplementation(async () => { loadingAtDecode.push(image.loading); });
    const above = picture(30, -80);
    const outside = picture(1600, 30);
    const hidden = picture(80, 80);
    const bytes = Buffer.from('fixture-image');
    const page = {
      waitForFunction: vi.fn(async () => undefined),
      evaluate: async (read: (delay: number) => Promise<void>, delay: number) => read(delay),
      screenshot: vi.fn(async () => bytes),
    } as unknown as Page;
    vi.stubGlobal('innerWidth', 1280);
    vi.stubGlobal('innerHeight', 800);
    vi.stubGlobal('document', { fonts: { ready: Promise.resolve() }, images: [image, above, outside, hidden] });
    vi.stubGlobal('getComputedStyle', (probe: typeof image) => ({ visibility: probe === hidden ? 'hidden' : 'visible' }));
    vi.stubGlobal('requestAnimationFrame', (read: FrameRequestCallback) => { read(0); return 1; });
    try {
      await expect(takeScreenshot(page)).resolves.toBe(bytes);
      expect(image.loading).toBe('eager');
      expect(loadingAtDecode).toEqual(['eager']);
      expect(above.decode).not.toHaveBeenCalled();
      expect(outside.decode).not.toHaveBeenCalled();
      expect(hidden.decode).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('图片就绪后等弹窗滚动渐隐扫描及绘制完成再取证，快帧率下也不会拍到上一帧', async () => {
    vi.useFakeTimers();
    const stages: string[] = [];
    const picture = {
      loading: 'eager',
      getBoundingClientRect: () => ({ width: 50, height: 40, left: 0, top: 0, right: 50, bottom: 40 }),
      async decode() {
        // A media load can queue the full scan at the very end of image decoding.
        await new Promise(resolve => setTimeout(resolve, 30));
        setTimeout(() => requestAnimationFrame(() => {
          stages.push('scanned');
          requestAnimationFrame(() => stages.push('painted'));
        }), 80);
      },
    };
    const page = {
      waitForFunction: async () => true,
      evaluate: async (read: (delay: number) => Promise<void>, delay: number) => read(delay),
      screenshot: async () => { stages.push('captured'); return Buffer.from('image'); },
    } as unknown as Page;
    vi.stubGlobal('innerWidth', 1280);
    vi.stubGlobal('innerHeight', 800);
    vi.stubGlobal('document', { fonts: { ready: Promise.resolve() }, images: [picture] });
    vi.stubGlobal('getComputedStyle', () => ({ visibility: 'visible' }));
    vi.stubGlobal('requestAnimationFrame', (next: FrameRequestCallback) => setTimeout(() => next(0), 8));
    try {
      const capture = takeScreenshot(page);
      await vi.runAllTimersAsync();
      await capture;
      expect(stages).toEqual(['scanned', 'painted', 'captured']);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  function captureScene(route: string, binding: string, viewport: 'desktop' | 'phone' = 'desktop', bindingProject = projectId) {
    const build = { current: vi.fn(async () => false), read: vi.fn() };
    const openBuild = vi.fn<OpenDesignPreviewBuild>().mockResolvedValue(build);
    const capture = createDesignAcceptanceBrowser('', '/usr/bin/chromium', openBuild)!;
    const version = published(28);
    version.delivery = {
      archiveId: 'fixture-archive', archiveRoot: '', warnings: [],
      files: demoData.files.map(file => ({ id: file, path: file, kind: 'source', size: 0, sha256: dataset, text: true })),
    };
    const screen = {
      ...version.screens[0], viewport,
      route: `#/design?project=fixture-virtual&design=DSN-demo&version=4&${route}`,
      impl: `/design?project=${bindingProject}&design=${designId}&${binding}`,
    };
    return { build, openBuild, take: () => capture({ prototype, screen, theme: 'light', rules: [], commit, version, projectId, preview: privatePreview }) };
  }

  it.each([
    ['A-10 电脑', 'tab=delivery&full=delivery', 'tab=log&log=delivery', 'desktop'],
    ['A-11 资料', 'tab=delivery&part=files', 'tab=log&log=delivery&part=files', 'desktop'],
    ['A-13 手机', 'tab=delivery&full=delivery', 'tab=log&log=delivery', 'phone'],
    ['旧反馈详情', 'tab=delivery&part=feedback&fb=FDB-demo', 'tab=log&log=delivery&part=feedback&fb=FDB-demo', 'desktop'],
    ['旧资料详情', 'tab=delivery&file=file-demo', 'tab=log&log=delivery&file=file-demo', 'desktop'],
    ['旧反馈锚点', 'tab=delivery#dw-feedback-FDB-demo', 'tab=log&log=delivery#dw-feedback-FDB-demo', 'desktop'],
    ['设计思路旧入口', 'tab=rationale', 'tab=notes', 'desktop'],
    ['设计规范旧入口', 'tab=spec', 'tab=rationale', 'desktop'],
  ] as const)('%s的两个入口到达同提交构建校验', async (_name, route, binding, viewport) => {
    const { build, openBuild, take } = captureScene(route, binding, viewport);
    await expect(take()).rejects.toMatchObject({ status: 409, code: 'design_capture_preview_build_unavailable' });
    expect(openBuild).toHaveBeenCalledTimes(1);
    expect(openBuild).toHaveBeenCalledWith({ projectId, commit, preview: privatePreview });
    expect(build.current).toHaveBeenCalledTimes(1);
    expect(build.read).not.toHaveBeenCalled();
  });

  it.each([
    ['其他项目', 'tab=delivery&full=delivery', 'tab=log&log=delivery', 'other-project'],
    ['按版本', 'tab=delivery&full=delivery', 'tab=log'],
    ['时间线', 'tab=delivery&full=delivery', 'tab=log&log=timeline'],
    ['交付画布', 'tab=delivery&full=delivery', 'tab=delivery'],
    ['旧验收入口', 'tab=delivery&full=delivery&part=checks', 'tab=log&log=delivery&part=checks'],
    ['反馈和资料分栏', 'tab=delivery&part=files', 'tab=log&log=delivery&part=feedback'],
    ['反馈详情', 'tab=log&log=delivery&part=feedback&fb=FDB-demo', 'tab=log&log=delivery&part=feedback&fb=FDB-other'],
    ['资料详情', 'tab=log&log=delivery&part=files&file=file-demo', 'tab=log&log=delivery&part=files&file=file-other'],
    ['反馈锚点', 'tab=delivery#dw-feedback-FDB-demo', 'tab=log&log=delivery#dw-feedback-FDB-other'],
    ['弹板', 'tab=delivery&full=delivery', 'tab=log&log=delivery&panel=unfreeze'],
    ['全文面板', 'tab=delivery&full=delivery', 'tab=log&log=delivery&full=need'],
    ['设计思路与需求', 'tab=rationale', 'tab=need'],
  ])('%s的绑定不匹配时拒绝取证', async (_name, route, binding, bindingProject) => {
    const { openBuild, take } = captureScene(route, binding, 'desktop', bindingProject);
    await expect(take()).rejects.toMatchObject({ status: 422, code: 'design_capture_binding_mismatch' });
    expect(openBuild).not.toHaveBeenCalled();
  });

  // Chromium 启动与实际取证分别计时。测试总时限留出启动和退出浏览器的时间。
  it.each([
    { name: '等待稍后出现的指定反馈控件并生成双图', feedback: 'FDB-demo', showAfter: 2800, entryTimeoutMs: undefined, expectPair: true },
    { name: '拒绝打开其他反馈', feedback: 'FDB-other', showAfter: 0, entryTimeoutMs: undefined, expectPair: false },
    { name: '拒绝超过稿件进入时限的反馈控件', feedback: 'FDB-demo', showAfter: 2800, entryTimeoutMs: 2000, expectPair: false },
  ])('$name', async ({ feedback, showAfter, entryTimeoutMs, expectPair }) => {
    const demoProject = 'fixture-virtual';
    const fixtures = {
      '/api/auth/status': { authenticated: true },
      '/api/projects': { projects: [{ id: demoProject }] },
      [`/api/projects/${demoProject}/design`]: { projectId: demoProject, designs: [] },
    };
    const body = `<article data-topic="f:FDB-demo"><button type="button" data-action="record-open">打开</button></article>
      <select class="dw-version-select"><option value="4">V4</option></select>
      <main class="dw-fl-handover" hidden>交接反馈</main>`;
    const reference = Buffer.from(`${body}<script>
      const fixtures = ${JSON.stringify(fixtures)};
      window.fetch = async path => Object.hasOwn(fixtures, path)
        ? Response.json(fixtures[path]) : new Response('', { status: 404 });
      document.querySelector('button').onclick = () => { document.querySelector('main').hidden = false; };
    </script>`);
    const implementationPage = Buffer.from(`${body}<script>
      const topic = document.querySelector('article');
      topic.remove();
      topic.querySelector('button').onclick = () => {
        const url = new URL(location.href);
        url.searchParams.set('log', 'delivery');
        url.searchParams.set('part', 'feedback');
        url.searchParams.set('fb', ${JSON.stringify(feedback)});
        history.pushState(null, '', url);
        document.querySelector('main').hidden = false;
      };
      setTimeout(() => document.body.prepend(topic), ${showAfter});
    </script>`);
    const browserPath = designBrowserPath(process.env.CDS_CHROMIUM_PATH) ?? chromium.executablePath();
    const capture = createDesignAcceptanceBrowser('', browserPath,
      async () => ({ current: async () => true, read: async file => file === 'index.html' ? implementationPage : undefined }),
      (executablePath, args) => chromium.launch({ executablePath, args }))!;
    const result = capture({ prototype: reference, screen: {
      ...published(28).screens[0], route: `#/design?project=${demoProject}&design=DSN-demo&version=4&tab=log`,
      impl: `/design?project=${projectId}&design=${designId}&tab=log`,
      entryActions: ['[data-topic="f:FDB-demo"] [data-action="record-open"]'], entryReadySelector: '.dw-fl-handover',
      entryTimeoutMs,
    }, theme: 'light', rules: [], commit, projectId, preview: privatePreview,
    version: { createdAt: frozenAt, delivery: { files: demoData.files.map(path => ({ path })) } } });

    if (expectPair) {
      const pair = await result;
      expect(pair?.reference.length).toBeGreaterThan(0);
      expect(pair?.implementation.length).toBeGreaterThan(0);
    } else {
      const message = feedback === 'FDB-other' ? '实际地址' : '第 1 步进入动作';
      await expect(result).rejects.toMatchObject({
        status: 422, code: 'design_capture_implementation_unavailable', message: expect.stringContaining(message),
      });
    }
  }, 60_000);
});

describe('程序验收的签收门槛', () => {
  it('上线前在同一私有 PR 构建取证及独立复验后，可以签收该预览运行', async () => {
    const capture = vi.fn(async (_input?: unknown) => observed());
    const fixture = await setup(23, capture, { privatePreview: true });
    const input = await fixture.startPreview();
    expect(input.runId).toEqual(expect.any(String));
    const sign = () => fixture.command('acceptance.sign', implementer, { runId: input.runId });
    await expect(sign()).rejects.toMatchObject({ status: 409 });
    await expect(fixture.command('acceptance.capture', designCredential, input)).rejects.toMatchObject({ status: 403 });
    await fixture.command('acceptance.capture', implementer, input);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({
      projectId, commit, preview: privatePreview, screen: expect.objectContaining({ impl: implementation }),
    }));
    await expect(sign()).rejects.toMatchObject({ status: 409 });
    await expect(fixture.command('acceptance.recheck', member, input)).rejects.toMatchObject({ status: 403 });
    await recheckOverHttp(fixture.service, input.runId);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(capture.mock.calls[1]).toEqual([{ ...(capture.mock.calls[0]![0] as object), fresh: true }]);
    expect(await sign()).toMatchObject({ result: { runId: input.runId, implementedVersion: 23 } });
    expect((await fixture.entry()).runs.at(-1)).toMatchObject({
      pullRequest: privatePreview.pullRequest, previewUrl: privatePreview.url, commit, signed: { by: implementer.id, verdict: 'passed' },
    });
  });

  it('私有预览的 URL 或提交变化时，拒绝写入程序证据', async () => {
    const capture = vi.fn(async () => observed());
    const fixture = await setup(23, capture, { privatePreview: true });
    const input = await fixture.startPreview();
    const before = await fixture.store.read(projectId, 1);
    fixture.publishPreview({ commit: 'e'.repeat(40), url: privatePreview.url });
    await expect(fixture.command('acceptance.capture', implementer, input)).rejects.toMatchObject({
      status: 409, message: expect.stringContaining('预览已经变化'),
    });
    fixture.publishPreview({ commit, url: privatePreview.url });
    await expect(fixture.command('acceptance.capture', implementer, { ...input, preview: privatePreview })).rejects.toMatchObject({ status: 400 });
    await expect(fixture.command('acceptance.capture', implementer, { ...input, screenId: 'other-screen' })).rejects.toMatchObject({ status: 404 });
    expect(capture).not.toHaveBeenCalled();
    capture.mockImplementationOnce(async () => {
      fixture.publishPreview({ commit, url: privatePreview.url + 'new-deploy/' });
      return observed();
    });
    await expect(fixture.command('acceptance.capture', implementer, input)).rejects.toMatchObject({
      status: 409, message: expect.stringContaining('预览已经变化'),
    });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(await fixture.store.read(projectId, 1)).toEqual(before);
    expect((await fixture.entry()).runs.at(-1)?.programEvidence).toBeUndefined();
  });

  it('要求 CDS 采集证据，即使每个验收格都有旧式手工截图和通过结论', async () => {
    const fixture = await setup();
    expect((await fixture.entry()).runs[0].cells.every(cell => cell.status === 'passed' && cell.imageId)).toBe(true);
    await expect(fixture.command('acceptance.sign')).rejects.toMatchObject({ status: 409 });
    expect((await fixture.entry()).implementedVersion).toBeUndefined();
    expect((await fixture.entry()).runs[0].signed).toBeUndefined();
    expect(await fixture.store.read(projectId, 1)).toEqual([]);
  });

  it('采集器不可用时返回服务状态，并保留原运行', async () => {
    const fixture = await setup();
    await expect(fixture.command('acceptance.capture', implementer, comparison))
      .rejects.toMatchObject({ status: 503, code: 'design_capture_unavailable' });
    expect(await fixture.store.read(projectId, 1)).toEqual([]);
  });

  it('部署提交已经推进时仍拒绝签收冻结在旧提交的运行', async () => {
    const fixture = await setup();
    fixture.deploy('e'.repeat(40));
    await expect(fixture.command('acceptance.sign')).rejects.toMatchObject({ status: 409, message: expect.stringContaining('预览已经变化') });
    expect(await fixture.store.read(projectId, 1)).toEqual([]);
  });

  it('保留没有程序取证要求的历史版本签收与实施版本写入', async () => {
    const fixture = await setup(20);
    const receipt = await fixture.command('acceptance.sign');
    expect(receipt.result).toMatchObject({ version: 20, implementedVersion: 20 });
    expect(await fixture.entry()).toMatchObject({
      implementedVersion: 20, runs: [{ id: runId, signed: { by: implementer.id, verdict: 'passed' } }],
    });
  });

  it('只有同一提交的程序取证与独立设计方复验一致后才签收', async () => {
    const capture = vi.fn(async () => observed());
    const fixture = await setup(22, capture);
    await expect(fixture.command('acceptance.capture', designCredential, comparison)).rejects.toMatchObject({ status: 403 });
    await fixture.command('acceptance.capture', implementer, comparison);
    expect(capture).toHaveBeenNthCalledWith(1, expect.objectContaining({
      commit, prototype, screen: expect.objectContaining({ id: 'main', impl: implementation }), theme: 'light',
      rules: expect.arrayContaining([expect.objectContaining({ id: 'A-1' })]),
    }));
    const read = async () => (await fixture.entry()).runs[0];
    expect(await read()).toMatchObject({
      programEvidence: { 'main/desktop-light': {
        by: implementer.id, commit, fixtureDigest, digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      } },
      visual: { 'main/desktop-light': {
        imageId: expect.any(String), referenceImageId: expect.any(String), checks,
      } },
      cells: expect.arrayContaining([expect.objectContaining({ itemId: 'A-1', status: 'passed', actual: observed().rules['A-1'].actual })]),
    });
    await expect(fixture.command('acceptance.sign')).rejects.toMatchObject({ status: 409 });
    await expect(fixture.command('acceptance.recheck', member, comparison)).rejects.toMatchObject({ status: 403 });
    expect(capture).toHaveBeenCalledTimes(1);

    await recheckOverHttp(fixture.service);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(capture.mock.calls[1]).toEqual([{ ...(capture.mock.calls[0]![0] as object), fresh: true }]);
    expect(await read()).toMatchObject({
      programEvidence: { 'main/desktop-light': { review: { by: designer.id, matched: true } } },
    });
    const signed = await fixture.command('acceptance.sign');
    expect(signed.result).toMatchObject({ runId, implementedVersion: 22 });
    expect(await read()).toMatchObject({
      commit, signed: { by: implementer.id, verdict: 'passed' },
    });
  });

  it('拒绝让同一名设计成员为自己完成的程序取证复验', async () => {
    const capture = vi.fn(async () => observed());
    const fixture = await setup(22, capture);
    await fixture.command('acceptance.capture', designer, comparison);
    await expect(fixture.command('acceptance.recheck', designer, comparison)).rejects.toMatchObject({ status: 403 });
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('手工截图和手填结论不能覆盖程序的画面、读数及复验状态', async () => {
    const result = observed();
    const fixture = await setup(22, async () => result);
    await fixture.command('acceptance.capture', implementer, comparison);
    await fixture.command('acceptance.recheck', designer, comparison);
    const before = (await fixture.entry()).runs[0];
    const image = `data:image/png;base64,${result.implementation.toString('base64')}`;
    const measured = { width: 1280, height: 800, theme: 'light', path: implementation };
    await expect(fixture.command('acceptance.record', implementer, {
      commit, cells: [{ itemId: 'A-1', slot, status: 'passed', actual: '手工读数用于说明', image, measured }],
    })).rejects.toMatchObject({ status: 409 });
    await expect(fixture.command('acceptance.visual', implementer, {
      ...comparison, commit, image, measured, checks,
    })).rejects.toMatchObject({ status: 409 });
    expect((await fixture.entry()).runs[0]).toEqual(before);
  });

  it('非 CDS 外部应用框架（如 FW-LLMGW）的 program-v1 稿件允许回填真实预览实拍，但不得覆盖已有程序取证槽位', async () => {
    const result = observed();
    const image = `data:image/png;base64,${result.implementation.toString('base64')}`;
    const measured = { width: 1280, height: 800, theme: 'light' as const, path: implementation };

    // 1. 外部应用框架（FW-LLMGW）在无程序取证槽位时允许回填真实页面实拍并点亮对照
    const externalFixture = await setup(23, async () => result, { framework: 'FW-LLMGW' });
    const uploaded = await externalFixture.command('acceptance.visual', implementer, {
      ...comparison, commit, image, measured, checks,
    });
    expect(uploaded.result).toMatchObject({ type: 'acceptance.visual', screenId: 'main', slot });
    const updatedRun = (await externalFixture.entry()).runs[0]!;
    expect(updatedRun.visual?.['main/desktop-light']).toMatchObject({
      imageId: expect.any(String),
      measured,
      checks,
    });
    // 已有外部实拍的槽位，后续 acceptance.capture 也不得覆盖该实拍（返回 409）
    await expect(externalFixture.command('acceptance.capture', implementer, comparison))
      .rejects.toMatchObject({ status: 409 });
    expect((await externalFixture.entry()).runs[0]?.visual?.['main/desktop-light']?.imageId)
      .toBe(updatedRun.visual?.['main/desktop-light']?.imageId);
    // 仍不得绕过其他 program-v1 写操作
    await expect(externalFixture.command('acceptance.record', implementer, {
      commit, cells: [{ itemId: 'A-1', slot, status: 'passed', actual: '手工读数用于说明', image, measured }],
    })).rejects.toMatchObject({ status: 409 });

    // 2. 已有 CDS 程序取证的槽位，即便属于外部框架也不得被外部实拍覆盖
    const capturedExternal = await setup(22, async () => result, { framework: 'FW-LLMGW' });
    await capturedExternal.command('acceptance.capture', implementer, comparison);
    await expect(capturedExternal.command('acceptance.visual', implementer, {
      ...comparison, commit, image, measured, checks,
    })).rejects.toMatchObject({ status: 409 });

    // 3. CDS 自身框架（FW-CDS-UI）仍严格拒绝 acceptance.visual
    const cdsSelfFixture = await setup(23, async () => result, { framework: 'FW-CDS-UI' });
    await expect(cdsSelfFixture.command('acceptance.visual', implementer, {
      ...comparison, commit, image, measured, checks,
    })).rejects.toMatchObject({ status: 409 });

    // 4. 普通非 program-v1 稿件即使已有 programEvidence，仍允许正常 visual 编辑
    const nonProgramFixture = await setup(21, async () => result, { framework: 'FW-LLMGW', seedProgramEvidence: true });
    const manualVisual = await nonProgramFixture.command('acceptance.visual', implementer, {
      ...comparison, commit, image, measured, checks,
    });
    expect(manualVisual.result).toMatchObject({ type: 'acceptance.visual', screenId: 'main', slot });
  });

  it('多个画面的演示数据指纹不一致时停止复验并拒绝签收', async () => {
    const result = observed();
    const capture = vi.fn(async () => result)
      .mockResolvedValueOnce(result).mockResolvedValueOnce(result);
    const otherData = { ...result, fixtureDigest: 'e'.repeat(64) };
    capture.mockResolvedValueOnce(otherData);
    const fixture = await setup(22, capture, { bothThemes: true });
    await fixture.command('acceptance.capture', implementer, comparison);
    await fixture.command('acceptance.recheck', designer, comparison);
    const dark = { ...comparison, slot: 'desktop-dark' };
    await fixture.command('acceptance.capture', implementer, dark);
    await expect(fixture.command('acceptance.recheck', designer, dark)).rejects.toMatchObject({ status: 409 });
    expect(capture).toHaveBeenCalledTimes(3);
    expect((await fixture.entry()).runs[0]).toMatchObject({
      programEvidence: {
        'main/desktop-light': { fixtureDigest, review: { matched: true } },
        'main/desktop-dark': { fixtureDigest: otherData.fixtureDigest },
      },
    });
    await expect(fixture.command('acceptance.sign')).rejects.toMatchObject({ status: 409 });
  });

  it('对照手段不适用时，程序签收仍要求所有声明画面的视觉证据', async () => {
    const result = observed();
    const fixture = await setup(23, async () => ({
      ...result, checks: { ...result.checks, 'V-01': { status: 'missing', evidence: '待核对页面区域。' } },
    }));
    await fixture.command('acceptance.capture', implementer, comparison);
    await fixture.command('acceptance.recheck', designer, comparison);
    expect((await fixture.entry()).runs[0].verdict).toBe('needs_evidence');
    await expect(fixture.command('acceptance.sign')).rejects.toMatchObject({ status: 409 });
  });

  it('未显式绑定的画面取证后，本次运行仍保留原进入地址', async () => {
    const fixture = await setup(23, async () => observed(), { unbound: true });
    await fixture.command('acceptance.capture', implementer, comparison);
    await fixture.command('acceptance.recheck', designer, comparison);
    await expect(fixture.service.command(projectId, designer, {
      type: 'implementation.bind', requestId: 'change-captured-path', designId, version: 23,
      screens: [{ screenId: 'main', path: `/design?project=${projectId}`, readySelector: 'main' }],
    })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('已经取证') });
    expect((await fixture.entry()).runs[0].visual?.['main/desktop-light'].measured?.path).toBe('/design?project=fixture-virtual');
  });

  it('取证过程中部署提交改变时，丢弃本次浏览结果', async () => {
    let finishCapture!: (result: ReturnType<typeof observed>) => void;
    let startCapture!: () => void;
    const started = new Promise<void>(resolve => { startCapture = resolve; });
    const captured = new Promise<ReturnType<typeof observed>>(resolve => { finishCapture = resolve; });
    const fixture = await setup(22, () => { startCapture(); return captured; });
    const pending = fixture.command('acceptance.capture', implementer, comparison);
    await Promise.race([started, pending]);
    fixture.deploy('e'.repeat(40));
    finishCapture(observed());
    await expect(pending).rejects.toMatchObject({ status: 409, message: expect.stringContaining('预览已经变化') });
    expect(await fixture.store.read(projectId, 1)).toEqual([]);
  });

  it('独立复验偶发渲染差 1 像素时同条件重拍，对上就算一致，不作废整轮', async () => {
    const result = observed();
    const noisy = { ...result, reference: Buffer.concat([result.reference, Buffer.from([0])]) };
    const capture = vi.fn(async () => result).mockImplementationOnce(async () => result)
      .mockImplementationOnce(async () => noisy);
    const fixture = await setup(22, capture);
    await fixture.command('acceptance.capture', implementer, comparison);
    await fixture.command('acceptance.recheck', designer, comparison);
    expect(capture).toHaveBeenCalledTimes(3);
    expect(capture.mock.calls.slice(1).map(([row]) => (row as { fresh?: boolean }).fresh)).toEqual([true, true]);
    expect((await fixture.entry()).runs[0]).toMatchObject({
      programEvidence: { 'main/desktop-light': { review: { by: designer.id, matched: true } } },
    });
    await expect(fixture.command('acceptance.recheck', designer, comparison)).rejects.toMatchObject({ status: 409 });
  });

  it.each([
    ['演示数据指纹不同', () => ({ ...observed(), fixtureDigest: 'e'.repeat(64) })],
    ['逐项测量不同', () => ({
      ...observed(), rules: { 'A-1': { status: 'passed' as const, actual: '实际宽度 1279 px，横向溢出 0 px。' } },
    })],
  ] as const)('独立复验发现%s时记下差异，整次运行不能签收', async (_difference, changed) => {
    const capture = vi.fn(async () => changed()).mockImplementationOnce(async () => observed());
    const fixture = await setup(22, capture);
    await fixture.command('acceptance.capture', implementer, comparison);
    await fixture.command('acceptance.recheck', designer, comparison);
    expect((await fixture.entry()).runs[0]).toMatchObject({
      programEvidence: { 'main/desktop-light': { review: { by: designer.id, matched: false } } },
    });
    await expect(fixture.command('acceptance.recheck', designer, comparison)).rejects.toMatchObject({ status: 409 });
    expect(capture).toHaveBeenCalledTimes(1 + designRecheckAttempts);
    await expect(fixture.command('acceptance.sign')).rejects.toMatchObject({ status: 409 });
    expect((await fixture.entry()).implementedVersion).toBeUndefined();
  });
});

describe('V23 签收使用稿件声明的数据和程序证据', () => {
  async function captured() {
    const fixture = await setup(23, async () => observed());
    await fixture.command('acceptance.capture', implementer, comparison);
    await fixture.command('acceptance.recheck', designer, comparison);
    const run = (await fixture.entry()).runs[0];
    return { fixture, run };
  }

  it('取证由 CDS 记录数据集、提交和来源，独立复验后可签收', async () => {
    const { fixture, run } = await captured();
    expect(run.programEvidence?.['main/desktop-light']).toMatchObject({ ...provenance, fixtureDigest });
    expect(run.visual?.['main/desktop-light']).toMatchObject(provenance);
    expect(run.cells.find(cell => cell.itemId === 'A-1')).toMatchObject(provenance);
    await expect(fixture.command('acceptance.sign')).resolves.toMatchObject({ result: { implementedVersion: 23 } });
  });

  const differences = [
    ['dataset', '8'.repeat(64)],
    ['commit', 'b'.repeat(40)],
    ['capturedBy', 'manual'],
  ] as const;
  const incomplete = differences.flatMap(([field, incorrect]) => [
    { field, incorrect: undefined, explanation: '缺少' + field },
    { field, incorrect, explanation: field + '与运行和稿件不符' },
  ]);
  const cases = (['规则证据', '画面对照', '程序回执'] as const).flatMap(scope => incomplete.map(value => ({ scope, ...value })));

  it.each(cases)('$scope $explanation 时拒绝签收', async ({ scope, field, incorrect }) => {
    const { fixture, run } = await captured();
    const proof = run.programEvidence?.['main/desktop-light'];
    const visual = run.visual?.['main/desktop-light'];
    const cell = run.cells.find(row => row.itemId === 'A-1');
    if (!proof || !visual || !cell) throw new Error('取证夹具未准备好');
    for (const row of [proof, visual, ...run.cells]) Object.assign(row, provenance);
    const target = { '规则证据': cell, '画面对照': visual, '程序回执': proof }[scope];
    if (incorrect === undefined) Reflect.deleteProperty(target, field);
    else Reflect.set(target, field, incorrect);

    const history = await fixture.store.read(projectId, 0);
    await fixture.store.append({
      projectId, revision: history.length + 1,
      request: { key: 'stored-evidence-fixture', fingerprint: 'fixture', result: { type: 'fixture' } },
      design: { id: designId, run },
    });
    await expect(fixture.command('acceptance.sign')).rejects.toMatchObject({ status: 409 });
    expect((await fixture.entry()).implementedVersion).toBeUndefined();
  });
});

describe('实现页的取证就绪条件', () => {
  const page = (query: string) => new URL('/design?' + query, 'https://example.test');
  it.each([
    ['', 'overview'], ['tokens', 'tokens'], ['adoption', 'adoption'], ['history', 'history'],
    ['components', 'components'], ['states', 'states'], ['skeleton', 'overview'], ['rules', 'principles'],
  ])('框架页 %s 等待对应画板，兼容旧版页头', (tab, board) => {
    const selector = designImplementationReadySelector(page('framework=FW-01&tab=' + tab),
      { entryReadySelector: '[data-cds-design-ready="prototype"]' });
    expect(selector).toContain(`[data-fw-screen="${board}"]`);
    expect(selector).toContain('.dw-fw-head');
  });

  it('优先使用绑定和交付指定的定位，不把普通稿件或授权中间页误认为框架', () => {
    const url = page('framework=FW-01');
    expect(designImplementationReadySelector(url, { readySelector: '.chosen', entryReadySelector: '.other' })).toBe('.chosen');
    expect(designImplementationReadySelector(url, { entryReadySelector: '.other' })).toBe('.other');
    expect(designImplementationReadySelector(page('design=D&framework=F&tab=accept'), {})).toBe('.dw-acceptance');
    expect(designImplementationReadySelector(page('brief=sample'), {})).toBe('.dw-brief');
    expect(designImplementationReadySelector(page('project=test'), {})).toBe('.dw-library');
    expect(designImplementationReadySelector(page('framework=FW-01&tab=other'), {})).toContain('[data-fw-screen="overview"]');
  });
});

describe('V37 锁题后的程序取证', () => {
  const compareId = 'compare/main/desktop-light';
  const smokeId = 'smoke/main';
  const reviewId = 'human/A-71/desktop-light';

  async function startRound(fixture: Awaited<ReturnType<typeof setup>>, scope: 'all' | 'changed' = 'all',
    requestId = 'v37-start-round', expectedCommit = commit, version = 37) {
    const input = await fixture.startPreview(scope, requestId, version);
    const run = (await fixture.entry()).runs.find(row => row.id === input.runId);
    expect(run).toMatchObject({ taskId: expect.any(String), version, commit: expectedCommit });
    const tasks = fixture.acceptanceTasks!;
    const taskId = run!.taskId!;
    expect(tasks.getTask(taskId)).toMatchObject({
      designId, version, scope, commit: expectedCommit,
      cases: expect.arrayContaining([
        expect.objectContaining({ caseId: compareId, assertions: [expect.objectContaining({ type: 'image' })] }),
        expect.objectContaining({ caseId: smokeId, assertions: [expect.objectContaining({ type: 'equal' }), expect.objectContaining({ type: 'number' })] }),
      ]),
    });
    return { input, read: () => tasks.getTask(taskId), tasks };
  }

  async function finishHumanQuestion(fixture: Awaited<ReturnType<typeof setup>>, runId: string, taskId: string,
    url = 'https://evidence.example.com/v37-marked.png') {
    const tasks = fixture.acceptanceTasks!;
    const { leaseToken } = await tasks.claim(taskId, implementer.label, implementer.id);
    await tasks.submit(taskId, reviewId, leaseToken, { submissionId: 'v37-marked-review',
      evidence: [{ kind: 'image', assertionId: 'observed', url, commit,
        caption: '合成圈图证据', marks: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.3 }] }],
    }, implementer.id);
    await fixture.command('acceptance.judge', designer, { runId, itemId: reviewId, state: 'passed', actual: '圈出的操作已核对' });
    await tasks.complete(taskId, leaseToken, implementer.id);
  }

  const pixelPatch = 'body::after { content: ""; position: fixed; top: 0; right: 0; width: 80px; height: 64px; background: #f00 }';

  function browserScene(stylesForRevision: (commit: string) => string, markup = '<main data-ready="scene">合成设计页面</main>',
    deployedMarkup: (commit: string) => string = () => markup) {
    const main = '<!doctype html>' + markup;
    const fixtures = {
      '/api/auth/status': { authenticated: true },
      '/api/projects': { projects: [{ id: 'fixture-virtual' }] },
      '/api/projects/fixture-virtual/design': { projectId: 'fixture-virtual', designs: [] },
    };
    const reference = Buffer.from(main + `<script>
      const fixtures = ${JSON.stringify(fixtures)};
      window.fetch = async url => Object.hasOwn(fixtures, url)
        ? Response.json(fixtures[url]) : new Response('', { status: 404 });
    </script>`);
    const browserPath = designBrowserPath(process.env.CDS_CHROMIUM_PATH) ?? chromium.executablePath();
    const openBuild = vi.fn<OpenDesignPreviewBuild>().mockImplementation(async ({ commit }) => ({
      current: async () => true,
      read: async file => file === 'index.html'
        ? Buffer.from('<!doctype html>' + deployedMarkup(commit) + '<style>' + stylesForRevision(commit) + '</style>') : undefined,
    }));
    const capture = vi.fn(createDesignAcceptanceBrowser('', browserPath, openBuild,
      (executablePath, args) => chromium.launch({ executablePath, args }))!);
    return { reference, openBuild, capture };
  }

  it('框架页切换画板时等目标内容出现才取证，不误拍先显示的概览或页头', async () => {
    const target = '<div class="fw2-shell"><main data-fw-screen="tokens">规范与令牌</main></div>';
    const { reference, capture } = browserScene(() => '', target, () => `
      <div class="fw2-shell"><header class="fw2-head">框架</header><main data-fw-screen="overview">概览</main></div>
      <script>setTimeout(() => { document.body.innerHTML = ${JSON.stringify(target)}; }, 450);</script>`);
    const pair = await capture({ prototype: reference, screen: {
      ...published(28).screens[0], route: '#/design?project=fixture-virtual&framework=FW-01&tab=tokens',
      impl: `/design?project=${projectId}&framework=FW-01&tab=tokens`,
    }, theme: 'light', rules: [], commit, projectId, preview: privatePreview,
    version: { createdAt: frozenAt, delivery: { files: demoData.files.map(path => ({ path })) } } });
    expect(pair?.pixelDifference).toBe(0);
  }, 30_000);

  it('隔离取证允许原型加载超过 3.5 秒，仍记录实现页面的独立计时', async () => {
    const { reference, capture } = browserScene(() => '');
    const slowReference = Buffer.concat([reference, Buffer.from(`<script>
      const start = performance.now();
      while (performance.now() - start < 4200) {}
    </script>`)]);
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true, programPrototype: slowReference });
    const { input, read } = await startRound(fixture);
    await fixture.command('acceptance.capture', implementer, input);
    expect(read().results[compareId]).toMatchObject({ status: 'pass' });
    expect(read().results[smokeId]).toMatchObject({ status: 'pass' });
  }, 30_000);

  it.each(['打开发布原型', '等待发布原型字体和加载状态'])('%s超时会回报阶段和时限', async step => {
    const goto = vi.fn();
    const waitForFunction = vi.fn();
    const stalled = step === '打开发布原型' ? goto : waitForFunction;
    stalled.mockRejectedValue(new errors.TimeoutError('test timeout'));
    const context = { newPage: async () => ({ goto, waitForFunction }), route: vi.fn(), close: vi.fn() };
    const browser = { newContext: async () => context } as unknown as Browser;
    const failure = vi.fn();
    const screen = { ...published(37).screens[0], readySelector: undefined, entryReadySelector: undefined };
    await expect(readPrototypeScreen(browser, '<main></main>', screen, 'light', vi.fn(), undefined, failure))
      .resolves.toBeUndefined();
    expect(goto).toHaveBeenCalledWith(expect.any(String), { timeout: 15_000, waitUntil: 'load' });
    expect(stalled.mock.calls[0]?.at(-1)).toMatchObject({ timeout: 15_000 });
    expect(failure).toHaveBeenCalledWith(`${step}超时（15 秒）。`, true);
    expect(context.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['design_capture_reference_timeout', 1, 2],
    ['design_capture_binding_mismatch', 2, 1],
  ] as const)('首组取证返回 %s 后重放保留真实的完成范围', async (code, attempts, remaining) => {
    const problem = code === 'design_capture_reference_timeout' ? '打开发布原型超时（15 秒）。' : '实现画面绑定不匹配。';
    const capture = vi.fn<DesignAcceptanceCapture>().mockRejectedValueOnce(new PlanningError(422, code, problem))
      .mockResolvedValue({ ...observed(), readyMs: 100, pixelDifference: 0, layoutIssues: [] });
    const fixture = await setup(37, capture, { bothThemes: true, privatePreview: true, scoped: true });
    const { input, read } = await startRound(fixture);
    const darkId = 'compare/main/desktop-dark';
    await fixture.command('acceptance.answer', implementer, { runId: input.runId, items: [compareId, darkId] });
    await vi.waitFor(() => expect(read().replay).toMatchObject({ requested: 2, remaining, problem, finishedAt: expect.any(String) }));
    expect(capture).toHaveBeenCalledTimes(attempts);
    expect(read().results[compareId]).toBeUndefined();
  });

  it('先试一组，其余成批取证；批里没答的单独补拍，失败的照实记录', async () => {
    const ready = () => ({ ...observed(), readyMs: 100, pixelDifference: 0, layoutIssues: [] });
    const darkId = 'compare/main/desktop-dark';
    for (const outcome of ['done', 'missing', 'failed'] as const) {
      const single = vi.fn<DesignAcceptanceCapture>().mockImplementation(async () => ready());
      const batch = vi.fn<NonNullable<DesignAcceptanceCapture['batch']>>().mockImplementation(async inputs => inputs.map(() => outcome === 'done'
        ? { value: { ...ready(), takenAt: '2026-12-01T00:00:00.000Z' } }
        : outcome === 'failed' ? { error: new PlanningError(422, 'design_capture_implementation_unavailable', '实现未到达同数据画面。') } : undefined));
      const fixture = await setup(37, Object.assign(single, { batch }), { bothThemes: true, privatePreview: true, scoped: true });
      const { input, read } = await startRound(fixture);
      await fixture.command('acceptance.answer', implementer, { runId: input.runId, items: [compareId, darkId] });
      await vi.waitFor(() => expect(read().replay).toMatchObject({ finishedAt: expect.any(String) }));
      expect(batch).toHaveBeenCalledTimes(1);
      expect(batch.mock.calls[0][0].map(row => row.theme)).toEqual(['dark']);
      expect(single.mock.calls.map(([row]) => row.theme)).toEqual(outcome === 'missing' ? ['light', 'dark'] : ['light']);
      expect(read().replay).toMatchObject({ requested: 2, remaining: outcome === 'failed' ? 1 : 0 });
      expect(read().results[darkId]?.status).toBe(outcome === 'failed' ? undefined : read().results[compareId]!.status);
    }
  });

  it('独立复验重新取证，不读以前的图', async () => {
    const capture = vi.fn<DesignAcceptanceCapture>().mockImplementation(async () => ({ ...observed(), readyMs: 100, pixelDifference: 0, layoutIssues: [] }));
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true });
    const { input } = await startRound(fixture);
    await fixture.command('acceptance.capture', implementer, input);
    await fixture.command('acceptance.recheck', designer, input);
    expect(capture.mock.calls.map(([row]) => row.fresh)).toEqual([undefined, true]);
  });

  it('没有声明程序检查时，零像素差也由独立评审核对规则', async () => {
    const { reference, capture } = browserScene(() => '');
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true, scopedProbe: false, programPrototype: reference });
    const { input, read } = await startRound(fixture);
    await fixture.command('acceptance.capture', implementer, input);
    expect(read().results[compareId]).toMatchObject({ status: 'judging', comparisonReview: { capturedBy: implementer.id },
      evidence: [expect.objectContaining({ value: 0, kind: 'image', commit })] });
    const judge = (actor: DesignActor) => fixture.command('acceptance.judge', actor, {
      runId: input.runId, itemId: compareId, state: 'passed', actual: '已独立核对两张图和画面要求。',
    });
    await expect(judge(implementer)).rejects.toMatchObject({ status: 403 });
    await expect(judge(designer)).resolves.toBeDefined();
  }, 30_000);

  it('部分视觉实测保留两张程序图和原值，只允许独立判断，缺测和失败不转为待判', async () => {
    const actual = '扫描 8 个可见控件，文字裁切 0 处。浮层遮挡和断词待核对。';
    const capture = vi.fn<DesignAcceptanceCapture>().mockResolvedValue({ ...observed(), checks: { ...checks,
      'V-03': { status: 'missing', evidence: actual },
      'V-04': { status: 'missing', evidence: '尚未测量' },
      'V-05': { status: 'failed', evidence: '扫描后发现 1 处原样 Markdown。' },
      'V-06': { status: 'missing', evidence: '' },
      'V-09': { status: 'missing', evidence: '仍有声明画面尚未取得证据。' },
    } });
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true, visual: true });
    const { input, read } = await startRound(fixture);
    await fixture.command('acceptance.capture', implementer, input);
    const prefix = 'visual/main/desktop-light/';
    const itemId = prefix + 'V-03';
    const results = read().results;
    expect(results[itemId]).toMatchObject({ status: 'judging', submittedBy: 'cds:program', actual,
      comparisonReview: { capturedBy: implementer.id },
      evidence: [expect.objectContaining({ kind: 'image', commit }), expect.objectContaining({ kind: 'image', commit })] });
    expect(results[prefix + 'V-05'].status).toBe('fail');
    for (const id of ['V-04', 'V-06', 'V-09']) expect(results[prefix + id]?.status ?? 'not-run').toBe('not-run');
    const judge = (actor: DesignActor) => fixture.command('acceptance.judge', actor, {
      runId: input.runId, itemId, state: 'failed', actual: '独立核对同轮图片，发现弹层遮住标题。',
    });
    await expect(judge(implementer)).rejects.toMatchObject({ status: 403 });
    await judge(designer);
    expect(read().results[itemId]).toMatchObject({ status: 'fail', judgedBy: designer.id, assertions: [{ actual, passed: false }] });
  });

  it('重新取证的数据不同后，不能批准等待独立判定的旧双图', async () => {
    const capture = vi.fn<DesignAcceptanceCapture>()
      .mockResolvedValueOnce({ ...observed(), readyMs: 100, pixelDifference: 2, layoutIssues: [] })
      .mockResolvedValueOnce({ ...observed(), fixtureDigest: 'a'.repeat(64), readyMs: 100, pixelDifference: 2, layoutIssues: [] });
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true, scopedProbe: false });
    const { input, read } = await startRound(fixture);
    await fixture.command('acceptance.capture', implementer, input);
    const original = read().results[compareId];
    expect(original?.status).toBe('judging');
    await fixture.command('acceptance.recheck', designer, input);
    await expect(fixture.command('acceptance.judge', designer, {
      runId: input.runId, itemId: compareId, state: 'passed', actual: '已核对两张证据。',
    })).rejects.toMatchObject({ status: 409 });
    expect(read().results[compareId]).toEqual(original);
  });

  it.each([{ value: '已核对', status: 'pass' }, { value: '失败', status: 'fail' }])(
    '同画面声明的操作场景能判对照题，点击后实际显示 $value 时为 $status', async ({ value, status }) => {
      const markup = '<main data-ready="scene"><button id="check">核对</button><output id="result">待核对</output></main>';
      const { reference, capture } = browserScene(() => '', markup, () => markup + `<script>
        document.querySelector('#check').onclick = () => { document.querySelector('#result').textContent = ${JSON.stringify(value)}; };
      </script>`);
      const fixture = await setup(37, capture, { privatePreview: true, scoped: true, scopedProbe: false, programPrototype: reference,
        scenes: [{ id: 'confirm-control', title: '核对操作', screenId: 'main', theme: 'light', ruleIds: ['A-1'], steps: [
          { action: 'click', selector: '#check' }, { action: 'expect', check: 'text', selector: '#result', equals: '已核对' },
        ] }] });
      const { input, read } = await startRound(fixture);
      expect(read().cases.some(item => item.wayId === 'flow')).toBe(false);
      await fixture.command('acceptance.answer', implementer, { runId: input.runId, items: [compareId] });
      await vi.waitFor(() => expect(read().replay).toMatchObject({ remaining: 0, finishedAt: expect.any(String) }), { timeout: 18_000 });
      expect(read().results[compareId]).toMatchObject({
        status, evidence: [expect.objectContaining({ value: 0, commit }), expect.objectContaining({ kind: 'image', commit })],
      });
      expect(capture.mock.calls.map(([input]) => input.programCase?.id)).toEqual([undefined, 'confirm-control']);
    }, 30_000);

  it.each([
    { name: 'Playwright 拦截 Service Worker 的沙箱注入诊断', frame: '', top: '', status: 'pass' },
    { name: '顶层应用脚本自身抛错', frame: '', top: 'throw new Error("synthetic startup error");', status: 'fail' },
    { name: 'iframe 页面代码产生同一条 SecurityError', frame: 'void navigator.serviceWorker;', top: '', status: 'fail' },
  ])('冒烟正确区分 $name', async ({ frame, top, status }) => {
    const child = frame ? '&lt;script>' + frame + '&lt;/script>' : '<p>合成沙箱内嵌画面</p>';
    const markup = '<main data-ready="scene">实现主体</main>';
    const deployed = markup + '<iframe sandbox="allow-scripts" srcdoc="' + child + '"></iframe>' + '<script>' + top + '</script>';
    const { reference, capture } = browserScene(() => '', markup, () => deployed);
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true, programPrototype: reference });
    const { input, read } = await startRound(fixture);
    await fixture.command('acceptance.capture', implementer, input);
    const result = read().results[smokeId];
    expect(result.status, result.actual).toBe(status);
    expect(result.assertions).toContainEqual(status === 'pass'
      ? { id: 'observed', actual: expect.stringContaining('就绪'), passed: true }
      : { id: 'observed', actual: expect.stringContaining('脚本错误'), passed: false });
  }, 30_000);

  const viewedPath = '/api/projects/fixture-virtual/design/viewed';
  it.each([
    { name: '同源演示稿阅读回执', target: viewedPath, method: 'POST', allowed: true },
    { name: '同源演示稿 /_cds 阅读回执', target: '/_cds' + viewedPath, method: 'POST', allowed: true },
    { name: '同源稿件命令', target: '/api/projects/fixture-virtual/design/commands', method: 'POST', allowed: false },
    { name: '其他项目的阅读回执', target: '/api/projects/' + projectId + '/design/viewed', method: 'POST', allowed: false },
    { name: '其他源的同路径请求', target: 'https://outside.invalid' + viewedPath, method: 'POST', allowed: false },
    { name: '阅读路径的其他写方法', target: viewedPath, method: 'PUT', allowed: false },
    { name: '阅读路径下的其他接口', target: viewedPath + '/extra', method: 'POST', allowed: false },
    { name: '带额外参数的阅读请求', target: viewedPath + '?extra=1', method: 'POST', allowed: false },
  ])('离线程序步骤正确处理 $name', async ({ target, method, allowed }) => {
    const markup = '<main data-ready="scene"><button id="check">打开条目</button><output id="result">还未打开</output></main>';
    const { reference, capture } = browserScene(() => '', markup, () => markup + `<script>
      document.querySelector('#check').onclick = async () => {
        let received = false;
        try {
          const reply = await fetch(${JSON.stringify(target)}, {
            method: ${JSON.stringify(method)},
            body: JSON.stringify({ kind: "design", designId: "DSN-FIXTURE", version: 37 }),
          });
          received = reply.ok;
        } catch {}
        const output = document.querySelector('#result');
        output.dataset.offline = String(!navigator.onLine);
        output.textContent = received ? '已收到阅读回执' : '页面仍可显示条目';
      };
    </script>`);
    const result = await capture({
      prototype: reference, commit, projectId, theme: 'light', rules: [], preview: privatePreview,
      version: { createdAt: frozenAt, delivery: { files: demoData.files.map(path => ({ path })) } },
      screen: { id: 'main', name: '离线合成用例', route: '#/design?project=fixture-virtual',
        impl: '/design?project=' + projectId, readySelector: '[data-ready="scene"]', viewport: 'desktop', themes: ['light'] },
      programCase: { id: 'opened', screenId: 'main', title: '离线打开条目', ruleIds: ['A-1'], theme: 'light', steps: [
        { action: 'click', selector: '#check' },
        { action: 'expect', selector: '#result', check: 'attribute', attribute: 'data-offline', equals: 'true' },
        { action: 'expect', selector: '#result', check: 'text', equals: allowed ? '已收到阅读回执' : '页面仍可显示条目' },
      ] },
    });
    expect(result?.played?.result).toEqual(allowed
      ? { caseId: 'opened', status: 'passed' }
      : { caseId: 'opened', status: 'unavailable', code: 'host-capability' });
  }, 30_000);

  it.each([
    ['browser', 4300, 'fail'], ['isolated', 4300, 'pass'], ['isolated', 6001, 'fail'],
  ] as const)('在 %s 锁定冒烟时限，实测 %i 毫秒时为 %s', async (smokeEnvironment, readyMs, status) => {
    const capture = Object.assign(async () => ({ ...observed(), readyMs }), { smokeEnvironment });
    const fixture = await setup(37, capture, { scoped: true });
    const started = await fixture.service.command(projectId, implementer, { type: 'acceptance.start', designId,
      requestId: 'smoke-budget-round', target: 'installed', version: 37, scope: 'all' });
    const run = (await fixture.entry()).runs.find(run => run.id === started.result.runId)!;
    await fixture.command('acceptance.capture', implementer, { runId: run.id, ...comparison });
    const locked = fixture.acceptanceTasks!.getTask(run.taskId!);
    const budget = smokeEnvironment === 'isolated' ? 6000 : 3000;
    expect(locked.cases.find(item => item.caseId === smokeId)).toMatchObject({ smokeEnvironment, assertions: [
      expect.objectContaining({ description: expect.stringContaining(smokeEnvironment === 'isolated' ? '隔离环境 6 秒' : '普通浏览器 3 秒') }),
      expect.objectContaining({ standard: { max: budget } }),
    ] });
    expect(locked.results[smokeId]).toMatchObject({ status });
  });

  it.each([
    { name: '相同像素', styles: '', expected: 'pass', replay: false },
    { name: '约 0.5% 的像素差', styles: pixelPatch, expected: 'pass', replay: true },
    { name: '超过 1% 的像素差并由评审接受', styles: 'body { background: #edf3fb }', expected: 'judging', replay: false, decision: 'passed' },
    { name: '超过 1% 的像素差并由评审拒绝', styles: 'body { background: #edf3fb }', expected: 'judging', replay: false, decision: 'failed' },
  ])('同一预览构建用真实 Chromium 取证，按 $name 写入锁定判分', async ({ styles, expected, replay, decision }) => {
    const { reference, openBuild, capture } = browserScene(() => styles);
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true, programPrototype: reference, declaredDataset: Boolean(decision) });
    const { input, read, tasks } = await startRound(fixture);
    expect(await fixture.startPreview('all', 'v37-start-round')).toEqual(input);
    expect(tasks.listTasks(projectId)).toHaveLength(1);

    const captureFields = { ...input, requestId: 'v37-capture-scene' };
    await expect(fixture.command('acceptance.capture', designCredential, captureFields)).rejects.toMatchObject({ status: 403 });
    expect(capture).not.toHaveBeenCalled();
    if (replay) {
      const answer = () => fixture.command('acceptance.answer', implementer, {
        runId: input.runId, items: [compareId], requestId: 'v37-selected-question',
      });
      const first = await answer();
      expect(first.reused).toBe(false);
      await vi.waitFor(() => expect(read().replay).toMatchObject({ requested: 1, remaining: 0, finishedAt: expect.any(String) }),
        { timeout: 15_000 });
      expect(read().results[smokeId]?.status ?? 'not-run').toBe('not-run');
      await expect(answer()).resolves.toEqual({ ...first, reused: true });
      await fixture.command('acceptance.answer', implementer, { runId: input.runId, items: [smokeId] });
      await vi.waitFor(() => expect(read().results[smokeId]?.status).toBe('pass'));
    } else {
      const captured = await fixture.command('acceptance.capture', implementer, captureFields);
      expect(captured.reused).toBe(false);
      await expect(fixture.command('acceptance.capture', implementer, captureFields)).resolves.toEqual({ ...captured, reused: true });
    }
    expect(openBuild).toHaveBeenCalledWith({ projectId, commit, preview: privatePreview });
    const run = (await fixture.entry()).runs.find(row => row.id === input.runId)!;
    expect(run.visual?.['main/desktop-light']).toMatchObject({
      commit, capturedBy: 'cds', imageId: expect.any(String), referenceImageId: expect.any(String),
    });
    const scored = read();
    const measuredDifference = scored.results[compareId].evidence.find(evidence => evidence.assertionId === 'observed')?.value;
    if (replay) expect(measuredDifference).toBeCloseTo(0.5, 1);
    else if (decision) {
      expect(measuredDifference).toBeGreaterThan(1);
      expect(Object.values(run.visual!['main/desktop-light'].checks).some(check => check.status === 'failed')).toBe(false);
    } else expect(measuredDifference).toBe(0);
    expect(scored.results[compareId]).toMatchObject({
      status: expected, submittedBy: 'cds:program',
      evidence: expect.arrayContaining([expect.objectContaining({ kind: 'image', commit, assertionId: 'observed' })]),
    });
    expect(scored.results[smokeId]).toMatchObject({
      status: 'pass', submittedBy: 'cds:program',
      evidence: expect.arrayContaining([expect.objectContaining({ assertionId: 'elapsed', commit, value: expect.any(Number) })]),
    });
    expect(scored.results[compareId].attempts).toHaveLength(1);
    expect(capture).toHaveBeenCalledTimes(1);

    const sign = () => fixture.command('acceptance.sign', implementer, { runId: input.runId });
    if (decision) {
      const reason = decision === 'passed' ? '背景色符合本次设计调整，正文与布局均已核查。' : '背景色与已经确认的设计意图不符。';
      await finishHumanQuestion(fixture, input.runId!, scored.id);
      expect(read().summary).toMatchObject({ judging: 1, gate: 'fail' });
      await expect(sign()).rejects.toMatchObject({ status: 409 });
      await withDesignApi(fixture.service, { implementer, designer, member: { ...member, permissions: ['read', 'write'] } }, async post => {
        const judge = (actor: string, actual = reason, requestId = 'v37-judge-' + actor) => post('/commands', actor, {
          type: 'acceptance.judge', requestId, designId, runId: input.runId, itemId: compareId, state: decision, actual,
        });
        for (const [actor, actual, status, error] of [
          ['implementer', reason, 403, 'self_review'], ['member', reason, 403, 'design_forbidden'], ['designer', '  ', 400, 'invalid_input'],
        ] as const) {
          const reply = await judge(actor, actual);
          expect(reply.status).toBe(status);
          expect(await reply.json()).toMatchObject({ error });
        }
        expect(read().results[compareId]).toEqual(scored.results[compareId]);
        expect((await judge('designer', reason, 'v37-review-accepted-request')).status).toBe(201);
      });
      expect(read().results[compareId]).toMatchObject({
        status: decision === 'passed' ? 'pass' : 'fail', submittedBy: 'cds:program',
        judgedBy: designer.id, judgedByLabel: designer.label, judgeNote: reason,
        comparisonReview: { capturedBy: implementer.id }, evidence: scored.results[compareId].evidence,
      });
      await expect(sign()).rejects.toMatchObject({ status: 409 });
    }
    const beforeRecheck = read().results[compareId];
    await recheckOverHttp(fixture.service, input.runId);
    expect(capture).toHaveBeenCalledTimes(2);
    expect((await fixture.entry()).runs.find(row => row.id === input.runId)?.programEvidence?.['main/desktop-light']?.review)
      .toMatchObject({ matched: true, by: designer.id });
    expect(read().results[compareId]).toEqual(beforeRecheck);
    expect(read().results[smokeId]).toEqual(scored.results[smokeId]);
    if (replay) {
      await finishHumanQuestion(fixture, input.runId!, read().id);
      expect(read().summary).toMatchObject({ gate: 'pass' });
    }
    if (replay || decision === 'passed') await expect(sign()).resolves.toMatchObject({ result: { runId: input.runId, implementedVersion: 37 } });
    if (decision === 'failed') await expect(sign()).rejects.toMatchObject({ status: 409 });
    if (decision) {
      const historical = await fixture.entry();
      const previousRun = historical.runs.find(row => row.id === input.runId)!;
      const previousTask = read();
      if (historical.upgrade?.status === 'active') await fixture.service.command(projectId, designer, {
        type: 'implementation.cancel', requestId: 'v37-close-round', designId,
        upgradeId: historical.upgrade.id, reason: '下一版启用更新后的设计。',
      });
      const revisions = await fixture.store.read(projectId, 0);
      await fixture.store.append({
        projectId, revision: revisions.length + 1,
        request: { key: 'v38-fixture-version', fingerprint: 'v38-fixture-version', result: { type: 'fixture' } },
        design: { id: designId, version: { ...historical.versions[0], version: 38, sha256: '8'.repeat(64) }, frozen: 38 },
      });
      const nextCommit = 'e'.repeat(40);
      fixture.publishPreview({ commit: nextCommit, url: privatePreview.url });
      const next = await startRound(fixture, 'all', 'v38-start-round', nextCommit, 38);
      await fixture.command('acceptance.capture', implementer, next.input);
      const runs = (await fixture.entry()).runs;
      const nextVisual = runs.find(row => row.id === next.input.runId)?.visual?.['main/desktop-light'];
      const nextResult = next.read().results[compareId];
      if (decision === 'passed') {
        expect(nextVisual?.comparisons?.last).toMatchObject({
          imageId: previousRun.visual?.['main/desktop-light']?.imageId, runId: previousRun.id, version: 37, commit, percentage: 0, approved: true,
        });
        expect(nextResult.status).toBe('pass');
        expect(nextResult.evidence[0].value).toBe(0);
      } else {
        expect(nextVisual?.comparisons?.last?.approved).toBeUndefined();
        expect(nextResult.status).toBe('judging');
        expect(nextResult.evidence[0].value).toBeGreaterThan(1);
      }
      expect(runs.find(row => row.id === previousRun.id)).toEqual(previousRun);
      expect(read()).toEqual(previousTask);
    }
  }, 45_000);

  it.each([
    {
      id: 'V-01', defect: '页头移位', styles: '.dw-head--v3 { transform: translateX(-20px) }',
      markup: '<header class="dw-head--v3" style="position:fixed;right:0;top:0;width:8px;height:64px;background:#315d82"></header>'
        + '<main data-ready="scene">合成设计页面</main>',
    },
    {
      id: 'V-03', defect: '按钮文字裁切', styles: 'button span { width: 45px; overflow: hidden }'
        + 'body::after { content: ""; position: fixed; top: 0; right: 0; width: 16px; height: 16px; background: #f00 }',
      markup: '<main data-ready="scene"><button style="width:180px;vertical-align:top;font:14px/20px Arial,sans-serif"><span style="display:block;white-space:nowrap">Publish this sample</span></button></main>',
    },
  ] as const)('仅约 0.1% 像素差但实测$defect 时直接拒绝', async ({ id, markup, styles }) => {
    const { reference, capture } = browserScene(() => styles, markup);
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true, programPrototype: reference });
    const { input, read } = await startRound(fixture);
    await fixture.command('acceptance.capture', implementer, input);
    const visual = (await fixture.entry()).runs.find(row => row.id === input.runId)?.visual?.['main/desktop-light'];
    expect(visual?.pixelDifference).toBeCloseTo(0.1, 1);
    expect(visual?.checks[id]?.status).toBe('failed');
    const result = read().results[compareId];
    expect(result).toMatchObject({ status: 'fail', assertions: [{ id: 'observed', passed: false }] });
    await expect(fixture.command('acceptance.judge', designer, {
      runId: input.runId, itemId: compareId, state: 'passed', actual: '已看到此处差异。',
    })).rejects.toMatchObject({ status: 409 });
    expect(read().results[compareId]).toEqual(result);
  }, 45_000);

  it('取证不可用或缺少实测耗时，冒烟仍待答', async () => {
    const capture = vi.fn<DesignAcceptanceCapture>()
      .mockResolvedValueOnce(undefined)
      .mockImplementation(async () => ({ ...observed(), pixelDifference: 0 }));
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true });
    const { input, read } = await startRound(fixture);
    const take = () => fixture.command('acceptance.capture', implementer, { ...input, requestId: 'v37-retry-evidence' });
    await expect(take()).rejects.toMatchObject({ status: 422, code: 'design_capture_incomplete' });
    expect(read().results).toEqual({});
    await expect(take()).resolves.toMatchObject({ reused: false });
    expect((await fixture.entry()).runs.find(row => row.id === input.runId)?.visual?.['main/desktop-light']?.imageId).toBeTruthy();
    expect(read().results[compareId].status).toBe('pass');
    expect(read().results[smokeId]?.status ?? 'not-run').toBe('not-run');
    expect(read().summary.gate).toBe('fail');
  });

  it('即使程序取证和独立复验全部通过，未答或退回的锁题也挡住签收', async () => {
    const capture = vi.fn<DesignAcceptanceCapture>(async () => ({ ...observed(), readyMs: 120, pixelDifference: 0 }));
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true });
    const { input, read } = await startRound(fixture);
    await fixture.command('acceptance.capture', implementer, input);
    await fixture.command('acceptance.recheck', designer, input);
    const sign = () => fixture.command('acceptance.sign', implementer, { runId: input.runId });
    expect(read().cases).toEqual(expect.arrayContaining([expect.objectContaining({ caseId: reviewId })]));
    expect(read().summary).toMatchObject({ planned: 3, pass: 2, notRun: 1 });
    expect(read().results[reviewId]?.status ?? 'not-run').toBe('not-run');
    await expect(sign()).rejects.toMatchObject({ status: 409 });

    await fixture.command('acceptance.return', designer, { runId: input.runId, itemId: reviewId, reason: '题目需要说明要确认的位置' });
    expect(read().results[reviewId]?.status).toBe('returned');
    await expect(sign()).rejects.toMatchObject({ status: 409 });
    expect((await fixture.entry()).runs.find(row => row.id === input.runId)?.signed).toBeUndefined();

    await fixture.command('acceptance.reask', implementer, { runId: input.runId, itemId: reviewId, note: '已补充确认位置' });
    await finishHumanQuestion(fixture, input.runId!, read().id);
    expect(read().summary).toMatchObject({ pass: 3, gate: 'pass' });
    await expect(sign()).resolves.toMatchObject({ result: { runId: input.runId, implementedVersion: 37 } });
  });

  it('锁定题目全部通过时，独立复验的数据不同仍拒绝签收', async () => {
    const scored = { ...observed(), readyMs: 120, pixelDifference: 0 };
    const capture = vi.fn<DesignAcceptanceCapture>()
      .mockResolvedValueOnce(scored).mockResolvedValueOnce({ ...scored, fixtureDigest: 'd'.repeat(64) });
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true });
    const { input, read } = await startRound(fixture);
    await fixture.command('acceptance.capture', implementer, input);
    await finishHumanQuestion(fixture, input.runId!, read().id);
    expect(read().summary).toMatchObject({ pass: 3, gate: 'pass' });
    const original = read().results[compareId].attempts;

    await fixture.command('acceptance.recheck', designer, input);
    expect((await fixture.entry()).runs.find(row => row.id === input.runId)?.programEvidence?.['main/desktop-light']?.review)
      .toMatchObject({ matched: false });
    expect(read().results[compareId].attempts).toEqual(original);
    await expect(fixture.command('acceptance.sign', implementer, { runId: input.runId }))
      .rejects.toMatchObject({ status: 409, message: expect.stringContaining('独立复验出现差异') });
  });

  it.each(['smoke', 'flow'])('原型试答验证真实步骤，锁题后按每次部署的实际结果重放判分（%s）', async method => {
    const repairedCommit = 'e'.repeat(40);
    const scene = `<main data-ready="scene"><button id="check" type="button">核对</button><p id="result">待核对</p></main>
      <script>document.querySelector('#check').onclick = () => { document.querySelector('#result').textContent = '已核对'; };</script>`;
    const { reference, capture } = browserScene(() => '', scene, revision =>
      revision === repairedCommit ? scene : scene.replace('已核对', '仍待核对'));
    const browserPath = designBrowserPath(process.env.CDS_CHROMIUM_PATH) ?? chromium.executablePath();
    const trial = vi.fn<DesignHandoffExecutor>(async request => {
      const browser = await chromium.launch({ executablePath: browserPath });
      try { return await runDesignHandoff(browser, request); }
      finally { await browser.close(); }
    });
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true, programPrototype: reference, handoffCheck: trial });
    const steps = [
      { action: 'click', selector: '#check' },
      { action: 'expect', selector: '#result', check: 'text', equals: '已核对' },
    ];
    const addQuestion = (expectedText: string, observed = expectedText) => fixture.service.command(projectId, implementer, {
      type: 'acceptance.question', requestId: 'v37-prototype-trial', designId, version: 37,
      method, title: '核对后显示结果', action: '打开画面并点击核对', expected: expectedText,
      path: '/design?project=' + projectId, screenId: 'main', ruleId: 'A-1',
      steps: [steps[0], { ...steps[1], equals: observed }],
    });

    const existing = method === 'flow' ? await startRound(fixture, 'all', 'v41-before-enabling-flow') : undefined;
    expect(existing?.read().ways?.some(way => way.id === 'flow')).not.toBe(true);
    await expect(addQuestion('页面从未显示这句话', '已核对')).rejects.toMatchObject({ status: 409, message: expect.stringContaining('第 2 步') });
    expect((await fixture.entry()).versionQuestions?.[37] ?? []).toEqual([]);
    expect((await fixture.entry()).methodSettings?.[37]?.[method]).toBeUndefined();
    const created = await addQuestion('已核对');
    expect(trial).toHaveBeenCalledTimes(2);
    const caseId = created.result.id!;
    const current = await fixture.entry();
    const locked = current.versionQuestions?.[37]?.find(question => question.id === caseId);
    if (method === 'flow') expect(current.methodSettings?.[37]?.flow).toMatchObject({ enabled: true, by: { id: implementer.id } });
    expect(existing?.read().cases.some(item => item.caseId === caseId)).not.toBe(true);
    expect(locked).toMatchObject({ state: 'idle', programCase: { screenId: 'main', ruleIds: ['A-1'], steps } });

    const first = await startRound(fixture);
    const replay = async (round: Awaited<ReturnType<typeof startRound>>) => {
      expect(round.read().cases.find(item => item.caseId === caseId)).toMatchObject({ programCase: locked!.programCase });
      await fixture.command('acceptance.answer', implementer, { runId: round.input.runId, items: [caseId] });
      await vi.waitFor(() => expect(round.read().replay).toMatchObject({ requested: 1, remaining: 0, finishedAt: expect.any(String) }),
        { timeout: 15_000 });
      return round.read().results[caseId];
    };
    const failed = await replay(first);
    expect(failed).toMatchObject({ status: 'fail', submittedBy: 'cds:program', actual: expect.stringContaining('第 2 步'),
      evidence: [expect.objectContaining({ kind: 'image', commit })],
    });

    fixture.publishPreview({ commit: repairedCommit, url: privatePreview.url });
    const second = await startRound(fixture, 'all', 'v37-prototype-replay-repaired', repairedCommit);
    const passed = await replay(second);
    expect(passed).toMatchObject({ status: 'pass', submittedBy: 'cds:program',
      evidence: [expect.objectContaining({ kind: 'image', commit: repairedCommit })],
    });
    expect(capture.mock.calls.map(([request]) => ({ commit: request.commit, steps: request.programCase?.steps }))).toEqual([
      { commit, steps }, { commit: repairedCommit, steps },
    ]);
    expect(first.read().results[caseId]).toEqual(failed);
  }, 45_000);

  it('换部署重拍后只沿用同像素的通过项，保留旧任务的评分与证据', async () => {
    const nextCommit = 'e'.repeat(40);
    const darkId = 'compare/main/desktop-dark';
    const { reference, openBuild, capture } = browserScene(revision => revision === nextCommit
      ? '@media (prefers-color-scheme: dark) { ' + pixelPatch + ' }' : '');
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true, bothThemes: true, programPrototype: reference });
    const priorRound = await startRound(fixture);
    for (const theme of ['desktop-light', 'desktop-dark']) {
      const fields = { ...priorRound.input, slot: theme };
      await fixture.command('acceptance.capture', implementer, fields);
      await fixture.command('acceptance.recheck', designer, fields);
    }
    const referenceImageId = (await fixture.entry()).runs.find(row => row.id === priorRound.input.runId)?.visual?.['main/desktop-light']?.imageId;
    expect(referenceImageId).toBeTruthy();
    await finishHumanQuestion(fixture, priorRound.input.runId!, priorRound.read().id,
      `/api/projects/${projectId}/design/artifacts/${referenceImageId}`);
    await fixture.command('acceptance.sign', implementer, { runId: priorRound.input.runId });
    const earlier = priorRound.read();
    for (const id of [compareId, darkId]) {
      expect(earlier.results[id]).toMatchObject({ status: 'pass',
        attempts: [expect.objectContaining({ status: 'pass', evidence: expect.arrayContaining([expect.objectContaining({ commit, value: 0 })]) })],
      });
    }

    fixture.publishPreview({ commit: nextCommit, url: privatePreview.url });
    const nextRound = await startRound(fixture, 'changed', 'v37-redeployed-round', nextCommit);
    expect(nextRound.read().carryFrom).toMatchObject({ taskId: earlier.id, version: 37,
      items: expect.arrayContaining([compareId, darkId, reviewId]),
    });
    await vi.waitFor(() => expect(nextRound.read().replay).toMatchObject({ requested: 3, remaining: 1, finishedAt: expect.any(String) }),
      { timeout: 20_000 });
    const retaken = nextRound.read().results;
    expect(retaken[darkId]?.status ?? 'not-run').toBe('not-run');
    expect(retaken[darkId]?.from).toBeUndefined();
    expect(priorRound.read().results).toEqual(earlier.results);
    expect(retaken[compareId]).toMatchObject({ status: 'pass', from: { taskId: earlier.id, version: 37 },
      evidence: expect.arrayContaining([expect.objectContaining({ commit: nextCommit, value: 0 })]),
    });
    expect(retaken[reviewId]).toMatchObject({ status: 'pass', from: { taskId: earlier.id, version: 37 },
      judgedBy: designer.id, judgedAt: earlier.results[reviewId].judgedAt,
      evidence: [expect.objectContaining({ commit: nextCommit, marks: earlier.results[reviewId].evidence[0].marks })],
    });
    const run = (await fixture.entry()).runs.find(row => row.id === nextRound.input.runId);
    expect(run?.visual?.['main/desktop-dark']).toMatchObject({ commit: nextCommit, imageId: expect.any(String) });
    expect(run?.visual?.['main/desktop-dark']?.pixelDifference).toBeCloseTo(0.5, 1);

    await fixture.command('acceptance.answer', implementer, { runId: nextRound.input.runId, items: [darkId] });
    await vi.waitFor(() => expect(nextRound.read().replay).toMatchObject({ requested: 1, remaining: 0, finishedAt: expect.any(String) }));
    expect(openBuild.mock.calls.map(([build]) => build.commit)).toEqual([commit, commit, commit, commit, nextCommit, nextCommit]);
    const answered = nextRound.read().results;
    expect(answered[darkId]).toMatchObject({ status: 'pass',
      evidence: expect.arrayContaining([expect.objectContaining({ commit: nextCommit, value: expect.any(Number) })]),
    });
    const difference = answered[darkId].evidence.find(row => row.commit === nextCommit && row.value !== undefined)?.value;
    expect(difference).toBeCloseTo(0.5, 1);
    expect(answered[darkId].from).toBeUndefined();
    expect(answered[compareId]).toEqual(retaken[compareId]);
    expect(priorRound.read().results).toEqual(earlier.results);
  }, 60_000);

  it('MongoDB 重载后空标准仍能复拍沿用，实际标准改变的检查必须重查', async () => {
    const capture = vi.fn<DesignAcceptanceCapture>(async () => ({
      ...observed(), readyMs: 120, pixelDifference: 0, comparisons: { last: 0 }, layoutIssues: [],
    }));
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true, visual: true });
    const prior = await startRound(fixture);
    await fixture.command('acceptance.capture', implementer, prior.input);
    const original = prior.read();
    const stored = BSON.deserialize(BSON.serialize(original, { ignoreUndefined: false })) as typeof original;
    // There is no eligible comparison to keep the changed scope alive on its own.
    delete stored.results[compareId];
    const same = 'visual/main/desktop-light/V-02';
    const modified = 'visual/main/desktop-light/V-04';
    expect(stored.results[same]?.status).toBe('pass');
    expect(stored.results[modified]?.status).toBe('pass');
    expect(stored.cases.find(item => item.caseId === same)!.assertions[0].standard).toBeNull();
    stored.cases.find(item => item.caseId === modified)!.assertions[0].standard = { max: 1 };
    const getTask = prior.tasks.getTask.bind(prior.tasks);
    vi.spyOn(prior.tasks, 'getTask').mockImplementation(id => id === original.id ? stored : getTask(id));
    const nextCommit = 'e'.repeat(40);
    fixture.publishPreview({ commit: nextCommit, url: privatePreview.url });
    const changed = await startRound(fixture, 'changed', 'reload-visual-standards', nextCommit);
    expect(changed.read().scope).toBe('changed');
    expect(changed.read().carryFrom?.items).toContain(same);
    expect(changed.read().carryFrom?.items).not.toContain(modified);
    await vi.waitFor(() => expect(changed.read().replay?.finishedAt).toBeTruthy());
    expect(changed.read().results[same]).toMatchObject({ status: 'pass', from: { taskId: original.id } });
    expect(changed.read().results[modified]).toBeUndefined();
  });

  it.each([
    { name: '旧断言的空预期经 MongoDB 保存为 null', persisted: true, emptyRound: false },
    { name: '最近一轮还没有程序取证', persisted: false, emptyRound: true },
  ])('$name 时仍沿用同条件、已通过的对照', async ({ persisted, emptyRound }) => {
    const nextCommit = 'e'.repeat(40);
    const capture = vi.fn<DesignAcceptanceCapture>(async () => ({
      ...observed(), readyMs: 120, pixelDifference: 0, comparisons: { last: 0 }, layoutIssues: [],
    }));
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true });
    const prior = await startRound(fixture);
    await fixture.command('acceptance.capture', implementer, prior.input);
    const source = prior.read();
    expect(source.results[compareId]).toMatchObject({ status: 'pass' });

    if (persisted) {
      const stored = BSON.deserialize(BSON.serialize(source, { ignoreUndefined: false })) as typeof source;
      expect(stored.cases.find(item => item.caseId === compareId)?.assertions[0].expected).toBeNull();
      const getTask = prior.tasks.getTask.bind(prior.tasks);
      vi.spyOn(prior.tasks, 'getTask').mockImplementation(id => id === source.id ? stored : getTask(id));
    }

    fixture.publishPreview({ commit: nextCommit, url: privatePreview.url });
    if (emptyRound) {
      const empty = await startRound(fixture, 'all', 'v37-empty-redeployed-round', nextCommit);
      expect(empty.read().results).toEqual({});
    }

    const changed = await startRound(fixture, 'changed', 'v37-changed-redeployed-round', nextCommit);
    expect(changed.read().carryFrom).toMatchObject({ taskId: source.id, runId: prior.input.runId, items: [compareId] });
    await vi.waitFor(() => expect(changed.read().replay).toMatchObject({ requested: 1, remaining: 0, finishedAt: expect.any(String) }));
    expect(changed.read().results[compareId]).toMatchObject({ status: 'pass', from: { taskId: source.id },
      evidence: expect.arrayContaining([expect.objectContaining({ commit: nextCommit, value: 0 })]),
    });
  });

  it('最近一轮独立复验不一致时，从有效旧轮复拍并保留失败记录', async () => {
    const scored = { ...observed(), readyMs: 120, pixelDifference: 0, comparisons: { last: 0 }, layoutIssues: [] };
    const capture = vi.fn<DesignAcceptanceCapture>(async () => scored);
    const fixture = await setup(37, capture, { privatePreview: true, scoped: true });
    const older = await startRound(fixture);
    await fixture.command('acceptance.capture', implementer, older.input);
    expect(older.read().results[compareId]).toMatchObject({ status: 'pass', submittedBy: 'cds:program' });

    const failed = await startRound(fixture, 'all', 'v37-failed-recheck-round');
    await fixture.command('acceptance.capture', implementer, failed.input);
    for (let attempt = 0; attempt < designRecheckAttempts; attempt += 1) capture.mockResolvedValueOnce({ ...scored, fixtureDigest: 'd'.repeat(64) });
    await fixture.command('acceptance.recheck', designer, failed.input);
    const invalidRun = (await fixture.entry()).runs.find(run => run.id === failed.input.runId);
    expect(invalidRun?.programEvidence?.['main/desktop-light']?.review).toMatchObject({ matched: false });

    const nextCommit = 'e'.repeat(40);
    fixture.publishPreview({ commit: nextCommit, url: privatePreview.url });
    const changed = await startRound(fixture, 'changed', 'v37-after-failed-recheck', nextCommit);
    expect(changed.read().carryFrom).toMatchObject({ taskId: older.read().id, runId: older.input.runId, items: [compareId] });
    await vi.waitFor(() => expect(changed.read().replay).toMatchObject({ requested: 1, remaining: 0, finishedAt: expect.any(String) }));
    expect(changed.read().results[compareId]).toMatchObject({ status: 'pass', from: { taskId: older.read().id },
      evidence: expect.arrayContaining([expect.objectContaining({ commit: nextCommit })]),
    });
    expect((await fixture.entry()).runs.find(run => run.id === failed.input.runId)).toEqual(invalidRun);
  });
});

describe('V37 项目验收方式版本', () => {
  it('从项目目录锁定方式和技能数值范围，新一轮采用新版且停用原因可回读', async () => {
    const fixture = await setup(37, undefined, { privatePreview: true, scoped: true });
    const tasks = fixture.acceptanceTasks!;
    const wayId = 'fixture-keyboard-budget';
    const judgeType = 'fixture-keyboard-latency';
    const caseId = wayId + '/focus';
    const skill = 'fixture-keyboard-skill';
    const register = (max: number, prior?: { id: string; version: number }) => tasks.publishTemplate({
      projectId, title: '合成项目键盘验收', ...(prior ? { templateId: prior.id, expectedVersion: prior.version } : {}),
      designWay: {
        id: wayId, name: '键盘到达焦点', ask: '焦点能多快到达操作按钮', what: '设置页面的主按钮',
        how: ['按 Tab，到达目标操作'], pass: '实测耗时在范围内', who: '项目测试成员',
        make: '从设置页面的主操作出题', types: [judgeType], standard: `最多 ${max} 毫秒`, on: 'add',
        skills: { ask: [skill], answer: [skill] },
      },
      judgeTypes: [{
        id: judgeType, name: '键盘操作用时', skill, evidence: 'number', description: '提交实测毫秒数',
      }],
      cases: [{
        caseId: 'focus', title: '焦点到达主操作', module: '录入设置', criticality: 'standard', environments: ['cds'],
        breadcrumb: ['设置', '主操作'], entryPath: '/design?screen=main', preconditions: [], inputs: [],
        steps: [{ id: 'keyboard', action: '用键盘移到主按钮', expected: '读出耗时' }],
        assertions: [{ id: 'elapsed', description: '焦点耗时', type: judgeType, standard: { min: 0, max } }],
        evidenceRequired: true, cleanup: 'none', cleanupInstructions: '', owner: designer.id,
      }],
    }, designer.id);
    const configure = (type: 'acceptance.enable' | 'acceptance.disable', extra: Record<string, unknown> = {}) =>
      fixture.service.command(projectId, designer, { type, designId, version: 37, method: wayId, requestId: 'fixture-' + type, ...extra });
    async function start(requestId: string) {
      const started = await fixture.startPreview('all', requestId);
      const run = (await fixture.entry()).runs.find(run => run.id === started.runId);
      expect(run?.taskId).toBeTruthy();
      return tasks.getTask(run!.taskId!);
    }
    async function measure(id: string, submissionId: string) {
      const { leaseToken } = await tasks.claim(id, implementer.label, implementer.id);
      await tasks.submit(id, caseId, leaseToken, { submissionId,
        evidence: [{ kind: 'trace', caption: '合成焦点用时', assertionId: 'elapsed', commit, value: 600 }],
      }, implementer.id);
      await tasks.release(id, leaseToken, implementer.id);
      return tasks.getTask(id).results[caseId];
    }
    await expect(configure('acceptance.enable', { method: 'fixture-unregistered', requestId: 'v37-unregistered-way' }))
      .rejects.toMatchObject({ status: 400 });
    const published = await register(900);
    const catalogue = await fixture.service.workspace(projectId, designer);
    expect(catalogue.ways).toEqual(expect.arrayContaining([expect.objectContaining({
      id: wayId, version: 1, project: projectId, owner: designer.id, types: [judgeType], skills: { ask: [skill], answer: [skill] },
    })]));
    expect(catalogue.judgeTypes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: judgeType, version: 1, skill, evidence: 'number', owner: designer.id }),
    ]));
    await configure('acceptance.enable');

    const first = await start('v37-catalogue-first');
    expect(first.ways).toEqual(expect.arrayContaining([expect.objectContaining({ id: wayId, version: 1, standard: '最多 900 毫秒' })]));
    expect(first.cases.find(item => item.caseId === caseId)).toMatchObject({
      wayId, wayVersion: 1, designId, version: 37,
      assertions: [expect.objectContaining({ type: judgeType, scoring: 'number', standard: { min: 0, max: 900 } })],
    });

    expect(await register(200, published)).toMatchObject({
      version: 2, designWay: { id: wayId, version: 2, history: [expect.objectContaining({ version: 1 }), expect.objectContaining({ version: 2 })] },
    });
    expect(await measure(first.id, 'first-version-evidence')).toMatchObject({ status: 'pass' });
    const second = await start('v37-catalogue-second');
    expect(second.cases.find(item => item.caseId === caseId)).toMatchObject({
      wayVersion: 2, assertions: [expect.objectContaining({ type: judgeType, scoring: 'number', standard: { min: 0, max: 200 } })],
    });
    expect(await measure(second.id, 'second-version-evidence')).toMatchObject({ status: 'fail' });

    const reason = '本版键盘响应改由另一项核验';
    await configure('acceptance.disable', { reason });
    const reloaded = new DesignWorkspaceService(fixture.store, { acceptanceTasks: tasks });
    expect((await reloaded.workspace(projectId, designer)).designs[0].methodSettings?.[37]?.[wayId])
      .toMatchObject({ enabled: false, reason, by: { id: designer.id } });
    expect((await start('v37-catalogue-disabled')).cases.map(item => item.caseId)).not.toContain(caseId);
    expect(tasks.getTask(first.id)).toMatchObject({ ways: first.ways, cases: first.cases });
    expect(tasks.getTask(first.id).results[caseId]).toMatchObject({
      status: 'pass', attempts: [expect.objectContaining({ submissionId: 'first-version-evidence' })],
    });
    expect(tasks.getTask(second.id)).toMatchObject({ ways: second.ways, cases: second.cases });
    expect(tasks.getTask(second.id).results[caseId]).toMatchObject({
      status: 'fail', attempts: [expect.objectContaining({ submissionId: 'second-version-evidence' })],
    });
  });
});
