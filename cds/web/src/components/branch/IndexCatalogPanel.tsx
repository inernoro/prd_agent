/*
 * IndexCatalogPanel — 待建索引：清单 vs 库里实际索引，人点确定后由 CDS 代为执行。
 *
 * 替代「由有库权限的人用 mongosh 手动跑 scripts/mongodb-indexes.js」。
 * 程序启动时仍不建索引（no-auto-index）；这里也不进部署链路，只在有人点确定时执行。
 *
 * 数据源：GET /api/branches/:id/index-plan（只读比对）
 *        POST /api/branches/:id/index-plan/apply（确认执行，后台逐条建）
 *        GET /api/index-apply-jobs/:jobId（进度）、GET /api/branches/:id/index-apply-audits（记录）
 * 挂载点：分支抽屉「配置检查器」里，紧挨库探测。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Database, Loader2, RefreshCw } from 'lucide-react';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { Button } from '@/components/ui/button';
import { apiRequest, ApiError } from '@/lib/api';

export interface IndexPlanItem {
  id: string;
  collection: string;
  name: string;
  keys: Record<string, unknown>;
  options?: { partialFilterExpression?: Record<string, unknown>; expireAfterSeconds?: number };
  unique: boolean;
  status: 'present' | 'missing' | 'conflict' | 'error';
  collectionExists: boolean;
  docCount: number;
  impact: 'none' | 'small' | 'medium' | 'large';
  impactText: string;
  blocked: boolean;
  blockedReason?: string;
  nextStep?: string;
  duplicateCheck?: 'clean' | 'duplicates' | 'failed';
}

export interface IndexPlan {
  branchId: string;
  dbName: string;
  checkedAt: string;
  catalogPath: string;
  catalogSha?: string;
  catalogSource?: 'published' | 'branch' | 'project';
  revision: string;
  catalogError: string | null;
  totals: { declared: number; present: number; missing: number; ready: number; blocked: number };
  items: IndexPlanItem[];
  otherSteps: Array<{ op: string; collections: string[] }>;
  headline: string;
}

export interface IndexApplyJob {
  id: string;
  actor: string;
  confirmedAt: string;
  finishedAt?: string;
  status: 'running' | 'done' | 'partial' | 'failed';
  summary?: string;
  items: Array<{ id: string; status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'; reason?: string; durationMs?: number }>;
}

const ITEM_STATUS_LABEL: Record<IndexApplyJob['items'][number]['status'], string> = {
  pending: '排队', running: '正在建', done: '已建好', failed: '失败', skipped: '跳过',
};

function keysText(keys: Record<string, unknown>): string {
  return Object.entries(keys).map(([k, v]) => `${k}:${String(v)}`).join(', ');
}

type LoadState =
  | { status: 'idle' }
  | { status: 'loading'; startedAt: number }
  | { status: 'ok'; plan: IndexPlan }
  | { status: 'error'; message: string };

export function IndexCatalogPanel({ branchId, onToast }: { branchId: string; onToast?: (m: string) => void }): JSX.Element {
  // 分支切换重新挂载，旧库的检查结果、勾选与正在确认的操作不能带到另一个库。
  return <BranchIndexes key={branchId} branchId={branchId} onToast={onToast} />;
}

function BranchIndexes({ branchId, onToast }: { branchId: string; onToast?: (m: string) => void }): JSX.Element {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState('');
  const sending = useRef(false);
  const [state, setState] = useState<LoadState>({ status: 'idle' });
  const [elapsed, setElapsed] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [job, setJob] = useState<IndexApplyJob | null>(null);
  const [audits, setAudits] = useState<IndexApplyJob[]>([]);

  const loadAudits = useCallback(async () => {
    try {
      const r = await apiRequest<{ audits: IndexApplyJob[] }>(`/api/branches/${encodeURIComponent(branchId)}/index-apply-audits`);
      setAudits(r.audits);
    } catch { /* 记录读不到不影响主流程 */ }
  }, [branchId]);

  const load = useCallback(async () => {
    setConfirming(false);
    setFailure('');
    setSelected(new Set());
    setQuery('');
    setState({ status: 'loading', startedAt: Date.now() });
    try {
      const plan = await apiRequest<IndexPlan>(`/api/branches/${encodeURIComponent(branchId)}/index-plan`);
      if (plan.branchId !== branchId || !plan.revision) throw new Error('检查结果已过期，请刷新页面后重试。');
      setState({ status: 'ok', plan });
    } catch (err) {
      setState({ status: 'error', message: err instanceof ApiError ? err.message : String(err) });
    }
    void loadAudits();
  }, [branchId, loadAudits]);

  useEffect(() => {
    if (state.status !== 'loading') { setElapsed(0); return undefined; }
    const startedAt = state.startedAt;
    const t = window.setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 500);
    return () => window.clearInterval(t);
  }, [state]);

  useEffect(() => { void loadAudits(); }, [loadAudits]);

  // 执行中轮询进度；结束后自动重新检查，让清单当场变化
  useEffect(() => {
    if (!job || job.status !== 'running') return undefined;
    let closed = false;
    let polling = false;
    const t = window.setInterval(async () => {
      if (closed || polling) return;
      polling = true;
      try {
        const next = await apiRequest<IndexApplyJob>(`/api/index-apply-jobs/${encodeURIComponent(job.id)}`);
        if (closed) return;
        setJob(next);
        if (next.status !== 'running') {
          onToast?.(`建索引结束：${next.summary ?? ''}`);
          void load();
        }
      } catch { /* 下一轮再取 */ } finally { polling = false; }
    }, 1500);
    return () => { closed = true; window.clearInterval(t); };
  }, [job, load, onToast]);

  const ready = useMemo(() => (state.status === 'ok' ? state.plan.items.filter((i) => !i.blocked && i.status === 'missing') : []), [state]);
  const blocked = useMemo(() => (state.status === 'ok' ? state.plan.items.filter((i) => i.blocked) : []), [state]);
  const pending = state.status === 'ok' ? state.plan.items : [];
  const match = query.trim().toLowerCase();
  const visible = pending.filter(i => i.id.toLowerCase().includes(match));
  const available = ready.filter(i => i.id.toLowerCase().includes(match));
  const chosen = ready.filter(i => selected.has(i.id));
  const locked = confirming || submitting || job?.status === 'running' || (state.status === 'ok' && !!state.plan.catalogError);
  const toggle = (ids: string[], checked: boolean) => {
    if (locked) return;
    setSelected(prev => {
      const next = new Set(prev);
      for (const id of ids) { if (checked) next.add(id); else next.delete(id); }
      return next;
    });
  };
  const hasLarge = chosen.some((i) => i.impact === 'large');

  const apply = async () => {
    if (!confirming || sending.current || !chosen.length || state.status !== 'ok' || state.plan.catalogError) return;
    sending.current = true;
    setSubmitting(true);
    setFailure('');
    try {
      const started = await apiRequest<IndexApplyJob>(`/api/branches/${encodeURIComponent(branchId)}/index-plan/apply`, {
        method: 'POST', body: { ids: chosen.map(i => i.id), revision: state.plan.revision },
      });
      setSelected(new Set());
      setJob(started);
      if (started.status !== 'running') void load();
    } catch (err) {
      setFailure(err instanceof ApiError ? err.message : '提交结果未确认，请先检查执行记录。');
      setSelected(new Set());
      void loadAudits();
    } finally {
      setConfirming(false);
      sending.current = false;
      setSubmitting(false);
    }
  };

  const running = job?.status === 'running';
  const doneCount = job ? job.items.filter((i) => i.status === 'done' || i.status === 'failed').length : 0;
  const todoCount = job ? job.items.filter((i) => i.status !== 'skipped').length : 0;

  return (
    <section className="rounded-md border border-[hsl(var(--hairline))] bg-card px-4 py-3" data-index-catalog-panel={branchId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          <Database className="h-3.5 w-3.5" />
          MongoDB 待建索引
        </div>
        <Button size="sm" variant={state.status === 'idle' ? 'outline' : 'ghost'} onClick={() => void load()} disabled={state.status === 'loading' || submitting || running} title="对照索引清单检查库里缺哪些索引（只读）">
          {state.status === 'idle' ? '检查' : <RefreshCw className={state.status === 'loading' ? 'animate-spin' : ''} />}
        </Button>
      </div>

      {state.status === 'idle' ? (
        <div className="mt-2 text-xs text-muted-foreground">点「检查」对照 scripts/mongodb-indexes.js 看这条分支的库缺哪些索引。只读，不会建任何东西。</div>
      ) : null}
      {state.status === 'loading' ? (
        <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
          <ContentLoading variant="inline" label="比对索引" className="w-8 shrink-0" />
          正在读清单、逐个集合比对索引并检查唯一索引的重复数据…已等待 {elapsed}s（小库数秒，大表查重可能 1 分钟）
        </div>
      ) : null}
      {state.status === 'error' ? (
        <div className="mt-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{state.message}</div>
      ) : null}

      {state.status === 'ok' ? (
        <div className="mt-2 space-y-2" data-index-plan-missing={state.plan.totals.missing}>
          <div className="text-sm text-foreground">{state.plan.headline}</div>
          <div className="text-[0.6875rem] text-muted-foreground">
            库 {state.plan.dbName} · 清单 {state.plan.totals.declared} 条，已建 {state.plan.totals.present} 条 · {new Date(state.plan.checkedAt).toLocaleString('zh-CN')} 检查
            {state.plan.catalogSha && state.plan.catalogSource && <span data-index-catalog-source={state.plan.catalogSource}>
              {' · '}{state.plan.catalogSource === 'published' ? '随 CDS 发布的主干清单' : state.plan.catalogSource === 'branch' ? '分支工作区清单' : '项目目录清单'}
              {' '}<code>{state.plan.catalogSha}</code>
            </span>}
          </div>

          {failure && <p role="alert" className="break-words text-xs text-destructive">{failure}</p>}
          {pending.length > 0 && <div className="flex flex-wrap items-center gap-2 text-xs">
            <input type="search" value={query} onChange={e => setQuery(e.currentTarget.value)} disabled={submitting}
              aria-label="筛选集合或索引名" placeholder="筛选集合或索引名"
              className="h-8 min-w-0 flex-1 basis-40 rounded-md border border-[hsl(var(--hairline))] bg-transparent px-2" />
            <span aria-live="polite">已选 {chosen.length} / {ready.length}</span>
            <Button size="sm" variant="ghost" disabled={locked || available.length === 0}
              onClick={() => toggle(available.map(i => i.id), true)}>选中当前可建项</Button>
            <Button size="sm" variant="ghost" disabled={locked || chosen.length === 0}
              onClick={() => setSelected(new Set())}>清空选择</Button>
          </div>}
          {pending.length > 0 && !visible.length && <p className="text-xs text-muted-foreground">没有匹配的索引</p>}
          {visible.length > 0 ? (
            <div className="max-h-[50vh] min-w-0 overflow-auto">
              <table className="block w-full table-fixed text-xs [&_td]:break-words lg:table">
                <colgroup className="hidden lg:table-column-group"><col className="w-[30%]" /><col className="w-[16%]" /><col className="w-[24%]" /><col className="w-[30%]" /></colgroup>
                <thead className="hidden lg:table-header-group">
                  <tr className="text-left text-muted-foreground">
                    <th className="py-1 pr-3 font-medium">集合 / 索引</th>
                    <th className="py-1 pr-3 font-medium">文档数 · 唯一</th>
                    <th className="py-1 pr-3 font-medium">预计影响</th>
                    <th className="py-1 font-medium">能否直接建</th>
                  </tr>
                </thead>
                <tbody className="block lg:table-row-group">
                  {visible.map((i) => {
                    const progress = job?.items.find((x) => x.id === i.id);
                    return (
                      <tr key={i.id} className="block border-t border-[hsl(var(--hairline))]/60 align-top [&_td]:block lg:table-row lg:[&_td]:table-cell" data-index-item={i.id} data-index-blocked={i.blocked ? 'true' : 'false'}>
                        <td className="py-1.5 pr-3">
                          <label className="flex min-w-0 items-start gap-2">
                            <input type="checkbox" aria-label={i.id} className="mt-0.5 size-4 shrink-0"
                              checked={selected.has(i.id)} disabled={locked || i.blocked || i.status !== 'missing'}
                              onChange={e => toggle([i.id], e.currentTarget.checked)} />
                            <span className="min-w-0 font-mono [overflow-wrap:anywhere]">
                              {i.collection}
                              <span className="block text-[0.6875rem] text-muted-foreground">{i.name} · {keysText(i.keys)}</span>
                              {i.options?.partialFilterExpression && <span className="block">仅 {JSON.stringify(i.options.partialFilterExpression)}</span>}
                              {i.options?.expireAfterSeconds != null && <span className="block text-warn">自动过期 {i.options.expireAfterSeconds} 秒</span>}
                            </span>
                          </label>
                        </td>
                        <td className="py-1.5 pr-3">
                          <div>{i.collectionExists ? i.docCount.toLocaleString('zh-CN') : '集合未建'}</div>
                          <div className="text-[0.6875rem] text-muted-foreground">
                            {i.unique ? (i.duplicateCheck === 'duplicates' ? '唯一 · 有重复' : i.duplicateCheck === 'failed' ? '唯一 · 查重失败' : '唯一 · 无重复') : '普通'}
                          </div>
                        </td>
                        <td className={`py-1.5 pr-3 ${i.impact === 'large' ? 'text-warn' : 'text-muted-foreground'}`}>{i.impactText}</td>
                        <td className="py-1.5">
                          {progress ? (
                            <div className={progress.status === 'failed' ? 'text-destructive' : progress.status === 'done' ? 'text-ok' : 'text-foreground'}>
                              {progress.status === 'running' ? <Loader2 className="mr-1 inline h-3 w-3 animate-spin" /> : null}
                              {ITEM_STATUS_LABEL[progress.status]}{progress.reason ? `：${progress.reason}` : ''}
                            </div>
                          ) : i.blocked ? (
                            <div>
                              <div className="text-destructive">不能直接建：{i.blockedReason}</div>
                              {i.nextStep ? <div className="mt-0.5 text-[0.6875rem] text-muted-foreground">下一步：{i.nextStep}</div> : null}
                            </div>
                          ) : (
                            <div className="text-foreground">可以建</div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}

          {state.plan.otherSteps.length > 0 ? (
            <div className="text-[0.6875rem] text-muted-foreground">
              清单里另有 {state.plan.otherSteps.length} 类数据修补 / 旧索引清理步骤（{state.plan.otherSteps.map((s) => s.op).join('、')}），CDS 不代为执行，见 doc/guide.platform.mongodb-indexes.md。
            </div>
          ) : null}

          {ready.length > 0 && !running ? (
            confirming ? (
              <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-3 py-2 text-xs">
                <div className="text-foreground">
                  将在库 {state.plan.dbName} 上建 {chosen.length} 条索引{blocked.length ? `，${blocked.length} 条被拦下的不会建` : ''}。
                  {hasLarge ? ' 其中有大表，建索引期间会占用 IO / CPU。' : ''}执行前会再检查一次，结果写入执行记录。
                </div>
                <ul className="mt-2 max-h-40 overflow-auto font-mono [overflow-wrap:anywhere]" data-index-confirmed-items>
                  {chosen.map(i => <li key={i.id}>{i.id}{i.unique ? ' · 唯一' : ''}{i.options?.expireAfterSeconds != null ? ' · 自动过期' : ''}</li>)}
                </ul>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button size="sm" onClick={() => void apply()} disabled={submitting} data-index-apply-confirm>
                    {submitting ? '正在复核目标库…' : '确定，开始建'}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={submitting} onClick={() => setConfirming(false)}>取消</Button>
                </div>
              </div>
            ) : (
              <Button size="sm" disabled={locked || !chosen.length} onClick={() => setConfirming(true)} data-index-apply-open>复核所选 {chosen.length} 条索引</Button>
            )
          ) : null}
        </div>
      ) : null}

      {job ? (
        <div className="mt-2 text-xs text-muted-foreground" data-index-job-status={job.status}>
          {running ? `正在建索引：${doneCount} / ${todoCount}，逐条执行，大表会久一些` : `本次执行：${job.summary ?? job.status}`}
        </div>
      ) : null}

      {audits.length > 0 ? (
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer text-muted-foreground">执行记录（{audits.length}）</summary>
          <ul className="mt-1 space-y-1">
            {audits.map((a) => (
              <li key={a.id} className="text-muted-foreground">
                {new Date(a.confirmedAt).toLocaleString('zh-CN')} · {a.actor} 确认 · {a.status === 'running' ? '进行中' : a.summary ?? a.status}
                <span className="ml-1 font-mono">{a.items.filter((x) => x.status === 'done').map((x) => x.id).join(', ')}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
