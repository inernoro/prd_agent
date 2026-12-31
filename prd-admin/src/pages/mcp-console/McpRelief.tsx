import { useState } from 'react';
import { History, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { Dialog } from '@/components/ui/Dialog';
import { toast } from '@/lib/toast';
import type { McpCallLogDto, McpClientDto, McpLimitKind, McpLimitState, McpReliefEvent } from '@/services/contracts/mcpConsole';
import { changeMcpLimit } from '@/services/real/mcpConsole';

const label = { write: '写入', image: '生图', rate: '调用频率', permission: '权限' };
const unit = { write: '次', image: '张', rate: '次/分钟' };
const local = (at: string) => new Date(at).toLocaleString('zh-CN', { hour12: false });
const describe = (state: McpLimitState) => `${state.current} ${unit[state.kind]}`;
const limitFor = (c: McpClientDto, k: McpLimitKind) => c.limits?.find(l => l.kind === k);
export function currentLimit(c: McpClientDto, kind: 'write' | 'image') {
  return limitFor(c, kind)?.current ?? (kind === 'write' ? c.dailyWriteQuota : c.dailyImageQuota);
}

function full(c: McpClientDto, state: McpLimitState, images = 1) {
  return state.kind === 'write' ? c.todayWrites >= state.current
    : state.kind === 'image' ? c.todayImages + Math.max(1, images) > state.current
    : !!c.rateBlockedUntil && Date.parse(c.rateBlockedUntil) > Date.now();
}

export function eventText(e: McpReliefEvent) {
  if (e.action === 'voice-grant') return '已授权设备临时放行 · 每日写入上限未变';
  if (e.action === 'voice-revoke') return e.before !== e.after
    ? `已撤销设备授权 · 写入 ${e.before} → ${e.after} 次` : '已撤销设备授权';
  if (e.action === 'voice-disabled') return '停用客户端或移除配音权限，设备授权已解除';
  if (e.kind === 'permission') {
    if (e.action === 'read-only-on') return '开启只读模式';
    if (e.action === 'read-only-off') return '关闭只读模式';
    if (e.action === 'block-destructive-on') return '开启防破坏保护';
    if (e.action === 'block-destructive-off') return '关闭防破坏保护';
    if (e.action === 'auto') return '改为跟随本人权限';
    if (e.action === 'manual') return '改为自定义权限';
    return `授权 ${e.scope ?? ''}`;
  }
  const operation = e.action === 'restore' ? '提前恢复' : e.action === 'settings' ? '修改基础额度' : '临时放行';
  return `${operation} · ${label[e.kind]} ${e.before} → ${e.after} ${unit[e.kind]}`;
}

export function ReliefHistory({ clients }: { clients: McpClientDto[] }) {
  const [open, setOpen] = useState(false);
  const entries = clients.flatMap(c => (c.reliefHistory ?? []).map(e => ({ c, e })))
    .sort((a, b) => Date.parse(b.e.at) - Date.parse(a.e.at));
  return <>
    <Button size="sm" onClick={() => setOpen(true)}><History size={14} aria-hidden />放行记录</Button>
    {open && <Dialog open onOpenChange={setOpen} title="放行记录" maxWidth={590}
      description="每个客户端保留最近 100 条操作，显示当前环境的记录。时间按本地时区显示。"
      content={<div className="mcp-relief-history">
        {!entries.length && <p>暂无操作记录。早期的调整可在调用记录中查看当前状态。</p>}
        {entries.map(({ c, e }) => <div key={e.id}>
          <strong>{eventText(e)}</strong>
          <span className="actor">{c.name} · {e.actorName}{e.voiceGrantId && e.action === 'boost' ? ' 授权的设备执行' : ' 手动操作'}
            {e.voiceGrantId && ` · 授权 ${e.voiceGrantId.slice(0, 8)}`}</span>
          <small>{local(e.at)}{e.expiresAt && ` · 原定到期 ${local(e.expiresAt)}`}</small>
          {e.sourceLogId && <small>关联调用 {e.sourceLogId}</small>}
        </div>)}
      </div>}
      actions={<Button size="sm" onClick={() => setOpen(false)}>关闭</Button>} />}
  </>;
}

type Refresh = () => void | Promise<void>;
type LimitProps = { client: McpClientDto; state: McpLimitState; onChanged: Refresh; source?: string };

function LimitAction({ client, state, onChanged, source, restore = false }: LimitProps & { restore?: boolean }) {
  const [busy, setBusy] = useState(false);
  const duration = state.kind === 'rate' ? '15 分钟' : '今日';
  if (!restore && !state.next) return <span className="mcp-limit-cap">已达可调上限，请联系管理员</span>;
  const action = restore ? `恢复至 ${state.base} ${unit[state.kind]}`
    : `${duration}放行至 ${state.next} ${unit[state.kind]}`;
  async function change() {
    if (busy) return;
    setBusy(true);
    try {
      const res = await changeMcpLimit(client, state, restore, source);
      if (res.success && res.data) {
        const e = res.data.stamp;
        toast.success(eventText(e), e.expiresAt ? `有效至 ${local(e.expiresAt)}。原请求不会重发。` : '已恢复基础上限，已用量不变。');
      } else toast.error('未能调整额度', res.error?.message ?? '请刷新后确认当前上限。');
    } catch {
      toast.error('暂时无法确认结果', '请刷新后查看放行记录，避免重复操作。');
    } finally {
      try { await onChanged(); } finally { setBusy(false); }
    }
  }
  return <Button size="sm" variant={restore ? 'ghost' : 'primary'} disabled={busy}
    aria-label={`${client.name} · ${label[state.kind]} · ${action}`} onClick={() => void change()}>
    {busy ? '正在更新…' : action}
  </Button>;
}

function LimitRow({ client, state, onChanged }: Omit<LimitProps, 'onChanged'> & { onChanged?: Refresh }) {
  const blocked = full(client, state);
  return <div className="mcp-limit-row">
    <span data-blocked={blocked}>{label[state.kind]}{blocked ? '已受限' : state.expiresAt ? '已放行' : ''} · {describe(state)}
      {state.expiresAt && <small>有效至 {local(state.expiresAt)}</small>}</span>
    {onChanged ? <>
      {state.expiresAt && <LimitAction client={client} state={state} onChanged={onChanged} restore />}
      <LimitAction client={client} state={state} onChanged={onChanged} />
    </> : <small>上次数据 · 当前状态待核实</small>}
  </div>;
}

export function ClientRelief({ client, onChanged, urgentOnly = false }: { client: McpClientDto; onChanged?: Refresh; urgentOnly?: boolean }) {
  if (!client.isActive || !client.limits?.length) return null;
  const urgent = client.limits.filter(s => full(client, s) || s.expiresAt);
  const rest = urgentOnly ? [] : client.limits.filter(s => !urgent.includes(s));
  if (!urgent.length && (!onChanged || !rest.length)) return null;
  return <div className="mcp-relief">
    {urgent.map(s => <LimitRow key={s.kind} state={s} client={client} onChanged={onChanged} />)}
    {onChanged && !!rest.length && <details>
      <summary>临时放行</summary>
      <p>仅限本客户端。写入和生图在北京时间次日 08:00 恢复，调用频率持续 15 分钟。原请求不会重发。</p>
      {rest.map(s => <LimitRow key={s.kind} state={s} client={client} onChanged={onChanged} />)}
    </details>}
  </div>;
}

export function ReliefRail({ clients, onChanged }: { clients: McpClientDto[]; onChanged?: Refresh }) {
  const urgent = clients.flatMap(client => client.isActive ? (client.limits ?? [])
    .filter(s => full(client, s) || s.expiresAt).map(state => ({ client, state })) : []);
  if (!urgent.length) return null;
  return <section className="mcp-rail-card mcp-relief">
    <h2><ShieldCheck size={15} aria-hidden />限制与放行</h2>
    {urgent.map(({ client, state }) => <div key={client.keyId + state.kind}>
      <strong>{client.name}</strong>
      <LimitRow client={client} state={state} onChanged={onChanged} />
    </div>)}
  </section>;
}

export function CallRelief({ call, client, onChanged, onManage }: {
  call: McpCallLogDto; client?: McpClientDto; onChanged: Refresh; onManage?: () => void;
}) {
  if (!client?.isActive) return <span>凭证不可用，请重新接入</span>;
  if (call.permissionDenied) {
    if (call.currentlyAuthorized) {
      const stamp = client.reliefHistory?.find(e => e.scope === call.requestedScope && Date.parse(e.at) >= Date.parse(call.createdAt));
      return <span className="mcp-limit-ok">现已授权{stamp && <small>{stamp.actorName} · {local(stamp.at)}</small>}</span>;
    }
    return onManage ? <Button size="sm" onClick={onManage}>管理权限</Button> : null;
  }
  const state = call.limitKind && limitFor(client, call.limitKind);
  if (!state) return onManage ? <Button size="sm" onClick={onManage}>检查设置</Button> : null;
  const rate = state.kind === 'rate';
  const lifted = call.deniedLimit != null && state.current > call.deniedLimit;
  const elapsed = rate && Date.now() >= (Math.floor(Date.parse(call.createdAt) / 60000) + 1) * 60000;
  const blocked = (rate && !lifted && !elapsed) || full(client, state, call.imageCount);
  const event = client.reliefHistory?.find(e => e.kind === state.kind && e.after === state.current
    && (e.action !== 'boost' || e.expiresAt === state.expiresAt)
    && Date.parse(e.at) >= Date.parse(call.createdAt) && ['boost', 'settings'].includes(e.action));
  const status = blocked ? '仍受限' : lifted && event ? '已放行' : lifted ? '上限已调高' : rate ? '该分钟已结束' : '额度已恢复';
  return <div className="mcp-limit-status">
    <span className={blocked ? 'mcp-limit-warn' : 'mcp-limit-ok'}>{status} · {label[state.kind]} {describe(state)}</span>
    {event && lifted && <small>{event.actorName}{event.voiceGrantId && ' 授权的设备'} · {local(event.at)}</small>}
    {state.expiresAt && <small>有效至 {local(state.expiresAt)}</small>}
    {(blocked || (rate && !lifted)) && <LimitAction state={state} client={client} onChanged={onChanged} source={call.id} />}
  </div>;
}
