import { describe, expect, it } from 'vitest';
import {
  classifyDeploymentFailure, deploymentRunForDisplay, storageDeclarationFailure,
  storageDeclarationFailureByCode, storageDeclarationReason,
} from '../../src/services/deployment-failure-classifier.js';
import { UnsafeDeploymentStorageError } from '../../src/services/deployment-storage-plan.js';
import type { DeploymentRun } from '../../src/types.js';

function runWithError(message: string, detail?: Record<string, unknown>): DeploymentRun {
  return {
    id: 'dr_1', projectId: 'p1', branchId: 'b1', trigger: 'manual', status: 'building', phase: 'build',
    seq: 2, firstEventSeq: 1, startedAt: 't', updatedAt: 't', operationId: 'op_1',
    events: [
      { seq: 1, at: 't', phase: 'accepted', level: 'info', status: 'pending', message: 'accepted' },
      { seq: 2, at: 't', phase: 'build-api', level: 'error', status: 'error', message, detail, evidenceRefs: ['container:b1:api'] },
    ],
  };
}

describe('classifyDeploymentFailure', () => {
  const wait = '部署阶段等待超时，旧服务保持可用';
  const artifact = '本地产物的实际提交、平台或访问无法确认，请检查执行器或重新生成该版本';

  it.each([
    ['api: ' + wait + '\nweb: ' + wait, 'cds.phase.wait_timeout', '执行槽'],
    ['web: ' + artifact, 'cds.artifact.unconfirmed', '目标提交'],
  ])('identifies a final admission result and projects old reports without modifying them (%s)', (message, code, action) => {
    const run = runWithError('previous attempt: exit code 1');
    const result = classifyDeploymentFailure({ message, phase: 'ready', run });
    expect(result).toMatchObject({ code, owner: 'cds', retryable: true, summary: message });
    expect(result.suggestedAction).toContain(action);
    run.status = 'failed';
    run.failure = { ...result, code: 'deploy.unknown', owner: 'unknown', suggestedAction: undefined };
    const old = structuredClone(run);
    expect(deploymentRunForDisplay(run).failure).toEqual(result);
    expect(run).toEqual(old);
    run.failure.code = 'runtime.readiness.timeout';
    expect(deploymentRunForDisplay(run)).toBe(run);
  });

  it('ignores quoted errors, mixed outcomes, intermediate events and unrelated phases', () => {
    for (const message of ['api: ' + wait + '\nweb: ' + artifact, '日志片段 ' + wait, wait + '\n恢复后另有错误']) {
      expect(classifyDeploymentFailure({ message, phase: 'ready', run: runWithError(artifact) }).code).toBe('deploy.unknown');
    }
    expect(classifyDeploymentFailure({ message: wait, phase: 'build' }).code).toBe('deploy.unknown');
  });

  it.each([
    ['storage-bind-pin-required', 'config.storage.bind_pin_required'],
    ['storage-contract-required', 'config.storage.contract_required'],
    ['storage-contract-invalid', 'config.storage.contract_invalid'],
    ['storage-policy-invalid', 'config.storage.policy_invalid'],
    ['volume-is-host-path', 'config.storage.volume_is_host_path'],
    ['source-cache-overlap', 'config.storage.source_cache_overlap'],
    ['source-data-directory', 'config.storage.source_data_directory'],
  ])('uses the same non-retryable classification for local and remote %s', (reason, code) => {
    const message = new UnsafeDeploymentStorageError('worker', reason).message;
    const failure = classifyDeploymentFailure({ message, phase: 'deploy', run: runWithError('error TS1234') });
    expect(failure).toMatchObject({ code, owner: 'config', retryable: false, serviceId: 'worker', phase: 'deploy' });
    expect(failure.evidenceRefs).toContain('deployment-run:dr_1');
    expect(failure.summary).not.toContain(reason);
    expect(failure.suggestedAction).toContain('保留业务数据');
    expect(storageDeclarationReason(code)).toBe(reason);
    expect(storageDeclarationFailureByCode(code, 'storage-preflight', 'worker'))
      .toEqual(storageDeclarationFailure(reason, 'storage-preflight', 'worker'));
  });

  it('does not assign config blame from unrelated logs, transient errors or arbitrary executor codes', () => {
    const old = new UnsafeDeploymentStorageError('old', 'storage-bind-pin-required').message;
    const transient = new UnsafeDeploymentStorageError('api', 'storage-image-identity-unknown').message;
    const run = runWithError(old);
    expect(classifyDeploymentFailure({ message: transient, phase: 'deploy', run })).toMatchObject({ code: 'deploy.unknown' });
    expect(classifyDeploymentFailure({ message: 'process exited with code 1', phase: 'deploy', run }))
      .toMatchObject({ code: 'runtime.process.crashed' });
    expect(storageDeclarationFailureByCode('config.storage.image_identity_unknown', 'deploy')).toBeUndefined();
    expect(storageDeclarationFailure('storage-bind-identity-unconfirmed', 'deploy')).toBeUndefined();
    expect(storageDeclarationFailure('storage-bind-pin-required', 'deploy', '/private/path')?.serviceId).toBeUndefined();
    run.status = 'failed';
    run.failure = { code: 'runtime.process.crashed', phase: 'deploy', owner: 'unknown', retryable: false, summary: old, evidenceRefs: [] };
    expect(deploymentRunForDisplay(run)).toBe(run);
  });

  it('classifies compiler failures with responsibility and event evidence', () => {
    const failure = classifyDeploymentFailure({
      message: '部分服务启动失败: api',
      phase: 'ready',
      run: runWithError('API 失败\nProgram.cs(3,1): error CS1002: ; expected', { profileId: 'api' }),
    });
    expect(failure).toMatchObject({
      code: 'build.compile.csharp',
      owner: 'code',
      retryable: false,
      serviceId: 'api',
    });
    expect(failure.evidenceRefs).toEqual(expect.arrayContaining([
      'deployment-run:dr_1', 'operation:op_1', 'deployment-run:dr_1:event:2', 'container:b1:api',
    ]));
  });

  it.each([
    ['Error response from daemon: failed to resolve reference "image": pull access denied, repository does not exist or may require authorization: authorization failed: no basic auth credentials', 'registry.authentication_required', 'unknown', true],
    ['process exited with code 1', 'runtime.process.crashed', 'unknown', false],
    ['docker pull failed: manifest unknown', 'artifact.image.pull', 'unknown', true],
    ['listen EADDRINUSE: address already in use', 'runtime.port.conflict', 'config', true],
    ['readiness probe failed: timeout', 'runtime.readiness.timeout', 'unknown', false],
    ['state-flush timed out', 'cds.state.persist', 'cds', true],
    ['owning_executor_offline', 'cds.executor.unavailable', 'cds', true],
  ])('classifies %s', (message, code, owner, retryable) => {
    expect(classifyDeploymentFailure({ message, phase: code === 'cds.state.persist' ? 'state-flush' : 'ready' }))
      .toMatchObject({ code, owner, retryable });
  });

  it.each([
    ['部署分支名不符合 Git 规则，请核对分支名后重试', 'config.git.branch-invalid', 'config', false],
    ['暂时无法校验部署分支，请检查执行器后重试', 'cds.git.ref-validation-unavailable', 'cds', true],
  ])('classifies source preparation errors as %s', (message, code, owner, retryable) => {
    expect(classifyDeploymentFailure({ message, phase: 'deploy' })).toMatchObject({ code, owner, retryable });
  });

  it('falls back to an explicit unknown code instead of inventing a root cause', () => {
    expect(classifyDeploymentFailure({ message: 'unrecognized failure', phase: 'deploy' })).toMatchObject({
      code: 'deploy.unknown', owner: 'unknown', retryable: true,
    });
  });
});
