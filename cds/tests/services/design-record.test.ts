import { AcceptanceError, type AcceptanceTaskService } from '../../src/services/acceptance-tasks.js';
import { once } from 'node:events';
import express from 'express';
import { createPreviewWorkspaceDemoRouter, navigationExample } from '../../src/routes/preview-workspace-demo.js';
import { describe, expect, it } from 'vitest';
import { DesignWorkspaceService, type DesignActor, type DesignWorkspaceCommit } from '../../src/services/design-workspace.js';
import { appendRecord, attachRecordTraces, milestones, readTopics, type RecordIndex } from '../../src/services/design-record.js';
import { readingChecks, type RecordFact } from '../../src/shared/design-record.js';
import { openReviews } from '../../web/src/pages/design-workspace/design-ui.js';
import { latestDesignRecordAt, type DesignRun, type DesignVersion, type DesignWorkspace } from '../../src/shared/design-workspace.js';

const project = 'project', id = 'DSN-test', at = '2026-12-01T01:02:03.000Z';
const design: DesignActor = { id: 'designer', label: '设计', kind: 'agent', designRole: 'design-agent', permissions: ['read', 'write'] };
const impl: DesignActor = { id: 'builder', label: '实现', kind: 'agent', designRole: 'impl-agent', permissions: ['read'], feedback: true };
const reader: DesignActor = { id: 'reader', label: '读者', kind: 'human', permissions: ['read', 'write'] };
const version: DesignVersion = {
  title: '接手', publisher: design, version: 1, sourceCommit: 'c'.repeat(40), sha256: 'e'.repeat(64), createdAt: at,
  prototypeId: 'mock', rationale: '', spec: {}, tags: [], decisionIds: [], resolves: {},
  demoData: { files: [], sha256: 'a'.repeat(64) },
  goals: [{ id: 'G', goal: '独立接手', doneWhen: '能找到原话和原证据', items: ['A', 'B'] }],
  acceptance: ['A', 'B'].map(rule => ({ id: rule, rule, how: 'human', priority: 'high', slots: ['desktop-light', 'phone-light'] })),
  screens: (['desktop', 'phone'] as const).map(viewport => ({ id: viewport, viewport, name: viewport, themes: ['light'], route: '/', impl: '/' })),
};
const milestone = milestones(version)[0].milestone;
function setup(initial = version, acceptanceTasks?: AcceptanceTaskService, priorTaskId?: string) {
  const commits: DesignWorkspaceCommit[] = [];
  const store = {
    async read(projectId: string, after: number) { return structuredClone(commits.filter(c => c.projectId === projectId && c.revision > after)); },
    async append(c: DesignWorkspaceCommit) {
      if (c.revision !== commits.length + 1) return false;
      commits.push(structuredClone(c));
      return true;
    },
  };
  const run: DesignRun = { id: 'run', openedBy: 'opener', target: 'installed', version: 1, upgradeId: 'upgrade', commit: 'd'.repeat(40),
    createdAt: at, cells: [], visual: {}, programEvidence: {}, previewUrl: 'https://test.invalid', verdict: 'needs_evidence', issues: {} };
  for (const screen of version.screens) {
    const key = screen.id + '/' + screen.viewport + '-light' as keyof NonNullable<DesignRun['visual']>;
    const shared = { capturedBy: 'cds' as const, commit: run.commit, dataset: version.demoData!.sha256, by: impl.id, at };
    run.visual![key] = { ...shared, imageId: screen.id, referenceImageId: 'ref-' + screen.id, checks: {} };
    run.programEvidence![key] = { ...shared, digest: screen.id, fixtureDigest: 'data' };
  }
  const save = (update: Omit<NonNullable<DesignWorkspaceCommit['design']>, 'id'>) => {
    const revision = commits.length + 1;
    commits.push(structuredClone({ projectId: project, revision, request: { key: String(revision), fingerprint: '', result: { type: 'seed' } },
      design: { id, ...update } }));
  };
  if (priorTaskId) save({ run: { ...run, id: 'old', taskId: priorTaskId, upgradeId: 'earlier', openedBy: undefined } });
  save({ version: initial, run, frozen: 1, upgrade: { id: 'upgrade', targetVersion: 1, status: 'active', startedBy: impl.id, startedAt: at } });
  let deployed = run.commit;
  const service = new DesignWorkspaceService(store, { acceptanceTasks, resolveInstalled: async () => ({ commit: deployed, url: run.previewUrl }) });
  const read = async (topic?: string) => (await service.records(project, impl, id, topic)).topics;
  const post = (actor: DesignActor, kind: string, request: string, patch: Record<string, unknown> = {}) =>
    service.feedback(project, actor, { type: 'record.append', requestId: request, designId: id, fact: {
      kind, request, goal: 'G', milestone, version: 1, round: kind === '提议' ? 'upgrade' : 'run', topic: 'first', lead: '核对原因',
      parents: [], refs: kind === '举证' ? ['desktop', 'phone'] : kind === '复验' ? ['run'] : [], ...patch,
    } });
  const review = (matched = true, limit = 2, by = design.id) => {
    for (const row of Object.values(run.programEvidence!).slice(0, limit)) {
      row!.review = { at, matched, by, digest: row!.digest, fixtureDigest: row!.fixtureDigest };
    }
    save({ run });
  };
  return { read, post, review, save, service, run, store, changeDeployment: () => { deployed = 'new'; } };
}

describe('历史稿件没有评论处理声明', () => {
  const { resolves: _, ...snapshot } = version;
  const legacy = snapshot as DesignVersion;
  it('旧版缺字段时列表仍能读，没有声明就不生成核对记录', async () => {
    const { service } = setup(legacy);
    const summary = await service.workspace(project, reader, { summary: true, library: true });
    expect(summary.designs[0].librarySummary?.reviewVersions).toEqual({});
    expect(latestDesignRecordAt(summary.designs[0])).toBe('');
  });
  it('详情、历史混排和待核对评论只认本版本明确声明的条目', async () => {
    const { service } = setup(legacy);
    const entry = (await service.workspace(project, reader, { designId: id })).designs[0];
    expect(latestDesignRecordAt(entry)).toBe('');
    const old = '2026-11-30T01:00:00Z';
    const thread = { id: 'thread', screenId: 'desktop', version: 1, x: 2, y: 3, body: '需核对', author: design,
      createdAt: old, closed: false, replies: [], reviews: [] };
    const onlyOld = { ...entry, comments: [thread] };
    expect(openReviews(onlyOld)).toEqual([]);
    expect(latestDesignRecordAt(onlyOld)).toBe(old);
    const withClaim = { ...onlyOld, versions: [{ ...version, resolves: { thread: '已改' } },
      { ...legacy, version: 2, createdAt: '2026-12-02T00:00:00Z' }] };
    expect(latestDesignRecordAt(withClaim)).toBe(at);
    expect(openReviews(withClaim).map(row => row.version.version)).toEqual([1]);
    expect(legacy).not.toHaveProperty('resolves');
  });
});

describe('设计记录的部署核对', () => {
  it('当前主用构建只查一次，核对未发言的验收项，不把地址、实测正文、截图编号写入部署摘要', async () => {
    const { run, save, store, review, post } = setup();
    await post(design, '提议', 'plan', { itemIds: ['A'] });
    run.cells = version.acceptance[0].slots.map(slot => ({ itemId: 'A', slot, status: 'passed', actual: '实测正文',
      imageId: slot.split('-')[0], capturedBy: 'cds', commit: run.commit, dataset: version.demoData!.sha256 }));
    review();
    save({ run: { ...run, signed: { by: reader.id, at, verdict: 'passed' } } });
    let calls = 0;
    const service = new DesignWorkspaceService(store, { resolveInstalled: async () => {
      calls++;
      return { commit: run.commit, url: run.previewUrl };
    } });
    await expect(service.workspace(project, { ...impl, permissions: [] }, { designId: id })).rejects.toMatchObject({ status: 404 });
    expect(calls).toBe(0);
    const [detail] = (await service.workspace(project, impl, { designId: id, contentOnly: true })).designs;
    expect(calls).toBe(1);
    expect(detail.currentSignoffRunId).toBe(run.id);
    expect(detail.recordDeployment).toMatchObject({ version: 1, status: 'verified', target: 'installed', commit: run.commit,
      runId: run.id, items: [{ id: 'A', progress: { stage: 'accepted' } }, { id: 'B', progress: { stage: 'requested' } }] });
    expect(detail.recordDeployment!.items[0].slots[0]).toEqual({ slot: 'desktop-light', status: '通过' });
    expect(detail.recordDeployment!.items[1].progress?.reason).toContain('已有本轮截图');
    expect(detail.recordDeployment!.items[1].slots.map(row => row.status)).toEqual(['已有截图，缺本项检查记录', '已有截图，缺本项检查记录']);
    expect(JSON.stringify(detail.recordDeployment)).not.toContain(run.previewUrl);
    expect(detail.recordDeployment).not.toHaveProperty('pullRequest');
    expect((await service.workspace(project, reader, { summary: true })).designs[0]).not.toHaveProperty('recordDeployment');
    expect((await service.workspace(project, reader)).designs[0]).not.toHaveProperty('recordDeployment');
    expect((await service.designEntries(project, reader))[0]).not.toHaveProperty('recordDeployment');
    await expect(post(impl, '回复', 'forged', { recordDeployment: detail.recordDeployment })).rejects.toThrow();
  });

  it('单链接接手只读一次部署，换版仍保留原轮，不能提示按原轮复验', async () => {
    const { run, store } = setup();
    let calls = 0;
    let commit = run.commit;
    const service = new DesignWorkspaceService(store, { resolveInstalled: async () => {
      calls++;
      return { commit, url: run.previewUrl };
    } });
    expect((await service.controls(project, impl)).continuation).toBeUndefined();
    expect(calls).toBe(0);
    const read = async () => (await service.controls(project, impl, id)).continuation!;
    const initial = await read();
    expect(calls).toBe(1);
    expect(initial.deployment).toMatchObject({ status: 'verified', runId: run.id, commit });
    expect(initial.deployment).not.toHaveProperty('items');
    commit = 'c'.repeat(40);
    const next = await read();
    expect(calls).toBe(2);
    expect(next).toMatchObject({ action: 'unassigned', run: { id: run.id, commit: run.commit },
      deployment: { status: 'changed', runId: run.id, commit, target: 'installed' } });
    expect(next.suggested).toBe('设计智能体');
    expect(next.next).toContain('设计智能体先在原反馈交给实现智能体。实现智能体尚未指派');
    expect(next.next).toContain('仅重查变化项');
    expect(next.next).toContain('独立复验');
    expect(next.next).not.toContain('项目负责人');
    expect(JSON.stringify(next)).not.toContain(run.previewUrl);
  });

  it('单链接换版后区分设计方先接手与实现方后补证，读取不转交', async () => {
    const { service, save, changeDeployment } = setup();
    const holder = { id: design.id, kind: 'design-agent', label: '设计' } as const;
    const from = { id: impl.id, kind: 'impl-agent', label: '实现' } as const;
    const current = { id: 'turn', givenAt: at, holder, from, note: '请直接复验上轮' };
    save({ control: { current, events: [] } });
    changeDeployment();
    const read = async (actor: DesignActor) => (await service.controls(project, actor, id)).continuation!;
    const before = await read(impl);
    expect(before).toMatchObject({ controlId: 'turn', action: 'wait', suggested: '设计智能体', holder,
      targetVersion: 1, baselineVersion: 1, implementedVersion: null, signoffText: '尚未签收' });
    expect(before.next).toContain('设计智能体先接收');
    expect(before.next).toContain('交给实现智能体');
    expect(before.next).not.toContain(current.note);
    expect(await read(design)).toMatchObject({ action: 'receive', controlId: 'turn', next: before.next });
    const accepted = { at: new Date().toISOString(), doing: '核对旧画面', expectMinutes: 30 };
    save({ control: { current: { ...current, accepted }, events: [] } });
    const working = await read(design);
    expect(working.action).toBe('busy');
    expect(working.next).toContain('设计智能体已接收');
    expect(working.next).not.toContain(accepted.doing);
    save({ control: { current: { ...current, id: 'next', holder: from, from: holder }, events: [] } });
    const other = await read(impl);
    expect(other).toMatchObject({ action: 'receive', controlId: 'next', suggested: '实现智能体' });
    expect(other.next).toContain('实现智能体先接收');
    expect(other.next).toContain('仅重查变化项');
  });

  it('单链接只按签收回执给出已实现版本，主站再变也保留历史签收', async () => {
    const { run, save, service, changeDeployment } = setup();
    const read = async () => (await service.controls(project, impl, id)).continuation!;
    const initial = await read();
    expect(initial).toMatchObject({ implementedVersion: null, signoffText: '尚未签收' });
    save({ run: { ...run, signed: { by: reader.id, at, verdict: 'passed' } } });
    const signed = await read();
    expect(signed).toMatchObject({ implementedVersion: 1, signoffText: '最近签收 V1' });
    expect(signed.next).toContain('已签收');
    changeDeployment();
    const changed = await read();
    expect(changed).toMatchObject({ implementedVersion: 1, signoffText: '最近签收 V1' });
    expect(changed.next).toContain('原轮只供追溯');
  });

  it.each(['commit', 'url', 'absent', 'error'])('预览变化或不可用时保留原轮对照，旧证据不计入部署与追溯进度 %s', async kind => {
    const { run, store, save, post } = setup();
    await post(design, '提议', 'plan', { itemIds: ['A'] });
    save({ pullRequest: 27, run: { ...run, target: undefined, pullRequest: 27, cells: [
      { itemId: 'A', slot: 'desktop-light', status: 'failed', actual: '旧轮失败' },
    ] } });
    const commit = kind === 'commit' ? 'f'.repeat(40) : run.commit;
    const service = new DesignWorkspaceService(store, { resolvePreview: async () => {
      if (kind === 'error') throw Error('unavailable');
      if (kind === 'absent') return;
      return { commit, url: kind === 'url' ? run.previewUrl + '/moved' : run.previewUrl };
    } });
    const [detail] = (await service.workspace(project, reader, { designId: id })).designs;
    const changed = kind === 'url' || kind === 'commit';
    expect(detail.recordDeployment).toMatchObject({ target: 'preview', version: 1, pullRequest: 27, runId: run.id,
      status: changed ? 'changed' : 'unverified', items: [{ id: 'A', progress: { stage: 'requested' } }, { id: 'B' }] });
    const follow = (await service.controls(project, impl, id)).continuation!;
    expect(follow.deployment).toMatchObject({ status: detail.recordDeployment!.status, runId: run.id, pullRequest: 27 });
    expect(follow.next).toContain(changed ? '部署已变化' : '暂时无法核实');
    if (changed) expect(detail.recordDeployment!.commit).toBe(commit);
    else expect(detail.recordDeployment).not.toHaveProperty('commit');
    const trace = detail.recordTopics![0].start.trace;
    expect(trace).toMatchObject({ runId: run.id, commit: run.commit, historical: true, progress: { stage: 'excluded' } });
    expect((await service.records(project, impl, id)).topics[0].start.trace).toEqual(trace);
    expect(detail.runs[0].cells[0].actual).toBe('旧轮失败');
  });

  it('同版切回使用过的 PR，仅确认预览，不借用先前的验收结果', async () => {
    const { save, store, run } = setup();
    const service = new DesignWorkspaceService(store, { resolvePreview: async () => ({ commit: run.commit, url: run.previewUrl }) });
    for (const pullRequest of [7, 8]) {
      save({ pullRequest, run: { ...run, target: undefined, pullRequest, id: 'preview-' + pullRequest } });
    }
    const read = async () => (await service.workspace(project, reader, { designId: id })).designs[0].recordDeployment;
    expect(await read()).toMatchObject({ status: 'verified', pullRequest: 8, runId: 'preview-8' });
    save({ pullRequest: 7 });
    const deployment = await read();
    expect(deployment).toMatchObject({ status: 'verified', pullRequest: 7, commit: run.commit });
    expect(deployment).not.toHaveProperty('runId');
  });

  it('先关联再冻结和撤回后重冻都能找回本版 PR，不把 PR 当成验收结果', async () => {
    const { save, store } = setup();
    const service = new DesignWorkspaceService(store, {
      resolvePreview: async () => ({ commit: 'a'.repeat(40), url: 'https://preview.invalid' }),
    });
    const unfreeze = { version: 2, by: reader.id, at };
    save({ version: { ...version, version: 2 }, unfreeze });
    save({ pullRequest: 45 });
    for (const round of ['first', 'second']) {
      save({ frozen: 2, upgrade: { id: round, targetVersion: 2, status: 'active', startedBy: impl.id, startedAt: at } });
      const [row] = (await service.workspace(project, reader, { designId: id })).designs;
      expect(row.recordDeployment).toMatchObject({ version: 2, target: 'preview', pullRequest: 45 });
      expect(row.recordDeployment?.runId).toBeUndefined();
      save({ unfreeze });
    }
  });
  it('人工验收有图时保留检查结论，不要求程序截图', async () => {
    const { run, save, service } = setup({ ...version, demoData: undefined });
    save({ run: { ...run, programEvidence: undefined, visual: undefined, cells: [
      { itemId: 'A', slot: 'desktop-light', status: 'passed', imageId: 'human-photo' },
    ] } });
    const [row] = (await service.workspace(project, reader, { designId: id })).designs;
    expect(row.recordDeployment?.items[0].slots[0]).toEqual({ slot: 'desktop-light', status: '通过' });
  });
  it('无运行时只查当前版本显式绑定的 PR，换版不沿用旧 PR 或主用构建，列表不逐稿请求', async () => {
    const { save, store } = setup();
    const calls: number[] = [];
    const service = new DesignWorkspaceService(store, { resolveInstalled: async () => ({ commit: 'a'.repeat(40), url: 'https://main.invalid' }),
      resolvePreview: async (projectId, pr) => {
        if (projectId !== project) return;
        calls.push(pr);
        return { commit: 'b'.repeat(40), url: 'https://preview.invalid' };
      } });
    const read = async () => (await service.workspace(project, reader, { designId: id, version: 1, contentOnly: true })).designs[0].recordDeployment;
    const switchTo = (n: number) => save({ version: { ...version, version: n, acceptance: [{ ...version.acceptance[0], id: 'A-' + n }] },
      frozen: n, upgrade: { id: 'new-' + n, targetVersion: n, status: 'active', startedBy: impl.id, startedAt: at } });
    switchTo(2);
    save({ pullRequest: 28 });
    await service.workspace(project, reader, { summary: true });
    await service.workspace(project, reader);
    expect(calls).toEqual([]);
    expect(await read()).toEqual({ version: 2, target: 'preview', pullRequest: 28, commit: 'b'.repeat(40), status: 'verified',
      items: [expect.objectContaining({ id: 'A-2', result: '待验收' })] });
    switchTo(3);
    expect(await read()).toEqual({ version: 3, target: 'unbound', status: 'unverified',
      items: [expect.objectContaining({ id: 'A-3', result: '待验收' })] });
    expect(calls).toEqual([28]);
    save({ unfreeze: { version: 3, by: reader.id, at },
      upgrade: { id: 'new-3', targetVersion: 3, status: 'cancelled', startedBy: impl.id, startedAt: at } });
    expect(await read()).toBeUndefined();
  });
});

describe('设计记录的身份、因果与验收', () => {
  it.each(['作废', '替换', '删除'])('%s原提议时只保留原关联，迟到回复独立跟进', async type => {
    const { post, read } = setup();
    await post(design, '提议', 'first-plan', { itemIds: ['A'] });
    await post(design, '提议', 'revise', { topic: 'second', parents: ['first'], itemIds: ['A'],
      change: { from: 'first', reason: '已经调整', type } });
    await post(impl, '回复', 'reply', { itemIds: ['B'] });
    const [topic] = await read('first');
    expect(topic.start.trace).toMatchObject({ result: '原提议已' + type, owner: '无', retired: true, items: [{ id: 'A', slots: [] }] });
    expect(topic.start.trace).toMatchObject({ progress: { stage: 'excluded' }, items: [{ progress: { stage: 'excluded' } }] });
    expect(topic.latest.trace?.items[0].id).toBe('B');
    expect(topic.latest.trace?.retired).toBeUndefined();
    expect((await read('second'))[0].start.trace?.retired).toBeUndefined();
  });
  it('只接受属于本版目标的验收项，旧记录不推断，派生结果不落库', async () => {
    const { post, read, store } = setup({ ...version, acceptance: [...version.acceptance, { ...version.acceptance[0], id: 'X' }] });
    await post(design, '提议', 'plan');
    await expect(post(impl, '回复', 'bad', { itemIds: ['X'] })).rejects.toThrow();
    await expect(post(impl, '举证', 'proof', { itemIds: ['A'] })).rejects.toThrow();
    await post(impl, '回复', 'reply', { itemIds: ['B'] });
    const [topic] = await read('first');
    expect(topic.start.trace).toBeUndefined();
    expect(topic.latest.trace?.items.map(row => row.id)).toEqual(['B']);
    expect(topic.facts![1]).toEqual(topic.latest);
    expect((await store.read(project, 0)).at(-1)!.design!.record).not.toHaveProperty('trace');
  });
  it('按本轮每个端的程序取证、检查和独立复验计算进度，开轮、声明和截图均不足以证明实现', async () => {
    const { post, read, run, save, review, store } = setup();
    await post(design, '提议', 'plan', { itemIds: ['A', 'B'] });
    await post(impl, '回复', 'claim', { itemIds: ['A'], lead: '已全部实现、验收通过' });
    const trace = async () => (await read())[0].latest.trace!;
    expect((await trace()).progress?.stage).toBe('requested');
    run.cells = version.acceptance[0].slots.map(slot => ({
      itemId: 'A', slot, status: 'unverified', actual: '仅截图', imageId: slot.split('-')[0],
      capturedBy: 'cds', commit: run.commit, dataset: version.demoData!.sha256,
    }));
    save({ run });
    expect((await trace()).progress?.stage).toBe('partial');
    run.cells[0].status = 'passed';
    save({ run });
    expect((await trace()).progress).toMatchObject({ stage: 'partial', reason: expect.stringContaining('1/2') });
    run.cells[1].status = 'passed';
    save({ run });
    expect((await trace()).progress?.stage).toBe('implemented');
    for (const actor of [impl.id, run.openedBy!]) {
      review(true, 2, actor);
      expect((await trace()).progress?.stage).toBe('implemented');
    }
    review();
    const [topic] = await read('first');
    expect(topic.latest.trace).toMatchObject({ progress: { stage: 'accepted' }, result: '待交图' });
    expect(topic.start.trace).toMatchObject({ progress: { stage: 'partial' },
      items: [{ progress: { stage: 'accepted' } }, { progress: { stage: 'requested' } }] });
    expect((await store.read(project, 0)).find(row => row.design?.record)?.design?.record).not.toHaveProperty('progress');
    save({ run: { ...run, id: 'new', cells: [], programEvidence: {} } });
    const [newRound] = await read();
    expect(newRound.start.trace).toMatchObject({ runId: 'new', progress: { stage: 'requested' } });
    expect(newRound.latest.trace).toMatchObject({ historical: true, progress: { stage: 'excluded' },
      items: [{ progress: { stage: 'excluded' } }] });
  });
  it('关联项已记录失败，缺图仍是失败，整轮和验收项的原判定保留', async () => {
    const { post, run, save, read } = setup();
    await post(design, '提议', 'plan', { itemIds: ['A'] });
    run.cells = [{ itemId: 'A', slot: 'phone-light', status: 'failed', actual: '手机端返回错误',
      capturedBy: 'cds', commit: run.commit, dataset: version.demoData!.sha256 }];
    save({ run: { ...run, programEvidence: {}, verdict: 'failed' } });
    expect((await read())[0].start.trace).toMatchObject({ progress: { stage: 'failed' }, result: '本轮未通过',
      items: [{ result: '缺证', progress: { stage: 'failed' } }] });
  });
  it('旧协议仅有手填结果和图号不能证明实现，本轮未启用的检查不计入进度', async () => {
    const initial = { ...version, demoData: undefined };
    const { post, run, save, read } = setup(initial);
    await post(design, '提议', 'plan', { itemIds: ['A'] });
    run.cells = version.acceptance[0].slots.map(slot => ({
      itemId: 'A', slot, status: 'passed', imageId: slot.split('-')[0], actual: '通过',
    }));
    save({ run: { ...run, programEvidence: undefined, verdict: 'passed' } });
    expect((await read())[0].start.trace).toMatchObject({ progress: { stage: 'partial' }, items: [{ result: '通过' }] });
    const disabled = setup({ ...initial, acceptanceMode: 'objective' });
    await disabled.post(design, '提议', 'disabled', { itemIds: ['A'] });
    expect((await disabled.read())[0].start.trace?.progress?.stage).toBe('excluded');
  });
  it('不适用的关联项单列，过期复验不否定当前实现，也不算已验收', async () => {
    const { post, run, read, save, review } = setup({ ...version, acceptanceMode: 'objective',
      acceptance: [{ ...version.acceptance[0], how: 'measure' }, version.acceptance[1]] });
    await post(design, '提议', 'mixed', { itemIds: ['A', 'B'] });
    run.cells = version.acceptance[0].slots.map(slot => ({
      itemId: 'A', slot, status: 'passed', imageId: slot.split('-')[0], actual: '本轮实测',
      capturedBy: 'cds', commit: run.commit, dataset: version.demoData!.sha256,
    }));
    const trace = async () => (await read())[0].start.trace!;
    save({ run });
    expect((await trace()).progress?.stage).toBe('implemented');
    review();
    expect(await trace()).toMatchObject({ progress: { stage: 'accepted', reason: expect.stringContaining('B 本轮不适用') },
      items: [{ progress: { stage: 'accepted' } }, { progress: { stage: 'excluded' } }] });
    for (const key of ['digest', 'fixtureDigest'] as const) {
      review();
      run.programEvidence!['desktop/desktop-light']!.review![key] = 'old';
      save({ run });
      expect(await trace()).toMatchObject({ progress: { stage: 'implemented' },
        items: [{ result: '待复验', progress: { stage: 'implemented' } }, { progress: { stage: 'excluded' } }] });
    }
  });
  it('复验通过只证明对应验收项，整轮结果另算，详情与记录摘要一致', async () => {
    const { post, run, review, read, service, save, changeDeployment } = setup();
    await post(design, '提议', 'one', { itemIds: ['A', 'B'] });
    await post(impl, '回复', 'talk', { itemIds: ['A'] });
    await post(impl, '举证', 'proof');
    run.cells = version.acceptance.flatMap(rule => rule.slots.map(slot => ({
      itemId: rule.id, slot, imageId: slot.split('-')[0], commit: run.commit, capturedBy: 'cds' as const,
      dataset: version.demoData!.sha256, actual: '实测结果', status: rule.id === 'A' ? 'passed' as const : 'failed' as const,
    })));
    run.verdict = 'failed';
    review(true, 1);
    expect((await read())[0].start.trace?.items[0]).toMatchObject({ result: '待复验', progress: { stage: 'implemented' } });
    review();
    const [summary] = await read();
    expect(summary.start.trace).toMatchObject({ owner: '实现', result: '本轮未通过', runId: 'run', commit: run.commit,
      progress: { stage: 'failed' }, items: [{ id: 'A', result: '通过', progress: { stage: 'accepted' } },
        { id: 'B', result: '未通过', progress: { stage: 'failed' } }] });
    expect(summary.start.trace?.items[0].slots[1]).toMatchObject({ status: '通过', actual: '实测结果', imageId: 'phone' });
    const [topic] = await read('first');
    expect(topic.facts![0]).toEqual(summary.start);
    expect(topic.facts![1].trace).toMatchObject({ result: '本轮未通过', progress: { stage: 'accepted' } });
    save({ version: { ...version, version: 2 } });
    const detail = await service.workspace(project, reader, { designId: id, version: 2, contentOnly: true });
    expect(detail.designs[0].recordTopics![0].start).toEqual(summary.start);
    run.cells.forEach(cell => { cell.status = 'passed'; });
    run.verdict = 'passed';
    save({ run });
    expect((await read())[0].start.trace).toMatchObject({ owner: '设计', result: '待独立复验', progress: { stage: 'accepted' } });
    save({ run: { ...run, signed: { by: reader.id, at, verdict: 'passed' } } });
    expect((await read())[0].start.trace).toMatchObject({ owner: '无', result: '已签收' });
    changeDeployment();
    expect((await read())[0].start.trace).toMatchObject({ historical: true, result: '原轮已签收' });
  });
  it('缺格、错图、复验不一致不能通过，回复锁定原轮，实施计划跟随同版实施的最新运行', async () => {
    const { post, run, review, read, save } = setup();
    await post(design, '提议', 'one', { itemIds: ['A'] });
    await post(impl, '回复', 'talk', { itemIds: ['A'] });
    run.cells = [{ itemId: 'A', slot: 'desktop-light', status: 'passed', actual: '桌面', imageId: 'phone',
      dataset: version.demoData!.sha256, commit: run.commit, capturedBy: 'cds' }];
    review();
    expect((await read())[0].latest.trace?.items[0].slots.map(cell => cell.status)).toEqual(['缺证', '缺证']);
    expect((await read())[0].latest.trace?.progress?.stage).toBe('invalid');
    run.cells[0].imageId = 'desktop';
    run.cells[0].commit = 'other';
    save({ run });
    expect((await read())[0].latest.trace?.progress?.stage).toBe('invalid');
    run.cells[0].commit = run.commit;
    review(false);
    expect((await read())[0].latest.trace?.progress?.stage).toBe('invalid');
    expect((await read())[0].latest.trace).toMatchObject({ result: '图证无效', items: [{ result: '图证无效' }] });
    save({ run: { ...run, id: 'new', cells: [], programEvidence: {} } });
    save({ run: { ...run, id: 'other', upgradeId: 'old' } });
    const [row] = await read();
    expect(row.start.trace).toMatchObject({ runId: 'new', result: '待补证' });
    expect(row.latest.trace).toMatchObject({ runId: 'run', historical: true, owner: '无' });
  });
  it.each([{ trace: {} }, { progress: { stage: 'accepted', reason: '自报通过' } }, { stage: 'accepted' }, { itemIds: [] }, { itemIds: ['A', 'A'] }, { itemIds: ['X'] }, { itemIds: 'A' },
    { owner: '设计' }, { result: '通过' }, { role: '设计' }, { status: '通过' }, { signed: true }, { kind: '签收' }, { version: 2 }, { goal: 'X' },
    { milestone: 'A' }, { round: 'old' }, { parents: ['missing'] }, { parents: ['first'] }, { lead: '' },
    { source: { thread: 'missing', at } }, { change: { from: 'missing', reason: '改动' } }])('拒绝无效提议 %j', async patch => {
    const { post, read } = setup();
    await expect(post(design, '提议', 'bad', patch)).rejects.toThrow();
    expect(await read()).toEqual([]);
  });
  it('绑定完整目标，重试、迟到反馈与跨版变更保留原计划', async () => {
    const { post, read, save, store } = setup();
    expect(milestones({ ...version, goals: [{ ...version.goals![0], items: ['A'] }] })[0].milestone).not.toBe(milestone);
    await expect(post(impl, '提议', 'bad')).rejects.toMatchObject({ status: 403 });
    await expect(post({ ...impl, feedback: false }, '回复', 'denied')).rejects.toMatchObject({ status: 403 });
    const [a, b] = await Promise.all([post(design, '提议', 'one'), post(design, '提议', 'one')]);
    expect(a.result.id).toBe(b.result.id);
    expect(a.reused).not.toBe(b.reused);
    await expect(post(design, '提议', 'one', { lead: '改写' })).rejects.toThrow();
    for (const topic of ['left', 'right']) await post(design, '提议', topic, { topic, parents: ['first'] });
    await post(design, '提议', 'merge', { topic: 'join', parents: ['left', 'right'] });
    const next = { ...version, version: 2 };
    save({ version: next, frozen: 2, upgrade: { id: 'new', targetVersion: 2, status: 'active', startedBy: 'builder', startedAt: at } });
    await post(design, '提议', 'change', { version: 2, milestone: milestones(next)[0].milestone, round: 'new',
      topic: 'later', parents: ['join'], lead: '按新规则', change: { from: 'join', type: '作废', reason: '保留失败' } });
    await post(impl, '回复', 'late', { lead: '补充原话' });
    await expect(post(impl, '回复', 'edit', { parents: ['join'] })).rejects.toThrow();
    const [first] = await read('first');
    expect(first).toMatchObject({ next: ['left', 'right'], count: 2, start: { lead: '核对原因' }, latest: { version: 1, lead: '补充原话' } });
    expect((await read('join'))[0].start.parents).toEqual(['left', 'right']);
    expect((await read('later'))[0].start.change).toMatchObject({ type: '作废', before: '核对原因' });
    expect((await new DesignWorkspaceService(store).records(project, impl, id, 'first')).topics[0]).toEqual(first);
    await expect(new DesignWorkspaceService(store).records('other', impl, id)).rejects.toMatchObject({ status: 404 });
  });
  it.each([['desktop'], ['desktop', 'desktop'], ['desktop', 'upload'], []])('拒绝不完整或伪造的截图 %s', async (...refs) => {
    const { post } = setup();
    await post(design, '提议', 'one');
    await expect(post(impl, '举证', 'bad', { refs })).rejects.toThrow();
  });
  it.each(['commit', 'dataset', 'capturedBy', 'deployed'] as const)('拒绝图证来源不一致 %s', async field => {
    const { post, save, run, changeDeployment } = setup();
    await post(design, '提议', 'one');
    if (field === 'deployed') changeDeployment();
    else Object.assign(run.visual!['desktop/desktop-light']!, { [field]: 'invalid' });
    save({ run });
    await expect(post(impl, '举证', 'bad')).rejects.toThrow();
  });
  it('复验不齐不能通过，失败原证不能重交', async () => {
    const { post, read, review } = setup();
    await post(design, '提议', 'one');
    await expect(post(design, '复验', 'early')).rejects.toThrow();
    await expect(post(design, '举证', 'wrong')).rejects.toThrow();
    await post(impl, '回复', 'talk', { lead: '全部通过' });
    expect((await read())[0].stage).toBe('待实现交图');
    await post(impl, '举证', 'proof');
    review(true, 1);
    await expect(post(design, '复验', 'partial')).rejects.toThrow();
    review(false);
    await post(design, '复验', 'review');
    await expect(post(impl, '举证', 'again')).rejects.toThrow();
    await expect(post(reader, '初读', 'early', { path: '原话' })).rejects.toThrow();
    expect((await read())[0]).toMatchObject({ stage: '需重新取证', proof: { refs: ['desktop', 'phone'] } });
  });
  it.each([false, true])('独立读者和审查分开，接手达标为 %s 时保留真实结果', async pass => {
    const { post, read, review, service } = setup();
    await post(design, '提议', 'one');
    await post(impl, '举证', 'proof');
    review();
    await expect(post({ ...design, id: 'opener', projectCollaborator: true }, '复验', 'self')).rejects.toThrow();
    await expect(post(impl, '复验', 'self2')).rejects.toThrow();
    await post(design, '复验', 'review');
    expect((await read())[0].stage).toContain('待盲读');
    await expect(post(design, '初读', 'same', { path: '原话' })).rejects.toThrow();
    const first = await post(reader, '初读', 'first', { path: '搜索原话，再看图证' });
    const assessment = { refs: [first.result.id], checks: Object.fromEntries(readingChecks.map(k => [k, pass || k !== '原因'])) };
    await expect(post(reader, '盲读', 'self3', assessment)).rejects.toThrow();
    await expect(post(design, '盲读', 'incomplete', { ...assessment, checks: {} })).rejects.toThrow();
    await post(design, '盲读', 'check', assessment);
    await expect(post(design, '盲读', 'overwrite', assessment)).rejects.toThrow();
    expect((await read())[0].stage).toBe(pass ? '接手达标，未签收' : '接手未达标，待修订');
    await expect(service.command(project, design, { type: 'acceptance.sign', designId: id, requestId: 'sign', runId: 'run' })).rejects.toThrow();
  });
  it('允许独立复验人分屏协作，拒绝交图人参与和历史评审人初读', async () => {
    const { post, review, save, run } = setup();
    await post(design, '提议', 'plan');
    await post(impl, '举证', 'proof');
    review();
    const last = Object.values(run.programEvidence!).at(-1)!;
    last.review!.by = impl.id;
    save({ run });
    await expect(post(design, '复验', 'mixed')).rejects.toThrow(/不能参与复验/);
    last.review!.by = 'another-independent-reviewer';
    save({ run });
    await post(design, '复验', 'joint');
    save({ comment: { id: 'legacy', version: 1, screenId: 'desktop', body: '旧评审', createdAt: at,
      x: 0, y: 0, author: design, closed: true, replies: [],
      reviews: [{ by: reader.id, at, body: '已解决', decision: 'resolved', version: 1 }] } });
    await expect(post(reader, '初读', 'legacy', { path: '原话' })).rejects.toThrow(/换一位/);
  });
  it.each(['flow', 'smoke', 'coverage', 'regress', 'known', 'method', 'reviewer', 'attachment', 'upgrade'])('换版后仍排除旧参与者 %s，允许同名独立读者', async kind => {
    const initial: DesignVersion = { ...version, demoData: undefined, acceptanceMode: 'objective', acceptancePlan: { human: { applicable: true } } };
    const { service, post, run, save, review, read } = setup(initial);
    const actor = { ...reader, permissions: [...reader.permissions, 'approve' as const] };
    save({ run: { ...run, programEvidence: undefined, visual: undefined, openedBy: undefined } });
    const cmd = (who: DesignActor, type: string, requestId: string, fields: Record<string, unknown>) =>
      service.command(project, who, { type, requestId, designId: id, ...fields });
    const context = { runId: run.id, commit: run.commit };
    if (kind === 'coverage') {
      const data = { ...context, dimension: 'correctness', risk: '入口失效', ruleIds: ['A'] };
      await cmd(actor, 'acceptance.coverage', 'old', data);
      await cmd(design, 'acceptance.coverage', 'replace', data);
    } else if (kind === 'flow' || kind === 'smoke') {
      const evidence = { id: 'legacy', by: reader.id, at, title: '入口', dimension: 'correctness' as const, status: 'passed' as const };
      const record = kind === 'flow' ? { flows: [{ ...evidence, role: '读者', steps: [] }] }
        : { smoke: [{ ...evidence, target: 'page' as const, path: '/', expected: '有标题', actual: '有标题' }] };
      save({ run: { ...run, ...record } });
      save({ run });
    } else if (kind === 'known' || kind === 'regress') {
      const issue = await cmd(kind === 'known' ? actor : design, 'known.create', 'create', {
        problem: '入口拥挤', how: '打开项目', check: '标题完整', screenIds: ['desktop'],
        sources: [{ kind: 'defect', ref: 'DEF-123', count: 2 }],
      });
      if (kind === 'regress') await cmd(actor, 'acceptance.regress', 'retest', {
        ...context, issueId: issue.result.id, status: 'passed', evidence: '标题全部可见',
      });
    } else if (kind === 'upgrade') {
      save({ upgrade: { id: 'earlier', targetVersion: 1, status: 'active', startedBy: reader.id, startedAt: at } });
    } else if (kind === 'method') await cmd(actor, 'acceptance.enable', 'enable', { version: 1, method: 'flow' });
    else if (kind === 'reviewer') {
      save({ reviewers: [reader] });
      save({ reviewers: [] });
    } else save({ feedback: { id: 'discussion', version: 1, category: 'implementation', title: '说明', body: '入口',
      evidence: [], author: design, createdAt: at, status: 'open', replies: [], decisions: [],
      attachments: [{ id: 'img', title: '截图', author: reader, at, size: 1, sha256: 'a'.repeat(64) }] } });
    const next = { ...version, version: 2 };
    Object.assign(run, { version: 2, id: 'current', upgradeId: 'new' });
    save({ version: next, run, frozen: 2, upgrade: { id: 'new', targetVersion: 2, status: 'active', startedBy: impl.id, startedAt: at } });
    const fields = { version: 2, milestone: milestones(next)[0].milestone, round: run.id };
    await post(design, '提议', 'plan', { ...fields, round: 'new' });
    await post(impl, '举证', 'proof', fields);
    review();
    await post(design, '复验', 'review', { ...fields, refs: [run.id] });
    const visit = { ...fields, path: '找回原话' };
    await expect(post(reader, '初读', 'visit', visit)).rejects.toMatchObject({ status: 403 });
    expect((await read('first'))[0].reading).toBeUndefined();
    await post({ ...reader, id: 'fresh' }, '初读', 'visit', visit);
    expect((await read('first'))[0].reading?.author.id).toBe('fresh');
  });

  it('拒绝验收任务的判定人和历史判定人作为独立读者', async () => {
    const tasks = { getTask: (taskId: string) => {
      expect(taskId).toBe('task-1');
      return { results: { item: { judgedBy: reader.id, events: [{ type: 'judge', by: 'previous' }],
        attempts: [{ submittedBy: 'contributor' }] } } };
    } } as unknown as AcceptanceTaskService;
    const { post, review, save, run } = setup(version, tasks);
    run.taskId = 'task-1';
    save({ run });
    await post(design, '提议', 'plan');
    await post(impl, '举证', 'proof');
    review();
    await post(design, '复验', 'joint');
    for (const id of [reader.id, 'previous', 'contributor']) {
      await expect(post({ ...reader, id }, '初读', 'visit', { path: '原话' })).rejects.toMatchObject({ status: 403 });
    }
    await post({ ...reader, id: 'independent' }, '初读', 'visit', { path: '原话' });
  });
  it.each(['历史发起人', '任务缺失', '其他异常'])('从旧轮次核对初读资格：%s', async scenario => {
    const fault = scenario === '任务缺失' ? new AcceptanceError(404, 'task_not_found', '验收任务不存在')
      : new AcceptanceError(503, 'acceptance_storage', '暂不可用');
    const tasks = { getTask: (taskId: string) => {
      expect(taskId).toBe('old-task');
      if (scenario !== '历史发起人') throw fault;
      return { startedBy: reader.id, results: {} };
    } } as unknown as AcceptanceTaskService;
    const { post, review } = setup(version, tasks, 'old-task');
    await post(design, '提议', 'plan');
    await post(impl, '举证', 'proof');
    review();
    await post(design, '复验', 'joint');
    const visit = post(reader, '初读', 'visit', { path: '原话' });
    if (scenario === '历史发起人') {
      await expect(visit).rejects.toMatchObject({ status: 403 });
      await post({ ...reader, id: 'independent' }, '初读', 'visit', { path: '原话' });
    } else if (scenario === '任务缺失') {
      await expect(visit).rejects.toMatchObject({ status: 409, code: 'design_conflict', message: expect.stringContaining('恢复') });
    } else await expect(visit).rejects.toBe(fault);
  });
  it('一次未评判的独立访问可以分目标描述，审查后不能再次作为新读者', async () => {
    const full = { ...version, goals: ['G', 'G2', 'G3'].map(id => ({ ...version.goals![0], id })) };
    const { post, review } = setup(full);
    const fields = milestones(full).map(({ id, milestone }) => ({ goal: id, topic: id, milestone, path: '原话' }));
    for (const { path, ...goal } of fields) {
      await post(design, '提议', 'start-' + goal.topic, goal);
      await post(impl, '举证', 'proof-' + goal.topic, goal);
    }
    review();
    for (const { path, ...goal } of fields) await post(design, '复验', 'review-' + goal.topic, goal);
    const first = await post(reader, '初读', 'visit', fields[0]);
    await post(reader, '初读', 'visit2', fields[1]);
    await expect(post(reader, '初读', 'duplicate', fields[0])).rejects.toThrow();
    await post(design, '盲读', 'judge', { topic: 'G', refs: [first.result.id],
      checks: Object.fromEntries(readingChecks.map(k => [k, true])) });
    await expect(post(reader, '初读', 'again', fields[2])).rejects.toThrow(/换一位/);
  });
  it('关联项保留实际失败，有条件通过仍需等其他里程碑完成再签收', async () => {
    const initial: DesignVersion = { ...version, goals: ['G', 'G2'].map(id => ({ ...version.goals![0], id })),
      acceptance: version.acceptance.map(rule => ({ ...rule, priority: 'normal' })) };
    const { post, review, run, read } = setup(initial);
    await post(design, '提议', 'plan', { itemIds: ['A'] });
    await post(impl, '举证', 'proof');
    run.cells = initial.acceptance.flatMap(rule => rule.slots.map(slot => ({
      itemId: rule.id, slot, status: 'failed' as const, actual: '已登记', debtId: 'debt',
      imageId: slot.split('-')[0], capturedBy: 'cds' as const, commit: run.commit, dataset: version.demoData!.sha256,
    })));
    run.verdict = 'conditional';
    review();
    await post(design, '复验', 'review');
    const visit = await post(reader, '初读', 'visit', { path: '原话' });
    expect((await read())[0].start.trace?.owner).toBe('审查');
    await post(design, '盲读', 'judge', { refs: [visit.result.id], checks: Object.fromEntries(readingChecks.map(k => [k, true])) });
    expect((await read())[0].start.trace).toMatchObject({ result: '有条件通过，未签收', owner: '负责人', items: [{ result: '未通过' }] });
    await post(design, '提议', 'other', { topic: 'other', goal: 'G2', milestone: milestones(initial)[1].milestone });
    expect((await read('first'))[0].start.trace).toMatchObject({ result: '待交图', owner: '实现' });
  });
  it('换轮后保留原话题的签收结论，新轮仍须独立举证', async () => {
    const { post, review, save, run, read, service } = setup();
    await post(design, '提议', 'plan');
    await post(impl, '举证', 'proof');
    review();
    await post(design, '复验', 'review');
    const first = await post(reader, '初读', 'visit', { path: '原话' });
    await post(design, '盲读', 'judge', { refs: [first.result.id], checks: Object.fromEntries(readingChecks.map(k => [k, true])) });
    save({ run: { ...run, signed: { by: 'approver', at, verdict: 'passed' } } });
    save({ run: { ...run, id: 'new' } });
    const result = await service.records(project, reader, id);
    expect(result.run?.id).toBe('new');
    expect(result.topics[0].stage).toBe('接手达标，已签收');
    expect((await read('first'))[0].stage).toBe('接手达标，已签收');
    await expect(service.command(project, reader, { type: 'acceptance.sign', requestId: 'sign', designId: id, runId: 'new' }))
      .rejects.toThrow(/里程碑/);
    save({ run: { ...run, version: 2 } });
    expect((await read('first'))[0].stage).toBe('待实现交图');
  });
  it('迟到回复不得跨实施借用同版验收结果，锁到具体运行的提议也不能跨轮', async () => {
    const { post, save, run, read } = setup();
    await post(design, '提议', 'one');
    await post(design, '提议', 'pinned', { topic: 'pin', round: 'run' });
    const other = { ...run, id: 'foreign', upgradeId: 'elsewhere' };
    save({ run: other });
    save({ run: { ...run, id: 'new' } });
    await expect(post(impl, '回复', 'bad', { round: other.id, itemIds: ['A'] })).rejects.toThrow(/原事件/);
    await expect(post(impl, '回复', 'wrong', { round: 'new', topic: 'pin' })).rejects.toThrow(/原事件/);
    await post(impl, '回复', 'ok', { round: 'run', topic: 'pin' });
    await post(impl, '回复', 'late', { round: 'new', itemIds: ['A'] });
    const [topic] = await read('first');
    const { trace, ...reply } = topic.latest;
    expect(trace?.runId).toBe('new');
    const [row] = attachRecordTraces({ id, projectId: project, versions: [version], comments: [], runs: [other] },
      [{ ...topic, latest: { ...reply, round: other.id } }]);
    expect(row.latest.trace).toBeUndefined();
  });
  it('未绑定验收项的旧方案换轮后仍标示撤下和原目标', async () => {
    const initial = { ...version, goals: ['G', 'G2'].map(id => ({ ...version.goals![0], id })) };
    const { post, read, save, run } = setup(initial);
    await post(design, '提议', 'old', { round: 'run' });
    save({ run: { ...run, id: 'new' } });
    await post(design, '提议', 'move', { goal: 'G2', topic: 'second', parents: ['first'],
      milestone: milestones(initial)[1].milestone, change: { from: 'first', reason: '换了入口', type: '作废' } });
    const [old] = await read('first');
    expect(old.stage).toBe('原提议已作废');
    expect(old.start.trace).toMatchObject({ retired: true, items: [], historical: true, owner: '无' });
    expect(old.start.trace?.next).toContain('原目标「独立接手」仍按本版要求独立验收');
  });
  it('跨目标替换仅撤下旧方案，锁定目标仍由 CDS 控制验收', async () => {
    const initial = { ...version, goals: ['G', 'G2'].map(id => ({ ...version.goals![0], id })) };
    const { post, read, service } = setup(initial);
    await post(design, '提议', 'old', { itemIds: ['A'] });
    await post(design, '提议', 'move', { goal: 'G2', topic: 'second', parents: ['first'],
      milestone: milestones(initial)[1].milestone, change: { from: 'first', reason: '改用新入口', type: '替换' } });
    const [old] = await read('first');
    expect(old.stage).toBe('原提议已替换');
    expect(old.start.trace?.next).toContain('原目标「独立接手」仍按本版要求独立验收');
    await expect(service.command(project, reader, { type: 'acceptance.sign', requestId: 'lock', designId: id, runId: 'run' }))
      .rejects.toThrow(/里程碑/);
  });
  it('锁定里程碑后跳过举证、换轮和同目标另起话题均不能绕过签收', async () => {
    const { post, service, save, run } = setup();
    await post(design, '提议', 'one');
    const sign = (runId: string) => service.command(project, reader, { type: 'acceptance.sign', requestId: 'sign-' + runId, designId: id, runId });
    await expect(sign('run')).rejects.toThrow(/里程碑/);
    await post(impl, '举证', 'proof');
    await post(design, '提议', 'alt', { topic: 'other' });
    await expect(post(impl, '举证', 'again', { topic: 'other' })).rejects.toThrow();
    save({ run: { ...run, id: 'new' } });
    await expect(sign('new')).rejects.toThrow(/里程碑/);
  });
  it('一万条历史后只重建回复事件及其直接关联', () => {
    const start: RecordFact = { id: 'start', topic: 'one', parents: [], author: design, lead: '原话', refs: [], goal: 'G', milestone,
      round: 'run', kind: '提议', at, version: 1 };
    let index: RecordIndex = appendRecord(undefined, start);
    index = appendRecord(index, { ...start, id: 'next', topic: 'two', parents: ['one'] });
    const first = index.get('one');
    for (let n = 0; n < 10000; n++) index = appendRecord(index, { ...start, id: String(n), topic: 'two', parents: [], kind: '回复' });
    expect(index.get('one')).toBe(first);
    expect(readTopics(index, 'two')[0].facts).toHaveLength(10001);
    expect(readTopics(index, undefined, true)[0].facts).toBeUndefined();
  });
});

it('公开预览仅演示导航决策，保留迟到原话和整组判据，不生成验收结论或写入接口', async () => {
  let enabled = false;
  const server = express().use(createPreviewWorkspaceDemoRouter(() => enabled)).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('未取得测试端口');
    const path = 'http://127.0.0.1:' + address.port + '/projects/preview-demo/design?designId=DSN-preview-navigation&version=1';
    expect((await fetch(path)).status).toBe(404);
    enabled = true;
    expect((await fetch(path, { method: 'POST' })).status).toBe(404);
    expect((await fetch(path.replace('navigation', 'other'))).status).toBe(404);
    const result = await (await fetch(path)).json() as DesignWorkspace;
    expect(result.permissions).toMatchObject({ write: false, review: false, sign: false });
    const [draft] = result.designs;
    const [root, , change] = draft.recordTopics!;
    expect(root.next).toHaveLength(2);
    expect(change.start.change?.before).toBe(root.start.lead);
    expect(root.latest.at > change.start.at).toBe(true);
    expect(root.start.milestone).toBe(milestones(draft.versions[0])[0].milestone);
    expect(draft.runs).toEqual([]);
    expect(root.latest.trace).toMatchObject({ owner: '实现', result: '待验收', progress: { stage: 'requested' },
      items: [{ id: 'A-02', result: '待验收', progress: { stage: 'requested' },
        slots: [{ slot: 'desktop-light', status: '未提供实现证据' }, { slot: 'phone-light', status: '未提供实现证据' }] }] });
    expect(root.latest.trace).not.toHaveProperty('runId');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it('成员设计库保留真实稿件，演示条目不入库，同名时仅保留真实稿件', async () => {
  const { store } = setup();
  const example = { ...navigationExample(), projectId: project };
  const service = new DesignWorkspaceService(store, { readOnlyExample: () => example });
  const library = await service.workspace(project, reader, { summary: true });
  expect(library.designs.map(row => row.id)).toEqual([id, example.id]);
  expect(library.designs[1].readOnlyDemo).toBe(true);
  expect(library.designs[1].recordTopics).toBeUndefined();
  expect(library.permissions.write).toBe(true);
  const real = await service.workspace(project, reader, { designId: id });
  expect(real.permissions.write).toBe(true);
  expect(real.designs[0].readOnlyDemo).toBeUndefined();
  expect((await service.workspace(project, design, { summary: true })).designs.map(row => row.id)).toEqual([id]);
  expect((await service.workspace(project, reader)).designs.map(row => row.id)).toEqual([id]);
  const collision = new DesignWorkspaceService(store, { readOnlyExample: () => ({ ...example, id }) });
  expect((await collision.workspace(project, reader, { summary: true })).designs).toHaveLength(1);
  expect(await collision.workspace(project, reader, { designId: id })).toEqual(real);
});
