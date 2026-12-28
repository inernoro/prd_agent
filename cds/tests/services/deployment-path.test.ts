import { describe, expect, it } from 'vitest';
import { deploymentPath } from '../../src/services/deployment-path.js';
import type { DeploymentRun } from '../../src/types.js';

function stopped(code: string, reason = 'access-denied', runs = 1): DeploymentRun {
  const id = 'dr_abc';
  const phase = 'artifact-wait-ended';
  const at = '2026-12-14T01:40:15Z';
  return {
    id, projectId: 'example', branchId: 'feature', trigger: 'manual', status: 'failed',
    phase, startedAt: at, updatedAt: at, seq: runs, firstEventSeq: 1,
    failure: { code, owner: 'cds', retryable: true, phase, summary: 'private upstream text', evidenceRefs: [] },
    events: Array.from({ length: runs }, (_, n) => ({
      seq: n + 1, at, level: 'warn', phase: 'artifact-check', status: 'queued', message: 'private log',
      detail: { reason, runId: id, pullRequests: 1, pullsSucceeded: 0, reusedImages: 0, stepsMs: { pull: 1900 },
        profileIds: ['api-example'], executorId: 'local', signals: [] },
    })),
  };
}

describe('deployment interruption evidence', () => {
  it('distinguishes a rejected local candidate from an upstream failure without disclosing registry output', () => {
    const run = stopped('deployment.artifact_conflict', 'revision-mismatch');
    run.events[0].detail!.conflict = { kind: 'inputs-different', candidate: 'pending-local',
      revision: 'a'.repeat(40), raw: 'private registry output' };
    const path = deploymentPath(run)!;
    expect(path.nodes.map(n => n.state)).toEqual(['received', 'unknown', 'blocked', 'not-started', 'not-started']);
    expect(path.service).toBe('api-example');
    expect(path.handler).toContain('CDS 运维');
    expect(path.evidence).toContain('构建输入不同');
    expect(path.evidence).toContain('aaaaaaaaaa');
    expect(JSON.stringify(path)).not.toContain('private');
    const old = deploymentPath(stopped('deployment.artifact_wait_timeout', 'revision-mismatch'))!;
    expect(old.title).toContain('未能确认');
    expect(old.evidence).not.toContain('构建输入不同');
  });
  it('blocks at storage before image verification and trusts only the matching attempt for late failures', () => {
    const run = stopped('config.storage.contract_required');
    run.phase = run.failure!.phase = 'storage-preflight';
    const detail = run.events[0].detail!;
    detail.runId = 'another';
    const path = deploymentPath(run)!;
    expect(path.nodes.map(n => n.state)).toEqual(['received', 'blocked', 'not-started', 'not-started', 'not-started']);
    expect(path.nodes[1].label).toBe('存储挂载');
    expect(path.nodes[2].label).toBe('镜像核验');
    expect(path.service).toBeUndefined();
    expect(path.evidence).toContain('归属声明');
    expect(JSON.stringify(path)).not.toContain('private');

    run.phase = run.failure!.phase = 'deploy';
    Object.assign(detail, { runId: run.id, outcome: 'ready', requiredProfiles: 2, checkpointedProfiles: 1 });
    const later = deploymentPath(run)!;
    expect(later.nodes.map(n => n.state)).toEqual(['received', 'observed', 'blocked', 'unknown', 'unknown']);
    expect(later.evidence).not.toContain('核验已通过');
    expect(later.service).toBeUndefined();
  });

  it('只用本次部署最后一轮的清单证据，区分拉取与权限拒绝', () => {
    const run = stopped('deployment.artifact_verification_stalled', 'verification-unavailable');
    const detail = run.events[0].detail!;
    Object.assign(detail, { outcome: 'waiting', lastStep: 'authorize', stepsMs: { daemon: 249, authorize: 4143 },
      signals: ['registry-manifest-unavailable', 'private output'], pullRequests: 0 });
    const path = deploymentPath(run)!;
    expect(path.title).toContain('镜像清单');
    expect(path.nodes[2].state).toBe('blocked');
    expect(path.evidence).toContain('4143');
    expect(path.evidence).not.toContain('认证失败');
    expect(JSON.stringify(path)).not.toContain('private');
    for (const patch of [{ runId: 'dr_other' }, { lastStep: 'pull' }, { signals: [] },
      { outcome: 'ready' }, { stepsMs: { authorize: -1 } }, { pullRequests: 1 }]) {
      run.events[0].detail = { ...detail, ...patch };
      expect(deploymentPath(run)!.title).not.toContain('镜像清单');
    }
  });

  it('separates credential failure from a CI verdict and keeps diagnostics independent of owner', () => {
    const path = deploymentPath(stopped('registry.authentication_required'))!;
    expect(path.nodes.map(n => n.state)).toEqual(['received', 'unknown', 'blocked', 'not-started', 'not-started']);
    expect(path).toMatchObject({ service: 'api-example', executor: 'local', handler: 'CDS 管理员与项目管理员', eventSeq: 1 });
    expect(path.evidence).toContain('认证凭据');
    expect(JSON.stringify(path)).not.toContain('private');
    expect(deploymentPath(stopped('registry.access_denied'))?.title).toBe('镜像仓库拒绝访问');
  });

  it('does not recategorize old timeouts even when every retained pull failed', () => {
    const run = stopped('deployment.artifact_verification_stalled', 'verification-unavailable', 18);
    const before = structuredClone(run);
    const path = deploymentPath(run)!;
    expect(path.title).toBe('镜像拉取未成功');
    expect(path.evidence).toContain('18 次，成功 0 次');
    expect(path.evidence).toContain('不足以确定根因');
    expect(run).toEqual(before);
    run.events.push({ ...run.events[0], detail: { runId: 'another', reason: 'access-denied' } });
    expect(deploymentPath(run)).toEqual(path);
    run.events = [ { ...run.events[0], detail: { ...run.events[0].detail, reason: 'access-denied' } } ];
    expect(deploymentPath(run)?.title).toBe('镜像拉取未成功');
    run.events = [];
    expect(deploymentPath(run)?.title).toBe('镜像核验超时');
  });

  it('distinguishes capacity, receipts, missing artifacts, CI and readiness', () => {
    const code = 'deployment.artifact_verification_stalled';
    expect(deploymentPath(stopped(code, 'cache-budget'))?.title).toContain('额度');
    const pending = stopped(code, 'verification-unavailable');
    pending.events[0].detail!.signals = ['pull-result-unknown'];
    expect(deploymentPath(pending)?.title).toBe('镜像拉取结果未确认');
    expect(deploymentPath(stopped('deployment.artifact_wait_timeout', 'missing'))?.handler).toContain('项目构建');
    expect(deploymentPath(stopped('upstream.ci.build_failed', 'missing'))?.nodes[1].state).toBe('blocked');
    const run = stopped('runtime.readiness.timeout');
    run.phase = run.failure!.phase = 'ready';
    expect(deploymentPath(run)?.nodes.at(-1)?.state).toBe('blocked');
    expect(deploymentPath(run)?.service).toBeUndefined();
    run.failure!.code = 'runtime.memory.oom';
    expect(deploymentPath(run)?.title).toContain('内存不足');
    run.failure!.code = 'runtime.process.crashed';
    expect(deploymentPath(run)?.title).toContain('进程异常退出');
    expect(deploymentPath({ ...run, status: 'running' })).toBeUndefined();
  });
});
