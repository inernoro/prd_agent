import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { runningCommitSha, branchVersionFacts, confirmedRunningRevisionSha, matchesServingDeployment } from '../../src/services/running-version.js';
import type { BranchEntry, DeploymentRun, DeploymentVersion } from '../../src/types.js';
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const branch = (extra = {}) => ({ id: 'lab-main', projectId: 'lab', status: 'running', githubCommitSha: B, ciTargetSha: B, ciImageStatus: 'failed', currentVersionId: 'vA', services: { web: { profileId: 'web', status: 'running', deployedImage: `ghcr.io/test/lab:sha-${A}` } }, ...extra }) as unknown as BranchEntry;
const version = { id: 'vA', projectId: 'lab', branchId: 'lab-main', commitSha: A, profiles: [{ profileId: 'web', artifactImage: 'managed:immutable-A' }] } as DeploymentVersion;
describe('运行版本只由真实产物证明', () => {
  it('静态部署读取实际导出记录的提交，拒绝与运行身份不符的旧记录', () => {
    const image = 'sha256:' + '1'.repeat(64);
    const site = { id: 'static:one', projectId: 'lab', branchId: 'lab-main', serviceName: 'live', profileId: 'web', image, revision: A };
    const serve = (patch = {}) => branch({ services: { web: { profileId: 'web', runtimeKind: 'static', status: 'running',
      containerName: 'live', containerId: site.id, deployedImage: image, staticWeb: { ...site, ...patch } } } });
    expect(runningCommitSha(serve())).toBe(A);
    expect(confirmedRunningRevisionSha(serve())).toBe(A);
    for (const patch of [{ id: 'static:other' }, { image: '' }, { projectId: 'other' }, { branchId: 'other' },
      { profileId: 'other' }, { serviceName: 'old' }, { revision: A.slice(0, 7) }]) {
      const stale = serve(patch);
      stale.services.web.sourceCommitSha = B;
      expect(runningCommitSha(stale)).toBeUndefined();
      expect(confirmedRunningRevisionSha(stale)).toBeUndefined();
    }
  });
  it('全部服务复用旧提交时须先证明文件树相同，并持续核对部署清单', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cds-version-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c',
      'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root }).toString().trim();
    try {
      git('init', '-q');
      git('commit', '--allow-empty', '-qm', '源提交');
      const source = git('rev-parse', 'HEAD');
      git('commit', '--allow-empty', '-qm', '等价合并');
      const target = git('rev-parse', 'HEAD');
      writeFileSync(join(root, 'new.txt'), 'new');
      git('add', 'new.txt');
      git('commit', '-qm', '另一版本');
      const other = git('rev-parse', 'HEAD');
      const profiles = [{ profileId: 'web', artifactKind: 'prebuilt-image', reusable: true,
        artifactImage: `ghcr.io/test/web:sha-${source}@sha256:${'c'.repeat(64)}` }];
      const live = branch({ currentVersionId: 'v', lastDeploymentRunId: 'r' });
      live.services.web.deployedImage = profiles[0].artifactImage;
      const verified = (commitSha: string) => matchesServingDeployment(live,
        { id: 'r', branchId: live.id, projectId: live.projectId, status: 'running', phase: 'complete',
          finishedAt: new Date().toISOString(), versionId: 'v', commitSha } as DeploymentRun,
        { ...version, id: 'v', createdByRunId: 'r', commitSha, profiles } as DeploymentVersion, root);
      expect(verified(other)).toBe(false);
      expect(verified(target)).toBe(false);
      await vi.waitFor(() => expect(verified(target)).toBe(true), { timeout: 4000 });
      expect(verified(other)).toBe(false);
      const retained = { ...version, id: 'v', createdByRunId: 'r', commitSha: target, profiles } as DeploymentVersion;
      const current = { ...live, githubCommitSha: target, ciTargetSha: target };
      expect(matchesServingDeployment(current, undefined, retained, root)).toBe(true);
      expect(matchesServingDeployment(current, undefined, retained)).toBe(false);
      expect(matchesServingDeployment({ ...current, githubCommitSha: other, ciTargetSha: other },
        undefined, { ...retained, commitSha: other }, root)).toBe(false);
      expect(runningCommitSha(live)).toBe(source);
      live.services.web.status = 'stopped';
      expect(verified(target)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('增量部署按这一轮全部服务的摘要核对，保留服务各自的真实提交', () => {
    const profiles = ['api', 'admin', 'gateway', 'serve', 'web', 'design'].map(profileId => ({
      profileId, artifactKind: 'prebuilt-image', reusable: true,
      artifactImage: `ghcr.io/test/${profileId}:sha-${profileId === 'admin' ? B : A}@sha256:${'c'.repeat(64)}`,
    }));
    const run = { id: 'run', branchId: 'lab-main', projectId: 'lab', status: 'running', phase: 'complete',
      finishedAt: '2026-12-15T09:46:19Z', versionId: 'vB', commitSha: B } as DeploymentRun;
    const manifest = { ...version, id: 'vB', createdByRunId: run.id, commitSha: B, profiles } as DeploymentVersion;
    const live = branch({ currentVersionId: 'vB', lastDeploymentRunId: run.id, services: Object.fromEntries(
      profiles.map(p => [p.profileId, { profileId: p.profileId, status: 'running', deployedImage: p.artifactImage }]),
    ) });
    expect(runningCommitSha(live)).toBeUndefined();
    expect(matchesServingDeployment(live, run, manifest)).toBe(true);
    expect(matchesServingDeployment(live, undefined, manifest)).toBe(true);
    expect(matchesServingDeployment(live, { ...run, status: 'failed' }, manifest)).toBe(false);
    for (const patch of [{ currentVersionId: 'stale' }, { lastDeploymentRunId: 'new-run' },
      { githubCommitSha: A }, { ciTargetSha: A }, { pinnedCommit: A }, { status: 'idle' }] as const) {
      expect(matchesServingDeployment({ ...live, ...patch }, undefined, manifest)).toBe(false);
    }
    expect(matchesServingDeployment(live, undefined, { ...manifest, projectId: 'other' })).toBe(false);
    expect(matchesServingDeployment(live, undefined, { ...manifest, createdByRunId: '' })).toBe(false);
    expect(matchesServingDeployment(live, { ...run, finishedAt: undefined }, manifest)).toBe(false);
    expect(matchesServingDeployment(live, run, { ...manifest, branchId: 'another' })).toBe(false);
    expect(matchesServingDeployment(live, run, { ...manifest, profiles: manifest.profiles.slice(1) })).toBe(false);
    live.services.api.deployedImage = profiles[0].artifactImage.replace(/c{64}$/, 'd'.repeat(64));
    expect(matchesServingDeployment(live, run, manifest)).toBe(false);
    expect(matchesServingDeployment(live, undefined, manifest)).toBe(false);
  });
  it('同步快照可复核已冻结的源码提交，同时保留旧镜像专用查询语义', () => {
    const b = branch({ services: { web: { profileId: 'web', status: 'running', deployedImage: 'node:22', sourceCommitSha: A } } });
    expect(confirmedRunningRevisionSha(b)).toBe(A); expect(runningCommitSha(b)).toBeUndefined();
  });
  it('同步快照拒绝未知、混合版本和托管配置指纹', () => {
    const b = branch(); b.services.api = { ...b.services.web, profileId: 'api', deployedImage: 'node:22', sourceCommitSha: B };
    expect(confirmedRunningRevisionSha(b)).toBeUndefined(); b.services.api.sourceCommitSha = A;
    expect(confirmedRunningRevisionSha(b)).toBe(A); b.services.api.sourceCommitSha = undefined;
    expect(confirmedRunningRevisionSha(b)).toBeUndefined();
    b.services.api.deployedImage = `cds-managed/lab:sha-${A}`; b.services.api.sourceCommitSha = A;
    expect(confirmedRunningRevisionSha(b)).toBeUndefined();
  });
  it('失败推送 B 不会冒充运行 A，API 同时给出目标 B', () => {
    expect(branchVersionFacts(branch())).toEqual({ runningCommitSha: A, targetCommitSha: B });
  });
  it('回滚到 A 后即使仓库仍 B 也只显示 A', () => {
    expect(runningCommitSha(branch({ ciImageStatus: 'ready' }), version)).toBe(A);
  });
  it('分支版本匹配也不能证明无提交号的服务产物', () => {
    const b = branch({ services: { web: { profileId: 'web', status: 'running', deployedImage: 'managed:immutable-A' } } });
    expect(runningCommitSha(b, version)).toBeUndefined();
    expect(runningCommitSha(b)).toBeUndefined();
    expect(runningCommitSha(b, { ...version, branchId: 'other' })).toBeUndefined();
  });
  it('只部署源码服务 B 后，同名基础镜像不能证明 A 已重启', () => {
    const b = branch({ services: {
      web: { profileId: 'web', status: 'running', deployedImage: 'node:22' },
      api: { profileId: 'api', status: 'running', deployedImage: 'node:22' },
    } });
    const latest = { ...version, commitSha: B, profiles: ['web', 'api'].map(profileId => ({ profileId, artifactImage: 'node:22', artifactKind: 'legacy-runtime' })) } as DeploymentVersion;
    expect(runningCommitSha(b, latest)).toBeUndefined();
    expect(runningCommitSha(b, latest, 'web')).toBeUndefined();
  });
  it('服务分别运行 A/B 时分支不谎报统一版本，服务角标各取自身', () => {
    const b = branch();
    b.services.api = { ...b.services.web, profileId: 'api', deployedImage: `ghcr.io/test/lab:sha-${B}` };
    expect(runningCommitSha(b)).toBeUndefined();
    expect(runningCommitSha(b, undefined, 'web')).toBe(A);
    expect(runningCommitSha(b, undefined, 'api')).toBe(B);
  });
  it('托管应用的构建指纹不被当成 Git 提交', () => {
    const b = branch({ services: { web: { profileId: 'web', status: 'running', deployedImage: `cds-managed/lab-web:sha-${A}` } } });
    expect(branchVersionFacts(b)).toEqual({ runningCommitSha: null, targetCommitSha: B });
  });
  it('停止后保留历史镜像不代表还在运行，缺证据保持未知', () => {
    const b = branch(); b.services.web.status = 'stopped';
    expect(runningCommitSha(b, version)).toBeUndefined();
    b.services.web.status = 'running'; b.services.web.deployedImage = 'latest';
    expect(runningCommitSha(b, version)).toBeUndefined();
  });
});
