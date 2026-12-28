import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { createDesignWorkspaceRouter } from '../../src/routes/design-workspace.js';
import { DesignLibraryCheckpoints, encodeLibrarySnapshot, libraryCheckpointStats } from '../../src/services/design-library-checkpoint.js';
import { DesignBoardService } from '../../src/services/design-board.js';
import { MongoDesignWorkspaceStore, projectReviewerLookup } from '../../src/services/design-review-notices.js';
import type { DesignReferenceCapture } from '../../src/services/design-framework-browser.js';
import { readDesignPackage } from '../../src/services/design-package.js';
import { DesignWorkspaceService, type DesignActor, type DesignWorkspaceCommit } from '../../src/services/design-workspace.js';
import type { ProjectRevisionStore } from '../../src/services/project-revision-store.js';
import { designMethodsState } from '../../src/shared/design-methods.js';
import type { DesignEntry, DesignRun, DesignVersion, DesignWorkspace } from '../../src/shared/design-workspace.js';
import { buildZip, crc32 } from '../../src/utils/zip.js';
import { passedStates, withAcceptanceStandard } from '../helpers/versioned-design-fixture.js';

const project = 'design-v20-fixture';
const designId = 'DSN-v20';
const otherDesignId = 'DSN-other';
const commit = 'b'.repeat(40);
const preview = { commit, url: 'https://design-fixture.test/' };
const publishedAt = '2026-11-25T00:00:00.000Z';
const disabledAt = '2026-11-25T01:00:00.000Z';
const enabledAt = '2026-11-25T02:00:00.000Z';
const reviewer: DesignActor = { kind: 'human', id: 'v20-reviewer', label: '合成审核员', permissions: ['read', 'write', 'approve'] };
const reason = '合成流程环境正在重新准备，停用后保留原验收记录。';
const notApplicable = { applicable: false, reason: '本夹具只验证验收方法开关。' };

function published(version: number): DesignVersion {
  return {
    version, title: `验收稿 V${version}`, sourceCommit: 'a'.repeat(40), sha256: 'c'.repeat(64),
    prototypeId: `prototype-${version}`, createdAt: publishedAt, publisher: { id: 'publisher', label: '合成出稿人' },
    acceptanceMode: 'objective',
    acceptancePlan: { mece: notApplicable, compare: notApplicable, visual: notApplicable, regress: notApplicable, flow: { applicable: true } },
    screens: [{ id: 'main', name: '实施画面', route: '#main', viewport: 'desktop', themes: ['light'], impl: '/implementation' }],
    acceptance: [{
      id: 'A-measure', rule: `实施画面验收条目 V${version}`, screenId: 'main', how: 'measure', priority: 'high',
      slots: ['desktop-light'], expected: '检查：主体可见。',
    }],
    rationale: '只在打开版本后读取的完整思路。'.repeat(80),
    spec: { rules: `版本 ${version} 的完整组件规范。`.repeat(80) },
    delivery: { archiveId: `archive-${version}`, archiveRoot: '', warnings: [], files: [{
      id: `document-${version}`, path: `fixture-private-appendix-${version}.md`,
      kind: 'document', size: 123, sha256: 'd'.repeat(64), text: true,
    }] },
    tags: ['验收'], decisionIds: [], resolves: {},
  };
}

const originalRun: DesignRun = {
  id: 'RUN-v20', version: 20, target: 'installed', commit, previewUrl: preview.url, createdAt: publishedAt,
  cells: [{ itemId: 'A-measure', slot: 'desktop-light', status: 'passed', actual: '实测主体可见。' }],
  flows: [{
    id: 'first-flow', title: '示例流程', role: '评审成员', dimension: 'correctness', by: 'publisher', at: publishedAt, status: 'failed',
    steps: [{ action: '打开手段', expected: '结果可见', actual: '夹具记录了未显示的结果', status: 'failed' }],
  }],
  verdict: 'failed', issues: {},
};

function memoryStore(rows: DesignWorkspaceCommit[] = []): ProjectRevisionStore<DesignWorkspaceCommit> {
  return {
    async read(projectId, after) {
      return structuredClone(rows.filter(row => row.projectId === projectId && row.revision > after));
    },
    async append(row) {
      if (row.revision !== rows.length + 1) return false;
      rows.push(structuredClone(row));
      return true;
    },
    async readAsset(projectId, revision, id) {
      const asset = rows.find(row => row.projectId === projectId && row.revision === revision)?.assets?.find(asset => asset.id === id);
      return asset && structuredClone(asset);
    },
  };
}

function fixture() {
  const rows: DesignWorkspaceCommit[] = [];
  function seed(design: DesignWorkspaceCommit['design']) {
    const revision = rows.length + 1;
    rows.push({ projectId: project, revision, request: {
      key: `fixture-${revision}`, fingerprint: `fixture-${revision}`, result: { type: 'fixture' },
    }, design: structuredClone(design) });
  }
  seed({ id: designId, version: published(18) });
  seed({ id: designId, version: published(19), implementation: {
    version: 19, screens: [{ screenId: 'main', path: '/verified-implementation', readySelector: '#verified', at: publishedAt, by: 'publisher' }],
  } });
  seed({ id: designId, version: published(20), frozen: 20, run: originalRun });
  seed({ id: otherDesignId, version: published(1) });
  const store = memoryStore(rows);
  let time = disabledAt;
  const service = new DesignWorkspaceService(store, {
    now: () => new Date(time),
    resolveInstalled: async (id, expected) => id === project && (!expected || expected === commit) ? preview : undefined,
  });
  let sequence = 0;
  return {
    service, store, now(at: string) { time = at; },
    command(type: string, fields: object = {}, actor = reviewer) {
      return service.command(project, actor, { designId, requestId: `request-${++sequence}`, type, ...fields });
    },
    async entry() {
      return (await service.workspace(project, reviewer)).designs.find(row => row.id === designId)!;
    },
  };
}

function flowState(entry: DesignEntry, run = entry.runs.at(-1)) {
  return designMethodsState(entry.versions.find(version => version.version === run?.version)!, run, entry)
    .methods.find(method => method.id === 'flow');
}

describe('V20 验收手段开关', () => {
  const flow = { version: 20, method: 'flow' };

  it('拒绝空理由、无确认权限和非实施基线版本', async () => {
    const f = fixture();
    await expect(f.command('acceptance.disable', flow)).rejects.toMatchObject({ status: 400 });
    await expect(f.command('acceptance.disable', { ...flow, reason: '  ' })).rejects.toMatchObject({ status: 400 });
    await expect(f.command('acceptance.disable', { ...flow, reason }, { ...reviewer, permissions: ['read', 'write'] }))
      .rejects.toMatchObject({ status: 403 });
    await expect(f.command('acceptance.disable', { ...flow, reason }, { ...reviewer, kind: 'agent' }))
      .rejects.toMatchObject({ status: 403 });
    await expect(f.command('acceptance.disable', { ...flow, version: 19, reason })).rejects.toMatchObject({ status: 409 });
    expect(flowState(await f.entry())).toMatchObject({ status: 'failed' });
  });

  it('停用和重新启用会重算结论，保留原证据和审计记录', async () => {
    const f = fixture();
    expect(flowState(await f.entry())).toMatchObject({ status: 'failed' });
    const receipt = await f.command('acceptance.disable', { ...flow, reason });
    expect(receipt.result).toMatchObject({ type: 'acceptance.disable', designId, version: 20 });
    let entry = await f.entry();
    expect(flowState(entry)).toMatchObject({ status: 'disabled', reason });
    expect(entry.runs[0]).toMatchObject({ verdict: 'passed', flows: originalRun.flows });
    const stopped = JSON.stringify((await f.store.read(project, 0)).at(-1)?.design);
    expect(stopped).toContain(disabledAt);
    expect(stopped).toContain(reason);
    expect(stopped).toMatch(/v20-reviewer|合成审核员/);
    const { by: _by, at: _at, status: _status, ...unfinishedFlow } = originalRun.flows![0];
    await expect(f.command('acceptance.flow', { runId: originalRun.id, commit, flow: unfinishedFlow }))
      .rejects.toMatchObject({ status: 409 });

    f.now(enabledAt);
    expect((await f.command('acceptance.enable', flow)).result).toMatchObject({ type: 'acceptance.enable', designId, version: 20 });
    entry = await f.entry();
    expect(flowState(entry)).toMatchObject({ status: 'failed', progress: { failed: 1, total: 1 } });
    expect(entry.runs[0].flows).toEqual(originalRun.flows);
    const resumed = JSON.stringify((await f.store.read(project, 0)).at(-1)?.design);
    expect(resumed).toContain(enabledAt);
    expect(resumed).toMatch(/v20-reviewer|合成审核员/);
  });

  it('重新开跑后的设置不会改写已签收运行的结论和停用状态', async () => {
    const f = fixture();
    await f.command('acceptance.disable', { ...flow, reason });
    await f.command('acceptance.sign', { runId: originalRun.id });
    const signed = (await f.entry()).runs[0];
    expect(signed.signed).toMatchObject({ verdict: 'passed', by: reviewer.id });
    await expect(f.command('acceptance.enable', flow)).rejects.toMatchObject({ status: 409 });
    await f.command('acceptance.start', { version: 20, target: 'installed', commit });
    f.now(enabledAt);
    await f.command('acceptance.enable', flow);
    const entry = await f.entry();
    expect(entry.runs[0]).toEqual(signed);
    expect(flowState(entry, entry.runs[0])).toMatchObject({ status: 'disabled', reason });
    expect(flowState(entry)).toMatchObject({ status: 'notrun' });
  });
});

describe('设计历史冷读', () => {
  const revision = (number: number): DesignWorkspaceCommit => ({
    projectId: project, revision: number,
    request: { key: `cold-${number}`, fingerprint: `cold-${number}`, result: { type: 'fixture' } },
    design: { id: designId, version: published(number) },
  });

  it('同项目只做一次全量读取，等待者仍能看见新增修订，其他项目可独立加载', async () => {
    let complete!: (rows: DesignWorkspaceCommit[]) => void;
    const cold = new Promise<DesignWorkspaceCommit[]>(resolve => { complete = resolve; });
    const read = vi.fn<ProjectRevisionStore<DesignWorkspaceCommit>['read']>((id, after) => {
      if (id !== project) return Promise.resolve([]);
      return after === 0 ? cold : Promise.resolve(after === 1 ? [revision(2)] : []);
    });
    const service = new DesignWorkspaceService({ read, append: async () => true });

    const first = service.planningLinks(project);
    const second = service.planningLinks(project);
    const third = service.planningLinks(project);
    expect(await service.planningLinks('other-project')).toEqual([]);
    expect(read.mock.calls).toEqual([[project, 0], ['other-project', 0]]);

    complete([revision(1)]);
    const [initial, ...subsequent] = await Promise.all([first, second, third]);
    expect(initial).toMatchObject([{ id: designId, version: 1 }]);
    expect(subsequent).toEqual([
      [expect.objectContaining({ id: designId, version: 2 })],
      [expect.objectContaining({ id: designId, version: 2 })],
    ]);
    expect(read.mock.calls.filter(([id, after]) => id === project && after === 0)).toHaveLength(1);
  });

  it('首次加载失败后释放等待中的请求，后续可以重新冷读', async () => {
    let abort!: (error: Error) => void;
    const failedLoad = new Promise<DesignWorkspaceCommit[]>((_resolve, reject) => { abort = reject; });
    const read = vi.fn<ProjectRevisionStore<DesignWorkspaceCommit>['read']>()
      .mockReturnValueOnce(failedLoad)
      .mockResolvedValue([revision(1)]);
    const service = new DesignWorkspaceService({ read, append: async () => true });
    const result = Promise.allSettled([service.planningLinks(project), service.planningLinks(project)]);
    expect(read).toHaveBeenCalledTimes(1);
    const error = new Error('cold read failed');
    abort(error);
    expect(await result).toEqual([{ status: 'rejected', reason: error }, { status: 'rejected', reason: error }]);
    expect(await service.planningLinks(project)).toMatchObject([{ id: designId, version: 1 }]);
    expect(read.mock.calls).toEqual([[project, 0], [project, 0]]);
  });
});

describe('V20 设计工作区投影', () => {
  it('列表只返回各稿件最新摘要，详情只载入被打开和对照的版本', async () => {
    const { service } = fixture();
    const full = await service.workspace(project, reviewer);
    expect(full.designs.find(row => row.id === designId)?.versions.map(row => row.version)).toEqual([18, 19, 20]);
    expect(JSON.stringify(full)).toContain('fixture-private-appendix-20.md');

    const summary = await service.workspace(project, reviewer, { summary: true });
    expect(summary.designs.map(row => [row.id, row.versions.map(version => version.version)])).toEqual([
      [designId, [20]], [otherDesignId, [1]],
    ]);
    expect(summary.designs[0].versions[0].title).toBe('验收稿 V20');
    expect(JSON.stringify(summary)).not.toContain('fixture-private-appendix');
    expect(JSON.stringify(summary)).not.toContain('实施画面验收条目');
    expect(JSON.stringify(summary).length).toBeLessThan(JSON.stringify(full).length);

    const detail = await service.workspace(project, reviewer, { designId, version: 19, fromVersion: 18 });
    expect(detail.designs.map(row => row.id)).toEqual([designId]);
    const [comparison, selected, latest] = detail.designs[0].versions;
    expect(comparison).toMatchObject({ version: 18, delivery: { archiveId: 'archive-18' } });
    expect(selected).toMatchObject({ version: 19, delivery: { archiveId: 'archive-19' },
      screens: [{ id: 'main', impl: '/verified-implementation', readySelector: '#verified' }] });
    expect(latest).toMatchObject({ version: 20, title: '验收稿 V20' });
    expect(JSON.stringify(latest)).not.toContain('fixture-private-appendix');
    expect(JSON.stringify(latest)).not.toContain('实施画面验收条目');
    expect(await service.workspace(project, reviewer)).toEqual(full);
  });

  it('在项目鉴权后的同一路由选择摘要或按需版本', async () => {
    const { service } = fixture();
    const app = express();
    app.use('/api', createDesignWorkspaceRouter({ service, resolveAccess: (req, id) =>
      id === project && req.get('x-fixture-member') === 'allowed' ? reviewer : null }));
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/${project}/design`;
      const headers = { 'x-fixture-member': 'allowed' };
      expect((await fetch(origin + '?view=summary')).status).toBe(404);
      const collection = await fetch(origin + '?view=summary', { headers });
      expect(collection.headers.get('cache-control')).toBe('private, no-store');
      expect(collection.status).toBe(200);
      const summary = await collection.json() as DesignWorkspace;
      expect(summary.designs[0].versions.map(version => version.version)).toEqual([20]);
      const detail = await fetch(origin + `?designId=${designId}&version=19&fromVersion=18`, { headers });
      expect(detail.status).toBe(200);
      expect((await detail.json() as DesignWorkspace).designs.map(row => row.id)).toEqual([designId]);
      expect((await fetch(origin + `?designId=${designId}&version=19x`, { headers })).status).toBe(400);
      expect((await fetch(origin + '?designId=DSN-missing&version=20', { headers })).status).toBe(404);
      const thumbnails = `?view=thumbnails&designId=${designId}&version=19`;
      expect((await fetch(origin + thumbnails)).status).toBe(404);
      expect((await fetch(origin.replace(project, 'outside-project') + thumbnails, { headers })).status).toBe(404);
      const unavailable = await fetch(origin + thumbnails, { headers });
      expect(unavailable.status).toBe(200);
      expect(unavailable.headers.get('cache-control')).toBe('private, no-store');
      expect(await unavailable.json()).toMatchObject({ designId, version: 19, state: 'unavailable', total: 1, completed: 0, renders: {} });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

// 3 秒合成纯色 H.264，验证实际容器数据，测试运行时无需转码工具。
const mp4 = Buffer.from(`
AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMsbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAC7gAAQAA
AQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAgAAAld0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAC7gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAA
AAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAu4AAAAAAABAAAAAAHP
bWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAwABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRl
b0hhbmRsZXIAAAABem1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAA
AQAAATpzdGJsAAAAtnN0c2QAAAAAAAAAAQAAAKZhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAA
AAABFUxhdmM2MS4xOS4xMDEgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAALGF2Y0MBQsAK/+EAFWdCwAraewEQAAADABAAAAMA
KPEiagEABGjOD8gAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAAAbQAAAAAAAAAYc3R0cwAAAAAAAAABAAAAAwAAQAAA
AAAUc3RzcwAAAAAAAAABAAAAAQAAABxzdHNjAAAAAAAAAAEAAAABAAAAAwAAAAEAAAAgc3RzegAAAAAAAAAAAAAAAwAAABcA
AAAJAAAACQAAABRzdGNvAAAAAAAAAAEAAANcAAAAYXVkdGEAAABZbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwA
AAAAAAAAAAAAAAAsaWxzdAAAACSpdG9vAAAAHGRhdGEAAAABAAAAAExhdmY2MS43LjEwMwAAAAhmcmVlAAAAMW1kYXQAAAAT
ZYiEOhGKAAIxccAAQ8o4AAgF4AAAAAVBmiAUpQAAAAVBmkAVpQ==
`, 'base64');
const demo = [{ screen: 'demo', title: '演示入口', tip: '先打开稿件。' }];
const video = {
  page: 'accept', file: 'videos/example.mp4', title: '验收方式演示', chapters: [
    { method: 'mece', title: '覆盖', start: 0 },
    { method: 'compare', title: '对照', start: 1 },
  ],
};

function demoBundle(overrides: Record<string, unknown> = {}, media: Buffer | null = mp4,
  extraFiles: { name: string; data: Buffer }[] = [], format: 'publication' | 'historical' = 'publication') {
  const manifest = {
    project, title: '合成演示稿', prototypeVersion: 1, date: '2026-11-25',
    prototype: 'dist/index.html', rationale: '思路.md', checks: 'checks/result.json', docs: [], notes: '使用合成画面。',
    screens: [{ id: 'demo', name: '演示画面', route: '#/demo', viewport: 'desktop', themes: ['light'], entryReadySelector: 'main' }],
    acceptance: [{
      id: 'A-01', screenId: 'demo', how: 'measure', rule: '画面能打开', expected: '主体显示。检查：main 可见。',
    }],
    demo, videos: [video], ...overrides,
  };
  return buildZip([
    { name: 'design.json', data: JSON.stringify(format === 'publication' ? withAcceptanceStandard(manifest) : manifest) },
    { name: '思路.md', data: '# 思路（V1）\n按照合成画面核对。' },
    { name: '交付说明.md', data: '# 交付（V1）\n在验收页打开受保护视频。' },
    { name: 'dist/index.html', data: '<!doctype html><html><body><main>合成画面</main></body></html>' },
    { name: 'checks/states.json', data: JSON.stringify(passedStates(manifest, '<!doctype html><html><body><main>合成画面</main></body></html>')) },
    { name: 'checks/result.json', data: JSON.stringify({ passed: 1, total: 1, items: [{ name: '打开画面', pass: true }] }) },
    { name: 'versions.json', data: JSON.stringify({ versions: [] }) },
    { name: 'changes/index.json', data: JSON.stringify({ to: 1, from: [] }) },
    ...(media === null ? [] : [{ name: video.file, data: media }]),
    ...extraFiles,
  ]);
}

describe('V20 演示流程和视频归档', () => {
  it.each([
    ['演示引用不存在的画面', () => demoBundle({ demo: [{ ...demo[0], screen: 'missing' }] })],
    ['视频为包外链接', () => demoBundle({ videos: [{ ...video, file: 'https://example.test/external.mp4' }] })],
    ['视频未随包提供', () => demoBundle({}, null)],
    ['文件带 MP4 后缀但内容不可识别', () => demoBundle({}, Buffer.from('这是一段纯文本'))],
    ['章节方法重复', () => demoBundle({ videos: [{ ...video, chapters: [video.chapters[0], { ...video.chapters[0], start: 1 }] }] })],
    ['章节秒数倒序', () => demoBundle({ videos: [{ ...video, chapters: [...video.chapters].reverse() }] })],
  ])('拒绝%s', async (_label, make) => {
    await expect(readDesignPackage(make())).rejects.toMatchObject({ status: 400 });
  });

  it('在发布时保存流程与章节，新版本关联同项目的归档视频', async () => {
    const store = memoryStore();
    const service = new DesignWorkspaceService(store);
    await service.publish(project, reviewer, {
      requestId: 'demo-video-publication', intent: 'create', sourceMode: 'private', designKey: 'fixture/demo',
      sourcePath: 'design/fixture-demo', sourceCommit: 'c'.repeat(40),
    }, demoBundle());
    const revision = (await store.read(project, 0))[0];
    expect(revision.design?.version).toMatchObject({ demo, videos: [video] });
    expect(revision.design?.version?.delivery?.files).toContainEqual(expect.objectContaining({ path: video.file, size: mp4.length }));
  });

  it('只在打开版本后从旧签发归档加载流程和视频，保留原始记录', async () => {
    const bytes = demoBundle({}, mp4, [], 'historical');
    const parsed = await readDesignPackage(bytes);
    const archiveId = 'legacy-v20-archive';
    const record: DesignWorkspaceCommit = {
      projectId: project, revision: 1, request: {
        key: 'legacy-v20', fingerprint: 'legacy-v20', result: { type: 'package', designId, version: 20 },
      },
      assets: [{ id: archiveId, mime: 'application/zip', base64: bytes.toString('base64') }],
      design: { id: designId, version: {
        ...published(20), sha256: parsed.sha256, screens: parsed.screens, acceptance: parsed.acceptance,
        delivery: { archiveId, archiveRoot: parsed.delivery.archiveRoot, warnings: [],
          files: parsed.delivery.index.map((file, index) => ({ ...file, id: `legacy-file-${index}` })) },
      } },
    };
    const store = memoryStore([record]);
    const archiveReads: string[] = [];
    const originalReadAsset = store.readAsset!;
    store.readAsset = (projectId, revision, id) => {
      archiveReads.push(id);
      return originalReadAsset(projectId, revision, id);
    };
    const service = new DesignWorkspaceService(store);
    await service.workspace(project, reviewer, { summary: true });
    expect(archiveReads).toEqual([]);
    const detail = await service.workspace(project, reviewer, { designId, version: 20 });
    expect(detail.designs[0].versions[0]).toMatchObject({ version: 20, demo, videos: [video] });
    expect([...new Set(archiveReads)]).toEqual([archiveId]);
    expect(await store.read(project, 0)).toEqual([record]);
  });
});

function referencePng(width: number, height: number) {
  const chunk = (name: string, data: Buffer) => {
    const bytes = Buffer.alloc(data.length + 12);
    bytes.writeUInt32BE(data.length);
    bytes.write(name, 4, 'ascii');
    data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, data.length + 8)), data.length + 8);
    return bytes;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width * 3 + 1) * height))), chunk('IEND', Buffer.alloc(0))]);
}

function referenceFixture(referenceCapture: DesignReferenceCapture, bundle = demoBundle()) {
  const store = memoryStore();
  const service = new DesignWorkspaceService(store, { referenceCapture });
  return {
    store, service,
    async publish() {
      const receipt = await service.publish(project, reviewer, {
        requestId: 'reference-publication', intent: 'create', sourceMode: 'private', designKey: 'fixture/reference',
        sourcePath: 'design/fixture-reference', sourceCommit: 'c'.repeat(40),
      }, bundle);
      return receipt.result.designId!;
    },
    async version(id: string) {
      return (await service.workspace(project, reviewer, { designId: id, version: 1 })).designs[0].versions[0];
    },
    generate(id: string, actor = reviewer) {
      return service.command(project, actor, {
        type: 'reference.generate', requestId: 'reference-retry', designId: id, version: 1,
      });
    },
  };
}

describe('V20 自动生成对照图', () => {
  const desktop = referencePng(1280, 800);

  it('私有发布后为已声明的画面生成对应的 PNG，项目外无法读取', async () => {
    const capture = vi.fn(async function* (prototype: Buffer, targets: Parameters<DesignReferenceCapture>[1]) {
      for (const target of targets) yield { ...target, bytes: desktop };
    });
    const fixture = referenceFixture(capture);
    const id = await fixture.publish();
    const sha256 = createHash('sha256').update(desktop).digest('hex');
    await vi.waitFor(async () => expect((await fixture.version(id)).renders?.demo?.light).toMatchObject({ sha256 }));
    expect(capture).toHaveBeenCalledOnce();
    const [prototype, targets] = capture.mock.calls[0];
    expect(prototype.toString('utf8')).toContain('<main>合成画面</main>');
    expect(targets).toEqual([{
      screen: expect.objectContaining({ id: 'demo', route: '#/demo', viewport: 'desktop' }), theme: 'light',
    }]);
    const assetId = (await fixture.version(id)).renders!.demo.light!.id;
    expect(await fixture.service.artifact(project, reviewer, assetId)).toMatchObject({ mime: 'image/png', bytes: desktop });
    await expect(fixture.service.artifact('different-project', reviewer, assetId)).rejects.toMatchObject({ status: 404 });
    await expect(fixture.service.artifact(project, { ...reviewer, permissions: ['write'] }, assetId))
      .rejects.toMatchObject({ status: 404 });
  });

  it('拒绝尺寸不符的结果，生成服务失败后可用原请求编号重试', async () => {
    const wrongSize = referencePng(375, 812);
    let attempts = 0;
    const fixture = referenceFixture(async function* (_prototype, targets) {
      attempts++;
      if (attempts === 1) yield { ...targets[0], bytes: wrongSize };
      if (attempts < 5) throw new Error('合成截图服务故障');
      yield { ...targets[0], bytes: desktop };
    });
    const id = await fixture.publish();
    const status = () => fixture.service.thumbnailStatus(project, reviewer, id, 1);
    await vi.waitFor(async () => expect(await status()).toMatchObject({ state: 'incomplete', completed: 0 }));
    expect(attempts).toBe(2);
    expect((await fixture.version(id)).renders?.demo?.light).toBeUndefined();
    await expect(fixture.generate(id, { ...reviewer, permissions: ['read', 'write'] })).rejects.toMatchObject({ status: 403 });
    expect((await fixture.generate(id)).result).toMatchObject({ type: 'reference.generate', designId: id, version: 1 });
    await vi.waitFor(async () => expect(await status()).toMatchObject({ state: 'incomplete', completed: 0 }));
    expect(attempts).toBe(4);
    expect((await fixture.version(id)).renders?.demo?.light).toBeUndefined();
    expect((await fixture.generate(id)).reused).toBe(true);
    await vi.waitFor(async () => expect((await fixture.version(id)).renders?.demo?.light).toBeDefined());
    expect(attempts).toBe(5);
  });

  it('按版本回读随稿图和生成进度，部分失败后沿用请求编号只补缺图', async () => {
    const archive = demoBundle({ screens: [
      { id: 'demo', name: '演示画面', route: '#/demo', viewport: 'desktop', themes: ['light', 'dark'], entryReadySelector: 'main' },
      { id: 'second', name: '第二画面', route: '#/second', viewport: 'desktop', themes: ['light'], entryReadySelector: 'main' },
    ] }, mp4, [{ name: 'screens/demo.light.png', data: desktop }]);
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const capture = vi.fn(async function* (_prototype: Buffer, targets: Parameters<DesignReferenceCapture>[1]) {
      if (capture.mock.calls.length === 1) {
        await paused;
        yield { ...targets[0], bytes: desktop };
        throw new Error('合成浏览器未能完成本轮');
      }
      if (capture.mock.calls.length < 5) throw new Error('合成浏览器暂不可用');
      for (const target of targets) yield { ...target, bytes: desktop };
    });
    const fixture = referenceFixture(capture, archive);
    const reader: DesignActor = { ...reviewer, permissions: ['read'] };
    try {
      const id = await fixture.publish();
      const read = () => fixture.service.thumbnailStatus(project, reader, id, 1);
      await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
      const running = await read();
      expect(running).toMatchObject({ designId: id, version: 1, state: 'running', total: 3, completed: 1 });
      const published = running.renders.demo.light;
      expect(published).toMatchObject({ sha256: createHash('sha256').update(desktop).digest('hex') });
      expect(running.renders.demo.dark).toBeUndefined();
      await expect(fixture.generate(id, reader)).rejects.toMatchObject({ status: 403 });
      await expect(fixture.service.thumbnailStatus(project, { ...reader, permissions: ['write'] }, id, 1))
        .rejects.toMatchObject({ status: 404 });

      release();
      await vi.waitFor(async () => expect(await read()).toMatchObject({ state: 'incomplete', total: 3, completed: 2 }));
      const dark = (await read()).renders.demo.dark;
      expect(dark).toBeDefined();
      expect((await fixture.generate(id)).reused).toBe(false);
      await vi.waitFor(async () => {
        expect(capture).toHaveBeenCalledTimes(4);
        expect(await read()).toMatchObject({ state: 'incomplete', total: 3, completed: 2 });
      });
      expect((await fixture.generate(id)).reused).toBe(true);
      await vi.waitFor(async () => expect(await read()).toMatchObject({ state: 'ready', total: 3, completed: 3 }));
      const ready = await read();
      expect(ready.renders.demo).toEqual({ light: published, dark });
      expect(ready.renders.second.light).toBeDefined();
      expect(capture.mock.calls.map(([, targets]) => targets.map(({ screen, theme }) => `${screen.id}/${theme}`))).toEqual([
        ['demo/dark', 'second/light'], ['second/light'], ['second/light'], ['second/light'], ['second/light'],
      ]);
      expect((await fixture.service.workspace(project, reviewer, { designId: id, version: 1 })).designs[0].runs).toEqual([]);
    } finally {
      release();
    }
  });

  it('无需重新提交或点击重试即可自动补齐未完成的缩略图', async () => {
    const archive = demoBundle({ screens: [
      { id: 'demo', name: '演示画面', route: '#/demo', viewport: 'desktop', themes: ['light', 'dark'], entryReadySelector: 'main' },
      { id: 'second', name: '第二画面', route: '#/second', viewport: 'desktop', themes: ['light'], entryReadySelector: 'main' },
    ] }, mp4, [{ name: 'screens/demo.light.png', data: desktop }]);
    let firstImageId: string | undefined;
    const capture = vi.fn(async function* (_prototype: Buffer, targets: Parameters<DesignReferenceCapture>[1], retry?: boolean) {
      for (const target of targets) {
        yield { ...target, bytes: desktop };
        if (!retry) throw new Error('合成浏览器中断');
      }
    });
    const fixture = referenceFixture(capture, archive);
    const id = await fixture.publish();
    const read = () => fixture.service.thumbnailStatus(project, reviewer, id, 1);
    await vi.waitFor(async () => {
      const status = await read();
      firstImageId ??= status.renders.demo.light.id;
      expect(status).toMatchObject({ state: 'ready', total: 3, completed: 3 });
    });
    expect((await read()).renders.demo.light.id).toBe(firstImageId);
    expect(capture.mock.calls.map(call => call[2])).toEqual([false, true]);
    expect(capture.mock.calls.map(([, targets]) => targets.map(({ screen, theme }) => `${screen.id}/${theme}`)))
      .toEqual([['demo/dark', 'second/light'], ['second/light']]);
  });

  it('签收后的版本拒绝再次生成，并保护已经排队但还没写入的证据', async () => {
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const capture = vi.fn(async function* (_prototype, targets: Parameters<DesignReferenceCapture>[1]) {
      await paused;
      yield { ...targets[0], bytes: desktop };
    });
    const fixture = referenceFixture(capture);
    try {
      const id = await fixture.publish();
      await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
      const signed: DesignRun = { ...originalRun, version: 1, verdict: 'passed',
        signed: { at: enabledAt, by: reviewer.id, verdict: 'passed' } };
      expect(await fixture.store.append({
        projectId: project, revision: 2, request: {
          key: 'older-accepted-run', fingerprint: 'older-accepted-run', result: { type: 'acceptance.sign', designId: id },
        }, design: { id, run: signed },
      })).toBe(true);
      await expect(fixture.generate(id)).rejects.toMatchObject({ status: 409 });
      expect(await fixture.service.thumbnailStatus(project, reviewer, id, 1))
        .toMatchObject({ designId: id, version: 1, state: 'locked', total: 1, completed: 0, renders: {} });
      release();
      await nextTurn();
      expect((await fixture.version(id)).renders?.demo?.light).toBeUndefined();
      expect(capture).toHaveBeenCalledOnce();
      const revisions = await fixture.store.read(project, 0);
      expect(revisions).toHaveLength(2);
      expect(revisions[1].design?.run).toEqual(signed);
      expect(revisions.flatMap(row => row.assets ?? []).map(asset => asset.mime)).toEqual(['application/zip']);
    } finally {
      release();
    }
  });
});

describe('设计库卡片冷读', () => {
  const projection = { summary: true, library: true, deferAcceptance: true } as const;
  const change = (revision: number): DesignWorkspaceCommit => ({
    projectId: project, revision, request: { key: 'k' + revision, fingerprint: 'f', result: { type: 'fixture' } },
    design: { id: designId, version: published(revision), frozen: revision },
  });
  type Visit = (row: Omit<DesignWorkspaceCommit, 'request' | 'assets'>) => void;

  it('超大快照提前停止编码，不再展开余下内容', () => {
    const rest = vi.fn();
    expect(() => encodeLibrarySnapshot({ body: '文'.repeat(4 * 1024 * 1024), get rest() { return rest(); } })).toThrow(RangeError);
    expect(rest).not.toHaveBeenCalled();
  });

  it('多段可压缩摘要可进入后台写入，超出解压上限时不触碰数据库', async () => {
    const part = '片'.repeat(400_000);
    const state = Array(6).fill(part);
    expect(encodeLibrarySnapshot(state)).toBe(JSON.stringify(state));
    const fail = vi.fn(async (): Promise<never> => { throw new Error('unavailable'); });
    const snapshots = new DesignLibraryCheckpoints(fail, fail);
    const before = libraryCheckpointStats();
    await snapshots.schedule(project, 2000, () => encodeLibrarySnapshot(Array(20).fill(part)));
    expect(fail).not.toHaveBeenCalled();
    expect(libraryCheckpointStats().oversized).toBe(before.oversized + 1);
    const first = snapshots.schedule(project, 2000, () => 'card');
    const skipped = vi.fn(() => 'busy');
    await snapshots.schedule(otherDesignId, 2000, skipped);
    expect(skipped).not.toHaveBeenCalled();
    await expect(first).rejects.toThrow('unavailable');
    expect(libraryCheckpointStats().collectionError).toBe(before.collectionError + 1);
    expect(libraryCheckpointStats().busy).toBe(before.busy + 1);
    expect(JSON.stringify(libraryCheckpointStats())).not.toMatch(/unavailable|design-v20-fixture/);
  });

  function libraryWithArt() {
    const bytes = referencePng(96, 64);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const file = { id: 'fixture-file', path: 'images/main.png', sha256, kind: 'render' as const, size: bytes.length, text: false };
    const rows = [change(1), change(2), change(3)];
    const version = rows[0].design!.version!;
    version.renders = { main: { light: { id: file.id, sha256 } } };
    version.delivery = { ...version.delivery!, archiveRoot: 'dist/', files: [file] };
    const archive = buildZip([{ name: 'dist/' + file.path, data: bytes }]);
    rows[0].assets = [{ id: version.delivery.archiveId, mime: 'application/zip', base64: archive.toString('base64') }];
    const cover = { id: 'fixture-cover', screenId: 'main', theme: 'light' as const, sha256 };
    const render = { id: 'fixture-render', screenId: 'main', theme: 'dark' as const, sha256 };
    rows[1].design = { id: designId, generatedCover: { version: 1, cover } };
    rows[1].assets = [{ id: cover.id, mime: 'image/png', base64: bytes.toString('base64') }];
    rows[2].design = { id: designId, generatedRender: { version: 1, ...render } };
    rows[2].assets = [{ id: render.id, mime: 'image/png', base64: bytes.toString('base64') }];
    const origin = memoryStore(rows);
    const readLibrary = vi.fn(async (id: string, after: number, visit: Visit) => {
      for (const { projectId, revision, design, viewing } of await origin.read(id, after)) {
        const v = design?.version;
        visit({ projectId, revision, viewing, design: { ...design!, version: v && { ...v, spec: {}, rationale: '', delivery: undefined } } });
      }
    });
    const scan = vi.fn(async (id: string, after: number, through: number | undefined, visit: (row: DesignWorkspaceCommit) => void) => {
      for (const row of await origin.read(id, after)) {
        if (through !== undefined && row.revision > through) break;
        visit({ ...row, assets: row.assets?.map(({ id, mime }) => ({ id, mime })) });
      }
    });
    const readAsset = vi.fn(origin.readAsset!);
    const read = vi.fn(origin.read);
    const service = new DesignWorkspaceService({ ...origin, read, readAsset, readLibrary, forEachRevision: scan });
    return { service, origin, rows, bytes, file, cover, render, read, scan, readAsset, readLibrary };
  }

  it('重启后从卡片快照续读，增量、图片定位和完整详情与首次加载相同', async () => {
    const { origin, rows, scan, readLibrary, file, bytes } = libraryWithArt();
    let saved: { revision: number; body: string } | undefined;
    const store = { ...origin, readLibrary, forEachRevision: scan,
      loadLibrary: async (id: string) => id === project ? saved : undefined,
      saveLibrary: async (id: string, revision: number, encode: () => string) => {
        expect(id).toBe(project);
        saved = { revision, body: encode() };
      } };
    await new DesignWorkspaceService(store).workspace(project, reviewer, projection);
    expect(saved?.revision).toBe(3);
    expect(saved?.body).not.toContain('base64');
    expect(saved?.body).not.toContain('fingerprint');
    rows.push(change(4));
    const resumed = new DesignWorkspaceService(store);
    const current = await resumed.workspace(project, reviewer, projection);
    expect(readLibrary.mock.calls.at(-1)?.[1]).toBe(3);
    expect(current).toEqual(await new DesignWorkspaceService({ ...origin, readLibrary }).workspace(project, reviewer, projection));
    expect((await resumed.artifact(project, reviewer, file.id)).bytes).toEqual(bytes);
    expect(scan.mock.calls.at(-1)?.slice(0, 3)).toEqual([project, 0, 1]);
    expect(await resumed.workspace(project, reviewer)).toEqual(await new DesignWorkspaceService(origin).workspace(project, reviewer));
    expect(scan.mock.calls.at(-1)?.slice(0, 3)).toEqual([project, 0, undefined]);
  });

  it('详情抢先读完时仍保存已开始的卡片投影，不能把详情内容带进快照', async () => {
    const { origin, readLibrary } = libraryWithArt();
    let resume!: () => void;
    const barrier = new Promise<void>(resolve => { resume = resolve; });
    let saved = '';
    const saveLibrary = vi.fn(async (_id: string, _revision: number, encode: () => string) => { saved = encode(); });
    const service = new DesignWorkspaceService({ ...origin, saveLibrary,
      readLibrary: async (id, after, visit) => { await barrier; await readLibrary(id, after, visit); } });
    const loading = service.workspace(project, reviewer, projection);
    await service.workspace(project, reviewer);
    resume();
    await loading;
    expect(saveLibrary).toHaveBeenCalledOnce();
    expect(JSON.parse(saved)).toMatchObject({ projectId: project, revision: 3 });
    expect(saved).not.toMatch(/base64|fingerprint|archiveRoot/);
    await service.workspace(project, reviewer, projection);
    expect(saveLibrary).toHaveBeenCalledOnce();
  });

  it('快照不可读、失配或写入失败不会阻塞，断号仍须报错', async () => {
    const { origin, rows, readLibrary } = libraryWithArt();
    const broken = async (): Promise<never> => { throw new Error('cache offline'); };
    const cold = () => new DesignWorkspaceService({ ...origin, readLibrary }).workspace(project, reviewer, projection);
    const expected = await cold();
    for (const loadLibrary of [broken, async () => ({ revision: 3, body: '{' }),
      async () => ({ revision: 3, body: JSON.stringify({ projectId: 'other', revision: 3 }) })]) {
      const store = { ...origin, readLibrary, loadLibrary, saveLibrary: broken };
      expect(await new DesignWorkspaceService(store).workspace(project, reviewer, projection)).toEqual(expected);
      expect(readLibrary.mock.calls.at(-1)?.[1]).toBe(0);
    }
    rows.splice(1, 1);
    await expect(cold()).rejects.toThrow('inconsistent');
  });

  it('卡片后的封面、生成图与打包图各只读对应修订，详情随后仍从完整历史开始', async () => {
    const { service, origin, bytes, file, cover, render, read, scan, readAsset } = libraryWithArt();
    const reference = new DesignWorkspaceService(origin);
    await service.workspace(project, reviewer, projection);
    const ids = [file.id, cover.id, render.id];
    const art = await Promise.all(ids.map(id => service.artifact(project, reviewer, id)));
    for (const [index, image] of art.entries()) {
      expect(image).toEqual(await reference.artifact(project, reviewer, ids[index]));
      expect(image).toMatchObject({ mime: 'image/png', bytes });
    }
    expect(scan.mock.calls.map(([id, from, to]) => [id, from, to])).toEqual([[project, 0, 1], [project, 1, 2], [project, 2, 3]]);
    expect(readAsset).toHaveBeenCalledTimes(3);
    expect(read).not.toHaveBeenCalled();
    expect(await service.workspace(project, reviewer)).toEqual(await reference.workspace(project, reviewer));
    expect(scan.mock.calls.at(-1)?.slice(0, 3)).toEqual([project, 0, undefined]);
    // Entry IDs belong to immutable append-only commits. A warm preview
    // should not check the revision tail again for each separate image.
    for (const id of ids) await service.artifact(project, reviewer, id);
    expect(read).not.toHaveBeenCalled();
  });

  it('无权访问时不读附件，其他项目同名附件仍按项目隔离', async () => {
    const { service, cover, scan, readAsset } = libraryWithArt();
    await service.workspace(project, reviewer, projection);
    await expect(service.artifact(project, { ...reviewer, permissions: [] }, cover.id)).rejects.toMatchObject({ status: 404 });
    expect(scan).not.toHaveBeenCalled();
    await expect(service.artifact('other', reviewer, cover.id)).rejects.toMatchObject({ status: 404 });
    expect(scan.mock.calls[0].slice(0, 3)).toEqual(['other', 0, undefined]);
    expect(readAsset).not.toHaveBeenCalled();
  });

  it('单条读取失败或历史不一致时不读字节、不发布半成品，重试可恢复', async () => {
    const { service, cover, scan, rows, readAsset, bytes } = libraryWithArt();
    await service.workspace(project, reviewer, projection);
    for (const faulty of [{ ...rows[1], projectId: 'other' }, { ...rows[1], revision: 3 }]) {
      scan.mockImplementationOnce(async (_, _from, _to, visit) => visit(faulty));
      await expect(service.artifact(project, reviewer, cover.id)).rejects.toThrow('inconsistent');
    }
    scan.mockImplementationOnce(async (_, _from, _to, visit) => { visit(rows[1]); throw new Error('cursor lost'); });
    await expect(service.artifact(project, reviewer, cover.id)).rejects.toThrow('cursor lost');
    expect(readAsset).not.toHaveBeenCalled();
    expect((await service.artifact(project, reviewer, cover.id)).bytes).toEqual(bytes);
    expect(scan.mock.calls).toHaveLength(4);
  });

  it('投影只提供查找范围，当前修订没有附件时不拿投影充当授权或资产索引', async () => {
    const { service, cover, scan, rows, readAsset } = libraryWithArt();
    await service.workspace(project, reviewer, projection);
    rows[1].assets = [];
    await expect(service.artifact(project, reviewer, cover.id)).rejects.toMatchObject({ status: 404 });
    expect(scan.mock.calls.map(([, from, to]) => [from, to])).toEqual([[1, 2], [0, undefined]]);
    expect(readAsset).not.toHaveBeenCalled();
  });

  it('冷读与完整历史都拒绝内容被替换的生成图，重新读取正确附件可以恢复', async () => {
    const { service, render, bytes, readAsset } = libraryWithArt();
    for (const options of [projection, undefined]) {
      await service.workspace(project, reviewer, options);
      readAsset.mockResolvedValueOnce({ id: render.id, mime: 'image/png', base64: Buffer.from('changed').toString('base64') });
      await expect(service.artifact(project, reviewer, render.id)).rejects.toMatchObject({ status: 404 });
      expect((await service.artifact(project, reviewer, render.id)).bytes).toEqual(bytes);
    }
  });

  it('新增附件与冷读前未知的附件沿用完整查询，打包文件仍校验摘要', async () => {
    const { service, rows, file, scan } = libraryWithArt();
    await service.workspace(project, reviewer, projection);
    file.sha256 = '0'.repeat(64);
    await expect(service.artifact(project, reviewer, file.id)).rejects.toMatchObject({ status: 404 });
    const added = change(4);
    added.assets = [{ id: 'new-item', mime: 'text/plain', base64: Buffer.from('ok').toString('base64') }];
    rows.push(added);
    expect((await service.artifact(project, reviewer, 'new-item')).bytes.toString()).toBe('ok');
    expect(scan.mock.calls.at(-1)?.slice(0, 3)).toEqual([project, 0, undefined]);
  });

  it('一小时内已记录本人的设计库访问，按卡片增量确认，无需读全历史或写入', async () => {
    const { service, rows, readLibrary, scan, read } = libraryWithArt();
    const viewer = { lastVisitAt: new Date(Date.now() - 5 * 60_000).toISOString(), designs: {}, briefs: {} };
    rows[2].viewing = { actorId: reviewer.id, state: viewer };
    await service.workspace(project, reviewer, projection);
    const later = change(4);
    later.viewing = { actorId: reviewer.id, state: { ...viewer, lastVisitAt: new Date().toISOString() } };
    rows.push(later);
    const result = await service.viewed(project, reviewer, { kind: 'library' });
    expect(result.viewer).toEqual(later.viewing.state);
    expect(readLibrary.mock.calls.map(([, after]) => after)).toEqual([0, 3]);
    expect(scan).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(rows).toHaveLength(4);
    await expect(service.viewed(project, { ...reviewer, permissions: [] }, { kind: 'library' })).rejects.toMatchObject({ status: 404 });
    expect(readLibrary).toHaveBeenCalledTimes(2);
  });

  it('其他人的近期访问不替代本人首次写入，写入前仍读完整请求记录', async () => {
    const { service, rows, scan } = libraryWithArt();
    rows[2].viewing = { actorId: 'other', state: { lastVisitAt: new Date().toISOString(), designs: {}, briefs: {} } };
    await service.workspace(project, reviewer, projection);
    const result = await service.viewed(project, reviewer, { kind: 'library' });
    expect(result.viewer.firstVisitAt).toBeTruthy();
    expect(scan.mock.calls.map(([, from, to]) => [from, to])).toEqual([[0, undefined]]);
    expect(rows[3].viewing?.actorId).toBe(reviewer.id);
    expect(rows[3].request.result).toMatchObject({ type: 'viewed' });
  });

  it('保留原有卡片、版本比较和签收，按人核对权限与已读状态，详情仍从头读取完整历史', async () => {
    const rows = [change(1), change(2)];
    rows[1].design!.run = { ...originalRun, version: 2, verdict: 'passed', signed: { by: reviewer.id, at: enabledAt, verdict: 'passed' } };
    rows[1].viewing = { actorId: reviewer.id, state: { designs: {}, briefs: {}, lastVisitAt: publishedAt } };
    const origin = memoryStore(rows);
    const read = vi.fn(origin.read);
    const readLibrary = vi.fn(async (id: string, after: number, visit: Visit) => {
      for (const { projectId, revision, design, viewing } of await origin.read(id, after)) {
        visit({ projectId, revision, design: { ...design!, version: { ...design!.version!, spec: {}, rationale: '', delivery: undefined } }, viewing });
      }
    });
    let current = commit;
    const deps = { resolveInstalled: async () => ({ ...preview, commit: current }) };
    const service = new DesignWorkspaceService({ ...origin, read, readLibrary }, deps);
    const reference = new DesignWorkspaceService(origin, deps);
    const compare = async (actor: DesignActor) => {
      const actual = await service.workspace(project, actor, projection);
      expect(actual).toEqual(await reference.workspace(project, actor, projection));
      return actual.designs[0];
    };
    await expect(service.workspace(project, { ...reviewer, permissions: [] }, projection)).rejects.toMatchObject({ status: 404 });
    expect(readLibrary).not.toHaveBeenCalled();
    expect((await compare(reviewer)).currentSignoffRunId).toBe(originalRun.id);
    current = 'f'.repeat(40);
    expect((await compare({ ...reviewer, id: 'other', permissions: ['read'] })).currentSignoffRunId).toBeNull();
    rows.push(change(3));
    expect((await compare(reviewer)).versions[0].version).toBe(3);
    expect(readLibrary.mock.calls.map(([, after]) => after)).toEqual([0, 2, 2]);
    expect(read).not.toHaveBeenCalled();
    const full = await service.workspace(project, reviewer);
    expect(read).toHaveBeenCalledWith(project, 0);
    expect(full).toEqual(await reference.workspace(project, reviewer));
    expect(full.designs[0].versions[0].spec.rules).toContain('完整组件规范');
    rows.push(change(4));
    expect((await compare(reviewer)).versions[0].version).toBe(4);
    expect(readLibrary).toHaveBeenCalledTimes(3);
  });

  it('列表不排在耗时的详情之后，同项目共用首次卡片查询，等待者仍检查尾部', async () => {
    let releaseFull!: () => void;
    const full = new Promise<void>(resolve => { releaseFull = resolve; });
    let releaseCards!: () => void;
    const cards = new Promise<void>(resolve => { releaseCards = resolve; });
    const read = vi.fn(async () => { await full; return [change(1)]; });
    const readLibrary = vi.fn(async (id: string, after: number, visit: Visit) => {
      if (id !== project) return;
      if (after === 0) await cards;
      visit(change(after + 1));
    });
    const service = new DesignWorkspaceService({ read, readLibrary, append: async () => false });
    const detail = service.workspace(project, reviewer);
    const first = service.workspace(project, reviewer, projection);
    const second = service.workspace(project, reviewer, projection);
    try {
      expect(readLibrary).toHaveBeenCalledTimes(1);
      expect((await service.workspace('other', reviewer, projection)).designs).toEqual([]);
      releaseCards();
      expect((await first).designs[0].versions[0].version).toBe(1);
      expect((await second).designs[0].versions[0].version).toBe(2);
      expect(readLibrary.mock.calls.map(([id, after]) => [id, after])).toEqual([[project, 0], ['other', 0], [project, 1]]);
    } finally {
      releaseCards(); releaseFull();
      await Promise.allSettled([detail, first, second]);
    }
  });

  it.each(['gap', 'project', 'abort'])('列表遇到 %s 不发布已处理的半份数据，重试从最近有效位置继续', async failure => {
    let interrupted = true;
    const readLibrary = vi.fn(async (_id: string, after: number, visit: Visit) => {
      if (after === 0) return visit(change(1));
      visit(change(2));
      if (interrupted) {
        if (failure === 'abort') throw new Error('cursor closed');
        visit(failure === 'project' ? { ...change(3), projectId: 'other' } : change(4));
      }
    });
    const service = new DesignWorkspaceService({ ...memoryStore(), readLibrary });
    const load = () => service.workspace(project, reviewer, projection);
    await load();
    await expect(load()).rejects.toThrow(/inconsistent|cursor closed/);
    interrupted = false;
    expect((await load()).designs[0].versions[0].version).toBe(2);
    expect(readLibrary.mock.calls.map(([, after]) => after)).toEqual([0, 1, 1]);
  });

  it('列表发现到期反馈也从完整历史发起变更，不把卡片状态用于写入或重复转交', async () => {
    const first = change(1);
    first.design!.feedback = {
      id: 'feedback', version: 1, category: 'implementation', title: '对齐', body: '保留完整正文', evidence: [],
      author: { id: 'person', label: '确认人', kind: 'person' }, handler: { id: 'bot', label: '实施', kind: 'impl-agent' },
      createdAt: publishedAt, status: 'open', stage: 'working', replies: [], decisions: [],
      turn: { no: 1, round: 1, seat: 'handler', at: publishedAt },
    };
    const rows = [first];
    const store = memoryStore(rows);
    const read = vi.fn(store.read);
    const readLibrary = vi.fn(async (_id: string, _after: number, visit: Visit) => {
      const { projectId, revision, design } = structuredClone(first);
      design!.feedback!.body = '不能作为写入来源';
      visit({ projectId, revision, design });
    });
    const service = new DesignWorkspaceService({ ...store, read, readLibrary }, { now: () => new Date('2026-11-26T00:00:00Z') });
    await service.workspace(project, reviewer, projection);
    await service.workspace(project, reviewer, projection);
    expect(readLibrary).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(project, 0);
    expect(rows).toHaveLength(2);
    expect(rows[1].request.result.type).toBe('turn.timeout');
    expect(rows[1].design?.feedback).toMatchObject({ body: '保留完整正文', turn: { no: 2, seat: 'confirmer' } });
  });

  it('已完成的详情读取不会被随后返回的旧列表覆盖', async () => {
    const rows = [change(1), change(2)];
    const store = memoryStore(rows);
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const readLibrary = vi.fn(async (_id: string, _after: number, visit: Visit) => {
      visit(change(1));
      await hold;
    });
    const service = new DesignWorkspaceService({ ...store, readLibrary });
    const first = service.workspace(project, reviewer, projection);
    try {
      expect((await service.workspace(project, reviewer)).designs[0].versions).toHaveLength(2);
    } finally { release(); }
    expect((await first).designs[0].versions[0].version).toBe(2);
    expect((await service.workspace(project, reviewer, projection)).designs[0].versions[0].version).toBe(2);
    expect(readLibrary).toHaveBeenCalledTimes(1);
  });

  it('Mongo 只取卡片需要的字段，保留每个修订、封面、画板来源、最近记录时间与验收身份', async () => {
    const source = new MongoDesignWorkspaceStore('mongodb://invalid', 'fixture', 'cds_design_workspace_commits');
    const cursor = {
      sort: vi.fn().mockReturnThis(), batchSize: vi.fn().mockReturnThis(),
      async *[Symbol.asyncIterator]() {
        yield { projectId: project, revision: 2 };
        yield { projectId: project, revision: 3, design: { id: designId, record: { at: publishedAt }, version: published(1), run: originalRun } };
      },
    };
    const find = vi.fn(() => cursor);
    vi.spyOn(source as unknown as { collection: () => Promise<{ find: typeof find }> }, 'collection').mockResolvedValue({ find });
    const visit = vi.fn();
    await source.readLibrary(project, 1, visit);
    const [query, options] = find.mock.calls[0] as unknown as [unknown, { projection: Record<string, number> }];
    expect(query).toEqual({ projectId: project, revision: { $gt: 1 } });
    expect(cursor.sort).toHaveBeenCalledWith({ revision: 1 });
    expect(cursor.batchSize).toHaveBeenCalledWith(2048);
    expect(options.projection).toMatchObject({ _id: 0, projectId: 1, revision: 1, 'design.id': 1, 'design.record.at': 1,
      'design.run.id': 1, 'design.run.signed': 1, 'design.run.commit': 1, 'design.run.upgradeId': 1,
      'design.version.note': 1, 'design.version.coverDark': 1, 'design.version.tags': 1, 'design.version.screens': 1 });
    for (const field of ['request', 'assets', 'assets.id', 'design', 'design.record', 'design.run', 'design.run.programEvidence',
      'design.version', 'design.version.delivery', 'design.version.spec', 'design.version.rationale', 'design.version.acceptance']) {
      expect(options.projection).not.toHaveProperty([field]);
    }
    expect(visit.mock.calls.map(([row]) => row.revision)).toEqual([2, 3]);
    expect(visit.mock.calls[1][0].recordAt).toBe(publishedAt);
  });
});

describe('设计库的首屏依赖', () => {
  const projection = { summary: true, library: true, deferAcceptance: true } as const;
  it('读取卡片时跳过详情的可验收环境查询，原入口和详情仍按请求核对', async () => {
    const resolveInstalled = vi.fn(async () => preview);
    const service = new DesignWorkspaceService(memoryStore(), { resolveInstalled });
    const cards = await service.workspace(project, reviewer, projection);
    expect(resolveInstalled).not.toHaveBeenCalled();
    expect(cards.permissions.installedAcceptance).toBeUndefined();
    for (const input of [{ summary: true, library: true }, { summary: true }, undefined] as const) {
      expect((await service.workspace(project, reviewer, input)).permissions.installedAcceptance).toBe(true);
    }
    expect(resolveInstalled).toHaveBeenCalledTimes(3);
  });
  it('并行读取画板和活动，只用同一轮的签收事实，版本变更仍使旧签收失效', async () => {
    const version = published(1);
    const signed: DesignRun = { ...originalRun, version: 1, verdict: 'passed',
      signed: { at: enabledAt, by: reviewer.id, verdict: 'passed' } };
    const store = memoryStore([{ projectId: project, revision: 1,
      request: { key: 'first', fingerprint: 'x', result: { type: 'fixture' } },
      design: { id: designId, version, frozen: 1, run: signed } }]);
    const boards = new DesignBoardService();
    const list = vi.spyOn(boards, 'list');
    let done!: () => void;
    const pending = new Promise<void>(resolve => { done = resolve; });
    const latest = vi.fn(async () => { await pending; return new Map(); });
    const resolveInstalled = vi.fn(async () => preview);
    const service = new DesignWorkspaceService(store, {
      boards, activity: { latest, forDesign: async () => [] }, resolveInstalled,
    });
    const read = service.workspace(project, reviewer, projection);
    try {
      await nextTurn();
      expect(latest).toHaveBeenCalledOnce();
      expect(list).toHaveBeenCalledOnce();
    } finally { done(); }
    const cards = await read;
    expect(cards.designs[0].currentSignoffRunId).toBe(signed.id);
    expect(resolveInstalled).toHaveBeenCalledOnce();
    resolveInstalled.mockResolvedValue({ ...preview, commit: 'c'.repeat(40) });
    const stale = await service.workspace(project, reviewer, projection);
    expect(stale.designs[0].currentSignoffRunId).toBeNull();
    expect(resolveInstalled).toHaveBeenCalledTimes(2);
    list.mockRejectedValueOnce(new Error('board not readable'));
    await expect(service.workspace(project, reviewer, projection)).rejects.toThrow('board not readable');
    await expect(service.workspace(project, { ...reviewer, permissions: [] }, projection)).rejects.toThrow();
    expect(list).toHaveBeenCalledTimes(3);
  });
});

describe('评审通知的独立冷读', () => {
  const subject = { id: reviewer.id, label: reviewer.label };
  const make = (revision: number, patch: Partial<DesignWorkspaceCommit['design']>): DesignWorkspaceCommit => ({
    projectId: project, revision, request: { key: 'k' + revision, fingerprint: 'x', result: { type: 'fixture' } },
    design: { ...patch, id: designId },
  });
  const first = make(1, { version: published(1), reviewers: [subject], reviewRequested: true, notifyReviewersAt: publishedAt });
  const second = make(2, { version: published(2), notifyReviewersAt: '2026-11-25T00:19:00Z' });
  it('一次收件箱轮询合并跨项目增量，重复鉴权，移除成员后不再读取或返回', async () => {
    const source = new MongoDesignWorkspaceStore('mongodb://invalid', 'fixture', 'cds_design_workspace_commits');
    const history = ['p1', 'p2'].map(projectId => ({ ...first, projectId }));
    const queries: Array<Record<string, unknown>> = [];
    const find = vi.fn((filter: Record<string, unknown>, options: { projection: Record<string, number> }) => {
      queries.push(filter);
      expect(options.projection).toMatchObject({ _id: 0, projectId: 1, 'design.reviewers.id': 1 });
      expect(JSON.stringify(options.projection)).not.toMatch(/comment|delivery|asset|request\./i);
      return { sort: vi.fn().mockReturnThis(), batchSize: vi.fn().mockReturnThis(),
        async *[Symbol.asyncIterator]() { for (const row of history) yield row; } };
    });
    vi.spyOn(source as unknown as { collection: () => Promise<{ find: typeof find }> }, 'collection').mockResolvedValue({ find });
    const allowed = new Set(['p1', 'p2', 'p3']);
    const auth = vi.fn(async (id: string) => allowed.has(id) ? subject : undefined);
    const service = new DesignWorkspaceService(source, { reviewer: auth });
    const entries = ['p1', 'denied', 'p2', 'p3', 'unreadable'].map(projectId => ({ projectId,
      actor: projectId === 'unreadable' ? { ...reviewer, permissions: [] } : reviewer }));
    expect((await service.reviewInbox(entries)).map(row => row.projectId)).toEqual(['p1', 'p2']);
    expect(queries).toHaveLength(1);
    expect(JSON.stringify(queries)).not.toMatch(/denied|unreadable/);
    history.length = 0;
    history.push({ ...make(2, { reviewers: [] }), projectId: 'p2' });
    allowed.delete('p1');
    expect(await service.reviewInbox(entries)).toEqual([]);
    expect(queries).toHaveLength(2);
    expect(queries[1]).toEqual({ $or: [
      { projectId: 'p2', revision: { $gt: 1 } }, { projectId: 'p3', revision: { $gt: 0 } },
    ] });
    expect(auth).toHaveBeenCalledTimes(8);
    allowed.clear();
    expect(await service.reviewInbox(entries)).toEqual([]);
    expect(queries).toHaveLength(2);
  });

  it('只在本次请求复用同一身份，逐项目校验权限，下一轮重新查账号', async () => {
    let active = true;
    const load = vi.fn(async (id: string) => {
      const snapshot = active;
      return (pid: string) => snapshot && pid === (id === reviewer.id ? 'left' : 'right') ? { ...subject, id } : undefined;
    });
    const seen: string[][] = [];
    const other = { ...reviewer, id: 'another' };
    const history = new MongoDesignWorkspaceStore('mongodb://invalid', 'fixture', 'x');
    vi.spyOn(history, 'readReviewsMany').mockImplementation(async (windows, visit) => {
      seen.push([...windows.keys()]);
      for (const [projectId, after] of windows) if (!after) visit({ ...first, projectId });
    });
    const lookup = projectReviewerLookup(load);
    const service = new DesignWorkspaceService(history, { reviewer: lookup });
    const scope = ['left', 'right', 'removed'].flatMap(projectId =>
      [reviewer, other].map(actor => ({ projectId, actor })));
    expect((await service.reviewInbox(scope)).map(n => n.projectId)).toEqual(['left']);
    expect(seen).toEqual([['left', 'right']]);
    expect(load).toHaveBeenCalledTimes(2);
    active = false;
    expect(await service.reviewInbox(scope)).toEqual([]);
    expect(load).toHaveBeenCalledTimes(4);
    expect(seen).toHaveLength(1);
    expect(await lookup('left', reviewer.id)).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(5);
  });

  it('一次至多查询 64 个项目，保留每个项目的独立起点和顺序', async () => {
    const store = new MongoDesignWorkspaceStore('mongodb://invalid', 'fixture', 'x');
    const find = vi.fn(() => ({ sort: vi.fn().mockReturnThis(), batchSize: vi.fn().mockReturnThis(),
      async *[Symbol.asyncIterator]() { /* empty */ } }));
    vi.spyOn(store as unknown as { collection: () => Promise<{ find: typeof find }> }, 'collection').mockResolvedValue({ find });
    const ranges = new Map(Array.from({ length: 129 }, (_, i) => ['p' + i, i] as const));
    await store.readReviewsMany(ranges, () => { throw new Error('unexpected row'); });
    expect(find).toHaveBeenCalledTimes(3);
    const expected = Array.from(ranges, ([projectId, revision]) => ({ projectId, revision: { $gt: revision } }));
    for (let i = 0; i < 3; i++) {
      expect(find).toHaveBeenNthCalledWith(i + 1, i < 2 ? { $or: expected.slice(64 * i, 64 * i + 64) } : expected[128],
        expect.objectContaining({ projection: expect.anything() }));
      expect(find.mock.results[i].value.sort).toHaveBeenCalledWith({ projectId: 1, revision: 1 });
    }
  });

  it('并发冷读后补查新增撤销，游标中断或跨界行不发布半份索引', async () => {
    let enter!: () => void, release!: () => void;
    const started = new Promise<void>(r => { enter = r; });
    const barrier = new Promise<void>(r => { release = r; });
    let pass = 0;
    const scans: Array<Array<[string, number]>> = [];
    const store = {
      read: async () => { throw new Error('unexpected full scan'); }, append: async () => false,
      readReviews: async () => { throw new Error('unexpected single-project scan'); },
      readReviewsMany: async (windows: ReadonlyMap<string, number>, visit: (v: DesignWorkspaceCommit) => void) => {
        scans.push([...windows]);
        const n = ++pass;
        if (n === 1) { visit({ ...first, projectId: 'outside' }); return; }
        if (n === 2) { visit({ ...first, projectId: 'p1' }); throw new Error('interrupted'); }
        if (n === 3) { enter(); await barrier; visit({ ...first, projectId: 'p1' }); return; }
        visit({ ...make(2, { reviewers: [] }), projectId: 'p1' });
      },
    };
    const service = new DesignWorkspaceService(store, { reviewer: async () => subject });
    const scope = ['p1', 'p2'].map(projectId => ({ projectId, actor: reviewer }));
    await expect(service.reviewInbox(scope)).rejects.toThrow(/inconsistent/);
    await expect(service.reviewInbox(scope)).rejects.toThrow('interrupted');
    const a = service.reviewInbox(scope);
    await started;
    const b = service.reviewInbox(scope);
    await new Promise(resolve => setImmediate(resolve));
    expect(pass).toBe(3); release();
    expect(await a).toHaveLength(1); expect(await b).toEqual([]);
    expect(scans.map(s => s.map(v => v[1]))).toEqual([[0,0], [0,0], [0,0], [1,0]]);
  });

  it('仅需通知时不读取完整设计，增量保留合并、冻结、移除和再次授权规则', async () => {
    const rows = [first, second];
    let member = true;
    const deps = { reviewer: async () => member ? subject : undefined };
    const read = vi.fn(async (_id: string, after: number) => rows.slice(after));
    const baseline = new DesignWorkspaceService({ read, append: async () => false }, deps);
    const full = vi.fn(async () => { throw new Error('loaded full workspace for a notice'); });
    const readReviews = vi.fn(async (_id: string, after: number, visit: (row: DesignWorkspaceCommit) => void) => {
      for (const row of rows.slice(after)) visit(row);
    });
    const store = { read: full, readReviews, append: async () => false };
    const service = new DesignWorkspaceService(store, deps);
    const compare = async () => {
      const expected = await baseline.reviewNotices(project, reviewer);
      expect(await service.reviewNotices(project, reviewer)).toEqual(expected);
      return expected;
    };
    expect(await compare()).toMatchObject([{ version: 2, occurrences: 2, createdAt: publishedAt }]);
    rows.push(make(3, { frozen: 2, reviewRequested: true, notifyReviewersAt: enabledAt }));
    expect(await compare()).toMatchObject([{ occurrences: 2 }]);
    rows.push(make(4, { reviewers: [] }));
    expect(await compare()).toEqual([]);
    member = false;
    expect(await compare()).toEqual([]);
    member = true;
    rows.push(make(5, { version: published(3), reviewers: [subject], reviewRequested: true, notifyReviewersAt: enabledAt }));
    expect(await compare()).toHaveLength(2);
    expect(readReviews.mock.calls.map(([, after]) => after)).toEqual([0, 2, 3, 4]);
    expect(full).not.toHaveBeenCalled();
  });

  it('读取中断或序号断档时不发布半份数据，后续请求能补读', async () => {
    let count = 0;
    const store = { read: async () => [], append: async () => false,
      readReviews: async (_id: string, after: number, visit: (row: DesignWorkspaceCommit) => void) => {
        expect(after).toBe(0);count++;
        if (count === 2) { visit(second); return; }
        visit(first);
        if (count === 1) throw new Error('interrupted');
      } };
    const service = new DesignWorkspaceService(store, { reviewer: async () => subject });
    await expect(service.reviewNotices(project, reviewer)).rejects.toThrow('interrupted');
    await expect(service.reviewNotices(project, reviewer)).rejects.toThrow(/inconsistent/);
    expect(await service.reviewNotices(project, reviewer)).toMatchObject([{ version: 1 }]);
  });

  it('打开完整设计时流式回放修订，失败重读，缓存不回退', async () => {
    const read = vi.fn(async (_id: string, after: number) => [first, second].slice(after));
    let count = 0;
    const service = new DesignWorkspaceService({ read, append: async () => false,
      forEachRevision: async (_id, after, through, visit) => {
        expect(after).toBe(0);expect(through).toBeUndefined();
        visit(first); if (++count === 1) throw new Error('partial');visit(second);
      } });
    await expect(service.planningLinks(project)).rejects.toThrow('partial');
    expect(await service.planningLinks(project)).toMatchObject([{ version: 2 }]);
    expect(read).not.toHaveBeenCalled();
    expect(await service.planningLinks(project)).toMatchObject([{ version: 2 }]);
    expect(read.mock.calls).toEqual([[project, 2]]);
  });
});
