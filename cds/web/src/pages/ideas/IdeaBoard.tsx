import { ChevronRight, CircleAlert, DoorOpen, Lightbulb } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  ideaGateLabels, ideaPhaseLabels, ideaStatusLabels, type IdeaBoard as IdeaBoardData, type IdeaSummary,
} from '../../../../src/shared/idea-flow';
import { dateLabel, statusTone } from './ideas-ui';

export function StatusBadge({ summary }: { summary: Pick<IdeaSummary, 'status'> }): JSX.Element {
  return <span className={cn('inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs', statusTone[summary.status])}>
    {ideaStatusLabels[summary.status]}
  </span>;
}

/** 每轮得分的小条形：只画比例，看得出在涨还是在打转。 */
export function Trend({ values, label }: { values: number[]; label: string }): JSX.Element | null {
  if (!values.length) return null;
  const last = values.slice(-10);
  return <span className="inline-flex h-5 items-end gap-0.5" role="img" aria-label={label}>
    {last.map((value, index) => <span key={index} className="w-1.5 rounded-sm bg-primary/60"
      style={{ height: `${Math.max(12, Math.round(value * 100))}%` }} />)}
  </span>;
}

export function budgetText(summary: IdeaSummary): string {
  const budget = summary.budget;
  if (!budget) return summary.phase === 'live' ? '已上线' : '—';
  const unit = budget.unit === 'session' ? '次会话' : '轮';
  const days = budget.dayLimit ? ` · ${budget.days}/${budget.dayLimit} 天` : '';
  return `${budget.used}/${budget.limit} ${unit}${days}`;
}

function nextAction(summary: IdeaSummary): string {
  if (summary.openGate) return summary.openGate.confirmation ? `${ideaGateLabels[summary.openGate.gate]}等审查` : `${ideaGateLabels[summary.openGate.gate]}等发起人确认`;
  if (summary.pendingDirectives.length) return `${summary.pendingDirectives.length} 条指令待执行`;
  if (summary.closingRequired) return '下次会话只做收口';
  if (summary.missing.length) return `还差 ${summary.missing.length} 项`;
  return summary.phase === 'live' ? '已上线' : summary.phase === 'paused' ? '已暂停' : '可以申请过门';
}

export function IdeaBoardView({ board, onSelect, onGuide }: {
  board: IdeaBoardData; onSelect: (id: string) => void; onGuide: () => void;
}): JSX.Element {
  if (!board.ideas.length) {
    return <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border bg-card px-6 py-12 text-center">
      <span className="flex size-11 items-center justify-center rounded-md bg-primary/10 text-primary"><Lightbulb className="size-6" /></span>
      <p className="text-sm font-medium text-foreground">这个项目还没有登记想法</p>
      <p className="max-w-md text-sm text-muted-foreground">发起人在本地 Codex 里说「我有个想法」后，Codex 会运行 cdscli idea register 登记，想法就会出现在这里。</p>
      <Button variant="outline" onClick={onGuide}>查看接入步骤</Button>
    </div>;
  }
  return <ul className="grid gap-2" aria-label="想法列表">
    {board.ideas.map(summary => {
      const score = summary.score ? `${summary.score.passed}/${summary.score.total}` : '未检查';
      return <li key={summary.id}>
        <button type="button" onClick={() => onSelect(summary.id)}
          className="grid w-full gap-3 rounded-lg border border-border bg-card p-4 text-left transition-colors hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:grid-cols-[minmax(0,1.6fr)_repeat(3,minmax(0,1fr))_auto] md:items-center">
          <span className="min-w-0 space-y-1">
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate text-sm font-medium text-foreground">{summary.name}</span>
              <StatusBadge summary={summary} />
            </span>
            <span className="block truncate text-xs text-muted-foreground">
              {summary.id} · {ideaPhaseLabels[summary.phase]}第 {summary.daysInPhase + 1} 天 · {summary.sponsor?.label ? `发起人 ${summary.sponsor.label}` : '发起人待确认'}
              {summary.boardId ? ` · 草稿 ${summary.drafts ?? 0} 张` : ''}
            </span>
          </span>
          <span className="flex items-center gap-2 text-xs md:block">
            <span className="text-muted-foreground md:block">得分</span>
            <span className="inline-flex items-center gap-2 text-foreground">{score}
              <Trend values={summary.trend} label={`最近 ${Math.min(10, summary.trend.length)} 轮得分`} /></span>
          </span>
          <span className="flex items-center gap-2 text-xs md:block">
            <span className="text-muted-foreground md:block">预算</span>
            <span className={cn('text-foreground', summary.budget?.exhausted && 'text-bad')}>{budgetText(summary)}</span>
          </span>
          <span className="flex items-center gap-2 text-xs md:block">
            <span className="text-muted-foreground md:block">下一步</span>
            <span className="inline-flex items-center gap-1 text-foreground">
              {summary.openGate ? <DoorOpen className="size-3.5" /> : summary.pendingDirectives.length || summary.closingRequired ? <CircleAlert className="size-3.5 text-warn" /> : null}
              {nextAction(summary)}
            </span>
          </span>
          <span className="hidden items-center gap-1 text-xs text-muted-foreground md:flex">{dateLabel(summary.updatedAt)}<ChevronRight className="size-4" /></span>
        </button>
      </li>;
    })}
  </ul>;
}
