import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/design/Button';
import { Select } from '@/components/design/Select';
import { Dialog } from '@/components/ui/Dialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { adminImpersonate, bulkDeleteUsers } from '@/services';
import { prepareAccounts, queryAccounts, restoreAccounts, type AccountAction, type AccountPlan, type AuditPage } from '@/services/real/accountSafety';
import type { BulkDeleteUsersResponse } from '@/services/contracts/adminUsers';
import { useAuthStore } from '@/stores/authStore';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import type { InvestigationAnchor } from '@/services/real/accountSafety';
import { AccountInvestigation } from './AccountInvestigation';

export type SafetyMode = { action: AccountAction; ids: string[] } |
  { action: 'audit'; target?: string; investigation?: true | InvestigationAnchor };
const titles = { 'account.remove': '核对移除名单', 'account.switch': '切换查看身份', 'account.restore': '核对恢复账号', audit: '账号操作审计' };
const descriptions = {
  'account.remove': '移除后立即停止登录，保留原账号 ID、权限和业务关联。请保留回执中的用户 ID，供有权限的管理员恢复。',
  'account.switch': '按对方权限只读查看群组，最长 15 分钟。退出后需重新登录本人账号。',
  'account.restore': '按原 ID 恢复移除前的状态、角色和权限。原会话不会重新生效。',
  audit: '不知道账号 ID 时，先查移除记录，再点「查看整次操作」核对名单和发起人。',
};
const labels: Record<string, string> = {
  self: '不能操作本人', missing: '账号不存在', pending: '变更已提交，审计待确认', protected: '受保护的账号',
  removed: '已移除', restored: '已恢复', changed: '状态或权限已变化', notRemoved: '账号未移除',
  alreadyRemoved: '此前已移除', disabled: '账号已停用', conflict: '状态已变化，未执行',
  replayed: '已处理，本次未重复执行', notAttempted: '未执行', unconfirmed: '结果待核对，请先查审计',
  request: '请求', intent: '授权', completion: '结果', response: '响应', delivery: '送达',
  work: '后台工作项', persisted: '随账号变更保存', retry: '账本补送', resuming: '后台接手', skipped: '批次中止',
  witnessed: '账本和见证均已确认',
  scope: '确认名单', redelivered: '已补送', policy: '认证检查', 'account.logout': '本人退出',
  accepted: '已受理', received: '已收到', denied: '已拒绝', confirmed: '已确认', issued: '已签发',
  exception: '出现异常', error: '未完成', unknown: '未知', map: '本人登录', 'lab-view': '切换查看',
  legacy: '旧会话', unverified: '未验证', 'account.remove': '移除账号', 'account.restore': '恢复账号',
  'account.switch': '切换查看', 'account.exit': '退出查看', 'account.prepare': '核对名单',
  'account.query': '查询审计', 'view.blocked': '查看身份受限', 'account.purge': '永久清理',
  'login.configure': '修改登录方式', saved: '已保存',
  'account.investigate': '调查账号', lookup: '核对目标', requested: '已登记',
};
const fields = {
  recent: '最近记录', targetId: '目标用户 ID', actorId: '原操作者 ID', effectiveId: '执行身份 ID',
  action: '操作名称', operationId: '操作号', requestId: '请求号', sessionRef: '会话指纹', grantId: '委托编号', eventId: '事件编号',
};
const label = (value: string) => labels[value] ?? value;
const methods: Record<string, string> = {
  on: '开启', off: '关闭', inherit: '继承默认值', enterprise: '企业登录', passkey: '通行密钥',
  google: 'Google', cds: 'CDS', none: '未配置', unknown: '未知',
};
function stateLabel(value: string) {
  const match = /^password\.(on|off|inherit)\.methods\.([a-z.]+)$/.exec(value);
  if (!match) return label(value);
  return `密码登录${methods[match[1]]}，其他入口${match[2].split('.').map(key => methods[key] ?? '未知').join('、')}`;
}
const fieldClass = 'prd-field h-10 min-w-0 flex-1 px-3 text-sm text-token-primary';

function AuditHistory({ initial, restore, investigate }: {
  initial?: { field: string; value: string }; restore: (id: string) => void; investigate: (anchor: InvestigationAnchor) => void;
}) {
  const [field, setField] = useState(initial?.field ?? 'recent');
  const [value, setValue] = useState(initial?.value ?? '');
  const [query, setQuery] = useState({ field, value });
  const [data, setData] = useState<AuditPage>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const seq = useRef(0);
  const invalidateQuery = useCallback(() => { seq.current++; }, []);
  const canRestore = useAuthStore(s => hasEffectivePermission(s.permissions, 'users.restore', s.isRoot)
    && hasEffectivePermission(s.permissions, 'users.write', s.isRoot));
  async function search(by: string, term: string, cursor?: number) {
    const request = ++seq.current;
    setBusy(true);
    setError('');
    if (cursor == null) {
      setField(by);
      setValue(term);
      setQuery({ field: by, value: term });
      setData(undefined);
    }
    try {
      const response = await queryAccounts(by, term, cursor);
      if (request !== seq.current) return;
      if (!response.success) setError(response.error?.message || '审计查询未完成，请重试。');
      else setData(prev => cursor == null || !prev ? response.data : {
        ...response.data,
        events: [...prev.events, ...response.data.events],
        gaps: [...new Set([...prev.gaps, ...response.data.gaps])],
      });
    } catch {
      if (request === seq.current) setError('暂时无法查询，请稍后重试。');
    } finally {
      if (request === seq.current) setBusy(false);
    }
  }
  useEffect(() => {
    void search(initial?.field ?? 'recent', initial?.value ?? '');
    return invalidateQuery;
  }, [initial?.field, initial?.value, invalidateQuery]);
  const chain = query.field === 'operationId' || query.field === 'eventId';
  const work = chain ? data?.events.filter(e => e.stage === 'work') ?? [] : [];
  const waiting = new Set(data?.gaps);
  const deliveryKeys = new Set(work.map(item => 'delivery:' + item.eventId));
  const unresolvedLinks = data?.gaps.some(gap => !deliveryKeys.has(gap));
  const deliveries = new Set(data?.events.filter(e => e.stage === 'delivery').map(e => e.parentId));
  return <div className="flex min-h-0 flex-col gap-3" style={{ height: 'min(60dvh, 570px)' }}>
    <div className="flex flex-wrap gap-2" aria-label="按操作快速查询" role="group">
      {(['account.remove', 'account.restore', 'account.switch', 'login.configure'] as const).map(action =>
        <Button key={action} variant="secondary" size="sm" disabled={busy}
          aria-pressed={query.field === 'action' && query.value === action}
          onClick={() => void search('action', action)}>{label(action)}记录</Button>)}
    </div>
    <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); void search(field, value.trim()); }}>
      <Select aria-label="查询条件" value={field} onChange={e => { setField(e.target.value); setValue(''); }}>
        {Object.entries(fields).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </Select>
      {field !== 'recent' && <input className={fieldClass} aria-label="查询内容" value={value} required
        onChange={e => setValue(e.target.value)} placeholder={field === 'action' ? '例如 account.remove' : '输入完整编号'} />}
      <Button type="submit" size="sm" disabled={busy || (field !== 'recent' && !value.trim())}>查询</Button>
    </form>
    {error && <p role="alert" className="text-token-primary">{error}</p>}
    {busy && <div role="status" className="flex items-center gap-2"><MapSpinner size={15} />正在核对账本与见证记录</div>}
    {data && <div className="min-h-0 flex-1 overflow-y-auto text-[13px] text-token-primary" aria-live="polite">
      <div className="mb-2 text-xs text-token-secondary">账本最新序号 {data.head}，已核对所列事件的双份记录。{chain ? '仅展示同一操作号内的事件。' : '最新记录在前。'}</div>
      {data.gaps.includes('partial') ? <p className="mb-2" role="status">记录跨页，完整性待独立核验。</p>
        : !!data.gaps.length && <p className="mb-2 font-medium" role="alert">有 {data.gaps.length} 个环节缺少上游事件或最终回执，结果尚未确定。</p>}
      {work.length > 0 && !data.gaps.includes('partial') && <div className="mb-2 space-y-1 [overflow-wrap:anywhere]">
        {work.map(item => {
          const outcome = data.events.find(e => e.stage === 'completion' && e.parentId === item.eventId);
          const retries = data.events.filter(e => e.stage === 'retry' && e.parentId === item.eventId).length;
          const pending = waiting.has('delivery:' + item.eventId);
          const confirmed = !unresolvedLinks && !pending && outcome && deliveries.has(outcome.eventId);
          return <div key={item.eventId}>目标 {item.targetId} · 后台接手 {retries} 次 · {confirmed ? '双份回执已确认'
            : pending ? '送达待确认' : '关联待核验'}
            {!confirmed && item.targetId && item.action === 'account.remove' && outcome?.result === 'removed' &&
              <Button size="xs" variant="ghost" onClick={() => investigate({
                targetId: item.targetId!, eventId: outcome.eventId,
              })}>调查送达异常</Button>}
          </div>;
        })}
        <p className="text-xs text-token-secondary">仅核对账号变更与审计送达。其他下游结果未知，后台补送不会再次修改账号。</p>
      </div>}
      {!data.events.length && <p className="py-8 text-center">没有匹配的审计记录。</p>}
      {data.events.map(event => {
        const who = event.identity;
        return <article key={event.eventId} className="space-y-1 py-3 [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-baseline justify-between gap-1">
            <strong>{label(event.action)} · {label(event.stage)} · {label(event.result)}</strong>
            <time className="text-xs text-token-secondary">{new Date(event.at).toLocaleString()}</time>
          </div>
          <div>发起人 {label(who.actorId)} · 执行身份 {label(who.effectiveId)} · 来源 {label(who.source)}</div>
          {event.targetId && <div>{event.action === 'login.configure' ? '部署' : '目标'} {event.targetId} {event.before && stateLabel(event.before)}{event.after && ' → ' + stateLabel(event.after)}</div>}
          {event.targets && <details><summary className="cursor-pointer">{event.stage === 'skipped' ? '未尝试' : '已确认'} {event.targets.length} 个目标</summary>
            {event.targets.join('、')}</details>}
          <details className="text-xs text-token-secondary">
            <summary className="cursor-pointer py-1">权限、会话与关联编号</summary>
            <div>权限 {event.permission} · 会话 {who.sessionRef}</div>
            {who.parentSessionRef && <div>上级会话 {who.parentSessionRef} · 委托 {who.grantId}</div>}
            <div>操作 {event.operationId}</div><div>请求 {event.requestId}</div>
            <div>事件 {event.eventId}</div><div>上游 {event.parentId || '本次请求起点'}</div>
          </details>
          <div className="flex flex-wrap gap-2">
            {event.action === 'account.remove' && event.result === 'removed' && event.targetId &&
              <Button variant="secondary" size="xs" onClick={() => investigate({ targetId: event.targetId!, eventId: event.eventId })}>让 Agent 调查</Button>}
            {!chain && <Button variant="secondary" size="xs" onClick={() => void search('eventId', event.eventId)}>查看整次操作</Button>}
            {who.grantOperationId && <Button variant="secondary" size="xs" onClick={() => void search('operationId', who.grantOperationId!)}>查看切换来源</Button>}
            {who.sessionRef !== 'unknown' && <Button variant="ghost" size="xs" onClick={() => void search('sessionRef', who.sessionRef)}>关联会话</Button>}
            {canRestore && event.result === 'removed' && event.targetId &&
              <Button variant="secondary" size="xs" onClick={() => restore(event.targetId!)}>核对并恢复</Button>}
          </div>
        </article>;
      })}
      {data.next != null && <Button variant="secondary" size="sm" disabled={busy}
        onClick={() => void search(query.field, query.value, data.next)}>加载更早记录</Button>}
    </div>}
  </div>;
}

export function AccountSafetyDialog({ mode, onClose, onChanged }: {
  mode: SafetyMode; onClose: () => void; onChanged: () => void;
}) {
  const [action, setAction] = useState(mode);
  const [restoreId, setRestoreId] = useState('');
  const byId = action.action === 'account.restore' && action.ids.length === 0;
  const validRestoreId = /^[a-zA-Z0-9_-]{1,96}$/.test(restoreId.trim());
  const [plan, setPlan] = useState<AccountPlan>();
  const [receipt, setReceipt] = useState<BulkDeleteUsersResponse>();
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [auditId, setAuditId] = useState('');
  const pending = useRef(false);
  const navigate = useNavigate();
  const canRead = useAuthStore(s => hasEffectivePermission(s.permissions, 'users.audit.read', s.isRoot));
  useEffect(() => {
    if (action.action === 'audit' || byId) return;
    let current = true;
    setPlan(undefined);
    setReceipt(undefined);
    setConfirmation('');
    setError('');
    void prepareAccounts(action.action, action.ids).then(res => {
      if (!current) return;
      if (res.success) setPlan(res.data);
      else setError(res.error?.message || '无法核对账号，未执行操作。');
    }).catch(() => { if (current) setError('无法获取名单，未执行操作。'); });
    return () => { current = false; };
  }, [action, byId]);

  async function confirm() {
    if (!plan || pending.current || action.action === 'audit' || confirmation !== plan.confirmation) return;
    pending.current = true;
    setBusy(true);
    setError('');
    const proof = { operationId: plan.operationId, confirmation };
    try {
      if (action.action === 'account.switch') {
        const result = await adminImpersonate(action.ids[0], proof);
        if (!result.success) { setError(result.error?.message || '切换未完成。'); return; }
        const { user, actorId, operationId, accessToken, expiresIn } = result.data;
        useAuthStore.getState().login({ ...user, viewing: { actorId, operationId, expiresAt: Date.now() + expiresIn * 1000 } }, accessToken);
        onClose();
        navigate('/', { replace: true });
        return;
      }
      const response = await (action.action === 'account.remove' ? bulkDeleteUsers : restoreAccounts)(action.ids, proof);
      if (!response.success) { setError(response.error?.message || '操作未确认，请先查审计。'); return; }
      setReceipt(response.data);
      onChanged();
    } catch {
      setError('未收到完整回执。请按操作号查询审计，再决定是否重试。');
    } finally {
      setBusy(false);
      pending.current = false;
    }
  }

  const audit = action.action === 'audit';
  const investigation = action.action === 'audit' && action.investigation;
  const reviewRestore = (id: string) => { setAuditId(''); setAction({ action: 'account.restore', ids: [id] }); };
  const review = plan && !receipt && !audit;
  return <Dialog open onOpenChange={open => { if (!open && !pending.current) onClose(); }} maxWidth={760}
    title={investigation ? '账号调查员' : !audit && receipt ? '逐项回执' : titles[action.action]}
    description={investigation ? '只读核对账号和审计记录。调查会留痕，恢复需要单独确认。' : descriptions[action.action]}
    content={investigation
      ? <AccountInvestigation anchor={investigation === true ? undefined : investigation}
          reviewRestore={reviewRestore} openEvidence={operation => { setAuditId(operation); setAction({ action: 'audit' }); }} />
      : action.action === 'audit'
      ? <AuditHistory initial={auditId ? { field: 'operationId', value: auditId } : action.target ? { field: 'targetId', value: action.target } : undefined}
          investigate={anchor => setAction({ action: 'audit', investigation: anchor })} restore={reviewRestore} />
      : <div className="flex min-h-0 flex-col gap-3 text-[13px] text-token-primary">
          {byId ? <label className="flex flex-col gap-2">移除回执中的用户 ID
            <input className={fieldClass} value={restoreId} autoComplete="off" placeholder="粘贴完整用户 ID"
              onChange={e => setRestoreId(e.target.value)} />
            {restoreId.trim() && !validRestoreId &&
              <span role="alert">请核对用户 ID，只能包含字母、数字、下划线和短横线，最长 96 位。</span>}
          </label> : !plan && !error && <div role="status" className="flex items-center gap-2"><MapSpinner size={16} />正在核对账号与权限</div>}
          {plan && <>
            <div className="text-xs text-token-secondary break-all">操作号 {plan.operationId}</div>
            <div className="min-h-0 overflow-y-auto" style={{ maxHeight: '36dvh' }}>
              {plan.items.map((item, i) => <div key={item.userId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="min-w-0 break-all"><strong>{item.displayName || '未找到账号'}</strong> {item.userId}</div>
                <span>{receipt ? label(receipt.items.find(r => r.userId === item.userId)?.result ?? 'unconfirmed')
                  : item.blocked ? '跳过 · ' + label(item.blocked) : (i + 1) + ' · ' + label(item.state)}</span>
              </div>)}
            </div>
            {review && (plan.items.some(i => !i.blocked)
              ? <label className="flex flex-col gap-2">输入“{plan.confirmation}”确认，五分钟内有效
                  <input className={fieldClass} value={confirmation} autoComplete="off" disabled={busy}
                    onChange={e => setConfirmation(e.target.value)} />
                </label>
              : <p>没有可以处理的账号。</p>)}
          </>}
          {error && <p role="alert">{error}</p>}
        </div>}
    actions={!audit && <>
      <Button size="sm" variant="secondary" disabled={busy} onClick={onClose}>{receipt ? '完成' : '取消'}</Button>
      {byId && <Button size="sm" disabled={!validRestoreId}
        onClick={() => setAction({ action: 'account.restore', ids: [restoreId.trim()] })}>核对账号</Button>}
      {canRead && plan && (receipt || error) && <Button size="sm" variant="secondary" onClick={() => {
        setAuditId(plan.operationId); setAction({ action: 'audit' });
      }}>查看整次操作</Button>}
      {review && plan && <Button size="sm" variant={action.action === 'account.remove' ? 'danger' : 'primary'}
        disabled={busy || !plan.items.some(i => !i.blocked) || confirmation !== plan.confirmation} onClick={() => void confirm()}>
        {busy ? <><MapSpinner size={14} /> 正在逐项核对</> : plan.confirmation}
      </Button>}
    </>} />;
}
