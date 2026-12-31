import { useEffect, useRef, useState } from 'react';
import { Activity, ArrowUpRight, Check, ChevronRight, Clock3, GitFork, Radio, X } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import type { Delivery, JourneyStep, LiteraryEvent, LiteraryLane, LiteraryView, PerceptionView } from '../../../../src/shared/perception-duty';
import { LiteraryField, reasons, steps } from './LiteraryField';
import { PerceptionDuty, usePerception } from './PerceptionDuty';
import './literary-perception.css';

const stamp = (ms: number) => new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
const coverage = (lane: LiteraryLane) => lane.stages.filter(x => x.ok + x.fail + x.unknown > 0).length;
const channel = (lane: LiteraryLane) => (lane.origin === 'business' ? '业务' : '探针') + ' · ' + (lane.flow === 'creation' ? '创作' : '草稿');
const states = { warn: '风险预告', failed: '已确认异常', gap: '采集缺口', check: '待核查', verifying: '复测 1 / 2' };
const feedStatus: Record<LiteraryView['feed'], string> = {
  off: '尚未接入文学创作信号', ok: '采集中', partial: '部分日志不完整', missing: '未发现日志文件',
  stale: '采集已过期', timeout: '采集超时', invalid: '日志不可读',
};
const deliveryState = { accepted: '通道已受理', failed: '投递失败', sending: '投递中', received: '设备已实收', pending: '等待投递', cancelled: '已取消' };
function deliveryText(row: Delivery) {
  return (row.role === 'primary' ? '主班' : '备班') + (row.kind === 'alert' ? '告警' : '恢复') + ' · ' + deliveryState[row.status];
}

// 只在同一触发任务内比较。恢复回执、通道受理和其它任务的时间不能充当告警实收。
function responseTiming(last: NonNullable<LiteraryLane['last']>, readAt: number) {
  const receipts = last.deliveries.flatMap(d => d.kind === 'alert' && d.status === 'received' &&
    d.receivedAt != null && d.receivedAt >= last.opened ? [d.receivedAt] : []);
  const relative = (at: number) => at === readAt ? '同时' :
    (at < readAt ? '早 ' : '晚 ') + (Math.abs(readAt - at) / 1000).toFixed(3) + ' 秒';
  return [
    receipts.length ? '首次实收' + relative(Math.min(...receipts)) : '',
    last.taken && last.takenAt != null ? '接手' + relative(last.takenAt) : '',
  ].filter(Boolean).join(' · ');
}

const feedIssues = {
  access: ['信号读取未获授权', '请核对 MAP 指定的只读身份、日志权限和凭据有效期。当前无法判断创作是否正常。'],
  endpoint: ['信号接口不可用', '请核对 MAP 站点、接口配置和信号来源。当前无法判断创作是否正常。'],
  audit: ['采集证据未能保存', '请检查独立进程的账本、写权限和磁盘空间。采集位置保持不变，当前无法判断创作是否正常。'],
  loss: ['部分信号未能接收', 'MAP 实例已切换或信号未完整保留。核对缺口后，用两笔新创作重新验证。'],
} as const;

function preferred(data: LiteraryView) {
  return data.lanes.find(x => x.last && !x.last.closed) ?? data.lanes.find(x => x.pending > 0)
    ?? data.lanes.find(x => x.tasks > 0) ?? data.lanes[0];
}

// 单笔结论只用该任务的日志。模型路由可缺测，不能据此推断原模型已恢复。
function taskResult(lane: LiteraryLane, samples: LiteraryEvent[], gap: boolean, complete?: boolean) {
  const at = (stage: JourneyStep) => samples.find(e => e.stage === stage);
  const failed = samples.find(e => e.outcome === 'fail');
  const unknown = samples.find(e => e.outcome === 'unknown');
  const save = at('save');
  const verify = at('verify');
  const read = at('readback');
  const label = (stage: JourneyStep) => stage === 'request' && lane.flow === 'draft' ? '提交草稿' : steps[stage];
  if (failed) {
    if (save?.outcome === 'ok' && verify?.reason === 'content_mismatch' && read?.reason === 'content_mismatch'
      && verify.outcome === 'fail' && read.outcome === 'fail' && save.at <= verify.at && verify.at < read.at) {
      return { tone: 'failed', status: '回读异常', heading: '写入成功，正文却不一致',
        summary: '后台核验先发现正文变化，刷新后读到的同一版本也与写入内容不符。' };
    }
    const summary = failed.stage === 'verify' || failed.stage === 'readback'
      ? '请先保护原稿，核对写入时的版本与正文，避免再次保存覆盖原文。'
      : '先保留现场。两分钟内有两个独立任务在同一步骤失败时，系统会合并预警。';
    return { tone: 'failed', status: '任务异常', heading: label(failed.stage) + ' · ' + reasons[failed.reason], summary };
  }
  if (gap) return { tone: 'warn', status: '核验缺口', heading: '写后核验迟迟未到',
    summary: '保存成功已超过 30 秒，仍缺少服务端复核结果。请检查核验任务。' };
  if (unknown) return { tone: 'none', status: '待确认', heading: label(unknown.stage) + ' · ' + reasons[unknown.reason],
    summary: '这次观测没有得出结论，不能计为任务通过。' };
  if (!samples.length) return { tone: 'none', status: '等待信号', heading: '等待第一条创作信号',
    summary: '保存后核对同一任务的写后核验和首次回读。' };
  // 旧版摘要没有逐笔结论。核验和回读是写入后的两条支路，先后顺序不限。
  const sequence = lane.stages.filter(s => s.stage !== 'route' && s.stage !== 'readback').map(s => at(s.stage)?.at);
  const consistent = save && read && read.at >= save.at
    && sequence.every((time, i) => time !== undefined && time >= (sequence[i - 1] ?? 0));
  if (consistent && complete !== false) return { tone: 'ok', status: '回读一致', heading: '保存结果与回读一致',
    summary: lane.flow === 'creation' && !at('route') ? '生成、写入、核验和回读均通过。模型路由未观测。'
      : '同一任务的写后核验和首次回读均与写入时的版本、内容一致。' };
  if (save && (!read || !verify)) return { tone: 'none', status: '等待核对',
    heading: !read ? '已保存，等待刷新回读' : '刷新回读通过，等待写后核验',
    summary: '两次读取都要与同一笔写入对照。' };
  if (!save && !verify && !read) {
    const generating = lane.flow === 'creation' && !at('stream');
    return { tone: 'none', status: '持续观察',
      heading: generating ? at('firstToken') ? '已收到首段输出' : '等待模型输出' : '等待写入回执',
      summary: generating ? '流式生成结束后，继续核对写入和回读。' : '写入成功后，系统会主动核验保存结果。' };
  }
  return { tone: 'none', status: '待确认', heading: '任务证据尚未对齐',
    summary: '请核对生成、写入与回读的记录是否完整，发生时间是否一致。' };
}

function Journey({ view, data, reload, initial }: { view: PerceptionView; data: LiteraryView; reload(): void; initial: LiteraryLane }) {
  const [signal, choose] = useState(initial.signal);
  const [taskId, pin] = useState<number>();
  const [step, inspect] = useState<JourneyStep>();
  const lane = data.lanes.find(x => x.signal === signal) ?? initial;
  const { last, events } = lane;
  const current = view.cases.find(c => c.id === last?.id);
  const activity = data.activity?.tasks.filter(t => t.signal === lane.signal);
  // 只有账本明示的触发任务才能回链。相同时刻可能有多笔请求，不能按时间猜测。
  const trigger = current && activity?.find(t => t.incident === current.id);
  const visible = new Set(events.map(e => e.task));
  if (trigger) visible.add(trigger.task);
  const latest = events.at(-1);
  const active = taskId ?? latest?.task;
  const record = activity?.find(t => t.task === active);
  if (record) visible.add(record.task);
  const tasks = [...visible].sort((a, b) => b - a);
  const samples = record?.samples.map(([at, stage, outcome, reason]) => ({ task: record.task, at, stage, outcome, reason }))
    ?? events.filter(x => x.task === active);
  const removed = taskId !== undefined && !samples.length;
  const check = samples.find(e => e.stage === 'verify' && e.outcome === 'fail');
  const read = samples.find(e => e.stage === 'readback' && e.outcome === 'fail');
  const lead = check && read && read.at > check.at ? (read.at - check.at) / 1000 : 0;
  const decision = data.feed === 'ok' && last && read && record?.incident === last.id &&
    last.opened >= Math.min(check?.at ?? read.at, read.at) ? {
      delta: read.at - last.opened, timing: responseTiming(last, read.at),
    } : undefined;
  const selected = lane.stages.find(s => s.stage === step);
  const detail = samples.find(x => x.stage === step);
  const closed = !!last?.closed && !current;
  const ready = data.feed === 'ok';
  const overdue = ready && lane.pending > 0 ? events.find(e => e.stage === 'save' && e.outcome === 'ok'
    && view.generatedAt - e.at >= 30_000 && !events.some(v => v.task === e.task && v.stage === 'verify')) : undefined;
  const showingGap = !!record?.gapAt || (!!overdue && active === overdue.task);
  const historical = taskId !== undefined && taskId !== latest?.task;
  const verifying = current?.state === 'verifying';
  const issue = data.issue && feedIssues[data.issue];
  // 缺口阻止恢复，不能遮住这次事件已确认的失败，也不能把失败归给另一笔新任务。
  const confirmed = !ready && current && (current.state === 'failed' || current.state === 'warn') &&
    trigger && trigger.task === active &&
    samples.some(e => e.outcome === 'fail');
  const { heading, tone, status, summary } = !ready && !confirmed ? { tone: 'none', status: '采集待核对',
    heading: issue?.[0] ?? feedStatus[data.feed], summary: issue?.[1] ?? '无法确认创作是否正常。请核对 MAP 的信号来源和感知进程的采集状态。' }
    : removed ? { tone: 'none', status: '历史任务', heading: '所选任务已移出观测窗口', summary: '返回实时处置可继续跟随最新任务。' }
    : taskResult(lane, samples, showingGap, record?.complete);
  const unknown = lane.stages.reduce((n, s) => n + s.unknown, 0);
  const currentStage = step && (step === 'request' && lane.flow === 'draft' ? '提交草稿' : steps[step]);
  return <>
    <div className="lf-toolbar">
      <DialogTitle className="lf-title"><Radio size={21} />{view.isolated ? '隔离演练' : '感知系统'}<span>/</span>MAP 文学创作</DialogTitle>
      <div className="lf-controls">
        <select aria-label="选择信号来源和业务链路" value={signal} onChange={e => {
          choose(e.target.value as LiteraryLane['signal']); pin(undefined); inspect(undefined);
        }}>
          {data.lanes.map(l => <option value={l.signal} key={l.signal}>{channel(l)}　{l.tasks} 次{l.last && !l.last.closed ? ' · 异常' : ''}</option>)}
        </select>
        <select aria-label="查看同一任务" value={taskId ?? ''} onChange={e => { pin(Number(e.target.value) || undefined); inspect(undefined); }}>
          <option value="">跟随最新任务</option>
          {removed && <option value={taskId}>任务 #{taskId} · 已移出窗口</option>}
          {tasks.map(n => {
            const at = events.find(x => x.task === n)?.at ?? activity?.find(t => t.task === n)?.samples[0]?.[0];
            return <option key={n} value={n}>任务 #{n}{at && ' · ' + stamp(at)}</option>;
          })}
        </select>
      </div>
    </div>
    <div className="lf-body" data-tone={tone}>
      <div className="lf-hero">
        <div className="lf-intro">
          <div className="lf-kicker"><i />{lane.origin === 'probe' ? '独立探针' : view.isolated ? '隔离任务' : '实际业务'}<b>／</b>{lane.flow === 'creation' ? '配图标记' : '草稿保存'}<b>／</b>
            {status}{confirmed && <><b>／</b>采集不完整</>}
            {active ? <><b>／</b>{historical ? '历史任务' : '任务'} #{active}</> : null}</div>
          <h2 aria-live="polite">{heading}</h2>
          <DialogDescription className="lf-summary">{summary}</DialogDescription>
        </div>
        <div className="lf-metric">{decision ? <>
          <strong>{(Math.abs(decision.delta) / 1000).toFixed(3)} <small>秒</small></strong>
          <span>{decision.delta === 0 ? '立案与异常回读同时' : decision.delta > 0 ? '立案早于异常回读' : '立案晚于异常回读'}</span>
          <span>{lane.origin === 'probe' ? '探针对照' : '日志对照'} · 客户提前量未知</span>
        </> : lead > 0 && ready ? <>
          <strong>{lead.toFixed(3)} <small>秒</small></strong><span>写后核验早于异常回读</span><span>{lane.origin === 'probe' ? '探针间隔' : '日志间隔'} · 客户提前量未知</span>
        </> : <><strong>{samples.length} <small>/ {lane.stages.length}</small></strong>
          <span>{active ? '本次触手覆盖' : '等待任务样本'}</span>
          {samples.length > 0 && <span>{samples.filter(s => s.outcome === 'ok').length} 通过 · {samples.filter(s => s.outcome === 'fail').length} 异常 · {samples.filter(s => s.outcome === 'unknown').length} 未知</span>}
        </>}</div>
      </div>
      <div className="lf-stage">
        <LiteraryField lane={lane} events={samples} selected={step} inspect={s => inspect(step === s ? undefined : s)} />
        {selected && <aside className="lf-inspector">
          <button type="button" aria-label="关闭触手详情" onClick={() => inspect(undefined)}><X size={16} /></button>
          <strong>{currentStage}　{detail ? reasons[detail.reason] : '本次无观测'}</strong>
          <p>{detail ? stamp(detail.at) + ' · 任务 ' + active : '没有同一任务的匹配日志，暂不判为成功。'}</p>
          <p>近 15 分钟　{selected.ok} 通过　{selected.fail} 异常　{selected.unknown} 未知</p>
        </aside>}
      </div>
      <div className="lf-base">
        <div className="lf-legend"><span><GitFork size={14} />同一任务</span><span><i />未观测</span><span><i />异常</span><span><i />未知</span>
          <span className="lf-blind">客户端首屏未接入</span>
          <span className="lf-updated">{data.at ? '采集于 ' + stamp(data.at) : '等待采集'}</span></div>
        <div className="lf-stories">
          <section>
            <h3><Activity size={16} />动态关联{active && <span>任务 #{active}</span>}</h3>
            {samples.length ? samples.slice(-3).reverse().map(e => <div className="lf-line" key={e.stage} data-result={e.outcome}>
              <time>{stamp(e.at)}</time><span>{e.stage === 'request' && lane.flow === 'draft' ? '提交草稿' : steps[e.stage]}</span>
              <b>{reasons[e.reason]}</b>
            </div>) : <p>{removed ? '已移出当前窗口，未切换到其他任务。' : '有新日志后自动关联，灰色触手暂时没有观测。'}</p>}
          </section>
          <section>
            <h3><Clock3 size={16} />静态盘查<span>近 15 分钟</span></h3>
            <p>{coverage(lane)}/{lane.stages.length} 个触手有记录，{lane.tasks} 个任务中 {lane.complete} 个通过保存与回读核验。</p>
            <p>写后核验异常 {lane.stages.find(s => s.stage === 'verify')?.fail} 次，刷新回读异常 {lane.stages.find(s => s.stage === 'readback')?.fail} 次。{unknown > 0 && <span>结果未知 {unknown} 条。</span>}</p>
            <p>{!ready ? '采集不完整，无法确认当前健康。' : lane.pending ? lane.pending + ' 次保存超 30 秒仍缺核验。' : '暂无核验超时。'}
              {lane.origin === 'probe' ? '探针回读不代表客户察觉。' : '客户首次察觉时间未关联。'}</p>
            {overdue && <button type="button" className="lf-return" onClick={() => {
              if (!showingGap) pin(overdue.task);
              inspect('verify');
            }}>查看任务 #{overdue.task} 的核验缺口</button>}
          </section>
          <section className="lf-duty" aria-label="链路值班处置" data-state={current?.state}>
            <h3><Check size={16} />链路值班处置{last && <span>{closed ? '上次事件已结案' : last.taken ? '已接手' : '待接手'}</span>}</h3>
            {current && <div className="lf-incident" aria-live="polite">
              <strong>{states[current.state]} · {current.title.split(' · ').at(-1)}</strong>
              {trigger && (active === trigger.task ? <span>触发任务 #{trigger.task}</span>
                : <button type="button" onClick={() => { pin(trigger.task); inspect(undefined); }}>查看触发任务 #{trigger.task}</button>)}
            </div>}
            {current && <p>{current.evidence}</p>}
            {last?.deliveries.length ? <p>{last.deliveries.map(deliveryText).join('，')}</p> : current ? <p>暂无本事件的投递记录</p> : null}
            {decision?.timing && <p>与异常回读相比，{decision.timing}</p>}
            <p>{current ? current.review ? current.review === 'incomplete' ? '核查证据不足，等待补齐。' : '已核查。原链路连续两个独立任务通过后自动关闭，已通过 ' + (verifying ? '1' : '0') + '/2。'
              : current.action : closed ? '上次恢复于 ' + stamp(last!.closed!) + '，保留历史观测。' : '出现需要处理的风险后，在这里核查与接手。'}</p>
            {taskId !== undefined && <button type="button" className="lf-return" onClick={() => { pin(undefined); inspect(undefined); }}>返回实时处置</button>}
            {!historical && current && <PerceptionDuty key={current.id} item={current} enabled={view.canRespond} reload={reload} />}
            {current && !view.canRespond && <p>当前只读 · 事件 {current.id}</p>}
          </section>
        </div>
      </div>
    </div>
  </>;
}

export function LiteraryPerception({ source }: { source?: PerceptionView }) {
  const data = source?.literary;
  const linked = typeof window === 'undefined' ? '' : new URLSearchParams(window.location.search).get('perception');
  const target = data?.lanes.find(x => linked && x.last?.id === linked);
  const [open, show] = useState(false);
  const [expired, warn] = useState(false);
  const handled = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!linked || !data || !source || handled.current === linked || Date.now() >= source.expiresAt) return;
    handled.current = linked;
    if (linked === 'literary' || target) show(true);
    else if (/^[a-f0-9]{12}$/.test(linked) && !source.cases.some(x => x.id === linked)) warn(true);
  }, [data, linked, source, target]);
  const { view, issue, reload } = usePerception(open && !!data, source, true);
  if (!data || !source || Date.now() >= source.expiresAt) return null;
  const lane = target ?? preferred(data);
  const current = source.cases.find(c => c.id === lane.last?.id);
  const showIncident = data.feed !== 'ok' && (current?.state === 'failed' || current?.state === 'warn');
  const state = data.feed === 'ok' || showIncident ? current?.state ?? (lane.pending ? 'warn' : 'none') : 'none';
  const label = data.feed === 'ok' || showIncident
    ? channel(lane) + ' · ' + (current ? states[current.state] + ' · ' + current.title.split(' · ').at(-1) : lane.pending
      ? lane.pending + ' 次保存缺少核验' : coverage(lane) + '/' + lane.stages.length + ' 个触手有样本') + (showIncident ? ' · 采集不完整' : '')
    : data.issue ? feedIssues[data.issue][0] : feedStatus[data.feed];
  return <Dialog open={open} onOpenChange={value => { warn(false); show(value); }}>
    <DialogTrigger asChild>
      <button type="button" className="lf-launch" data-state={state} aria-label="打开感知系统文学创作关系图">
        <GitFork size={16} /><strong>{source.isolated ? '文学创作 · 隔离演练' : '文学创作'}</strong><span role="status">{expired ? '通知对应的事件已不在当前窗口，请核对历史记录' : label}</span><b>查看关联<ArrowUpRight size={15} /></b>
      </button>
    </DialogTrigger>
    {open && <DialogContent frame className="lf-modal" style={{ width: '100vw', maxWidth: '100vw', height: '100dvh', maxHeight: '100dvh' }}>
      {view?.literary && Date.now() < view.expiresAt
        ? <Journey view={view} data={view.literary} reload={reload} initial={lane} />
        : <div className="lf-unavailable"><DialogTitle>文学创作</DialogTitle>
          <DialogDescription>{issue || '感知结果已过期，等待重新采集。'}</DialogDescription>
          <button type="button" onClick={reload}>重新读取<ChevronRight size={16} /></button></div>}
    </DialogContent>}
  </Dialog>;
}
