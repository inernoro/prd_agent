import type { DeploymentFailure, DeploymentRun } from '../types.js';
import { deploymentReason, investigations, sqlServerUpgradeReview } from '../shared/healing.js';

// Only declaration errors are deterministic. Lack of a daemon, receipt or image
// identity is not evidence of an invalid mount declaration.
const storageReasons = new Map([
  ['storage-bind-pin-required', '服务直接挂载了未经安全确认的宿主机目录'],
  ['storage-contract-required', '存储卷缺少用途和归属声明'],
  ['storage-contract-invalid', '存储卷的用途或归属声明无效'],
  ['storage-policy-invalid', '存储卷的使用策略与声明不符'],
  ['storage-policy-target', '存储卷的挂载位置或读写权限与策略不符'],
  ['storage-target-duplicate', '多个挂载使用了同一个容器目录'],
  ['storage-path-invalid', '存储挂载路径格式无效'],
  ['volume-is-host-path', '存储卷名称被配置成了宿主机路径'],
  ['source-cache-overlap', '缓存目录与部署源码目录重叠'],
  ['source-data-directory', '源码目录与持久数据目录重叠'],
  ['source-outside-checkout', '源码目录超出了本次检出的范围'],
  ['storage-source-workspace-overlap', '源码工作区与其他挂载重叠'],
]);

const storageCode = (reason: string) => 'config.storage.' + reason.replace(/^storage-/, '').replaceAll('-', '_');
const reasonsByCode = new Map(Array.from(storageReasons.keys(), reason => [storageCode(reason), reason]));

export function storageDeclarationReason(code: string): string | undefined {
  return reasonsByCode.get(code);
}

export function storageDeclarationFailureByCode(code: string, phase: string, serviceId?: string): DeploymentFailure | undefined {
  const reason = storageDeclarationReason(code);
  return reason ? storageDeclarationFailure(reason, phase, serviceId) : undefined;
}

export function storageDeclarationFailure(reason: string, phase: string, serviceId?: string): DeploymentFailure | undefined {
  const condition = storageReasons.get(reason);
  if (!condition) return;
  return {
    code: storageCode(reason),
    owner: 'config', retryable: false, phase, evidenceRefs: [],
    serviceId: serviceId && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(serviceId) ? serviceId : undefined,
    summary: `CDS 已阻止本次部署，${condition}。`,
    suggestedAction: '请 CDS 管理员与项目管理员核对生效的存储配置。仅移除确认不用的构建缓存声明，保留业务数据并核实存储绑定。修正前请勿重复部署。',
  };
}

// Compatibility for the former terminal error format only. Application logs
// and earlier retries are not evidence that this deployment failed on storage.
function parseStorageFailure(message: string, phase: string, serviceId?: string) {
  const match = /^unsafe_deployment_storage: 服务 '([^'\r\n]{1,256})' 的新挂载计划被拒绝 \(([a-z-]+)\)/.exec(message);
  if (match) return storageDeclarationFailure(match[2], phase, serviceId || (match[1] === 'plan' ? undefined : match[1]));
}

// Only a CDS terminal message in its own phase is evidence. An earlier error or app log cannot override it.
function terminalFailure(message: string, phase: string, serviceId?: string): DeploymentFailure | undefined {
  if (phase !== 'deploy' && phase !== 'deploy-profile') return;
  if (message === '旧服务网络关系无法确认，保持旧入口') {
    const code = 'runtime.network.unconfirmed';
    return { code, owner: 'cds', retryable: false, phase, serviceId, summary: message,
      evidenceRefs: [], suggestedAction: investigations[code].nextStep };
  }
  if (message === '任务执行繁忙，请稍后重试。') {
    const code = 'cds.operation.busy';
    return { code, owner: 'cds', retryable: true, phase, serviceId, summary: message,
      evidenceRefs: [], suggestedAction: investigations[code].nextStep };
  }
}

export function sqlServerUpgradeFailure(phase: string, serviceId?: string): DeploymentFailure {
  const { code, title, nextStep } = sqlServerUpgradeReview;
  return { code, phase, serviceId, owner: 'unknown', retryable: false, evidenceRefs: [],
    summary: title, suggestedAction: nextStep };
}

function legacyTerminal(run: DeploymentRun) {
  const original = run.failure;
  if (run.status !== 'failed' || original?.code !== 'deploy.unknown') return;
  const phase = original.phase || run.phase;
  const serviceId = original.serviceId || run.profileId;
  // Old single-service failures stored the exact CDS receipt. Branch rollups
  // prefixed it with the concrete profile ID. Never infer it from log events.
  const oldReceipt = '升级结果未确认。请核实备份、迁移历史和授权，勿重复执行。';
  if (original.summary === oldReceipt && (phase === 'ready' || phase === 'deploy' || phase === 'deploy-profile')) {
    return sqlServerUpgradeFailure(phase, serviceId);
  }
  if (phase === 'ready' && original.summary.includes(oldReceipt)) {
    // The last failed service can differ from the one with the migration.
    // Accept a rollup only when each row is a distinct service in the same run.
    const rows = original.summary.split('\n');
    const seen = new Set<string>();
    let affected: string | undefined;
    for (const row of rows) {
      const match = /^([a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}): (.+)$/.exec(row);
      if (!match || seen.has(match[1])) return;
      const [, id, detail] = match;
      if (rows.length === 1 && serviceId ? id !== serviceId
        : !original.evidenceRefs?.includes(`service:${run.branchId}:${id}`)) return;
      seen.add(id);
      if (detail === oldReceipt) affected ??= id;
    }
    if (affected) return sqlServerUpgradeFailure(phase, affected);
  }
  return terminalFailure(original.summary, phase, serviceId);
}

export function diagnosticCodeForRun(run: DeploymentRun) {
  return legacyTerminal(run)?.code ?? deploymentDiagnosticCode(run.failure?.code);
}

/** Reinterpret old terminal summaries on read. Never modify the stored run or its evidence. */
export function deploymentRunForDisplay(run: DeploymentRun): DeploymentRun {
  if (run.status !== 'failed' || !run.failure) return run;
  const original = run.failure;
  const terminal = legacyTerminal(run);
  if (terminal) return { ...run, failure: { ...terminal, evidenceRefs: original.evidenceRefs } };
  const failure = original.code === 'deploy.unknown'
    ? parseStorageFailure(original.summary, original.phase || run.phase, run.profileId) : original;
  if (!failure || !storageDeclarationReason(failure.code)) return run;
  return {
    ...run,
    failure: { ...failure, evidenceRefs: original.evidenceRefs },
    events: run.events.map(event => event.message.includes('unsafe_deployment_storage:')
      ? { ...event, message: failure.summary } : event),
  };
}

interface FailureRule {
  code: string;
  pattern: RegExp;
  phases?: RegExp;
  owner: DeploymentFailure['owner'];
  retryable: boolean;
  suggestedAction: string;
}

const RULES: FailureRule[] = [
  {
    code: 'build.compile.csharp',
    pattern: /\berror\s+CS\d{3,5}\b|Build FAILED.*\.cs/i,
    owner: 'code', retryable: false, suggestedAction: '修复日志中的首个 C# 编译错误后重新部署',
  },
  {
    code: 'build.compile.typescript',
    pattern: /\berror\s+TS\d{3,5}\b|TypeScript.*(?:compile|type).*(?:failed|error)/i,
    owner: 'code', retryable: false, suggestedAction: '修复首个 TypeScript 类型错误后重新部署',
  },
  {
    code: 'build.dependencies.missing',
    pattern: /Cannot find module|Module not found|MODULE_NOT_FOUND|package .* not found/i,
    owner: 'code', retryable: false, suggestedAction: '核对依赖清单与 lockfile，并确认 install 阶段成功',
  },
  {
    code: 'registry.authentication_required',
    pattern: /(?:failed to resolve reference|docker pull|pull access denied|error response from daemon)[^\n]*no basic auth credentials/i,
    owner: 'unknown', retryable: true, suggestedAction: '由 CDS 管理员核对执行器凭据，项目管理员确认镜像拉取授权',
  },
  {
    code: 'artifact.image.pull',
    pattern: /image.+(?:not found|pull access denied)|manifest unknown|repository does not exist|镜像拉取失败/i,
    owner: 'unknown', retryable: true, suggestedAction: '确认镜像引用、Registry 权限和网络后重试',
  },
  {
    code: 'runtime.port.conflict',
    pattern: /EADDRINUSE|address already in use|port.+(?:in use|occupied)|端口.+占用/i,
    owner: 'config', retryable: true, suggestedAction: '释放冲突端口或让 CDS 重新分配端口后重试',
  },
  {
    code: 'runtime.memory.oom',
    pattern: /OOMKilled|out of memory|cannot allocate memory/i,
    owner: 'unknown', retryable: true, suggestedAction: '检查执行器可用内存、容器限制和应用峰值后重试',
  },
  {
    code: 'runtime.readiness.timeout',
    pattern: /readiness|health.*timeout|就绪探测超时|容器进程未监听端口/i,
    phases: /ready|verif|start/i,
    owner: 'unknown', retryable: false, suggestedAction: '检查应用监听地址、端口和健康路径，并查看该服务启动日志',
  },
  {
    code: 'config.environment.missing',
    pattern: /required_env_missing|必填环境变量|缺少环境变量/i,
    owner: 'config', retryable: false, suggestedAction: '补齐项目环境变量后重新部署',
  },
  {
    code: 'config.managed.plan-invalid',
    pattern: /managed_plan_invalid|managed .*?(?:不存在|无法识别|缺少|非法)|managed capability/i,
    owner: 'config', retryable: false, suggestedAction: '修正托管应用声明或能力绑定，再重新生成生效配置',
  },
  {
    code: 'cds.state.persist',
    pattern: /state-flush|状态持久化|落盘|flush/i,
    phases: /state-flush/i,
    owner: 'cds', retryable: true, suggestedAction: '确认 CDS 状态存储健康后重试；不要把本次响应视为已完成',
  },
  {
    code: 'config.git.branch-invalid',
    pattern: /部署分支名不符合 Git 规则/,
    owner: 'config', retryable: false, suggestedAction: '核对远端仓库登记的分支名后重新部署',
  },
  {
    code: 'cds.git.ref-validation-unavailable',
    pattern: /暂时无法校验部署分支/,
    owner: 'cds', retryable: true, suggestedAction: '确认执行器能够运行 Git 后重新部署',
  },
  {
    code: 'cds.executor.unavailable',
    pattern: /executor.*(?:offline|unavailable|拒绝|不可达)|owning_executor_offline|执行器.*(?:离线|不可达)/i,
    owner: 'cds', retryable: true, suggestedAction: '等待原执行器恢复或重新分配执行器后重试',
  },
  {
    code: 'runtime.process.crashed',
    pattern: /exit(?:\s+code|ed with code)?\s*[:=]?\s*\d+|segmentation fault|进程异常退出/i,
    owner: 'unknown', retryable: false, suggestedAction: '核对退出码、服务日志和执行器事件，确认首个错误',
  },
];

/** Only the classifier's closed vocabulary can enter long-lived diagnostics. */
export function deploymentDiagnosticCode(code?: string): string {
  if (code && (deploymentReason(code) || RULES.some(rule => rule.code === code) || reasonsByCode.has(code) ||
    ['cds.run.interrupted', 'cds.run.interrupted-by-restart', 'cds.intent.unrecoverable'].includes(code))) return code;
  return 'deploy.unknown';
}

export function classifyDeploymentFailure(input: {
  message: string;
  phase: string;
  run?: DeploymentRun;
  serviceId?: string;
  evidenceRefs?: string[];
}): DeploymentFailure {
  const terminal = terminalFailure(input.message, input.phase, input.serviceId);
  if (terminal) return { ...terminal, evidenceRefs: collectEvidenceRefs(input.run, input.evidenceRefs) };
  const storage = parseStorageFailure(input.message, input.phase, input.serviceId);
  if (storage) return { ...storage, evidenceRefs: collectEvidenceRefs(input.run, input.evidenceRefs) };
  const eventText = (input.run?.events || [])
    .filter((event) => event.level === 'error' || event.status === 'error')
    .slice(-10)
    .map((event) => `${event.phase} ${event.message}`)
    .join('\n');
  const text = `${input.phase}\n${input.message}\n${eventText}`;
  const rule = RULES.find((candidate) =>
    candidate.pattern.test(text) && (!candidate.phases || candidate.phases.test(input.phase)),
  );
  const evidenceRefs = collectEvidenceRefs(input.run, input.evidenceRefs);
  return {
    code: rule?.code || 'deploy.unknown',
    owner: rule?.owner || 'unknown',
    retryable: rule?.retryable ?? true,
    summary: rule?.code === 'registry.authentication_required'
      ? 'Docker 拉取镜像时没有可用的认证凭据。' : sanitizeSummary(input.message),
    serviceId: input.serviceId || inferServiceId(input.run),
    phase: input.phase,
    evidenceRefs,
    suggestedAction: rule?.suggestedAction || '按 evidenceRefs 查看本次运行事件与服务日志，确认首个失败点后再重试',
  };
}

export function collectEvidenceRefs(run?: DeploymentRun, extra: string[] = []): string[] {
  const refs = new Set<string>(extra);
  if (run) {
    refs.add(`deployment-run:${run.id}`);
    if (run.operationId) refs.add(`operation:${run.operationId}`);
    for (const event of run.events.slice(-20)) {
      if (event.level !== 'error' && event.status !== 'error') continue;
      refs.add(`deployment-run:${run.id}:event:${event.seq}`);
      for (const ref of event.evidenceRefs || []) refs.add(ref);
    }
  }
  return [...refs].slice(0, 20);
}

function inferServiceId(run?: DeploymentRun): string | undefined {
  for (const event of [...(run?.events || [])].reverse()) {
    const profileId = event.detail?.profileId;
    if (typeof profileId === 'string' && profileId) return profileId;
    const serviceId = event.detail?.serviceId;
    if (typeof serviceId === 'string' && serviceId) return serviceId;
  }
  return undefined;
}

function sanitizeSummary(message: string): string {
  return String(message || '部署失败').replace(/\u001b\[[0-9;]*m/g, '').slice(0, 2 * 1024);
}
