import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, AppWindow, ExternalLink, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { getGatewayAppCallers } from '@/lib/api';
import type { GatewayAppCaller, LlmLogListItem, ModelPool } from '@/lib/types';
import { callerModelWorkspaceHref } from '@/lib/appCallerDefaultModel';
import { formatPlatformTime } from '@/lib/platformTime';
import { SectionLoader } from './ui';
import { Drawer, Sec, Tag } from './a3/kit';

const DRAWER_INPUT_STYLE: CSSProperties = {
  minHeight: 'var(--control-h)',
  height: 'var(--control-h)',
};

type Props = {
  log: LlmLogListItem;
  onClose: () => void;
};

function displayCode(log: LlmLogListItem) {
  const code = log.appCallerCode?.trim();
  if (code) return code;
  return log.appCallerCodeDisplayName || log.appCallerTitle || '未标注调用方';
}

function value(val?: string | number | null) {
  return val == null || val === '' ? '—' : String(val);
}

function callerRequestTypeLabel(val?: string | null) {
  const key = (val || '').trim().toLowerCase();
  if (key === 'chat') return '文字对话';
  if (key === 'vision') return '图片理解';
  if (key === 'generation') return '图片生成';
  if (key === 'intent') return '意图识别';
  if (key === 'embedding') return '向量嵌入';
  if (key === 'rerank') return '重排';
  return val || '—';
}

function callerProtocolLabel(val?: string | null) {
  const key = (val || '').trim().toLowerCase();
  if (key === 'openai-compatible') return 'OpenAI 兼容';
  if (key === 'claude-compatible') return 'Claude 兼容';
  if (key === 'gemini-compatible') return 'Gemini 兼容';
  if (key === 'gw-native') return 'GW 原生';
  return val || '—';
}

function callerSourceLabel(val?: string | null) {
  const key = (val || '').trim().toLowerCase();
  if (key === 'map') return 'MAP';
  if (key === 'external') return '外部';
  return val || '—';
}

function Field({ label, children, numeric = false }: { label: string; children: ReactNode; numeric?: boolean }) {
  return <div className="lg-app-drawer-field"><dt>{label}</dt><dd className={numeric ? 'a3-num' : undefined}>{children}</dd></div>;
}

export function AppCallerDetailsDrawer({ log, onClose }: Props) {
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const [app, setApp] = useState<GatewayAppCaller | null>(null);
  const [loading, setLoading] = useState(Boolean(log.appCallerCode));
  const [error, setError] = useState<string | null>(null);
  const code = log.appCallerCode?.replace(/^G-/, '').trim() ?? '';

  useEffect(() => {
    closeRef.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      window.removeEventListener('keydown', closeOnEscape);
      document.body.style.overflow = previousOverflow;
    };
  }, [onClose]);

  useEffect(() => {
    if (!code) {
      setLoading(false);
      return undefined;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    getGatewayAppCallers({ page: 1, pageSize: 20, search: code }).then((result) => {
      if (!alive) return;
      if (result.success) {
        setApp(result.data.items.find((item) => item.appCallerCode.replace(/^G-/, '') === code) ?? result.data.items[0] ?? null);
      } else {
        setError(result.error?.message || '无法读取调用方配置');
      }
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [code]);

  const fullHref = code
    ? `/app-callers?search=${encodeURIComponent(code)}&focus=${encodeURIComponent(code)}`
    : '/app-callers';

  return createPortal(
    <div className="lg-side-drawer-portal">
      <button className="lg-side-drawer-backdrop" type="button" aria-label="关闭调用方详情" onClick={onClose} />
      <aside className="lg-side-drawer lg-app-drawer" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <header className="lg-side-drawer-header">
          <div className="lg-side-drawer-title">
            <span className="lg-side-drawer-icon"><AppWindow size={17} /></span>
            <div><small>调用方详情</small><h2 id={titleId} style={{ fontWeight: 600 }}>{displayCode(log)}</h2></div>
          </div>
          <button ref={closeRef} type="button" aria-label="关闭" onClick={onClose}><X size={18} /></button>
        </header>
        <div className="lg-side-drawer-body">
          <p className="lg-app-drawer-summary">先在当前日志上下文中确认调用身份与治理摘要，再决定是否进入完整配置页。打开此抽屉不会修改路由或调用上游。</p>
          {loading ? <SectionLoader text="正在读取调用方配置…" /> : null}
          {error ? <div className="lg-app-drawer-error" role="alert">{error}</div> : null}
          <section>
            <h3>本次请求身份</h3>
            <dl className="lg-app-drawer-grid">
              <Field label="调用方标识">{displayCode(log)}</Field>
              <Field label="客户端">{value(log.clientCode)}</Field>
              <Field label="环境">{value(log.environment)}</Field>
              <Field label="来源系统">{callerSourceLabel(log.sourceSystem)}</Field>
              <Field label="入口协议">{callerProtocolLabel(log.ingressProtocol || log.protocol)}</Field>
              <Field label="请求类型">{callerRequestTypeLabel(log.requestType)}</Field>
            </dl>
          </section>
          {app ? (
            <>
              <section>
                <h3>注册与路由</h3>
                <dl className="lg-app-drawer-grid">
                  <Field label="状态">{app.status ? callerStatusOptionLabel(app.status) : '—'}</Field>
                  <Field label="业务标题">{value(app.title)}</Field>
                  <Field label="模型策略">{callerModelPolicyLabel(app.modelPolicy || 'auto')}</Field>
                  <Field label="模型池">{value(app.modelPoolId)}</Field>
                  <Field label="参数策略">{callerParamPolicyLabel(app.parameterPolicy || 'default-drop')}</Field>
                  <Field label="负责人">{value(app.owner)}</Field>
                </dl>
              </section>
              <section>
                <h3>治理摘要</h3>
                <dl className="lg-app-drawer-grid">
                  <Field label="月预算" numeric>{app.monthlyBudgetUsd == null ? '未限制' : `$${app.monthlyBudgetUsd}`}</Field>
                  <Field label="单次预占" numeric>{app.budgetReservationUsd == null ? '未设置' : `$${app.budgetReservationUsd}`}</Field>
                  <Field label="每分钟请求" numeric>{app.rateLimitPerMinute == null ? '未限制' : `${app.rateLimitPerMinute} 次/分钟`}</Field>
                  <Field label="累计请求" numeric>{app.totalSeen}</Field>
                </dl>
              </section>
            </>
          ) : null}
        </div>
        <footer className="lg-side-drawer-footer" style={{ gap: 8 }}>
          <Link to={fullHref} onClick={onClose} style={{ height: 'var(--control-h-sm)', fontWeight: 600, borderRadius: 'var(--radius)' }}>
            打开完整治理页<ArrowUpRight size={14} />
          </Link>
        </footer>
      </aside>
    </div>,
    document.body,
  );
}

export type AppCallerConfigDraft = {
  status: string;
  allowedModelPoolIds: string[];
  defaultModelPoolId: string;
  allowCrossPoolFallback: boolean;
  modelPolicy: string;
  parameterPolicy: string;
  owner: string;
  monthlyBudgetUsd: string;
  budgetReservationUsd: string;
  rateLimitPerMinute: string;
};

const CALLER_STATUSES = ['discovered', 'configured', 'active', 'disabled', 'archived'];
const CALLER_MODEL_POLICIES = ['auto', 'pool', 'pinned'];
const CALLER_PARAM_POLICIES = ['default-drop', 'strict-require'];

function callerStatusOptionLabel(value: string) {
  return ({
    discovered: '已发现（允许调用）',
    configured: '已配置（允许调用）',
    active: '已启用（允许调用）',
    disabled: '已停用',
    archived: '已归档',
  } as Record<string, string>)[value] ?? value;
}

function callerModelPolicyLabel(value: string) {
  return ({ auto: '自动选择', pool: '指定模型池', pinned: '固定模型' } as Record<string, string>)[value] ?? value;
}

function callerParamPolicyLabel(value: string) {
  return ({ 'default-drop': '忽略不支持参数', 'strict-require': '参数不支持就拒绝' } as Record<string, string>)[value] ?? value;
}

function buildTraceHref(key: 'requestId' | 'sessionId' | 'runId', val?: string | null) {
  if (!val) return '';
  return `/logs?${key}=${encodeURIComponent(val)}`;
}

export function AppCallerConfigDrawer({
  item,
  pools,
  draft,
  initialTab = 'gov',
  saving,
  canWrite,
  canManagePromptPolicy,
  returnSearch,
  defaultModelName,
  defaultModelSource,
  defaultModelAllowed,
  onDraft,
  onSave,
  onDelete,
  onClose,
}: {
  item: GatewayAppCaller;
  pools: ModelPool[];
  draft: AppCallerConfigDraft;
  initialTab?: 'gov' | 'recent';
  saving: boolean;
  canWrite: boolean;
  canManagePromptPolicy: boolean;
  returnSearch: string;
  defaultModelName?: string | null;
  defaultModelSource?: 'caller' | 'type' | 'none';
  defaultModelAllowed?: boolean;
  onDraft: (patch: Partial<AppCallerConfigDraft>) => void;
  onSave: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'gov' | 'recent'>(initialTab);
  useEffect(() => {
    setTab(initialTab);
  }, [item.id, initialTab]);

  const compatiblePools = pools.filter((p) => !item.requestType || p.modelType.toLowerCase() === item.requestType.toLowerCase());
  const selectedPools = compatiblePools.filter((pool) => draft.allowedModelPoolIds.includes(pool.id));
  const defaultPool = compatiblePools.find((pool) => pool.id === draft.defaultModelPoolId);
  const hasLegacyBinding = draft.allowedModelPoolIds.length > 0 || Boolean(draft.defaultModelPoolId);
  const poolNames = selectedPools.length
    ? selectedPools.map((pool) => pool.name || pool.code || pool.id).join('、')
    : draft.allowedModelPoolIds.join('、');
  const observedIngressProtocols = item.observedIngressProtocols?.length
    ? item.observedIngressProtocols
    : (item.ingressProtocol ? [item.ingressProtocol] : []);
  const observedPolicy = [
    item.lastObservedModelPolicy ? callerModelPolicyLabel(item.lastObservedModelPolicy) : '',
    item.lastObservedModelPoolId,
  ].filter(Boolean).join(' / ');
  const observedParameter = item.lastObservedParameterPolicy
    ? `参数策略 ${callerParamPolicyLabel(item.lastObservedParameterPolicy)}`
    : '';
  const hasDrift = Boolean(item.lastObservedModelPolicy && item.lastObservedModelPolicy !== item.modelPolicy)
    || Boolean(item.lastObservedModelPoolId && !draft.allowedModelPoolIds.includes(item.lastObservedModelPoolId))
    || Boolean(item.lastObservedParameterPolicy && item.lastObservedParameterPolicy !== item.parameterPolicy);
  const titleText = item.title?.trim() || item.clientCode || item.appCallerCode;
  const traceLinks = [
    { label: '请求编号', href: buildTraceHref('requestId', item.lastObservedRequestId), value: item.lastObservedRequestId },
    { label: '会话编号', href: buildTraceHref('sessionId', item.lastObservedSessionId), value: item.lastObservedSessionId },
    { label: '执行编号', href: buildTraceHref('runId', item.lastObservedRunId), value: item.lastObservedRunId },
  ].filter((x) => x.value && x.href);
  const canEditPrompt = canManagePromptPolicy && ['chat', 'vision'].includes((item.requestType || '').toLowerCase());

  return (
    <Drawer
      title={titleText}
      badge={hasDrift ? <Tag tone="warn">配置有漂移</Tag> : undefined}
      idline={
        <>
          <span className="a3-mono-main">{item.appCallerCode}</span>
          {item.sourceSystem ? <Tag>{callerSourceLabel(item.sourceSystem)}</Tag> : null}
        </>
      }
      tabs={[
        { key: 'gov', label: '基础与治理' },
        { key: 'recent', label: '最近调用与策略' },
      ]}
      tab={tab}
      onTab={(k) => setTab(k === 'recent' ? 'recent' : 'gov')}
      onClose={onClose}
      testid="app-caller-drawer"
      footer={
        tab === 'gov' ? (
          <>
            {canWrite ? (
              <button type="button" className="a3-btn is-ghost is-danger" disabled={saving} onClick={onDelete}>
                删除
              </button>
            ) : null}
            <span className="a3-sp" />
            <button type="button" className="a3-btn" onClick={onClose}>关闭</button>
            {canWrite ? (
              <button type="button" className="a3-btn is-primary" disabled={saving} onClick={onSave}>
                {saving ? '保存中…' : '保存配置'}
              </button>
            ) : null}
          </>
        ) : (
          <>
            <span className="a3-sp" />
            <button type="button" className="a3-btn" onClick={onClose}>关闭</button>
          </>
        )
      }
    >
      {tab === 'gov' ? (
        <>
          <Sec title={canWrite ? '治理配置（保存后对新请求生效）' : '治理配置（只读）'}>
            <div className="a3-form">
              <label className="a3-field">
                <span>状态</span>
                <select
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  disabled={!canWrite}
                  value={draft.status}
                  onChange={(e) => onDraft({ status: e.target.value })}
                >
                  <option value="" disabled>未知，请选择</option>
                  {CALLER_STATUSES.map((x) => <option key={x} value={x}>{callerStatusOptionLabel(x)}</option>)}
                </select>
              </label>
              <label className="a3-field">
                <span>模型策略</span>
                <select
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  disabled={!canWrite}
                  value={draft.modelPolicy}
                  onChange={(e) => onDraft({ modelPolicy: e.target.value })}
                >
                  {CALLER_MODEL_POLICIES.map((x) => <option key={x} value={x}>{callerModelPolicyLabel(x)}</option>)}
                </select>
              </label>
              <label className="a3-field is-full">
                <span>参数策略</span>
                <select
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  disabled={!canWrite}
                  value={draft.parameterPolicy}
                  onChange={(e) => onDraft({ parameterPolicy: e.target.value })}
                >
                  {CALLER_PARAM_POLICIES.map((x) => <option key={x} value={x}>{callerParamPolicyLabel(x)}</option>)}
                </select>
              </label>
              <label className="a3-field is-full">
                <span>负责人</span>
                <input
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  disabled={!canWrite}
                  value={draft.owner}
                  onChange={(e) => onDraft({ owner: e.target.value })}
                  placeholder="例如 platform-team"
                />
              </label>
              <label className="a3-field">
                <span>月预算（USD）</span>
                <input
                  className="a3-input a3-num"
                  style={DRAWER_INPUT_STYLE}
                  disabled={!canWrite}
                  value={draft.monthlyBudgetUsd}
                  onChange={(e) => onDraft({ monthlyBudgetUsd: e.target.value })}
                  placeholder="未设置"
                  inputMode="decimal"
                />
              </label>
              <label className="a3-field">
                <span>单次预算预占（USD）</span>
                <input
                  className="a3-input a3-num"
                  style={DRAWER_INPUT_STYLE}
                  disabled={!canWrite}
                  value={draft.budgetReservationUsd}
                  onChange={(e) => onDraft({ budgetReservationUsd: e.target.value })}
                  placeholder="未设置"
                  inputMode="decimal"
                />
              </label>
              <label className="a3-field is-full">
                <span>每分钟请求上限（次/分钟）</span>
                <input
                  className="a3-input a3-num"
                  style={DRAWER_INPUT_STYLE}
                  disabled={!canWrite}
                  value={draft.rateLimitPerMinute}
                  onChange={(e) => onDraft({ rateLimitPerMinute: e.target.value })}
                  placeholder="未设置"
                  inputMode="numeric"
                />
              </label>
            </div>

            {hasLegacyBinding ? (
              <details className="lg-app-caller-retired-pool" style={{ marginTop: 14 }}>
                <summary>旧模型池配置（不参与当前路由）</summary>
                <p>
                  {poolNames || '未记录名称'}
                  {defaultPool ? `；旧默认：${defaultPool.name || defaultPool.code || defaultPool.id}` : ''}
                  。当前默认模型以列表与策略页读取结果为准。
                </p>
              </details>
            ) : null}

            {observedPolicy || observedParameter ? (
              <p className="a3-hint" style={{ marginTop: 12 }}>
                最近请求实际观察：{[observedPolicy, observedParameter].filter(Boolean).join('；')}
              </p>
            ) : null}
          </Sec>
        </>
      ) : (
        <>
          <Sec title="默认模型与提示词策略">
            <dl className="a3-kv">
              <dt>当前默认模型</dt>
              <dd>
                <strong style={{ fontWeight: 600 }}>{defaultModelName || '未配置默认模型'}</strong>
                {defaultModelSource === 'caller' ? '（此调用方专属默认）' : defaultModelSource === 'type' ? '（沿用用途默认）' : ''}
                {defaultModelAllowed === false ? <div className="a3-warn a3-small">模型白名单未允许此调用方</div> : null}
              </dd>
              <dt>参数策略</dt>
              <dd>{callerParamPolicyLabel(item.parameterPolicy || 'default-drop')}</dd>
              <dt>观察到的协议</dt>
              <dd>{observedIngressProtocols.length ? observedIngressProtocols.map((p) => callerProtocolLabel(p)).join('、') : '未观察到协议'}</dd>
            </dl>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 12 }}>
              <Link
                className="a3-link is-accent"
                to={callerModelWorkspaceHref(item.appCallerCode, item.requestType, returnSearch)}
                onClick={onClose}
              >
                前往默认模型配置 <ExternalLink className="a3-ic-sm" />
              </Link>
              {canEditPrompt ? (
                <Link
                  className="a3-link is-accent"
                  to={`/app-callers/${encodeURIComponent(item.id)}/prompt-policy?${new URLSearchParams({ callerReturn: returnSearch })}`}
                  onClick={onClose}
                >
                  管理提示词策略 <ExternalLink className="a3-ic-sm" />
                </Link>
              ) : null}
            </div>
          </Sec>

          <Sec title="最近调用追溯">
            <dl className="a3-kv">
              <dt>累计观察次数</dt>
              <dd className="a3-num">{item.totalSeen} 次</dd>
              <dt>最近活跃时间</dt>
              <dd className="a3-num">{item.lastSeenAt ? formatPlatformTime(item.lastSeenAt) : '—'}</dd>
            </dl>
            {traceLinks.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
                {traceLinks.map((link) => (
                  <Link
                    key={link.label}
                    to={link.href}
                    className="lg-caller-trace-item"
                    onClick={onClose}
                  >
                    <span className="a3-t2">{link.label}</span>
                    <span className="lg-caller-trace-val">{link.value}</span>
                    <ArrowUpRight className="a3-ic-sm a3-t3" />
                  </Link>
                ))}
              </div>
            ) : (
              <p className="a3-hint" style={{ marginTop: 10 }}>暂无最近请求关联标识。</p>
            )}
          </Sec>
        </>
      )}
    </Drawer>
  );
}
