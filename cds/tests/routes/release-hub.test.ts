/** 发布中心接口：真实 Git 仓库 + 真实路由，执行层用桩（执行本身由 release-ssh-e2e 覆盖）。 */
import { execFileSync } from 'node:child_process';
import express from 'express';
import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReleaseHubRouter } from '../../src/routes/release-hub.js';
import { ReleaseOrderService } from '../../src/services/release-order-service.js';
import { ReleaseLogArchive } from '../../src/services/release-log-archive.js';
import { ReleaseCommitClock } from '../../src/services/release-commit-clock.js';
import { ReleaseCommitRailReader } from '../../src/services/release-commit-rail.js';
import { ReleaseVersionReader } from '../../src/services/release-version-reader.js';
import { releaseFailureFacts } from '../../src/services/release-hub.js';
import { releaseEvents } from '../../src/services/release-events.js';
import { StateService } from '../../src/services/state.js';
import { openLocalReleaseOrderStore } from '../../src/services/release-order-store.js';
import type { BranchEntry, ReleaseRun } from '../../src/types.js';
import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';

describe('发布中心接口', () => {
  let root: string; let repo: string; let state: StateService; let server: http.Server; let archive: ReleaseLogArchive; let orders: ReleaseOrderService;
  let shas: string[]; let who: Record<string, unknown>;
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Lin', '-c', 'user.email=l@example.test', ...args], { encoding: 'utf8' }).trim();
  const commit = (file: string, body: string, message: string) => { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), body); git('add', '.'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api${url}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() as any };
  };
  const addRun = (id: string, targetId: string, commitSha: string, status: ReleaseRun['status'], at: string, extra: Partial<ReleaseRun> = {}) => state.addReleaseRun({ releaseId: id, projectId: 'p1', branchId: 'b1', targetId, planId: 'x', commitSha,
    artifact: { type: 'branch-preview', commitSha, branchId: 'b1', branchName: 'main', previewUrl: 'https://p.example.test' }, status, startedAt: at, finishedAt: at, logs: [], seq: 0, operator: 'user:1:lin', ...extra });

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-hub-')); repo = path.join(root, 'repo'); fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    shas = [commit('src/a.ts', '1', 'feat: 第一版'), commit('db/migrations/001.sql', 'x', 'feat: 加字段'), commit('web/page.tsx', 'y', 'fix: 页面')];
    git('tag', 'v1.0.0', shas[0]);
    state = new StateService(path.join(root, 'state.json'), root); state.load();
    for (const id of ['p1', 'p2']) state.addProject({ id, name: id, slug: id, kind: 'git', gitDefaultBranch: 'main', createdAt: '', updatedAt: '' } as never);
    state.addBranch({ id: 'b1', projectId: 'p1', branch: 'main', worktreePath: repo, services: {}, status: 'running', githubCommitSha: shas[2], createdAt: '' } as BranchEntry);
    for (const [id, environment] of [['stage', 'staging'], ['prod', 'production'], ['cust', 'production']]) state.upsertReleaseTarget({ id, projectId: 'p1', name: `${id}环境`, type: 'ssh', isEnabled: true, isCanonical: id !== 'cust', environment: environment as never,
      createdAt: '', updatedAt: '', strategy: { mode: 'project-script', scriptFile: 'r.sh' }, ssh: { host: 'h.example.test', port: 22, user: 'u', privateKeyRef: 'k', appPath: `/srv/${id}`, deployCommand: '', healthcheckUrl: `https://${id}.example.test/healthz` } });
    addRun('r1', 'prod', shas[0], 'success', '2026-11-01T00:00:00.000Z');
    addRun('r2', 'cust', shas[1], 'failed', '2026-11-02T00:00:00.000Z', { errorMessage: 'exit 1', logs: [{ seq: 1, at: '', level: 'error', message: '[拦住] 索引 a 键不同' }, { seq: 2, at: '', level: 'error', message: '[拦住] 索引 b 键不同' }] as never });
    const releases = { onRunStarted: vi.fn(), isTargetBusy: () => ({ busy: false }), startRelease: vi.fn(async () => { throw new Error('桩不执行'); }), startRollback: vi.fn(), cancelRelease: vi.fn(),
      preflight: vi.fn(async () => ({ ok: true, checks: [{ id: 'ssh', label: '目标主机可连接', status: 'pass', message: 'ok', blocking: true }] })) };
    const store = openLocalReleaseOrderStore(); orders = new ReleaseOrderService(state, store, releases as never, undefined, {});
    store.patchEnvironment({ id: 'cust', projectId: 'p1' }, { audience: 'customer' });
    archive = new ReleaseLogArchive(path.join(root, 'archive'));
    const rootOf = (id: string) => id === 'p1' ? repo : undefined;
    const runner = (args: readonly string[]) => execFileSync('git', [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    who = { cdsUser: { id: '1', username: 'lin', isSystemOwner: true, status: 'active' }, cdsSession: {} };
    const app = express(); app.use(express.json()); app.use((req, _res, next) => { Object.assign(req, who); next(); });
    app.use('/api', createReleaseHubRouter({ state, orders, releases: releases as never, governance: {} as never, archive, clock: new ReleaseCommitClock({}),
      rail: new ReleaseCommitRailReader({ repoRootResolver: rootOf, runner }), versions: new ReleaseVersionReader(rootOf, undefined, runner) }));
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  });
  afterEach(async () => { archive.close(); await new Promise(resolve => server.close(resolve)); await flushAllJsonStateStores(); fs.rmSync(root, { recursive: true, force: true }); });

  it('总览：环境顺序、落后数、标签、失败原因、可发性都来自真实数据；没变化只回标记', async () => {
    const { status, body } = await call('GET', '/releases/hub?project=p1');
    expect(status).toBe(200);
    expect(body.environments.map((env: any) => env.id)).toEqual(['stage', 'prod', 'cust']);
    expect(body.environments[1]).toMatchObject({ primary: true, commit: shas[0], behind: 2, releasedBy: 'lin' });
    expect(body.environments[0].commit).toBeUndefined();
    expect(body.environments[2]).toMatchObject({ group: 'customer', lastFailure: { reason: '发布脚本拦住了 2 项', blocks: ['索引 a 键不同', '索引 b 键不同'] } });
    const bySha = Object.fromEntries(body.versions.map((version: any) => [version.sha, version]));
    expect(bySha[shas[0]]).toMatchObject({ tag: 'v1.0.0', subject: 'feat: 第一版', releasable: true, envIds: ['prod'] });
    expect(bySha[shas[1]]).toMatchObject({ releasable: false, blockedReason: expect.any(String), failed: ['cust'] });
    expect(bySha[shas[2]]).toMatchObject({ releasable: true, author: 'Lin' });
    expect(body.attention).toEqual([expect.objectContaining({ id: 'fail-cust' })]);
    const again = await call('GET', `/releases/hub?project=p1&since=${body.etag}`);
    expect(again.body).toEqual({ unchanged: true, etag: body.etag, now: expect.any(String) });
  });

  it('来源写清楚：项目总览带着 main 环境现在跑哪一版', async () => {
    const { body } = await call('GET', '/releases/hub?project=p1');
    expect(body.main).toMatchObject({ branchId: 'b1', status: 'running', commit: shas[2] });
    expect((await call('GET', '/releases/hub?project=p2')).body.main).toBeUndefined();
  });

  it('全部项目：每个项目一行 main → 正式环境；客户环境不算正式环境，没接上的排最后', async () => {
    const { status, body } = await call('GET', '/releases/overview');
    expect(status).toBe(200);
    expect(body.projects.map((row: any) => [row.id, row.state])).toEqual([['p1', 'behind'], ['p2', 'unconnected']]);
    expect(body.projects[0]).toMatchObject({ others: 2, main: { status: 'running', releasable: true, version: { sha: shas[2], subject: 'fix: 页面' } }, production: { id: 'prod', behind: 2, version: { sha: shas[0] } } });
    expect(body.recent.map((row: any) => row.runId)).toEqual(['r2', 'r1']);
    addRun('r3', 'prod', shas[2], 'failed', '2026-11-03T00:00:00.000Z', { errorMessage: '磁盘满了' });
    expect((await call('GET', '/releases/overview')).body.projects[0]).toMatchObject({ state: 'failed', production: { failure: { runId: 'r3', reason: '磁盘满了' } } });
    addRun('r4', 'prod', shas[2], 'success', '2026-11-04T00:00:00.000Z');
    expect((await call('GET', '/releases/overview')).body.projects[0].state).toBe('current');
  });

  it('全部项目：项目凭证只看得到自己那个项目', async () => {
    who = { cdsProjectKey: { projectId: 'p2', keyId: 'k' } };
    const { body } = await call('GET', '/releases/overview');
    expect(body.projects.map((row: any) => row.id)).toEqual(['p2']);
    expect(body.recent).toEqual([]);
  });

  it('失败原因：错误里附带的整段输出不重复计数，处理办法用脚本自己写的', () => {
    const tail = 'ssh exec exit=23\n--- stdout(tail) ---\n[拦住] 索引 a 键不同\n[拦住] 索引 b 库里没有\n建议：先迁移索引再重发';
    const logs = ['[拦住] 索引 a 键不同', '[拦住] 索引 b 库里没有', '建议：先迁移索引再重发', tail, `发布脚本执行失败: ${tail}`].map((message, seq) => ({ seq, at: '', level: 'error', message }));
    expect(releaseFailureFacts({ logs: logs as never, errorMessage: tail, failure: { summary: tail, suggestedAction: '核对退出码' } as never }))
      .toEqual({ reason: '发布脚本拦住了 2 项', blocks: ['索引 a 键不同', '索引 b 库里没有'], suggestion: '先迁移索引再重发' });
  });

  it('其他分支的最新一版带提交说明，但不混进版本矩阵；本机没有的提交不拖累其余', async () => {
    git('checkout', '-qb', 'feat/points'); const tip = commit('web/points.tsx', 'p', 'feat: 积分中心'); git('checkout', '-q', 'main');
    state.addBranch({ id: 'b2', projectId: 'p1', branch: 'feat/points', worktreePath: repo, services: {}, status: 'running', githubCommitSha: tip, createdAt: '' } as BranchEntry);
    state.addBranch({ id: 'b3', projectId: 'p1', branch: 'feat/gone', worktreePath: repo, services: {}, status: 'running', githubCommitSha: 'e'.repeat(40), createdAt: '' } as BranchEntry);
    const { body } = await call('GET', '/releases/hub?project=p1');
    expect(body.branches.find((row: any) => row.branch === 'feat/points')).toMatchObject({ sha: tip, subject: 'feat: 积分中心', author: 'Lin', onMain: false });
    expect(body.branches.find((row: any) => row.branch === 'feat/gone')).toMatchObject({ subject: '' });
    expect(body.versions.map((row: any) => row.sha)).toEqual([...shas].reverse());
  });

  it('项目隔离：别的项目密钥看不到、动不了；没有项目身份的 AI 不能建单', async () => {
    who = { cdsProjectKey: { projectId: 'p2', keyId: 'k2' } };
    for (const [method, url, body] of [['GET', '/releases/hub?project=p1'], ['GET', '/releases/history?project=p1'], ['GET', '/releases/runs/r1/logs'], ['GET', `/releases/targets/prod/preview?commit=${shas[2]}`],
      ['POST', '/releases/orders', { projectId: 'p1', commit: shas[2], waves: [['prod']] }], ['POST', '/releases/environments/prod/rollback', { commit: shas[0] }], ['POST', '/releases/environments/cust/index-recheck', {}]] as const) {
      expect((await call(method, url, body)).status, `${method} ${url}`).toBe(403);
    }
    expect(orders.store.list('p1')).toEqual([]);
  });

  it('上线差异：提交、文件、数据库改动、回到旧版', async () => {
    const forward = await call('GET', `/releases/targets/prod/preview?commit=${shas[2]}`);
    expect(forward.body).toMatchObject({ fromCommit: shas[0], backwards: false, migrations: [{ name: 'db/migrations/001.sql' }] });
    expect(forward.body.commits.map((row: any) => row.subject)).toEqual(['fix: 页面', 'feat: 加字段']);
    expect(forward.body.files).toContainEqual({ path: 'web/page.tsx', kind: 'added', area: '页面' });
    addRun('r3', 'prod', shas[2], 'success', '2026-11-03T00:00:00.000Z');
    expect((await call('GET', `/releases/targets/prod/preview?commit=${shas[0]}`)).body).toMatchObject({ backwards: true, commits: expect.any(Array) });
    expect((await call('GET', '/releases/targets/prod/preview?commit=main')).status).toBe(400);
  });

  it('检查：已在线上的跳过，没跑过预发的提醒；不能发的版本直接说明', async () => {
    const { body } = await call('POST', '/releases/orders/preflight', { projectId: 'p1', commit: shas[2], envIds: ['prod'] });
    expect(body.environments[0]).toMatchObject({ skip: false, items: expect.arrayContaining([expect.objectContaining({ id: 'ssh', status: 'pass' }), expect.objectContaining({ id: 'staging', status: 'warn' })]) });
    expect((await call('POST', '/releases/orders/preflight', { projectId: 'p1', commit: shas[0], envIds: ['prod'] })).body.environments[0].skip).toBe(true);
    expect((await call('POST', '/releases/orders/preflight', { projectId: 'p1', commit: shas[1], envIds: ['prod'] })).body.environments[0].items[0]).toMatchObject({ id: 'version', status: 'fail' });
  });

  it('检查：要审批的环境没有留存产物时先说明，回滚不受它影响', async () => {
    const ids = async (commit: string, rollback = false) => ((await call('POST', '/releases/orders/preflight', { projectId: 'p1', commit, envIds: ['prod'], rollback })).body.environments[0].items as any[]);
    addRun('r4', 'prod', shas[2], 'success', '2026-11-04T00:00:00.000Z');
    const resolve = vi.spyOn(orders, 'resolveVersion').mockReturnValue({ ok: true, kind: 'pinned', branchId: 'b1', branchName: 'main', source: {} } as never);
    expect((await ids(shas[0])).some(item => item.id === 'approval-artifact')).toBe(false);
    state.upsertReleaseTarget({ ...state.getReleaseTarget('prod')!, governance: { required: true } as never });
    expect(await ids(shas[0])).toContainEqual(expect.objectContaining({ id: 'approval-artifact', status: 'fail', blocking: true }));
    expect((await ids(shas[0], true)).filter(item => item.status === 'fail')).toEqual([]);
    resolve.mockReturnValue({ ok: false, reason: '没有部署过' } as never);
    expect((await ids(shas[0], true)).filter(item => item.status === 'fail')).toEqual([]);
    expect(await ids(shas[1], true)).toEqual([expect.objectContaining({ id: 'version', status: 'fail', blocking: true })]);
  });

  it('归档：完整输出不受状态库截断影响，记录淘汰后仍能查到摘要和原文', async () => {
    const run = addRun('r9', 'prod', shas[2], 'success', '2026-11-05T00:00:00.000Z');
    for (let seq = 1; seq <= 800; seq += 1) releaseEvents.emitEvent({ type: 'release.log', payload: { releaseId: 'r9', log: { seq, at: '', level: 'info', message: `line ${seq}` } as never } });
    releaseEvents.emitEvent({ type: 'release.status', payload: { releaseId: 'r9', run } });
    const logs = await call('GET', '/releases/runs/r9/logs');
    expect(logs.body).toMatchObject({ complete: true, running: false }); expect(logs.body.logs).toHaveLength(800);
    delete (state.getState() as any).releaseRuns.r9;
    const history = await call('GET', '/releases/history?project=p1&q=prod');
    expect(history.body).toMatchObject({ total: 2, runs: [expect.objectContaining({ releaseId: 'r9', logCount: 800, archive: expect.objectContaining({ location: 'archive' }) }), expect.anything()] });
    expect((await call('GET', '/releases/runs/r9/logs')).body.logs).toHaveLength(800);
    expect((await call('GET', '/releases/history?project=p1&status=failed')).body.runs.map((row: any) => row.releaseId)).toEqual(['r2']);
  });

  it('重新检查把结论记在失败记录上，总览不再当成待处理', async () => {
    expect((await call('POST', '/releases/environments/cust/index-recheck', {})).body.ok).toBe(false); // 那一版没有运行证据
    state.addDeploymentVersion({ id: 'v1', projectId: 'p1', branchId: 'b1', commitSha: shas[1], configHash: 'v1', profiles: [], migrations: [], capabilities: [], createdByRunId: 'b', createdAt: '' } as never);
    expect((await call('POST', '/releases/environments/cust/index-recheck', {})).body.ok).toBe(true);
    expect((await call('GET', '/releases/hub?project=p1')).body.attention).toEqual([]);
  });
});
