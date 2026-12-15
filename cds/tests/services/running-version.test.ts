import { describe, it, expect } from 'vitest';
import { runningCommitSha, branchVersionFacts, confirmedRunningRevisionSha, matchesServingDeployment } from '../../src/services/running-version.js';
import type { BranchEntry, DeploymentRun, DeploymentVersion } from '../../src/types.js';
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const branch = (extra = {}) => ({ id: 'lab-main', projectId: 'lab', status: 'running', githubCommitSha: B, ciTargetSha: B, ciImageStatus: 'failed', currentVersionId: 'vA', services: { web: { profileId: 'web', status: 'running', deployedImage: `ghcr.io/test/lab:sha-${A}` } }, ...extra }) as unknown as BranchEntry;
const version = { id: 'vA', projectId: 'lab', branchId: 'lab-main', commitSha: A, profiles: [{ profileId: 'web', artifactImage: 'managed:immutable-A' }] } as DeploymentVersion;
describe('运行版本只由真实产物证明', () => {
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
    expect(matchesServingDeployment(live, { ...run, finishedAt: undefined }, manifest)).toBe(false);
    expect(matchesServingDeployment(live, run, { ...manifest, branchId: 'another' })).toBe(false);
    expect(matchesServingDeployment(live, run, { ...manifest, profiles: manifest.profiles.slice(1) })).toBe(false);
    live.services.api.deployedImage = profiles[0].artifactImage.replace(/c{64}$/, 'd'.repeat(64));
    expect(matchesServingDeployment(live, run, manifest)).toBe(false);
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
