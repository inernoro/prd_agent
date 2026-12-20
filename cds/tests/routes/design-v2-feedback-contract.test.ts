import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDesignWorkspaceRouter } from '../../src/routes/design-workspace.js';
import { DesignWorkspaceService, type DesignActor, type DesignWorkspaceCommit } from '../../src/services/design-workspace.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';
import { coeditsByRegion, feedbackHandover, feedbackTurnActions } from '../../src/shared/design-feedback.js';
import { designViewports, type DesignFeedback, type DesignWorkspace } from '../../src/shared/design-workspace.js';
import { buildZip, crc32 } from '../../src/utils/zip.js';
import { versionedDesignFixture } from '../helpers/versioned-design-fixture.js';

const projectId = 'fixture-v2-feedback';
const otherProject = 'fixture-v2-feedback-other';
const initialFile = 'docs/fixture-baseline.md';
const revisedFile = 'docs/fixture-revision.md';
const siblingFile = 'docs/fixture-sibling.md';
const textLimit = 48 * 1024;
const imageLimit = 1.5 * 1024 * 1024;
const hour = 60 * 60 * 1000;
const programCommit = 'd'.repeat(40);
const programUrl = 'https://fixture.invalid';
const actors = new Map<string, DesignActor>([
  ['publisher', { kind: 'human', id: 'publisher', label: 'Fixture publisher', permissions: ['read', 'write', 'approve'] }],
  ['implementer', { kind: 'agent', id: 'implementer', label: 'Fixture implementer', permissions: ['read'], feedback: true, designRole: 'impl-agent' }],
  ['confirmer', { kind: 'human', id: 'confirmer', label: 'Fixture confirmer', permissions: ['read', 'write', 'approve'] }],
  ['alternate', { kind: 'human', id: 'alternate', label: 'Fixture alternate', permissions: ['read', 'write', 'approve'] }],
  ['reader', { kind: 'agent', id: 'reader', label: 'Fixture read-only actor', permissions: ['read'] }],
]);

function chunk(name: string, data: Buffer) {
  const bytes = Buffer.alloc(12 + data.length);
  bytes.writeUInt32BE(data.length, 0);
  bytes.write(name, 4, 'ascii');
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, 8 + data.length)), 8 + data.length);
  return bytes;
}

function screenshotPng(options: { uncompressed?: boolean; textBytes?: number; viewport?: 'desktop' | 'phone' } = {}) {
  const { width, height } = designViewports[options.viewport ?? 'phone'];
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const pixels = deflateSync(Buffer.alloc((width * 3 + 1) * height), { level: options.uncompressed ? 0 : 6 });
  const text = options.textBytes ? [chunk('tEXt', Buffer.concat([
    Buffer.from('Description\0'), Buffer.alloc(options.textBytes, 0x61),
  ]))] : [];
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), ...text,
    chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const dataUrl = (bytes: Buffer) => `data:image/png;base64,${bytes.toString('base64')}`;

describe('CDS V2 feedback contract', () => {
  let directory: string;
  let store: FileProjectRevisionStore<DesignWorkspaceCommit>;
  let server: Server;
  let api: string;
  let feedbackTime: number | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'cds-design-v2-feedback-'));
    store = new FileProjectRevisionStore(directory);
    feedbackTime = undefined;
    const service = new DesignWorkspaceService(store, {
      now: () => new Date(feedbackTime ?? Date.now()),
      resolveInstalled: async project => project === projectId ? { commit: programCommit, url: programUrl } : undefined,
      feedbackAssignees: async project => project === projectId ? [
        { id: 'publisher', label: 'Fixture publisher', kind: 'person' },
        { id: 'implementer', label: 'Fixture implementer', kind: 'impl-agent' },
        { id: 'confirmer', label: 'Fixture confirmer', kind: 'person' },
        { id: 'alternate', label: 'Fixture alternate', kind: 'person' },
      ] : [],
    });
    const app = express();
    app.use('/api', createDesignWorkspaceRouter({ service, resolveAccess: (request, project) =>
      project === projectId || project === otherProject ? actors.get(request.get('x-fixture-user') ?? '') ?? null : null,
    }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture server');
    api = `http://127.0.0.1:${address.port}/api/projects`;
  });

  afterEach(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  const endpoint = (project: string, suffix?: string) => `${api}/${project}/design${suffix ?? ''}`;

  function read(suffix = '', actor = 'reader', project = projectId) {
    return fetch(endpoint(project, suffix), { headers: { 'x-fixture-user': actor } });
  }

  function send(suffix: string, payload: object | string, actor = 'implementer', project = projectId) {
    return fetch(endpoint(project, suffix), {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-fixture-user': actor },
      body: typeof payload === 'string' ? payload : JSON.stringify({ requestId: randomUUID(), ...payload }),
    });
  }

  async function publish(filePath: string, options: { prior?: string; sibling?: boolean; data?: Buffer } = {}) {
    const screen = options.prior
      ? { id: 'revised-phone', name: 'Fixture phone', route: '#/revised', viewport: 'phone', themes: ['dark'], impl: '/revised/' }
      : { id: 'initial-desktop', name: 'Fixture desktop', route: '#/initial', viewport: 'desktop', themes: ['light'], impl: '/initial/' };
    const manifest = { project: projectId, title: 'Fixture feedback draft',
      screens: [{ ...screen, entryReadySelector: 'h1' }], docs: [filePath],
      acceptance: [{ id: 'A-01', how: 'measure', screenId: screen.id, rule: 'The feedback example opens', expected: '检查：标题可见。' }],
      ...(options.prior ? { id: options.prior } : {}) };
    const previous = options.prior ? { commit: 'a'.repeat(40), addedScreens: ['revised-phone'], removedScreens: ['initial-desktop'],
      changedRules: ['A-01'] } : undefined;
    const archive = versionedDesignFixture(manifest, 'Compare revision evidence.', [
      { name: 'dist/index.html', data: '<!doctype html><html><body><h1>Fixture feedback</h1></body></html>' },
      { name: filePath, data: options.data ?? '# Fixture delivery file\nOnly this exact revision contains the file.' },
    ], previous);
    const query = new URLSearchParams({ requestId: randomUUID(), sourceCommit: (options.prior ? 'b' : 'a').repeat(40),
      sourceMode: 'private', sourcePath: options.sibling ? 'design/fixture-sibling' : 'design/fixture-feedback',
      ...(options.prior ? { intent: 'revise', designId: options.prior, expectedVersion: '1' }
        : { intent: 'create', designKey: options.sibling ? 'fixture/sibling' : 'fixture/feedback' }),
    });
    const response = await fetch(endpoint(projectId, `/packages?${query}`), {
      method: 'POST', headers: { 'Content-Type': 'application/zip', 'x-fixture-user': 'publisher' },
      body: new Uint8Array(archive),
    });
    const body = await response.json();
    expect(response.status, body.message).toBe(201);
    return body.result.designId as string;
  }

  function report(designId: string) {
    return { type: 'feedback.create', designId, version: 1, screenId: 'initial-desktop', category: 'implementation',
      title: 'Fixture feedback', body: 'Check the archived design revision.' };
  }

  function handoverReport(designId: string) {
    return { ...report(designId), handlerId: 'implementer', body: '## 诉求\n\n核对交付记录。\n\n## 怎么算解决\n\n能打开对应反馈。' };
  }

  async function deliveryFiles(designId: string, version: number) {
    const response = await read(`?designId=${designId}&version=${version}`);
    expect(response.status).toBe(200);
    const { designs } = await response.json() as DesignWorkspace;
    return designs[0].versions.find(row => row.version === version)!.delivery!.files;
  }

  it('A-76 persists the holder, makes repeated transitions idempotent, and requires CDS screenshot proof', async () => {
    const designId = await publish(initialFile);
    const create = handoverReport(designId);
    expect((await send('/feedback', { ...create, handlerId: 'reader' }, 'publisher')).status).toBe(400);
    const opened = await send('/feedback', create, 'publisher');
    expect(opened.status).toBe(201);
    const { result: { id: feedbackId } } = await opened.json();
    const stage = { type: 'feedback.stage', designId, feedbackId, action: 'take', expectedStage: 'raised',
      body: '我会核对交付记录。', requestId: 'fixture-take-once' };
    expect((await send('/feedback', stage, 'publisher')).status).toBe(403);
    expect((await send('/feedback', stage)).status).toBe(201);
    expect((await send('/feedback', stage)).status).toBe(200);
    expect((await send('/feedback', { ...stage, requestId: randomUUID() })).status).toBe(409);

    const submit = { ...stage, requestId: randomUUID(), action: 'deliver', expectedStage: 'working',
      body: '已经核对记录，请确认。' };
    expect((await send('/feedback', submit)).status).toBe(400);
    const image = dataUrl(screenshotPng());
    expect((await send('/feedback/attachments', { type: 'feedback.attach', designId, feedbackId, title: '普通附图', image })).status).toBe(201);
    expect((await send('/feedback', submit)).status).toBe(400);
    expect((await send('/feedback', { type: 'feedback.resolve', designId, feedbackId, decision: 'close', body: '提前关闭' }, 'publisher')).status).toBe(409);

    const reopened = new DesignWorkspaceService(new FileProjectRevisionStore(directory));
    const thread = (await reopened.workspace(projectId, actors.get('publisher')!)).designs[0].feedback?.[0];
    expect(thread).toMatchObject({ stage: 'working', status: 'open', handler: { id: 'implementer', kind: 'impl-agent' },
      transitions: [{ action: 'take', author: { id: 'implementer', kind: 'impl-agent' } }] });
    const inbox = await read('?view=inbox', 'implementer');
    expect(inbox.status).toBe(200);
    expect(await inbox.json()).toMatchObject({ projectId, items: [{ designId, feedbackId, stage: 'working' }] });
    expect(await (await read('?view=inbox', 'publisher')).json()).toMatchObject({ projectId, items: [] });
    expect(await (await read('?view=inbox', 'implementer', otherProject)).json()).toMatchObject({ projectId: otherProject, items: [] });
  });

  async function threadFor(designId: string, feedbackId: string, actor = 'reader') {
    const response = await read(`?designId=${designId}&version=1`, actor);
    expect(response.status).toBe(200);
    const workspace = await response.json() as DesignWorkspace;
    const thread = workspace.designs[0].feedback?.find(item => item.id === feedbackId);
    expect(thread).toBeDefined();
    return thread!;
  }

  async function postWithReplay(post: () => Promise<Response>) {
    const responses = await Promise.all([post(), post()]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 201]);
    const first = await responses.find(response => response.status === 201)!.json();
    const replay = await responses.find(response => response.status === 200)!.json();
    expect(first.reused).toBe(false);
    expect(replay).toEqual({ ...first, reused: true });
  }

  it('V37 A-76 补分配保留旧反馈，仅在到期后实际转交一次给提出反馈的真人', async () => {
    const designId = await publish(initialFile);
    const feedbackId = 'FDB-legacy-turn';
    const oldAt = '2026-11-12T03:00:00.000Z';
    const prior: DesignFeedback = {
      id: feedbackId, version: 1, screenId: 'initial-desktop', category: 'implementation', status: 'responded', stage: 'review',
      stageAt: oldAt, createdAt: oldAt, title: '旧交付问题', body: '核对交接记录里的原文。',
      author: { id: 'publisher', label: 'Fixture publisher', kind: 'person' },
      evidence: ['旧版已保存的复验说明'], replies: [{ body: '已检查当时的执行结果。', at: oldAt,
        author: { id: 'implementer', label: 'Fixture implementer', kind: 'impl-agent' } }],
      decisions: [],
      transitions: [{ action: 'deliver', body: '旧版已经交付。', author: { id: 'implementer', label: 'Fixture implementer', kind: 'impl-agent' },
        at: oldAt, proof: { runId: 'RUN-historical', screenId: 'initial-desktop', slot: 'desktop-light',
          imageId: 'historical-picture', commit: 'a'.repeat(40) } }],
    };
    expect(await store.append({ projectId, revision: 2,
      request: { key: 'historical-feedback', fingerprint: 'historical-feedback', result: { type: 'fixture' } },
      design: { id: designId, feedback: prior },
    })).toBe(true);
    const assignedAt = Date.parse('2026-12-02T10:00:00Z');
    feedbackTime = assignedAt;
    const base = { designId, feedbackId };
    const before = await threadFor(designId, feedbackId);
    expect(before).toEqual(prior);
    expect(before.turn).toBeUndefined();
    const assign = { ...base, type: 'turn.assign', handlerId: 'implementer', body: '补上处理人和确认人。', requestId: 'v37-assign-once' };
    expect((await send('/feedback', assign, 'confirmer')).status).toBe(403);
    expect((await send('/feedback', { ...base, type: 'turn.start', turn: 1, body: '我会核对反馈。' })).status).toBe(409);
    expect(await threadFor(designId, feedbackId)).toEqual(before);

    await postWithReplay(() => send('/feedback', assign, 'publisher'));
    const assigned = await threadFor(designId, feedbackId);
    expect(assigned).toMatchObject({
      title: prior.title, body: prior.body, replies: prior.replies, evidence: prior.evidence, decisions: prior.decisions,
      confirmer: prior.author, handler: { id: 'implementer', kind: 'impl-agent' },
      stage: 'raised', turn: { no: 1, seat: 'handler', round: 0, at: new Date(assignedAt).toISOString() },
    });
    expect(assigned.turn?.start).toBeUndefined();
    expect(assigned.transitions?.slice(0, -1)).toEqual(prior.transitions);
    expect(assigned.transitions?.map(row => row.action)).toEqual(['deliver', 'assign']);
    expect((await send('/feedback', { ...assign, body: '不同的分配说明。' }, 'publisher')).status).toBe(409);

    feedbackTime = assignedAt + hour;
    const start = { ...base, type: 'turn.start', turn: 1, body: '我会继续核对反馈。', requestId: 'v37-resume-once' };
    expect((await send('/feedback', start, 'publisher')).status).toBe(403);
    expect((await send('/feedback', start, 'reader')).status).toBe(403);
    await postWithReplay(() => send('/feedback', start));
    expect((await send('/feedback', { ...start, requestId: 'v37-second-start' })).status).toBe(409);
    expect((await threadFor(designId, feedbackId)).transitions?.map(row => row.action)).toEqual(['deliver', 'assign', 'take']);

    const due = assignedAt + 4 * hour;
    feedbackTime = due - 1;
    expect(await (await read('?view=inbox', 'implementer')).json()).toMatchObject({ items: [
      { feedbackId, turn: 1, overdue: false, dueAt: new Date(due).toISOString() },
    ] });
    feedbackTime = due;
    const [rolled, inbox] = await Promise.all([
      threadFor(designId, feedbackId),
      read('?view=inbox', 'publisher').then(response => response.json()),
    ]);
    const timeoutAt = new Date(due).toISOString();
    expect(rolled.turn).toEqual({ no: 2, seat: 'confirmer', round: 0, at: timeoutAt });
    expect(rolled.transitions?.map(row => row.action)).toEqual(['deliver', 'assign', 'take', 'timeout']);
    expect(rolled.transitions?.at(-1)).toMatchObject({
      action: 'timeout', at: timeoutAt, author: { id: 'service:design-feedback' }, seat: 'handler', next: 'confirmer',
    });
    expect(inbox).toMatchObject({ items: [{ feedbackId, turn: 2, overdue: false, dueAt: new Date(due + 48 * hour).toISOString() }] });
    expect(await (await read('?view=inbox', 'implementer')).json()).toMatchObject({ items: [] });
    expect(await (await read('?view=inbox', 'confirmer')).json()).toMatchObject({ items: [] });
    expect((await send('/feedback', { ...start, turn: 2, requestId: 'v37-old-holder' })).status).toBe(403);

    feedbackTime = due + 48 * hour;
    expect(await (await read('?view=inbox', 'publisher')).json()).toMatchObject({ items: [{ feedbackId, turn: 2, overdue: true }] });
    expect(await threadFor(designId, feedbackId)).toEqual(rolled);
    expect((await store.read(projectId, 0)).filter(row => row.request.result.type === 'turn.timeout')).toHaveLength(1);
  });

  it('V37 A-76 第三次退回只允许真人确认或改交，重复提交只保留一步', async () => {
    const designId = await publish(initialFile);
    feedbackTime = Date.parse('2026-12-02T10:00:00Z');
    const at = new Date(feedbackTime).toISOString();
    const proof = { runId: 'RUN-v37-feedback', screenId: 'initial-desktop', slot: 'desktop-light' } as const;
    const imageId = 'image-v37-feedback';
    const dataset = 'e'.repeat(64);
    const provenance = { dataset, commit: programCommit, capturedBy: 'cds' as const };
    expect(await store.append({
      projectId, revision: 2,
      request: { key: 'v37-program-proof', fingerprint: 'v37-program-proof', result: { type: 'acceptance.capture' } },
      assets: [{ id: imageId, mime: 'image/png', base64: screenshotPng({ viewport: 'desktop' }).toString('base64') }],
      design: { id: designId, run: { id: proof.runId, version: 1, target: 'installed', commit: programCommit, previewUrl: programUrl,
        createdAt: at, verdict: 'pending', issues: {}, cells: [],
        programEvidence: { 'initial-desktop/desktop-light': { ...provenance, fixtureDigest: dataset, digest: dataset, by: 'publisher', at,
          review: { by: 'implementer', at, matched: true, digest: dataset, fixtureDigest: dataset } } },
        visual: { 'initial-desktop/desktop-light': { ...provenance, imageId, checks: {}, by: 'CDS', at } },
      } },
    })).toBe(true);

    const opened = await send('/feedback', { ...handoverReport(designId), handlerId: 'publisher', confirmerId: 'confirmer' });
    expect(opened.status).toBe(201);
    const { result: { id: feedbackId } } = await opened.json();
    const base = { designId, feedbackId };
    expect((await send('/feedback', { ...base, type: 'turn.assign', handlerId: 'publisher' }, 'confirmer')).status).toBe(201);
    const start = (turn: number, actor: string) => send('/feedback', { ...base, type: 'turn.start', turn, body: '我会检查这个问题。' }, actor);
    const finish = (turn: number, action: string, actor: string, extra: Record<string, unknown> = {}) => send('/feedback', {
      ...base, type: 'turn.finish', turn, action, body: '已核对当前交付。', ...extra,
    }, actor);
    expect((await finish(1, 'deliver', 'publisher', { proof })).status).toBe(409);

    for (const step of [1, 3, 5]) {
      expect((await start(step, 'publisher')).status).toBe(201);
      if (step === 1) {
        expect((await finish(step, 'deliver', 'publisher')).status).toBe(400);
        await postWithReplay(() => finish(step, 'deliver', 'publisher', { proof, requestId: 'v37-deliver-once' }));
        expect((await finish(step, 'deliver', 'publisher', { proof })).status).toBe(409);
      } else {
        expect((await finish(step, 'deliver', 'publisher', { proof })).status).toBe(201);
      }
      expect((await start(step + 1, 'implementer')).status).toBe(201);
      expect((await finish(step + 1, 'return', 'implementer', { ruleId: 'A-01' })).status).toBe(201);
    }

    const third = await threadFor(designId, feedbackId);
    expect(third.turn).toMatchObject({ no: 7, seat: 'confirmer', round: 3 });
    expect(third.confirmer).toMatchObject({ id: 'confirmer', kind: 'person' });
    expect(feedbackTurnActions(third)).toEqual(['confirm', 'reassign']);
    expect(third.transitions?.filter(row => row.action === 'deliver')).toHaveLength(3);
    expect(third.transitions?.filter(row => row.action === 'return')).toHaveLength(3);
    expect((await start(7, 'implementer')).status).toBe(403);
    expect((await start(7, 'confirmer')).status).toBe(201);
    expect((await finish(7, 'return', 'confirmer', { ruleId: 'A-01' })).status).toBe(400);
    expect((await finish(7, 'confirm', 'confirmer')).status).toBe(400);
    await postWithReplay(() => finish(7, 'reassign', 'confirmer', {
      ruleId: 'A-01', handlerId: 'alternate', requestId: 'v37-reassign-once',
    }));
    const reassigned = await threadFor(designId, feedbackId);
    expect(reassigned).toMatchObject({
      handler: { id: 'alternate' }, turn: { no: 8, seat: 'handler', round: 3 },
      transitions: expect.arrayContaining([expect.objectContaining({ action: 'reassign', turn: 7, round: 3, next: 'handler' })]),
    });
    expect(reassigned.transitions?.filter(row => row.action === 'reassign')).toHaveLength(1);
    expect(reassigned.transitions?.slice(0, -1)).toEqual(third.transitions);
    expect((await start(8, 'publisher')).status).toBe(403);

    expect((await start(8, 'alternate')).status).toBe(201);
    expect((await finish(8, 'deliver', 'alternate', { proof })).status).toBe(201);
    expect((await start(9, 'implementer')).status).toBe(201);
    expect((await finish(9, 'verify', 'implementer', { proof })).status).toBe(201);
    expect((await start(10, 'confirmer')).status).toBe(201);
    await postWithReplay(() => finish(10, 'confirm', 'confirmer', { requestId: 'v37-confirm-once' }));
    const closed = await threadFor(designId, feedbackId);
    expect(closed).toMatchObject({ stage: 'done', status: 'closed' });
    expect(feedbackTurnActions(closed)).toEqual([]);
    expect(closed.transitions?.filter(row => row.action === 'confirm')).toMatchObject([
      { author: { id: 'confirmer' }, proof: { ...proof, imageId, commit: programCommit }, turn: 10, round: 3 },
    ]);
  });

  it('同页改动按原话定位，保留两方意见与本屏附图，不改派、不代替验收', async () => {
    const designId = await publish(initialFile);
    const opened = await send('/feedback', handoverReport(designId), 'publisher');
    const { result: { id: feedbackId } } = await opened.json();
    const reply = { type: 'feedback.reply', designId, feedbackId, body: '保留移动端的折行和键盘返回。' };
    await postWithReplay(() => send('/feedback', { ...reply, requestId: 'coedit-original',
      message: { kind: 'answer', lead: '单独保留返回操作。', items: ['A-01'] } }));
    const asset = await send('/feedback/attachments', { type: 'feedback.attach', designId, feedbackId,
      title: '本轮合稿演示', screenId: 'initial-desktop', version: 1, image: dataUrl(screenshotPng({ viewport: 'desktop' })) });
    const { result: { artifactId } } = await asset.json();
    const before = await threadFor(designId, feedbackId);
    const sources = [before.createdAt, before.replies[0].at].map(at => ({ thread: feedbackId, at }));
    const message = { kind: 'coedit', lead: '把两边的入口都留在页头。', screenId: 'initial-desktop', region: '页头',
      baseVersion: 1, outcome: 'combined', sources, attachmentIds: [artifactId] };
    for (const change of [
      { baseVersion: 0 }, { region: '' }, { screenId: 'missing' }, { outcome: 'approved' }, { matched: true },
      { sources: [sources[0]] }, { sources: [sources[1], sources[1]] }, { sources: [sources[1], { ...sources[0], thread: 'FDB-absent' }] },
      { sources: [sources[0], { ...sources[1], at: 'missing' }] }, { attachmentIds: ['missing'] },
      { attachmentIds: [artifactId, artifactId] }, { status: 'done' },
    ]) expect([400, 409]).toContain((await send('/feedback', { ...reply, message: { ...message, ...change } })).status);
    await postWithReplay(() => send('/feedback', { ...reply, message: { ...message, outcome: 'pending', attachmentIds: [] },
      requestId: 'coedit-open' }, 'publisher'));
    await postWithReplay(() => send('/feedback', { ...reply, message, requestId: 'coedit-final' }, 'publisher'));
    const after = await threadFor(designId, feedbackId);
    expect(after.replies.map(row => row.message?.kind)).toEqual(['answer', 'coedit', 'coedit']);
    expect(after.replies[0]).toEqual(before.replies[0]);
    expect(after.replies.at(-1)?.message).toEqual(message);
    expect(feedbackHandover(after, 0)).toEqual(feedbackHandover(before, 0));
    expect(after.decisions).toEqual([]);
    expect(after.status).toBe(before.status);
    const control = await (await read('?view=control&designId=' + designId, 'implementer')).json();
    expect(control.continuation).toMatchObject({ action: 'unassigned', coedits: { count: 2 },
      threads: [{ id: feedbackId, lastReply: reply.body, at: before.replies[0].at }] });
    expect(control.continuation.coedits.recent[0]).toMatchObject({ feedbackId, region: '页头', outcome: 'combined' });
    await publish(revisedFile, { prior: designId });
    expect((await send('/feedback', { ...reply, revision: 2, message: { ...message, screenId: 'revised-phone' } })).status).toBe(400);
    expect((await send('/feedback', { ...reply, message: { ...message, baseVersion: 2 } })).status).toBe(400);
  });

  it('同名区域按版本和画面区分，保留每处的全部原话顺序', () => {
    const note = (screenId: string, at: string, version = 2) => ({ message: { screenId, region: '页头' }, at, version });
    const older = note('desktop', '01'), newer = note('desktop', '03'), phone = note('phone', '02');
    const notes = Object.freeze([older, phone, newer, note('desktop', '04', 1)]);
    expect([...coeditsByRegion(notes, 2).values()]).toEqual([[newer, older], [phone]]);
    expect([...coeditsByRegion(notes, 1).values()]).toEqual([[notes[3]]]);
  });

  it('接手按区域保留最新意见，连续改页头和超过五处时都能找回早先待核对的区域', async () => {
    const designId = await publish(initialFile);
    const opened = await send('/feedback', handoverReport(designId), 'publisher');
    const { result: { id: feedbackId } } = await opened.json();
    const reply = { type: 'feedback.reply', designId, feedbackId, body: '保留原有入口。' };
    expect((await send('/feedback', { ...reply, message: { kind: 'answer', lead: reply.body, items: ['A-01'] } })).status).toBe(201);
    const before = await threadFor(designId, feedbackId);
    const sources = [before.createdAt, before.replies[0].at].map(at => ({ thread: feedbackId, at }));
    const append = async (region: string, outcome = 'combined') => {
      const message = { kind: 'coedit', screenId: 'initial-desktop', baseVersion: 1, region, outcome,
        lead: region + '需要兼容移动端。', sources, attachmentIds: [] };
      expect((await send('/feedback', { ...reply, message }, 'publisher')).status).toBe(201);
    };
    const resume = async () => (await (await read('?view=control&designId=' + designId, 'implementer')).json()).continuation;
    await append('返回区', 'pending');
    await append('页头', 'pending');
    for (let i = 0; i < 5; i++) await append('页头');
    const first = await resume();
    expect(first.coedits.recent).toMatchObject([{ region: '页头', outcome: 'combined' }, { region: '返回区', outcome: 'pending' }]);
    expect(first.coedits).toMatchObject({ count: 7, regionCount: 2, pendingCount: 1 });
    expect(first.coedits.pendingOutsideRecent).toBeUndefined();
    for (const area of ['画布', '评论', '详情', '工具栏']) await append(area);
    const next = await resume();
    const stored = await threadFor(designId, feedbackId);
    expect(next.coedits.recent).toHaveLength(5);
    expect(next.coedits).toMatchObject({ count: 11, regionCount: 6, pendingCount: 1,
      pendingOutsideRecent: [{ feedbackId, at: stored.replies[1].at, screenId: 'initial-desktop', region: '返回区' }] });
    expect(next.threads).toEqual(first.threads);
    expect(stored.replies).toHaveLength(12);
    expect(feedbackHandover(stored, 0)).toEqual(feedbackHandover(before, 0));
    await append('返回区', 'kept');
    const resolved = await resume();
    expect(resolved.coedits.pendingCount).toBe(0);
    expect(resolved.coedits.pendingOutsideRecent).toBeUndefined();
    for (let i = 0; i < 11; i++) await append('区域' + i, 'pending');
    const full = await resume();
    expect(full.coedits).toMatchObject({ regionCount: 17, pendingCount: 11 });
    expect(full.coedits.recent).toHaveLength(5);
    expect(full.coedits.pendingOutsideRecent).toHaveLength(5);
    expect(full.coedits.readMore).toContain('design feedback');
    await publish(revisedFile, { prior: designId });
    expect((await resume()).coedits).toBeUndefined();
  });

  it('A-77 and A-79 validate structured messages and persist the authenticated author role', async () => {
    const designId = await publish(initialFile);
    const opened = await send('/feedback', handoverReport(designId), 'publisher');
    expect(opened.status).toBe(201);
    const { result: { id: feedbackId } } = await opened.json();
    const reply = { type: 'feedback.reply', designId, feedbackId, body: '布局已经调整，我会复查。' };
    const message = { kind: 'answer', lead: '已调整页面布局。', items: ['A-01'] };
    for (const invalid of [
      { ...reply },
      { ...reply, message: { ...message, lead: 'https://fixture.invalid/example' } },
      { ...reply, message: { ...message, items: ['A-999'] } },
      { ...reply, message: { ...message, authorKind: 'person' } },
      { ...reply, message: { ...message, kind: 'confirm' } },
    ]) expect((await send('/feedback', invalid)).status).toBe(400);
    expect((await send('/feedback', { ...reply, message })).status).toBe(201);
    const { designs } = await (await read()).json() as DesignWorkspace;
    expect(designs[0].feedback?.[0]).toMatchObject({ author: { kind: 'person' }, stage: 'raised',
      replies: [{ author: { id: 'implementer', kind: 'impl-agent' }, message }],
    });
  });

  it('round-trips program evidence through delivery, return and final human confirmation', async () => {
    const designId = await publish(initialFile);
    const proof = { runId: 'RUN-fixture', screenId: 'initial-desktop', slot: 'desktop-light' } as const;
    const artifactId = 'fixture-program-image';
    const at = '2026-11-21T00:00:00.000Z';
    const commit = 'd'.repeat(40);
    const dataset = 'e'.repeat(64);
    const provenance = { dataset, commit, capturedBy: 'cds' as const };
    expect(await store.append({
      projectId, revision: 2,
      request: { key: 'fixture-program-proof', fingerprint: 'fixture-program-proof', result: { type: 'acceptance.capture' } },
      assets: [{ id: artifactId, mime: 'image/png', base64: screenshotPng().toString('base64') }],
      design: { id: designId, run: { id: proof.runId, version: 1, commit, previewUrl: 'https://fixture.invalid',
        createdAt: at, verdict: 'pending', issues: {}, cells: [],
        programEvidence: { 'initial-desktop/desktop-light': { ...provenance, fixtureDigest: dataset, digest: dataset, by: 'implementer', at } },
        visual: { 'initial-desktop/desktop-light': { ...provenance, imageId: artifactId, checks: {}, by: 'CDS', at } },
      } },
    })).toBe(true);
    const opened = await send('/feedback', handoverReport(designId), 'publisher');
    const { result: { id: feedbackId } } = await opened.json();
    const stage = (action: string, expectedStage: string, body: string, actor = 'implementer', evidence?: typeof proof) => send('/feedback',
      { type: 'feedback.stage', designId, feedbackId, action, expectedStage, body, ...(evidence ? { proof: evidence } : {}) }, actor);

    expect((await stage('take', 'raised', '我会核对反馈。')).status).toBe(201);
    expect((await stage('deliver', 'working', '我已核对反馈。', 'implementer', { ...proof, slot: 'desktop-dark' } as typeof proof)).status).toBe(400);
    expect((await stage('deliver', 'working', '我已核对反馈。', 'implementer', proof)).status).toBe(201);
    expect((await stage('confirm', 'review', '可以完结。', 'implementer', proof)).status).toBe(403);
    expect((await stage('return', 'review', '请补充关闭时的画面。', 'publisher')).status).toBe(201);
    expect((await stage('deliver', 'returned', '已经补充画面。', 'implementer', proof)).status).toBe(201);
    expect((await stage('confirm', 'review', '结果已经核对。', 'publisher', proof)).status).toBe(201);
    const { designs } = await (await read()).json() as DesignWorkspace;
    const thread = designs[0].feedback?.[0];
    expect(thread).toMatchObject({ stage: 'done', status: 'closed' });
    expect(thread?.transitions?.map(step => step.action)).toEqual(['take', 'deliver', 'return', 'deliver', 'confirm']);
    expect(thread?.transitions?.at(-1)?.proof).toMatchObject({ ...proof, imageId: artifactId, commit });
    expect((await read('/artifacts/' + artifactId)).status).toBe(200);

    const agentReport = { ...handoverReport(designId), handlerId: 'publisher' };
    expect((await send('/feedback', agentReport)).status).toBe(400);
    expect((await send('/feedback', { ...agentReport, confirmerId: 'reader' })).status).toBe(400);
    expect((await send('/feedback', { ...agentReport, confirmerId: 'publisher' })).status).toBe(400);
    const delegated = await send('/feedback', { ...agentReport, confirmerId: 'confirmer' });
    expect(delegated.status).toBe(201);
    const { result: { id: delegatedId } } = await delegated.json();
    const next = (action: string, expectedStage: string, actor: string, evidence?: typeof proof) => send('/feedback',
      { type: 'feedback.stage', designId, feedbackId: delegatedId, action, expectedStage,
        body: '已核对本次交接。', ...(evidence ? { proof: evidence } : {}) }, actor);
    expect((await next('take', 'raised', 'publisher')).status).toBe(201);
    expect((await next('deliver', 'working', 'publisher', proof)).status).toBe(201);
    expect(await (await read('?view=inbox', 'confirmer')).json()).toMatchObject({ items: [{ feedbackId: delegatedId, stage: 'review' }] });
    expect((await next('confirm', 'review', 'implementer', proof)).status).toBe(403);
    expect((await next('confirm', 'review', 'publisher', proof)).status).toBe(403);
    expect((await next('confirm', 'review', 'confirmer', proof)).status).toBe(201);
    expect((await (await read()).json() as DesignWorkspace).designs[0].feedback?.find(row => row.id === delegatedId)).toMatchObject({
      stage: 'done', author: { id: 'implementer', kind: 'impl-agent' }, confirmer: { id: 'confirmer', kind: 'person' },
    });
  });

  it('keeps text feedback at 48 KiB and accepts only attachments on the independent upload endpoint', async () => {
    const designId = await publish(initialFile);
    const payload = report(designId);
    const atSize = (size: number) => JSON.stringify({ requestId: randomUUID(), ...payload }).padEnd(size, ' ');

    expect((await send('/feedback', payload, 'reader')).status).toBe(403);
    const exact = atSize(textLimit);
    expect(Buffer.byteLength(exact)).toBe(textLimit);
    expect((await send('/feedback', exact)).status).toBe(201);
    const over = atSize(textLimit + 1);
    expect(Buffer.byteLength(over)).toBe(textLimit + 1);
    expect((await send('/feedback', over)).status, 'the text request limit is enforced before a valid larger body can write').toBe(413);
    expect((await send('/feedback/attachments', payload)).status).toBe(400);
    expect((await (await read()).json()).designs[0].feedback).toHaveLength(1);
  });

  it('round-trips a delivery file on its exact draft version and rejects other versions and drafts', async () => {
    const designId = await publish(initialFile);
    expect(await publish(revisedFile, { prior: designId })).toBe(designId);
    const sibling = await publish(siblingFile, { sibling: true });
    expect(sibling).not.toBe(designId);
    const payload = report(designId);

    for (const filePath of [revisedFile, siblingFile, 'docs/missing.md']) {
      expect((await send('/feedback', { ...payload, filePath })).status, filePath).toBe(400);
    }
    const response = await send('/feedback', { ...payload, filePath: initialFile });
    const created = await response.json();
    expect(response.status, created.message).toBe(201);
    const { designs } = await (await read()).json();
    expect(designs.find((row: { id: string }) => row.id === designId).feedback).toEqual([
      expect.objectContaining({ id: created.result.id, version: 1, screenId: 'initial-desktop',
        filePath: initialFile, author: expect.objectContaining({ id: 'implementer' }) }),
    ]);
  });

  it('reads new source diffs from the selected version and preserves the original download bytes', async () => {
    const filePath = 'docs/fixture-source.diff';
    const patches = ['初版', '修订版'].map(label => Buffer.from(`--- a/example.txt\r\n+++ b/example.txt\r\n@@ -1 +1 @@\r\n-before\r\n+${label}\r\n`));
    const designId = await publish(filePath, { data: patches[0] });
    await publish(filePath, { prior: designId, data: patches[1] });

    const ids = new Set<string>();
    for (const [index, bytes] of patches.entries()) {
      const file = (await deliveryFiles(designId, index + 1)).find(row => row.path === filePath)!;
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      expect(file).toMatchObject({ text: true, sha256 });
      ids.add(file.id);
      const artifactPath = `/artifacts/${file.id}`;
      const text = await read(`${artifactPath}?view=text`);
      expect(text.status).toBe(200);
      expect(await text.json()).toMatchObject({ artifactId: file.id, path: filePath, sha256, offset: 0, nextOffset: null, text: bytes.toString('utf8') });
      const download = await read(`${artifactPath}?download=true`);
      expect(download.status).toBe(200);
      expect(download.headers.get('content-disposition')).toContain('attachment');
      expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
      expect((await read(`${artifactPath}?view=text`, 'reader', otherProject)).status).toBe(404);
    }
    expect(ids.size).toBe(2);
  });

  it('opens valid historical patches indexed as binary and rejects invalid UTF-8 and NUL in text view', async () => {
    const id = 'DSN-legacy-patches';
    const archiveId = 'fixture-legacy-archive';
    const legacy = [
      { path: 'changes/source.patch', bytes: Buffer.from('--- a/fixture\n+++ b/fixture\n@@ -1 +1 @@\n-old\n+历史内容\n') },
      { path: 'changes/invalid-encoding.diff', bytes: Buffer.from([0x61, 0xc3, 0x28, 0x62]) },
      { path: 'changes/invalid-nul.patch', bytes: Buffer.from('valid UTF-8\0with NUL') },
    ];
    const files = legacy.map(({ path: filePath, bytes }, index) => ({ id: `legacy-patch-${index}`, path: filePath,
      kind: 'attachment' as const, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), text: false }));
    const prototypeId = 'fixture-legacy-prototype';
    const prototype = '<!doctype html><main>Fixture prototype</main>';
    const archive = buildZip([
      { name: 'bundle/design.json', data: JSON.stringify({ project: projectId, title: 'Historical differences', screens: [], acceptance: [] }) },
      { name: 'bundle/思路.md', data: 'Historical fixture.' },
      { name: 'bundle/dist/index.html', data: prototype },
      ...legacy.map(({ path: filePath, bytes }) => ({ name: `bundle/${filePath}`, data: bytes })),
    ]);
    expect(await store.append({ projectId, revision: 1, request: { key: id, fingerprint: id, result: { type: 'package', designId: id, version: 1 } },
      assets: [{ id: archiveId, mime: 'application/zip', base64: archive.toString('base64') }],
      design: { id, version: { version: 1, title: 'Historical differences', createdAt: '2026-11-20T00:00:00Z',
        publisher: { id: 'publisher', label: 'Fixture publisher' }, sourceCommit: 'a'.repeat(40),
        sha256: createHash('sha256').update(archive).digest('hex'), prototypeId,
        rationale: 'Historical fixture.', spec: {}, screens: [], acceptance: [], tags: [], decisionIds: [], resolves: {},
        delivery: { archiveId, archiveRoot: 'bundle/', warnings: [], files: [...files,
          { id: prototypeId, path: 'dist/index.html', kind: 'prototype', size: Buffer.byteLength(prototype),
            sha256: createHash('sha256').update(prototype).digest('hex'), text: true }] },
      } },
    })).toBe(true);
    expect(await deliveryFiles(id, 1)).toEqual(expect.arrayContaining(files));

    const text = await read(`/artifacts/${files[0].id}?view=text`);
    expect(text.status).toBe(200);
    expect(await text.json()).toMatchObject({ sha256: files[0].sha256, text: legacy[0].bytes.toString('utf8') });
    for (const file of files.slice(1)) {
      const denied = await read(`/artifacts/${file.id}?view=text`);
      expect(denied.status).toBe(400);
      expect(await denied.json()).toMatchObject({ error: 'invalid_design' });
    }
    for (const [index, file] of files.entries()) {
      const download = await read(`/artifacts/${file.id}?download=true`);
      expect(download.status).toBe(200);
      expect(Buffer.from(await download.arrayBuffer())).toEqual(legacy[index].bytes);
    }
    expect((await read(`/artifacts/${files[0].id}?view=text`, 'reader', otherProject)).status).toBe(404);
  });

  it('uploads a large PNG on the scoped endpoint and validates its selected version, screen and slot', async () => {
    const designId = await publish(initialFile);
    expect(await publish(revisedFile, { prior: designId })).toBe(designId);
    const thread = await send('/feedback', report(designId));
    expect(thread.status).toBe(201);
    const { result: { id: feedbackId } } = await thread.json();
    const capture = screenshotPng({ uncompressed: true });
    expect(capture.length).toBeGreaterThan(textLimit);
    expect(capture.length).toBeLessThan(imageLimit);
    const metadata = { type: 'feedback.attach', designId, feedbackId, title: 'Fixture revision screenshot',
      version: 2, screenId: 'revised-phone', slot: 'phone-dark' };
    const details = { ...metadata, image: dataUrl(capture) };

    const upload = await send('/feedback/attachments', details);
    expect(upload.status, 'the dedicated endpoint accepts a valid PNG larger than the text limit').toBe(201);
    const { result } = await upload.json();
    expect(result).toMatchObject({ type: 'feedback.attach', designId, id: feedbackId, version: 2, artifactId: expect.any(String) });
    expect((await send('/feedback', details)).status).toBe(413);
    const small = { ...metadata, image: dataUrl(screenshotPng()) };
    expect((await send('/feedback/attachments', { ...small, version: 99 })).status).toBe(404);
    for (const invalid of [
      { screenId: 'initial-desktop' }, { screenId: undefined },
      { slot: 'desktop-dark' }, { slot: 'phone-light' }, { slot: 'wide-dark' },
    ]) {
      expect((await send('/feedback/attachments', { ...small, ...invalid })).status).toBe(400);
    }
    expect((await send('/feedback/attachments', small, 'reader')).status).toBe(403);
    expect((await read('', 'implementer', otherProject)).status).toBe(200);
    expect((await send('/feedback/attachments', small, 'implementer', otherProject)).status).toBe(404);
    const oversized = screenshotPng({ uncompressed: true, textBytes: 700 * 1024 });
    expect(oversized.length).toBeGreaterThan(imageLimit);
    expect([400, 413]).toContain((await send('/feedback/attachments', { ...metadata, image: dataUrl(oversized) })).status);

    const { designs } = await (await read()).json();
    expect(designs[0].feedback).toEqual([expect.objectContaining({
      id: feedbackId, version: 1, screenId: 'initial-desktop', status: 'open',
      attachments: [expect.objectContaining({ id: result.artifactId, version: 2, screenId: 'revised-phone', slot: 'phone-dark',
        size: capture.length, sha256: createHash('sha256').update(capture).digest('hex') })],
    })]);
    const artifactPath = `/artifacts/${result.artifactId}`;
    const artifact = await read(artifactPath);
    expect(artifact.status).toBe(200);
    expect(artifact.headers.get('content-type')).toContain('image/png');
    expect(artifact.headers.get('cache-control')).toBe('private, no-store');
    expect(Buffer.from(await artifact.arrayBuffer()).equals(capture)).toBe(true);
    expect((await read(artifactPath, 'reader', otherProject)).status).toBe(404);
  });
});
