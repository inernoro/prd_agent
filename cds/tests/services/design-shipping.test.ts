import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerEventLogSink, ServerEventRecord } from '../../src/services/server-event-log-store.js';
import type { Project, ReleaseRun, ReleaseTarget } from '../../src/types.js';
import { createDesignGitHubAncestry, createDesignPullRequestPaths, createDesignShippingLookup, readDesignProductionRelease } from '../../src/services/design-shipping.js';

const project = 'example';
const mergedCommit = 'a'.repeat(40);
const cdsCommit = 'b'.repeat(40);
const mapCommit = 'c'.repeat(40);
const mergedAt = '2026-12-03T07:00:00.000Z';
const cdsAt = '2026-12-03T09:00:00.000Z';
const mapAt = '2026-12-03T10:00:00.000Z';
const auditRoots: string[] = [];
afterEach(() => auditRoots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

function persistedAudit() {
  const root = mkdtempSync(join(tmpdir(), 'cds-design-shipping-'));
  auditRoots.push(root);
  const file = join(root, 'events.json');
  const read = (): ServerEventRecord[] => JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, '[]', { mode: 0o600 });
  const sink: ServerEventLogSink = {
    record() {},
    recordImmediate: async row => writeFileSync(file, JSON.stringify([...read(), row])),
    findRecent: async filter => read().filter(row => row.projectId === filter?.projectId && row.requestId === filter?.requestId),
  };
  return { sink, read };
}

function setup(paths: string[], production?: { commit: string; at?: string }, mapIncludes = false) {
  const contains = vi.fn(async (_project: string, _merged: string, deployed: string) => deployed === cdsCommit || mapIncludes);
  const locateProduction = vi.fn(() => production);
  const lookup = createDesignShippingLookup({
    merges: async () => new Map([[2162, { state: 'merged', mergedAt, commit: mergedCommit }]]),
    paths: async () => paths,
    cdsAt: () => cdsAt,
    production: locateProduction,
    applicationRoots: () => ['project-app'],
    contains,
  });
  return { locateProduction, contains, shipping: async () => (await lookup(project, [2162],
    { commit: cdsCommit, url: 'https://cds.example.test' })).pullRequests.get(2162) };
}

describe('设计稿的应用上线状态', () => {
  it('前端 PR 查不到正式发布时，CDS 自身更新不能证明 MAP 已上线', async () => {
    const { shipping, contains } = setup(['prd-admin/src/hosting.tsx', 'changelogs/release.md']);
    const result = await shipping();
    expect(result).not.toHaveProperty('included');
    expect(result).toMatchObject({ state: 'merged', deployments: [{ app: 'prd-admin', state: 'unknown' }] });
    expect(contains).not.toHaveBeenCalled();
  });

  it('前端只核对项目正式发布的提交并使用其上线时间', async () => {
    const { shipping, contains } = setup(['prd-admin/src/hosting.tsx'], { commit: mapCommit, at: mapAt }, true);
    expect(await shipping()).toMatchObject({ included: true, deployedAt: mapAt, deployments: [{ app: 'prd-admin', state: 'live' }] });
    expect(contains.mock.calls.map(([, , deployed]) => deployed)).toEqual([mapCommit]);
  });

  it('混合 PR 保留每个应用的状态，直到各正式部署都包含该 PR', async () => {
    const paths = ['cds/web/src/pages/Design.tsx', 'prd-api/src/Endpoint.cs', 'prd-admin/src/hosting.tsx'];
    expect(await setup(paths).shipping()).toMatchObject({ deployments: [
      { app: 'cds', state: 'live' }, { app: 'prd-admin', state: 'unknown' }, { app: 'prd-api', state: 'unknown' },
    ] });
    expect(await setup(paths).shipping()).not.toHaveProperty('included');
    expect(await setup(paths, { commit: mapCommit, at: mapAt }).shipping()).toMatchObject({ included: false, deployments: [
      { app: 'cds', state: 'live' }, { app: 'prd-admin', state: 'pending' }, { app: 'prd-api', state: 'pending' },
    ] });
    expect(await setup(paths, { commit: mapCommit, at: mapAt }, true).shipping()).toMatchObject({ included: true, deployedAt: mapAt });
  });

  it('任一应用确认未上线时，即使别的应用查不到也判整体未上线', async () => {
    const { contains, shipping } = setup(['cds/web/src/pages/Design.tsx', 'prd-admin/src/hosting.tsx']);
    contains.mockResolvedValue(false);
    expect(await shipping()).toMatchObject({ included: false, deployments: [
      { app: 'cds', state: 'pending' }, { app: 'prd-admin', state: 'unknown' },
    ] });
  });

  it('CDS 单应用仍用主站构建，桌面端不能使用同项目的 Web 发布', async () => {
    const { shipping, locateProduction } = setup(['cds/src/server.ts'], { commit: mapCommit, at: mapAt });
    expect(await shipping()).toMatchObject({ included: true, deployedAt: cdsAt, deployments: [{ app: 'cds', state: 'live' }] });
    expect(locateProduction).not.toHaveBeenCalled();
    expect(await setup(['prd-desktop/src/client.rs'], { commit: mapCommit, at: mapAt }, true).shipping()).toMatchObject({
      deployments: [{ app: 'prd-desktop', state: 'unknown' }],
    });
  });

  it('新增的项目应用无正式部署证据时，已上线的 CDS 不能替它通过', async () => {
    const result = await setup(['cds/web/route.tsx', 'project-app/index.ts'], { commit: mapCommit, at: mapAt }, true).shipping();
    expect(result).not.toHaveProperty('included');
    expect(result).toMatchObject({ deployments: [{ app: 'cds', state: 'live' }, { app: 'project-app', state: 'unknown' }] });
  });

  it('生产查证只用同项目的正式主目标，临时发布和中断的发布不能证明上线', () => {
    const target = { id: 'production', projectId: project, environment: 'production', type: 'ssh', isEnabled: true, isCanonical: true } as ReleaseTarget;
    const successful = { projectId: project, commitSha: mapCommit, artifact: { commitSha: mapCommit }, targetId: target.id,
      status: 'success', finishedAt: mapAt } as ReleaseRun;
    const staging = { ...target, id: 'staging', environment: 'staging' as const };
    const state = { getProject: () => ({ id: project, githubRepoFullName: 'fixture/app' }) as Project,
      getReleaseTargets: vi.fn(() => [staging, { ...target, id: 'extra', isCanonical: false }, target]),
      getReleaseRuns: vi.fn(() => [successful]) };
    expect(readDesignProductionRelease(state, project)).toEqual({ commit: mapCommit, at: mapAt });
    expect(state.getReleaseRuns).toHaveBeenCalledWith({ projectId: project, targetId: 'production' });
    state.getReleaseRuns.mockReturnValueOnce([{ ...successful, status: 'running' }, successful]);
    expect(readDesignProductionRelease(state, project)).toBeUndefined();
    state.getReleaseRuns.mockReturnValueOnce([{ ...successful, status: 'failed', autoRestoredAt: cdsAt }, successful]);
    expect(readDesignProductionRelease(state, project)).toEqual({ commit: mapCommit, at: cdsAt });
    state.getReleaseTargets.mockReturnValueOnce([staging, { ...target, projectId: 'another' }]);
    expect(readDesignProductionRelease(state, project)).toBeUndefined();
  });

  it('合并稿件的完整文件列表包含重命名前后应用并复用已核对结果', async () => {
    const state = { getProject: () => ({ id: project, githubRepoFullName: 'fixture/app', githubInstallationId: 6 }) as Project };
    const github = { getInstallationToken: vi.fn(async () => 'fixture-token') };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(JSON.stringify([{
      filename: 'prd-admin/src/view.tsx', previous_filename: 'cds/web/src/view.tsx',
    }]), { headers: { link: '<next>; rel="next"' } })).mockResolvedValueOnce(new Response(JSON.stringify([{ filename: 'prd-api/src/Version.cs' }])));
    const audit = persistedAudit();
    const paths = createDesignPullRequestPaths(state, github, fetch, audit.sink);
    expect(await paths(project, 2162, mergedCommit)).toEqual(['prd-admin/src/view.tsx', 'cds/web/src/view.tsx', 'prd-api/src/Version.cs']);
    expect(await paths(project, 2162, mergedCommit)).toHaveLength(3);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://api.github.com/repos/fixture/app/pulls/2162/files?per_page=100&page=1',
      'https://api.github.com/repos/fixture/app/pulls/2162/files?per_page=100&page=2',
    ]);
    expect(github.getInstallationToken).toHaveBeenCalledTimes(1);
    expect(github.getInstallationToken).toHaveBeenCalledWith(6);
    const rows = audit.read();
    expect(rows).toHaveLength(2);
    expect(rows.map(row => row.details?.attempt)).toEqual([1, 2]);
    expect(rows.every(row => row.operationId === rows[0].operationId && row.details?.localDecision === 'success')).toBe(true);
  });

  it('GitHub 拒绝、解析失败、未响应可回读，未留证不作上线判定', async () => {
    const state = { getProject: () => ({ id: project, githubRepoFullName: 'fixture/app', githubInstallationId: 6 }) as Project };
    const github = { getInstallationToken: async () => 'fixture-token' };
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ message: 'denied token=fixture-token', email: 'person@example.com' },
        { status: 403, headers: { 'x-github-request-id': 'FIXTURE-403' } }))
      .mockResolvedValueOnce(new Response('non-JSON err'))
      .mockRejectedValueOnce(new Error('network fixture-token'));
    const audit = persistedAudit();
    const paths = createDesignPullRequestPaths(state, github, fetch, audit.sink);
    for (const number of [1, 2, 3]) expect(await paths(project, number, mergedCommit)).toBeUndefined();
    expect(audit.read().map(row => row.details)).toMatchObject([
      { localDecision: 'http-forbidden', responseReceived: true, httpStatus: 403, upstreamRequestId: 'FIXTURE-403' },
      { localDecision: 'invalid-json', responseReceived: true, httpStatus: 200 },
      { localDecision: 'no-response', responseReceived: false, httpStatus: null },
    ]);
    expect(audit.read()[0].details?.snapshot).toContain('denied');
    expect(JSON.stringify(audit.read())).not.toMatch(/fixture-token|person@example.com/);
    expect(await createDesignPullRequestPaths(state, github, fetch)(project, 4, mergedCommit)).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('缺少本地生产提交时核对同仓 GitHub 提交关系，忽略身份不符的回执', async () => {
    const state = { getProject: () => ({ id: project, githubRepoFullName: 'fixture/app', githubInstallationId: 6 }) as Project };
    const github = { getInstallationToken: vi.fn(async () => 'fixture-token') };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      status: 'diverged', base_commit: { sha: mergedCommit }, merge_base_commit: { sha: cdsCommit },
    })).mockResolvedValueOnce(Response.json({ status: 'ahead', base_commit: { sha: mapCommit }, merge_base_commit: { sha: mergedCommit } }));
    const audit = persistedAudit();
    const compare = createDesignGitHubAncestry(state, github, fetch, audit.sink);
    expect(await compare(project, mergedCommit, mapCommit)).toBe(false);
    expect(await compare(project, mergedCommit, mapCommit)).toBe(false);
    expect(await compare(project, mergedCommit, cdsCommit)).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(audit.read().map(row => row.details?.localDecision)).toEqual(['success', 'invalid-result']);
  });
});
