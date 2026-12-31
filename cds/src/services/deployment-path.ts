import type { DeploymentRun } from '../types.js';
import type { DeploymentPath } from '../shared/deployment-path.js';
import { sqlServerUpgradeReview } from '../shared/healing.js';
import { manifestReadFailed, readArtifactVerificationProbe } from './artifact-verification-probe.js';
import { ARTIFACT_STALL_FAILURE } from './artifact-verification-stall.js';
import { ARTIFACT_CONFLICT_FAILURE, explainArtifactConflict } from './artifact-conflict.js';
import { readArtifactConflict } from '../shared/artifact-verification-metrics.js';
import { storageDeclarationFailureByCode } from './deployment-failure-classifier.js';

type Finding = Pick<DeploymentPath, 'title' | 'handler' | 'evidence' | 'actions'> & {
  stop: 'build' | 'image' | 'storage' | 'start' | 'health' | 'execution';
};

function identify(run: DeploymentRun, last: DeploymentRun['events'][number] | undefined): Finding {
  const code = run.failure!.code;
  if (code === sqlServerUpgradeReview.code) {
    const { title, finding, nextStep } = sqlServerUpgradeReview;
    return { stop: 'execution', title, handler: '项目负责人和 CDS 管理员', evidence: finding, actions: [nextStep] };
  }
  const reason = last?.detail?.reason;
  const wait = code === ARTIFACT_STALL_FAILURE || code === 'deployment.artifact_wait_timeout';
  const storage = storageDeclarationFailureByCode(code, run.phase);
  if (code === ARTIFACT_CONFLICT_FAILURE || wait && (reason === 'revision-mismatch' || reason === 'platform-mismatch')) {
    const conflict = readArtifactConflict(last?.detail?.conflict);
    const message = explainArtifactConflict(reason, conflict);
    return { stop: 'image', title: message.title,
      handler: conflict?.candidate === 'pending-local' || conflict?.kind === 'comparison-unavailable'
        ? 'CDS 运维先排查' : '项目构建负责人和 CDS 管理员',
      evidence: message.evidence, actions: [message.action] };
  }
  if (storage) {
    const detail = last?.detail;
    const total = detail?.requiredProfiles;
    const verified = detail?.outcome === 'ready' && typeof total === 'number' && Number.isSafeInteger(total)
      && total > 0 && total === detail.checkpointedProfiles;
    return {
      stop: 'storage', title: '存储挂载安全检查未通过', handler: 'CDS 管理员与项目管理员',
      evidence: (verified ? `镜像核验已通过（${total}/${total}）。` : '') + storage.summary,
      actions: storage.suggestedAction ? [storage.suggestedAction] : [],
    };
  }
  // Historical events do not contain the raw Docker message. Never infer an
  // authentication failure from a retry count, a failed pull or owner alone.
  if (code === 'registry.authentication_required' || code === 'registry.access_denied') {
    const missing = code === 'registry.authentication_required';
    return {
      stop: 'image', title: missing ? '镜像仓库认证失败' : '镜像仓库拒绝访问',
      handler: 'CDS 管理员与项目管理员',
      evidence: missing ? 'Docker 拉取镜像时没有可用的认证凭据。' : '拉取被拒绝，尚不能区分凭据失效、仓库授权或镜像路径问题。',
      actions: ['CDS 管理员检查执行器使用的仓库凭据。', '项目管理员核对镜像地址和只读拉取权限。确认可拉取后再部署。'],
    };
  }
  if (code.startsWith('upstream.ci.')) return {
    stop: 'build', title: '上游构建未完成', handler: '项目构建负责人',
    evidence: '该提交的构建记录显示任务未成功。需从构建记录确认具体原因。',
    actions: ['打开构建记录查看首个错误，确认同一提交的产物发布成功后再部署。'],
  };
  if (wait) {
    if (reason === 'cache-budget') return {
      stop: 'image', title: '镜像核验未取得所需额度', handler: 'CDS 运维',
      evidence: '最后一次检查未通过宿主机的镜像预算校验，实际可用磁盘空间仍需核对。',
      actions: ['检查活动拉取、未结清预留与磁盘安全余量。额度恢复后再部署。'],
    };
    if (reason === 'missing') return {
      stop: 'image', title: '未找到目标镜像', handler: '项目构建负责人和 CDS 管理员',
      evidence: '仓库未返回目标镜像，构建结果尚未确认。',
      actions: ['核对该提交的构建结果、推送地址与镜像标签，再检查拉取权限。'],
    };
    const probe = readArtifactVerificationProbe(last?.detail);
    if (reason === 'verification-unavailable' && last?.detail?.outcome === 'waiting' && probe && manifestReadFailed(probe)) {
      return { stop: 'image', title: '未能读取镜像清单', handler: 'CDS 运维先排查',
        evidence: `最后一轮核验停在仓库访问检查，耗时 ${probe.stepsMs.authorize} 毫秒。尚不能确认是权限、网络还是仓库响应问题。`,
        actions: ['按部署编号查看仓库访问记录中的清单检查结果，核对执行器连接和仓库响应。'] };
    }
    const failedPull = probe && probe.pullRequests > probe.pullsSucceeded;
    const receipt = probe?.signals?.some(signal => signal === 'pull-result-unknown' || signal === 'receipt-unconfirmed');
    return {
      stop: 'image', title: receipt ? '镜像拉取结果未确认' : failedPull ? '镜像拉取未成功' : '镜像核验超时',
      handler: 'CDS 运维先排查',
      evidence: receipt ? '未取得可确认的拉取回执，不能判定仓库故障。'
        : '核验未完成，现有记录不足以确定根因。',
      actions: ['请提供部署编号。CDS 运维核对最后一次执行器回执、仓库访问和宿主资源，确认原因前避免重复部署。'],
    };
  }
  if (code.startsWith('build.')) return {
    stop: 'build', title: '应用构建失败', handler: '项目开发者',
    evidence: '构建日志记录了编译或依赖错误。', actions: ['核对构建日志中的首个错误，修复后重新构建。'],
  };
  if (code === 'artifact.image.pull') return {
    stop: 'image', title: '镜像拉取失败', handler: 'CDS 管理员与项目管理员',
    evidence: '拉取出错，尚不能确认故障位于执行器还是仓库。', actions: ['核对镜像地址、仓库访问权限和执行器连接。'],
  };
  if (code === 'runtime.readiness.timeout') return {
    stop: 'health', title: '健康检查未通过', handler: '应用开发者与 CDS 运维',
    evidence: '服务未在规定时间内通过就绪探测。', actions: ['核对启动日志、监听端口、健康路径和执行器资源。'],
  };
  if (code === 'runtime.memory.oom') return {
    stop: 'execution', title: '部署时内存不足', handler: 'CDS 运维与应用开发者',
    evidence: '记录中出现内存分配失败或内存耗尽信号，尚不能区分主机容量、容器限制与应用峰值。',
    actions: ['核对同一时段的主机余量、容器上限和应用内存曲线。'],
  };
  if (code === 'runtime.process.crashed') return {
    stop: 'execution', title: '进程异常退出', handler: 'CDS 运维与应用开发者',
    evidence: '已记录进程退出异常，单凭退出状态不能判断是代码还是执行环境导致。',
    actions: ['按部署编号核对退出前的首条错误、退出码和执行器事件。'],
  };
  if (code === 'runtime.port.conflict') return {
    stop: 'start', title: '服务端口冲突', handler: '应用开发者与 CDS 运维',
    evidence: '端口绑定失败。', actions: ['核对服务监听配置与宿主端口分配。'],
  };
  if (code.startsWith('config.')) return {
    stop: 'execution', title: '部署配置检查失败', handler: '项目管理员',
    evidence: '配置校验未通过。', actions: ['按本次部署错误提示核对分支和项目配置。'],
  };
  return {
    stop: 'execution', title: '部署执行中断', handler: 'CDS 运维先排查',
    evidence: code.startsWith('cds.') ? '部署控制流程报告异常，需核对执行记录。' : '中断原因待确认，无法从现有记录确定责任方。',
    actions: ['提供部署编号，由 CDS 运维核对首个异常事件和执行器状态。'],
  };
}

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(value) ? value : undefined;
}

export function deploymentPath(run: DeploymentRun): DeploymentPath | undefined {
  if (run.status !== 'failed' || !run.failure) return;
  const preflight = run.failure.phase === 'artifact-wait-ended' || run.phase === 'artifact-wait-ended';
  const attempts = preflight || run.failure.code.startsWith('config.storage.')
    ? run.events.filter(e => e.phase === 'artifact-check' && e.detail?.runId === run.id) : [];
  const last = attempts.at(-1);
  const { stop, ...finding } = identify(run, last);
  let pulls = 0, succeeded = 0;
  for (const event of attempts) {
    const probe = readArtifactVerificationProbe(event.detail);
    if (probe) {
      pulls += probe.pullRequests;
      succeeded += probe.pullsSucceeded;
    }
  }
  if (pulls) finding.evidence += ` 留存记录中共请求拉取 ${pulls} 次，成功 ${succeeded} 次。`;
  // A later failure does not establish that every earlier operation ran.
  // In particular, reaching a registry is not proof of CI success.
  const nodes: DeploymentPath['nodes'] = [{ label: 'CDS 受理', state: 'received' }];
  const storagePreflight = stop === 'storage' && (run.failure.phase || run.phase) === 'storage-preflight';
  const beforeStartup = preflight || storagePreflight;
  const checks = [
    stop === 'storage' ? ['storage', '存储挂载'] : ['build', preflight ? '上游构建' : '应用构建'],
    stop === 'execution' ? ['execution', '部署执行'] : ['image', '镜像核验'],
  ];
  // Historical deployments and resumed waiters may have already checked an image.
  if (stop === 'storage' && (!storagePreflight || attempts.length)) checks.reverse();
  for (const [key, label] of [...checks, ['start', '应用启动'], ['health', '健康检查']]) {
    const notStarted = beforeStartup && (key === 'start' || key === 'health'
      || (key === 'image' && (stop === 'build' || storagePreflight) && !attempts.length));
    nodes.push({ label, state: key === stop ? 'blocked' : notStarted ? 'not-started'
      : key === 'image' && attempts.length ? 'observed' : 'unknown' });
  }
  const profiles = last?.detail?.profileIds;
  return {
    ...finding, nodes,
    impact: beforeStartup ? '本次部署未进入应用启动，也未切换流量。' : '本次部署未完成，请在运行页核对当前服务。',
    service: identifier(run.failure.serviceId) || identifier(stop !== 'storage' && Array.isArray(profiles) && profiles.length === 1 ? profiles[0] : run.profileId),
    executor: identifier(last?.detail?.executorId) || identifier(run.executorId),
    eventSeq: last?.seq,
  };
}
