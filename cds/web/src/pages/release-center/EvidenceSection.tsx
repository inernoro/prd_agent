/**
 * 发布记录：全部环境的每一次发布，加上配置变更历史。
 *
 * 列和「最近发布」是同一张表。日志与失败诊断展开在被点的那一行下面，
 * 不放在页底——四十行的表，点第三行却要滚到最下面才看得到日志。
 *
 * 配置变更历史按环境看，自带环境选择：谁在什么时候把哪个字段从什么改成了什么。
 */

import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, ChevronRight, Circle, Loader2, RotateCcw, ScrollText, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { ApiError, apiRequest } from '@/lib/api';
import { resolveReleaseSteps } from '@/lib/releaseSteps';
import { releaseActorLabel } from '@/lib/releaseProvenance';
import { cleanReleaseLog } from '@/lib/releaseActivity';
import { FailureDiagnosis } from './FailureDiagnosis';
import { ReleaseRunTable } from './ReleaseActivity';
import { formatDateTime } from './shared';
import type { CenterRow, ReleaseRun, ReleaseTargetChange } from './types';
import { RELEASE_CHANGE_KIND_LABELS, isReleaseFailed } from './types';

export interface EvidenceSectionProps {
  refreshVersion?: number;
  /** 配置变更历史看的是哪个环境。 */
  row: CenterRow;
  rows: CenterRow[];
  /** 全部环境的发布记录，按 run.targetId 归属到各自环境。 */
  runs: ReleaseRun[];
  commitMeta: Record<string, { subject?: string }>;
  nowMs: number;
  filter: 'all' | 'failed';
  onFilter: (next: 'all' | 'failed') => void;
  onSelectEnv: (targetId: string) => void;
  onInspect: (targetId: string) => void;
  onRollback: (run: ReleaseRun) => void;
  onRetry: (run: ReleaseRun) => void;
  retryingRunId: string;
}

const PAGE_SIZE = 40;

export function EvidenceSection({
  row, rows, runs, commitMeta, nowMs, filter, onFilter, onSelectEnv, onInspect, onRollback, onRetry, retryingRunId, refreshVersion = 0,
}: EvidenceSectionProps): JSX.Element {
  const [openLogId, setOpenLogId] = useState('');
  const [diagnosedId, setDiagnosedId] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [envId, setEnvId] = useState('');
  const [actor, setActor] = useState('');
  const envOptions = [...new Set(runs.map((run) => run.targetId))]
    .map((id) => ({ id, name: rows.find((item) => item.target.id === id)?.target.name || `已归档的环境 ${id}` }));
  const actorOptions = [...new Set(runs.map((run) => releaseActorLabel(run.operator)))].sort((a, b) => a.localeCompare(b));
  const scoped = runs.filter((run) => (!envId || run.targetId === envId) && (!actor || releaseActorLabel(run.operator) === actor));
  const visible = filter === 'failed' ? scoped.filter((run) => isReleaseFailed(run.status)) : scoped;
  const failedCount = scoped.filter((run) => isReleaseFailed(run.status)).length;
  // 切项目后旧的环境或发布人不在新数据里，留着会让列表莫名其妙地空着。
  useEffect(() => {
    if (envId && !runs.some((run) => run.targetId === envId)) setEnvId('');
    if (actor && !runs.some((run) => releaseActorLabel(run.operator) === actor)) setActor('');
  }, [runs, envId, actor]);
  const [changes, setChanges] = useState<ReleaseTargetChange[]>([]);
  const [changesError, setChangesError] = useState('');
  const [changesLoading, setChangesLoading] = useState(false);
  const loadedTarget = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setChangesLoading(true);
    setChangesError('');
    apiRequest<{ changes: ReleaseTargetChange[] }>(
      `/api/releases/targets/${encodeURIComponent(row.target.id)}/changes?limit=20`,
    )
      .then((res) => { if (!cancelled) { loadedTarget.current = row.target.id; setChanges(res.changes || []); } })
      .catch((err) => {
        if (cancelled) return;
        if (loadedTarget.current !== row.target.id) setChanges([]);
        setChangesError(err instanceof ApiError ? err.message : String(err));
      })
      .finally(() => { if (!cancelled) setChangesLoading(false); });
    return () => { cancelled = true; };
  }, [row.target.id, refreshVersion]);

  return (
    <div className="flex min-w-0 flex-col gap-4">
    <section className="cds-surface-raised cds-hairline overflow-hidden rounded-[0.875rem] border" aria-label="发布记录">
      <div className="flex flex-wrap items-center gap-2 px-[1.125rem] py-3">
        {([['all', '全部', scoped.length], ['failed', '失败', failedCount]] as const).map(([key, label, count]) => (
          <button
            key={key}
            type="button"
            aria-pressed={filter === key}
            onClick={() => onFilter(key)}
            className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[0.7812rem] ${
              filter === key ? 'bg-[hsl(var(--surface-sunken))] font-semibold' : 'text-muted-foreground hover:bg-[hsl(var(--surface-sunken))]'
            }`}
          >
            {label} <span className="cds-ident">{count}</span>
          </button>
        ))}
        <span className="flex-1" />
        {envOptions.length > 1 ? <RecordFilter label="环境" all="全部环境" value={envId} onChange={setEnvId} options={envOptions} /> : null}
        {actorOptions.length > 1 ? <RecordFilter label="发布人" all="全部发布人" value={actor} onChange={setActor} options={actorOptions.map((name) => ({ id: name, name }))} /> : null}
      </div>

      {visible.length === 0 ? (
        <p className="border-t border-[hsl(var(--hairline)/0.6)] px-[1.125rem] py-6 text-xs text-muted-foreground">
          {runs.length === 0 ? '还没有发布记录' : filter === 'failed' ? '没有失败的发布' : '没有符合条件的发布记录'}
        </p>
      ) : (
        <ReleaseRunTable
          runs={visible.slice(0, limit)}
          rows={rows}
          commitMeta={commitMeta}
          nowMs={nowMs}
          actionsWidth="17rem"
          onSelect={onInspect}
          actions={(run, owner) => {
            const failed = isReleaseFailed(run.status);
            // 「不是失败」不等于「成功」：还在跑的发布不能当作回滚的落点。
            const succeeded = run.status === 'success' || run.status === 'rollback_success';
            const diagnosed = diagnosedId === run.releaseId;
            const logOpen = openLogId === run.releaseId;
            return <>
              {failed ? (
                <Button variant="outline" size="sm" aria-expanded={diagnosed} onClick={() => setDiagnosedId(diagnosed ? '' : run.releaseId)} className="border-bad/40 text-bad">
                  <ChevronRight className={diagnosed ? 'rotate-90 transition-transform' : 'transition-transform'} />
                  失败原因
                </Button>
              ) : null}
              {owner?.canRollback && succeeded && owner.currentCommit !== run.commitSha ? (
                <Button variant="outline" size="sm" onClick={() => onRollback(run)}><RotateCcw />回滚到此版本</Button>
              ) : null}
              <Button variant="outline" size="sm" aria-expanded={logOpen} onClick={() => setOpenLogId(logOpen ? '' : run.releaseId)} className={logOpen ? 'bg-[hsl(var(--surface-sunken))]' : undefined}>
                <ScrollText />日志
              </Button>
            </>;
          }}
          detail={(run, owner) => <>
            {diagnosedId === run.releaseId ? (
              <li className="border-t border-[hsl(var(--hairline)/0.6)] bg-[hsl(var(--surface-sunken))] px-[1.125rem] py-3">
                <FailureDiagnosis
                  run={run}
                  row={owner}
                  retrying={retryingRunId === run.releaseId}
                  canRollback={Boolean(owner?.canRollback)}
                  onRetry={onRetry}
                  onRollback={onRollback}
                />
              </li>
            ) : null}
            {openLogId === run.releaseId ? (
              <li data-release-log={run.releaseId} className="border-t border-[hsl(var(--hairline)/0.6)] bg-[hsl(var(--surface-sunken))] px-[1.125rem] py-3">
                <RunSteps run={run} />
                <pre className="m-0 mt-2.5 max-h-[24rem] overflow-auto whitespace-pre-wrap break-words rounded-[0.5625rem] bg-[hsl(var(--surface-base))] px-3 py-2.5 cds-ident text-xs leading-[1.75]">
                  {run.logs && run.logs.length > 0
                    ? cleanReleaseLog(run.logs.map((log) => `${new Date(log.at).toLocaleTimeString()} ${log.message}`).join('\n'))
                    : '没有日志'}
                </pre>
              </li>
            ) : null}
          </>}
        />
      )}
      {visible.length > limit ? (
        <div className="border-t border-[hsl(var(--hairline)/0.6)] px-[1.125rem] py-2.5 text-center">
          <Button variant="ghost" size="sm" onClick={() => setLimit((value) => value + PAGE_SIZE)}>再显示 {Math.min(PAGE_SIZE, visible.length - limit)} 条</Button>
        </div>
      ) : null}
    </section>

    <section className="cds-surface-raised cds-hairline overflow-hidden rounded-[0.875rem] border" aria-label="配置变更历史">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[hsl(var(--hairline)/0.6)] px-[1.125rem] py-3">
        <h2 className="text-sm font-bold">配置变更历史</h2>
        <RecordFilter label="变更历史的环境" value={row.target.id} onChange={onSelectEnv} options={rows.map((item) => ({ id: item.target.id, name: item.target.name }))} />
      </div>
      {changesError && loadedTarget.current === row.target.id ? <p role="alert" className="px-[1.125rem] py-2 text-xs text-bad">变更历史刷新失败，保留上次结果：{changesError}</p> : null}
      {changesLoading && loadedTarget.current !== row.target.id ? <ContentLoading label="读取变更历史" variant="table" /> : changesError && loadedTarget.current !== row.target.id ? (
        <p className="px-[1.125rem] py-6 text-xs text-muted-foreground">变更历史暂时读不到：{changesError}</p>
      ) : changes.length === 0 ? (
        <p className="px-[1.125rem] py-6 text-xs text-muted-foreground">没有配置变更</p>
      ) : (
        <div>
          {changes.map((change, index) => (
            <div
              key={change.id || `${change.at}-${index}`}
              className="grid gap-x-3 gap-y-1 border-b border-[hsl(var(--hairline)/0.6)] px-[1.125rem] py-[0.8125rem] text-[0.7812rem] md:grid-cols-[9.375rem_minmax(0,1fr)]"
            >
              <span className="cds-ident text-[0.7188rem] text-muted-foreground">{formatDateTime(change.at)}</span>
              <div className="min-w-0">
                <div className="font-semibold">
                  {RELEASE_CHANGE_KIND_LABELS[change.kind] || change.kind}
                  {change.reason ? <span className="font-normal text-muted-foreground"> · {change.reason}</span> : null}
                </div>
                <div className="mt-0.5 text-[0.6875rem] text-muted-foreground">{change.actor || '-'}</div>
                {/* 明细逐条列 before → after：只写「配置更新」四个字等于把这一栏的价值全丢了。 */}
                {(change.changes || []).length > 0 ? (
                  <ul className="mt-1 flex flex-col gap-0.5">
                    {change.changes.map((field) => (
                      <li key={field.path} className="text-[0.7188rem] text-muted-foreground">
                        <span className="text-foreground">{field.label}</span>
                        <span className="cds-ident">{`：${field.before || '空'} → ${field.after || '空'}`}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
    </div>
  );
}

function RecordFilter({ label, all, value, onChange, options }: {
  label: string; all?: string; value: string; onChange: (value: string) => void; options: Array<{ id: string; name: string }>;
}): JSX.Element {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className="h-8 max-w-[11rem] rounded-[0.4375rem] border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2 text-[0.7188rem]"
    >
      {all ? <option value="">{all}</option> : null}
      {options.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
    </select>
  );
}

/** 这次发布跑到了哪一步。稿子的 §6 只有日志，但步骤是既有页面上真有的证据。 */
function RunSteps({ run }: { run: ReleaseRun }): JSX.Element {
  const progress = resolveReleaseSteps(run);
  return (
    <div className="grid gap-1.5 sm:grid-cols-2 xl:grid-cols-3">
      {progress.steps.map((step, index) => (
        <div
          key={step.id}
          className="flex items-center gap-2 rounded-[0.5625rem] border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2.5 py-1.5 text-[0.75rem]"
        >
          {step.state === 'done' ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-ok" />
            : step.state === 'failed' ? <XCircle className="h-3.5 w-3.5 shrink-0 text-bad" />
              : step.state === 'running' ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-info" />
                : <Circle className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
          <span className="cds-ident shrink-0 text-[0.6562rem] text-muted-foreground">{index + 1}/{progress.total}</span>
          <span className="min-w-0 truncate">{step.label}</span>
        </div>
      ))}
    </div>
  );
}
