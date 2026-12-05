/**
 * 发布活动：一张跨环境的发布表，加上自动发布列表。
 *
 * 一个项目会发到很多环境（例如同一套系统发给多个客户），所以横跨全部环境：
 * 谁在什么时候把哪一版发到了哪里、结果如何、日志在哪，以及接下来哪些会自己发。
 * 「最近发布」和「发布记录」用的是同一张表，列顺序一致，只是后者多了操作和展开的日志。
 */

import { Fragment } from 'react';
import { Bot, CalendarClock, GitBranch, Loader2, Plus, RotateCcw, ScrollText, UserRound } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { formatDoraDuration, type ReleaseDoraMetrics } from '@/lib/releaseDora';
import { formatFleetDuration, formatFleetPercent } from '@/lib/releaseFleet';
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
/** 操作列给固定宽度：表头和每一行各是一个网格，用 auto 会让各行的列对不齐。 */
const columns = (actionsWidth: string): string => `6.25rem minmax(0,1fr) minmax(7rem,11rem) minmax(6rem,9rem) 7rem 5.25rem ${actionsWidth}`;

const DOT: Record<string, string> = { ok: 'bg-ok', warn: 'bg-warn', bad: 'bg-bad', live: 'bg-primary', muted: 'bg-muted-foreground' };
const INK: Record<string, string> = { ok: 'text-ok', warn: 'text-warn', bad: 'text-bad', live: 'text-primary', muted: 'text-muted-foreground' };
const TRIGGER_ICON: Record<ReleaseTrigger, typeof Bot> = {
  rollback: RotateCcw, scheduled: CalendarClock, agent: Bot, manual: UserRound, unknown: UserRound,
};

function CardHead({ title, children }: { title: string; children?: ReactNode }): JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-[1.125rem] py-3">
      <h2 className="text-sm font-bold">{title}</h2>
      {children}
    </div>
  );
}

export function ReleaseRunTable({ runs, rows, commitMeta, nowMs, actionsWidth, actions, detail, onSelect }: {
  runs: ReleaseRun[];
  rows: CenterRow[];
  commitMeta: Record<string, { subject?: string }>;
  nowMs: number;
  actionsWidth: string;
  actions: (run: ReleaseRun, owner: CenterRow | undefined) => ReactNode;
  /** 展开在这一行下面的内容（日志、失败诊断）。 */
  detail?: (run: ReleaseRun, owner: CenterRow | undefined) => ReactNode;
  onSelect: (targetId: string) => void;
}): JSX.Element {
  const owners = new Map(rows.map((row) => [row.target.id, row]));
  const grid = { gridTemplateColumns: columns(actionsWidth) };
  return (
    <>
      <div
        className={`${ROW_LINE} grid gap-3 bg-[hsl(var(--surface-sunken))] px-[1.125rem] py-2 text-[0.6875rem] text-muted-foreground max-lg:hidden`}
        style={grid}
      >
        <span>结果</span><span>内容</span><span>环境</span><span>发布人</span><span>时间</span><span>用时</span><span />
      </div>
      <ul>
        {runs.map((run) => {
          const owner = owners.get(run.targetId);
          const name = owner?.target.name;
          const tone = runTone(run.status);
          const running = !isReleaseTerminal(run.status);
          const steps = running ? resolveReleaseSteps(run) : null;
          const trigger = releaseTrigger(run);
          const TriggerIcon = TRIGGER_ICON[trigger];
          const subject = commitMeta[run.commitSha]?.subject;
          const seconds = run.finishedAt ? (Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000 : null;
          return (
            <Fragment key={run.releaseId}>
              <li
                data-release-run={run.releaseId}
                className={`${ROW_LINE} grid items-center gap-x-3 gap-y-1 px-[1.125rem] py-2.5 text-[0.7812rem] max-lg:!grid-cols-[minmax(0,1fr)_auto] ${
                  isReleaseFailed(run.status) ? 'bg-bad-soft' : ''
                }`}
                style={grid}
              >
                <span className={`flex items-center gap-1.5 ${INK[tone]}`}>
                  {running ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> : <span className={`h-[0.4375rem] w-[0.4375rem] shrink-0 rounded-full ${DOT[tone]}`} />}
                  {statusLabel(run.status)}
                </span>
                <span className="min-w-0 max-lg:order-first max-lg:col-span-2">
                  <span className="block truncate font-medium" title={subject}>{subject || '没有提交说明'}</span>
                  <span className="block truncate text-[0.6875rem] text-muted-foreground">
                    <span className="cds-ident">{run.commitSha.slice(0, 7)}</span>
                    {steps && steps.total > 0 ? ` · 第 ${steps.currentIndex}/${steps.total} 步${steps.currentLabel ? ` ${steps.currentLabel}` : ''}` : ''}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => onSelect(run.targetId)}
                  disabled={!owner}
                  title={name || '这个环境已归档'}
                  className="min-w-0 truncate text-left enabled:hover:text-primary enabled:hover:underline max-lg:justify-self-end max-lg:text-muted-foreground"
                >
                  {name || '已归档的环境'}
                </button>
                <span className="flex min-w-0 items-center gap-1.5" title={`${RELEASE_TRIGGER_LABELS[trigger]}发布`}>
                  <TriggerIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-label={RELEASE_TRIGGER_LABELS[trigger]} />
                  <span className="truncate">{releaseActorLabel(run.operator)}</span>
                </span>
                <span className="cds-ident text-[0.7188rem] text-muted-foreground max-lg:text-right">{releaseMoment(run.startedAt, nowMs)}</span>
                <span className="cds-ident text-[0.7188rem] text-muted-foreground max-lg:hidden">{running ? '进行中' : formatFleetDuration(seconds) || '-'}</span>
                <span className="flex flex-wrap items-center justify-end gap-1.5 max-lg:col-span-2 max-lg:justify-start max-lg:pt-1 [&_button]:h-[1.8125rem] [&_button]:px-2.5 max-lg:[&_button]:h-10">
                  {actions(run, owner)}
                </span>
              </li>
              {detail ? detail(run, owner) : null}
            </Fragment>
          );
        })}
      </ul>
    </>
  );
}

/** 近 30 天的次数、失败率和恢复时间。没有样本的那一项不显示，不拿 0 顶替。 */
function ReleaseStats({ dora }: { dora?: ReleaseDoraMetrics }): JSX.Element | null {
  if (!dora || dora.changeFailure.total === 0) return null;
  const { changeFailure, recovery } = dora;
  return (
    <dl aria-label={`近 ${dora.windowDays} 天发布`} className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[0.7188rem] text-muted-foreground [&_dd]:cds-ident [&_dd]:text-foreground [&_div]:flex [&_div]:items-center [&_div]:gap-1.5">
      <div><dt>近 {dora.windowDays} 天</dt><dd>{changeFailure.total} 次</dd></div>
      {changeFailure.ratio === null ? null : <div><dt>失败率</dt><dd>{formatFleetPercent(Math.round(changeFailure.ratio * 1000) / 10)}</dd></div>}
      {recovery.p50Ms === null ? null : <div><dt>恢复用时</dt><dd title="中位数">{formatDoraDuration(recovery.p50Ms)}</dd></div>}
    </dl>
  );
}

export function RecentReleases({ runs, rows, commitMeta, dora, nowMs, onOpenLogs, onSelect, onSeeAll }: {
  runs: ReleaseRun[];
  rows: CenterRow[];
  commitMeta: Record<string, ReleaseCommitMeta>;
  dora?: ReleaseDoraMetrics;
  nowMs: number;
  onOpenLogs: (run: ReleaseRun) => void;
  onSelect: (targetId: string) => void;
  onSeeAll: () => void;
}): JSX.Element {
  return (
    <section className={CARD} aria-label="最近发布">
      <CardHead title="最近发布">
        <ReleaseStats dora={dora} />
        <span className="flex-1" />
        {runs.length ? <Button variant="ghost" size="sm" onClick={onSeeAll}>全部记录</Button> : null}
      </CardHead>
      {runs.length === 0 ? (
        <p className={`${ROW_LINE} px-[1.125rem] py-6 text-xs text-muted-foreground`}>还没有发布记录</p>
      ) : (
        <ReleaseRunTable
          runs={runs.slice(0, RECENT_LIMIT)}
          rows={rows}
          commitMeta={commitMeta}
          nowMs={nowMs}
          actionsWidth="4.5rem"
          onSelect={onSelect}
          actions={(run) => <Button variant="outline" size="sm" onClick={() => onOpenLogs(run)}><ScrollText />日志</Button>}
        />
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
        <span className="flex-1" />
        <Button variant="outline" size="sm" onClick={onCreate}><Plus />新建</Button>
      </CardHead>
      {error ? <p role="alert" className={`${ROW_LINE} px-[1.125rem] py-3 text-xs text-bad`}>自动发布规则读取失败：{error}</p> : null}
      {loading && entries.length === 0 ? (
        <div className={ROW_LINE}><ContentLoading label="读取自动发布规则" variant="rows" /></div>
      ) : entries.length === 0 && !error ? (
        <p className={`${ROW_LINE} px-[1.125rem] py-6 text-xs text-muted-foreground`}>没有自动发布</p>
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
