/**
 * 环境总览下半屏：最近发布 + 自动发布。
 *
 * 一个项目会发到很多环境（例如同一套系统发给多个客户），所以这里横跨全部环境：
 * 谁在什么时候把哪一版发到了哪里、结果如何、日志在哪，以及接下来哪些会自己发。
 * 完整记录和规则编辑仍在各自的分区，这里只负责一眼看全。
 */

import { Bot, CalendarClock, GitBranch, Loader2, Plus, RotateCcw, ScrollText, UserRound } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { formatFleetDuration } from '@/lib/releaseFleet';
import { releaseActorLabel } from '@/lib/releaseProvenance';
import { resolveReleaseSteps } from '@/lib/releaseSteps';
import {
  RELEASE_TRIGGER_LABELS,
  releaseMoment,
  releaseScheduleText,
  releaseTrigger,
  type ReleaseTrigger,
  type ScheduledReleaseEntry,
} from '@/lib/releaseActivity';
import { Chip, runTone, statusLabel } from './shared';
import type { CenterRow, ReleaseCommitMeta, ReleaseRun } from './types';
import { isReleaseFailed, isReleaseTerminal } from './types';

const RECENT_LIMIT = 8;
const CARD = 'cds-surface-raised cds-hairline min-w-0 overflow-hidden rounded-[0.875rem] border';
const ROW_LINE = 'border-t border-[hsl(var(--hairline)/0.6)]';
const COLUMNS = '6.25rem minmax(0,1fr) minmax(7rem,11rem) minmax(6rem,9rem) 7rem 5.25rem auto';

const DOT: Record<string, string> = { ok: 'bg-ok', warn: 'bg-warn', bad: 'bg-bad', live: 'bg-primary', muted: 'bg-muted-foreground' };
const INK: Record<string, string> = { ok: 'text-ok', warn: 'text-warn', bad: 'text-bad', live: 'text-primary', muted: 'text-muted-foreground' };
const TRIGGER_ICON: Record<ReleaseTrigger, typeof Bot> = {
  rollback: RotateCcw, scheduled: CalendarClock, agent: Bot, manual: UserRound, unknown: UserRound,
};

function CardHead({ title, note, children }: { title: string; note?: string; children?: ReactNode }): JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-[1.125rem] py-3.5">
      <h2 className="text-sm font-bold">{title}</h2>
      {note ? <span className="text-[0.7188rem] text-muted-foreground">{note}</span> : null}
      <span className="flex-1" />
      {children}
    </div>
  );
}

export function RecentReleases({ runs, rows, commitMeta, nowMs, onOpenLogs, onSelect, onSeeAll }: {
  runs: ReleaseRun[];
  rows: CenterRow[];
  commitMeta: Record<string, ReleaseCommitMeta>;
  nowMs: number;
  onOpenLogs: (run: ReleaseRun) => void;
  onSelect: (targetId: string) => void;
  onSeeAll: () => void;
}): JSX.Element {
  const names = new Map(rows.map((row) => [row.target.id, row.target.name]));
  const visible = runs.slice(0, RECENT_LIMIT);
  return (
    <section className={CARD} aria-label="最近发布">
      <CardHead title="最近发布" note={runs.length ? '全部环境，新的在前' : undefined}>
        {runs.length ? <Button variant="ghost" size="sm" onClick={onSeeAll}>全部记录</Button> : null}
      </CardHead>
      {visible.length === 0 ? (
        <p className={`${ROW_LINE} px-[1.125rem] py-6 text-xs text-muted-foreground`}>
          还没有发布记录。发布后会在这里留下版本、发布人、时间、用时和日志。
        </p>
      ) : (
        <>
          <div
            className={`${ROW_LINE} grid gap-3 bg-[hsl(var(--surface-sunken))] px-[1.125rem] py-2 text-[0.6875rem] text-muted-foreground max-lg:hidden`}
            style={{ gridTemplateColumns: COLUMNS }}
          >
            <span>结果</span><span>内容</span><span>环境</span><span>发布人</span><span>时间</span><span>用时</span><span className="w-[4.25rem]" />
          </div>
          <ul>
            {visible.map((run) => {
              const tone = runTone(run.status);
              const running = !isReleaseTerminal(run.status);
              const steps = running ? resolveReleaseSteps(run) : null;
              const trigger = releaseTrigger(run);
              const TriggerIcon = TRIGGER_ICON[trigger];
              const subject = commitMeta[run.commitSha]?.subject;
              const seconds = run.finishedAt ? (Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000 : null;
              return (
                <li
                  key={run.releaseId}
                  data-release-run={run.releaseId}
                  className={`${ROW_LINE} grid items-center gap-x-3 gap-y-1 px-[1.125rem] py-2.5 text-[0.7812rem] max-lg:!grid-cols-[minmax(0,1fr)_auto] ${
                    isReleaseFailed(run.status) ? 'bg-bad-soft' : ''
                  }`}
                  style={{ gridTemplateColumns: COLUMNS }}
                >
                  <span className={`flex items-center gap-1.5 ${INK[tone]}`}>
                    {running ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> : <span className={`h-[0.4375rem] w-[0.4375rem] shrink-0 rounded-full ${DOT[tone]}`} />}
                    {statusLabel(run.status)}
                  </span>
                  <span className="min-w-0 max-lg:order-first">
                    <span className="block truncate font-medium" title={subject}>{subject || '没有提交说明'}</span>
                    <span className="block truncate text-[0.6875rem] text-muted-foreground">
                      <span className="cds-ident">{run.commitSha.slice(0, 7)}</span>
                      {steps && steps.total > 0 ? ` · 第 ${steps.currentIndex}/${steps.total} 步${steps.currentLabel ? ` ${steps.currentLabel}` : ''}` : ''}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => onSelect(run.targetId)}
                    disabled={!names.has(run.targetId)}
                    title={names.get(run.targetId) || '这个环境已归档'}
                    className="min-w-0 truncate text-left enabled:hover:text-primary enabled:hover:underline max-lg:justify-self-end max-lg:text-muted-foreground"
                  >
                    {names.get(run.targetId) || '已归档的环境'}
                  </button>
                  <span className="flex min-w-0 items-center gap-1.5" title={`${RELEASE_TRIGGER_LABELS[trigger]}发布`}>
                    <TriggerIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-label={RELEASE_TRIGGER_LABELS[trigger]} />
                    <span className="truncate">{releaseActorLabel(run.operator)}</span>
                  </span>
                  <span className="cds-ident text-[0.7188rem] text-muted-foreground max-lg:text-right">{releaseMoment(run.startedAt, nowMs)}</span>
                  <span className="cds-ident text-[0.7188rem] text-muted-foreground max-lg:hidden">{running ? '进行中' : formatFleetDuration(seconds) || '-'}</span>
                  <Button variant="outline" size="sm" className="h-[1.8125rem] w-[4.25rem] px-2.5 max-lg:order-first max-lg:justify-self-end max-lg:h-9" onClick={() => onOpenLogs(run)}>
                    <ScrollText />
                    日志
                  </Button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}

export function UpcomingReleases({ entries, loading, error, nowMs, onOpen, onCreate }: {
  entries: ScheduledReleaseEntry[];
  loading: boolean;
  error: string;
  nowMs: number;
  onOpen: (targetId: string) => void;
  onCreate: () => void;
}): JSX.Element {
  return (
    <section className={CARD} aria-label="定时与自动发布">
      <CardHead title="定时与自动发布">
        <Button variant="outline" size="sm" onClick={onCreate}><Plus />新建</Button>
      </CardHead>
      {error ? <p role="alert" className={`${ROW_LINE} px-[1.125rem] py-3 text-xs text-bad`}>自动发布规则读取失败：{error}</p> : null}
      {loading && entries.length === 0 ? (
        <div className={ROW_LINE}><ContentLoading label="读取自动发布规则" variant="rows" /></div>
      ) : entries.length === 0 && !error ? (
        <p className={`${ROW_LINE} px-[1.125rem] py-6 text-xs leading-5 text-muted-foreground`}>
          没有自动发布。可以设成每天固定时间发到某个环境，也可以在分支更新后自动发；默认到点先等人确认。
        </p>
      ) : (
        <ul className="max-h-[24rem] overflow-y-auto">
          {entries.map(({ key, job, action, targetId, targetName }) => {
            const PushIcon = job.schedule.type === 'push' ? GitBranch : CalendarClock;
            const next = job.enabled ? releaseMoment(job.nextRunAt, nowMs) : '';
            return (
              <li key={key} className={ROW_LINE}>
                <button
                  type="button"
                  onClick={() => onOpen(targetId)}
                  disabled={!targetName}
                  className={`flex w-full min-w-0 items-start gap-2.5 px-[1.125rem] py-2.5 text-left text-[0.7812rem] transition-colors enabled:hover:bg-[hsl(var(--surface-sunken))] ${job.enabled ? '' : 'opacity-60'}`}
                >
                  <PushIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium" title={targetName || targetId}>{targetName || '目标环境已不在'}</span>
                    <span className="mt-0.5 block truncate text-[0.7188rem] text-muted-foreground" title={job.name}>{releaseScheduleText(job)} · {job.name}</span>
                    <span className="mt-1.5 flex flex-wrap gap-1.5">
                      {job.enabled ? null : <Chip>已停用</Chip>}
                      {action.requireApproval ? <Chip tone="warn">需人工确认</Chip> : <Chip>自动执行</Chip>}
                      {(job.consecutiveFailureCount || 0) > 0 ? <Chip tone="bad">连续失败 {job.consecutiveFailureCount} 次</Chip> : null}
                    </span>
                  </span>
                  {next ? <span className="cds-ident shrink-0 text-[0.7188rem]">{next}</span> : null}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
