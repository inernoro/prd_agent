/** 发布中心各处共用的零件：版本标记、健康条、发布单详情（分波、审批、实时输出、经过）、环境详情、待处理条。 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, ArrowUpRight, CalendarClock, Check, ChevronRight, CircleDot, Clock3, History, Pause, Play, RotateCcw, ShieldCheck, X, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { calmOpen, DialogHead, SHEET } from './dialogKit';
import { apiRequest } from '@/lib/api';
import { Chip, Led, type Tone } from '@/pages/release-center/shared';
import { ReleaseLogPanel, type ReleaseLogStep } from '@/pages/release-center/ReleaseLogPanel';
import { ReleaseRawLog } from '@/pages/release-center/ReleaseRawLog';
import { isReleaseTerminal, type ReleaseLogEntry } from '@/pages/release-center/types';
import {
  activityLabel, actorName, envName, HEALTH_LABEL, healthTone, ITEM_LABEL, itemTone, ORDER_LABEL, orderTone, relTime, shortSha, spanMs, TRIGGER_LABEL, versionName,
  type HubData, type HubEnvironment, type HubItem, type HubOrder, type ComposerIntent,
  attentionAction, attentionDetail, attentionSorted, attentionTitle, failing, findVersion, latestReleasable, orderNumber, stepTitle,
} from './hubModel';

export const PANEL = 'cds-surface-raised cds-hairline rounded-[0.875rem] border';

/** 版本：有版本号显示版本号，旁边是短哈希 */
export function VersionMark({ data, sha, subject = false, className = '' }: { data: HubData | null; sha?: string; subject?: boolean; className?: string }): JSX.Element {
  if (!sha) return <span className={`text-xs text-muted-foreground ${className}`}>还没发布过</span>;
  const v = findVersion(data, sha);
  return (
    <span className={`inline-flex min-w-0 items-baseline gap-1.5 ${className}`}>
      {v?.tag ? <span className="shrink-0 text-sm font-semibold">{v.tag}</span> : null}
      <span className="cds-ident shrink-0 text-[0.6875rem] text-muted-foreground">{shortSha(sha)}</span>
      {subject && v ? <span className="min-w-0 truncate text-xs text-muted-foreground">{v.subject}</span> : null}
    </span>
  );
}

/** 24 小时可用率，每小时一格。灰 = 没探测 */
export function HealthBars({ series, className = '' }: { series: Array<number | null>; className?: string }): JSX.Element {
  return (
    <span className={`inline-flex h-4 items-end gap-px ${className}`} aria-hidden>
      {series.map((v, i) => (
        <span key={i} className={`w-[3px] rounded-[1px] ${v === null ? 'h-1 bg-muted-foreground/25' : v >= 0.995 ? 'h-full bg-ok/70' : v >= 0.97 ? 'h-3/4 bg-warn' : 'h-1/2 bg-bad'}`} />
      ))}
    </span>
  );
}

export function HealthLine({ env, bars = true }: { env: HubEnvironment; bars?: boolean }): JSX.Element {
  const h = env.health;
  return (
    <span className="inline-flex min-w-0 items-center gap-2 text-xs" title={h.note}>
      <Led tone={healthTone(h.status)} />
      <span className={h.status === 'degraded' ? 'text-warn' : h.status === 'down' ? 'text-bad' : 'text-muted-foreground'}>{HEALTH_LABEL[h.status]}</span>
      {h.availability24h !== undefined ? <span className="cds-ident text-[0.6875rem] text-muted-foreground">{(h.availability24h * 100).toFixed(h.availability24h >= 0.9995 ? 0 : 2)}%</span> : null}
      {bars ? <HealthBars series={h.series} className="max-sm:hidden" /> : null}
    </span>
  );
}

export function ItemChip({ state }: { state: HubItem['state'] }): JSX.Element {
  return <Chip tone={itemTone(state)}>{state === 'running' ? <CircleDot className="h-3 w-3" /> : null}{ITEM_LABEL[state]}</Chip>;
}

export function OrderChip({ order }: { order: HubOrder }): JSX.Element {
  return <Chip tone={orderTone(order.status)}>{ORDER_LABEL[order.status]}</Chip>;
}

export function TriggerMark({ order }: { order: HubOrder }): JSX.Element {
  const icon = order.trigger === 'push' ? <Zap className="h-3 w-3" /> : order.trigger === 'schedule' ? <CalendarClock className="h-3 w-3" /> : order.trigger === 'rollback' ? <RotateCcw className="h-3 w-3" /> : order.trigger === 'promote' ? <ArrowUpRight className="h-3 w-3" /> : null;
  return <span className="inline-flex items-center gap-1 text-[0.6875rem] text-muted-foreground">{icon}{TRIGGER_LABEL[order.trigger]}</span>;
}

/** 一个环境当前在做的事（发布中 / 排队 / 等审批 / 计划），没有就显示上次结果 */
export function EnvStatus({ env }: { env: HubEnvironment }): JSX.Element {
  const a = env.activity;
  if (a && a.state !== 'scheduled') {
    const tone: Tone = a.state === 'running' ? 'warn' : a.state === 'awaiting-approval' ? 'warn' : 'muted';
    return (
      <span className="flex min-w-0 flex-col items-start gap-1">
        <Chip tone={tone}>{a.state === 'running' ? <CircleDot className="h-3 w-3" /> : a.state === 'awaiting-approval' ? <ShieldCheck className="h-3 w-3" /> : <Clock3 className="h-3 w-3" />}{activityLabel(a)}</Chip>
        {a.state === 'running' && a.progress ? (
          <span className="flex items-center gap-1.5">
            <span className="h-1 w-20 overflow-hidden rounded-full bg-[hsl(var(--surface-sunken))]"><span className="block h-full rounded-full bg-warn" style={{ width: `${Math.round((a.progress.done / a.progress.total) * 100)}%` }} /></span>
            <span className="truncate text-[0.6875rem] text-muted-foreground">{a.progress.label}</span>
          </span>
        ) : null}
      </span>
    );
  }
  if (failing(env)) return <span className="flex flex-col items-start gap-1"><Chip tone="bad"><AlertTriangle className="h-3 w-3" />上次失败</Chip>{a ? <span className="text-[0.6875rem] text-muted-foreground">计划 {relTime(a.scheduledAt)}</span> : null}</span>;
  if (a) return <Chip tone="muted"><CalendarClock className="h-3 w-3" />{activityLabel(a)}</Chip>;
  return <span className="text-xs text-muted-foreground">空闲</span>;
}

/* ── 实时 / 历史输出 ── */
interface RunPayload { run: { releaseId: string; status: string; targetId: string; commitSha: string; startedAt: string; finishedAt?: string; logs: ReleaseLogEntry[]; progress?: { steps: Array<{ id: string; title: string; state: ReleaseLogStep['state']; startedAt?: string; finishedAt?: string }> } } }

export function RunLog({ runId, title, compact = true, className = '' }: { runId: string; title: string; compact?: boolean; className?: string }): JSX.Element {
  const [payload, setPayload] = useState<RunPayload['run'] | null>(null);
  const [following, setFollowing] = useState(true);
  const [raw, setRaw] = useState(false);
  const [rawLogs, setRawLogs] = useState<ReleaseLogEntry[] | null>(null);
  const running = Boolean(payload && !isReleaseTerminal(payload.status));
  useEffect(() => {
    let alive = true; let timer = 0; let last = '';
    const tick = async () => {
      try {
        if (document.hidden) { timer = window.setTimeout(tick, 2000); return; }
        const res = await apiRequest<RunPayload>(`/api/releases/runs/${encodeURIComponent(runId)}`);
        if (!alive) return;
        /* 内容没变就不重渲染：输出面板很长，空转重画在慢机器上很费处理器 */
        const key = JSON.stringify(res.run);
        if (key !== last) { last = key; setPayload(res.run); }
        if (!isReleaseTerminal(res.run.status)) timer = window.setTimeout(tick, 2000);
      } catch { if (alive) timer = window.setTimeout(tick, 3000); }
    };
    void tick();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [runId]);
  useEffect(() => {
    if (!raw) return;
    void apiRequest<{ logs: ReleaseLogEntry[] }>(`/api/releases/runs/${encodeURIComponent(runId)}/logs`).then((r) => setRawLogs(r.logs)).catch(() => setRawLogs(payload?.logs ?? []));
  }, [raw, runId, payload?.logs]);
  const steps: ReleaseLogStep[] = useMemo(() => (payload?.progress?.steps ?? []).map((s) => ({ id: s.id, label: stepTitle(s.id, s.title), state: s.state, durationMs: spanMs(s.startedAt, s.finishedAt) })), [payload?.progress]);
  return (
    <div className={`flex min-h-0 flex-col ${className}`} data-run-log={runId} data-run-status={payload?.status ?? 'loading'}>
      <ReleaseLogPanel logs={payload?.logs ?? []} steps={steps} running={running} label={running ? '实时输出' : '执行过程'}
        following={following} onToggleFollow={() => setFollowing((v) => !v)} onOpenRaw={() => setRaw(true)}
        emptyText={payload ? '还没有输出' : '正在读取…'} compact={compact} />
      {raw ? <ReleaseRawLog title={`原文 · ${title}`} logs={rawLogs ?? payload?.logs ?? []} loading={!rawLogs} onClose={() => { setRaw(false); setRawLogs(null); }} /> : null}
    </div>
  );
}

/* ── 发布单详情 ── */
export interface OrderActions {
  approve: (order: HubOrder, envId: string) => void;
  reject: (order: HubOrder, envId: string) => void;
  cancel: (order: HubOrder, alsoRunning: boolean) => void;
  retry: (order: HubOrder, envId: string) => void;
  openRun: (runId: string) => void;
  openEnv: (envId: string) => void;
}

/** 手机上按钮要够手指按 */
const TOUCH = 'max-sm:h-[3.25rem] max-sm:px-4';

function WaveHeader({ wave, index, now, ended }: { wave: HubOrder['waves'][number]; index: number; now: number; ended: boolean }): JSX.Element {
  const label: Record<string, string> = { pending: '没开始', running: '进行中', observing: '观察中', done: '完成', failed: '失败', paused: '已暂停', cancelled: '已取消' };
  const left = wave.observeUntil ? Math.max(0, Math.ceil((Date.parse(wave.observeUntil) - now) / 60_000)) : 0;
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-2">
      <span className="min-w-0 truncate text-xs font-semibold">第 {index + 1} 波{wave.name && wave.name !== `第 ${index + 1} 波` ? ` · ${wave.name}` : ''}</span>
      <span className={`shrink-0 text-[0.6875rem] ${wave.state === 'failed' ? 'text-bad' : wave.state === 'observing' ? 'text-warn' : 'text-muted-foreground'}`}>
        {wave.state === 'observing' ? `观察中，还剩 ${left} 分钟` : label[wave.state]}{wave.observeMin && !ended && ['pending', 'running', 'done'].includes(wave.state) ? ` · 之后观察 ${wave.observeMin} 分钟` : ''}
      </span>
    </div>
  );
}

export function OrderDetail({ data, order, actions, busy, selectedEnvId, onSelectEnv, logClassName = 'h-[22rem]' }: {
  data: HubData; order: HubOrder; actions: OrderActions; busy: boolean;
  selectedEnvId?: string; onSelectEnv: (envId: string) => void; logClassName?: string;
}): JSX.Element {
  const now = Date.parse(data.now);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [alsoRunning, setAlsoRunning] = useState(false);
  /* 点了哪个按钮，那个按钮上就转圈（其余按钮只是变灰）：点完立刻有回应 */
  const [pending, setPending] = useState('');
  const doing = (key: string) => busy && pending === key;
  const Spin = <CircleDot className="animate-spin [animation-timing-function:steps(12,end)]" />;
  const items = order.waves.flatMap((w) => w.items);
  const focus = items.find((i) => i.envId === selectedEnvId && i.runId) ?? items.find((i) => i.state === 'running') ?? items.find((i) => i.state === 'failed') ?? [...items].reverse().find((i) => i.runId);
  const waiting = items.some((i) => ['queued', 'awaiting-approval', 'pending'].includes(i.state));
  const releasing = items.some((i) => i.state === 'running');
  const cancellable = ['running', 'awaiting-approval', 'scheduled'].includes(order.status) && (waiting || releasing);
  const stopAll = releasing && (alsoRunning || !waiting);
  return (
    <div className="flex min-w-0 flex-col gap-3" data-order-detail={order.id}>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <OrderChip order={order} />
            <span className="cds-ident text-xs text-muted-foreground">{order.number}</span>
            <VersionMark data={data} sha={order.commit} />
            <TriggerMark order={order} />
          </div>
          <p className="mt-1 min-w-0 break-words text-sm">{order.note || order.subject}</p>
          <p className="mt-0.5 text-[0.6875rem] text-muted-foreground">
            {actorName(order.createdBy)} · {order.scheduledAt && order.status === 'scheduled' ? `计划 ${relTime(order.scheduledAt, now)} 开始` : relTime(order.startedAt ?? order.createdAt, now)}
            {order.source && (orderNumber(data, order.source) || data.environments.some((e) => e.id === order.source)) ? ` · 来源 ${orderNumber(data, order.source) || envName(data, order.source)}` : ''}
          </p>
        </div>
        {cancellable ? (confirmCancel
          ? <span className="flex flex-wrap items-center gap-1.5 text-xs"><span className="text-muted-foreground">{order.status === 'scheduled' ? '取消这次计划？' : stopAll ? '正在发的会在当前这一步之后停下，目标机器可能停在半路。确定？' : '没开始的环境不再发，正在发的会发完。确定？'}</span>
              {releasing && waiting ? <label className="flex min-h-7 items-center gap-1.5 max-sm:min-h-11"><input type="checkbox" checked={alsoRunning} onChange={(e) => setAlsoRunning(e.target.checked)} data-action="cancel-running" />正在发的也停</label> : null}
              <Button variant="destructive" size="sm" disabled={busy} onClick={() => { setConfirmCancel(false); setPending('cancel'); actions.cancel(order, stopAll); }} data-action="confirm-cancel">{doing('cancel') ? Spin : null}确定</Button>
              <Button variant="ghost" size="sm" onClick={() => setConfirmCancel(false)}>算了</Button></span>
          : <Button variant="outline" size="sm" className="max-sm:h-[3.25rem]" disabled={busy} onClick={() => setConfirmCancel(true)} data-action="cancel-order"><Pause />{order.status === 'scheduled' ? '取消计划' : waiting ? '停下没开始的' : '停下'}</Button>) : null}
      </div>

      {order.haltedReason ? <p role="status" className="rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-xs text-warn" data-halted>{order.haltedReason}</p> : null}

      <ol className="grid min-w-0 gap-3 lg:grid-flow-col lg:auto-cols-fr max-sm:gap-4" aria-label="分波">
        {order.waves.map((wave, wi) => (
          /* 一波 = 一行小标题 + 一张细线分隔的环境表；不再一波一个框、框里每个环境再一个框 */
          <li key={wi} className="min-w-0" data-wave-state={wave.state}>
            <WaveHeader wave={wave} index={wi} now={now} ended={['success', 'failed', 'partial', 'cancelled'].includes(order.status)} />
            <ul className={`mt-1.5 flex flex-col divide-y divide-[hsl(var(--hairline))] overflow-hidden rounded-lg border ${wave.state === 'running' || wave.state === 'observing' ? 'border-warn/50' : wave.state === 'failed' ? 'border-bad/40' : 'border-[hsl(var(--hairline))]'}`}>
              {wave.items.map((item) => {
                const env = data.environments.find((e) => e.id === item.envId);
                const selected = focus?.envId === item.envId;
                const pendingApproval = item.approval && !item.approval.approvedAt && !item.approval.rejectedAt && ['queued', 'awaiting-approval'].includes(item.state);
                return (
                  <li key={item.envId} data-order-item={item.envId} data-state={item.state} data-approval-state={item.approval ? (item.approval.rejectedAt ? 'rejected' : item.approval.approvedAt ? 'approved' : 'pending') : undefined}
                    className={`min-w-0 px-3 py-2 max-sm:px-3.5 max-sm:py-3 ${selected ? 'bg-primary/[0.06]' : ''}`}>
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <button type="button" className="min-w-0 truncate text-left text-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 rounded-sm" onClick={() => (item.runId ? onSelectEnv(item.envId) : env ? actions.openEnv(item.envId) : undefined)}>
                        {env?.name ?? item.name}
                      </button>
                      <ItemChip state={pendingApproval && item.state === 'queued' ? 'queued' : item.state} />
                    </div>
                    {item.progress ? <p className="mt-0.5 truncate text-[0.6875rem] text-muted-foreground">{item.progress.done}/{item.progress.total} · {item.progress.label}</p> : null}
                    {item.finishedAt ? <p className="mt-0.5 text-[0.6875rem] text-muted-foreground">{relTime(item.finishedAt, now)}</p> : null}
                    {item.approval?.approvedAt ? <p className="mt-0.5 text-[0.6875rem] text-ok">{actorName(item.approval.by)} 已批准</p> : null}
                    {item.approval?.rejectedAt ? <p className="mt-0.5 break-words text-[0.6875rem] text-bad">被驳回：{item.approval.reason}</p> : null}
                    {pendingApproval ? (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5" data-approval={item.envId}>
                        <span className="w-full text-[0.6875rem] text-warn">{item.approval!.applicant ? '你发起的，要另一位成员来批' : `${env?.approval?.note ?? '需要另一位成员批准'}${item.state === 'queued' ? '，可以提前批' : ''}`}</span>
                        {item.approval!.mayReview ? <>
                        <Button size="sm" className={TOUCH} disabled={busy} onClick={() => { setPending(`approve:${item.envId}`); actions.approve(order, item.envId); }} data-action="approve">{doing(`approve:${item.envId}`) ? <>{Spin}正在批准</> : <><Check />批准</>}</Button>
                        <Button size="sm" variant="ghost" className={TOUCH} disabled={busy} onClick={() => actions.reject(order, item.envId)} data-action="reject"><X />驳回</Button>
                        </> : <Button asChild size="sm" variant="ghost" className={TOUCH}><Link to={`/release-center/approval/${encodeURIComponent(item.approval!.id)}`} data-action="open-approval">{item.approval!.applicant ? '打开审批页，把链接发给同事' : '看审批单'}</Link></Button>}
                      </div>
                    ) : null}
                    {item.error && !item.runId && !item.approval?.rejectedAt ? <p className="mt-0.5 break-words text-[0.6875rem] text-bad" data-item-error>{item.error}</p> : null}
                    {item.state === 'failed' || item.state === 'rejected' ? (
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        <Button size="sm" variant="outline" className={TOUCH} disabled={busy} onClick={() => { setPending(`retry:${item.envId}`); actions.retry(order, item.envId); }} data-action="retry-item">{doing(`retry:${item.envId}`) ? Spin : <RotateCcw />}重发</Button>
                        {item.runId ? <Button size="sm" variant="ghost" className={TOUCH} onClick={() => actions.openRun(item.runId!)}>诊断</Button> : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ol>

      {focus?.runId ? (
        <section aria-label="执行过程" className="min-w-0">
          <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold">{envName(data, focus.envId)} 的输出</span>
            <button type="button" className="inline-flex min-h-7 items-center gap-1 rounded-md px-2 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60" onClick={() => actions.openRun(focus.runId!)}>打开完整记录<ChevronRight className="h-3.5 w-3.5" /></button>
          </div>
          <RunLog key={focus.runId} runId={focus.runId} title={`${versionName(data, order.commit)} → ${envName(data, focus.envId)}`} className={logClassName} />
        </section>
      ) : order.status === 'scheduled' ? <p className="rounded-md border border-dashed border-[hsl(var(--hairline-strong))] px-3 py-4 text-center text-xs text-muted-foreground">计划在 {relTime(order.scheduledAt, now)} 开始，到点前可以取消。</p> : null}

      <section aria-label="经过" className="min-w-0">
        <h3 className="mb-1.5 text-xs font-semibold">经过</h3>
        <ol className="flex flex-col gap-1 border-l border-[hsl(var(--hairline))] pl-3">
          {order.events.map((e, i) => (
            <li key={i} className="relative min-w-0 text-xs">
              <span className={`absolute -left-[1.14rem] top-1.5 h-1.5 w-1.5 rounded-full ${e.tone === 'ok' ? 'bg-ok' : e.tone === 'bad' ? 'bg-bad' : e.tone === 'warn' ? 'bg-warn' : 'bg-muted-foreground/50'}`} />
              <span className="cds-ident mr-2 text-[0.6875rem] text-muted-foreground">{relTime(e.at, now)}</span>
              <span className="break-words">{e.text}</span>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

/** 从环境、版本跳到发布单时用的浮层（发布单视图里直接在右栏显示） */
export function OrderDialog({ data, order, actions, busy, onClose }: { data: HubData; order: HubOrder; actions: OrderActions; busy: boolean; onClose: () => void }): JSX.Element {
  const [envId, setEnvId] = useState<string>();
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent frame aria-describedby={undefined} onOpenAutoFocus={calmOpen} className={`${SHEET} cds-surface-raised cds-hairline outline-none max-w-5xl`} style={{ width: 'calc(100% - 1rem)', height: 'round(down, min(88dvh, 56rem), 1px)' }}>
        <DialogHead title={`发布单 ${order.number}`} />
        <DialogBody className="scroll-py-3 px-4 py-4 sm:px-5"><OrderDetail data={data} order={order} actions={actions} busy={busy} selectedEnvId={envId} onSelectEnv={setEnvId} logClassName="h-[20rem]" /></DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/* ── 环境详情 ── */
export function EnvSheet({ data, env, busy, onClose, onCompose, onOpenOrder, onOpenRun, onRollback, onEdit, onToggleRule, onRecheckIndex }: {
  data: HubData; env: HubEnvironment; busy: boolean; onClose: () => void;
  onCompose: (intent: ComposerIntent) => void; onOpenOrder: (orderId: string) => void; onOpenRun: (runId: string) => void;
  onRollback: (env: HubEnvironment, commit: string) => void; onEdit: (env: HubEnvironment) => void; onToggleRule: (ruleId: string, enabled: boolean) => void; onRecheckIndex: (env: HubEnvironment) => void;
}): JSX.Element {
  const now = Date.parse(data.now);
  const latest = latestReleasable(data);
  const isDown = env.behind === 0;
  const seen = new Set<string>();
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent frame aria-describedby={undefined} onOpenAutoFocus={calmOpen} className={`${SHEET} cds-surface-raised cds-hairline outline-none max-w-3xl`} style={{ width: 'calc(100% - 1rem)', height: 'round(down, min(88dvh, 54rem), 1px)' }}>
        <div className="flex shrink-0 flex-col gap-1.5 border-b border-[hsl(var(--hairline))] py-4 pl-5 pr-14" data-env-sheet={env.id}>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <DialogTitle className="text-lg font-semibold leading-6">{env.name}</DialogTitle>
            <Chip tone="muted">{env.group === 'internal' ? '内部' : '客户'}</Chip>
            <HealthLine env={env} bars={false} />
          </div>
          <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
            线上 <VersionMark data={data} sha={env.commit} subject />
            {env.releasedAt ? <span><span className="max-sm:hidden">· </span>{actorName(env.releasedBy)} {relTime(env.releasedAt, now)}</span> : null}
          </p>
        </div>
        <DialogBody className="flex flex-col gap-4 px-3 py-3 sm:px-5 sm:py-4">
          {env.activity && env.activity.state !== 'scheduled' ? (
            <section className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="flex items-center gap-2"><EnvStatus env={env} /><span>正在发 <VersionMark data={data} sha={env.activity.commit} /></span></span>
                <Button size="sm" className={TOUCH} variant="ghost" onClick={() => onOpenOrder(env.activity!.orderId)}>发布单 #{env.activity.number}<ChevronRight /></Button>
              </div>
              {env.activity.runId ? <RunLog runId={env.activity.runId} title={`${versionName(data, env.activity.commit)} → ${env.name}`} className="h-[18rem]" /> : null}
            </section>
          ) : null}

          {env.lastFailure && env.lastFailure.commit !== env.commit ? (
            <section className="rounded-lg border border-l-4 border-[hsl(var(--hairline))] border-l-bad bg-[hsl(var(--surface-raised))] p-3 text-xs" data-diagnosis={env.id} data-index-fixed={env.lastFailure.recheck?.ok ? 'yes' : 'no'}>
              <p className="font-semibold text-bad">上次升级到 {versionName(data, env.lastFailure.commit)} 失败 · {relTime(env.lastFailure.at, now)}</p>
              <p className="mt-1 break-words">{env.lastFailure.reason}</p>
              {env.lastFailure.blocks.length ? <ul className="mt-1.5 flex flex-col gap-0.5">{env.lastFailure.blocks.map((c) => <li key={c} className="cds-ident break-all text-[0.6875rem] text-muted-foreground">{c}</li>)}</ul> : null}
              <p className="mt-1.5 text-muted-foreground">{env.lastFailure.recheck ? `${actorName(env.lastFailure.recheck.by)} ${relTime(env.lastFailure.recheck.at, now)}重新检查过：${env.lastFailure.recheck.message}`
                : env.lastFailure.suggestion ?? (env.lastFailure.blocks.length ? '先按上面列的逐条处理，再点「重新检查」。没处理完之前，发到这里多半会在同一步被拦住。' : '先看那次的输出找到原因，处理完点「重新检查」。')}</p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                <Button size="sm" className={TOUCH} variant="outline" onClick={() => onOpenRun(env.lastFailure!.runId)}>看那次的输出</Button>
                {!env.lastFailure.recheck?.ok ? <Button size="sm" className={TOUCH} variant="outline" disabled={busy} onClick={() => onRecheckIndex(env)} data-action="recheck-index">处理好了，重新检查</Button> : null}
                {env.lastFailure.recheck?.ok ? <Button size="sm" className={TOUCH} disabled={busy} onClick={() => onCompose({ commit: env.lastFailure!.commit, envIds: [env.id], trigger: 'retry', note: `${env.name} 处理完上次的失败后重发` })}>重发 {versionName(data, env.lastFailure.commit)}</Button> : null}
              </div>
            </section>
          ) : null}

          <div className="flex flex-wrap gap-2">
            <Button size="sm" className={TOUCH} variant={env.lastFailure && env.lastFailure.commit !== env.commit ? 'outline' : 'default'} disabled={busy} onClick={() => onCompose({ envIds: [env.id] })} data-action="compose-env"><Play />发布到这里</Button>
            {latest && env.commit !== latest.sha && !isDown ? <Button size="sm" className={TOUCH} variant="outline" disabled={busy} onClick={() => onCompose({ commit: latest.sha, envIds: [env.id] })}>升到最新 {versionName(data, latest.sha)}</Button> : null}
            <Button size="sm" className={TOUCH} variant="ghost" onClick={() => onEdit(env)}>修改配置</Button>
          </div>

          <section>
            <h3 className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold"><History className="h-3.5 w-3.5" />版本轨迹</h3>
            <ol className="flex flex-col divide-y divide-[hsl(var(--hairline)/0.6)] rounded-lg border border-[hsl(var(--hairline))]">
              {env.trail.map((t, i) => {
                const isLive = t.status === 'success' && t.commit === env.commit && !seen.has('live');
                if (isLive) seen.add('live');
                const canRollback = t.status === 'success' && t.commit !== env.commit && !seen.has(t.commit);
                if (t.status === 'success') seen.add(t.commit);
                return (
                  <li key={`${t.runId}-${i}`} className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-2" data-trail={t.runId || 'baseline'}>
                    <span className="flex min-w-0 flex-wrap items-center gap-2">
                      {isLive ? <Chip tone="live">线上</Chip> : <Chip tone={t.status === 'success' ? 'muted' : 'bad'}>{t.status === 'success' ? '曾上线' : '失败'}</Chip>}
                      <VersionMark data={data} sha={t.commit} />
                      <span className="text-[0.6875rem] text-muted-foreground">{actorName(t.by)} · {relTime(t.at, now)}{t.number ? ` · #${t.number}` : ''}{t.trigger === 'rollback' ? ' · 回滚' : ''}</span>
                    </span>
                    <span className="flex gap-1">
                      {t.runId ? <Button size="sm" className={TOUCH} variant="ghost" onClick={() => onOpenRun(t.runId)}>记录</Button> : null}
                      {canRollback ? <Button size="sm" className={TOUCH} variant="outline" disabled={busy} onClick={() => onRollback(env, t.commit)} data-action="rollback-to">回到这版</Button> : null}
                    </span>
                  </li>
                );
              })}
            </ol>
          </section>

          <section className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-lg border border-[hsl(var(--hairline))] p-3 text-xs">
              <h3 className="mb-2 font-semibold">健康</h3>
              <HealthLine env={env} />
              <p className="mt-1.5 text-muted-foreground">{env.health.note ?? (env.health.p95Ms !== undefined ? `95% 的请求在 ${env.health.p95Ms} ms 内返回` : env.url ? '还没有足够的探测数据' : '没配健康检查地址，不知道它好不好')}</p>
              <HealthBars series={env.health.series} className="mt-2 !h-6" />
              <p className="mt-1 flex justify-between text-[0.6875rem] text-muted-foreground"><span>24 小时前</span><span>现在</span></p>
              {env.health.checkedAt ? <p className="mt-1 text-[0.6875rem] text-muted-foreground">{relTime(env.health.checkedAt, now)}探测过</p> : null}
            </div>
            <div className="rounded-lg border border-[hsl(var(--hairline))] p-3 text-xs">
              <h3 className="mb-2 font-semibold">自动发布</h3>
              {env.rule ? (
                <div className="flex flex-col gap-2">
                  <p className="flex items-start gap-1.5">{env.rule.kind === 'push' ? <Zap className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <CalendarClock className="mt-0.5 h-3.5 w-3.5 shrink-0" />}<span className="break-words">{env.rule.text}{env.rule.enabled && env.rule.nextAt ? `，下次 ${relTime(env.rule.nextAt, now)}` : ''}</span></p>
                  {env.rule.note ? <p className="break-words text-warn">{env.rule.note}</p> : null}
                  <span className="flex items-center gap-2"><Chip tone={env.rule.enabled ? 'ok' : 'muted'}>{env.rule.enabled ? '启用中' : '已暂停'}</Chip>
                    <Button size="sm" className={TOUCH} variant="outline" disabled={busy} onClick={() => onToggleRule(env.rule!.id, !env.rule!.enabled)} data-action="toggle-rule">{env.rule.enabled ? '暂停' : '启用'}</Button></span>
                </div>
              ) : <p className="text-muted-foreground">没有自动发布，只在发布单里发。</p>}
              <h3 className="mb-1 mt-3 font-semibold">审批</h3>
              <p className="text-muted-foreground">{env.approval ? `${env.approval.approver}：${env.approval.note}` : '不需要审批'}</p>
            </div>
          </section>

          <section className="rounded-lg border border-[hsl(var(--hairline))] p-3 text-xs">
            <h3 className="mb-2 font-semibold">连接与脚本</h3>
            <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
              <dt className="text-muted-foreground">主机</dt><dd className="cds-ident break-all">{env.user ? `${env.user}@` : ''}{env.host || '不通过 SSH 发布'}{env.host && env.port !== 22 ? `:${env.port}` : ''}</dd>
              <dt className="text-muted-foreground">目录</dt><dd className="cds-ident break-all">{env.appPath || '没填'}</dd>
              <dt className="text-muted-foreground">发布脚本</dt><dd className="cds-ident break-all">{env.script || '没填'}</dd>
              <dt className="text-muted-foreground">健康检查</dt><dd className="cds-ident break-all">{env.url ?? '没配（发完无法自动确认）'}</dd>
            </dl>
          </section>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/** 待处理：审批、失败、健康异常 */
export function AttentionStrip({ data, onAct }: { data: HubData; onAct: (a: HubData['attention'][number]) => void }): JSX.Element | null {
  /* 手机上先收成一行「N 件事要你看」，点开再展开：三条横条会把发布列表挤下去一大截 */
  const [open, setOpen] = useState(false);
  if (!data.attention.length) return null;
  const bad = data.attention.filter((a) => a.tone === 'bad').length;
  return (
    <section aria-label="需要处理" className="flex min-w-0 flex-col gap-1.5 sm:flex-row sm:flex-wrap" data-attention>
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} data-attention-toggle
        className="flex min-h-[3.25rem] items-center gap-2 rounded-lg border border-warn/30 bg-warn-soft/50 px-3 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 sm:hidden">
        <AlertTriangle className={`h-4 w-4 shrink-0 ${bad ? 'text-bad' : 'text-warn'}`} />
        <span className="min-w-0 flex-1">{data.attention.length} 件事要你看{bad ? `（${bad} 个失败）` : ''}</span>
        <ChevronRight className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`} />
      </button>
      {attentionSorted(data).map((a) => (
        <button key={a.id} type="button" onClick={() => onAct(a)} data-attention-item={a.action.kind} title={a.detail}
          className={`${open ? 'flex' : 'hidden sm:flex'} min-h-9 min-w-0 items-center gap-2 rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] px-3 py-1.5 text-left text-xs outline-none hover:bg-[hsl(var(--surface-sunken))] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 max-sm:min-h-[3.25rem] sm:max-w-[26rem]`}>
          {a.action.kind === 'approve' ? <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-warn" /> : <AlertTriangle className={`h-3.5 w-3.5 shrink-0 ${a.tone === 'bad' ? 'text-bad' : 'text-warn'}`} />}
          {/* 先一句话说是谁、什么事；细节在第二段、放不下就省略（悬停看全文） */}
          <span className="min-w-0 truncate"><span className="font-medium">{attentionTitle(data, a)}</span><span className="text-muted-foreground max-sm:hidden"> · {attentionDetail(a)}</span></span>
          <span className="ml-auto flex shrink-0 items-center gap-0.5 pl-1 text-muted-foreground">{attentionAction(a)}<ChevronRight className="h-3.5 w-3.5" aria-hidden /></span>
        </button>
      ))}
    </section>
  );
}
