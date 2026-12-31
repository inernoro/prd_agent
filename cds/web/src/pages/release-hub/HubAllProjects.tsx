/**
 * 全部项目：每个项目一行「main → 正式环境」，右边一个动作。
 *
 * 以前这里是四个数字卡片加一张环境平铺清单：看得到有几个环境，看不出要做什么。
 * 现在只回答「哪个项目该发了、哪个出事了、哪个还没接上」，按这个顺序排；没接上的收在下面，不占地方。
 */
import { useCallback, useEffect, useState } from 'react';
import { ArrowRight, ChevronRight, RefreshCw } from 'lucide-react';
import { ReleaseHubSkeleton } from '@/components/skeletons/ReleaseHubSkeleton';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/api';
import { Pill } from './dialogKit';
import { relTime } from './hubModel';
import { mainState } from './MainToProd';

type State = 'failed' | 'down' | 'approval' | 'running' | 'behind' | 'first' | 'differs' | 'current' | 'no-main' | 'unconnected';
interface Version { sha: string; short: string; subject: string }
export interface OverviewProject {
  id: string; name: string; mainBranch: string; state: State; others: number;
  main?: { status: string; deployedAt?: string; releasable: boolean; version?: Version };
  production?: { id: string; name: string; health: 'healthy' | 'down' | 'unknown'; version?: Version; releasedAt?: string; releasedBy?: string; behind: number | null; orderId?: string; mine?: boolean; failure?: { runId: string; reason: string } };
}
interface Overview {
  now: string; projects: OverviewProject[]; unreadable: Array<{ id: string; name: string }>;
  recent: Array<{ runId: string; projectId: string; project: string; env: string; short: string; at: string; by: string; status: 'running' | 'success' | 'failed' | 'cancelled' }>;
}
/** 进项目时要接着做的事，写进链接 */
export type EnterWith = Record<string, string>;

/** 一行的结论和动作。发得了的才给橙色「发布」，其余是去看 */
export function rowAction(p: OverviewProject): { tone: 'ok' | 'warn' | 'bad' | 'muted'; text: string; button: string; primary: boolean; go: EnterWith } {
  const prod = p.production; const target = prod ? { target: prod.id } : undefined;
  switch (p.state) {
    case 'failed': return { tone: 'bad', text: `上次没发成：${prod?.failure?.reason ?? '没有留下原因'}`, button: '看原因', primary: false, go: target ?? {} };
    case 'down': return { tone: 'bad', text: '正式环境打不开', button: '去看看', primary: false, go: target ?? {} };
    case 'approval': return { tone: 'warn', text: '等另一位成员批准', button: prod?.mine ? '查看' : '去批准', primary: false, go: prod?.orderId ? { order: prod.orderId } : {} };
    case 'running': return { tone: 'warn', text: '正在发布', button: '看过程', primary: false, go: prod?.orderId ? { order: prod.orderId } : {} };
    case 'behind': return { tone: 'warn', text: `差 ${prod?.behind} 个提交`, button: '发布', primary: true, go: { release: 'main' } };
    case 'first': return { tone: 'warn', text: '接上了，还没发过', button: '发布', primary: true, go: { release: 'main' } };
    case 'differs': return { tone: 'muted', text: '两边不是同一版', button: '发布', primary: true, go: { release: 'main' } };
    case 'current': return { tone: 'ok', text: '已是最新', button: '查看', primary: false, go: {} };
    case 'no-main': return { tone: 'muted', text: ['building', 'starting', 'restarting'].includes(p.main?.status ?? '') ? `${p.mainBranch} 正在部署` : `${p.mainBranch} 没在运行，先部署`, button: '查看', primary: false, go: {} };
    default: return { tone: 'muted', text: '还没接正式环境', button: '接上', primary: false, go: { connect: '1' } };
  }
}
const RUN: Record<Overview['recent'][number]['status'], ['ok' | 'warn' | 'bad' | 'muted', string]> = { running: ['warn', '发布中'], success: ['ok', '成功'], failed: ['bad', '失败'], cancelled: ['muted', '已取消'] };

export function HubAllProjects({ onEnter }: { onEnter: (projectId: string, extra?: EnterWith) => void }): JSX.Element {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const [showOff, setShowOff] = useState(false);
  const load = useCallback(() => apiRequest<Overview>('/api/releases/overview').then((r) => { setData(r); setError(''); }).catch((err) => setError(err instanceof Error ? err.message : String(err))), []);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 15_000);
    return () => window.clearInterval(timer);
  }, [load]);
  if (!data) return error ? <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-bad">读不到各项目的发布状态：{error}<Button size="sm" variant="outline" onClick={() => void load()}><RefreshCw />重试</Button></p> : <ReleaseHubSkeleton />;

  const on = data.projects.filter((p) => p.state !== 'unconnected'); const off = data.projects.filter((p) => p.state === 'unconnected');
  const count = (...states: State[]) => on.filter((p) => states.includes(p.state)).length;
  const bad = count('failed', 'down'); const due = count('behind', 'first', 'differs'); const wait = count('approval'); const flying = count('running');
  const summary = [bad ? `${bad} 个出了问题` : '', wait ? `${wait} 个等批准` : '', flying ? `${flying} 个正在发` : '', due ? `${due} 个可以发` : ''].filter(Boolean).join('，');
  /* 没有一个接上时，清单就是「挑一个接上」，不收起来 */
  const openOff = showOff || !on.length || off.length <= FEW;
  const now = Date.parse(data.now);

  return (
    <div className="flex min-w-0 flex-col gap-6" data-hub-all={data.projects.length}>
      <header className="flex flex-col gap-1">
        <h1 className="text-[1.375rem] font-semibold leading-8 tracking-tight max-sm:text-[1.75rem] max-sm:leading-9">把 main 发布到正式环境</h1>
        <p className="text-sm text-muted-foreground" data-hub-summary>{on.length ? summary || '各项目的正式环境都是最新的' : '还没有项目接上正式环境。挑一个，接一次就能发。'}</p>
      </header>
      {error ? <p role="alert" className="text-sm text-bad">刷新失败，下面是上一次读到的：{error}</p> : null}
      {data.unreadable.length ? <p role="alert" className="rounded-xl border border-warn/30 bg-warn-soft px-4 py-2.5 text-sm">{data.unreadable.map((p) => p.name).join('、')} 的发布状态没读到，下面没有列。<button type="button" className="ml-2 underline" onClick={() => void load()}>重试</button></p> : null}

      {on.length ? (
        <section aria-label="已接上的项目" className="overflow-hidden rounded-2xl border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))]">
          <div className={`${COLS} border-b border-[hsl(var(--hairline))] py-2 pl-5 pr-3 text-xs text-muted-foreground max-lg:hidden`} aria-hidden><span>项目</span><span>main 环境</span><span /><span>正式环境</span><span /></div>
          <ul className="divide-y divide-[hsl(var(--hairline))]">{on.map((p) => <ProjectRow key={p.id} p={p} now={now} onEnter={onEnter} />)}</ul>
        </section>
      ) : null}

      {off.length ? (
        <section aria-label="还没接正式环境的项目" className="flex flex-col gap-2" data-hub-off={off.length}>
          {!on.length ? null : off.length <= FEW ? <h2 className="text-sm font-semibold">还没接正式环境</h2> : <button type="button" aria-expanded={openOff} onClick={() => setShowOff((v) => !v)} className="flex items-center gap-1.5 self-start rounded text-sm text-muted-foreground hover:text-foreground max-sm:min-h-11"><ChevronRight className={`h-4 w-4 transition-transform ${openOff ? 'rotate-90' : ''}`} aria-hidden />还有 {off.length} 个项目没接正式环境</button>}
          {openOff ? (
            <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
              {off.map((p) => (
                <li key={p.id} className="flex min-w-0 items-center gap-3 rounded-xl border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] py-2.5 pl-4 pr-3">
                  <button type="button" onClick={() => onEnter(p.id)} className="min-w-0 flex-1 truncate rounded text-left text-sm font-medium hover:underline max-sm:min-h-11">{p.name}{p.others ? <span className="ml-2 text-xs font-normal text-muted-foreground">有 {p.others} 个其他环境</span> : null}</button>
                  <Button size="sm" variant="outline" className="max-sm:h-11 max-sm:text-[1rem]" onClick={() => onEnter(p.id, { connect: '1' })} data-action="row-connect">接上</Button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}

      {data.recent.length ? (
        <section aria-label="最近发布" className="flex flex-col gap-1">
          <h2 className="text-sm font-semibold">最近发布</h2>
          <ul className="flex flex-col">
            {data.recent.map((r) => (
              <li key={r.runId}><button type="button" onClick={() => onEnter(r.projectId, { run: r.runId })} className="flex w-full min-w-0 items-center gap-3 rounded py-1.5 text-left text-xs outline-none hover:bg-[hsl(var(--surface-sunken))] focus-visible:ring-2 focus-visible:ring-primary/60 max-sm:min-h-[3.25rem] max-sm:flex-wrap max-sm:gap-y-0.5">
                <Pill tone={RUN[r.status][0]}>{RUN[r.status][1]}</Pill>
                <span className="min-w-0 truncate"><span className="text-foreground">{r.project}</span><span className="text-muted-foreground"> · {r.env} </span><span className="font-mono text-muted-foreground">{r.short}</span></span>
                <span className="ml-auto shrink-0 text-muted-foreground">{r.by} · {relTime(r.at, now)}</span>
              </button></li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/** 没接上的不超过这么多就直接摊开 */
const FEW = 6;
const COLS = 'lg:grid lg:grid-cols-[minmax(8rem,0.8fr)_minmax(10rem,1.2fr)_1.25rem_minmax(10rem,1.2fr)_minmax(15rem,auto)] lg:items-center lg:gap-4';

function ProjectRow({ p, now, onEnter }: { p: OverviewProject; now: number; onEnter: (id: string, extra?: EnterWith) => void }): JSX.Element {
  const act = rowAction(p); const prod = p.production; const [, mainText] = mainState(p.main?.status);
  return (
    <li className={`flex min-w-0 flex-col gap-2.5 py-3 pl-5 pr-3 max-sm:px-4 max-sm:py-4 ${COLS}`} data-overview-project={p.id} data-state={p.state}>
      <button type="button" onClick={() => onEnter(p.id)} className="min-w-0 truncate rounded text-left text-sm font-semibold outline-none hover:underline focus-visible:ring-2 focus-visible:ring-primary/60 max-sm:text-[1.1rem]">{p.name}</button>
      <Ver label={p.mainBranch} v={p.main?.version} empty="没部署过" meta={p.main?.status === 'running' ? (p.main.deployedAt ? `${relTime(p.main.deployedAt, now)} 部署` : mainText) : mainText} />
      <ArrowRight className="h-4 w-4 text-muted-foreground max-lg:hidden" aria-label="发到" />
      <Ver label={prod?.name ?? '正式环境'} v={prod?.version} empty="还没发过" meta={prod?.version ? `${relTime(prod.releasedAt, now)} ${prod.releasedBy ?? ''}` : ''} />
      <span className="flex min-w-0 items-center justify-between gap-3 lg:justify-end">
        <span className={`line-clamp-2 min-w-0 text-xs max-sm:text-[0.9375rem] ${act.tone === 'bad' ? 'text-bad' : act.tone === 'ok' ? 'text-ok' : 'text-muted-foreground'}`} title={act.text}>{act.text}</span>
        <Button size="sm" variant={act.primary ? 'default' : 'outline'} className="min-w-[4.5rem] shrink-0 max-sm:h-11 max-sm:text-[1rem]" onClick={() => onEnter(p.id, act.go)} data-action={`row-${p.state}`}>{act.button}</Button>
      </span>
    </li>
  );
}

function Ver({ label, v, empty, meta }: { label: string; v?: Version; empty: string; meta: string }): JSX.Element {
  return (
    <span className="flex min-w-0 flex-col text-sm">
      <span className="flex min-w-0 items-baseline gap-2"><span className="shrink-0 text-xs text-muted-foreground lg:hidden">{label}</span><span className={`shrink-0 text-xs ${v ? 'font-mono' : 'text-muted-foreground'}`}>{v?.short ?? empty}</span><span className="min-w-0 truncate">{v?.subject}</span></span>
      {meta ? <span className="truncate text-xs text-muted-foreground">{meta}</span> : null}
    </span>
  );
}
