import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentActivityMiddleware, describeAgentRequest } from '../../src/middleware/agent-activity.js';
import { createDesignWorkspaceRouter } from '../../src/routes/design-workspace.js';
import { resolveApiLabel } from '../../src/server.js';
import { MemoryAgentActivityStore } from '../../src/services/agent-activity-store.js';
import { DesignWorkspaceService, type DesignActor, type DesignWorkspaceCommit } from '../../src/services/design-workspace.js';
import { createCommitContainment } from '../../src/services/commit-containment.js';
import type { DesignShippingFacts } from '../../src/services/design-shipping.js';
import type { ProjectRevisionStore } from '../../src/services/project-revision-store.js';
import type { StateService } from '../../src/services/state.js';
import type { AgentKey } from '../../src/types.js';
import { versionedDesignFixture } from '../helpers/versioned-design-fixture.js';

const projectId = 'fixture-control', otherProject = 'fixture-control-other';
const minute = 60_000, hour = 60 * minute;
const person: DesignActor = { kind: 'human', id: 'owner', label: '项目成员', permissions: ['read', 'write', 'approve'], steward: true };
const keys = { design: { id: 'key-design', label: '设计智能体', designAccess: 'publish' }, impl: { id: 'key-impl', label: '实现智能体', designAccess: 'feedback' } } as unknown as Record<string, AgentKey>;
const agent = (side: string, extra: Partial<DesignActor>): DesignActor => ({ kind: 'agent', id: `project-key:${keys[side].id}`, label: keys[side].label, permissions: ['read'], ...extra });
const actors: Record<string, DesignActor> = { owner: person,
  design: agent('design', { permissions: ['read', 'write'], designRole: 'design-agent', gitPublishOnly: true }),
  collaboration: agent('impl', { label: '设计助手', projectCollaborator: true, permissions: ['read', 'write'], designRole: 'impl-agent' }),
  generic: { kind: 'agent', id: 'general', label: '实现智能体', permissions: ['read', 'write'] },
  impl: agent('impl', { feedback: true, designRole: 'impl-agent' }) };
const session = (name: string) => `${name}-session-0123456789`;

/** 与正式存储同一条规则：同一修订号只有一个赢家。 */
class MemoryRevisions implements ProjectRevisionStore<DesignWorkspaceCommit> {
  readonly commits: DesignWorkspaceCommit[] = [];
  async read(project: string, after: number) { return structuredClone(this.commits.filter(row => row.projectId === project && row.revision > after)); }
  async append(commit: DesignWorkspaceCommit) {
    if (this.commits.some(row => row.projectId === commit.projectId && row.revision === commit.revision)) return false;
    this.commits.push(structuredClone(commit)); return true;
  }
  async readAsset(project: string, revision: number, id: string) {
    return this.commits.find(row => row.projectId === project && row.revision === revision)?.assets?.find(row => row.id === id);
  }
}

describe('稿件控制权', () => {
  let revisions: MemoryRevisions, server: Server, api: string, design: string, now: number, activity: MemoryAgentActivityStore;
  let site: { installed?: { commit: string; url: string }; merged: DesignShippingFacts['pullRequests'] };

  beforeEach(async () => {
    revisions = new MemoryRevisions();
    now = Date.parse('2026-12-03T05:00:00.000Z');
    activity = new MemoryAgentActivityStore(() => new Date(now));
    site = { installed: { commit: 'c'.repeat(40), url: 'https://fixture.invalid' }, merged: new Map() };
    const service = new DesignWorkspaceService(revisions, { now: () => new Date(now), activity,
      resolvePreview: async () => ({ commit: 'd'.repeat(40), url: 'https://fixture.invalid' }),
      resolveInstalled: async () => site.installed, shipping: async () => ({ pullRequests: site.merged, installedAt: '2026-12-01T00:00:00.000Z' }),
      feedbackAssignees: async () => [{ id: 'owner', label: '项目成员', kind: 'person' },
        { id: actors.design.id, label: '设计智能体', kind: 'design-agent' }, { id: actors.impl.id, label: '实现智能体', kind: 'impl-agent' }] });
    const app = express();
    app.use('/api', (req, _res, next) => {
      const key = keys[req.get('x-fixture-user') ?? ''];
      if (key) Object.assign(req, { cdsProjectKey: { projectId, keyId: key.id } });
      next();
    });
    app.use('/api', createAgentActivityMiddleware({ getAgentKeys: () => Object.values(keys) } as unknown as StateService, activity, resolveApiLabel));
    app.use('/api', createDesignWorkspaceRouter({ service, resolveAccess: (req, project) => {
      const user = req.get('x-fixture-user') ?? '';
      return project === projectId || user === 'owner' ? actors[user] ?? null : null;
    } }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    api = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/projects`;
    const first = await publish();
    expect(first.status, first.body.message).toBe(201);
    design = first.body.result.designId;
  });
  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const reply = async (response: Response) => ({ status: response.status, body: await response.json() });
  const send = async (user: string, payload: object, name?: string) => reply(await fetch(`${api}/${projectId}/design/feedback`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-fixture-user': user, ...(name ? { 'x-cds-design-session': session(name) } : {}) },
    body: JSON.stringify({ requestId: randomUUID(), designId: design, ...payload }) }));
  const get = async (user: string, query = `?view=control&designId=${design}`, project = projectId) =>
    reply(await fetch(`${api}/${project}/design${query}`, { headers: { 'x-fixture-user': user } }));
  const status = async (user = 'design') => (await get(user)).body.items[0];

  async function publish(prior?: string, user = 'owner', name?: string) {
    const commit = (prior ? 'b' : 'a').repeat(40);
    const archive = versionedDesignFixture({ project: projectId, title: '改记录页', docs: ['docs/a.md'], ...(prior ? { id: prior } : {}),
      screens: [{ id: 'home', name: '首页', route: '#/home', viewport: 'desktop', themes: ['light'], impl: '/home/', entryReadySelector: 'h1' }],
      acceptance: [{ id: 'A-01', how: 'measure', screenId: 'home', rule: '首页打开', expected: '检查：标题可见。' }] }, 'spec',
    [{ name: 'dist/index.html', data: '<!doctype html><html><body><h1>x</h1></body></html>' }, { name: 'docs/a.md', data: '# a' }],
    prior ? { commit: 'a'.repeat(40), addedScreens: [], removedScreens: [], changedRules: [] } : undefined);
    const query = new URLSearchParams({ requestId: randomUUID(), sourceCommit: commit, sourceMode: 'private', sourcePath: 'design/a',
      ...(prior ? { intent: 'revise', designId: prior, expectedVersion: '1' } : { intent: 'create', designKey: 'fixture/a' }) });
    return reply(await fetch(`${api}/${projectId}/design/packages?${query}`, { method: 'POST',
      headers: { 'Content-Type': 'application/zip', 'x-fixture-user': user, ...(name ? { 'x-cds-design-session': session(name) } : {}) }, body: new Uint8Array(archive) }));
  }
  const give = async () => (await send('design', { type: 'control.give', toId: actors.impl.id, note: '按 V1 改记录页' }, 'd1')).body.result.id as string;
  const accept = (controlId: string | undefined, name = 'i1', expectMinutes = 120) =>
    send('impl', { type: 'control.accept', controlId, doing: '改记录页', expectMinutes }, name);

  it('旧修订中未绑定框架的空值按可选字段返回，已有框架和原始修订均保留', async () => {
    const system = { id: 'demo', name: '演示', framework: null, modules: [
      { id: 'draft', name: '初稿', framework: null }, { id: 'review', name: '复验', framework: 'FW-review' },
    ] };
    await revisions.append({ projectId, revision: revisions.commits.length + 1, system: JSON.parse(JSON.stringify(system)),
      request: { key: 'legacy', fingerprint: 'fixture', result: { type: 'scope.register' } } });
    for (const query of ['/intake', '']) {
      const { body } = await get('collaboration', query);
      expect(body.systems).toEqual([{ id: 'demo', name: '演示', modules: [
        { id: 'draft', name: '初稿' }, system.modules[1],
      ] }]);
    }
    expect(revisions.commits.at(-1)?.system).toStrictEqual(system);
  });

  it('同样可发布的工作区按实际角色接手，接入清单与控制权一致', async () => {
    for (const [user, kind, role] of [
      ['collaboration', 'impl-agent', '实现智能体'], ['design', 'design-agent', '设计智能体'],
      ['generic', 'agent', '待核对角色'], ['owner', 'person', '成员'],
    ]) {
      const intake = (await get(user, '/intake')).body;
      expect(intake.permissions.write).toBe(true);
      expect(intake.actor).toEqual({ kind, role });
      const receipt = (await get(user)).body.continuation;
      expect(receipt.actor).toMatchObject(intake.actor);
      expect(receipt.action).toBe('unassigned');
    }
    expect((await get('impl', '/intake')).body.permissions.write).toBe(false);
  });

  it('两种智能体都能按原稿版本回查档案，只读操作不改变接手人，缺版、错画面与跨项目失败', async () => {
    const path = '?view=archive&designId=' + design;
    expect((await get('impl')).body.continuation.archiveAvailable).toBe(true);
    for (const actor of ['impl', 'design']) {
      const index = await get(actor, path + '&version=1');
      expect(index.body).toMatchObject({ projectId, designId: design, version: 1, latestVersion: 1,
        screens: [{ id: 'home', bound: true, status: '待核对' }], readOnly: true, signed: false });
      expect(index.body).not.toHaveProperty('screen');
      expect(index.body).not.toHaveProperty('runs');
      const detail = await get(actor, path + '&version=1&screenId=home');
      expect(detail.body.screen.checks[0]).toMatchObject({ id: 'A-01', text: '首页打开' });
    }
    for (const query of ['', '&version=-1', '&version=1&screenId=wrong', '&version=2']) {
      expect((await get('impl', path + query)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await get('design', path + '&version=1', 'other')).status).toBeGreaterThanOrEqual(400);
    expect((await get('impl')).body.continuation.action).toBe('unassigned');
  });

  it('接手人目录只标记本项目真实写入动静，智能体可以交给真人', async () => {
    const writeAt = new Date(now).toISOString();
    const author = { id: actors.impl.id, label: '实现智能体', kind: 'impl-agent' as const };
    activity.record({ projectId, keyId: keys.impl.id, actor: author, kind: 'write', ok: true, text: '回复了反馈' });
    now += hour;
    activity.record({ projectId, keyId: keys.impl.id, actor: author, kind: 'read', ok: true, text: '查看稿件' });
    const otherUser = { id: actors.design.id, label: '设计智能体', kind: 'design-agent' as const };
    const fromAgent = await get('design', '?view=assignees');
    expect(fromAgent.status).toBe(200);
    expect(fromAgent.body.items).toEqual([
      { id: 'owner', label: '项目成员', kind: 'person' },
      { ...author, activeAt: writeAt },
    ]);
    activity.record({ projectId: otherProject, keyId: keys.design.id, actor: otherUser, kind: 'beat', ok: true, text: '报到' });
    const fromMember = await get('owner', '?view=assignees');
    expect(fromMember.body.items).toContainEqual(otherUser);
    expect(fromMember.body.items.find((item: { id: string }) => item.id === author.id).activeAt).toBe(writeAt);
    const handoff = await send('design', { type: 'control.give', toId: person.id, note: '由项目成员核对' }, 'assignee');
    expect(handoff.status).toBe(201);
    expect(await status('owner')).toMatchObject({ state: 'waiting', mine: true, control: { holder: { id: person.id, kind: 'person' } } });
  });

  it('没收到之前一直写等对方收到；收到后对方马上看得到在做什么、预计多久', async () => {
    expect(await status()).toMatchObject({ state: 'idle', text: '现在没人在做' });
    const id = await give();
    expect((await get('impl')).body.continuation).toMatchObject({ action: 'receive', designId: design,
      actor: { kind: 'impl-agent', role: '实现智能体' }, holder: { id: actors.impl.id }, controlId: id });
    expect((await get('design')).body.continuation).toMatchObject({ action: 'wait',
      actor: { kind: 'design-agent', role: '设计智能体' }, controlId: id });
    expect((await get('owner')).body.continuation.action).toBe('wait');
    expect((await get('owner', '?view=control')).body).not.toHaveProperty('continuation');
    now += 30 * minute;
    expect(await status('impl')).toMatchObject({ state: 'waiting', mine: true, needsAttention: false, text: '等 实现智能体 收到。已等 30 分钟' });
    // 设计库列表的卡片要写「等你收到」，同样带状态和是不是在自己手上。
    const card = async (user: string) => (await get(user, '?view=summary')).body.designs[0].control;
    expect(await card('impl')).toMatchObject({ state: 'waiting', mine: true });
    expect(await card('design')).toMatchObject({ state: 'waiting', mine: false });
    now += 3.5 * hour;
    expect((await status()).needsAttention).toBe(true);
    expect((await accept(id)).status).toBe(201);
    now += 20 * minute;
    const row = await status();
    expect(row).toMatchObject({ state: 'working', mine: false, text: '实现智能体正在做：改记录页。已 20 分钟，预计 2 小时' });
    expect(row.control.holder).toEqual({ id: actors.impl.id, label: '实现智能体', kind: 'impl-agent' });
    // 完整稿件也带同一份状态，供页面显示；会话摘要不外露。
    const page = (await get('owner', `?designId=${design}`)).body.designs[0];
    expect(page.control.text).toBe(row.text);
    expect(JSON.stringify([row, page])).not.toContain('session');
  });

  it('实现方中断后变成可能停了；只读轮询不算动静，报到才算', async () => {
    await accept(await give());
    now += 2 * hour + minute;
    expect(await status()).toMatchObject({ state: 'stalled', needsAttention: true });
    for (let index = 0; index < 10; index++) await get('impl');
    expect((await status()).state).toBe('stalled');
    const id = (await status()).control.id;
    const before = revisions.commits.length;
    expect((await send('impl', { type: 'control.beat', controlId: id }, 'i1')).status).toBe(201);
    expect(revisions.commits).toHaveLength(before);
    expect((await status()).state).toBe('working');
    now += 44 * minute;
    expect((await status()).state).toBe('working');
    now += 2 * minute;
    expect((await status()).state).toBe('stalled');
  });

  it('释放后是没有交接，只读十次合并成一条，状态不变', async () => {
    const id = await give();
    await accept(id);
    expect((await send('impl', { type: 'control.finish', controlId: id, note: '记录页改完' }, 'i1')).status).toBe(201);
    for (let index = 0; index < 10; index++) await get('impl');
    expect(await status()).toMatchObject({ state: 'idle', needsAttention: false });
    const { agents } = (await get('design')).body;
    expect(agents.find((item: { actor: { id: string } }) => item.actor.id === actors.impl.id).last.text).toBe('做完了这一手');
    const reads = (await activity.recent(projectId, keys.impl.id, 50)).filter(row => row.kind === 'read');
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({ text: '查看了控制权', object: design, count: 10 });
  });

  it('一份稿件只有一个人拿着：重复收到、别的会话、旧编号都不能写', async () => {
    const id = await give();
    const results = await Promise.all([accept(id, 'i1'), accept(id, 'i2')]);
    expect(results.map(row => row.status).sort()).toEqual([201, 409]);
    const winner = results[0].status === 201 ? 'i1' : 'i2', loser = winner === 'i1' ? 'i2' : 'i1';
    const wrong = await send('impl', { type: 'control.beat', controlId: id }, loser);
    expect(wrong).toMatchObject({ status: 409, body: { error: 'design_control_lost' } });
    expect(wrong.body.message).toContain('另一个会话');
    expect((await send('impl', { type: 'control.beat', controlId: id }, winner)).status).toBe(201);
    const blocked = await publish(design, 'design', 'd1');
    expect(blocked).toMatchObject({ status: 409, body: { error: 'design_control_held' } });
    expect(blocked.body.message).toContain('控制权在 实现智能体 手上');
    // 写反馈和读取不受影响，真人也不受影响。
    expect((await send('design', { type: 'feedback.create', version: 1, category: 'gap', title: '提醒', body: '看一下间距' })).status).toBe(201);
    const human = await publish(design);
    expect(human.status, human.body.message).toBe(201);
  });

  it('还没点收到不能写，交回后换对方写', async () => {
    const toDesign = async () => { const id = await give(); await accept(id);
      return (await send('impl', { type: 'control.give', controlId: id, toId: actors.design.id, note: '请复验' }, 'i1')).body.result.id as string; };
    const id = await toDesign();
    const early = await publish(design, 'design', 'd1');
    expect(early.body.message).toContain('先点「收到，开始做」');
    expect((await send('design', { type: 'control.accept', controlId: id, doing: '复验', expectMinutes: 30 }, 'd1')).status).toBe(201);
    expect((await publish(design, 'design', 'd1')).status).toBe(201);
  });

  it('交出的智能体不能打断正在做的，项目成员可以；被收回的一方下一次写入会被明确拦下', async () => {
    const id = await give();
    await accept(id);
    expect(await send('design', { type: 'control.reclaim', controlId: id, note: '改方案' }, 'd1')).toMatchObject({ status: 403 });
    expect((await send('owner', { type: 'control.reclaim', controlId: id, toId: actors.design.id, note: '改方案' })).status).toBe(201);
    const late = await send('impl', { type: 'control.finish', controlId: id, note: '做完了' }, 'i1');
    expect(late).toMatchObject({ status: 409, body: { error: 'design_control_lost' } });
    expect(late.body.message).toBe('项目成员已经收回你的控制权，请停下，不要接着写。现在在 设计智能体 手上');
    const note = await send('impl', { type: 'feedback.create', version: 1, category: 'gap', title: '现状', body: '做到一半' }, 'i1');
    expect(note).toMatchObject({ status: 201, body: { notice: '项目成员已经收回你的控制权。反馈已提交，稿件不能接着写' } });
    expect((await accept(undefined)).status).toBe(409);
    expect((await status()).events.map((row: { kind: string }) => row.kind)).toEqual(['give', 'accept', 'reclaim', 'give']);
  });

  it('停了之后交出的智能体可以收回；同一身份的新会话也可以重新收到，旧会话不能再写', async () => {
    const id = await give();
    await accept(id);
    now += 3 * hour;
    const again = await accept(id, 'i2');
    expect(again.status).toBe(201);
    expect(again.body.result.id).not.toBe(id);
    expect((await send('impl', { type: 'control.beat', controlId: id }, 'i1')).status).toBe(409);
    now += 3 * hour;
    expect((await send('design', { type: 'control.reclaim', controlId: again.body.result.id, note: '停了太久' }, 'd1')).status).toBe(201);
    // 不指定接手人就先回到自己手上，要做的事不变。
    expect(await status('design')).toMatchObject({ state: 'waiting', mine: true, control: { note: '按 V1 改记录页', holder: { id: actors.design.id } } });
  });

  it('收到不用再填：沿用对方交代的事和默认时间；不够可以再要一小时；不该自己做的能直接转手', async () => {
    const id = await give();
    expect((await send('impl', { type: 'control.accept', controlId: id }, 'i1')).status).toBe(201);
    expect((await status()).control.accepted).toMatchObject({ doing: '按 V1 改记录页', expectMinutes: 120 });
    now += 3 * hour;
    expect((await status()).state).toBe('stalled');
    expect((await send('impl', { type: 'control.extend', controlId: id }, 'i1')).status).toBe(201);
    expect(Date.parse((await status()).dueAt) - now).toBe(hour);
    const back = (await send('impl', { type: 'control.give', controlId: id, toId: 'owner', note: '请定方案' }, 'i1')).body.result.id;
    const passed = await send('owner', { type: 'control.give', controlId: back, toId: actors.design.id, note: '这个该设计定' });
    expect(passed.status).toBe(201);
    expect(await status('design')).toMatchObject({ state: 'waiting', mine: true });
    // 不是交出去的人，也不是项目负责人，不能收回。
    const control = (await status()).control.id;
    expect((await send('impl', { type: 'control.reclaim', controlId: control, note: '抢回来' }, 'i1')).status).toBe(403);
    expect((await send('design', { type: 'control.accept', controlId: control }, 'd1')).status).toBe(201);
    expect((await send('design', { type: 'control.finish', controlId: control }, 'd1')).status).toBe(201);
    const page = (await get('owner', `?designId=${design}`)).body.designs[0];
    expect(page.activity[0]).toMatchObject({ text: '做完了这一手', write: true, times: 1, by: { id: actors.design.id } });
  });

  it('合并和上线分开算：没包含就写主站现在是哪一版，查不到主站不下结论', async () => {
    expect((await publish(design)).status).toBe(201);
    const command = async (payload: object) => reply(await fetch(`${api}/${projectId}/design/commands`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-fixture-user': 'owner' }, body: JSON.stringify({ requestId: randomUUID(), designId: design, ...payload }) }));
    const shipping = async () => (await get('owner', `?designId=${design}`)).body.designs[0].shipping;
    expect(await shipping()).toEqual({ acceptance: 'none', mergeState: 'open', live: { done: false, at: '2026-12-01T00:00:00.000Z' } });
    const frozen = await command({ type: 'design.freeze', version: 2, reason: '定这一版' });
    expect(frozen.status, frozen.body.message).toBe(201);
    expect((await command({ type: 'design.link', pullRequest: 7 })).status).toBe(201);
    // 没收到合并通知、GitHub 也没查到：合并和上线都不下结论。
    expect(await shipping()).toEqual({ version: 2, pullRequest: 7, acceptance: 'none', mergeState: 'unknown' });
    site.merged.set(7, { state: 'open' });
    expect(await shipping()).toEqual({ version: 2, pullRequest: 7, acceptance: 'none', mergeState: 'open', live: { done: false, at: '2026-12-01T00:00:00.000Z' } });
    site.merged.set(7, { state: 'merged', mergedAt: '2026-12-02T00:00:00.000Z', included: false });
    expect(await shipping()).toMatchObject({ merged: { at: '2026-12-02T00:00:00.000Z' }, live: { done: false } });
    site.merged.set(7, { state: 'merged', mergedAt: '2026-12-02T00:00:00.000Z' });
    expect(await shipping()).not.toHaveProperty('live');
    site.merged.set(7, { state: 'merged', mergedAt: '2026-12-02T00:00:00.000Z', included: true });
    expect((await shipping()).live).toEqual({ done: true, version: 2, at: '2026-12-01T00:00:00.000Z' });
    site.installed = undefined;
    site.merged.set(7, { state: 'merged', mergedAt: '2026-12-02T00:00:00.000Z',
      deployments: [{ app: 'cds', label: 'CDS', state: 'unknown' }] });
    expect(await shipping()).not.toHaveProperty('live');
  });

  it('主站没有那个合并提交，就是还没上线；浅克隆按时间判断，仍比不出来就不下结论', async () => {
    const a = 'a'.repeat(40), b = 'b'.repeat(40);
    const answer = (shallow: string, deployedAt = '2026-12-03T00:00:00Z') => createCommitContainment({ exec: async (command: string) => command.includes('merge-base') ? { exitCode: 128, stdout: '', stderr: '' }
      : command.includes('show -s') ? { exitCode: 0, stdout: deployedAt, stderr: '' } : command.includes('shallow') ? { exitCode: 0, stdout: shallow, stderr: '' } : command.endsWith(b) ? { exitCode: 0, stdout: 'commit', stderr: '' } : { exitCode: 128, stdout: '', stderr: '' } }, '.')(a, b, '2026-12-02T00:00:00Z');
    expect(await answer('false')).toBe(false);
    expect(await answer('true')).toBeUndefined();
    expect(await answer('true', '2026-12-01T00:00:00Z')).toBe(false);
  });

  it('别的项目的 Key 查不到，也改不了', async () => {
    await give();
    expect((await get('design', `?view=control&designId=${design}`, otherProject)).status).toBe(404);
    expect((await get('owner', `?view=control&designId=${design}`, otherProject)).status).toBe(404);
  });

  it('记录里没有正文、密钥和查询参数', async () => {
    const secret = 'cdsp_fixture_SECRETSECRET', body = '这段正文不能进记录';
    await send('impl', { type: 'feedback.create', version: 1, category: 'gap', title: secret, body }, 'i1');
    await get('impl', `?view=control&token=${secret}`);
    const text = JSON.stringify(await activity.recent(projectId, keys.impl.id, 50));
    expect(text).toContain('提交了反馈');
    for (const value of [secret, body, 'token', session('i1')]) expect(text).not.toContain(value);
    expect(describeAgentRequest('POST', '/api/branches/main/deploy', {}, { env: secret }, resolveApiLabel)).toMatchObject({ kind: 'write', object: 'main' });
    expect(describeAgentRequest('POST', `/api/unknown/${secret}`, {}, {}, resolveApiLabel)).toEqual({ kind: 'write', text: '调用了接口' });
    expect(describeAgentRequest('POST', `/api/projects/p/design/feedback`, {}, { type: 'constructor', designId: secret + '/x' }, resolveApiLabel)).toEqual({ kind: 'write', text: '修改了稿件' });
  });
});
