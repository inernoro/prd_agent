import { describe, expect, it } from 'vitest';
import {
  classifyDeploymentFailure, deploymentRunForDisplay, diagnosticCodeForRun, storageDeclarationFailure,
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
  it('reclassifies only a known terminal upgrade receipt, never a log or unrelated profile', () => {
    const message = '升级结果未确认。请核实备份、迁移历史和授权，勿重复执行。';
    const old = runWithError(message);
    old.status = 'failed';
    old.phase = 'ready';
    old.failure = { code: 'deploy.unknown', owner: 'unknown', retryable: true, serviceId: 'api',
      summary: message, evidenceRefs: ['service:b1:api'] };
    expect(diagnosticCodeForRun(old)).toBe('sqlserver_upgrade_unknown');
    expect(deploymentRunForDisplay(old).failure).toMatchObject({ code: 'sqlserver_upgrade_unknown', retryable: false });
    for (const summary of ['其他错误', 'web: ' + message, '业务输出 ' + message, message + ' extra']) {
      const unrelated = { ...old, failure: { ...old.failure, summary } };
      expect(deploymentRunForDisplay(unrelated)).toBe(unrelated);
      expect(diagnosticCodeForRun(unrelated)).toBe('deploy.unknown');
    }
    expect(diagnosticCodeForRun({ ...old, phase: 'build' })).toBe('deploy.unknown');
    expect(diagnosticCodeForRun({ ...old, failure: { ...old.failure, code: 'build.compile.csharp' } }))
      .toBe('build.compile.csharp');
    expect(classifyDeploymentFailure({ phase: 'ready', message: 'unrelated', run: old }).code).toBe('deploy.unknown');
  });

  it('requires matching service evidence before interpreting an old multi-service rollup', () => {
    const message = '升级结果未确认。请核实备份、迁移历史和授权，勿重复执行。';
    const old = runWithError('other error');
    old.status = 'failed';
    old.phase = 'ready';
    old.failure = { code: 'deploy.unknown', owner: 'unknown', retryable: true, serviceId: 'web',
      summary: 'web: 启动失败\napi: ' + message, evidenceRefs: ['service:b1:web', 'service:b1:api'] };
    expect(deploymentRunForDisplay(old).failure).toMatchObject({
      code: 'sqlserver_upgrade_unknown', retryable: false, serviceId: 'api',
    });
    expect(deploymentRunForDisplay({ ...old, failure: { ...old.failure, evidenceRefs: ['service:b1:web'] } })
      .failure?.code).toBe('deploy.unknown');
    for (const summary of ['日志\napi: ' + message, 'web: 业务输出\nweb: ' + message]) {
      expect(diagnosticCodeForRun({ ...old, failure: { ...old.failure, summary } })).toBe('deploy.unknown');
    }
  });

  it('部署任务繁忙与 MongoDB 未运行、普通脚本错误、之前的执行日志分开', () => {
    const message = '任务执行繁忙，请稍后重试。';
    const prior = runWithError(message);
    const failure = classifyDeploymentFailure({ message, phase: 'deploy' });
    expect(failure).toMatchObject({ code: 'cds.operation.busy', owner: 'cds', summary: message });
    expect(failure.suggestedAction).toContain('不要重放命令');
    for (const other of ['MongoDB 服务当前未运行（status=error）', '脚本失败 ' + message, '任务执行超时，请核对实际结果后再继续。']) {
      expect(classifyDeploymentFailure({ message: other, phase: 'deploy', run: prior }).code).not.toBe('cds.operation.busy');
    }
    expect(classifyDeploymentFailure({ message, phase: 'build' }).code).not.toBe('cds.operation.busy');
  });

  const network = '旧服务网络关系无法确认，保持旧入口';
  it.each(['deploy', 'deploy-profile'])('旧服务主网络不明时给出明确核对步骤，不能靠重试放行 %s', phase => {
    const failure = classifyDeploymentFailure({ phase, message: network, run: runWithError('error TS2307') });
    expect(failure).toMatchObject({ code: 'runtime.network.unconfirmed', owner: 'cds', retryable: false, phase });
    expect(failure.suggestedAction).toMatch(/归属.*别名/);
    expect(failure.evidenceRefs).toContain('container:b1:api');
  });
  it('旧部署只读纠正终态分类，保留事件和证据，忽略中途日志及带前缀的业务消息', () => {
    const old = runWithError(network);
    old.phase = 'deploy';
    old.status = 'failed';
    old.failure = { code: 'deploy.unknown', owner: 'unknown', retryable: true, summary: network,
      serviceId: 'api', evidenceRefs: ['old-ref'] };
    const before = structuredClone(old);
    const result = deploymentRunForDisplay(old);
    expect(result.failure).toMatchObject({ code: 'runtime.network.unconfirmed', retryable: false,
      serviceId: 'api', evidenceRefs: ['old-ref'] });
    expect(result.events).toEqual(before.events);
    expect(old).toEqual(before);
    for (const message of ['其他错误', 'app: ' + network, network + ' · more']) {
      expect(classifyDeploymentFailure({ phase: 'deploy', run: old, message }).code).toBe('deploy.unknown');
    }
    expect(classifyDeploymentFailure({ phase: 'build', message: network }).code).toBe('deploy.unknown');
    expect(deploymentRunForDisplay({ ...old, failure: { ...old.failure, code: 'build.compile.csharp' } }).failure?.code)
      .toBe('build.compile.csharp');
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
