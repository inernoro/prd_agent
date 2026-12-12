import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { createDesignWorkspaceRouter } from '../../src/routes/design-workspace.js';
import { createDesignHandoffContainer } from '../../src/services/design-cover-container.js';
import type { DesignHandoffExecutor } from '../../src/services/design-handoff-browser.js';
import { DesignWorkspaceService, type DesignActor, type DesignWorkspaceCommit } from '../../src/services/design-workspace.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';
import type { DesignHandoffCaseResult, DesignHandoffState } from '../../src/shared/design-handoff.js';
import type { IShellExecutor } from '../../src/types.js';
import { designContentDigest } from '../../src/shared/design-publication-rules.mjs';
import { versionedDesignFixture } from '../helpers/versioned-design-fixture.js';

const project = 'fixture-handoff';
const otherProject = 'fixture-handoff-other';
const commits = ['a'.repeat(40), 'b'.repeat(40)];
const reviewer: DesignActor = { id: 'member', kind: 'human', label: 'Fixture reviewer', permissions: ['read', 'write', 'approve'] };
const designer: DesignActor = { id: 'designer', kind: 'agent', label: 'Fixture designer', permissions: ['read', 'write'] };

const fixtureCase = { id: 'open-entry', title: '打开入口后能读到回执', screenId: 'entry', ruleIds: ['A-01'], steps: [
  { action: 'click', selector: '#open' }, { action: 'expect', selector: '#receipt', check: 'text', equals: '已打开' },
] };
const handoffPlan = { cases: [fixtureCase] };
const prototype = `<!doctype html><main><button id="open">打开</button>
    <p id="receipt"></p></main><script>document.querySelector('#open').onclick = () => { document.querySelector('#receipt').textContent = '已打开' }</script>`;

function draft(version: number, extra: Record<string, unknown> = {}) {
  return versionedDesignFixture({
    project, title: '交接检查样例', screens: [{ id: 'entry', name: '入口', route: '#/entry', viewport: 'desktop', themes: ['light'], entryReadySelector: 'main' }],
    acceptance: [{ id: 'A-01', how: 'measure', screenId: 'entry', rule: '可以打开入口', expected: '打开后显示回执。检查：回执文字。' }],
    ...extra,
  }, '验证设计交接记录。', [{ name: 'dist/index.html', data: prototype }],
  version === 1 ? undefined : { commit: commits[0] });
}

describe('设计交接服务端门禁', () => {
  let directory: string;
  let servers: Server[];
  let checkHandoff: Mock<DesignHandoffExecutor>;
  let retryDelays: number[] | undefined;
  let nowAt: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'cds-design-handoff-'));
    servers = [];
    retryDelays = undefined;
    nowAt = '2026-11-26T08:00:00Z';
    checkHandoff = vi.fn<DesignHandoffExecutor>().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await Promise.all(servers.map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))));
    await rm(directory, { force: true, recursive: true });
  });

  async function openApi(gate: 'enabled' | 'legacy' | 'unavailable' = 'enabled', executor: DesignHandoffExecutor = checkHandoff) {
    const dependencies = { now: () => new Date(nowAt),
      ...(gate === 'legacy' ? {} : { handoff: gate === 'enabled' ? { check: executor, ...(retryDelays ? { retryDelays } : {}) } : {} }),
    };
    const service = new DesignWorkspaceService(new FileProjectRevisionStore<DesignWorkspaceCommit>(directory), dependencies);
    const app = express();
    app.use('/api', createDesignWorkspaceRouter({ service, resolveAccess: (req, target) => {
      if (target !== project && target !== otherProject) return null;
      switch (req.get('x-fixture-actor')) {
        case 'reviewer': return reviewer;
        case 'designer': return designer;
        case 'collaborator': return target === project ? { ...designer, id: 'shared-project-key', label: 'Project collaboration fixture', projectCollaborator: true } : null;
        case 'publisher': return { ...designer, gitPublishOnly: true };
        case 'other-publisher': return { ...designer, id: 'other-designer', gitPublishOnly: true };
        case 'outside': return target === otherProject ? reviewer : null;
        default: return null;
      }
    } }));
    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('缺少验收服务地址');
    const endpoint = (target = project) => `http://127.0.0.1:${address.port}/api/projects/${target}/design`;
    const get = (suffix = '', target = project, actor = 'reviewer') => fetch(endpoint(target) + suffix, { headers: { 'x-fixture-actor': actor } });
    const read = async (designId: string, version: number) => {
      const response = await get(`?designId=${designId}&version=${version}`);
      expect(response.status).toBe(200);
      const { designs } = await response.json();
      expect(designs).toHaveLength(1);
      return designs[0];
    };
    const readHandoff = async (id: string, version: number, status?: DesignHandoffState['status']) => {
      const readSelected = async () => (await read(id, version)).versions.find((row: { version: number }) => row.version === version)?.handoff;
      if (!status) return readSelected();
      return vi.waitFor(async () => {
        const handoff = await readSelected();
        expect(handoff?.status).toBe(status);
        return handoff;
      }, { timeout: 2_000 });
    };
    const command = (type: string, fields: object, target = project, actor = 'reviewer', requestId: string = randomUUID()) => fetch(
      endpoint(target) + (type === 'handoff.check' ? '/handoff/check' : '/commands'), {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-fixture-actor': actor },
      body: JSON.stringify({ type, requestId, ...fields }),
    });
    const submit = (archive: Buffer, target?: string, key = 'handoff') => {
      const query = new URLSearchParams({ requestId: randomUUID(), sourceMode: 'private', sourcePath: `design/${key}`,
        ...(target ? { intent: 'revise', designId: target, expectedVersion: '1', sourceCommit: commits[1] }
          : { intent: 'create', designKey: `fixture/${key}`, sourceCommit: commits[0] }),
      });
      return fetch(endpoint() + `/packages?${query}`, { method: 'POST',
        headers: { 'Content-Type': 'application/zip', 'x-fixture-actor': 'designer' }, body: new Uint8Array(archive),
      });
    };
    const publish = async (archive: Buffer, target?: string, key?: string): Promise<string> => {
      const response = await submit(archive, target, key);
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(201);
      expect(body.result).toMatchObject({ designId: expect.any(String), version: target ? 2 : 1 });
      return body.result.designId;
    };
    return { get, read, readHandoff, command, submit, publish };
  }

  it.each(['design.freeze', 'implementation.start'])('缺少交接计划时保留草稿，并通过 %s 阻止建立实施基线', async type => {
    const api = await openApi();
    const archive = draft(1);
    const designId = await api.publish(archive);
    const blocked = await api.command(type, { designId, version: 1, expectedBaseline: null });
    expect(blocked.status).toBe(409);
    const entry = await api.read(designId, 1);
    expect(entry.frozen).toBeUndefined();
    expect(entry.upgrade).toBeUndefined();
    expect(entry.versions[0].handoff).toMatchObject({ status: 'missing-plan' });
    const saved = await api.get('/artifacts/' + entry.versions[0].delivery.archiveId);
    expect(saved.status).toBe(200);
    expect(Buffer.from(await saved.arrayBuffer())).toEqual(archive);
    expect(checkHandoff).not.toHaveBeenCalled();
  });

  it('同一稿件接收 25 个交接场景，分批取证并且只重跑未通过的场景', async () => {
    const cases = Array.from({ length: 25 }, (_, index) => ({ ...fixtureCase, id: `case-${index + 1}` }));
    const batches: string[][] = [];
    const exec: IShellExecutor['exec'] = async (command, options) => {
      if (command.startsWith('docker create')) return { stdout: 'a'.repeat(64), stderr: '', exitCode: 0 };
      if (!command.startsWith('docker start')) return { stdout: '', stderr: '', exitCode: 0 };
      const { cases: batch } = JSON.parse(String(options?.stdin)) as { cases: Array<{ id: string }> };
      batches.push(batch.map(row => row.id));
      const results = batch.map(row => batches.length === 1
        ? { caseId: row.id, status: 'unavailable', code: 'runtime' }
        : { caseId: row.id, status: 'passed' });
      return { stdout: JSON.stringify(results), stderr: '', exitCode: 0 };
    };
    const api = await openApi('enabled', createDesignHandoffContainer({ exec }, async () => 'fixture-design-browser'));
    const intake = await (await api.get('/intake')).json();
    expect(intake.handoffCaseLimit).toBeGreaterThanOrEqual(cases.length);
    const designId = await api.publish(draft(1, { handoff: { cases } }));
    const initial = await api.readHandoff(designId, 1, 'unavailable');
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat()).toEqual(cases.map(row => row.id));
    expect(initial.cases.filter((row: DesignHandoffCaseResult) => row.status === 'unavailable').map((row: DesignHandoffCaseResult) => row.caseId))
      .toEqual(batches[0]);
    const originalBatchCount = batches.length;
    expect((await api.command('handoff.check', { designId, version: 1 })).status).toBe(201);
    const completed = await api.readHandoff(designId, 1, 'passed');
    expect(batches.slice(originalBatchCount)).toEqual([batches[0]]);
    expect(completed.cases).toHaveLength(25);
    expect(completed.cases.every((row: DesignHandoffCaseResult) => row.status === 'passed')).toBe(true);
    expect((await api.command('implementation.start', { designId, version: 1, expectedBaseline: null })).status).toBe(201);
  });

  it('交接检查严格按项目、稿件和版本定位，不借用其他范围的记录', async () => {
    const api = await openApi();
    const designId = await api.publish(draft(1, { handoff: handoffPlan }));
    const before = await api.readHandoff(designId, 1, 'unavailable');
    const target = { designId, version: 1 };
    for (const denied of [
      await api.command('handoff.check', { ...target, designId: 'DSN-unknown' }),
      await api.command('handoff.check', target, otherProject),
      await api.command('handoff.check', target, project, 'outside'),
      await api.command('handoff.check', { ...target, version: 2 }),
    ]) {
      expect(denied.status).toBe(404);
      expect(await denied.json()).toMatchObject({ error: 'design_not_found' });
    }
    expect(await api.readHandoff(designId, 1)).toEqual(before);
    expect(checkHandoff).toHaveBeenCalledTimes(1);
  });

  it('本项目的设计发布凭据可以重跑协作者提交的固定版本', async () => {
    const api = await openApi();
    const designId = await api.publish(draft(1, { handoff: handoffPlan }));
    const fields = { designId, version: 1 };
    await api.readHandoff(designId, 1, 'unavailable');
    expect(checkHandoff).toHaveBeenCalledTimes(1);

    checkHandoff.mockResolvedValueOnce([{ caseId: fixtureCase.id, status: 'passed' }]);
    const allowed = await api.command('handoff.check', fields, project, 'other-publisher');
    expect(allowed.status).toBe(201);
    await api.readHandoff(designId, 1, 'passed');
    expect(checkHandoff).toHaveBeenCalledTimes(2);
  });

  it('uses a shared project credential for handoff while preserving program gates and attribution', async () => {
    const api = await openApi();
    const designId = await api.publish(draft(1, { handoff: handoffPlan }));
    const target = { designId, version: 1 };
    const command = (type: string, fields = {}) => api.command(type, { ...target, ...fields }, project, 'collaborator');
    await api.readHandoff(designId, 1, 'unavailable');
    const pending = await command('design.freeze', { expectedBaseline: null });
    expect(pending.status).toBe(409);
    expect(await pending.json()).toMatchObject({ error: 'design_handoff_required' });
    const screens = [{ screenId: 'entry', path: '/fixture-entry', readySelector: 'main' }];
    expect((await command('implementation.bind', { screens })).status).toBe(409);
    checkHandoff.mockResolvedValueOnce([{ caseId: fixtureCase.id, status: 'passed' }]);
    expect((await command('handoff.check')).status).toBe(201);
    await api.readHandoff(designId, 1, 'passed');
    expect((await command('design.freeze')).status).toBe(400);
    expect((await api.command('design.freeze', { ...target, expectedBaseline: null }, project, 'designer')).status).toBe(403);
    expect((await api.command('design.freeze', { ...target, expectedBaseline: null }, otherProject, 'collaborator')).status).toBe(404);
    expect((await command('design.freeze', { expectedBaseline: null })).status).toBe(201);
    expect((await api.read(designId, 1)).freezes.at(-1)).toMatchObject({ version: 1, by: 'Project collaboration fixture' });
    expect((await command('implementation.start', { expectedBaseline: null })).status).toBe(409);
    const locked = await command('implementation.start', { expectedBaseline: 1 });
    expect(locked.status).toBe(201);
    const { upgradeId } = (await locked.json()).result;
    expect((await api.read(designId, 1)).upgrade).toMatchObject({ targetVersion: 1, startedBy: 'shared-project-key' });
    expect((await command('implementation.bind', { screens })).status).toBe(201);
    const bound = await api.read(designId, 1);
    expect(bound.versions[0].screens[0].impl).toBe('/fixture-entry');
    expect(bound.implementedVersion).toBeUndefined();
    expect((await command('design.unfreeze')).status).toBe(409);
    expect((await api.command('implementation.cancel', { designId, upgradeId, reason: '验证撤回' }, project, 'collaborator')).status).toBe(201);
    expect((await command('design.unfreeze')).status).toBe(201);
    expect((await api.read(designId, 1)).frozen).toBeUndefined();
  });

  it('用一次操作切换实施版，交接未通过或轮次变化时保留原轮次', async () => {
    checkHandoff.mockResolvedValueOnce([{ caseId: fixtureCase.id, status: 'passed' }]);
    const api = await openApi();
    const designId = await api.publish(draft(1, { handoff: handoffPlan }));
    await api.readHandoff(designId, 1, 'passed');
    expect((await api.command('implementation.start', { designId, version: 1, expectedBaseline: null })).status).toBe(201);
    const before = await api.read(designId, 1);
    await api.publish(draft(2, { handoff: handoffPlan }), designId);
    await api.readHandoff(designId, 2, 'unavailable');
    const change = { designId, version: 2, expectedUpgradeId: before.upgrade.id };
    expect((await api.command('implementation.switch', change, project, 'designer')).status).toBe(403);
    const blocked = await api.command('implementation.switch', change, project, 'collaborator');
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: 'design_handoff_required' });
    expect(await api.read(designId, 2)).toMatchObject({ frozen: 1, upgrade: before.upgrade });

    checkHandoff.mockResolvedValueOnce([{ caseId: fixtureCase.id, status: 'passed' }]);
    expect((await api.command('handoff.check', { designId, version: 2 }, project, 'collaborator')).status).toBe(201);
    await api.readHandoff(designId, 2, 'passed');
    const requestId = 'switch-reviewed-version';
    const response = await api.command('implementation.switch', change, project, 'collaborator', requestId);
    expect(response.status).toBe(201);
    const receipt = await response.json();
    expect(receipt.result).toMatchObject({ type: 'implementation.switch', designId, version: 2, upgradeId: expect.any(String) });
    expect(await api.read(designId, 2)).toMatchObject({
      frozen: 2, upgrade: { id: receipt.result.upgradeId, status: 'active', targetVersion: 2,
        replaces: { id: before.upgrade.id, targetVersion: 1 } },
    });
    const retry = await api.command('implementation.switch', change, project, 'collaborator', requestId);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ ...receipt, reused: true });
    const stale = await api.command('implementation.switch', { ...change, version: 1 }, project, 'collaborator');
    expect(stale.status).toBe(409);
    expect(await api.read(designId, 2)).toMatchObject({ frozen: 2, upgrade: { id: receipt.result.upgradeId } });
  });

  it('拒绝提交者在稿件或执行请求里声明检查已通过', async () => {
    const api = await openApi();
    const forged = { status: 'passed', result: { status: 'passed' } };
    const archive = await api.submit(draft(1, { handoff: { ...handoffPlan, ...forged } }));
    expect(archive.status).toBe(400);
    expect((await (await api.get('/intake')).json()).designs).toEqual([]);
    expect(checkHandoff).not.toHaveBeenCalled();
    const designId = await api.publish(draft(1, { handoff: handoffPlan }));
    const before = await api.readHandoff(designId, 1, 'unavailable');
    const request = await api.command('handoff.check', { designId, version: 1, ...forged }, project, 'designer');
    expect(request.status).toBe(400);
    expect(await api.readHandoff(designId, 1)).toEqual(before);
    expect(checkHandoff).toHaveBeenCalledTimes(1);
  });

  it('兼容已经定稿的旧版本并允许按理由回退到历史基线', async () => {
    const legacy = await openApi('legacy');
    const designId = await legacy.publish(draft(1));
    expect((await legacy.command('design.freeze', { designId, version: 1 })).status).toBe(201);
    await legacy.publish(draft(2), designId);
    expect((await legacy.command('design.freeze', { designId, version: 2, expectedBaseline: 1 })).status).toBe(201);

    const api = await openApi();
    expect(await api.read(designId, 2)).toMatchObject({ frozen: 2, versions: expect.arrayContaining([expect.objectContaining({ version: 2 })]) });
    await api.readHandoff(designId, 1, 'legacy');
    expect((await api.command('design.freeze', { designId, version: 1, expectedBaseline: 2, reason: '当前实施需要回到原定稿。' })).status).toBe(201);
    expect((await api.command('implementation.start', { designId, version: 1, expectedBaseline: 1 })).status).toBe(201);
    expect(await api.read(designId, 1)).toMatchObject({ frozen: 1, upgrade: { targetVersion: 1, status: 'active' } });
    expect(checkHandoff).not.toHaveBeenCalled();
  });

  it('区分稿件错误和平台错误，局部重试保留通过的证据，同一请求不会重跑', async () => {
    const cases = [fixtureCase,
      { ...fixtureCase, id: 'read-receipt', title: '打开后能核对详情' },
      { ...fixtureCase, id: 'full-screen', title: '打开后能进入全屏', steps: [fixtureCase.steps[0],
        { action: 'expect', selector: 'main', check: 'fullscreen', equals: true }] },
    ];
    checkHandoff.mockResolvedValueOnce([
      { caseId: 'open-entry', status: 'passed' },
      { caseId: 'read-receipt', status: 'failed', step: 2, code: 'expectation' },
      { caseId: 'full-screen', status: 'unavailable', step: 2, code: 'host-capability' },
    ]);
    let finish!: (results: DesignHandoffCaseResult[]) => void;
    checkHandoff.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const api = await openApi();
    const designId = await api.publish(draft(1, { handoff: { cases } }));
    const target = { designId, version: 1 };
    const initial = await api.readHandoff(designId, 1, 'failed');
    expect(initial.cases).toEqual(expect.arrayContaining([
      expect.objectContaining({ caseId: 'open-entry', status: 'passed', title: fixtureCase.title, ruleIds: ['A-01'], screenId: 'entry', theme: 'light' }),
      expect.objectContaining({ caseId: 'read-receipt', status: 'failed', step: 2, code: 'expectation', owner: 'design', message: expect.any(String) }),
      expect.objectContaining({ caseId: 'full-screen', status: 'unavailable', step: 2, code: 'host-capability', owner: 'cds', message: expect.any(String) }),
    ]));
    expect((await api.command('implementation.start', target)).status).toBe(409);
    expect(checkHandoff).toHaveBeenNthCalledWith(1, expect.objectContaining({ prototype: Buffer.from(prototype),
      cases: cases.map(row => expect.objectContaining(row)),
      screens: [expect.objectContaining({ id: 'entry', route: '#/entry', entryReadySelector: 'main' })] }));

    const retry = () => api.command('handoff.check', target, project, 'designer', 'retry-remaining');
    const recovered: DesignHandoffCaseResult[] = [{ caseId: 'read-receipt', status: 'passed' }, { caseId: 'full-screen', status: 'passed' }];
    try {
      const requested = await retry();
      expect(requested.status).toBe(201);
      const original = await requested.json();
      await api.readHandoff(designId, 1, 'running');
      await vi.waitFor(() => expect(checkHandoff).toHaveBeenCalledTimes(2));
      expect(checkHandoff.mock.calls[1][0].cases.map(row => row.id)).toEqual(['read-receipt', 'full-screen']);

      const replay = await retry();
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ reused: true, result: original.result });
    } finally {
      finish(recovered);
    }
    const passed = await api.readHandoff(designId, 1, 'passed');
    expect(passed.cases).toHaveLength(3);
    expect(passed.cases.map((item: DesignHandoffCaseResult) => item.status)).toEqual(['passed', 'passed', 'passed']);
    expect(passed.cases).toContainEqual(initial.cases.find((item: DesignHandoffCaseResult) => item.caseId === 'open-entry'));
    expect((await retry()).status).toBe(200);
    expect(checkHandoff).toHaveBeenCalledTimes(2);
    expect((await api.command('design.freeze', { ...target, expectedBaseline: null })).status).toBe(201);
    expect((await api.command('implementation.start', { ...target, expectedBaseline: 1 })).status).toBe(201);
  });

  it('同一画面和场景编号在续版仍须重新检查，旧版的通过与基线保持独立', async () => {
    const runnerError = 'synthetic browser failure with a local path';
    checkHandoff.mockResolvedValueOnce([{ caseId: 'open-entry', status: 'passed' }]).mockRejectedValueOnce(new Error(runnerError));
    const api = await openApi();
    const designId = await api.publish(draft(1, { handoff: handoffPlan }));
    const original = await api.readHandoff(designId, 1, 'passed');
    expect(original).toMatchObject({ policy: 'prototype-v1', binding: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await api.command('design.freeze', { designId, version: 1, expectedBaseline: null })).status).toBe(201);
    await api.publish(draft(2, { handoff: handoffPlan }), designId);

    const revision = await api.readHandoff(designId, 2, 'unavailable');
    expect(revision.cases).toMatchObject([{ caseId: 'open-entry', status: 'unavailable', code: 'runtime' }]);
    expect(revision.binding).not.toBe(original.binding);
    expect(JSON.stringify(revision)).not.toContain(runnerError);
    expect(checkHandoff).toHaveBeenCalledTimes(2);
    expect(await api.readHandoff(designId, 1)).toEqual(original);
    const target = { designId, version: 2, expectedBaseline: 1 };
    expect((await api.command('design.freeze', target)).status).toBe(409);
    expect((await api.command('implementation.start', target)).status).toBe(409);
    expect((await api.read(designId, 2)).frozen).toBe(1);
  });

  it('没有可用的渲染器时保留稿件，回执显示平台不可用且实施仍被拦截', async () => {
    const api = await openApi('unavailable');
    const designId = await api.publish(draft(1, { handoff: handoffPlan }));
    await api.readHandoff(designId, 1, 'unavailable');
    expect((await api.command('design.freeze', { designId, version: 1, expectedBaseline: null })).status).toBe(409);
    expect(checkHandoff).not.toHaveBeenCalled();
  });

  it('排队满了自己等，腾出空间后自动检查，不用再点', async () => {
    retryDelays = [40, 40];
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    checkHandoff.mockImplementation(async ({ cases }) => {
      await blocked;
      return cases.map(test => ({ caseId: test.id, status: 'passed' as const }));
    });
    const api = await openApi();
    const bundle = draft(1, { handoff: handoffPlan });
    const ids: string[] = [];
    for (let index = 0; index < 9; index++) ids.push(await api.publish(bundle, undefined, `handoff-queue-${index}`));
    try {
      await Promise.all(ids.slice(0, 8).map(id => api.readHandoff(id, 1, 'running')));
      expect(await api.readHandoff(ids[8], 1)).toMatchObject({ status: 'pending', retryAt: expect.any(String) });
      expect((await api.command('handoff.check', { designId: ids[8], version: 1 }, project, 'designer')).status).toBe(201);
    } finally {
      release();
    }
    await Promise.all(ids.map(id => api.readHandoff(id, 1, 'passed')));
    expect(checkHandoff).toHaveBeenCalledTimes(9);
  });

  it('CDS 重启丢了排队中的检查：最新版发布满十分钟仍没有回执，有人读取时自动补跑，不用再点', async () => {
    const lost = vi.fn<DesignHandoffExecutor>().mockReturnValue(new Promise(() => { /* The old process never finishes. */ }));
    const before = await openApi('enabled', lost);
    const designId = await before.publish(draft(1, { handoff: handoffPlan }));
    await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1));
    checkHandoff.mockResolvedValue([{ caseId: 'open-entry', status: 'passed' }]);
    const restarted = await openApi();
    // Right after publishing, another instance leaves the check to the one that started it.
    expect(await restarted.readHandoff(designId, 1)).toMatchObject({ status: 'pending' });
    expect(checkHandoff).not.toHaveBeenCalled();
    nowAt = '2026-11-26T08:10:00Z';
    expect(await restarted.readHandoff(designId, 1, 'passed')).toMatchObject({ cases: [{ caseId: 'open-entry', status: 'passed' }] });
    expect(checkHandoff).toHaveBeenCalledTimes(1);
    expect((await restarted.command('design.freeze', { designId, version: 1, expectedBaseline: null })).status).toBe(201);
  });

  it('机器忙没跑完不算稿件失败：写明什么时候再试，自动只补没跑完的场景；稿件真的错了不重试', async () => {
    retryDelays = [60, 60];
    const cases = [fixtureCase, { ...fixtureCase, id: 'follow-up', title: '检查后续入口' }];
    checkHandoff.mockResolvedValueOnce([{ caseId: 'open-entry', status: 'passed' }, { caseId: 'follow-up', status: 'unavailable', code: 'runtime' }])
      .mockResolvedValueOnce([{ caseId: 'follow-up', status: 'unavailable', code: 'runtime' }])
      .mockResolvedValueOnce([{ caseId: 'follow-up', status: 'passed' }]);
    const api = await openApi();
    const designId = await api.publish(draft(1, { handoff: { cases } }));
    const waiting = await api.readHandoff(designId, 1, 'unavailable');
    expect(waiting).toMatchObject({ retryAt: expect.any(String), cases: [{ status: 'passed' }, { owner: 'cds', message: expect.stringContaining('不算稿件的问题') }] });
    // Nobody opens the page while CDS retries.
    await vi.waitFor(() => expect(checkHandoff).toHaveBeenCalledTimes(3), { timeout: 2000 });
    expect(await api.readHandoff(designId, 1, 'passed')).toMatchObject({ attempt: 2 });
    expect(checkHandoff.mock.calls.map(([input]) => input.cases.map(row => row.id))).toEqual([['open-entry', 'follow-up'], ['follow-up'], ['follow-up']]);

    checkHandoff.mockReset().mockResolvedValue([{ caseId: 'open-entry', status: 'failed', step: 2, code: 'expectation' }]);
    const broken = await api.publish(draft(1, { handoff: handoffPlan }), undefined, 'really-broken');
    expect((await api.readHandoff(broken, 1, 'failed')).retryAt).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(checkHandoff).toHaveBeenCalledTimes(1);
  });

  it('场景失败要在单独的沙箱里同一步再失败一次才算；第二次过了或失败在别处，都不算稿件失败', async () => {
    const cases = ['steady', 'flaky', 'drifting'].map(id => ({ ...fixtureCase, id }));
    const runs: string[][] = [];
    const exec: IShellExecutor['exec'] = async (command, options) => {
      if (command.startsWith('docker create')) return { stdout: 'a'.repeat(64), stderr: '', exitCode: 0 };
      if (!command.startsWith('docker start')) return { stdout: '', stderr: '', exitCode: 0 };
      const ids = (JSON.parse(String(options?.stdin)) as { cases: Array<{ id: string }> }).cases.map(row => row.id);
      const second = runs.length > 0;
      runs.push(ids);
      return { stderr: '', exitCode: 0, stdout: JSON.stringify(ids.map(caseId => second && caseId === 'flaky' ? { caseId, status: 'passed' }
        : { caseId, status: 'failed', step: second && caseId === 'drifting' ? 2 : 1, code: 'control' })) };
    };
    const api = await openApi('enabled', createDesignHandoffContainer({ exec }, async () => 'fixture-design-browser'));
    const designId = await api.publish(draft(1, { handoff: { cases } }));
    const receipt = await api.readHandoff(designId, 1, 'failed');
    expect(receipt.cases.map((row: DesignHandoffCaseResult) => [row.caseId, row.status])).toEqual([['steady', 'failed'], ['flaky', 'passed'], ['drifting', 'unavailable']]);
    expect(runs).toEqual([['steady', 'flaky', 'drifting'], ['steady', 'flaky'], ['drifting']]);
  });

  it('模型写的内容没用真实模型跑过：可以发布来看，交接检查全过也不能开始实施', async () => {
    checkHandoff.mockResolvedValue([{ caseId: 'open-entry', status: 'passed' }]);
    const spec = JSON.stringify({ title: '方向' });
    const api = await openApi();
    const designId = await api.publish(versionedDesignFixture({ project, title: '模型稿', handoff: handoffPlan,
      screens: [{ id: 'entry', name: '入口', route: '#/entry', viewport: 'desktop', themes: ['light'], entryReadySelector: 'main' }],
      acceptance: [{ id: 'A-01', how: 'measure', screenId: 'entry', rule: '可以打开入口', expected: '打开后显示回执。检查：回执文字。' }],
      modelOutputs: [{ id: 'directions', title: '三个方向' }] }, '验证缺项。', [{ name: 'dist/index.html', data: prototype }, { name: 'model/directions.json', data: spec },
      { name: 'checks/model/directions.json', data: JSON.stringify({ policy: 'model-v1', status: 'missing', reason: '没有模型凭据', spec: designContentDigest(Buffer.from(spec)) }) }]));
    expect(await api.readHandoff(designId, 1, 'missing-model')).toMatchObject({ gaps: ['三个方向'] });
    const denied = await api.command('implementation.start', { designId, version: 1, expectedBaseline: null });
    expect(denied.status).toBe(409);
    expect(await denied.json()).toMatchObject({ error: 'design_model_unproven', message: expect.stringContaining('三个方向') });
  });

  it('同一版的迟到检查不能覆盖另一实例已保存的通过项和失败定位', async () => {
    const cases = [fixtureCase, { ...fixtureCase, id: 'follow-up', title: '检查后续入口' }];
    const newerCheck = vi.fn<DesignHandoffExecutor>().mockResolvedValue([
      { caseId: 'open-entry', status: 'passed' }, { caseId: 'follow-up', status: 'failed', step: 2, code: 'expectation' },
    ]);
    let finish!: (results: DesignHandoffCaseResult[]) => void;
    checkHandoff.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const original = await openApi();
    const newer = await openApi('enabled', newerCheck);
    const designId = await original.publish(draft(1, { handoff: { cases } }));
    let saved;
    try {
      await vi.waitFor(() => expect(checkHandoff).toHaveBeenCalledTimes(1));
      expect((await newer.command('handoff.check', { designId, version: 1 }, project, 'designer')).status).toBe(201);
      saved = await newer.readHandoff(designId, 1, 'failed');
      expect(newerCheck).toHaveBeenCalledTimes(1);
      expect(saved.cases).toMatchObject([{ caseId: 'open-entry', status: 'passed' },
        { caseId: 'follow-up', status: 'failed', step: 2, code: 'expectation' }]);
    } finally {
      finish([{ caseId: 'open-entry', status: 'failed', step: 0, code: 'entry' }, { caseId: 'follow-up', status: 'failed', step: 1, code: 'control' }]);
    }
    expect(await original.readHandoff(designId, 1, 'failed')).toEqual(saved);
  });
});
