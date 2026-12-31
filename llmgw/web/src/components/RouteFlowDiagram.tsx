// 请求详情「路由」Tab 可视化链路架构流图（适配 480px 右侧抽屉与 390px 移动端）。
import {
  ArrowLeftRight,
  CheckCircle2,
  Cpu,
  GitBranch,
  KeyRound,
  Send,
  ShieldAlert,
  SlidersHorizontal,
  XCircle,
} from 'lucide-react';
import type { ReactNode } from 'react';
import type { LlmLogDetail } from '@/lib/types';
import { appDisplayName, DASH, upstreamModelName } from '@/lib/logsHelpers';
import './RouteFlowDiagram.css';

type NodeTone = 'default' | 'ok' | 'acc' | 'warn' | 'err' | 'passthrough';

type FlowNode = {
  key: string;
  label: string;
  icon: ReactNode;
  tone: NodeTone;
  badge?: { text: string; toneClass: 'is-ok' | 'is-acc' | 'is-warn' | 'is-err' | 'is-muted' };
  main: string;
  detail?: string;
  pills?: string[];
};

function policyDisplay(policy?: string | null): string {
  const key = (policy || '').trim().toLowerCase();
  if (key === 'auto') return '自动选择（auto）';
  if (key === 'pool') return '指定模型池（pool）';
  if (key === 'pinned') return '固定模型（pinned）';
  if (key === 'logical-model' || key === 'logical') return '公开模型路由';
  return policy?.trim() || '默认策略';
}

function sourceDisplay(source?: string | null): string {
  const key = (source || '').trim().toLowerCase();
  if (key === 'map') return 'MAP';
  if (key === 'external') return '外部调用方';
  return source?.trim() || '未记录来源';
}

function extractExchangeInfo(detail: LlmLogDetail): { enabled: boolean; converterLabel: string } {
  const trace = detail.routerTrace;
  const targetKind = (detail.offeringTargetKind || trace?.offeringTargetKind || '').toLowerCase();
  const transport = trace?.transport || detail.transport || '';
  const stepHit = (trace?.steps ?? []).find((step) => {
    const joined = `${step.stage} ${step.label} ${step.value ?? ''}`.toLowerCase();
    return joined.includes('exchange');
  });
  const enabled = targetKind === 'exchange'
    || transport.toLowerCase().includes('exchange')
    || Boolean(stepHit);

  if (!enabled) {
    return { enabled: false, converterLabel: '未经过 Exchange 转换' };
  }

  const parts = [
    transport && transport.trim() ? transport.trim() : null,
    stepHit?.value && stepHit.value.trim() && stepHit.value.trim() !== transport.trim() ? stepHit.value.trim() : null,
  ].filter(Boolean) as string[];
  return {
    enabled: true,
    converterLabel: parts.length ? parts.join(' · ') : '协议转接适配器',
  };
}

function extractPocketOrPriorityHints(detail: LlmLogDetail): string[] {
  const hints: string[] = [];
  const steps = detail.routerTrace?.steps ?? [];
  for (const step of steps) {
    const label = `${step.stage} ${step.label}`.toLowerCase();
    if (
      label.includes('pocket')
      || label.includes('slot')
      || label.includes('口袋')
      || label.includes('priority')
      || label.includes('优先级')
      || label.includes('权重')
    ) {
      const value = step.value?.trim();
      if (value) hints.push(`${step.label}: ${value}`);
    }
  }
  const attempts = detail.providerAttempts ?? [];
  if (attempts.length > 1) {
    hints.push(`共 ${attempts.length} 次上游尝试`);
  }
  return Array.from(new Set(hints)).slice(0, 3);
}

export function RouteFlowDiagram({ detail }: { detail: LlmLogDetail }) {
  const trace = detail.routerTrace;
  const isGatewayAuth = detail.provider === 'gateway-auth';
  const isFallback = trace?.isFallback === true
    || detail.isFallback === true
    || (detail.isFallback !== false && trace?.isFallback !== false && Boolean(trace?.steps?.some((step) => step.stage === 'fallback')));
  const fallbackStepReason = trace?.steps?.find((step) => step.stage === 'fallback' && step.value?.trim())?.value?.trim() || '';
  const fallbackReason = trace?.fallbackReason || detail.fallbackReason || fallbackStepReason;
  const sourceSystem = trace?.sourceSystem || detail.sourceSystem;
  const ingressProtocol = trace?.ingressProtocol || detail.ingressProtocol || detail.protocol;
  const callerLabel = appDisplayName(detail);
  const callerCode = detail.appCallerCode?.trim();
  const modelPolicy = trace?.modelPolicy || detail.modelPolicy || trace?.mode || detail.modelResolutionType;
  const logicalPublicId = trace?.logicalModelPublicId || detail.logicalModelPublicId;
  const requestedModel = trace?.requestedModel || detail.expectedModel;
  const poolName = trace?.modelGroupName || detail.modelGroupName || trace?.modelGroupId || detail.modelGroupId;
  const requestedPoolId = trace?.modelPoolId || detail.modelPoolId;
  const providerName = trace?.platformName || detail.platformName || trace?.provider || detail.provider || DASH;
  const actualModel = upstreamModelName(detail) || DASH;
  const exchange = extractExchangeInfo(detail);
  const pocketHints = extractPocketOrPriorityHints(detail);
  const statusFailed = detail.status === 'failed' || (detail.statusCode != null && detail.statusCode >= 400);
  const statusOk = detail.status === 'succeeded' || (detail.statusCode != null && detail.statusCode >= 200 && detail.statusCode < 300);

  // 节点 3：路由机制（直接命中 / 模型池 / 回退切换 / 网关拦截）
  let mechanismTone: NodeTone = 'ok';
  let mechanismBadge: FlowNode['badge'] = { text: '直接命中', toneClass: 'is-ok' };
  let mechanismMain = '直接命中公开模型线路';
  let mechanismDetail: string | undefined;
  const mechanismPills: string[] = [];

  if (isGatewayAuth) {
    mechanismTone = 'err';
    mechanismBadge = { text: '准入拦截', toneClass: 'is-err' };
    mechanismMain = '在网关准入阶段拦截 · 未发送上游';
    mechanismDetail = detail.resolutionReason || '请核对接入密钥、调用方授权或预算限额。';
  } else if (isFallback) {
    mechanismTone = 'warn';
    mechanismBadge = { text: '发生回退', toneClass: 'is-warn' };
    mechanismMain = poolName ? `经过模型池并触发回退 · ${poolName}` : '路由发生回退切换';
    mechanismDetail = fallbackReason || '主选目标不可用或被策略跳过，已切换到备选目标。';
  } else if (poolName || requestedPoolId) {
    mechanismTone = 'acc';
    mechanismBadge = { text: '模型池', toneClass: 'is-acc' };
    mechanismMain = poolName ? `经过模型池调度 · ${poolName}` : '经过指定模型池调度';
    if (requestedPoolId && requestedPoolId !== poolName) mechanismPills.push(`池 ID: ${requestedPoolId}`);
  } else if (logicalPublicId || trace?.logicalModelId || detail.logicalModelId) {
    mechanismTone = 'ok';
    mechanismBadge = { text: '直接命中', toneClass: 'is-ok' };
    mechanismMain = '直接命中公开模型线路';
    if (trace?.offeringId || detail.offeringId) mechanismPills.push(`线路: ${trace?.offeringId || detail.offeringId}`);
  } else {
    mechanismTone = 'default';
    mechanismBadge = { text: '直连', toneClass: 'is-muted' };
    mechanismMain = '直连上游型号（未走模型池）';
  }

  const nodes: FlowNode[] = [
    {
      key: 'caller',
      label: '1 · 调用方与入口',
      icon: <Send size={13} aria-hidden="true" />,
      tone: 'default',
      main: callerLabel && callerLabel !== DASH ? callerLabel : '未标注调用方',
      pills: [
        `来源 ${sourceDisplay(sourceSystem)}`,
        ingressProtocol ? `协议 ${ingressProtocol}` : '协议未记录',
        ...(callerCode && callerCode !== callerLabel ? [callerCode] : []),
      ],
    },
    {
      key: 'policy',
      label: '2 · 策略与公开模型',
      icon: <SlidersHorizontal size={13} aria-hidden="true" />,
      tone: 'default',
      main: logicalPublicId || requestedModel || '未指定公开模型',
      pills: [
        policyDisplay(modelPolicy),
        ...(logicalPublicId && requestedModel && requestedModel !== logicalPublicId ? [`请求值 ${requestedModel}`] : []),
      ],
    },
    {
      key: 'mechanism',
      label: '3 · 路由机制',
      icon: isGatewayAuth ? <ShieldAlert size={13} aria-hidden="true" /> : <GitBranch size={13} aria-hidden="true" />,
      tone: mechanismTone,
      badge: mechanismBadge,
      main: mechanismMain,
      detail: mechanismDetail,
      pills: mechanismPills.length ? mechanismPills : undefined,
    },
    {
      key: 'exchange',
      label: '4 · Exchange 协议转接',
      icon: <ArrowLeftRight size={13} aria-hidden="true" />,
      tone: exchange.enabled ? 'acc' : 'passthrough',
      badge: exchange.enabled
        ? { text: '已转接', toneClass: 'is-acc' }
        : { text: '直通', toneClass: 'is-muted' },
      main: exchange.enabled ? '已启用 Exchange 转接' : '直通 · 未使用 Exchange',
      detail: exchange.enabled ? exchange.converterLabel : '请求按原生协议直接发往供应方，无中间格式转换。',
    },
    {
      key: 'provider',
      label: '5 · 供应方与密钥口袋',
      icon: <KeyRound size={13} aria-hidden="true" />,
      tone: isGatewayAuth ? 'passthrough' : 'default',
      main: isGatewayAuth ? '未到达任何供应方' : providerName,
      pills: isGatewayAuth ? undefined : (pocketHints.length ? pocketHints : undefined),
    },
    {
      key: 'upstream',
      label: '6 · 上游实际型号',
      icon: statusFailed
        ? <XCircle size={13} aria-hidden="true" />
        : statusOk
          ? <CheckCircle2 size={13} aria-hidden="true" />
          : <Cpu size={13} aria-hidden="true" />,
      tone: isGatewayAuth ? 'err' : statusFailed ? 'err' : statusOk ? 'ok' : 'default',
      badge: detail.statusCode != null
        ? { text: `HTTP ${detail.statusCode}`, toneClass: statusFailed ? 'is-err' : statusOk ? 'is-ok' : 'is-muted' }
        : { text: detail.status || '未记录', toneClass: statusFailed ? 'is-err' : statusOk ? 'is-ok' : 'is-muted' },
      main: isGatewayAuth ? '无上游调用' : actualModel,
    },
  ];

  return (
    <div className="lg-route-flow" data-testid="route-flow-diagram">
      <div className="lg-route-flow-head">
        <div>
          <div className="lg-route-flow-title">路由链路总览</div>
          <div className="lg-route-flow-sub">
            {trace?.mode || detail.modelResolutionType || '未记录模式'} · {trace?.transport || detail.transport || '未记录传输'}
          </div>
        </div>
        {isFallback ? (
          <span className="a3-tag is-warn">已回退</span>
        ) : exchange.enabled ? (
          <span className="a3-tag is-acc">Exchange 转接</span>
        ) : (
          <span className="a3-tag is-ok">直通命中</span>
        )}
      </div>

      <ol className="lg-route-flow-track" aria-label="请求路由流向">
        {nodes.map((node, index) => {
          const isLast = index === nodes.length - 1;
          return (
            <li key={node.key} className="lg-route-node-item" data-route-node={node.key}>
              <div className="lg-route-rail" aria-hidden="true">
                <span className={`lg-route-rail-dot is-${node.tone}`}>{node.icon}</span>
                {!isLast ? (
                  <span className={`lg-route-rail-line${node.tone === 'passthrough' ? ' is-passthrough' : node.tone === 'warn' ? ' is-warn' : ''}`} />
                ) : null}
              </div>
              <div className={`lg-route-card is-${node.tone}`}>
                <div className="lg-route-card-top">
                  <span className="lg-route-step-label">{node.label}</span>
                  {node.badge ? <span className={`a3-tag ${node.badge.toneClass}`}>{node.badge.text}</span> : null}
                </div>
                <div className="lg-route-card-main">{node.main}</div>
                {node.detail ? <div className="lg-route-card-detail">{node.detail}</div> : null}
                {node.pills?.length ? (
                  <div className="lg-route-card-chips">
                    {node.pills.map((pill) => (
                      <span key={pill} className="lg-route-meta-pill">{pill}</span>
                    ))}
                  </div>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
