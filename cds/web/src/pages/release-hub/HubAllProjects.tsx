/**
 * 全部项目：每个项目一行「main → 正式环境」，右边一个动作。
 *
 * 以前这里是四个数字卡片加一张环境平铺清单：看得到有几个环境，看不出要做什么。
 * 现在只回答「哪个项目该发了、哪个出事了、哪个还没接上」，按这个顺序排；没接上的收在下面，不占地方。
 */
import { useCallback, useEffect, useState } from 'react';
import { ArrowRight, CheckCircle2, ChevronRight, CircleDot, MinusCircle, RefreshCw, XCircle } from 'lucide-react';
import { ReleaseHubSkeleton } from '@/components/skeletons/ReleaseHubSkeleton';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/api';
import { Pill } from './dialogKit';
import { errorText, relTime } from './hubModel';
import { PANEL } from './HubParts';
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
/** 前后端版本短暂不一致时会拿到空对象：当成没读到，给出重试，不让整页崩掉 */
const complete = (r: Partial<Overview> | null | undefined): r is Overview => Array.isArray(r?.projects) && Array.isArray(r?.unreadable) && Array.isArray(r?.recent);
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
  const load = useCallback(() => apiRequest<Overview>('/api/releases/overview').then((r) => { if (!complete(r)) throw new Error('服务端返回的内容不完整，可能正在更新'); setData(r); setError(''); }).catch((err) => setError(errorText(err))), []);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 15_000);
    return () => window.clearInterval(timer);
  }, [load]);
  if (!data) return error ? <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-bad">读不到各项目的发布状态：{error}<Button size="sm" variant="soft" onClick={() => void load()}><RefreshCw />重试</Button></p> : <ReleaseHubSkeleton />;

  const on = data.projects.filter((p) => p.state !== 'unconnected'); const off = data.projects.filter((p) => p.state === 'unconnected');
  const count = (...states: State[]) => on.filter((p) => states.includes(p.state)).length;
  const bad = count('failed', 'down'); const due = count('behind', 'first', 'differs'); const wait = count('approval'); const flying = count('running');
  const summary = [bad ? `${bad} 个出了问题` : '', wait ? `${wait} 个等批准` : '', flying ? `${flying} 个正在发` : '', due ? `${due} 个可以发` : ''].filter(Boolean).join('，');
  /* 没有一个接上时，清单就是「挑一个接上」，不收起来 */
  const openOff = showOff || !on.length || off.length <= FEW;
  const now = Date.parse(data.now);

  return (
    <div className="flex min-w-0 flex-col gap-3" data-hub-all={data.projects.length}>
      <header className="flex min-h-8 min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <h1 className="text-lg font-semibold tracking-tight">把 main 发布到正式环境</h1>
        <p className="text-sm text-muted-foreground" data-hub-summary>{on.length ? summary || '各项目的正式环境都是最新的' : '还没有项目接上正式环境。挑一个，接一次就能发。'}</p>
      </header>
      {error ? <p role="alert" className="text-sm text-bad">刷新失败，下面是上一次读到的：{error}</p> : null}
      {data.unreadable.length ? <p role="alert" className="rounded-xl bg-warn-soft px-4 py-2.5 text-sm">{data.unreadable.map((p) => p.name).join('、')} 的发布状态没读到，下面没有列。<button type="button" className="rh-link ml-2 underline" onClick={() => void load()}>重试</button></p> : null}

      <div className={`grid min-w-0 items-start gap-3 ${data.recent.length ? 'xl:grid-cols-[minmax(0,1fr)_22rem]' : ''}`}>
        <div className="flex min-w-0 flex-col gap-3">
          {on.length ? (
            <section aria-label="已接上的项目" className={`${PANEL} p-2`}>
              <div className={`${COLS} px-3 pb-1 pt-1.5 text-xs text-muted-foreground max-lg:hidden`} aria-hidden><span>项目</span><span>main 环境</span><span /><span>正式环境</span><span /></div>
              <ul className="flex flex-col gap-0.5">{on.map((p) => <ProjectRow key={p.id} p={p} now={now} onEnter={onEnter} />)}</ul>
            </section>
          ) : null}
          {off.length ? (
            <section aria-label="还没接正式环境的项目" className={`${PANEL} p-2`} data-hub-off={off.length}>
              <h2 className="px-3 pb-1 pt-1.5 text-sm font-semibold">{on.length && off.length > FEW
                ? <button type="button" aria-expanded={openOff} onClick={() => setShowOff((v) => !v)} className="rh-link inline-flex items-center gap-1.5"><ChevronRight className={`h-4 w-4 transition-transform ${openOff ? 'rotate-90' : ''}`} aria-hidden />还有 {off.length} 个项目没接正式环境</button>
                : '还没接正式环境'}</h2>
              {openOff ? (
                <ul className="grid gap-0.5 md:grid-cols-2">
                  {off.map((p) => (
                    <li key={p.id} className="rh-row flex min-h-[3.125rem] min-w-0 items-center gap-3 py-1.5 pl-3 pr-2">
                      <button type="button" onClick={() => onEnter(p.id)} className="rh-hit min-w-0 flex-1 truncate text-sm font-medium">{p.name}{p.others ? <span className="ml-2 text-xs font-normal text-muted-foreground">有 {p.others} 个其他环境</span> : null}</button>
                      <Button size="sm" variant="soft" className="min-w-[4.5rem]" onClick={() => onEnter(p.id, { connect: '1' })} data-action="row-connect">接上</Button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          ) : null}
        </div>

        {data.recent.length ? (
          <section aria-label="最近发布" className={`${PANEL} p-2`}>
            <h2 className="px-3 pb-1 pt-1.5 text-sm font-semibold">最近发布</h2>
            <ul className="flex flex-col gap-0.5">
              {data.recent.map((r) => (
                <li key={r.runId} className="rh-row flex min-h-[3.125rem] min-w-0 items-center gap-3 px-3 py-1.5">
                  <RunDot status={r.status} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <button type="button" onClick={() => onEnter(r.projectId, { run: r.runId })} className="rh-hit min-w-0 truncate text-sm">{r.project}<span className="text-muted-foreground"> · {r.env}</span></button>
                    <span className="truncate text-xs text-muted-foreground"><span className="font-mono">{r.short}</span> · {r.by} · {relTime(r.at, now)}</span>
                  </span>
                  {r.status === 'success' ? null : <Pill tone={RUN[r.status][0]}>{RUN[r.status][1]}</Pill>}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </div>
  );
}

/** 没接上的不超过这么多就直接摊开 */
const FEW = 6;
const COLS = 'lg:grid lg:grid-cols-[minmax(6.5rem,0.7fr)_minmax(9rem,1.2fr)_1.25rem_minmax(9rem,1.2fr)_minmax(12rem,auto)] lg:items-center lg:gap-4';

/** 成功是常态，只给一个小绿勾；不一样的那个才带文字小标 */
export function RunDot({ status }: { status: string }): JSX.Element {
  const Icon = status === 'success' ? CheckCircle2 : status === 'failed' ? XCircle : status === 'running' ? CircleDot : MinusCircle;
  return <span role="img" aria-label={RUN[status as keyof typeof RUN]?.[1] ?? status} className={`shrink-0 ${status === 'success' ? 'text-ok' : status === 'failed' ? 'text-bad' : status === 'running' ? 'text-warn' : 'text-muted-foreground'}`}><Icon className="h-4 w-4" aria-hidden /></span>;
}

function ProjectRow({ p, now, onEnter }: { p: OverviewProject; now: number; onEnter: (id: string, extra?: EnterWith) => void }): JSX.Element {
  const act = rowAction(p); const prod = p.production; const [, mainText] = mainState(p.main?.status);
  return (
    <li className={`rh-row flex min-h-[3.75rem] min-w-0 items-center gap-3 py-2 pl-3 pr-2 ${COLS}`} data-overview-project={p.id} data-state={p.state}>
      <span className="flex min-w-0 flex-1 flex-col">
        <button type="button" onClick={() => onEnter(p.id)} className="rh-hit min-w-0 truncate text-sm font-semibold">{p.name}</button>
        {/* 手机、窄窗：两行，第二行写从哪一版到哪一版，差多少 */}
        <span className="truncate text-xs text-muted-foreground lg:hidden"><span className="font-mono">{p.main?.version?.short ?? '-'}</span> → <span className="font-mono">{prod?.version?.short ?? '没发过'}</span> · <span className={act.tone === 'bad' ? 'text-bad' : act.tone === 'ok' ? 'text-ok' : ''}>{act.text}</span></span>
      </span>
      <Ver v={p.main?.version} empty="没部署过" meta={p.main?.status === 'running' ? (p.main.deployedAt ? `${relTime(p.main.deployedAt, now)} 部署` : mainText) : mainText} />
      <ArrowRight className="h-4 w-4 text-muted-foreground max-lg:hidden" aria-label="发到" />
      <Ver v={prod?.version} empty="还没发过" meta={prod?.version ? `${relTime(prod.releasedAt, now)} ${prod.releasedBy ?? ''}` : ''} />
      <span className="flex min-w-0 shrink-0 items-center justify-end gap-3">
        <span className={`line-clamp-2 min-w-0 text-xs max-lg:hidden ${act.tone === 'bad' ? 'text-bad' : act.tone === 'ok' ? 'text-ok' : 'text-muted-foreground'}`} title={act.text}>{act.text}</span>
        <Button size="sm" variant={act.primary ? 'tint' : 'soft'} className="min-w-[4.5rem] shrink-0" onClick={() => onEnter(p.id, act.go)} data-action={`row-${p.state}`}>{act.button}</Button>
      </span>
    </li>
  );
}

function Ver({ v, empty, meta }: { v?: Version; empty: string; meta: string }): JSX.Element {
  return (
    <span className="hidden min-w-0 flex-col lg:flex">
      <span className="truncate text-sm">{v?.subject ?? empty}</span>
      <span className="truncate text-xs text-muted-foreground">{v ? <span className="font-mono">{v.short}</span> : null}{v && meta ? ' · ' : ''}{meta}</span>
    </span>
  );
}
