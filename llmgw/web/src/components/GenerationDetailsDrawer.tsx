// 右侧详情抽屉（createPortal 到 body + inline 高度 + 滚动区 minHeight:0 + overscroll contain）。
// 移植自 prd-admin GenerationDetailsDrawer，主题 token，缺字段统一「—」。

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ArrowUpRight, ChevronLeft, ChevronRight, Clock3, Coins, Copy, Gauge, Image as ImageIcon, RefreshCw, RotateCcw, Timer, X } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { buildLogDetailHref, buildLogTraceHref, getLogTaskContext, type LogTaskContext } from '@/lib/logNavigation';
import { getKeyLoopEvidence, getLogDetail, getStoredTenant } from '@/lib/api';
import { canUseCapability } from '@/lib/access';
import * as AuthModule from '@/lib/auth';
import type { UpstreamEvidenceItem } from '@/lib/keyLoopTypes';
import type { LlmLogDetail } from '@/lib/types';
import { Chip, SectionLoader } from './ui';
import { AppEntityIcon, ModelEntityIcon, ProviderEntityIcon } from './LogEntityIcon';
import './GenerationDetailsDrawer.css';
import './a3/proactive.css';
import { MODEL_FALLBACK_LABEL, MODEL_FALLBACK_SCOPE, formatModelFallback, upstreamModelName, DASH, appDisplayName, gatewayRejection, describeGatewayAuthDetail, computeTokPerSec, costKindBadgeLabel, costKindLabel, spendEvidence, fmtCost, fmtMs, deriveLifecycle, getProtocolMeta, requestPurposeLabel } from '@/lib/logsHelpers';
import { diagnoseFailure } from '@/lib/failureDiagnosis';

function MetricCard({ title, value, note, icon }: { title: string; value: string; note?: ReactNode; icon: ReactNode }) {
  return (
    <div
      style={{
        flexShrink: 0,
        padding: '8px 0',
        minWidth: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--fs-secondary)', color: 'var(--text-muted)' }}>{icon}{title}</div>
      <div className="tabular" style={{ marginTop: 4, fontSize: 'var(--fs-heading)', fontWeight: 650, color: 'var(--text-primary)' }}>{value}</div>
      {note ? <div style={{ display: 'flex', alignItems: 'center', minWidth: 0, fontSize: 'var(--fs-caption)', marginTop: 3, color: 'var(--text-muted)' }}>{note}</div> : null}
    </div>
  );
}

function Row({ k, v, mono, copy }: { k: string; v?: string | null; mono?: boolean; copy?: boolean }) {
  const val = v && v.trim() ? v : DASH;
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: 12,
        padding: '5px 0',
        borderBottom: '1px solid var(--border-subtle)',
      }}
    >
      <span style={{ fontSize: 'var(--fs-body)', flexShrink: 0, color: 'var(--text-muted)' }}>{k}</span>
      <span
        style={{
          fontSize: 'var(--fs-body)',
          textAlign: 'right',
          wordBreak: 'break-all',
          color: 'var(--text-secondary)',
          fontFamily: mono ? 'var(--font-mono)' : undefined,
        }}
      >
        {val}
        {copy && v ? (
          <button
            style={{ marginLeft: 6, verticalAlign: 'middle', opacity: 0.6, background: 'none', border: 'none', color: 'inherit' }}
            onClick={() => navigator.clipboard?.writeText(v)}
            title="复制"
          >
            <Copy size={14} />
          </button>
        ) : null}
      </span>
    </div>
  );
}

function CodeBlock({ body, empty = '暂无数据' }: { body?: string | null; empty?: string }) {
  return (
    <pre
      style={{
        margin: 0,
        minHeight: 220,
        maxHeight: 420,
        overflow: 'auto',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        fontSize: 'var(--fs-secondary)',
        lineHeight: 1.55,
        color: body ? 'var(--text-secondary)' : 'var(--text-muted)',
        background: 'var(--bg-base)',
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-sm)',
        padding: 12,
      }}
    >
      {body || empty}
    </pre>
  );
}

function formatBytes(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes)) return DASH;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / 1024 / 102.4) / 10} MB`;
}

function generationSpeed(detail: LlmLogDetail): string {
  if (detail.imageSuccessCount && detail.durationMs && detail.durationMs > 0) {
    const secondsPerImage = Math.round((detail.durationMs / detail.imageSuccessCount) / 100) / 10;
    return `${secondsPerImage}s/image`;
  }
  const tps = computeTokPerSec(detail.outputTokens, detail.durationMs);
  if (tps != null) return `${tps} tok/s`;
  return DASH;
}

function operationLabel(operation?: string | null): string {
  return ({
    invoke: '同步调用',
    submit: '异步任务提交',
    status: '状态查询',
    download: '结果下载',
    cancel: '取消任务',
    probe: '健康探测',
  } as Record<string, string>)[operation ?? ''] ?? operation ?? DASH;
}

function ImageResponseGallery({ detail }: { detail: LlmLogDetail }) {
  const images = detail.outputImages ?? [];
  if (images.length === 0) {
    if (!detail.outputImageCaptureStatus) return null;
    const message = detail.outputImageCaptureStatus === 'pending'
      ? '图片已返回，正在异步保存预览，不影响本次响应。'
      : detail.outputImageCaptureStatus === 'failed'
        ? `图片预览保存失败：${detail.outputImageCaptureError || '未提供原因'}`
        : detail.outputImageCaptureStatus === 'queue_full'
          ? '图片预览存储队列繁忙，原始响应已正常返回。'
          : null;
    return message ? <div className="lg-generation-image-status">{message}</div> : null;
  }

  return (
    <section className="lg-generation-images" aria-label={`响应图片，共 ${images.length} 张`}>
      <div className="lg-generation-images-heading">
        <span><ImageIcon size={15} aria-hidden="true" />响应图片</span>
        <strong>{images.length} {images.length === 1 ? 'image' : 'images'}</strong>
      </div>
      <div className="lg-generation-image-grid">
        {images.map((image, index) => (
          <a
            key={image.sha256 || image.url || index}
            href={image.originalUrl || image.url}
            target="_blank"
            rel="noreferrer"
            className="lg-generation-image"
            title={`打开第 ${index + 1} 张原图`}
          >
            <img src={image.url} alt={image.label || `响应图片 ${index + 1}`} loading="lazy" referrerPolicy="no-referrer" />
            <span>
              <strong>{image.label || `生成结果 ${index + 1}`}</strong>
              <small>{[image.mimeType, formatBytes(image.sizeBytes)].filter((value) => value && value !== DASH).join(' · ') || '已存储'}</small>
            </span>
          </a>
        ))}
      </div>
      <p>图片由后台异步保存；原始接口响应仍按上游协议返回 Base64 或 URL，不等待日志存储。</p>
    </section>
  );
}

function RouterTracePanel({ detail }: { detail: LlmLogDetail }) {
  const trace = detail.routerTrace;
  const actual = upstreamModelName(detail);
  const requested = trace?.requestedModel || detail.expectedModel;
  const route = trace?.logicalModelPublicId || detail.logicalModelPublicId;
  const routeId = trace?.logicalModelId || detail.logicalModelId;
  // 只有明确命中同一个路由的请求值才合并。真正的跨型号回退仍并排显示请求与实际型号。
  const routeAlias = route && requested === route && route !== actual ? route : null;
  const steps = trace?.steps?.length
    ? trace.steps
    : [
        { order: 1, stage: 'provider', label: 'actual model', value: actual, status: 'info' },
        { order: 2, stage: 'transport', label: 'transport', value: detail.transport, status: 'info' },
      ].filter((step) => step.value);
  const visibleSteps = routeAlias ? steps.filter(step => {
    if (step.status !== 'info') return true;
    if (step.stage === 'policy' && step.label === 'requested model') return step.value !== routeAlias;
    if (step.stage === 'model' && step.label === 'logical model')
      return step.value !== routeAlias && step.value !== `${routeAlias} (${routeId})`;
    return true;
  }) : steps;
  return (
    <div
      style={{
        borderRadius: 'var(--radius-sm)',
        border: '1px solid var(--border-subtle)',
        background: 'var(--bg-surface)',
        padding: 12,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center', marginBottom: 10 }}>
        <div>
          <div style={{ fontSize: 'var(--fs-body)', fontWeight: 600, color: 'var(--text-primary)' }}>路由过程</div>
          <div style={{ marginTop: 2, fontSize: 'var(--fs-micro)', color: 'var(--text-muted)' }}>
            {trace?.mode || detail.modelResolutionType || 'unknown'} · {trace?.transport || detail.transport || 'unknown transport'}
          </div>
        </div>
        {trace?.isFallback || detail.isFallback ? (
          <span style={{ borderRadius: 999, padding: '2px 8px', fontSize: 'var(--fs-micro)', fontWeight: 650, color: '#f59e0b', background: 'rgba(245,158,11,0.15)' }}>
            fallback
          </span>
        ) : null}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8, marginBottom: 10 }}>
        <TraceMini label="来源" value={trace?.sourceSystem || detail.sourceSystem} />
        <TraceMini label="入口" value={trace?.ingressProtocol || detail.ingressProtocol} />
        <TraceMini label="运行 ID" value={trace?.runId || detail.runId} mono />
        <TraceMini label="路由策略" value={trace?.modelPolicy || detail.modelPolicy || trace?.mode || detail.modelResolutionType} />
        {!routeAlias && <TraceMini label="请求指定值" value={requested} mono />}
        {!routeAlias && <TraceMini label="路由标识" value={route || routeId} mono />}
        <TraceMini label="Offering" value={trace?.offeringId || detail.offeringId} mono />
        <TraceMini label="实际模型" value={actual} mono />
        <TraceMini label="请求模型池" value={trace?.modelPoolId || detail.modelPoolId} mono />
        <TraceMini label="实际模型池" value={trace?.modelGroupName || detail.modelGroupName || trace?.modelGroupId || detail.modelGroupId} />
        <TraceMini label="Provider" value={trace?.platformName || detail.platformName || trace?.platformId || detail.platformId} />
      </div>
      {routeAlias && (
        <details key={detail.id} className="pg-details" style={{ margin: '0 0 10px' }}>
          <summary><ChevronRight size={14} className="pg-details-chev" aria-hidden="true" />查看原始路由标识</summary>
          <TraceMini label="请求原值与路由标识" value={routeAlias} mono />
          {routeId && <TraceMini label="路由 ID" value={routeId} mono />}
        </details>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {visibleSteps.map((step) => {
          const warning = step.status === 'warning' || step.stage === 'fallback';
          return (
            <div key={`${step.order}-${step.stage}-${step.label}`} style={{ display: 'grid', gridTemplateColumns: '78px 120px minmax(0, 1fr)', gap: 8, alignItems: 'start' }}>
              <span style={{ fontSize: 'var(--fs-micro)', color: 'var(--text-muted)', textTransform: 'uppercase' }}>{step.stage}</span>
              <span style={{ fontSize: 'var(--fs-micro)', color: warning ? '#f59e0b' : 'var(--text-secondary)' }}>{step.label}</span>
              <span style={{ fontSize: 'var(--fs-micro)', color: 'var(--text-primary)', wordBreak: 'break-word', fontFamily: 'var(--font-mono)' }}>
                {step.value || DASH}
              </span>
            </div>
          );
        })}
      </div>
      {trace?.fallbackReason || detail.fallbackReason ? (
        <div style={{ marginTop: 10, fontSize: 'var(--fs-micro)', color: '#f59e0b', wordBreak: 'break-word' }}>
          {trace?.fallbackReason || detail.fallbackReason}
        </div>
      ) : null}
    </div>
  );
}

function ProviderResponses({ detail }: { detail: LlmLogDetail }) {
  const attempts = detail.providerAttempts ?? [];
  const maxDuration = Math.max(1, ...attempts.map((attempt) => attempt.durationMs ?? 0));
  const isGatewayAuth = detail.provider === 'gateway-auth';
  return (
    <section>
      <div style={{ fontSize: 'var(--fs-secondary)', fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>上游响应</div>
      {!attempts.length ? (
        <p>{isGatewayAuth ? '本次调用在网关准入阶段已被拦截，未向任何上游发送请求（0 上游耗时、0 计费）。' : '缺少逐次上游尝试证据'}</p>
      ) : null}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {attempts.map((attempt) => {
          const warning = attempt.status === 'skipped' || attempt.status === 'failed';
          const provider = attempt.platformName || attempt.provider || attempt.platformId || DASH;
          const pool = attempt.modelGroupName || attempt.modelGroupId;
          return (
            <div
              className="lg-provider-response-row"
              key={`${attempt.order}-${attempt.stage}-${attempt.model || provider}`}
              style={{
                display: 'grid',
                gridTemplateColumns: '32px minmax(0, 1fr) auto',
                gap: 12,
                alignItems: 'start',
                borderRadius: 'var(--radius-sm)',
                padding: '11px 12px',
                background: warning ? 'rgba(245,158,11,0.08)' : 'var(--bg-input)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <span style={{ fontSize: 'var(--fs-secondary)', color: 'var(--text-muted)' }}>#{attempt.order || 1}</span>
              <span className="lg-provider-response-main">
                <span className="lg-provider-response-provider">{provider}</span>
                <span className="lg-provider-response-model">{attempt.model || DASH}</span>
                <span className="lg-provider-response-track" aria-hidden="true">
                  <span
                    className={warning ? 'is-warning' : ''}
                    style={{ width: `${Math.max(5, ((attempt.durationMs ?? 0) / maxDuration) * 100)}%` }}
                  />
                </span>
                {pool ? <span className="lg-provider-response-pool">模型池：{pool}</span> : null}
                {attempt.error || attempt.reason ? (
                  <span className="lg-provider-response-reason" style={{ color: warning ? 'var(--warn)' : 'var(--text-muted)' }}>
                    {attempt.error || attempt.reason}
                  </span>
                ) : null}
              </span>
              <span className="tabular" style={{ fontSize: 'var(--fs-secondary)', color: 'var(--text-muted)', textAlign: 'right', whiteSpace: 'nowrap' }}>
                {attempt.statusCode ? `HTTP ${attempt.statusCode}` : attempt.status || '待响应'}
                <span style={{ display: 'block', marginTop: 2 }}>{attempt.durationMs == null ? DASH : fmtMs(attempt.durationMs)}</span>
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function TraceMini({ label, value, mono }: { label: string; value?: string | null; mono?: boolean }) {
  return (
    <div style={{ border: '1px solid var(--border-subtle)', background: 'var(--bg-input)', borderRadius: 'var(--radius-sm)', padding: '7px 8px', minWidth: 0 }}>
      <div style={{ fontSize: 'var(--fs-micro)', color: 'var(--text-muted)' }}>{label}</div>
      <div
        style={{
          marginTop: 2,
          fontSize: 'var(--fs-micro)',
          color: 'var(--text-secondary)',
          wordBreak: 'break-word',
          fontFamily: mono ? 'var(--font-mono)' : undefined,
        }}
      >
        {value || DASH}
      </div>
    </div>
  );
}

function prettyJson(body?: string | null): string | null {
  if (!body) return null;
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

function transportLabel(transport?: string | null): string {
  return transport && transport.trim() ? transport.trim() : DASH;
}

function generationAppName(detail: LlmLogDetail): string {
  return appDisplayName(detail);
}

function fidelityChips(detail: LlmLogDetail): { label: string; color: string; bg: string }[] {
  const chips: { label: string; color: string; bg: string }[] = [];
  const proto = getProtocolMeta(detail.protocol);
  if (proto) chips.push({ label: proto.label, color: proto.color, bg: proto.bg });
  if (detail.transport) chips.push({ label: transportLabel(detail.transport), color: 'var(--accent)', bg: 'var(--accent-soft)' });
  try {
    const body = JSON.parse(detail.requestBodyRedacted || '{}');
    if (typeof body?.top_p === 'number') chips.push({ label: `top_p=${body.top_p}`, color: '#a5b4fc', bg: 'rgba(165,180,252,0.16)' });
    if (typeof body?.top_k === 'number') chips.push({ label: `top_k=${body.top_k}`, color: '#a5b4fc', bg: 'rgba(165,180,252,0.16)' });
    const tools = Array.isArray(body?.tools) ? body.tools.length : 0;
    if (tools > 0) chips.push({ label: `tools=${tools}`, color: '#38bdf8', bg: 'rgba(56,189,248,0.16)' });
  } catch {
    /* ignore */
  }
  return chips;
}

export function GenerationDetailsDrawer({
  logId,
  onClose,
  onPrevious,
  onNext,
  presentation = 'drawer',
  returnLabel = '返回请求记录',
  navigationContext,
}: {
  logId: string;
  onClose: () => void;
  onPrevious?: () => void;
  onNext?: () => void;
  presentation?: 'drawer' | 'page' | 'split';
  returnLabel?: string;
  navigationContext?: LogTaskContext;
}) {
  const isPage = presentation === 'page';
  const isSplit = presentation === 'split';
  const location = useLocation();
  const context = { ...(navigationContext || getLogTaskContext(location.search)), selectedLogId: getLogTaskContext(location.search).selectedLogId || logId };
  const auth = typeof AuthModule.useOptionalAuth === 'function'
    ? AuthModule.useOptionalAuth()
    : (() => {
        try {
          return typeof AuthModule.useAuth === 'function' ? AuthModule.useAuth() : null;
        } catch {
          return null;
        }
      })();
  const tenant = auth?.tenant ?? getStoredTenant();
  const canReadUpstreamEvidence = canUseCapability(tenant?.role, 'configWrite');
  const [detail, setDetail] = useState<LlmLogDetail | null>(null);
  const [upstreamEvidence, setUpstreamEvidence] = useState<UpstreamEvidenceItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [viewTab, setViewTab] = useState<'overview' | 'content' | 'routing' | 'audit'>('overview');
  const spend = spendEvidence(detail?.spend);
  const rejection = detail && gatewayRejection(detail);
  const hasFailureEvidence = Boolean(detail && (detail.error || detail.status === 'failed'));
  const [reload, setReload] = useState(0);
  const [bodyTab, setBodyTab] = useState<'request' | 'response' | 'raw'>('request');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setDetail(null);
    setLoadError(null);
    setViewTab('overview');
    setBodyTab('request');
    getLogDetail(logId).then((res) => {
      if (!alive) return;
      if (res.success && res.data) {
        setDetail(res.data);
      } else {
        setDetail(null);
        setLoadError(res.error?.message || '请求详情加载失败，请稍后重试');
      }
      setLoading(false);
    }).catch(() => {
      if (!alive) return;
      setDetail(null);
      setLoadError('请求详情加载失败，请稍后重试');
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [logId, reload]);

  useEffect(() => {
    if (!detail?.requestId || !canReadUpstreamEvidence || (detail.requestPurpose !== 'key-verification' && detail.requestPurpose !== 'model-test')) {
      setUpstreamEvidence([]);
      return;
    }
    let alive = true;
    getKeyLoopEvidence({ requestId: detail.requestId, limit: 5 }).then((res) => {
      if (alive && res.success && Array.isArray(res.data?.items)) {
        setUpstreamEvidence(res.data.items);
      }
    }).catch(() => {
      if (alive) setUpstreamEvidence([]);
    });
    return () => {
      alive = false;
    };
  }, [detail?.requestId, detail?.requestPurpose, canReadUpstreamEvidence]);

  useEffect(() => {
    if (isPage) return;
    const isEditableElement = (node: EventTarget | null): boolean => {
      if (!(node instanceof HTMLElement)) return false;
      const tag = node.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (node.isContentEditable) return true;
      return Boolean(node.closest('input, textarea, select, [contenteditable="true"]'));
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (isEditableElement(e.target) || isEditableElement(document.activeElement)) return;
        if (e.key === 'ArrowLeft' && onPrevious) onPrevious();
        if (e.key === 'ArrowRight' && onNext) onNext();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isPage, onClose, onNext, onPrevious]);

  const streaming = detail?.isStreaming == null ? DASH : detail.isStreaming ? '是' : '否';
  const upstreamModel = detail && upstreamModelName(detail);
  const promptBody = detail ? [detail.questionText, detail.systemPromptText].filter(Boolean).join('\n\n---\n\n') || null : null;
  const responseBody = detail
    ? [detail.answerText, detail.thinkingText ? `Thinking\n${detail.thinkingText}` : null, detail.responseToolCalls ? `Tool calls\n${prettyJson(detail.responseToolCalls)}` : null]
        .filter(Boolean)
        .join('\n\n---\n\n') || null
    : null;
  const rawBody = detail
    ? [
        `id: ${detail.id}`,
        `requestId: ${detail.requestId}`,
        `status: ${detail.status}`,
        `model: ${upstreamModel || DASH}`,
        `provider: ${detail.provider}`,
        '',
        prettyJson(detail.requestBodyRedacted) || '',
      ].join('\n')
    : null;

  const panel = (
    <div
      role={isPage ? undefined : isSplit ? 'region' : 'dialog'}
      aria-modal={isPage || isSplit ? undefined : true}
      aria-label={isPage ? undefined : '请求详情'}
      data-a3="log-drawer"
      data-testid={isSplit ? 'log-split-pane' : undefined}
      className={isSplit ? 'pg-logs-pane' : undefined}
      onClick={(e) => e.stopPropagation()}
      style={isPage ? {
        position: 'relative',
        height: '100%',
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--bg-page)',
      } : isSplit ? undefined : {
        position: 'absolute',
        top: 0,
        right: 0,
        height: '100vh',
        width: 'min(820px, 100vw)',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--bg-page)',
        borderLeft: '1px solid var(--border-subtle)',
        boxShadow: 'var(--shadow-drawer)',
      }}
    >
        <div
          style={{
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          padding: '12px 14px',
            borderBottom: '1px solid var(--border-subtle)',
          }}
        >
          <div>
            {isPage ? (
              <h1 style={{ margin: 0, fontSize: 'var(--fs-title)', fontWeight: 650, color: 'var(--text-primary)' }}>请求详情</h1>
            ) : (
              <h2 style={{ margin: 0, fontSize: 'var(--fs-metric)', fontWeight: 'var(--fw-strong)', color: 'var(--text-primary)' }}>请求详情</h2>
            )}
            {detail ? <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginTop: 5 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '2px 8px', border: '1px solid var(--border-subtle)', borderRadius: 999, color: 'var(--text-primary)', fontSize: 'var(--fs-secondary)' }} title={upstreamModel || '未记录上游型号'}><ModelEntityIcon model={upstreamModel || DASH} />{upstreamModel || DASH}</span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '2px 8px', border: '1px solid var(--border-subtle)', borderRadius: 999, color: 'var(--text-secondary)', fontSize: 'var(--fs-secondary)' }}><ProviderEntityIcon provider={detail.platformName || detail.provider} />{detail.platformName || detail.provider || '上游未记录'}</span>
              {detail.appCallerCode ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '2px 8px', border: '1px solid var(--border-subtle)', borderRadius: 999, color: 'var(--text-secondary)', fontSize: 'var(--fs-secondary)' }}><AppEntityIcon app={generationAppName(detail)} sourceSystem={detail.sourceSystem} />{generationAppName(detail)}</span> : null}
              <span className="tabular" style={{ color: 'var(--text-muted)', fontSize: 'var(--fs-secondary)' }}>{new Date(detail.startedAt).toLocaleString('zh-CN', { hour12: false })}</span>
            </div> : <div style={{ marginTop: 3, fontSize: 'var(--fs-secondary)', color: 'var(--text-muted)' }}>{logId}</div>}
          </div>
          <div className="lg-generation-header-actions">
            {!isPage ? <Link to={buildLogDetailHref(logId, context)} title="在独立页面打开">独立页面<ArrowUpRight size={14} /></Link> : null}
            <button aria-label={isPage ? returnLabel : '关闭详情'} onClick={onClose} style={{ width: isPage ? 'auto' : 44, minWidth: 44, height: 44, padding: isPage ? '0 10px' : 0, gap: 7, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'none', border: isPage ? '1px solid var(--border-subtle)' : 'none', borderRadius: 'var(--radius-sm)', color: 'var(--text-secondary)', fontSize: 'var(--fs-secondary)' }}>
              {isPage ? <><ArrowLeft size={16} />{returnLabel}</> : <X size={18} />}
            </button>
          </div>
        </div>

        <div className={isPage ? 'lg-generation-page-body' : undefined} style={{ flex: 1, padding: isPage ? '18px 20px 28px' : '12px 14px 18px', minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}>
          {loading ? (
            <SectionLoader text="正在加载详情…" />
          ) : loadError || !detail ? (
            <div className="lg-generation-load-error" role="alert">
              <div style={{ fontSize: 'var(--fs-heading)', fontWeight: 600, color: 'var(--text-primary)' }}>无法打开这条生成记录</div>
              <div style={{ marginTop: 6, fontSize: 'var(--fs-body)', color: 'var(--text-muted)' }}>{loadError || '这条记录不存在，或当前租户无权查看。'}</div>
              <button type="button" onClick={() => setReload(value => value + 1)}>重新读取</button> <button type="button" onClick={onClose}>{isPage ? returnLabel : '关闭详情'}</button>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                {!hasFailureEvidence ? (() => {
                  const lc = deriveLifecycle(detail);
                  return (
                    <span
                      className={lc.pulse ? 'lg-pulse' : undefined}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        borderRadius: 999,
                        padding: '0 8px',
                        height: 22,
                        fontSize: 'var(--fs-micro)',
                        fontWeight: 600,
                        color: lc.color,
                        background: lc.bg,
                      }}
                      title="请求生命周期：区分已发送未收到 / 接收中 / 已完成"
                    >
                      <span style={{ display: 'inline-block', width: 6, height: 6, borderRadius: 999, background: lc.color }} />
                      {lc.label}{detail.statusCode != null ? ` · HTTP ${detail.statusCode}` : ''}
                    </span>
                  );
                })() : null}
                {requestPurposeLabel(detail.requestPurpose) ? (
                  <span
                    data-purpose={detail.requestPurpose || undefined}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      borderRadius: 999,
                      padding: '0 8px',
                      height: 22,
                      fontSize: 'var(--fs-micro)',
                      fontWeight: 400,
                      color: 'var(--text-secondary)',
                      background: 'var(--bg-elevated)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    {requestPurposeLabel(detail.requestPurpose)}
                  </span>
                ) : null}
                {fidelityChips(detail).map((c, i) => (
                  <span
                    key={i}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      borderRadius: 999,
                      padding: '0 8px',
                      height: 22,
                      fontSize: 'var(--fs-micro)',
                      fontWeight: 600,
                      color: c.color,
                      background: c.bg,
                    }}
                  >
                    {c.label}
                  </span>
                ))}
              </div>

                  {hasFailureEvidence ? (() => {
                    const diag = diagnoseFailure(detail);
                    const authHint = rejection?.hint || describeGatewayAuthDetail(detail);
                    const isGatewayAuth = detail.provider === 'gateway-auth';
                    return (
                      <div className="lg-generation-error" data-testid="plain-failure-diagnosis">
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                          <strong>{diag.whatHappened}</strong>
                          <span style={{ fontSize: 'var(--fs-caption)', color: 'var(--text-muted)' }}>
                            责任归属：{diag.ownerLabel}{detail.statusCode != null ? ` · HTTP ${detail.statusCode}` : ''}
                          </span>
                        </div>
                        <div style={{ color: 'var(--text-secondary)', fontSize: 'var(--fs-secondary)', marginTop: 4 }}>
                          {authHint || diag.explanation}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginTop: 10 }}>
                          {diag.actionLabel && diag.actionTo ? (
                            <Link
                              to={diag.actionTo}
                              onClick={onClose}
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                height: 'var(--control-h-sm)',
                                padding: '0 12px',
                                borderRadius: 'var(--radius)',
                                background: 'var(--accent-fill)',
                                color: 'var(--accent-contrast)',
                                fontWeight: 600,
                                fontSize: 'var(--fs-secondary)',
                                textDecoration: 'none',
                              }}
                            >
                              {diag.actionLabel}
                            </Link>
                          ) : null}
                          <Link to={buildLogTraceHref(detail.id, context)}>
                            {isGatewayAuth ? '查看完整关联调用链' : '核对上游尝试与失败依据'}
                          </Link>
                        </div>
                        <details className="pg-details" style={{ marginTop: 10 }}>
                          <summary>
                            <ChevronRight size={14} className="pg-details-chev" aria-hidden="true" />
                            <span>查看技术详情与原始错误（供研发核对）</span>
                          </summary>
                          <pre style={{ marginTop: 6 }}>{detail.error || '错误原因未记录，请核对逐次上游尝试的状态与证据。'}</pre>
                        </details>
                      </div>
                    );
                  })() : null}

              <div className="lg-generation-view-tabs" role="tablist" aria-label="生成详情分类">
                {[
                  ['overview', '概览'],
                  ['content', '请求与响应'],
                  ['routing', '路由'],
                  ['audit', '审计'],
                ].map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={viewTab === key}
                    onClick={() => setViewTab(key as typeof viewTab)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {viewTab === 'overview' ? (
                <div className="lg-generation-tab-panel" role="tabpanel">
                  <div className="lg-generation-metrics" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '8px 20px' }}>
                    {detail.durationMs != null ? <MetricCard title="上游耗时" value={fmtMs(detail.durationMs)} icon={<Clock3 size={15} aria-hidden="true" />} /> : null}
                    {detail.firstByteAt ? <MetricCard title="首字节" value={fmtMs(Date.parse(detail.firstByteAt) - Date.parse(detail.startedAt))} icon={<Timer size={15} aria-hidden="true" />} /> : null}
                    {generationSpeed(detail) !== DASH ? <MetricCard title="生成速度" value={generationSpeed(detail)} note={detail.imageSuccessCount ? '图片为平均每张生成耗时' : undefined} icon={<Gauge size={15} aria-hidden="true" />} /> : null}
                    <MetricCard
                      title="金额"
                      value={spend && detail.spend?.source !== 'currency' ? spend.amount ?? '未计入' : (detail.providerReportedCost == null
                        ? (detail.estimatedCost == null ? '未知' : fmtCost(detail.estimatedCost, detail.estimatedCostCurrency))
                        : fmtCost(detail.providerReportedCost, detail.providerCostCurrency))}
                      note={detail.spend && spend
                        ? <span title={spend.title}>{spend.amount == null ? detail.spend.reason : spend.label}
                            {detail.reconciliationStatus ? ' · ' + detail.reconciliationStatus : null}</span>
                        : detail.providerReportedCost != null
                        ? <>
                            <Chip
                              label={costKindBadgeLabel(detail.costKind, detail.platformName || detail.provider)}
                              color="var(--text-muted)"
                              bg="var(--bg-elevated)"
                              title={costKindLabel(detail.costKind, detail.platformName || detail.provider)}
                            />
                            {detail.reconciliationStatus ? <span style={{ marginLeft: 6 }}>{detail.reconciliationStatus}</span> : null}
                          </>
                        : detail.estimatedCost == null
                          // 后端已经算过「为什么算不出」，直接把那句话端出来：
                          // 「缺输入单价」和「价格还是 CNY 口径」是两件要做不同事的情况，
                          // 笼统一句「未知」逼用户自己去猜该动哪儿。兜底文案保持不变。
                          ? (detail.costUnpricedReason || '未知：缺 token 或价格快照')
                          : <Chip
                              label={costKindBadgeLabel(detail.costKind, detail.platformName || detail.provider)}
                              color="var(--text-muted)"
                              bg="var(--bg-elevated)"
                              title={costKindLabel(detail.costKind, detail.platformName || detail.provider)}
                            />}
                      icon={<Coins size={15} aria-hidden="true" />}
                    />
                    <MetricCard
                      title={detail.imageSuccessCount ? '用量' : 'Token'}
                      value={detail.imageSuccessCount
                        ? `${detail.imageSuccessCount} ${detail.imageSuccessCount === 1 ? 'image' : 'images'}`
                        : detail.inputTokens == null && detail.outputTokens == null ? '未记录' : `${detail.inputTokens ?? DASH} → ${detail.outputTokens ?? DASH}`}
                      note={detail.imageSuccessCount
                        ? (detail.inputTokens != null || detail.outputTokens != null
                          ? `Token ${detail.inputTokens ?? DASH} → ${detail.outputTokens ?? DASH}`
                          : '上游未返回 Token')
                        : '输入 → 输出'}
                      icon={detail.imageSuccessCount ? <ImageIcon size={15} aria-hidden="true" /> : <Coins size={15} aria-hidden="true" />}
                    />
                    <MetricCard
                      title={MODEL_FALLBACK_LABEL}
                      value={formatModelFallback(detail.isFallback)}
                      note={<><details className="lg-fallback-scope"><summary>回退口径</summary>{MODEL_FALLBACK_SCOPE}</details>{detail.isFallback === true && detail.fallbackReason ? <span>{detail.fallbackReason}</span> : null}</>}
                      icon={<RotateCcw size={15} aria-hidden="true" />}
                    />
                    {detail.upstreamCallCount > 1 || detail.operation !== 'invoke' ? (
                      <MetricCard
                        title="异步调用链"
                        value={`${detail.upstreamCallCount || 1} 次上游调用`}
                        note={`${detail.statusQueryCount || 0} 次状态查询`}
                        icon={<RefreshCw size={15} aria-hidden="true" />}
                      />
                    ) : null}
                  </div>
                  {(!detail.firstByteAt || generationSpeed(detail) === DASH || detail.durationMs == null) ? <p className="lg-generation-missing">未记录：{[!detail.firstByteAt ? '首字节' : null, generationSpeed(detail) === DASH ? '生成速度' : null, detail.durationMs == null ? '上游耗时' : null].filter(Boolean).join('、')}</p> : null}
                  <section className="lg-generation-identity">
                    <div style={{ fontSize: 'var(--fs-secondary)', fontWeight: 600, marginBottom: 4, color: 'var(--text-primary)' }}>请求信息</div>
                    {!detail.appCallerCode ? <Row k="应用" v={generationAppName(detail)} /> : null}
                    {detail.requestPurpose ? <Row k="请求用途" v={requestPurposeLabel(detail.requestPurpose) ?? detail.requestPurpose} /> : null}
                    <Row k="操作类型" v={operationLabel(detail.operation)} />
                    <Row k="协议" v={detail.protocol || detail.ingressProtocol} />
                    <Row k="结束原因" v={detail.finishReason} />
                  </section>
                  {!hasFailureEvidence ? <Link className="lg-trace-link" to={buildLogTraceHref(detail.id, context)}>查看完整关联调用链</Link> : null}
                  <ProviderResponses detail={detail} />

                </div>
              ) : null}

              {viewTab === 'content' ? (
                <div className="lg-generation-tab-panel" role="tabpanel">
                  <section>
                    <div style={{ fontSize: 'var(--fs-secondary)', fontWeight: 600, marginBottom: 4, color: 'var(--text-primary)' }}>请求身份</div>
                    {!detail.appCallerCode ? <Row k="应用" v={generationAppName(detail)} /> : null}
                    <Row k="接入密钥" v={detail.serviceKeyPrefix || detail.serviceKeyId} mono copy />
                    <Row k="Request ID" v={detail.requestId} mono copy />
                    <Row k="逻辑请求 ID" v={detail.logicalRequestId} mono copy />
                    <Row k="Provider 任务 ID" v={detail.providerTaskId} mono copy />
                    <Row k="Generation ID" v={detail.id} mono copy />
                    <Row k="流式响应" v={streaming} />
                  </section>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="lg-generation-body-tabs" role="tablist" aria-label="请求响应内容">
                      {[
                        ['request', '请求内容'],
                        ['response', '响应内容'],
                        ['raw', '原始数据'],
                      ].map(([key, label]) => (
                        <button
                          key={key}
                          type="button"
                          role="tab"
                          aria-selected={bodyTab === key}
                          onClick={() => setBodyTab(key as typeof bodyTab)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    {bodyTab === 'request' ? <CodeBlock body={promptBody || prettyJson(detail.requestBodyRedacted)} empty="未记录请求内容" /> : null}
                    {bodyTab === 'response' ? (
                      <>
                        <ImageResponseGallery detail={detail} />
                        <CodeBlock
                          body={responseBody}
                          empty={detail.outputImageCaptureStatus === 'pending' ? '图片已返回，预览正在异步保存' : '未记录响应内容'}
                        />
                      </>
                    ) : null}
                    {bodyTab === 'raw' ? <CodeBlock body={rawBody} empty="未记录原始数据" /> : null}
                  </div>
                  {detail.responseToolCalls ? (
                    <div className="lg-generation-tool-calls">
                      <div>函数调用 tool_calls{typeof detail.toolCallCount === 'number' ? ` ×${detail.toolCallCount}` : ''}</div>
                      <pre>{prettyJson(detail.responseToolCalls)}</pre>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {viewTab === 'routing' ? (
                <div className="lg-generation-tab-panel" role="tabpanel">
                  <RouterTracePanel detail={detail} />
                  <section>
                    <div style={{ fontSize: 'var(--fs-secondary)', fontWeight: 600, marginBottom: 4, color: 'var(--text-primary)' }}>治理策略</div>
                    <Row k="模型策略" v={detail.modelPolicy} />
                    <Row k="请求模型池" v={detail.modelPoolId} mono />
                    <Row k="解析原因" v={detail.resolutionReason} />
                    <Row k="参数策略" v={detail.parameterPolicy} />
                    <Row k="被丢弃参数" v={detail.droppedParameters?.length ? detail.droppedParameters.join(', ') : null} mono />
                    <Row k="提示词策略" v={detail.promptPolicyId ? `${detail.promptPolicyId} / v${detail.promptPolicyVersion ?? '—'}` : null} mono />
                    <Row k="提示词策略 hash" v={detail.promptPolicyHash} mono />
                  </section>
                </div>
              ) : null}

              {viewTab === 'audit' ? (
                <div className="lg-generation-tab-panel" role="tabpanel">
                  <section>
                    <div style={{ fontSize: 'var(--fs-secondary)', fontWeight: 600, marginBottom: 4, color: 'var(--text-primary)' }}>金额证据与对账</div>
                    {detail.spend ? <>
                      <Row k="计入消费" v={spend?.amount ?? '未计入'} />
                      <Row k="计算依据" v={spend?.title} />
                    </> : null}
                    <Row k="原始金额性质" v={costKindLabel(detail.costKind, detail.platformName || detail.provider)} />
                    <Row k="请求时估算" v={fmtCost(detail.estimatedCost, detail.estimatedCostCurrency)} />
                    {detail.billingMode === 'per_call' && <Row k="计费模式" v="按次计费" />}
                    {detail.billingMode === 'per_million_tokens' && <Row k="计费模式" v="按百万 Token 计费" />}
                    <Row k="输入 Token" v={detail.inputTokens == null ? null : String(detail.inputTokens)} />
                    <Row k="缓存读取 Token" v={detail.cacheReadInputTokens == null ? null : String(detail.cacheReadInputTokens)} />
                    <Row k="缓存写入 Token" v={detail.cacheCreationInputTokens == null ? null : `${detail.cacheCreationInputTokens}${detail.cacheCreationCountedInsideInput ? '（已含在输入中）' : '（独立计数）'}`} />
                    <Row k="推理 Token" v={detail.reasoningTokens == null ? null : `${detail.reasoningTokens}（已含在输出中）`} />
                    <Row k="价格币种" v={detail.priceCurrency} />
                    <Row k="输入价格 / 1M" v={detail.inputPricePerMillion == null ? null : String(detail.inputPricePerMillion)} />
                    <Row k="输出价格 / 1M" v={detail.outputPricePerMillion == null ? null : String(detail.outputPricePerMillion)} />
                    <Row k="单次价格" v={detail.pricePerCall == null ? null : String(detail.pricePerCall)} />
                    <Row k="Gateway 输入估算" v={fmtCost(detail.estimatedInputCost, detail.estimatedCostCurrency)} />
                    <Row k="Gateway 输出估算" v={fmtCost(detail.estimatedOutputCost, detail.estimatedCostCurrency)} />
                    {detail.estimatedCacheReadCost != null
                      ? <Row k="Gateway 缓存读估算" v={fmtCost(detail.estimatedCacheReadCost, detail.estimatedCostCurrency)} />
                      : null}
                    {detail.estimatedCacheWriteCost != null
                      ? <Row k="Gateway 缓存写估算" v={fmtCost(detail.estimatedCacheWriteCost, detail.estimatedCostCurrency)} />
                      : null}
                    {detail.priceSource
                      ? <Row k="价格来源" v={`${detail.priceSource}${detail.priceObservedAt ? ` · 观测于 ${detail.priceObservedAt.slice(0, 16).replace('T', ' ')}` : ''}`} />
                      : null}
                    <Row k="Gateway 单次估算" v={fmtCost(detail.estimatedCallCost, detail.estimatedCostCurrency)} />
                    <Row k="Provider 实际费用" v={fmtCost(detail.providerReportedCost, detail.providerCostCurrency)} />
                    <Row k="对账状态" v={detail.reconciliationStatus} />
                    <Row k="对账差额" v={fmtCost(detail.reconciliationDelta, detail.estimatedCostCurrency)} />
                    <Row k="汇率快照" v={detail.fxSnapshotId} mono />
                    <Row k="价格快照 hash" v={detail.priceSnapshotHash} mono copy />
                  </section>
                  <section>
                    <div style={{ fontSize: 'var(--fs-secondary)', fontWeight: 600, marginBottom: 4, color: 'var(--text-primary)' }}>身份与时间</div>
                    <Row k="appCallerCode" v={detail.appCallerCode} mono />
                    <Row k="调用方名称" v={appDisplayName(detail)} />
                    <Row k="团队" v={detail.teamId} mono />
                    <Row k="Client code" v={detail.clientCode} mono />
                    <Row k="环境" v={detail.environment} />
                    <Row k="Service key ID" v={detail.serviceKeyId} mono copy />
                    <Row k="密钥前缀快照" v={detail.serviceKeyPrefix} mono />
                    <Row k="来源系统" v={detail.sourceSystem} />
                    <Row k="入口协议" v={detail.ingressProtocol} />
                    <Row k="Provider request ID" v={detail.providerRequestId} mono copy />
                    <Row k="记录状态" v={detail.statusCode == null ? detail.status : `${detail.status} · HTTP ${detail.statusCode}`} />
                    <Row k="开始时间" v={detail.startedAt} mono />
                    <Row k="首字节时间" v={detail.firstByteAt} mono />
                    <Row k="结束时间" v={detail.endedAt} mono />
                  </section>
                  {upstreamEvidence.length > 0 ? (
                    <section data-testid="upstream-call-evidence">
                      <div style={{ fontSize: 'var(--fs-secondary)', fontWeight: 600, marginBottom: 4, color: 'var(--text-primary)' }}>上游原始响应脱敏证据</div>
                      {upstreamEvidence.map((ev) => (
                        <div key={ev.id} style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
                          <Row k="本地判定" v={ev.localConclusion} />
                          <Row k="故障分类" v={ev.failureKind || '无（成功）'} mono />
                          {ev.recoveryNextStep ? <Row k="恢复建议" v={ev.recoveryNextStep} /> : null}
                          <Row k="上游请求" v={`${ev.method} ${ev.redactedUrl}`} mono />
                          <Row k="上游状态与耗时" v={`${ev.httpStatus != null ? `HTTP ${ev.httpStatus}` : (ev.failureStage || '未收到响应')} · ${ev.elapsedMs} ms`} mono />
                          <Row k="密钥指纹" v={ev.keyFingerprint} mono />
                          <Row k="上游请求 ID" v={ev.upstreamRequestId} mono copy />
                          <Row k="响应解析" v={`${ev.parseSucceeded ? '解析成功' : '解析异常或非 JSON'} · ${ev.originalBytes} B${ev.truncated ? '（已截断）' : ''}`} />
                          <CodeBlock body={prettyJson(ev.bodySnapshot)} empty="上游未返回响应体" />
                        </div>
                      ))}
                    </section>
                  ) : null}
                </div>
              ) : null}
            </div>
          )}
        </div>
        {!isPage ? (
          <div className="lg-generation-record-nav" aria-label="前后请求导航">
            <button type="button" disabled={!onPrevious} onClick={onPrevious} aria-label="上一条请求"><ChevronLeft size={17} />上一条</button>
            <span className="tabular">{detail?.requestId || logId}</span>
            <button type="button" disabled={!onNext} onClick={onNext} aria-label="下一条请求">下一条<ChevronRight size={17} /></button>
          </div>
        ) : null}
    </div>
  );

  if (isSplit) return panel;

  const node = (
    <div
      className={isPage ? 'lg-generation-page' : undefined}
      style={isPage
        ? { position: 'relative', height: '100%', minHeight: 0, background: 'var(--bg-page)' }
        : { position: 'fixed', inset: 0, zIndex: 100, background: 'rgba(0,0,0,0.58)', backdropFilter: 'blur(2px)' }}
      onClick={isPage ? undefined : onClose}
    >
      {panel}
    </div>
  );

  return isPage ? node : createPortal(node, document.body);
}
