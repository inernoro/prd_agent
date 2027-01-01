// 接入密钥页配套抽屉、菜单与折叠治理面板（设计稿 DSN-7D11579A · F13）。
import type { CSSProperties, ReactNode, RefObject } from 'react';
import {
  Activity,
  Check,
  ChevronDown,
  Copy,
  Download,
  KeyRound,
  Link2,
  RotateCw,
  Trash2,
  Users,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import type {
  LegacyKeyCutoverData,
  OrganizationData,
  ServiceKeyAttentionState,
  ServiceKeyItem,
} from '@/lib/types';
import type { LegacyPolicyWrite } from '@/lib/legacyKeyPolicy';
import { HelpPopover } from '@/components/PageShell';
import { Drawer, Menu, Sec, Tag, fmtWhen } from '@/components/a3/kit';
import { formatPlatformTime } from '@/lib/platformTime';
import { serviceKeyValidity } from '@/lib/serviceKeyValidity';

export const DEFAULT_PROTOCOLS = 'gw-native, openai-compatible, claude-compatible, gemini-compatible';
export const DEFAULT_SCOPES = 'invoke, stream:invoke, route:read';

export type SelfServiceRequestType = 'chat' | 'vision';
export type StatusSegKey = 'context' | 'active' | 'attn' | 'expired' | 'all';
export type SortKey = 'lastUsed' | 'created' | 'expires' | 'name';

export const REQUEST_TYPES: Array<{ id: SelfServiceRequestType; label: string }> = [
  { id: 'chat', label: '文字对话' },
  { id: 'vision', label: '图片理解' },
];

export const FEATURE_PRESETS: Array<{ value: string; label: string }> = [
  { value: 'desktop', label: '桌面客户端' },
  { value: 'agent', label: 'Agent 调用' },
  { value: 'automation', label: '自动化脚本' },
  { value: 'analytics', label: '数据分析' },
  { value: 'integration', label: '系统集成' },
  { value: 'testing', label: '联调测试' },
];

const DRAWER_INPUT_STYLE: CSSProperties = {
  minHeight: 'var(--control-h)',
  height: 'var(--control-h)',
};

export const PURPOSE_LABELS: Record<ServiceKeyItem['purpose'], string> = {
  runtime: '运行时',
  'release-gate': '发布 Gate',
  canary: 'Canary',
  'external-platform': '外部平台',
};

export const ENV_LABELS: Record<string, string> = {
  production: '生产',
  staging: '预发布',
  test: '测试',
  development: '开发',
};

export const SORT_LABELS: Record<SortKey, string> = {
  lastUsed: '最近使用',
  created: '创建时间',
  expires: '过期时间',
  name: '密钥名称',
};

export const ROTATION_STEPS = ['常规使用', '已签发后继', '观测新流量', '客户端已切换', '旧密钥撤销'] as const;

const EXPIRING_SOON_MS = 14 * 86_400_000;
const IDLE_WINDOW_MS = 90 * 86_400_000;

export function ScopeHelp() {
  return (
    <HelpPopover label="密钥作用域">
      <dl>
        <dt>调用用途 appCaller</dt>
        <dd>决定这把 key 能调用哪项业务。一把 key 只在这里列出的调用用途内有效，换一项业务要换一把。</dd>
        <dt>标识怎么来的</dt>
        <dd>
          由密钥名称推出的 clientCode、你填的用途和调用类型拼成 {'{app-key}.{feature}::{chat|vision}'}
          ，创建时一并登记。想复用已登记的调用用途就切到「选择已有调用用途」。
        </dd>
        <dt>用途写的是中文时</dt>
        <dd>标识里的段只收拉丁字母，中文压不出来，所以会多问你要一个短英文名，避免不同集成撞成同一条身份与预算。</dd>
        <dt>入口协议</dt>
        <dd>客户端用哪种协议发请求就列哪种，默认给全 {DEFAULT_PROTOCOLS} 四种。</dd>
        <dt>Scope</dt>
        <dd>invoke 普通调用、stream:invoke 流式调用、route:read 路由预检，按最小必要保留。</dd>
        <dt>轮换</dt>
        <dd>轮换会再发一把并行有效的新 key；确认客户端全部切过去之后，旧 key 才允许撤销。</dd>
      </dl>
    </HelpPopover>
  );
}

export function ServiceKeyLegacyPanel({
  legacy,
  items,
  legacyDetailsRef,
  legacyDeadlineInputRef,
  legacyBusy,
  legacyUnknown,
  legacyReceipt,
  legacyConflict,
  legacyFeedback,
  legacyChecking,
  legacyLocked,
  legacyDraftRevision,
  legacyReadAt,
  legacyDeadline,
  legacyStatus,
  legacyAllowedCallers,
  legacySuccessorIds,
  legacyRequired,
  legacyAllowedSet,
  onChangeDeadline,
  onChangeStatus,
  onChangeAllowedCallers,
  onChangeSuccessorIds,
  onChangeRequired,
  onReadLegacyPolicy,
  onSaveLegacyCutover,
  onToggleCallerAllowance,
}: {
  legacy: LegacyKeyCutoverData;
  items: ServiceKeyItem[] | null;
  legacyDetailsRef: RefObject<HTMLDetailsElement>;
  legacyDeadlineInputRef: RefObject<HTMLInputElement>;
  legacyBusy: boolean;
  legacyUnknown: LegacyPolicyWrite | null;
  legacyReceipt: boolean;
  legacyConflict: boolean;
  legacyFeedback: string | null;
  legacyChecking: boolean;
  legacyLocked: boolean;
  legacyDraftRevision: number | null;
  legacyReadAt: string | null;
  legacyDeadline: string;
  legacyStatus: 'observing' | 'ready' | 'revoked';
  legacyAllowedCallers: string;
  legacySuccessorIds: string;
  legacyRequired: string;
  legacyAllowedSet: Set<string>;
  onChangeDeadline: (v: string) => void;
  onChangeStatus: (v: 'observing' | 'ready' | 'revoked') => void;
  onChangeAllowedCallers: (v: string) => void;
  onChangeSuccessorIds: (v: string) => void;
  onChangeRequired: (v: string) => void;
  onReadLegacyPolicy: (force?: boolean) => void;
  onSaveLegacyCutover: () => void;
  onToggleCallerAllowance: (code: string) => void;
}) {
  const legacyStepIndex = legacy.status === 'revoked' ? 2 : legacy.status === 'ready' ? 1 : 0;
  const isNarrowDefault = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(max-width: 860px)').matches);
  return (
    <details
      ref={legacyDetailsRef}
      className="a3-legacy lg-collection-key-legacy"
      open={legacy.status !== 'revoked' && !isNarrowDefault}
    >
      <summary>
        <ChevronDown className="a3-ic-sm a3-chev" />
        <Link2 className="a3-ic-sm a3-t2" />
        <span style={{ flex: 1 }}>
          旧共享密钥
          {legacyBusy || legacyUnknown || legacyReceipt ? '（上次读取）' : ''}
          {legacy.status === 'revoked' ? '已撤销' : legacy.status === 'ready' ? '待撤销' : '替换中'}
          <span className="a3-gap" />
          <span className="a3-t2">
            替代密钥已观测{' '}
            <b style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
              {legacy.successorObservedCount} / {legacy.requiredSuccessorObservations}
            </b>
            {legacy.usage.length ? (
              <>
                {' · '}还有 <b style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{legacy.usage.length}</b> 个调用方记录
              </>
            ) : null}
            {legacy.status !== 'revoked'
              ? ` · ${legacy.deadlineAt ? `${formatTime(legacy.deadlineAt)} 后拒绝调用` : '尚未设置撤销时间'}`
              : ''}
          </span>
        </span>
        {legacy.status !== 'revoked' ? (
          <button
            type="button"
            className="a3-link"
            onClick={(e) => {
              e.preventDefault();
              if (legacyDetailsRef.current) legacyDetailsRef.current.open = true;
              window.setTimeout(() => legacyDeadlineInputRef.current?.focus(), 0);
            }}
          >
            设置撤销时间
          </button>
        ) : null}
      </summary>
      <div className="a3-legacy-in">
        <div>
          <div className="a3-steps" style={{ ['--n' as string]: 3 }}>
            <div className={legacyStepIndex > 0 ? 'is-done' : 'is-cur'}>替换观察中</div>
            <div className={legacyStepIndex > 1 ? 'is-done' : legacyStepIndex === 1 ? 'is-cur' : ''}>待撤销</div>
            <div className={legacyStepIndex === 2 ? 'is-cur' : ''}>已撤销</div>
          </div>
          <dl className="a3-kv" style={{ marginTop: 14 }}>
            <dt>
              允许的调用方
              <HelpPopover label="legacy 收口">
                外部来源使用 legacy key 永远拒绝；到达截止时间或状态为 revoked 后旧 key 返回 401。
                每把后继 key 必须是 production MAP runtime 身份，并完整覆盖调用方、四协议和运行时 scope；
                只有真实业务调用观测达标才能显式撤销。
              </HelpPopover>
            </dt>
            <dd className="a3-t2">
              {legacy.allowedAppCallerCodes.length ? legacy.allowedAppCallerCodes.join(', ') : '尚未盘点'}
            </dd>
            <dt>后继密钥</dt>
            <dd className="a3-code">
              {legacy.successorServiceKeyIds.length
                ? legacy.successorServiceKeyIds
                    .map((id) => items?.find((k) => k.id === id)?.keyPrefix || id)
                    .join(', ')
                : '尚未指定'}
            </dd>
            <dt>最低观测次数</dt>
            <dd className="a3-num">{legacy.requiredSuccessorObservations}</dd>
            <dt>策略版本</dt>
            <dd className="a3-t3">
              {legacyBusy || legacyUnknown || legacyReceipt ? '上次读取' : '最近读取'}策略 v
              {legacy.policyRevision ?? '未提供'} · 草稿基于 v{legacyDraftRevision ?? '未读取'} · 读取于{' '}
              {formatTime(legacyReadAt)}
            </dd>
          </dl>

          {legacyReceipt ? (
            <div className="a3-t2 a3-small" role="status" style={{ marginTop: 8 }}>
              已确认保存策略 v{(legacyDraftRevision ?? 0) + 1}，当前策略待读取。
            </div>
          ) : null}
          {legacyFeedback ? (
            <div
              className={`a3-small ${legacyUnknown || legacyConflict ? 'a3-err' : 'a3-t2'}`}
              role={legacyUnknown || legacyConflict ? 'alert' : 'status'}
              style={{ marginTop: 8 }}
            >
              {legacyFeedback}
            </div>
          ) : null}
          {legacyUnknown || legacyReceipt || legacyConflict ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
              {legacyUnknown || legacyReceipt ? (
                <button
                  type="button"
                  className="a3-btn"
                  disabled={legacyBusy || legacyChecking}
                  onClick={() => onReadLegacyPolicy(false)}
                >
                  {legacyChecking ? '正在核对…' : '核对当前策略'}
                </button>
              ) : null}
              {legacyConflict || (legacyUnknown && legacy.policyRevision > legacyUnknown.expectedPolicyRevision) ? (
                <button
                  type="button"
                  className="a3-btn"
                  disabled={legacyChecking}
                  onClick={() => onReadLegacyPolicy(true)}
                >
                  {legacyUnknown ? '丢弃原草稿并按最新策略编辑' : '丢弃草稿并读取最新策略'}
                </button>
              ) : null}
            </div>
          ) : null}

          <fieldset disabled={legacyLocked} style={{ border: 0, margin: '14px 0 0', padding: 0, minWidth: 0 }}>
            <div className="a3-form">
              <label className="a3-field">
                <span>截止时间</span>
                <input
                  ref={legacyDeadlineInputRef}
                  type="datetime-local"
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  value={legacyDeadline}
                  onChange={(e) => onChangeDeadline(e.target.value)}
                />
              </label>
              <label className="a3-field">
                <span>状态</span>
                <select
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  value={legacyStatus}
                  onChange={(e) => onChangeStatus(e.target.value as 'observing' | 'ready' | 'revoked')}
                >
                  <option value="observing" disabled={legacy.status === 'revoked'}>
                    观测中
                  </option>
                  <option value="ready" disabled={legacy.status === 'revoked'}>
                    待撤销
                  </option>
                  <option value="revoked">已撤销</option>
                </select>
              </label>
              <label className="a3-field">
                <span>允许的 appCaller 清单</span>
                <input
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  value={legacyAllowedCallers}
                  onChange={(e) => onChangeAllowedCallers(e.target.value)}
                  placeholder="逗号分隔；空表示先盘点"
                />
              </label>
              <label className="a3-field">
                <span>后继 scoped key IDs</span>
                <input
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  value={legacySuccessorIds}
                  onChange={(e) => onChangeSuccessorIds(e.target.value)}
                  placeholder="逗号分隔"
                />
              </label>
              <label className="a3-field">
                <span>最低观测次数</span>
                <input
                  type="number"
                  className="a3-input a3-num"
                  style={DRAWER_INPUT_STYLE}
                  value={legacyRequired}
                  onChange={(e) => onChangeRequired(e.target.value)}
                  placeholder="1"
                />
              </label>
              <div className="a3-field" style={{ alignSelf: 'end' }}>
                <button
                  type="button"
                  className="a3-btn"
                  disabled={legacyLocked || !legacyDeadline || legacyDraftRevision === null}
                  onClick={onSaveLegacyCutover}
                >
                  {legacyBusy ? '保存中' : '保存收口策略'}
                </button>
              </div>
            </div>
          </fieldset>
        </div>

        <div className="a3-table-wrap">
          {legacy.usage.length ? (
            <table className="a3-table a3-mini" style={{ minWidth: 420 }}>
              <thead>
                <tr>
                  <th>最近出现的调用方</th>
                  <th>来源 · 协议</th>
                  <th>决定</th>
                  <th className="a3-r">最后出现</th>
                  <th className="a3-r">操作</th>
                </tr>
              </thead>
              <tbody>
                {legacy.usage.map((item) => {
                  const code = item.appCallerCode || '';
                  const inAllowed = Boolean(code && legacyAllowedSet.has(code.toLowerCase()));
                  return (
                    <tr key={`${item.sourceSystem}-${item.appCallerCode}-${item.ingressProtocol}`}>
                      <td className="a3-mono-main">{code || '缺失'}</td>
                      <td className="a3-t2">
                        {item.sourceSystem || '—'} · {item.ingressProtocol || '—'}
                      </td>
                      <td>
                        {item.lastDecision === 'allowed' || inAllowed ? (
                          <Tag>允许 ({item.allowedCount})</Tag>
                        ) : item.rejectedCount > 0 ? (
                          <Tag tone="warn">拒绝 ({item.rejectedCount})</Tag>
                        ) : (
                          <Tag>待决定</Tag>
                        )}
                      </td>
                      <td className="a3-r a3-t2 a3-num">{fmtWhen(item.lastSeenAt)}</td>
                      <td className="a3-r">
                        {code ? (
                          <button
                            type="button"
                            className="a3-link is-sub"
                            disabled={legacyLocked}
                            onClick={() => onToggleCallerAllowance(code)}
                          >
                            {inAllowed ? '设为待决定' : '允许'}
                          </button>
                        ) : (
                          <span className="a3-t3">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <div className="a3-t3 a3-small" style={{ paddingTop: 6 }}>
              暂无旧共享密钥调用观测记录
            </div>
          )}
        </div>
      </div>
    </details>
  );
}

export function ServiceKeyFilterMenu({
  dropMenu,
  teamOptions,
  sourceOptions,
  onClose,
  onSelectEnv,
  onSelectTeam,
  onSelectSource,
  onSelectSort,
  onExport,
}: {
  dropMenu: { kind: 'env' | 'team' | 'source' | 'sort' | 'export'; el: HTMLElement };
  teamOptions: Array<{ id: string; label: string }>;
  sourceOptions: string[];
  onClose: () => void;
  onSelectEnv: (env: string) => void;
  onSelectTeam: (teamId: string) => void;
  onSelectSource: (src: string) => void;
  onSelectSort: (sort: SortKey) => void;
  onExport: (format: 'csv' | 'json') => void;
}) {
  return (
    <Menu anchor={dropMenu.el} onClose={onClose}>
      {dropMenu.kind === 'env' ? (
        <>
          {[
            { key: 'all', label: '全部环境' },
            { key: 'production', label: '生产' },
            { key: 'staging', label: '预发布' },
            { key: 'test', label: '测试' },
            { key: 'development', label: '开发' },
          ].map((opt) => (
            <button
              key={opt.key}
              type="button"
              onClick={() => {
                onSelectEnv(opt.key);
                onClose();
              }}
            >
              {opt.label}
            </button>
          ))}
        </>
      ) : null}
      {dropMenu.kind === 'team' ? (
        <>
          <button
            type="button"
            onClick={() => {
              onSelectTeam('all');
              onClose();
            }}
          >
            全部团队
          </button>
          <button
            type="button"
            onClick={() => {
              onSelectTeam('__none__');
              onClose();
            }}
          >
            未分配（租户级）
          </button>
          {teamOptions.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                onSelectTeam(t.id);
                onClose();
              }}
            >
              {t.label}
            </button>
          ))}
        </>
      ) : null}
      {dropMenu.kind === 'source' ? (
        <>
          <button
            type="button"
            onClick={() => {
              onSelectSource('all');
              onClose();
            }}
          >
            全部来源
          </button>
          {sourceOptions.map((src) => (
            <button
              key={src}
              type="button"
              onClick={() => {
                onSelectSource(src);
                onClose();
              }}
            >
              {sourceLabel(src)}
            </button>
          ))}
        </>
      ) : null}
      {dropMenu.kind === 'sort' ? (
        <>
          {(['lastUsed', 'created', 'expires', 'name'] as const).map((sk) => (
            <button
              key={sk}
              type="button"
              onClick={() => {
                onSelectSort(sk);
                onClose();
              }}
            >
              按{SORT_LABELS[sk]}排序
            </button>
          ))}
        </>
      ) : null}
      {dropMenu.kind === 'export' ? (
        <>
          <button
            type="button"
            onClick={() => {
              onExport('csv');
              onClose();
            }}
          >
            <Download className="a3-ic-sm" />
            导出 CSV（仅前缀与元数据）
          </button>
          <button
            type="button"
            onClick={() => {
              onExport('json');
              onClose();
            }}
          >
            <Download className="a3-ic-sm" />
            导出 JSON（仅前缀与元数据）
          </button>
        </>
      ) : null}
    </Menu>
  );
}

export function ServiceKeyRowMenu({
  anchor,
  item,
  lifecycleActionDisabled,
  revokeDisabled,
  onClose,
  onOpenDetail,
  onRotate,
  onConfirmCutover,
  onViewLogs,
  onViewCallers,
  onRevoke,
}: {
  anchor: HTMLElement;
  item: ServiceKeyItem;
  lifecycleActionDisabled: boolean;
  revokeDisabled: boolean;
  onClose: () => void;
  onOpenDetail: () => void;
  onRotate: () => void;
  onConfirmCutover: () => void;
  onViewLogs: () => void;
  onViewCallers: () => void;
  onRevoke: () => void;
}) {
  return (
    <Menu anchor={anchor} onClose={onClose}>
      <button
        type="button"
        onClick={() => {
          onOpenDetail();
          onClose();
        }}
      >
        <KeyRound className="a3-ic-sm" />
        查看详情
      </button>
      {item.enabled && (item.rotationState === 'active' || item.rotationState === 'completed') ? (
        <button
          type="button"
          disabled={lifecycleActionDisabled}
          onClick={() => {
            onClose();
            onRotate();
          }}
        >
          <RotateCw className="a3-ic-sm" />
          轮换此密钥
        </button>
      ) : null}
      {item.enabled && item.rotationState === 'awaiting-client-cutover' ? (
        <button
          type="button"
          disabled={lifecycleActionDisabled}
          onClick={() => {
            onClose();
            onConfirmCutover();
          }}
        >
          <Check className="a3-ic-sm" />
          确认客户端已切换
        </button>
      ) : null}
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard.writeText(item.keyPrefix);
          onClose();
        }}
      >
        <Copy className="a3-ic-sm" />
        复制前缀
      </button>
      <button
        type="button"
        onClick={() => {
          onClose();
          onViewLogs();
        }}
      >
        <Activity className="a3-ic-sm" />
        查看请求记录
      </button>
      <button
        type="button"
        onClick={() => {
          onClose();
          onViewCallers();
        }}
      >
        <Users className="a3-ic-sm" />
        查看调用方治理
      </button>
      {item.enabled ? (
        <>
          <hr />
          <button
            type="button"
            className="is-danger"
            disabled={revokeDisabled}
            onClick={() => {
              onClose();
              onRevoke();
            }}
          >
            <Trash2 className="a3-ic-sm" />
            撤销密钥
          </button>
        </>
      ) : null}
    </Menu>
  );
}

export function ServiceKeyCreateDrawer({
  createMode,
  onTab,
  onClose,
  creating,
  hasCreationUnknown,
  canWriteKey,
  canSubmit,
  rotationSubmitLocked,
  onSubmit,
  alerts,
  name,
  onUpdateName,
  onSetName,
  appCallerMode,
  onSetAppCallerMode,
  appCallerFeature,
  onSetAppCallerFeature,
  appCallerRequestType,
  onSetAppCallerRequestType,
  needsIdentitySlug,
  identitySlug,
  onSetIdentitySlug,
  appCallerCodes,
  onSetAppCallerCodes,
  knownAppCallers,
  environment,
  onSetEnvironment,
  teamId,
  onSetTeamId,
  teams,
  expiresPreset,
  onUpdateExpiresPreset,
  expiresAt,
  onSetExpiresAt,
  onSetExpiresPreset,
  clientCode,
  onSetClientCode,
  generatedAppCallerCode,
  appCallerTeamName,
  sourceIsMap,
  showAdvanced,
  onToggleAdvanced,
  isInternalTenant,
  sourceSystem,
  onUpdateSourceSystem,
  purpose,
  onSetPurpose,
  rateLimitPerMinute,
  onSetRateLimitPerMinute,
  ingressProtocols,
  onSetIngressProtocols,
  scopes,
  onSetScopes,
  allowedCidrs,
  onSetAllowedCidrs,
  rotatableKeys,
  rotatesKeyId,
  onSelectRotationTarget,
  effectiveAppCallerCodes,
  purposeMatchesSource,
  usesWildcard,
  canCreateWildcard,
  confirmWildcardRisk,
  onSetConfirmWildcardRisk,
  scopePlaceholder,
  wildcardDeniedNotice,
}: {
  createMode: 'use' | 'rotate';
  onTab: (tab: string) => void;
  onClose: () => void;
  creating: boolean;
  hasCreationUnknown: boolean;
  canWriteKey: boolean;
  canSubmit: boolean;
  rotationSubmitLocked: boolean;
  onSubmit: () => void;
  alerts: ReactNode;
  name: string;
  onUpdateName: (v: string) => void;
  onSetName: (v: string) => void;
  appCallerMode: 'generate' | 'existing';
  onSetAppCallerMode: (m: 'generate' | 'existing') => void;
  appCallerFeature: string;
  onSetAppCallerFeature: (v: string) => void;
  appCallerRequestType: SelfServiceRequestType;
  onSetAppCallerRequestType: (v: SelfServiceRequestType) => void;
  needsIdentitySlug: boolean;
  identitySlug: string;
  onSetIdentitySlug: (v: string) => void;
  appCallerCodes: string;
  onSetAppCallerCodes: (v: string) => void;
  knownAppCallers: string[];
  environment: string;
  onSetEnvironment: (v: string) => void;
  teamId: string;
  onSetTeamId: (v: string) => void;
  teams: OrganizationData['teams'];
  expiresPreset: 'none' | '90d' | '30d' | 'custom';
  onUpdateExpiresPreset: (v: 'none' | '90d' | '30d' | 'custom') => void;
  expiresAt: string;
  onSetExpiresAt: (v: string) => void;
  onSetExpiresPreset: (v: 'none' | '90d' | '30d' | 'custom') => void;
  clientCode: string;
  onSetClientCode: (v: string) => void;
  generatedAppCallerCode: string;
  appCallerTeamName: string;
  sourceIsMap: boolean;
  showAdvanced: boolean;
  onToggleAdvanced: () => void;
  isInternalTenant: boolean;
  sourceSystem: string;
  onUpdateSourceSystem: (v: string) => void;
  purpose: ServiceKeyItem['purpose'];
  onSetPurpose: (v: ServiceKeyItem['purpose']) => void;
  rateLimitPerMinute: string;
  onSetRateLimitPerMinute: (v: string) => void;
  ingressProtocols: string;
  onSetIngressProtocols: (v: string) => void;
  scopes: string;
  onSetScopes: (v: string) => void;
  allowedCidrs: string;
  onSetAllowedCidrs: (v: string) => void;
  rotatableKeys: ServiceKeyItem[];
  rotatesKeyId: string | null | undefined;
  onSelectRotationTarget: (target: ServiceKeyItem) => void;
  effectiveAppCallerCodes: string[];
  purposeMatchesSource: boolean;
  usesWildcard: boolean;
  canCreateWildcard: boolean;
  confirmWildcardRisk: boolean;
  onSetConfirmWildcardRisk: (v: boolean) => void;
  scopePlaceholder: string;
  wildcardDeniedNotice: string;
}) {
  return (
    <Drawer
      title="新建接入密钥"
      tabs={[
        { key: 'use', label: '按调用用途' },
        { key: 'rotate', label: '轮换已有密钥' },
      ]}
      tab={createMode}
      onTab={onTab}
      onClose={onClose}
      testid="create-key-drawer"
      footer={
        <>
          <span className="a3-sp" />
          <button
            type="button"
            className="a3-btn"
            disabled={creating || hasCreationUnknown}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="a3-btn is-primary"
            disabled={
              !canWriteKey ||
              !canSubmit ||
              creating ||
              hasCreationUnknown ||
              rotationSubmitLocked
            }
            onClick={onSubmit}
          >
            {creating ? '正在生成…' : '生成 API Key'}
          </button>
        </>
      }
    >
      {alerts}

      <fieldset
        disabled={creating || hasCreationUnknown}
        style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}
      >
        {createMode === 'use' ? (
          <>
            <Sec>
              <div className="a3-form">
                <label className="a3-field is-full">
                  <span>密钥名称</span>
                  <input
                    className="a3-input"
                    style={DRAWER_INPUT_STYLE}
                    value={name}
                    onChange={(e) => onUpdateName(e.target.value)}
                    placeholder="例如 cherry-studio"
                  />
                </label>

                {appCallerMode === 'generate' ? (
                  <>
                    <label className="a3-field">
                      <span>
                        用来做什么
                        <ScopeHelp />
                      </span>
                      <input
                        className="a3-input"
                        style={DRAWER_INPUT_STYLE}
                        list="llmgw-app-caller-features"
                        value={appCallerFeature}
                        onChange={(e) => onSetAppCallerFeature(e.target.value)}
                        placeholder="例如 桌面客户端 / agent"
                        aria-label="调用用途"
                      />
                    </label>
                    <label className="a3-field">
                      <span>调用类型</span>
                      <select
                        className="a3-input"
                        style={DRAWER_INPUT_STYLE}
                        aria-label="调用类型"
                        value={appCallerRequestType}
                        onChange={(e) => onSetAppCallerRequestType(e.target.value as SelfServiceRequestType)}
                      >
                        {REQUEST_TYPES.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    {needsIdentitySlug ? (
                      <label className="a3-field is-full">
                        <span>调用身份的英文标识</span>
                        <input
                          className="a3-input"
                          style={DRAWER_INPUT_STYLE}
                          value={identitySlug}
                          onChange={(e) => onSetIdentitySlug(e.target.value)}
                          placeholder="例如 desktop-client"
                          aria-label="调用身份的英文标识"
                        />
                      </label>
                    ) : null}
                  </>
                ) : (
                  <label className="a3-field is-full">
                    <span>
                      调用用途
                      <ScopeHelp />
                    </span>
                    <input
                      className="a3-input"
                      style={DRAWER_INPUT_STYLE}
                      list="llmgw-app-callers"
                      value={appCallerCodes}
                      onChange={(e) => onSetAppCallerCodes(e.target.value)}
                      placeholder={
                        knownAppCallers.length ? '选择已有业务调用身份（多条用逗号分隔）' : '输入已登记的调用用途标识'
                      }
                    />
                  </label>
                )}

                <label className="a3-field">
                  <span>环境</span>
                  <select
                    className="a3-input"
                    style={DRAWER_INPUT_STYLE}
                    value={environment}
                    onChange={(e) => onSetEnvironment(e.target.value)}
                  >
                    <option value="development">开发</option>
                    <option value="test">测试</option>
                    <option value="staging">预发布</option>
                    <option value="production">生产</option>
                  </select>
                </label>

                <label className="a3-field">
                  <span>团队</span>
                  <select
                    className="a3-input"
                    style={DRAWER_INPUT_STYLE}
                    value={teamId}
                    onChange={(e) => onSetTeamId(e.target.value)}
                  >
                    <option value="">租户级（不绑定团队）</option>
                    {teams.map((team) => (
                      <option key={team.id} value={team.id}>
                        {team.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="a3-field">
                  <span>过期策略</span>
                  <select
                    className="a3-input"
                    style={DRAWER_INPUT_STYLE}
                    value={expiresPreset}
                    onChange={(e) => onUpdateExpiresPreset(e.target.value as typeof expiresPreset)}
                  >
                    <option value="none">不过期</option>
                    <option value="90d">90 天后过期</option>
                    <option value="30d">30 天后过期</option>
                    <option value="custom">自定义截止时间</option>
                  </select>
                </label>

                <label className="a3-field">
                  <span>过期时间（可选）</span>
                  <input
                    type="datetime-local"
                    className="a3-input"
                    style={DRAWER_INPUT_STYLE}
                    value={expiresAt}
                    onChange={(e) => {
                      onSetExpiresAt(e.target.value);
                      onSetExpiresPreset(e.target.value ? 'custom' : 'none');
                    }}
                  />
                </label>
              </div>

              <datalist id="llmgw-app-callers">
                {knownAppCallers.map((code) => (
                  <option key={code} value={code} />
                ))}
              </datalist>
              <datalist id="llmgw-app-caller-features">
                {FEATURE_PRESETS.map((item) => (
                  <option key={item.value} value={item.value} label={item.label} />
                ))}
              </datalist>

              <div className="a3-t2 a3-small" style={{ marginTop: 10 }}>
                {appCallerMode === 'generate' ? (
                  <>
                    自动推导：<span className="a3-mono">{clientCode || '待填写名称'}</span> ·{' '}
                    <span className="a3-mono">{generatedAppCallerCode || '待补英文标识'}</span> · 归属{' '}
                    {appCallerTeamName}。登记此调用身份并签发密钥，不修改已有预算。完整密钥只在生成后显示一次。{' '}
                    <button
                      type="button"
                      className="a3-link is-accent"
                      onClick={() => onSetAppCallerMode('existing')}
                    >
                      选择已有调用用途
                    </button>
                  </>
                ) : (
                  <>
                    完整密钥只在生成后显示一次。
                    {!sourceIsMap ? (
                      <>
                        {' '}
                        <button
                          type="button"
                          className="a3-link is-accent"
                          onClick={() => onSetAppCallerMode('generate')}
                        >
                          改回按用途自动生成
                        </button>
                      </>
                    ) : (
                      ' MAP 身份仅引用已登记的调用用途。'
                    )}
                  </>
                )}
              </div>
            </Sec>

            <Sec
              title="高级权限与安全设置"
              action={
                <button
                  type="button"
                  className="a3-link is-sub a3-small"
                  onClick={onToggleAdvanced}
                >
                  {showAdvanced ? '收起' : '展开修改'}
                </button>
              }
            >
              {showAdvanced ? (
                <div className="a3-form">
                  {isInternalTenant ? (
                    <label className="a3-field">
                      <span>来源系统</span>
                      <input
                        className="a3-input"
                        style={DRAWER_INPUT_STYLE}
                        value={sourceSystem}
                        onChange={(e) => onUpdateSourceSystem(e.target.value)}
                        placeholder="external；内部 MAP 填 map"
                      />
                    </label>
                  ) : (
                    <label className="a3-field">
                      <span>来源系统</span>
                      <input className="a3-input" style={DRAWER_INPUT_STYLE} aria-label="来源系统" value="external" readOnly />
                    </label>
                  )}
                  <label className="a3-field">
                    <span>客户端标识 clientCode</span>
                    <input
                      className="a3-input"
                      style={DRAWER_INPUT_STYLE}
                      value={clientCode}
                      onChange={(e) => onSetClientCode(e.target.value)}
                      placeholder="例如 content-agent"
                    />
                  </label>
                  {isInternalTenant ? (
                    <label className="a3-field">
                      <span>内部用途分类</span>
                      <select
                        className="a3-input"
                        style={DRAWER_INPUT_STYLE}
                        value={purpose}
                        onChange={(e) => onSetPurpose(e.target.value as ServiceKeyItem['purpose'])}
                      >
                        <option value="runtime">MAP 运行时</option>
                        <option value="release-gate">发布 Gate</option>
                        <option value="canary">Canary</option>
                        <option value="external-platform">外部平台</option>
                      </select>
                    </label>
                  ) : (
                    <label className="a3-field">
                      <span>用途分类</span>
                      <input className="a3-input" style={DRAWER_INPUT_STYLE} aria-label="用途" value="external-platform" readOnly />
                    </label>
                  )}
                  <label className="a3-field">
                    <span>每分钟上限（次/分钟，可选）</span>
                    <input
                      type="number"
                      className="a3-input a3-num"
                      style={DRAWER_INPUT_STYLE}
                      value={rateLimitPerMinute}
                      onChange={(e) => onSetRateLimitPerMinute(e.target.value)}
                      placeholder="例如 60"
                    />
                  </label>
                  <label className="a3-field is-full">
                    <span>接入协议</span>
                    <input
                      className="a3-input"
                      style={DRAWER_INPUT_STYLE}
                      value={ingressProtocols}
                      onChange={(e) => onSetIngressProtocols(e.target.value)}
                      placeholder="openai-compatible"
                    />
                  </label>
                  <label className="a3-field is-full">
                    <span>权限范围 Scopes</span>
                    <input
                      className="a3-input"
                      style={DRAWER_INPUT_STYLE}
                      value={scopes}
                      onChange={(e) => onSetScopes(e.target.value)}
                      placeholder={scopePlaceholder}
                    />
                  </label>
                  <label className="a3-field is-full">
                    <span>IP 白名单 CIDR（可选）</span>
                    <input
                      className="a3-input"
                      style={DRAWER_INPUT_STYLE}
                      value={allowedCidrs}
                      onChange={(e) => onSetAllowedCidrs(e.target.value)}
                      placeholder="10.20.0.0/16, 2001:db8::/32"
                    />
                  </label>
                </div>
              ) : (
                <dl className="a3-kv">
                  <dt>接入协议</dt>
                  <dd className="a3-t2">{splitValues(ingressProtocols).length} 种兼容协议</dd>
                  <dt>Scopes</dt>
                  <dd>
                    {splitValues(scopes).map((s) => (
                      <span key={s} className="a3-tag" style={{ marginRight: 4 }}>
                        {s}
                      </span>
                    ))}
                  </dd>
                  <dt>来源 CIDR</dt>
                  <dd className="a3-t3">{allowedCidrs.trim() || '不限'}</dd>
                  <dt>每分钟上限</dt>
                  <dd className="a3-t3">{rateLimitPerMinute ? `${rateLimitPerMinute} / 分钟` : '不限速'}</dd>
                </dl>
              )}
            </Sec>
          </>
        ) : (
          <Sec>
            {rotatableKeys.length === 0 ? (
              <div className="a3-t2">当前没有可发起轮换的有效密钥。</div>
            ) : (
              <div className="a3-form">
                <label className="a3-field is-full">
                  <span>选择要轮换的密钥</span>
                  <select
                    className="a3-input"
                    style={DRAWER_INPUT_STYLE}
                    value={rotatesKeyId || ''}
                    onChange={(e) => {
                      const target = rotatableKeys.find((k) => k.id === e.target.value);
                      if (target) onSelectRotationTarget(target);
                    }}
                  >
                    {rotatableKeys.map((rk) => (
                      <option key={rk.id} value={rk.id}>
                        {rk.name}（{rk.keyPrefix} · {rk.clientCode}）
                      </option>
                    ))}
                  </select>
                </label>
                <label className="a3-field is-full">
                  <span>后继密钥名称</span>
                  <input
                    className="a3-input"
                    style={DRAWER_INPUT_STYLE}
                    value={name}
                    onChange={(e) => onSetName(e.target.value)}
                    placeholder="后继密钥名称"
                  />
                </label>
                <label className="a3-field">
                  <span>过期时间（可选）</span>
                  <input
                    type="datetime-local"
                    className="a3-input"
                    style={DRAWER_INPUT_STYLE}
                    value={expiresAt}
                    onChange={(e) => onSetExpiresAt(e.target.value)}
                  />
                </label>
                <label className="a3-field">
                  <span>每分钟上限（次/分钟，可选）</span>
                  <input
                    type="number"
                    className="a3-input a3-num"
                    style={DRAWER_INPUT_STYLE}
                    value={rateLimitPerMinute}
                    onChange={(e) => onSetRateLimitPerMinute(e.target.value)}
                    placeholder="不限速"
                  />
                </label>
                <label className="a3-field is-full">
                  <span>IP 白名单 CIDR（可选）</span>
                  <input
                    className="a3-input"
                    style={DRAWER_INPUT_STYLE}
                    value={allowedCidrs}
                    onChange={(e) => onSetAllowedCidrs(e.target.value)}
                    placeholder="不限 CIDR"
                  />
                </label>
              </div>
            )}
            {rotatesKeyId ? (
              <dl className="a3-kv" style={{ marginTop: 14 }}>
                <dt>继承客户端</dt>
                <dd className="a3-mono-main">{clientCode}</dd>
                <dt>继承环境</dt>
                <dd>{ENV_LABELS[environment] || environment}</dd>
                <dt>继承用途</dt>
                <dd className="a3-mono">{effectiveAppCallerCodes.join(', ') || '未限定'}</dd>
                <dt>继承权限</dt>
                <dd>
                  {splitValues(scopes).map((s) => (
                    <span key={s} className="a3-tag" style={{ marginRight: 4 }}>
                      {s}
                    </span>
                  ))}
                </dd>
              </dl>
            ) : null}
            <div className="a3-t3 a3-small" style={{ marginTop: 10 }}>
              新密钥沿用旧钥的调用用途与权限，签发后新旧密钥并行有效。
            </div>
          </Sec>
        )}

        {!purposeMatchesSource ? (
          <div className="a3-notice is-err" role="alert" style={{ margin: '8px 0 0' }}>
            MAP 只能使用 runtime、release-gate 或 canary；其他来源只能使用 external-platform。
          </div>
        ) : null}

        {usesWildcard && canCreateWildcard ? (
          <label className="a3-opt a3-err" style={{ marginTop: 8 }}>
            <input
              type="checkbox"
              className="a3-cb"
              checked={confirmWildcardRisk}
              onChange={(e) => onSetConfirmWildcardRisk(e.target.checked)}
            />
            <span>
              <b style={{ fontWeight: 600 }}>确认创建通配密钥</b>：来源、appCaller、协议或 scope 含通配符，权限范围扩大。
            </span>
          </label>
        ) : null}

        {usesWildcard && !canCreateWildcard ? (
          <div className="a3-notice is-err" role="alert" style={{ margin: '8px 0 0' }}>
            {wildcardDeniedNotice}
          </div>
        ) : null}
      </fieldset>
    </Drawer>
  );
}

export function KeyDetailDrawer({
  k,
  allKeys,
  teams,
  tab,
  now,
  scopeCopied,
  callerQuery,
  onCallerQuery,
  onCopyCallers,
  onTab,
  onSelectRelated,
  onClose,
  onRotate,
  onConfirmCutover,
  onRevoke,
  revokeDisabled,
  lifecycleActionDisabled,
}: {
  k: ServiceKeyItem;
  allKeys: ServiceKeyItem[];
  teams: OrganizationData['teams'];
  tab: 'scope' | 'rot' | 'net';
  now: number;
  scopeCopied: boolean;
  callerQuery: string;
  onCallerQuery: (v: string) => void;
  onCopyCallers: () => void;
  onTab: (t: string) => void;
  onSelectRelated: (id: string) => void;
  onClose: () => void;
  onRotate: () => void;
  onConfirmCutover: () => void;
  onRevoke: () => void;
  revokeDisabled: boolean;
  lifecycleActionDisabled: boolean;
}) {
  const validity = serviceKeyValidity(k, now);
  const attn = resolveAttention(k, now);
  const teamDisplay = resolveTeamDisplay(k, teams, '未分配（租户级）');
  const stepInfo = mapRotationStep(k);
  const predecessor = k.rotatesKeyId ? allKeys.find((item) => item.id === k.rotatesKeyId) : undefined;
  const successor = k.rotatedByKeyId ? allKeys.find((item) => item.id === k.rotatedByKeyId) : undefined;

  const badge = !k.enabled ? (
    <Tag>已撤销</Tag>
  ) : validity.value === 'expired' ? (
    <Tag tone="err">已过期</Tag>
  ) : k.rotationState === 'new-key-created' || k.rotationState === 'awaiting-client-cutover' ? (
    <Tag tone="acc">轮换中 · {rotationLabel(k.rotationState)}</Tag>
  ) : attn.state === 'soon' ? (
    <Tag tone="warn">即将过期</Tag>
  ) : attn.state === 'legacy' ? (
    <Tag tone="warn">待撤销</Tag>
  ) : attn.state === 'idle' ? (
    <Tag>90 天未用</Tag>
  ) : (
    <Tag>有效</Tag>
  );

  const visibleCallers =
    k.appCallerCodes.length > 6 && callerQuery.trim()
      ? k.appCallerCodes.filter((c) => c.toLowerCase().includes(callerQuery.trim().toLowerCase()))
      : k.appCallerCodes;

  return (
    <Drawer
      title={k.name}
      badge={badge}
      idline={
        <>
          <span className="a3-code">{k.keyPrefix}</span>
          <button
            type="button"
            className="a3-iconbtn is-sm"
            aria-label="复制密钥前缀"
            title="复制密钥前缀"
            onClick={() => void navigator.clipboard.writeText(k.keyPrefix)}
          >
            <Copy className="a3-ic-sm" />
          </button>
          <span className="a3-t2 a3-small">
            {k.clientCode && k.clientCode !== '历史未标注' ? k.clientCode : '多个调用方共用'}
          </span>
        </>
      }
      tabs={[
        { key: 'scope', label: '权限范围' },
        { key: 'rot', label: '轮换与使用' },
        { key: 'net', label: '网络与速率' },
      ]}
      tab={tab}
      onTab={onTab}
      onClose={onClose}
      testid="key-drawer"
      footer={
        !k.enabled ? (
          <>
            <span className="a3-t3 a3-small">已撤销，只读</span>
            <span className="a3-sp" />
            <Link
              className="a3-btn"
              to={k.clientCode && k.clientCode !== '历史未标注' ? `/logs?clientCode=${encodeURIComponent(k.clientCode)}` : '/logs'}
            >
              <Activity className="a3-ic-sm" />
              请求记录
            </Link>
          </>
        ) : (
          <>
            <button
              type="button"
              className="a3-btn is-ghost is-danger"
              disabled={revokeDisabled}
              onClick={onRevoke}
            >
              <Trash2 className="a3-ic-sm" />
              {k.rotationState === 'client-switched' && k.rotatedByKeyId
                ? '撤销旧钥并完成'
                : k.rotationState === 'client-switched'
                  ? '等待旧钥撤销'
                  : '撤销'}
            </button>
            <span className="a3-sp" />
            <Link
              className="a3-btn"
              to={k.clientCode && k.clientCode !== '历史未标注' ? `/logs?clientCode=${encodeURIComponent(k.clientCode)}` : '/logs'}
            >
              <Activity className="a3-ic-sm" />
              请求记录
            </Link>
            {k.rotationState === 'awaiting-client-cutover' ? (
              <button
                type="button"
                className="a3-btn"
                disabled={lifecycleActionDisabled}
                onClick={onConfirmCutover}
              >
                确认已切换
              </button>
            ) : null}
            {k.rotationState === 'active' || k.rotationState === 'completed' ? (
              <button
                type="button"
                className="a3-btn"
                disabled={lifecycleActionDisabled}
                onClick={onRotate}
              >
                <RotateCw className="a3-ic-sm" />
                发起轮换
              </button>
            ) : null}
          </>
        )
      }
    >
      {tab === 'scope' ? (
        <>
          <Sec>
            <dl className="a3-kv">
              <dt>客户端</dt>
              <dd className="a3-mono-main">
                {k.clientCode && k.clientCode !== '历史未标注' ? k.clientCode : '多个调用方共用'}
              </dd>
              <dt>环境与来源</dt>
              <dd>
                {ENV_LABELS[k.environment] || k.environment || '—'} · {sourceLabel(k.sourceSystem)}（
                {PURPOSE_LABELS[k.purpose] ?? k.purpose}）
              </dd>
              <dt>允许的接入协议</dt>
              <dd>
                <div className="a3-chips">
                  {k.ingressProtocols.map((p) => (
                    <span key={p} className="a3-tag">
                      {p}
                    </span>
                  ))}
                </div>
              </dd>
              <dt>权限范围 scopes</dt>
              <dd>
                <div className="a3-chips">
                  {k.scopes.map((s) => (
                    <span key={s} className="a3-tag">
                      {s}
                    </span>
                  ))}
                </div>
              </dd>
              <dt>所属团队</dt>
              <dd>{teamDisplay}</dd>
            </dl>
          </Sec>

          <Sec
            title={`允许的调用用途 appCaller · ${k.appCallerCodes.length}`}
            action={
              k.appCallerCodes.length ? (
                <button type="button" className="a3-link is-accent" onClick={onCopyCallers}>
                  {scopeCopied ? '已复制' : '复制全部调用用途'}
                </button>
              ) : null
            }
          >
            {k.appCallerCodes.length > 6 ? (
              <div style={{ marginBottom: 10 }}>
                <input
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  value={callerQuery}
                  onChange={(e) => onCallerQuery(e.target.value)}
                  placeholder="搜索 appCaller 标识"
                  aria-label="搜索 appCaller 标识"
                />
              </div>
            ) : null}
            {k.appCallerCodes.length === 0 ? (
              <div className="a3-t3 a3-small">未限定调用用途。</div>
            ) : visibleCallers.length === 0 ? (
              <div className="a3-t3 a3-small">没有匹配的 appCaller 标识。</div>
            ) : (
              visibleCallers.map((u) => (
                <div className="a3-line-item" key={u}>
                  <span className="a3-grow a3-mono-main">{u}</span>
                  <span className="a3-t3 a3-small">{inferCallerTypeLabel(u)}</span>
                </div>
              ))
            )}
          </Sec>
        </>
      ) : null}

      {tab === 'rot' ? (
        <>
          <Sec title="轮换阶段" action={<span className="a3-t2 a3-small">{rotationLabel(k.rotationState)}</span>}>
            <div className="a3-steps">
              {ROTATION_STEPS.map((label, idx) => (
                <div
                  key={label}
                  className={
                    stepInfo.allDone
                      ? 'is-done'
                      : idx < stepInfo.current
                        ? 'is-done'
                        : idx === stepInfo.current
                          ? 'is-cur'
                          : ''
                  }
                >
                  {label}
                </div>
              ))}
            </div>
            {attn.reason ? (
              <div
                className={`a3-small ${attn.state === 'expired' ? 'a3-err' : attn.state === 'soon' || attn.state === 'legacy' ? 'a3-warn' : 'a3-t2'}`}
                style={{ marginTop: 10 }}
              >
                {attn.reason}
              </div>
            ) : null}

            {successor || k.rotatedByKeyId || predecessor || k.rotatesKeyId ? (
              <dl className="a3-kv" style={{ marginTop: 12 }}>
                {k.rotatedByKeyId ? (
                  <>
                    <dt>后继密钥</dt>
                    <dd>
                      {successor ? (
                        <button
                          type="button"
                          className="a3-link is-accent"
                          onClick={() => onSelectRelated(successor.id)}
                        >
                          {successor.name}（<span className="a3-code">{successor.keyPrefix}</span>）
                        </button>
                      ) : (
                        <span className="a3-code">{k.rotatedByKeyId}</span>
                      )}
                    </dd>
                  </>
                ) : null}
                {k.rotatesKeyId ? (
                  <>
                    <dt>前驱旧钥</dt>
                    <dd>
                      {predecessor ? (
                        <button
                          type="button"
                          className="a3-link is-accent"
                          onClick={() => onSelectRelated(predecessor.id)}
                        >
                          {predecessor.name}（<span className="a3-code">{predecessor.keyPrefix}</span>）
                        </button>
                      ) : (
                        <span className="a3-code">{k.rotatesKeyId}</span>
                      )}
                    </dd>
                  </>
                ) : null}
              </dl>
            ) : null}
          </Sec>

          <Sec title="使用与元信息">
            <dl className="a3-kv">
              <dt>密钥 ID</dt>
              <dd className="a3-code">{k.id}</dd>
              <dt>创建人</dt>
              <dd>{k.createdByUsername || '历史密钥'}</dd>
              <dt>创建时间</dt>
              <dd className="a3-num">{formatTime(k.createdAt)}</dd>
              <dt>最近使用</dt>
              <dd className="a3-num">
                {k.lastUsedAt ? `${fmtWhen(k.lastUsedAt)}（${formatTime(k.lastUsedAt)}）` : '从未使用'}
              </dd>
              <dt>过期时间</dt>
              <dd className="a3-num">{k.expiresAt ? formatTime(k.expiresAt) : '不过期'}</dd>
            </dl>
          </Sec>
        </>
      ) : null}

      {tab === 'net' ? (
        <Sec>
          <dl className="a3-kv">
            <dt>IP 白名单 CIDR</dt>
            <dd className="a3-mono-main">{k.allowedCidrs.length ? k.allowedCidrs.join(', ') : '不限 CIDR'}</dd>
            <dt>速率限制 RPM</dt>
            <dd className="a3-num">{k.rateLimitPerMinute ? `${k.rateLimitPerMinute} 次 / 分钟` : '不限速'}</dd>
            <dt>并发与配额</dt>
            <dd className="a3-t2">
              按调用用途与团队（{teamDisplay}）在{' '}
              <Link className="a3-link is-accent" to="/app-callers">
                调用方治理
              </Link>{' '}
              与{' '}
              <Link className="a3-link is-accent" to="/usage">
                预算与用量
              </Link>{' '}
              统一核算
            </dd>
          </dl>
        </Sec>
      ) : null}
    </Drawer>
  );
}

export function splitValues(value: string) {
  return value
    .split(/[,;\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function formatTime(value?: string | null) {
  return value ? formatPlatformTime(value) : '—';
}

export function parseEpoch(value?: string | null): number {
  if (!value) return 0;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : 0;
}

export function fmtExpiryShort(expiresAt: string | null | undefined, now: number): string {
  if (!expiresAt) return '不过期';
  const t = Date.parse(expiresAt);
  if (!Number.isFinite(t)) return '未知';
  const diff = t - now;
  if (diff <= 0) return '已过期';
  const days = Math.ceil(diff / 86_400_000);
  if (days <= 14) return `${days} 天后`;
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

export function toLocalInput(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

export function sourceLabel(src: string): string {
  const s = (src || '').trim().toLowerCase();
  if (s === 'map') return 'MAP';
  if (s === 'external') return '外部';
  if (s === 'legacy') return '旧版';
  return src || '—';
}

export function inferCallerTypeLabel(code: string): string {
  if (code.endsWith('::chat')) return '文字对话';
  if (code.endsWith('::vision')) return '图片理解';
  if (code.endsWith('::generation') || code.endsWith('::image')) return '图片生成';
  if (code.endsWith('::embedding')) return '向量嵌入';
  return '调用身份';
}

/** 团队列展示：优先后端解析的 teamName，其次本地组织表匹配；绝不把内部团队 ID 直接当名字展示（A-39）。 */
export function resolveTeamDisplay(
  item: Pick<ServiceKeyItem, 'teamId' | 'teamName'>,
  teams: OrganizationData['teams'],
  fallbackNoTeam = '未分配',
): string {
  const rawId = item.teamId?.trim();
  if (!rawId) return fallbackNoTeam;
  const fromDto = item.teamName?.trim();
  if (fromDto && fromDto !== rawId) return fromDto;
  const matched = teams.find((t) => t.id === rawId)?.name?.trim();
  if (matched) return matched;
  return '已分配团队';
}

/** 与后端 ServiceKeyAttentionPolicy 同构的需处理判定（服务端已返回时优先取服务端结论，同时按实时时钟校准过期态）。 */
export function resolveAttention(
  item: ServiceKeyItem,
  now: number,
): { state: ServiceKeyAttentionState; reason: string | null } {
  if (!item.enabled) {
    return { state: 'revoked', reason: item.attentionReason ?? '密钥已撤销' };
  }
  if (item.expiresAt) {
    const exp = Date.parse(item.expiresAt);
    if (Number.isFinite(exp) && exp <= now) {
      return { state: 'expired', reason: '密钥已过期，网关拒绝该凭据调用' };
    }
  }
  if (
    item.attentionState &&
    item.attentionState !== 'revoked' &&
    item.attentionState !== 'expired' &&
    item.attentionState !== 'ok'
  ) {
    return { state: item.attentionState, reason: item.attentionReason ?? null };
  }
  if (
    item.sourceSystem.trim().toLowerCase() === 'legacy' ||
    !item.clientCode ||
    item.clientCode === '历史未标注'
  ) {
    return { state: 'legacy', reason: '旧共享密钥待替换收口' };
  }
  if (item.rotationState === 'client-switched' && item.rotatedByKeyId) {
    return { state: 'legacy', reason: '客户端已切换至新密钥，旧密钥待撤销' };
  }
  if (item.expiresAt) {
    const exp = Date.parse(item.expiresAt);
    if (Number.isFinite(exp) && exp - now <= EXPIRING_SOON_MS) {
      const days = Math.max(1, Math.ceil((exp - now) / 86_400_000));
      return { state: 'soon', reason: `将在 ${days} 天后过期，建议提前轮换` };
    }
  }
  if (item.lastUsedAt) {
    const used = Date.parse(item.lastUsedAt);
    if (Number.isFinite(used) && now - used >= IDLE_WINDOW_MS) {
      const days = Math.max(90, Math.floor((now - used) / 86_400_000));
      return { state: 'idle', reason: `已连续 ${days} 天未使用，不再使用可撤销` };
    }
  } else if (item.createdAt) {
    const created = Date.parse(item.createdAt);
    if (Number.isFinite(created) && now - created >= IDLE_WINDOW_MS) {
      return { state: 'idle', reason: '创建超过 90 天从未使用，不再使用可撤销' };
    }
  }
  return { state: 'ok', reason: null };
}

export function mapRotationStep(item: ServiceKeyItem): { current: number; allDone: boolean } {
  switch (item.rotationState) {
    case 'new-key-created':
      return { current: 1, allDone: false };
    case 'awaiting-client-cutover':
      return { current: 2, allDone: false };
    case 'client-switched':
      return { current: 3, allDone: false };
    case 'old-key-revoked':
    case 'completed':
      return { current: 4, allDone: true };
    case 'revoked':
      return { current: -1, allDone: false };
    default:
      return { current: 0, allDone: false };
  }
}

export function rotationLabel(state: string) {
  return (
    ({
      active: '未轮换',
      'new-key-created': '新钥已创建',
      'awaiting-client-cutover': '等待客户端切换',
      'client-switched': '已确认切换',
      'old-key-revoked': '旧钥已撤销',
      'completed': '轮换完成',
      revoked: '已撤销',
    } as Record<string, string>)[state] || state
  );
}
