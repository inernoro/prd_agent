export type ProviderEvidenceInput = {
  defaultProfileReady: boolean;
  officialLoopReady: boolean;
  hasReadonlyRunEvidence: boolean;
  hasApprovalEvidence: boolean;
  hasCancelEvidence: boolean;
};

export type ProviderEvidenceState = {
  eligible: boolean;
  blockedDetail: string;
  s1DetailOverride: string;
  s2DetailOverride: string;
  s3DetailOverride: string;
  s1EvidenceReady: boolean;
  s2EvidenceReady: boolean;
  s3EvidenceReady: boolean;
};

export type ExecutionRunwayInput = {
  commercialComplete: boolean;
  blockingCode: string;
  deploymentAdvice: string;
  nextCommand: string;
};

export type ExecutionRunwayState = {
  deployDecision: 'skip-deploy' | 'deploy-only-on-change' | 'diagnose-first';
  deployLabel: string;
  commandKind: 'none' | 'doctor' | 'runtime-pool-evidence' | 'profile-dry-run' | 'profile-repair' | 'provider-cycle' | 'local-guardrail';
  commandLabel: string;
  providerCallRisk: 'none' | 'requires-explicit-opt-in';
  providerCallLabel: string;
};

export type SessionRuntimeStateInput = {
  status?: string | null;
  startedAt?: string | null;
  stoppedAt?: string | null;
  timeoutSeconds?: number | null;
};

export type SessionRuntimeState = {
  effectiveStatus: string;
  isLive: boolean;
  timedOut: boolean;
  timeoutAt: Date | null;
  elapsedSeconds: number;
};

export function sessionAfterStopReceipt<T extends { id: string; status: string; updatedAt: string }>(
  current: T, item: T,
): T {
  if (current.id !== item.id) return current;
  const age = Date.parse(current.updatedAt) - Date.parse(item.updatedAt);
  if (age > 0) return current;
  const terminal = current.status === 'stopped' || current.status === 'failed';
  if (terminal && !(age < 0) && item.status === 'stopping') return current;
  return item;
}

export function resolveStopReceipt(sessionId: string, item: { id: string; status: string }) {
  if (item.id === sessionId && item.status === 'stopped') {
    return { phase: 'completed', label: '任务已停止', detail: '结果和事件仍可查看。' } as const;
  }
  if (item.id === sessionId && item.status === 'stopping') {
    return { phase: 'stopping', label: '正在停止任务', detail: '等待原工作区确认，请勿重复停止。' } as const;
  }
  return { phase: 'failed', label: '尚未确认任务停止', detail: '请刷新原会话，核对任务状态和最近事件。' } as const;
}

export function resolveSessionRuntimeState(
  input: SessionRuntimeStateInput | null | undefined,
  nowMs = Date.now(),
): SessionRuntimeState {
  const status = input?.status || 'idle';
  const startedAt = input?.startedAt ? new Date(input.startedAt) : null;
  const stoppedAt = input?.stoppedAt ? new Date(input.stoppedAt) : null;
  const timeoutSeconds = Math.max(0, Math.round(input?.timeoutSeconds ?? 0));
  const timeoutAt = startedAt && timeoutSeconds > 0
    ? new Date(startedAt.getTime() + timeoutSeconds * 1000)
    : null;
  const rawLive = status === 'running' || status === 'creating' || status === 'stopping';
  const timedOut = Boolean(rawLive && timeoutAt && nowMs >= timeoutAt.getTime());
  const endMs = stoppedAt?.getTime() ?? (timedOut && timeoutAt ? timeoutAt.getTime() : nowMs);
  const elapsedSeconds = startedAt
    ? Math.max(0, Math.round((endMs - startedAt.getTime()) / 1000))
    : 0;

  return {
    effectiveStatus: timedOut ? 'timed_out' : status,
    isLive: rawLive && !timedOut,
    timedOut,
    timeoutAt,
    elapsedSeconds,
  };
}

export function resolveProviderEvidenceState(input: ProviderEvidenceInput): ProviderEvidenceState {
  const eligible = input.defaultProfileReady && input.officialLoopReady;
  const blockedDetail = input.defaultProfileReady
    ? '等待官方 SDK 真实 run 产生证据；旧会话事件不能证明当前 provider gate。'
    : '等待 R1 默认 Claude profile 通过后再运行真实 provider smoke；旧会话事件不能证明当前 provider gate。';

  return {
    eligible,
    blockedDetail,
    s1DetailOverride: !eligible && input.hasReadonlyRunEvidence ? blockedDetail : '',
    s2DetailOverride: !eligible && input.hasApprovalEvidence ? blockedDetail : '',
    s3DetailOverride: !eligible && input.hasCancelEvidence ? blockedDetail : '',
    s1EvidenceReady: eligible && input.hasReadonlyRunEvidence,
    s2EvidenceReady: eligible && input.hasApprovalEvidence,
    s3EvidenceReady: eligible && input.hasCancelEvidence,
  };
}

export function resolveExecutionRunway(input: ExecutionRunwayInput): ExecutionRunwayState {
  const blockingCode = input.blockingCode.trim().toUpperCase();
  const nextCommand = input.nextCommand.trim();
  const deploymentAdvice = input.deploymentAdvice.trim();
  const providerCallRisk = nextCommand.includes('SMOKE_CDS_AGENT_ALLOW_PROVIDER_CALL=1')
    ? 'requires-explicit-opt-in'
    : 'none';

  let deployDecision: ExecutionRunwayState['deployDecision'] = 'diagnose-first';
  if (input.commercialComplete) {
    deployDecision = 'deploy-only-on-change';
  } else if (
    blockingCode === 'R0'
    || blockingCode === 'R1'
    || blockingCode.startsWith('S')
    || deploymentAdvice.includes('不要靠重新部署')
    || deploymentAdvice.includes('不要重复部署')
    || deploymentAdvice.includes('Do not redeploy')
  ) {
    deployDecision = 'skip-deploy';
  }

  let commandKind: ExecutionRunwayState['commandKind'] = 'none';
  if (nextCommand.includes('collect-cds-agent-runtime-pool-evidence.sh')) {
    commandKind = 'runtime-pool-evidence';
  } else if (nextCommand.includes('doctor-cds-agent-runtime.sh')) {
    commandKind = 'doctor';
  } else if (nextCommand.includes('smoke-cds-agent-r1-profile-repair.sh')) {
    commandKind = nextCommand.includes('SMOKE_CDS_AGENT_ANTHROPIC_API_KEY=')
      ? 'profile-repair'
      : 'profile-dry-run';
  } else if (nextCommand.includes('smoke-cds-agent-one-cycle.sh')) {
    commandKind = 'provider-cycle';
  } else if (nextCommand) {
    commandKind = 'local-guardrail';
  }

  const deployLabel = deployDecision === 'skip-deploy'
    ? '不需要重新部署'
    : deployDecision === 'deploy-only-on-change'
      ? '仅代码/环境变更时部署'
      : '先诊断再决定';
  const commandLabel = commandKind === 'doctor'
    ? '只读 doctor'
    : commandKind === 'runtime-pool-evidence'
      ? 'R0 证据采集'
      : commandKind === 'profile-dry-run'
      ? 'R1 dry-run'
      : commandKind === 'profile-repair'
        ? 'R1 test-before-promote'
        : commandKind === 'provider-cycle'
          ? '一个周期 provider smoke'
          : commandKind === 'local-guardrail'
            ? '本地守卫命令'
            : '暂无命令';
  const providerCallLabel = providerCallRisk === 'requires-explicit-opt-in'
    ? '显式 opt-in 后才调用 provider'
    : '不会触发真实 provider 调用';

  return {
    deployDecision,
    deployLabel,
    commandKind,
    commandLabel,
    providerCallRisk,
    providerCallLabel,
  };
}
