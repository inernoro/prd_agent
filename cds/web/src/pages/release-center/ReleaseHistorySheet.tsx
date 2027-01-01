/**
 * 发布历史：一个项目的全部发布，可筛选、可翻页、每条可预览。
 * 超过保留期的标成「只剩摘要」；完整原文在归档里。列表走分页接口 GET /api/releases/history，只回摘要，不带日志。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { Dialog, DialogBody, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { calmOpen, SHEET } from '@/pages/release-hub/dialogKit';
import { spanMs, spanText } from '@/pages/release-hub/hubModel';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/api';
import { runActor, type ArchivedReleaseRun } from './RunPreview';
import type { ReleaseCommitMeta } from './types';
import { isReleaseFailed } from './types';

interface HistoryResponse {
  total: number;
  nextCursor: string | null;
  retention?: { keepPerTarget: number; keepLogsDays: number; prunedSummaryKept: boolean };
  runs: ArchivedReleaseRun[];
}

export type StatusFilter = '' | 'success' | 'failed';

const took = (run: ArchivedReleaseRun): string => { const ms = spanMs(run.startedAt, run.finishedAt); return ms === undefined ? '' : spanText(ms); };
function dayLabel(iso: string): string {
  const d = new Date(iso); const today = new Date();
  const diff = Math.floor((new Date(today.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000);
  if (diff === 0) return '今天';
  if (diff === 1) return '昨天';
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}
function clock(iso: string): string { const d = new Date(iso); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }

export function ReleaseHistorySheet({ projectId, targets, liveReleaseIds, commitMeta, initialTargetId, initialStatus, onPreview, onClose }: {
  projectId: string;
  targets: Array<{ id: string; name: string }>;
  /** 各环境当前线上的 releaseId，用来标「线上」 */
  liveReleaseIds: Set<string>;
  commitMeta: Record<string, ReleaseCommitMeta>;
  initialTargetId?: string;
  /** 从「最近发布」的「只看失败」进来时预先筛好 */
  initialStatus?: StatusFilter;
  onPreview: (run: ArchivedReleaseRun) => void;
  onClose: () => void;
}): JSX.Element {
  const [target, setTarget] = useState(initialTargetId ?? '');
  const [status, setStatus] = useState<StatusFilter>(initialStatus ?? '');
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [data, setData] = useState<HistoryResponse | null>(null);
  const [runs, setRuns] = useState<ArchivedReleaseRun[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const session = useRef(0);

  useEffect(() => { const t = window.setTimeout(() => setDebounced(query.trim()), 250); return () => window.clearTimeout(t); }, [query]);

  const load = useCallback(async (cursor?: string) => {
    const mine = cursor ? session.current : ++session.current;
    setLoading(true); setError('');
    const params = new URLSearchParams({ project: projectId });
    if (target) params.set('target', target);
    if (status) params.set('status', status);
    if (debounced) params.set('q', debounced);
    if (cursor) params.set('cursor', cursor);
    try {
      const res = await apiRequest<HistoryResponse>(`/api/releases/history?${params}`);
      if (mine !== session.current) return;
      setData(res);
      setRuns((current) => (cursor ? [...current, ...res.runs] : res.runs));
    } catch (err) {
      if (mine === session.current) setError(err instanceof Error ? err.message : String(err));
    } finally { if (mine === session.current) setLoading(false); }
  }, [projectId, target, status, debounced]);

  useEffect(() => { void load(); }, [load]);

  const groups = useMemo(() => {
    const out: Array<{ day: string; items: ArchivedReleaseRun[] }> = [];
    for (const run of runs) {
      const day = dayLabel(run.startedAt);
      if (out.at(-1)?.day !== day) out.push({ day, items: [] });
      out.at(-1)!.items.push(run);
    }
    return out;
  }, [runs]);
  const retention = data?.retention;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent frame aria-describedby={undefined} onOpenAutoFocus={calmOpen} className={`${SHEET} cds-surface-raised cds-hairline outline-none max-w-5xl`} style={{ width: 'calc(100% - 1rem)', height: 'round(down, min(88dvh, 54rem), 1px)' }}>
        <div className="flex shrink-0 flex-col gap-2.5 border-b border-[hsl(var(--hairline))] py-4 pl-5 pr-14" data-history-ready={data ? data.total : undefined}>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
            <DialogTitle className="text-lg font-semibold leading-6">发布历史</DialogTitle>
            <span className="text-xs text-muted-foreground">{data ? `共 ${data.total} 次` : '读取中'}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select aria-label="环境" value={target} onChange={(e) => setTarget(e.target.value)}
              className="min-h-9 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2 max-sm:min-h-11">
              <option value="">全部环境</option>
              {targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <div role="radiogroup" aria-label="结果" className="flex gap-0.5 rounded-md border border-[hsl(var(--hairline))] p-0.5">
              {([['', '全部'], ['success', '成功'], ['failed', '失败']] as Array<[StatusFilter, string]>).map(([key, label]) => (
                <button key={key || 'all'} type="button" role="radio" data-status={key || 'all'} aria-checked={status === key} onClick={() => setStatus(key)}
                  className={`min-h-9 rounded-[0.3rem] px-3 outline-none max-sm:min-h-11 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 ${status === key ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground'}`}>{label}</button>
              ))}
            </div>
            <label className="flex min-h-9 min-w-0 flex-1 basis-48 max-sm:min-h-11 items-center gap-2 rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2.5 focus-within:border-[hsl(var(--hairline-strong))]">
              <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="提交号、版本号、发布单号或操作人" aria-label="搜索发布历史" className="min-w-0 flex-1 bg-transparent outline-none max-sm:text-[1.1765rem]" />
            </label>
          </div>
        </div>
        <DialogBody className="p-0">
          {error ? <div role="alert" className="m-4 rounded-md border border-bad/30 bg-bad-soft px-3 py-2 text-sm text-bad">读取历史失败：{error} <Button variant="outline" size="sm" onClick={() => void load()}>重试</Button></div> : null}
          {!error && data && runs.length === 0 ? <p className="p-6 text-sm text-muted-foreground">没有符合条件的发布。</p> : null}
          <div className="px-4 pb-4">
            {groups.map((group) => (
              <section key={group.day} aria-label={group.day}>
                <h3 className="sticky top-0 z-[1] -mx-4 border-b border-[hsl(var(--hairline)/0.6)] bg-[hsl(var(--surface-raised))] px-4 py-1.5 text-[0.6875rem] font-medium text-muted-foreground">{group.day}</h3>
                <ul className="divide-y divide-[hsl(var(--hairline)/0.6)]">
                  {group.items.map((run) => {
                    const failed = isReleaseFailed(run.status);
                    const live = liveReleaseIds.has(run.releaseId);
                    const pruned = run.archive?.location === 'pruned';
                    return (
                      <li key={run.releaseId} data-release-id={run.releaseId}>
                        <button type="button" data-action="preview-run" onClick={() => onPreview(run)}
                          className="grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-1 py-2.5 text-left hover:bg-[hsl(var(--surface-sunken))] sm:grid-cols-[3rem_auto_minmax(0,1fr)_auto_auto]">
                          <span className="cds-ident text-[0.6875rem] text-muted-foreground max-sm:hidden">{clock(run.startedAt)}</span>
                          <span className={`h-2 w-2 rounded-full ${failed ? 'bg-bad' : live ? 'bg-primary' : 'bg-ok'}`} aria-label={failed ? '失败' : live ? '线上' : '成功'} />
                          <span className="min-w-0">
                            <span className="block truncate text-xs"><span className="cds-ident font-medium">{run.commitSha.slice(0, 7)}</span> {commitMeta[run.commitSha]?.subject || run.subject || ''}{failed && run.failureReason ? <span className="text-bad"> · {run.failureReason}</span> : null}</span>
                            <span className="block truncate cds-ident text-[0.6875rem] text-muted-foreground">
                              {targets.find((t) => t.id === run.targetId)?.name || run.targetName || run.targetId} · {runActor(run)}{run.orderNumber ? ` · #${run.orderNumber}` : ''}{took(run) ? ` · ${took(run)}` : ''}
                              <span className="sm:hidden"> · {clock(run.startedAt)}</span>
                            </span>
                          </span>
                          <span className={`shrink-0 text-[0.6875rem] ${failed ? 'text-bad' : live ? 'text-primary' : 'text-ok'}`}>{failed ? '失败' : live ? '线上' : '成功'}</span>
                          <span className="shrink-0 text-[0.6875rem] text-muted-foreground max-sm:col-start-3 max-sm:row-start-2 max-sm:text-right" title={pruned ? '超过保留期：完整原文已清理，摘要和关键行保留' : '完整原文在归档里'}>
                            {pruned ? '只剩摘要' : '可看原文'}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
            {data?.nextCursor ? (
              <div className="flex justify-center py-3">
                <Button variant="outline" size="sm" disabled={loading} onClick={() => void load(data.nextCursor ?? undefined)}>
                  {loading ? '读取中' : `再看 20 条（还有 ${data.total - runs.length} 条）`}
                </Button>
              </div>
            ) : data && runs.length > 0 ? <p className="py-3 text-center text-[0.6875rem] text-muted-foreground">已经到最早一条</p> : null}
          </div>
        </DialogBody>
        {retention ? (
          <div className="shrink-0 border-t border-[hsl(var(--hairline))] px-4 py-2 text-[0.6875rem] text-muted-foreground">
            每个环境保留最近 {retention.keepPerTarget} 次、{retention.keepLogsDays} 天内的完整原文，更早的只留摘要。
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
