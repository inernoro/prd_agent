import { lazy, Suspense, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight, RefreshCw, Search, ShieldCheck, X } from 'lucide-react';
import { AppShell, ConsoleAuthContext, Crumb, TopBar, Workspace } from '@/components/layout/AppShell';
import { MonitorViewNav } from '@/components/layout/MonitorViewNav';
import { Button } from '@/components/ui/button';
import { ApiError, apiRequest } from '@/lib/api';
import { consoleAccountIdentity } from '@/lib/consoleIdentity';
import type {
  HealingAttempt, HealingIssue, HealingLive, HealingOverview, HealingSource, HealingState, InvestigationStatus,
} from '../../../../src/shared/healing';
import { deploymentReason, pastOnly } from '../../../../src/shared/healing';
import { HealingFlow, number, sourcesByKey, stageLabel, statesByKey } from './HealingFlow';
import { useSearchParams } from 'react-router-dom';
import { Dialog, DialogBody, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { issueTitle as title } from './healing-live';
import { HealingLivePanel } from './HealingLivePanel';
import './healing.css';

function RepairProgress({ stage, pr }: InvestigationStatus) {
  const labels = {
    queued: '等待编码 Agent 领取', diagnosing: '正在隔离环境复现', reproduced: '已复现，正在修复',
    verifying: '正在复验原断言', verified: '隔离验证通过，等待送审', submitting: '正在核对送审回执', submitted: '已提交修复提案',
    'needs-human': '自动处理已暂停，需人工核对',
  };
  return <p className="heal-subtle">{labels[stage]}
    {stage === 'submitted' && pr && Number.isSafeInteger(pr.number) && pr.number > 0 && <>
      {' · '}<a href={'https://github.com/inernoro/prd_agent/pull/' + pr.number} target="_blank" rel="noopener noreferrer">
        PR #{pr.number}</a> · {pr.sha.slice(0, 8)}
      {pr.proof && <> · {number(pr.proof.assertions)} 项复现断言已通过</>}
    </>}。线上恢复尚未核验。</p>;
}

const clock = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const when = (at?: number) => at === undefined ? '—' : clock.format(at);
const attemptStates: Record<HealingAttempt['status'], string> = {
  running: '诊断中', completed: '已诊断', failed: '执行失败', expired: '租约到期',
};

function headline({ totals: { byState }, collector }: HealingOverview) {
  if (collector.degraded || collector.dropped) return '采集或诊断出现异常，请检查存储和积压';
  if (collector.paused) return '诊断已暂停，仍在采集异常';
  if (byState['needs-human']) return '有问题达到重试上限，需要人工核对';
  if (byState.diagnosing) return 'Agent 正在读取脱敏证据';
  if (byState.queued) return '有问题正在等待只读诊断';
  if (byState.diagnosed) return '当前诊断队列已处理完，恢复情况仍需验证';
  if (byState.watching) return '低频异常正在观察，暂未达到诊断阈值';
  return '正在采集，尚未记录到异常';
}

function Loading() {
  return <div className="heal-loading" role="status" aria-label="正在读取自愈中心">
    <div /><div /><div /><div />
  </div>;
}

function useRead<T>(url: string | undefined, revision: number, onDenied: () => void, pollMs = 0, paused = false) {
  const [current, setCurrent] = useState<{ url: string; data?: T; error?: string; updatedAt?: number }>();
  const [busy, setBusy] = useState(false);
  const [cycle, setCycle] = useState(0);
  useEffect(() => {
    if (!url) { setCurrent(undefined); setBusy(false); return; }
    if (paused) { setBusy(false); return; }
    const controller = new AbortController();
    const { signal } = controller;
    const timeout = window.setTimeout(() => controller.abort('deadline'), 12_000);
    let cancelled = false;
    setBusy(true);
    void apiRequest<T>(url, { signal, retryTransient: false, headers: { 'X-CDS-Poll': 'true' } }).then(data => {
      if (!cancelled) setCurrent({ url, data, updatedAt: Date.now() });
    }).catch(error => {
      if (cancelled) return;
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        setCurrent(undefined);
        onDenied();
        return;
      }
      const missing = url.includes('/issues/') && error instanceof ApiError && error.status === 404;
      setCurrent(old => ({
        ...(old?.url === url && !missing ? old : {}), url,
        error: missing ? '这条问题已不在问题池中。' : '暂时无法读取诊断数据，请重试。',
      }));
    }).finally(() => {
      window.clearTimeout(timeout);
      if (!cancelled) setBusy(false);
    });
    return () => { cancelled = true; window.clearTimeout(timeout); controller.abort(); };
  }, [url, revision, onDenied, paused, cycle]);
  useEffect(() => {
    if (!pollMs || !url || paused || busy) return;
    const next = () => { if (!document.hidden) setCycle(c => c + 1); };
    const timer = window.setTimeout(next, pollMs);
    document.addEventListener('visibilitychange', next);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', next);
    };
  }, [url, pollMs, paused, busy, current, cycle]);
  return { current: current?.url === url ? current : undefined, busy };
}

function StateBadge({ state }: { state: HealingState }) {
  return <span className="heal-badge" data-state={state}>{statesByKey[state]}</span>;
}

function Attempt({ attempt }: { attempt: HealingAttempt }) {
  return <li>
    <div className="heal-split">
      <strong>第 {attempt.number} 次 · {attemptStates[attempt.status]}</strong>
      <time>{when(attempt.endedAt ?? attempt.startedAt)}</time>
    </div>
    <p>{attempt.agent} · 诊断时共 {number(attempt.observedCount)} 次异常</p>
    {attempt.status === 'running' && <p>最近心跳 {when(attempt.heartbeatAt)}</p>}
    {attempt.diagnosis && <details>
      <summary>查看当时的判断</summary>
      <p>{attempt.diagnosis.finding}</p><p>{attempt.diagnosis.evidence}</p><p>{attempt.diagnosis.nextStep}</p>
    </details>}
  </li>;
}

function Detail({ issue, onProject }: { issue: HealingIssue; onProject: (projectId: string) => void }) {
  const latest = issue.history.at(-1);
  const archived = pastOnly(issue);
  const reason = issue.source === 'deployment' && deploymentReason(issue.code);
  const afterClaim = issue.count - (issue.pastCount ?? 0) - (latest?.observedCount ?? 0);
  const result = issue.state === 'diagnosed' ? latest?.diagnosis : undefined;
  const prompt = {
    watching: '五分钟内出现三次同类异常后进入诊断队列。',
    queued: issue.attempts ? '上次诊断未完成，正在等待重试。' : '已归集，等待 Agent 领取。',
    diagnosing: 'Agent 正在分析本次领取时的证据。',
    diagnosed: '诊断已完成，尚未验证恢复。',
    'needs-human': '三次尝试均未完成，已停止自动重试，请人工核对。',
  };
  return <>
    <div className="heal-detail-heading">
      <div className="heal-split"><b className="heal-priority" data-rank={issue.priority}>P{issue.priority}</b>
        <span className="heal-badge" data-state={issue.state}>{stageLabel(issue)}</span></div>
      <h3>{title(issue)}</h3>
      <code>{issue.operation} · {issue.code}</code>
    </div>
    <section className="heal-diagnosis">
      <h4><ShieldCheck size={18} />{archived ? '历史观察' : result ? '只读诊断结果' : '诊断进度'}</h4>
      {!!issue.pastCount && <p>含 {number(issue.pastCount)} 次历史异常，未重放原操作。</p>}
      {archived ? reason && <><p>{reason.finding}</p><strong>建议核对</strong><p>{reason.nextStep}</p></>
        : <p>{result?.finding ?? prompt[issue.state]}</p>}
      {result && <><p className="heal-subtle">{result.evidence}</p><strong>建议核对</strong><p>{result.nextStep}</p></>}
      {!!issue.attempts && latest && afterClaim > 0 && <p>领取后又记录到 {number(afterClaim)} 次异常。</p>}
      {issue.nextAt !== undefined && <p>{issue.state === 'diagnosing' ? '租约到期' : '最早可领取'} {when(issue.nextAt)}</p>}
      {issue.lastSuccessAt !== undefined && <p>{issue.lastSuccessAt > issue.lastSeenAt
        ? issue.source === 'deployment' ? '同一分支后续部署成功，可能涉及其他版本' : '后续请求成功'
        : '上次成功后又出现失败'} · {when(issue.lastSuccessAt)}</p>}
      {issue.verifiedAt ? <p>原计划任务的产物或发布结果已核验恢复 · {when(issue.verifiedAt)}</p>
        : issue.investigation ? <RepairProgress {...issue.investigation} />
        : <p className="heal-subtle">只读诊断仅分析脱敏证据，线上恢复尚未核验。</p>}
    </section>
    <dl className="heal-facts">
      <dt>来源</dt><dd>{sourcesByKey[issue.source]}</dd>
      <dt>所属项目</dt><dd>{archived ? issue.projectId || '未记录' : issue.projectId
        ? <button onClick={() => onProject(issue.projectId!)} title="筛选此项目">{issue.projectId}</button> : 'CDS 全局'}</dd>
      {issue.branchId && <><dt>分支</dt><dd>{issue.branchId}</dd></>}
      <dt>首次发生</dt><dd>{when(issue.firstSeenAt)}</dd>
      <dt>最近发生</dt><dd>{when(issue.lastSeenAt)}</dd>
      <dt>归集指纹</dt><dd><code title={issue.id}>{issue.id.slice(0, 12)}</code></dd>
    </dl>
    <section className="heal-history">
      <h4>处理记录</h4>
      {!issue.history.length ? <p>{archived ? '历史记录未进入实时诊断队列' : '尚无领取记录'}</p> : <ol>{issue.history.slice().reverse().map(attempt =>
        <Attempt key={attempt.id} attempt={attempt} />)}</ol>}
    </section>
    <details className="heal-evidence" open={archived || undefined}>
      <summary>脱敏证据 · 最近 {issue.evidence.length} 次</summary>
      <ol>{issue.evidence.slice().reverse().map((event, index) => <li key={index}>
        <time>{when(event.at)}</time>
        {event.status && <b>HTTP {event.status}</b>}
        {event.stop && <code>已确认 {event.stop.confirmed} · 未确认 {event.stop.unconfirmed}</code>}
        {event.requestId && <code>请求 {event.requestId}</code>}
        {event.runId && <code>{event.runId}</code>}
        {event.commit && <code>提交 {event.commit}</code>}
      </li>)}</ol>
    </details>
  </>;
}

interface Filters {
  source?: HealingSource;
  state?: HealingState;
  projectId?: string;
  requestId?: string;
  page: number;
}

function HealingBoard({ projectId, onLive }: { projectId?: string; onLive: () => void }) {
  const [filters, setFilters] = useState<Filters>({ page: 1, projectId });
  const [draft, setDraft] = useState('');
  const [selection, setSelection] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [denied, setDenied] = useState(false);
  const deny = useCallback(() => setDenied(true), []);
  const panel = useRef<HTMLElement>(null);
  const selectedRow = useRef<HTMLButtonElement>(null);
  const refresh = () => setRevision(value => value + 1);
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value) query.set(key, String(value));
  const { current, busy } = useRead<HealingOverview>(denied ? undefined : '/api/healing/issues?' + query, revision, deny, 15_000);
  const data = current?.data;
  const id = selection ?? data?.issues[0]?.id;
  const { current: detail } = useRead<HealingIssue>(!denied && id ? '/api/healing/issues/' + id : undefined, revision, deny, 15_000);

  function change(values: Partial<Filters>) {
    setSelection(undefined);
    setFilters(previous => ({ ...previous, page: 1, ...values }));
  }
  function reset() {
    setDraft('');
    setSelection(undefined);
    setFilters({ page: 1 });
  }
  const narrowed = Boolean(filters.source || filters.state || filters.requestId || filters.projectId);
  if (denied) return <p role="alert">当前会话已无法读取问题池。请重新登录。</p>;
  if (!data && !current?.error) return <Loading />;
  return <div className="heal-board" data-selected={!!selection && selection === id}>
    <div className="heal-heading">
      <Button variant="outline" onClick={onLive}><ArrowLeft />实时感知</Button><h1>问题池</h1>
      <p role="status" className="heal-line" data-warn={!!(data?.collector.degraded || data?.collector.dropped || current?.error)}>
        {current?.error ?? (data?.preview ? '预览演示 · 仅使用样例数据，不接入真实项目' : data && headline(data))}
      </p>
      {current?.updatedAt && <time className="heal-asof">更新于 {when(current.updatedAt)}</time>}
      <Button variant="outline" onClick={refresh} disabled={busy}>
        <RefreshCw className={busy ? 'animate-spin' : undefined} />{busy ? '刷新中' : '刷新'}
      </Button>
    </div>
    {data && <>
      {(data.collector.pending > 0 || data.collector.dropped > 0 || current?.error) && <div className="heal-warning" role="alert">
        {current?.error && '当前显示上次成功读取的数据。'} 待写入 {number(data.collector.pending)} 次 · 本次启动以来丢弃 {number(data.collector.dropped)} 次
      </div>}
      <HealingFlow data={data} source={filters.source} state={filters.state}
        onSource={source => change({ source })} onState={state => change({ state })} />
      <div className="heal-split-view">
        <section className="heal-list heal-surface">
          <div className="heal-toolbar">
            <h2>问题池 <span>{number(data.matching)}</span></h2>
            <form onSubmit={event => { event.preventDefault(); change({ requestId: draft.trim().toLowerCase() || undefined }); }}>
              <Search size={17} />
              <input placeholder="按请求 ID 查找" aria-label="请求 ID" value={draft} onChange={event => setDraft(event.target.value)}
                pattern="[a-fA-F0-9]{8}" title="输入 8 位十六进制请求 ID" spellCheck="false" />
              <button type="submit">查询</button>
            </form>
          </div>
          {narrowed && <div className="heal-filters">
            <span>{[filters.projectId, filters.source && sourcesByKey[filters.source], filters.state && statesByKey[filters.state],
              filters.requestId, filters.state === 'queued' && '按优先级与等待时间排序，未到重试时间的任务暂不领取'].filter(Boolean).join(' · ')}</span>
            <button onClick={reset}><X size={16} />清空筛选</button>
          </div>}
          {data.issues.length > 0 ? <div className="heal-rows">
            <div className="heal-row heal-columns"><span>问题 / 范围</span><span>次数</span><span>状态</span><span>最近发生</span></div>
            {data.issues.map(issue => <button type="button" key={issue.id}
              ref={id === issue.id ? selectedRow : undefined} className="heal-row" aria-pressed={id === issue.id}
              onClick={() => {
                setSelection(issue.id);
                requestAnimationFrame(() => {
                  if (panel.current?.querySelector<HTMLElement>('.heal-back')?.offsetWidth) panel.current.focus();
                });
              }}>
              <span className="heal-issue">
                <b className="heal-priority" data-rank={issue.priority}>P{issue.priority}</b>
                <span><strong title={title(issue)}>{title(issue)}</strong>
                  <small>{[issue.projectId || 'CDS 全局', issue.branchId, sourcesByKey[issue.source]].filter(Boolean).join(' · ')}</small></span>
              </span>
              <b>{number(issue.count)}</b><StateBadge state={issue.state} /><time>{when(issue.lastSeenAt)}</time><ChevronRight size={16} />
            </button>)}
          </div> : <div className="heal-empty">
            <ShieldCheck size={30} aria-hidden="true" />{narrowed ? '没有符合条件的问题。可检索每条问题最近 100 次异常的请求 ID。' : '还没有收集到异常。'}
          </div>}
          {(data.matching > data.pageSize || data.page > 1) && <footer>
            <Button variant="outline" size="icon" aria-label="上一页" disabled={data.page <= 1} onClick={() => change({ page: data.page - 1 })}><ChevronLeft /></Button>
            第 {data.page} 页，共 {Math.max(1, Math.ceil(data.matching / data.pageSize))} 页
            <Button variant="outline" size="icon" aria-label="下一页" disabled={data.page * data.pageSize >= data.matching} onClick={() => change({ page: data.page + 1 })}><ChevronRight /></Button>
          </footer>}
        </section>
        <aside key={id} className="heal-detail heal-surface" aria-label="问题详情" tabIndex={-1} ref={panel}>
          <div className="heal-toolbar">
            <h2>问题详情</h2>
            <button className="heal-back" onClick={() => {
              setSelection(undefined);
              requestAnimationFrame(() => selectedRow.current?.focus());
            }}><ArrowLeft size={18} />返回列表</button>
          </div>
          {detail?.error && <p role="alert" className="heal-warning">{detail.error} {detail.data && '下方为上次读取的结果。'}</p>}
          {detail?.data ? <Detail issue={detail.data} onProject={projectId => change({ projectId })} />
            : !id ? <p className="heal-empty">选择问题查看脱敏证据和诊断记录。</p> : !detail?.error && <Loading />}
        </aside>
      </div>
    </>}
  </div>;
}

function LiveBoard({ onPool }: { onPool: (projectId?: string) => void }) {
  const [selected, setSelected] = useState<string>();
  const [paused, setPaused] = useState(false);
  const [denied, setDenied] = useState(false);
  const [revision, setRevision] = useState(0);
  const deny = useCallback(() => setDenied(true), []);
  const refresh = useCallback(() => { setPaused(false); setRevision(value => value + 1); }, []);
  const openPool = useCallback(() => onPool(), [onPool]);
  const { current, busy } = useRead<HealingLive>(denied ? undefined : '/api/healing/live', revision, deny, 2_000, paused);
  const { current: detail } = useRead<HealingIssue>(
    !denied && selected ? '/api/healing/issues/' + selected + '?view=live' : undefined, revision, deny, paused ? 0 : 5_000);
  if (denied) return <p role="alert">当前会话已无法读取问题池。请重新登录。</p>;
  if (!current?.data) return current?.error
    ? <div role="alert" className="heal-empty">{current.error}<Button onClick={refresh} disabled={busy}>重试</Button></div>
    : <Loading />;
  return <>
    <HealingLivePanel data={current.data} paused={paused} onPause={setPaused} onRefresh={refresh}
      onPick={setSelected} onPool={openPool}
      error={current.error && '读取失败，当前显示上次成功刷新的数据。'} />
    <Dialog open={!!selected} onOpenChange={open => { if (!open) setSelected(undefined); }}>
      <DialogContent frame className="heal-workspace pulse-dialog" style={{ width: '36rem', maxHeight: '88dvh' }}
        aria-describedby={undefined}>
        <DialogTitle className="px-5 pt-4">问题详情</DialogTitle>
        <DialogBody className="heal-detail">
          {detail?.error && <p className="heal-warning" role="alert">{detail.error}</p>}
          {detail?.data ? <Detail issue={detail.data} onProject={onPool} /> : !detail?.error && <Loading />}
        </DialogBody>
      </DialogContent>
    </Dialog>
  </>;
}

const PerceptionReceipt = lazy(() => import('../perception/LivePerception').then(m => ({ default:m.HealingReceipt })));

function HealingAccess() {
  const [params, setParams] = useSearchParams();
  const navigate = (pool: boolean, projectId?: string) => {
    const next = new URLSearchParams(params);
    if (pool) next.set('panel', 'pool'); else next.delete('panel');
    if (projectId) next.set('poolProject', projectId); else next.delete('poolProject');
    setParams(next);
  };
  const { status, pending, retry } = useContext(ConsoleAuthContext);
  if (pending) return <Loading />;
  if (!status) return <div className="heal-empty" role="alert">无法确认登录状态。<Button onClick={retry}>重新确认</Button></div>;
  if (!status.healingAccess) return <p role="alert">本实例尚未开放自愈中心，或当前账号没有系统所有者权限。</p>;
  const identity = consoleAccountIdentity(status);
  if (params.get('panel') === 'perception') return <Suspense fallback={<Loading />}>
    <PerceptionReceipt key={identity} issue={params.get('issue')} />
  </Suspense>;
  const project = params.get('poolProject') || undefined;
  return params.get('panel') === 'pool'
    ? <HealingBoard key={identity + '/' + project} projectId={project} onLive={() => navigate(false)} />
    : <LiveBoard key={identity} onPool={projectId => navigate(true, projectId)} />;
}

export function HealingPage() {
  return <AppShell active="status" topbar={<TopBar
    left={<Crumb items={[{ label: 'CDS', href: '/project-list' }, { label: '监控中心' }]} />}
    center={<MonitorViewNav />} />}>
    <Workspace fluid className="cds-workspace--fill heal-workspace"><HealingAccess /></Workspace>
  </AppShell>;
}
