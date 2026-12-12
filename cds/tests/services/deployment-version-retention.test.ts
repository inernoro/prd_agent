import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DeploymentVersionService } from '../../src/services/deployment-version.js';
import { StateService } from '../../src/services/state.js';
import type { BranchEntry, BuildProfile, DeploymentVersion } from '../../src/types.js';

/**
 * 部署版本保留策略回归。
 *
 * 事故（2026-12-02，项目 prd-agent）：版本记录正好 100 条且全部在用，部署事件写着
 * 「已生成不可变部署版本」，随后查询这个版本却是 404。新版本写入后立刻触发清理，
 * 而分支和部署记录要等写入返回之后才会引用它，于是它成了唯一可删的那条。
 */
const LIMIT = 100;

describe('部署版本保留策略', () => {
  let tmpDir: string;
  let state: StateService;
  let service: DeploymentVersionService;
  let clock: number;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-version-retention-'));
    state = new StateService(path.join(tmpDir, 'state.json'));
    state.load();
    state.addProject({ id: 'p1', slug: 'p1', name: 'P1' } as any);
    clock = Date.parse('2026-12-01T00:00:00.000Z');
    service = new DeploymentVersionService(state, () => new Date(clock += 60_000));
  });

  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  function addBranch(id: string): BranchEntry {
    const branch: BranchEntry = {
      id, projectId: 'p1', branch: `feat/${id}`, worktreePath: `/tmp/${id}`,
      status: 'running', createdAt: '2026-12-01T00:00:00.000Z', services: {},
    };
    state.addBranch(branch);
    return state.getBranch(id)!;
  }

  function createVersion(branch: BranchEntry, seed: number): DeploymentVersion {
    const commitSha = seed.toString(16).padStart(40, '0');
    const profile: BuildProfile = {
      id: 'web', projectId: 'p1', name: 'Web', dockerImage: `ghcr.io/acme/web:sha-${commitSha}`,
      workDir: '.', command: 'node server.js', containerPort: 3000, prebuiltImage: true,
    };
    return service.create({
      projectId: 'p1', branchId: branch.id, commitSha, configHash: 'a'.repeat(64),
      profiles: [profile], branch, createdByRunId: `dr_${seed}`,
    });
  }

  /** 与部署收尾同序：先拿到版本，再写进分支。 */
  function deploy(branch: BranchEntry, seed: number): DeploymentVersion {
    const version = createVersion(branch, seed);
    branch.currentVersionId = version.id;
    return version;
  }

  function fillWithVersionsInUse(): { branches: BranchEntry[]; versions: DeploymentVersion[] } {
    const branches = Array.from({ length: LIMIT }, (_, i) => addBranch(`b${i}`));
    return { branches, versions: branches.map((branch, i) => deploy(branch, i + 1)) };
  }

  it('100 条旧版本全部在用时，新版本和旧版本都必须留下，重启后仍在', async () => {
    const { versions } = fillWithVersionsInUse();
    const fresh = deploy(addBranch('fresh'), 1000);

    expect(state.getDeploymentVersion(fresh.id)).toEqual(fresh);
    expect(versions.filter((version) => !state.getDeploymentVersion(version.id))).toEqual([]);
    expect(state.getDeploymentVersions({ projectId: 'p1' })).toHaveLength(LIMIT + 1);

    await state.flush();
    const reloaded = new StateService(path.join(tmpDir, 'state.json'));
    reloaded.load();
    expect(reloaded.getDeploymentVersion(reloaded.getBranch('fresh')!.currentVersionId!)).toEqual(fresh);
  });

  it('超出只是暂时的：引用解除后，下一次写入收回到上限，删的是旧版本', () => {
    const { branches, versions } = fillWithVersionsInUse();
    deploy(addBranch('fresh'), 1000);
    branches[0].currentVersionId = undefined;
    branches[1].currentVersionId = undefined;

    const next = deploy(addBranch('next'), 1001);

    expect(state.getDeploymentVersion(next.id)).toBeDefined();
    expect(state.getDeploymentVersion(versions[0].id)).toBeUndefined();
    expect(state.getDeploymentVersion(versions[1].id)).toBeUndefined();
    expect(state.getDeploymentVersions({ projectId: 'p1' })).toHaveLength(LIMIT);
  });

  it('宿主时钟回拨让新版本看起来最旧时，也不能删掉它', () => {
    const branch = addBranch('b');
    for (let seed = 1; seed <= LIMIT; seed += 1) createVersion(branch, seed);
    clock = Date.parse('2026-01-01T00:00:00.000Z');

    const fresh = deploy(branch, 1000);

    expect(state.getDeploymentVersion(fresh.id)).toBeDefined();
    expect(state.getDeploymentVersions({ projectId: 'p1' })).toHaveLength(LIMIT);
  });

  it('复制集成员正在运行的历史版本不能被删', () => {
    const branch = addBranch('b');
    const memberVersion = createVersion(branch, 1);
    const unused = createVersion(branch, 2);
    branch.replicaSets = {
      web: {
        profileId: 'web', enabled: true, primaryWeight: 50,
        members: [{
          id: 'res-1', versionId: memberVersion.id, weight: 50, image: memberVersion.profiles[0].artifactImage,
          status: 'running', dbMode: 'shared', createdAt: memberVersion.createdAt,
        }],
      },
    };
    for (let seed = 3; seed <= LIMIT + 1; seed += 1) createVersion(branch, seed);

    expect(state.getDeploymentVersion(memberVersion.id)).toBeDefined();
    expect(state.getDeploymentVersion(unused.id)).toBeUndefined();
  });

  it('已指向缺失版本的分支，重新部署同一提交后由真实部署恢复为同一个版本号', () => {
    fillWithVersionsInUse();
    const branch = addBranch('dangling');
    const lost = deploy(branch, 1000);
    delete state.getState().deploymentVersions![lost.id];
    expect(state.getDeploymentVersion(branch.currentVersionId!)).toBeUndefined();

    const restored = deploy(branch, 1000);

    expect(restored.id).toBe(lost.id);
    expect(state.getDeploymentVersion(branch.currentVersionId!)).toEqual(restored);
    expect(restored.createdAt > lost.createdAt).toBe(true);
  });
});
