import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, ChevronDown, ChevronLeft, ChevronRight, ExternalLink, Plus, Send, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownDivider, DropdownItem, DropdownMenu } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import {
  ideaGateLabels, ideaGateOfPhase, ideaPhaseLabels,
  type IdeaCheckItem, type IdeaCheckReport, type IdeaDetail, type IdeaPhase,
} from '../../../../src/shared/idea-flow';
import type { IdeaAction } from './IdeaActionDialog';
import { IdeaHero, type IdeaRun } from './IdeaHero';
import { budgetAction, directiveAction, recommendedDirective, waiveAction, withdrawAction } from './idea-actions';
import {
  dateLabel, ideaBlocker, ideaError, isGovernorOf, newRequestId, sendIdeaCommand, type IdeaInput, type IdeaViewer,
} from './ideas-ui';

export type IdeaToast = { text: string; undo?: () => void };

const track: IdeaPhase[] = ['start', 'iterate', 'launch', 'live'];

function boardHref(projectId: string, boardId: string, frame?: string): string {
  return `/design?${new URLSearchParams({ project: projectId, board: boardId, ...(frame ? { frame } : {}) }).toString()}`;
}

/** 本期最新的一份检查：服务端复查和本地上报谁新用谁；刚过门时上一期的报告不算这一期的。 */
function latestReport(detail: IdeaDetail): IdeaCheckReport | undefined {
  const phase = detail.idea.phase === 'paused' ? detail.idea.pausedFrom : detail.idea.phase;
  const rows = [detail.idea.lastReport, ...detail.idea.gates.map(gate => gate.check)]
    .filter((row): row is IdeaCheckReport => Boolean(row) && row!.phase === phase);
  return rows.sort((a, b) => b.at.localeCompare(a.at))[0];
}

function PhaseTrack({ phase, pausedFrom }: { phase: IdeaPhase; pausedFrom?: IdeaPhase }): JSX.Element {
  const current = track.indexOf(phase === 'paused' ? pausedFrom ?? 'start' : phase);
  return <ol className="mt-7 flex items-center" aria-label="阶段进度">
    {track.map((step, index) => {
      const done = index < current, now = index === current;
      const gate = ideaGateOfPhase[step];
      return <Fragment key={step}>
        <li aria-current={now ? 'step' : undefined} className={cn('flex items-center gap-1.5 text-[0.8125rem]',
          done ? 'text-ok' : now ? 'font-semibold text-foreground' : 'text-muted-foreground', !now ? 'max-md:text-[0]' : null)}>
          <span className={cn('inline-flex size-[1.375rem] shrink-0 items-center justify-center rounded-full border-[0.09375rem] text-[0.6875rem]',
            done ? 'border-ok bg-ok-soft' : now ? 'border-primary bg-primary text-primary-foreground' : 'border-border')}>
            {done ? <Check className="size-3" /> : index + 1}</span>
          {ideaPhaseLabels[step]}{now && phase === 'paused' ? '（暂停）' : ''}
        </li>
        {gate ? <li aria-label={ideaGateLabels[gate]} className={cn('relative mx-2.5 h-[0.09375rem] min-w-8 flex-1', done ? 'bg-ok' : 'bg-border')}>
          <span className="absolute -top-5 left-1/2 hidden -translate-x-1/2 whitespace-nowrap text-[0.6875rem] text-muted-foreground md:block">{ideaGateLabels[gate]}</span>
        </li> : null}
      </Fragment>;
    })}
  </ol>;
}

function Checklist({ detail, viewer, onAction }: { detail: IdeaDetail; viewer: IdeaViewer; onAction: (action: IdeaAction) => void }): JSX.Element | null {
  const { idea, summary } = detail;
  const [open, setOpen] = useState(false);
  const gate = ideaGateOfPhase[idea.phase];
  if (!gate) return null;
  const report = latestReport(detail);
  const waived = new Set(idea.waivers.filter(row => row.gate === gate).map(row => row.item));
  const items = report?.items.filter(item => item.status !== 'skip') ?? [];
  const fails = items.filter(item => (item.status === 'fail' || item.status === 'pending') && !waived.has(item.id));
  const oks = items.filter(item => !fails.includes(item));
  const total = items.length, done = oks.length;
  const governor = isGovernorOf(summary, viewer);
  const picking = ideaBlocker(summary, viewer).key === 'pick';
  const sponsor = summary.sponsor?.label || '发起人';
  const og = summary.openGate;
  const steps: Array<[string, 'ok' | 'now' | '']> = [
    ['机器检查', total && !fails.length ? 'ok' : 'now'],
    [`${sponsor}确认`, og?.confirmation ? 'ok' : og ? 'now' : ''],
    [gate === 'iterate' ? '研发审查' : '流程负责人审查', og?.confirmation ? 'now' : ''],
  ];
  const ratio = total ? Math.round(done / total * 100) : 0;
  const full = total > 0 && !fails.length;
  const failRow = (item: IdeaCheckItem) => {
    const direction = picking && /方向/.test(item.title);
    return <li key={item.id} className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-2.5 border-t border-border/70 px-5 py-2.5">
      <span className={cn('mt-0.5 flex size-[1.125rem] items-center justify-center rounded-full', direction ? 'border-[0.09375rem] border-primary' : 'bg-bad-soft text-bad')}>
        {direction ? null : <X className="size-3" />}</span>
      <span className="min-w-0"><span className="block text-sm text-foreground">{item.title}</span>
        {direction ? <span className="block text-xs text-muted-foreground">在上面选</span> : item.detail ? <span className="block break-words text-xs text-muted-foreground">{item.detail}</span> : null}</span>
      <span className="flex items-center gap-1 text-xs text-muted-foreground">{direction ? sponsor : 'Codex'}
        {governor && gate !== 'launch' && !direction ? <Button size="sm" variant="ghost" className="h-6 px-2" onClick={() => onAction(waiveAction(idea.id, gate, item))}>豁免</Button> : null}</span>
    </li>;
  };
  return <section className="overflow-hidden rounded-2xl border border-border bg-card" aria-label={`${ideaGateLabels[gate]}检查`}>
    <div className="flex items-center gap-3.5 px-5 py-4">
      <span className="flex size-10 shrink-0 items-center justify-center rounded-full" style={{ background: full ? 'hsl(var(--ok))' : `conic-gradient(hsl(var(--primary)) ${ratio}%, hsl(var(--muted)) 0)` }}>
        <span className="flex size-[1.9375rem] items-center justify-center rounded-full bg-card text-[0.6875rem] text-foreground">{full ? <Check className="size-4 text-ok" /> : total ? `${done}/${total}` : '—'}</span>
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-semibold text-foreground">{ideaGateLabels[gate]}</p>
        <p className="text-xs text-muted-foreground">{!total ? (gate === 'launch' ? '上线门由研发按清单人工验收' : '还没有检查结果，Codex 推送后自动检查') : full ? '机器检查全过' : `还差 ${fails.length} 项 · 每次推送自动重查`}</p>
      </div>
    </div>
    <ul>{fails.map(failRow)}
      {oks.length ? open ? <>
        {oks.map(item => <li key={item.id} className="grid grid-cols-[1.25rem_minmax(0,1fr)] items-start gap-2.5 border-t border-border/70 px-5 py-2.5">
          <span className="mt-0.5 flex size-[1.125rem] items-center justify-center rounded-full bg-ok-soft text-ok"><Check className="size-3" /></span>
          <span className="text-sm text-foreground">{item.title}{waived.has(item.id) ? <span className="ml-2 text-xs text-muted-foreground">已豁免</span> : null}
            {/方向/.test(item.title) && idea.direction ? <span className="block text-xs text-muted-foreground">方向 {idea.direction.code}：{idea.direction.note}</span> : null}</span>
        </li>)}
        <li><button type="button" onClick={() => setOpen(false)} className="flex w-full items-center gap-2 border-t border-border/70 px-5 py-2.5 text-[0.8125rem] text-muted-foreground hover:text-foreground"><ChevronDown className="size-3.5 rotate-180" />收起</button></li>
      </> : <li><button type="button" onClick={() => setOpen(true)} className="flex w-full items-center gap-2 border-t border-border/70 px-5 py-2.5 text-left text-[0.8125rem] text-muted-foreground hover:text-foreground">
        <span className="flex size-[1.125rem] items-center justify-center rounded-full bg-ok-soft text-ok"><Check className="size-3" /></span>已过 {oks.length} 项<span className="flex-1" /><ChevronRight className="size-3.5" /></button></li> : null}
    </ul>
    <div className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/45 px-5 py-3 text-xs text-muted-foreground">
      {steps.map(([label, state], index) => <Fragment key={label}>
        {index ? <span className="h-px w-4 bg-border" aria-hidden="true" /> : null}
        <span className={cn('inline-flex items-center gap-1', state === 'ok' ? 'text-ok' : state === 'now' ? 'font-semibold text-primary' : null)}>{state === 'ok' ? <Check className="size-3" /> : null}{label}</span>
      </Fragment>)}
    </div>
  </section>;
}

/** 过程：每轮得分和原型页面，收在一张卡里切换，默认看得分。 */
function ProcessCard({ detail }: { detail: IdeaDetail }): JSX.Element {
  const { idea, summary, board } = detail;
  const [tab, setTab] = useState<'score' | 'pages'>('score');
  const pages = (idea.drafts ?? []).filter(row => row.phase === 'iterate');
  const frameIds = new Set(board?.frames.map(row => row.id) ?? []);
  const limit = Math.max(summary.budget?.unit === 'round' ? summary.budget.limit : idea.rounds.length, idea.rounds.length);
  const flatFrom = summary.status === 'stalled' ? Math.max(0, idea.rounds.length - idea.budget.stallRounds) : Infinity;
  return <section className="overflow-hidden rounded-2xl border border-border bg-card">
    <div role="tablist" className="flex gap-4 border-b border-border px-5">
      {([['score', '每轮得分'], ['pages', `原型页面 ${pages.length}`]] as const).map(([key, label]) => <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}
        className={cn('-mb-px border-b-2 py-3 text-[0.8125rem]', tab === key ? 'border-foreground font-semibold text-foreground' : 'border-transparent text-muted-foreground')}>{label}</button>)}
    </div>
    <div className="p-5">
      {tab === 'score' ? idea.rounds.length ? <>
        <div className="flex h-28 items-end gap-1 md:gap-2" role="img" aria-label="每轮得分">
          {Array.from({ length: limit }, (_, index) => idea.rounds[index]).map((row, index) => <div key={index} className="flex h-full flex-1 flex-col items-center justify-end gap-1 text-[0.625rem] text-muted-foreground md:text-[0.6875rem]">
            <span className="font-semibold text-foreground">{row ? row.passed : ' '}</span>
            <span className="flex h-[4.5rem] w-full items-end">
              {row ? <i className={cn('block w-full rounded-t', index === idea.rounds.length - 1 ? 'bg-primary' : index >= flatFrom ? 'bg-warn/70' : 'bg-foreground/25')}
                style={{ height: `${Math.max(4, Math.round(row.total ? row.passed / row.total * 100 : 0))}%` }} />
                : <i className="block h-full w-full rounded-t border border-b-0 border-dashed border-border" />}
            </span>{index + 1}
          </div>)}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">满分 {idea.rounds.at(-1)?.total} · 虚线是还剩的轮次</p>
      </> : <p className="text-[0.8125rem] text-muted-foreground">还没有第 1 轮。Codex 下次推送后，CDS 打完分这里出第一根柱子。</p>
        : pages.length ? <ul className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
          {pages.map(row => <li key={row.code}>
            <Link to={idea.board ? boardHref(idea.projectId, idea.board.id, row.code) : '#'} className="flex h-full flex-col overflow-hidden rounded-xl border border-border hover:border-primary/50">
              <span className="flex h-16 items-center justify-center bg-muted font-mono text-sm text-muted-foreground">{row.code}</span>
              <span className="flex items-center gap-1.5 px-3 py-2 text-[0.8125rem]">
                <span className="min-w-0 flex-1 truncate text-foreground">{row.title}</span>
                {board && !frameIds.has(row.frameId) ? <span className="rounded-full bg-bad-soft px-1.5 text-[0.6875rem] text-bad">已删除</span> : null}
              </span>
            </Link>
          </li>)}
        </ul> : <p className="text-[0.8125rem] text-muted-foreground">还没有页面。Codex 按选定方向做出第一页，推到画板后出现在这里。</p>}
    </div>
  </section>;
}

function Feed({ detail, viewer, onAction }: { detail: IdeaDetail; viewer: IdeaViewer; onAction: (action: IdeaAction) => void }): JSX.Element {
  const { idea, summary } = detail;
  const [all, setAll] = useState(false);
  const governor = isGovernorOf(summary, viewer);
  const latest = idea.events.at(-1)?.at;
  const rows = [
    ...summary.pendingDirectives.map(row => ({ key: row.id, hot: true, text: `待执行 · ${row.type}：${row.text}`, meta: `${dateLabel(row.issuedAt)} · ${row.issuedBy.label}`,
      action: governor ? () => onAction(withdrawAction(idea.id, row.id, row.text)) : undefined })),
    ...[...idea.events].reverse().map((row, index) => ({ key: `${row.at}-${index}`, hot: row.at === latest && index === 0, text: row.text, meta: `${dateLabel(row.at)} · ${row.actor.label}`, action: undefined })),
  ];
  const shown = all ? rows : rows.slice(0, 5);
  return <section className="rounded-2xl border border-border bg-card p-5" aria-label="记录">
    <h2 className="mb-3 text-[0.8125rem] font-semibold text-foreground">记录</h2>
    <ol className="grid gap-3.5">{shown.map(row => <li key={row.key} className="grid grid-cols-[0.5rem_1fr] gap-2.5 text-[0.8125rem]">
      <span className={cn('mt-[0.4375rem] size-[0.4375rem] rounded-full', row.hot ? 'bg-primary' : 'bg-border')} />
      <div className="min-w-0"><p className="break-words text-foreground">{row.text}</p>
        <p className="flex items-center gap-2 text-xs text-muted-foreground">{row.meta}
          {row.action ? <button type="button" className="text-primary hover:underline" onClick={row.action}>撤回</button> : null}</p></div>
    </li>)}</ol>
    {rows.length > 5 ? <Button variant="link" size="sm" className="mt-2 h-auto px-0" onClick={() => setAll(v => !v)}>{all ? '收起' : `全部 ${rows.length} 条`}</Button> : null}
  </section>;
}

/** 结尾那一屏：把整段路程收成一页。 */
function EndView({ detail, onBack, onNew }: { detail: IdeaDetail; onBack: () => void; onNew: () => void }): JSX.Element {
  const { idea } = detail;
  const passed = idea.gates.filter(row => row.status === 'passed' && row.review);
  const liveAt = passed.at(-1)?.review?.at ?? idea.updatedAt;
  const days = Math.max(1, Math.ceil((Date.parse(liveAt) - Date.parse(idea.createdAt)) / 86_400_000));
  const crew = [...new Set([idea.sponsor?.label, ...passed.map(row => row.review!.by.label)].filter((row): row is string => Boolean(row)))];
  return <div className="mx-auto w-full max-w-3xl pb-10">
    <Button size="icon" variant="ghost" className="md:hidden" aria-label="返回想法列表" onClick={onBack}><ChevronLeft /></Button>
    <div className="mt-6 text-center md:mt-10" data-idea-end="">
      <span className="mx-auto flex size-16 animate-in zoom-in-50 items-center justify-center rounded-full bg-ok text-card duration-300"><Check className="size-8" /></span>
      <h1 className="mt-4 text-2xl font-semibold text-foreground">{idea.name}已上线</h1>
      <p className="mt-1 text-sm text-muted-foreground">{dateLabel(liveAt).slice(0, 5)} 上线 · 从一句话到上线用了 {days} 天</p>
      {passed.length ? <ol className="my-8 grid gap-4 text-left md:grid-cols-3 md:gap-0">
        {passed.map(row => <li key={`${row.gate}-${row.review!.at}`} className="border-l-2 border-ok px-4">
          <b className="block text-sm font-semibold text-foreground">{ideaGateLabels[row.gate]} · {dateLabel(row.review!.at).slice(0, 5)}</b>
          <span className="text-xs text-muted-foreground">{row.review!.note}{row.review!.estimate ? ` · 估算 ${row.review!.estimate}` : ''}</span>
        </li>)}
      </ol> : <div className="my-8" />}
      <div className="flex flex-wrap justify-center gap-2.5">
        {idea.board ? <Button size="lg" asChild><Link to={boardHref(idea.projectId, idea.board.id)}><ExternalLink />看设计画板</Link></Button> : null}
        <Button size="lg" variant={idea.board ? 'outline' : 'default'} onClick={onNew}><Plus />再来一个想法</Button>
      </div>
      {crew.length ? <>
        <div className="mt-8 flex justify-center">{crew.map(name => <span key={name} className="-ml-1.5 inline-flex size-8 items-center justify-center rounded-full border-2 border-card bg-muted text-[0.8125rem] text-muted-foreground first:ml-0">{name.slice(0, 1)}</span>)}</div>
        <p className="mt-1.5 text-xs text-muted-foreground">{crew.join('、')} 一起做完的</p>
      </> : null}
    </div>
  </div>;
}

/**
 * 单个想法的工作台：顶上一张「现在要做的事」，下面是检查清单、过程和记录。
 * 页面上的动作直接发命令，同一动作重试沿用同一请求编号，服务端按编号去重。
 */
export function IdeaWorkspace({ detail, viewer, onBack, onAction, onChanged, onToast, onNew }: {
  detail: IdeaDetail; viewer: IdeaViewer; onBack: () => void; onAction: (action: IdeaAction) => void;
  onChanged: () => void; onToast: (toast: IdeaToast) => void; onNew: () => void;
}): JSX.Element {
  const { idea, summary } = detail;
  const [error, setError] = useState('');
  const [reset, setReset] = useState(0);
  const requests = useRef(new Map<string, string>());
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; fire: () => void } | null>(null);
  useEffect(() => { setError(''); }, [summary.version]);

  const send = useCallback(async (input: IdeaInput, done: string): Promise<boolean> => {
    const body = JSON.stringify(input);
    const requestId = requests.current.get(body) ?? newRequestId();
    requests.current.set(body, requestId);
    setError('');
    try {
      await sendIdeaCommand(idea.projectId, input, requestId);
      requests.current.delete(body);
      onToast({ text: done });
      onChanged();
      return true;
    } catch (cause) {
      setError(ideaError(cause));
      return false;
    }
  }, [idea.projectId, onChanged, onToast]);

  // 离开页面时不丢掉还在撤销窗口里的选择：立刻发出。
  useEffect(() => () => { if (pending.current) { clearTimeout(pending.current.timer); pending.current.fire(); } }, []);
  const later = useCallback((input: IdeaInput, done: string) => {
    if (pending.current) { clearTimeout(pending.current.timer); pending.current.fire(); }
    const fire = () => { pending.current = null; void send(input, done); };
    const timer = setTimeout(fire, 5000);
    pending.current = { timer, fire };
    onToast({ text: `${done}，5 秒内可撤销`, undo: () => { clearTimeout(timer); pending.current = null; setReset(n => n + 1); } });
  }, [onToast, send]);

  const run: IdeaRun = { send, later, open: onAction, error };
  if (idea.phase === 'live') return <EndView detail={detail} onBack={onBack} onNew={onNew} />;

  const governor = isGovernorOf(summary, viewer);
  const rec = recommendedDirective(summary);
  const budget = summary.budget;
  const used = budget ? Math.min(100, Math.round(budget.used / Math.max(1, budget.limit) * 100)) : 0;
  return <div className="mx-auto flex w-full max-w-5xl flex-col pb-10">
    <div className="flex items-start gap-2">
      <Button size="icon" variant="ghost" className="-ml-2 md:hidden" aria-label="返回想法列表" onClick={onBack}><ChevronLeft /></Button>
      <div className="min-w-0 flex-1">
        <h1 className="truncate text-xl font-semibold text-foreground">{idea.name}</h1>
        <p className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
          <span>发起人 {summary.sponsor?.label || '待定'}</span>
          {budget ? <span className="inline-flex items-center gap-1.5">{ideaPhaseLabels[idea.phase]}预算 {budget.used}/{budget.limit} {budget.unit === 'session' ? '次会话' : '轮'}
            <span className="inline-block h-[0.3125rem] w-[4.5rem] overflow-hidden rounded-full bg-muted"><i className={cn('block h-full', used >= 70 ? 'bg-warn' : 'bg-foreground/45')} style={{ width: `${used}%` }} /></span></span> : null}
        </p>
      </div>
      {idea.board ? <Button variant="outline" asChild><Link to={boardHref(idea.projectId, idea.board.id)} aria-label="设计画板"><ExternalLink /><span className="max-md:hidden">设计画板</span></Link></Button> : null}
      {governor ? <DropdownMenu width={300} trigger={<Button variant="outline" aria-label="纠偏"><Send /><span className="max-md:hidden">纠偏</span><ChevronDown className="!size-4" /></Button>}>
        <DropdownItem onSelect={() => onAction(directiveAction(idea.id, rec))}>
          <span className="min-w-0"><b className="block text-[0.8125rem] font-semibold text-primary">{rec.type} · 推荐</b><span className="block text-xs text-muted-foreground">{rec.hint}</span></span>
        </DropdownItem>
        <DropdownItem onSelect={() => onAction(directiveAction(idea.id))}>
          <span className="min-w-0"><b className="block text-[0.8125rem] font-semibold">其他纠偏</b><span className="block text-xs text-muted-foreground">提醒、收口、冻结范围、退回、清洗、暂停</span></span>
        </DropdownItem>
        <DropdownDivider />
        <DropdownItem onSelect={() => onAction(budgetAction(idea))}><span className="text-[0.8125rem]">调整预算</span></DropdownItem>
      </DropdownMenu> : null}
    </div>
    <PhaseTrack phase={idea.phase} pausedFrom={idea.pausedFrom} />
    <IdeaHero key={`${idea.id}-${summary.version}-${reset}`} detail={detail} viewer={viewer} run={run} />
    <div className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,1fr)_19rem]">
      <div className="grid content-start gap-5">
        <Checklist detail={detail} viewer={viewer} onAction={onAction} />
        {idea.phase === 'iterate' || idea.phase === 'launch' || (idea.phase === 'paused' && idea.pausedFrom === 'iterate') ? <ProcessCard detail={detail} /> : null}
      </div>
      <div className="grid content-start gap-5"><Feed detail={detail} viewer={viewer} onAction={onAction} /></div>
    </div>
  </div>;
}
