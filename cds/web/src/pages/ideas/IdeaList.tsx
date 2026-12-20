import { useState } from 'react';
import { ArrowRight, Check, ChevronRight, Lightbulb, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { ideaPhaseLabels, type IdeaBoard, type IdeaSummary } from '../../../../src/shared/idea-flow';
import { ideaBlocker, type Blocker } from './ideas-ui';

type Tab = 'mine' | 'all' | 'live';
const order = ['start', 'iterate', 'launch'] as const;

function Who({ blocker, summary }: { blocker: Blocker; summary: IdeaSummary }): JSX.Element {
  if (blocker.who === null) return <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-ok-soft text-ok"><Check className="size-3.5" /></span>;
  const label = blocker.who === 'codex' ? 'AI' : blocker.who === 'me' ? '我' : (summary.sponsor?.label || '人').slice(0, 1);
  return <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-[0.6875rem] text-muted-foreground" aria-hidden="true">{label}</span>;
}

/** 三段进度条：过了的门是绿的，当前期是主色，卡住（要收口）时是警示色。 */
function Dots({ summary, stuck }: { summary: IdeaSummary; stuck: boolean }): JSX.Element {
  const phase = summary.phase === 'paused' ? 'start' : summary.phase;
  const index = phase === 'live' ? 3 : order.indexOf(phase as typeof order[number]);
  return <span className="flex w-full items-center gap-1" role="img" aria-label={`当前在${ideaPhaseLabels[summary.phase]}`}>
    {order.map((step, i) => <span key={step} className={cn('h-[0.3125rem] flex-1 rounded-full',
      i < index ? 'bg-ok' : i === index ? (stuck ? 'bg-warn' : 'bg-primary') : 'bg-muted')} />)}
  </span>;
}

function IdeaRow({ summary, viewer, lead, onOpen }: {
  summary: IdeaSummary; viewer: IdeaBoard['viewer']; lead: boolean; onOpen: (id: string) => void;
}): JSX.Element {
  const blocker = ideaBlocker(summary, viewer);
  const mine = blocker.who === 'me';
  const sub = summary.phase === 'live' ? '已上线' : `${ideaPhaseLabels[summary.phase]} · 第 ${summary.daysInPhase + 1} 天`;
  return <li>
    <button type="button" onClick={() => onOpen(summary.id)} data-idea-row={summary.id}
      className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 rounded-xl border border-border bg-card px-4 py-3.5 text-left transition-colors hover:border-primary/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:grid-cols-[minmax(0,1fr)_7rem_minmax(0,1.3fr)_8.5rem] md:gap-5 md:px-5 md:py-4">
      <span className="min-w-0">
        <span className="block truncate text-[0.9375rem] font-semibold text-foreground">{summary.name}</span>
        <span className="mt-0.5 block truncate text-xs text-muted-foreground">{summary.sponsor?.label || '发起人待定'} · {sub}</span>
      </span>
      <span className="hidden md:block"><Dots summary={summary} stuck={blocker.tone === 'warn'} /></span>
      <span className="col-span-2 row-start-2 flex min-w-0 items-center gap-2 text-[0.8125rem] md:col-span-1 md:row-start-auto">
        <Who blocker={blocker} summary={summary} />
        <span className={cn('min-w-0 truncate', mine ? 'font-semibold text-foreground' : 'text-muted-foreground')}>{blocker.text}</span>
      </span>
      <span className="col-start-2 row-start-1 flex justify-end md:col-start-auto md:row-start-auto">
        {mine && blocker.act
          ? <span className={cn('inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-xs font-medium [&_svg]:size-4',
            lead ? 'bg-primary text-primary-foreground' : 'border border-input bg-background text-foreground')}>{blocker.act}<ArrowRight /></span>
          : <ChevronRight className="size-4 text-muted-foreground" />}
      </span>
    </button>
  </li>;
}

function Rows({ list, viewer, lead, onOpen }: { list: IdeaSummary[]; viewer: IdeaBoard['viewer']; lead: boolean; onOpen: (id: string) => void }): JSX.Element {
  return <ul className="grid gap-2">{list.map((summary, index) =>
    <IdeaRow key={summary.id} summary={summary} viewer={viewer} lead={lead && index === 0} onOpen={onOpen} />)}</ul>;
}

/**
 * 想法列表：默认只看「等我处理」，每行只说一句此刻卡在谁身上。
 * 整页只有一个实心按钮：有轮到我的事时是第一行的动作，没有时是「新建想法」。
 */
export function IdeaList({ board, onOpen, onNew, projectPicker }: {
  board: IdeaBoard; onOpen: (id: string) => void; onNew: () => void; projectPicker?: React.ReactNode;
}): JSX.Element {
  const { viewer } = board;
  const active = board.ideas.filter(row => row.phase !== 'live');
  const blockers = new Map(board.ideas.map(row => [row.id, ideaBlocker(row, viewer)]));
  const mine = active.filter(row => blockers.get(row.id)?.who === 'me');
  const [tab, setTab] = useState<Tab>(() => (mine.length || !active.length ? 'mine' : 'all'));
  const live = board.ideas.filter(row => row.phase === 'live');

  let body: JSX.Element;
  if (!board.ideas.length) {
    body = <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-card px-6 py-14 text-center">
      <span className="flex size-11 items-center justify-center rounded-lg bg-primary/10 text-primary"><Lightbulb className="size-6" /></span>
      <p className="text-base font-semibold text-foreground">还没有想法</p>
      <p className="max-w-sm text-sm text-muted-foreground">写一句话就能开始，仓库、预览和设计画板由 CDS 建好。</p>
    </div>;
  } else if (tab === 'live') {
    body = live.length ? <Rows list={live} viewer={viewer} lead={false} onOpen={onOpen} />
      : <p className="rounded-xl border border-dashed border-border bg-card px-6 py-10 text-center text-sm text-muted-foreground">还没有上线的想法。</p>;
  } else if (tab === 'mine') {
    body = mine.length ? <Rows list={mine} viewer={viewer} lead onOpen={onOpen} />
      : <div className="rounded-xl border border-border bg-card px-6 py-12 text-center">
        <p className="text-base font-semibold text-foreground">现在没有等你的事</p>
        <p className="mt-1 text-sm text-muted-foreground">轮到你的时候会出现在这里，不用来回翻。</p>
      </div>;
  } else {
    const others = active.filter(row => { const who = blockers.get(row.id)?.who; return who !== 'me' && who !== 'codex'; });
    const codex = active.filter(row => blockers.get(row.id)?.who === 'codex');
    const groups: Array<[string, IdeaSummary[], boolean]> = [['等我处理', mine, true], ['等别人', others, false], ['Codex 在做', codex, false]];
    body = <div className="space-y-5">
      {groups.filter(([, list]) => list.length).map(([title, list, lead]) => <section key={title} aria-label={title}>
        <h2 className="mb-2 text-xs font-semibold text-muted-foreground">{title} · {list.length}</h2>
        <Rows list={list} viewer={viewer} lead={lead} onOpen={onOpen} />
      </section>)}
      {!active.length ? <p className="rounded-xl border border-dashed border-border bg-card px-6 py-10 text-center text-sm text-muted-foreground">没有进行中的想法。</p> : null}
    </div>;
  }

  const tabs: Array<[Tab, string]> = [['mine', '等我处理'], ['all', '全部进行中'], ['live', '已上线']];
  return <div className="mx-auto flex w-full max-w-5xl flex-col pb-10">
    <div className="flex flex-wrap items-center gap-3">
      <h1 className="flex-1 text-xl font-semibold text-foreground">想法</h1>
      {projectPicker}
      <Button variant={mine.length ? 'outline' : 'default'} onClick={onNew}><Plus />新建想法</Button>
    </div>
    {board.ideas.length ? <div role="tablist" aria-label="筛选想法" className="mb-4 mt-5 flex gap-5 border-b border-border">
      {tabs.map(([key, label]) => <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}
        className={cn('-mb-px border-b-2 py-2 text-sm transition-colors',
          tab === key ? 'border-foreground font-semibold text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground')}>
        {label}
        {key === 'mine' ? <span className={cn('ml-1.5 rounded-full px-1.5 text-xs font-semibold',
          mine.length ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground')}>{mine.length}</span> : null}
      </button>)}
    </div> : <div className="mt-5" />}
    {body}
  </div>;
}
