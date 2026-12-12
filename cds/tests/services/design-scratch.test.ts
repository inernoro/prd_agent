import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizedDesignPath } from '../../src/routes/design-workspace.js';
import { DesignScratchService, type DesignScratchCommit } from '../../src/services/design-scratch.js';
import type { DesignActor } from '../../src/services/design-workspace.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';

const agent: DesignActor = { kind: 'agent', id: 'designer', label: '出稿智能体', permissions: ['read', 'write'] };
const person: DesignActor = { kind: 'human', id: 'u1', label: '产品经理', permissions: ['read'], feedback: true };
const reader: DesignActor = { kind: 'human', id: 'u2', label: '旁观者', permissions: ['read'] };
const html = (title: string) => `<!doctype html><html><body><main>${title}</main></body></html>`;

describe('设计临时区', () => {
  let directory: string;
  let service: DesignScratchService;
  let formal: Record<string, number>;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'design-scratch-'));
    formal = {};
    service = new DesignScratchService(new FileProjectRevisionStore<DesignScratchCommit>(directory), {
      publicBaseUrl: 'https://cds.miduo.example.org',
      formalLatestVersion: async (_projectId, _actor, id) => formal[id],
      systems: async () => [{ id: 'cds', name: 'CDS 控制台', modules: [{ id: 'branches', name: '分支' }, { id: 'design', name: '设计' }] }],
    });
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it('不跑自检就能建稿、写想法、传多个版本、评论，并按时间记下过程', async () => {
    const created = await service.create('p1', agent, { title: '首页方向', notes: 'A 走卡片，B 走列表', designKey: 'home/landing' });
    const id = created.result.itemId;
    expect(id).toMatch(/^TMP-[0-9A-F]{8}$/);
    const first = await service.addVersion('p1', agent, id, { html: html('A'), label: 'A' });
    const second = await service.addVersion('p1', agent, id, { html: html('B'), label: 'B', note: '列表密度更高' });
    expect([first.result.number, second.result.number]).toEqual([1, 2]);
    await service.edit('p1', agent, id, { notes: 'A 走卡片，B 走列表；倾向 B', baseRevision: 1 });
    await service.comment('p1', person, id, { body: 'B 更好，但标题太挤', versionNumber: 2 });

    const item = await service.detail('p1', reader, id);
    expect(item.notes).toBe('A 走卡片，B 走列表；倾向 B');
    expect(item.versions.map(row => row.label)).toEqual(['A', 'B']);
    expect(item.comments[0]).toMatchObject({ body: 'B 更好，但标题太挤', versionNumber: 2, by: { label: '产品经理', kind: 'person' } });
    expect(item.records.map(row => row.type)).toEqual(['create', 'version', 'version', 'edit', 'comment']);
    expect(item.records[3].notes).toBe('A 走卡片，B 走列表；倾向 B');
    expect((await service.prototype('p1', reader, id, 2)).toString()).toContain('<main>B</main>');

    // 换一个进程从磁盘重放，结果一致
    const replay = new DesignScratchService(new FileProjectRevisionStore<DesignScratchCommit>(directory));
    expect(await replay.detail('p1', reader, id)).toEqual(item);
    const list = await replay.list('p1', reader);
    expect(list.items[0]).toMatchObject({ id, commentCount: 1, excerpt: 'A 走卡片，B 走列表；倾向 B' });
    expect(list.permissions).toEqual({ write: false, comment: false });
  });

  it('别人先改过想法时拒绝覆盖，提示刷新', async () => {
    const id = (await service.create('p1', agent, { title: '方向', notes: '一' })).result.itemId;
    await service.edit('p1', agent, id, { notes: '二', baseRevision: 1 });
    await expect(service.edit('p1', agent, id, { notes: '三', baseRevision: 1 })).rejects.toMatchObject({ status: 409, code: 'design_scratch_stale' });
    expect((await service.detail('p1', agent, id)).notes).toBe('二');
  });

  it('只保留会造成伤害的判据：凭据、真实邮箱、本部署站点被拒，体积超限被拒', async () => {
    const id = (await service.create('p1', agent, { title: '方向' })).result.itemId;
    await expect(service.addVersion('p1', agent, id, { html: html('ghp_' + 'a'.repeat(30)) })).rejects.toMatchObject({ code: 'G-08' });
    await expect(service.addVersion('p1', agent, id, { html: html('联系 someone@realcorp.com') })).rejects.toMatchObject({ code: 'G-08' });
    await expect(service.addVersion('p1', agent, id, { html: html('打开 https://preview.miduo.example.org/x') })).rejects.toMatchObject({ code: 'G-08' });
    await expect(service.edit('p1', agent, id, { notes: 'apiKey = "abcdefghijklmnopqrstu"', baseRevision: 1 })).rejects.toMatchObject({ code: 'G-08' });
    await expect(service.addVersion('p1', agent, id, { html: html('x'.repeat(4 * 1024 * 1024)) })).rejects.toMatchObject({ code: 'G-09' });
    // 虚构数据照常放行
    await expect(service.addVersion('p1', agent, id, { html: html('demo@example.com') })).resolves.toMatchObject({ result: { number: 1 } });
    // 评论永久留在过程记录里，和想法走同一份判据
    await expect(service.comment('p1', person, id, { body: '用这个 token ghp_' + 'b'.repeat(30) + ' 试试' })).rejects.toMatchObject({ code: 'G-08' });
    await expect(service.comment('p1', person, id, { body: '问一下 someone@realcorp.com' })).rejects.toMatchObject({ code: 'G-08' });
    await expect(service.comment('p1', person, id, { body: '演示账号 demo@example.com 就行' })).resolves.toBeTruthy();
    expect((await service.detail('p1', agent, id)).comments.map(row => row.body)).toEqual(['演示账号 demo@example.com 就行']);
  });

  it('评论要反馈或写权限，写入要写权限', async () => {
    const id = (await service.create('p1', agent, { title: '方向' })).result.itemId;
    await expect(service.comment('p1', reader, id, { body: '看看' })).rejects.toMatchObject({ status: 403 });
    await expect(service.create('p1', person, { title: '我也建' })).rejects.toMatchObject({ status: 403 });
    await expect(service.comment('p1', person, id, { body: '看看' })).resolves.toBeTruthy();
  });

  it('转正只登记已按完整门禁发布的正式版本，不替它发布', async () => {
    const id = (await service.create('p1', agent, { title: '方向' })).result.itemId;
    await expect(service.promote('p1', agent, id, { designId: 'DSN-1', version: 1 })).rejects.toMatchObject({ code: 'design_scratch_promote_missing' });
    formal['DSN-1'] = 2;
    await service.promote('p1', agent, id, { designId: 'DSN-1', version: 2 });
    expect((await service.detail('p1', agent, id)).promoted).toMatchObject({ designId: 'DSN-1', version: 2 });
  });

  it('转正只往前走：关联了稿件就只能转进它，重复登记只接受更新的版本', async () => {
    formal['DSN-1'] = 3;
    formal['DSN-2'] = 5;
    const linked = (await service.create('p1', agent, { title: '方向', designId: 'DSN-1' })).result.itemId;
    await expect(service.promote('p1', agent, linked, { designId: 'DSN-2', version: 5 })).rejects.toMatchObject({ status: 409, code: 'design_scratch_promote_mismatch' });
    await service.promote('p1', agent, linked, { designId: 'DSN-1', version: 2 });
    await expect(service.promote('p1', agent, linked, { designId: 'DSN-1', version: 2 })).rejects.toMatchObject({ code: 'design_scratch_promote_stale' });
    await expect(service.promote('p1', agent, linked, { designId: 'DSN-1', version: 1 })).rejects.toMatchObject({ code: 'design_scratch_promote_stale' });
    await service.promote('p1', agent, linked, { designId: 'DSN-1', version: 3 });
    expect((await service.detail('p1', agent, linked)).promoted).toMatchObject({ designId: 'DSN-1', version: 3 });

    const free = (await service.create('p1', agent, { title: '未关联' })).result.itemId;
    await service.promote('p1', agent, free, { designId: 'DSN-2', version: 5 });
    await expect(service.promote('p1', agent, free, { designId: 'DSN-1', version: 3 })).rejects.toMatchObject({ code: 'design_scratch_promote_stale' });
    expect((await service.detail('p1', agent, free)).records.filter(row => row.type === 'promote')).toHaveLength(1);
  });

  it('同一请求编号重试只写一次；收起和重新打开都留痕', async () => {
    const id = (await service.create('p1', agent, { title: '方向' })).result.itemId;
    const once = await service.comment('p1', person, id, { requestId: 'r-1', body: '一次' });
    const again = await service.comment('p1', person, id, { requestId: 'r-1', body: '一次' });
    expect(again).toMatchObject({ reused: true, result: once.result });
    await service.setStatus('p1', agent, id, { status: 'archived' });
    await service.setStatus('p1', agent, id, { status: 'open' });
    const item = await service.detail('p1', agent, id);
    expect(item.comments).toHaveLength(1);
    expect(item.records.slice(-2).map(row => row.summary)).toEqual(['收起（归档）', '重新打开']);
  });

  it('和正式稿件分开存放：独立目录，项目之间互不可见', async () => {
    await service.create('p1', agent, { title: '方向' });
    expect((await service.list('p2', agent)).items).toEqual([]);
    expect((await readdir(directory)).length).toBe(1);
  });

  it('临时稿绑定到项目登记的系统和模块，可以改归属，未登记的模块被拒', async () => {
    const id = (await service.create('p1', agent, { title: '分支列表', scope: { systemId: 'cds', moduleId: 'branches' } })).result.itemId;
    expect((await service.detail('p1', agent, id)).scope).toEqual({ systemId: 'cds', moduleId: 'branches' });
    await expect(service.create('p1', agent, { title: 'x', scope: { systemId: 'cds', moduleId: 'nope' } })).rejects.toMatchObject({ status: 400 });
    await service.edit('p1', agent, id, { scope: { systemId: 'cds', moduleId: 'design' }, baseRevision: 1 });
    await service.edit('p1', agent, id, { scope: null, baseRevision: 2 });
    const item = await service.detail('p1', agent, id);
    expect(item.scope).toBeUndefined();
    expect(item.records.slice(-2).map(row => row.summary)).toEqual(['归入 cds/design', '取消模块归属']);
    const list = await service.list('p1', agent);
    expect(list.systems[0].modules.map(row => row.id)).toEqual(['branches', 'design']);
  });

  it('访问路径归一化：项目 Key 的放行表和日志都认得临时区', () => {
    const base = '/api/projects/:projectId/design/scratch';
    expect(normalizedDesignPath('/api/projects/p1/design/scratch')).toBe(base);
    expect(normalizedDesignPath('/api/projects/p1/design/scratch/TMP-1A2B3C4D')).toBe(`${base}/:itemId`);
    expect(normalizedDesignPath('/api/projects/p1/design/scratch/TMP-1A2B3C4D/comments')).toBe(`${base}/:itemId/comments`);
    expect(normalizedDesignPath('/api/projects/p1/design/scratch/TMP-1A2B3C4D/versions')).toBe(`${base}/:itemId/versions`);
    expect(normalizedDesignPath('/api/projects/p1/design/scratch/TMP-1A2B3C4D/versions/3')).toBe(`${base}/:itemId/versions/:number`);
    expect(normalizedDesignPath('/api/projects/p1/design/scratch/TMP-1/delete')).toBeUndefined();
    expect(normalizedDesignPath('/api/projects/p1/design/packages')).toBe('/api/projects/:projectId/design/packages');
  });
});
