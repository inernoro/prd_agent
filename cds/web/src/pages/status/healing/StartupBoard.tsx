import { useEffect, useState, type ReactNode } from 'react';
import { Boxes, Check, ChevronDown, Clock3, LockKeyhole, MemoryStick, Radio, RotateCcw, Server, ShieldCheck } from 'lucide-react';
import type { PerceptionView, PreviewCooling, StartQueue } from '../../../../../src/shared/perception-duty';
import { count, roles, span, stamp } from './startup';
import { CapacityChart, Metric } from './StartupSignals';
import { ClosedDeployment, RecentResult } from './RecentResult';
import { BudgetSeries, QueueMatrix } from './QueueSignals';
import { SourcePicker, type SignalMode } from './SourcePicker';
import './board.css';
import './startup.css';

interface Props {
  view?: PerceptionView; issue?: string; reduced?: boolean;
  onMode(value: SignalMode): void; retry?(): void;
}

function CoolingDecision({ report }: { report: PreviewCooling }) {
  const { at, idleSeconds, eligible, recent, busy, unknown, unobserved } = report;
  const idle = idleSeconds % 3600 === 0 ? idleSeconds / 3600 + ' 小时' : idleSeconds % 60 === 0
    ? idleSeconds / 60 + ' 分钟' : idleSeconds + ' 秒';
  return <div className="mh-panel st-policy">
    <span><LockKeyhole/>CDS 回收检查 · {stamp(at)} · 空闲门槛 {idle}</span>
    <p>可回收 {eligible} · 忙碌 {busy} · 受保护 {report.protected} · 近期使用 {recent} · 状态不明 {unknown}
      {unobserved ? ' · 无访问记录 ' + unobserved : ''}</p>
  </div>;
}

function LiveSignals({ queue, issue, retry, picker }: { queue?: StartQueue; issue?: string; retry?: () => void; picker?: ReactNode }) {
  const gap = !queue || queue.state === 'gap';
  const clear = queue?.state === 'clear';
  const blocked = !gap && !clear;
  const waiting = blocked && queue.waiting?.length ? queue.waiting.map(sample => ({
    ...sample, free: queue.history.find(([t]) => sample.at === t)?.[1],
  })) : null;
  const title = gap ? '启动队列缺少有效读数' : queue.rechecking ? '首次看到空队列，等待复核' : clear ? '当前没有 MAP 服务在等内存'
    : queue.state === 'observed' ? '发现内存缺口，等待复查' : '启动内存持续不足';
  return <>
    <div className="st-metrics">
      <Metric label="预算内可用" value={queue?.available == null ? '—' : count(queue.available)} unit="MB" icon={<MemoryStick />} tone={gap ? 'muted' : 'signal'} />
      <Metric label="受阻服务" value={gap ? '—' : queue.starts} unit="项" icon={<Server />} tone={blocked ? 'warn' : 'normal'} />
      <Metric label="涉及部署" value={gap ? '—' : queue.operations} unit="次" icon={<Boxes />} tone="normal" />
    </div>
    {waiting ? <QueueMatrix samples={waiting} picker={picker} /> : <section className="mh-panel st-live-summary" data-tone={gap || blocked ? 'warn' : 'signal'}>
      <Radio /><h2>{title}</h2>
      {gap ? <p>{issue || (queue ? '请核对采集时间、只读权限和内存读数。' : '需要独立感知进程启用诊断，并同时授权 MAP 和 CDS。')}</p>
        : blocked ? <>
          <p>所选部署的单项启动门槛 {count(queue.required!)} MB，缺口 {count(queue.required! - queue.available!)} MB。</p>
          <div>{queue.roles.map((role, i) => <b key={i}>{roles[role]}</b>)}</div>
          <p>最早排队 {stamp(queue.since!)} · 本轮首次观测 {stamp(queue.first!)}{queue.unknown ? ' · 另有 ' + queue.unknown + ' 项待核对' : ''}</p>
        </> : <p>只有服务因启动内存受阻，才会产生部署预警。队列清空后仍需核验部署结果。</p>}
      {retry && <button onClick={retry}><RotateCcw />重新读取</button>}
    </section>}
    {waiting ? <BudgetSeries samples={waiting} /> : <CapacityChart samples={queue?.history ?? []} threshold={blocked ? queue?.required : undefined} />}
    {blocked && queue.cooling ? <CoolingDecision report={queue.cooling}/> : <div className="mh-panel st-policy"><span><LockKeyhole />独立进程 · 每 10 秒检查</span>
      <p>{waiting ? '所选部署当前至少需要 ' + count(queue!.required!) + ' MB。' + (queue!.unknown ? '另有 ' + queue!.unknown + ' 项归属待核对。' : '') : '在途部署保留原队列。'}超时后只允许对获准的失败单复查余量、申请一次重试。</p>
    </div>}
  </>;
}

function BlockedAction({ queue }: { queue: StartQueue }) {
  const since = queue.since!;
  const first = queue.first!;
  const confirmed = queue.state === 'confirmed';
  const second = queue.confirmedAt;
  const initial = queue.initial;
  const seconds = (at: number) => ((at - since) / 1000).toFixed(2);
  const observations = initial ? [
    { label: '首次确认受阻', at: initial.confirmedAt, text: '+' + seconds(initial.confirmedAt) + ' 秒' },
    { label: '一次未见受阻', at: initial.clearAt, text: '未判恢复' },
    { label: second ? '本轮再次确认' : '再次采到缺口', at: second ?? first,
      text: confirmed ? '仍有 ' + queue.roles.length + ' 项' : '等待复核' },
  ] : [
    { label: '首次采到内存不足', at: first, text: '+' + seconds(first) + ' 秒' },
    { label: '同一部署复核', at: second, text: second ? '+' + seconds(second) + ' 秒' : confirmed ? '已确认' : '等待新样本' },
    { label: '最近一次采样', at: queue.at, text: '缺 ' + count(Math.ceil(queue.required! - queue.available!)) + ' MB' },
  ];
  const stages = [
    { label: '服务进入启动队列', at: since, text: '开始排队' },
    ...observations,
    ...(queue.deadlineAt ? [{ label: '本单最早超时点', at: queue.deadlineAt, future: true,
      text: queue.deadlineAt > queue.at ? '采样时还剩 ' + span(queue.deadlineAt - queue.at) : '待核对原单' }] : []),
  ];
  return <>
    <section className="st-hero" data-tone="warn">
      <div className="st-meta"><span><i/>{confirmed ? '已形成预警' : initial ? '本轮待复核' : '首次观测'}</span><code>MAP · 正在排队</code></div>
      <div className="st-decision">
        <h2>{confirmed ? '本次部署仍有 ' + queue.roles.length + ' 项在等内存' : '先检查是否持续受阻'}</h2>
        <div className="st-number"><b>{seconds(initial?.confirmedAt ?? second ?? first)} 秒</b>
          <span>{initial ? '从入队到首次确认' : second ? '从入队到复核采样' : '从入队到首次采样'}</span></div>
        <p>{queue.failedReservedMB ? <>
            启动门槛 {count(queue.required!)} MB，其中 {count(queue.failedReservedMB)} MB 由失败单预留。
            核查容器是否退出，核实前不释放。
          </> : <>{queue.cooling ? '单项启动门槛 ' + count(queue.required!) + ' MB。' : ''}
            保留原队列，余量充足时由 CDS 继续调度，不重复提交。</>}
          {queue.cooling && queue.unknown ? '另有 ' + queue.unknown + ' 项待核对。' : ''}</p>
      </div>
    </section>
    <div className="st-steps st-live-events">
      <div className="st-label"><strong>这次部署的时间线</strong><span>北京时间</span></div>
      <ol>{stages.map(row => {
        const { label, at, text } = row;
        const future = 'future' in row;
        return <li key={label} data-tone={at ? 'warn' : 'muted'} data-lit={!!at && !future || undefined}>
        <span>{at && !future ? <Check/> : <Clock3/>}</span><time>{at ? stamp(at) : '—'}</time><b>{label}</b><em>{text}</em>
      </li>;
      })}</ol>
    </div>
  </>;
}

function LiveAction({ queue }: { queue?: StartQueue }) {
  const result = queue?.recent;
  const action = queue?.action;
  const latest = action && action.stage !== 'unknown' ? action : undefined;
  const names = { dispatch: '正在申请恢复', accepted: '恢复请求已受理', observe: '正在复核运行版本',
    handoff: '需要值班核查', verified: '运行清单复核通过' };
  const warning = queue?.state === 'observed' || queue?.state === 'confirmed';
  const missing = !queue || queue.state === 'gap';
  const cooling = queue?.state === 'confirmed' && queue.cooling?.outcome;
  const guard = cooling === 'no-candidate' ? '没有可自动回收的空闲分支，请值班核查容量'
    : cooling === 'failed' ? '自动回收失败，请值班核查调度记录'
    : cooling === 'cooled' ? 'CDS 已执行一次回收，仍需核对启动队列'
    : warning ? '等待中 · 保留现有部署，继续观察' : '只读监测 · 未授权的部署不会被重试';
  return <>
    <div className="st-live-guard" data-tone={warning ? 'warn' : 'signal'}>
      <ShieldCheck /><span>{guard}</span>
    </div>
    {warning ? <BlockedAction queue={queue} /> : queue?.rechecking ? <section className="st-hero" data-tone="signal">
      <div className="st-decision"><h2>队列预警仍在复核中</h2>
        <div className="st-number"><b>1 / 2</b><span>次 · 有效复核</span></div>
        <p>下一份有效读数仍未见排队，才结束预警。请另查原单的部署结果。</p>
      </div>
    </section> : missing ? <section className="st-hero" data-tone="warn">
      <div className="st-decision"><h2>暂时无法核对部署状态</h2>
        <p>等待读取新样本，未据此确认恢复。</p></div>
    </section> : result && (!latest || result.ended >= latest.at) ? <ClosedDeployment item={result} />
      : <section className="st-hero" data-tone={latest?.stage === 'verified' ? 'ok' : 'signal'}>
      <div className="st-meta"><span>上次授权的处置记录</span>{latest && <code>{latest.sha} · {stamp(latest.at)}</code>}</div>
      <div className="st-decision"><h2>{latest ? names[latest.stage] : action ? '处置回执待核对' : '暂未收到处置回执'}</h2>
        {latest && <div className="st-number"><b>{latest.running} / {latest.total}</b><span>个服务运行</span></div>}
        <p>{latest ? '已通过 ' + latest.passes + ' 次独立复核。回执只代表该次部署，公网可用性需另行检查。'
          : '请从部署记录确认原单状态。读取不到回执时，不能据此认定服务已经恢复。'}</p>
      </div>
    </section>}
    {result && <RecentResult data={result} />}
  </>;
}

export function StartupBoard({ view, issue, reduced, onMode, retry }: Props) {
  const [now, setNow] = useState(Date.now);
  const fresh = view && view.expiresAt > now && !issue;
  const primary = fresh && view.admission && view.admission.at >= now - 45000 ? view.admission : undefined;
  const [pinned, pin] = useState(0);
  const options = primary?.since ? [primary, ...(primary.others ?? [])].sort((a, b) => a.since! - b.since!) : [];
  const selected = options.find(q => q.since === pinned);
  const live = selected ? { ...selected, recent: primary?.recent, action: primary?.action } : primary;
  const picker = live?.since && (options.length > 1 || pinned) ? <label className="st-picker">
    {pinned && !selected ? '已切回自动' : (selected ? '入队 ' : '自动 ') + stamp(live.since)}
    <ChevronDown size={14}/>
    <select aria-label="选择排队部署" value={pinned && !selected ? -1 : pinned} onChange={event => pin(Number(event.target.value))}>
      {!!pinned && !selected && <option value={-1} disabled>该笔不在本轮，已切回自动</option>}
      <option value={0}>自动 · 优先临近超时</option>
      {options.map(q => <option key={q.since} value={q.since}>
        {stamp(q.since!)}.{String(q.since! % 1000).padStart(3, '0')} 入队 · {q.roles.length} 项
      </option>)}
    </select>
  </label> : undefined;
  useEffect(() => {
    if (!selected && pinned > 0) pin(-1);
  }, [selected, pinned]);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <div className="mh st" data-reduced={reduced || undefined}>
    <section className="mh-sense">
      <div className="mh-top">
        <div className="mh-title"><span>MAP <i>/</i> 分支部署</span>
          <div><h1>感知系统</h1>
            <SourcePicker mode="deployment" onMode={onMode} unavailable={!live || live.state === 'gap'} />
          </div>
        </div>
        <div className="mh-tools">
          <div className="mh-clock"><span>采样时间</span><time>{live?.at ? stamp(live.at) : '—'}</time></div>
        </div>
      </div>
      <LiveSignals queue={live} issue={issue} retry={retry} picker={picker} />
    </section>
    <section className="mh-heal">
      <div className="mh-top"><div className="mh-title"><span>CDS <i>/</i> 恢复记录</span>
        <div><h2>自愈系统</h2><span className="st-single"><ShieldCheck/>测试分支 · 逐单授权</span></div></div>
      </div>
      <LiveAction queue={live} />
      <div className="st-foot"><span><LockKeyhole />页面只读</span>
        <span>不调整内存上限 · 不停止其他分支</span></div>
    </section>
  </div>;
}
