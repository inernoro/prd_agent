import { useEffect, useRef, useState } from 'react';
import { Activity, ArrowUpRight, Check, ChevronRight, Clock3, GitFork, Radio, X } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import type { Delivery, JourneyStep, LiteraryLane, LiteraryView, PerceptionView } from '../../../../src/shared/perception';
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

const feedIssues = {
  access: ['信号读取未获授权', '请核对 MAP 指定的只读身份、日志权限和凭据有效期。当前无法判断创作是否正常。'],
  endpoint: ['信号接口不可用', '请核对 MAP 站点、接口配置和信号来源。当前无法判断创作是否正常。'],
  loss: ['部分信号未能接收', 'MAP 实例已切换或信号未完整保留。核对缺口后，用两笔新创作重新验证。'],
} as const;

function preferred(data: LiteraryView) {
  return data.lanes.find(x => x.last && !x.last.closed) ?? data.lanes.find(x => x.pending > 0)
    ?? data.lanes.find(x => x.tasks > 0) ?? data.lanes[0];
}

function Journey({ view, data, reload, initial }: { view: PerceptionView; data: LiteraryView; reload(): void; initial: LiteraryLane }) {
  const [signal, choose] = useState(initial.signal);
  const [taskId, pin] = useState<number>();
  const [step, inspect] = useState<JourneyStep>();
  const lane = data.lanes.find(x => x.signal === signal) ?? initial;
  const { last, events } = lane;
  const current = view.cases.find(c => c.id === last?.id);
  const tasks = [...new Set(events.map(e => e.task))].sort((a, b) => b - a);
  const pinned = taskId && tasks.includes(taskId) ? taskId : undefined;
  const latest = events.at(-1);
  const active = pinned ?? latest?.task;
  const samples = events.filter(x => x.task === active);
  const fail = samples.find(e => e.outcome === 'fail');
  const check = samples.find(e => e.stage === 'verify' && e.outcome === 'fail');
  const read = samples.find(e => e.stage === 'readback' && e.outcome === 'fail');
  const lead = check && read && read.at > check.at ? (read.at - check.at) / 1000 : 0;
  const selected = lane.stages.find(s => s.stage === step);
  const detail = samples.find(x => x.stage === step);
  const pending = !fail && samples.some(x => x.stage === 'save' && x.outcome === 'ok') && !samples.some(x => x.stage === 'readback');
  const closed = !!last?.closed && !current;
  const ready = data.feed === 'ok';
  const overdue = ready && lane.pending > 0 ? events.find(e => e.stage === 'save' && e.outcome === 'ok'
    && view.generatedAt - e.at >= 30_000 && !events.some(v => v.task === e.task && v.stage === 'verify')) : undefined;
  const showingGap = overdue && active === overdue.task;
  const historical = pinned !== undefined && pinned !== latest?.task;
  const complete = samples.length === lane.stages.length && samples.every(x => x.outcome === 'ok');
  const recovered = closed && !historical && !!latest && last?.confirmedAt === latest.at
    && lane.stages.every(s => s.stage === 'route' || samples.some(e => e.stage === s.stage && e.outcome === 'ok'));
  const verifying = current?.state === 'verifying';
  const mismatch = read?.reason === 'content_mismatch' && check?.reason === 'content_mismatch' && lead > 0;
  const snapshot = fail ? steps[fail.stage] + ' · ' + reasons[fail.reason] : showingGap ? '写后核验迟迟未到'
    : complete ? '保存结果与回读一致' : '本次证据不完整';
  const issue = data.issue && feedIssues[data.issue];
  const heading = historical ? snapshot : !ready ? issue?.[0] ?? feedStatus[data.feed] : verifying ? '第一次复测通过' : current?.state === 'failed' && mismatch ? '写入成功，正文却不一致' : current ? current.title.split(' · ').pop()
    : fail ? steps[fail.stage] + '出现异常' : showingGap ? '写后核验迟迟未到' : recovered ? '两次独立复测均通过'
      : !active ? '等待第一条创作信号' : pending ? '已保存，等待刷新回读'
      : samples.some(e => e.stage === 'readback' && e.outcome === 'ok') && !samples.some(e => e.stage === 'verify')
        ? '刷新回读通过，等待写后核验' : complete
        ? '保存结果与回读一致' : '正在关联同一任务的信号';
  const summary = showingGap && !fail && (historical || !current) ? '保存成功已超过 30 秒，仍缺少服务端复核结果。请检查核验任务。'
    : historical ? '正在回看所选任务。值班处置和静态盘查始终指向当前链路。' : !ready ? issue?.[1] ?? '无法确认创作是否正常。请核对 MAP 的信号来源和感知进程的采集状态。'
    : current?.state === 'failed' && mismatch ? '后台核验先发现正文变化，' + (lane.origin === 'probe' ? '探针' : '') + '刷新后读到的同一版本也与写入内容不符。'
    : current ? current.evidence : fail ? '记录这次弱信号，等待另一个独立任务交叉确认。'
      : overdue ? '另有任务 #' + overdue.task + ' 缺少写后核验。可从静态盘查查看那次保存。'
      : recovered ? '保存、独立核验和回读均已通过，原事件已自动关闭。'
      : active ? '保存后由服务端主动核验，再与同一任务的首次回读对照。' : '生成完整、保存成功、刷新后读到同一版本和内容，才算完成。';
  const tone = historical ? (fail ? 'failed' : showingGap ? 'warn' : complete ? 'ok' : 'none')
    : !ready ? 'none' : current?.state ?? (fail || showingGap ? 'warn' : 'ok');
  const currentStage = step && (step === 'request' && lane.flow === 'draft' ? '提交草稿' : steps[step]);
  return <>
    <div className="lf-toolbar">
      <DialogTitle className="lf-title"><Radio size={21} />感知系统<span>/</span>MAP 文学创作</DialogTitle>
      <div className="lf-controls">
        <select aria-label="选择信号来源和业务链路" value={signal} onChange={e => {
          choose(e.target.value as LiteraryLane['signal']); pin(undefined); inspect(undefined);
        }}>
          {data.lanes.map(l => <option value={l.signal} key={l.signal}>{channel(l)}　{l.tasks} 次{l.last && !l.last.closed ? ' · 异常' : ''}</option>)}
        </select>
        <select aria-label="查看同一任务" value={pinned ?? ''} onChange={e => { pin(Number(e.target.value) || undefined); inspect(undefined); }}>
          <option value="">跟随最新任务</option>
          {tasks.map(n => <option key={n} value={n}>任务 #{n} · {stamp(events.find(x => x.task === n)!.at)}</option>)}
        </select>
      </div>
    </div>
    <div className="lf-body" data-tone={tone}>
      <div className="lf-hero">
        <div className="lf-intro">
          <div className="lf-kicker"><i />{lane.origin === 'probe' ? '独立探针' : '实际业务'}<b>／</b>{lane.flow === 'creation' ? '配图标记' : '草稿保存'}<b>／</b>
            {historical ? '历史任务' : current ? states[current.state] : !ready ? '待接入' : fail ? '弱信号' : recovered ? '已恢复' : '持续观察'}
            {active ? <><b>／</b>任务 #{active}</> : null}</div>
          <h2 aria-live="polite">{heading}</h2>
          <DialogDescription className="lf-summary">{summary}</DialogDescription>
        </div>
        <div className="lf-metric">{lead > 0 ? <>
          <strong>{lead.toFixed(3)} <small>秒</small></strong><span>写后核验早于异常回读</span><span>{lane.origin === 'probe' ? '探针间隔' : '日志间隔'} · 客户提前量未知</span>
        </> : showingGap ? <><strong>{samples.length} <small>/ {lane.stages.length}</small></strong><span>本次任务有记录的触手</span></>
          : <><strong>{coverage(lane)} <small>/ {lane.stages.length}</small></strong><span>近 15 分钟有样本的触手</span></>}</div>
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
        <div className="lf-legend"><span><GitFork size={14} />同一任务</span><span><i />未观测</span><span><i />异常</span>
          <span className="lf-blind">客户端首屏未接入</span>
          <span className="lf-updated">{data.at ? '采集于 ' + stamp(data.at) : '等待采集'}</span></div>
        <div className="lf-stories">
          <section>
            <h3><Activity size={16} />动态关联</h3>
            {samples.length ? samples.slice(-3).reverse().map(e => <div className="lf-line" key={e.stage} data-result={e.outcome}>
              <time>{stamp(e.at)}</time><span>{e.stage === 'request' && lane.flow === 'draft' ? '提交草稿' : steps[e.stage]}</span>
              <b>{reasons[e.reason]}</b>
            </div>) : <p>有新日志后自动关联，灰色触手暂时没有观测。</p>}
          </section>
          <section>
            <h3><Clock3 size={16} />静态盘查<span>近 15 分钟</span></h3>
            <p>已采集 {coverage(lane)}/{lane.stages.length} 个服务端触手，{lane.tasks} 个任务中 {lane.complete} 个完整通过。</p>
            <p>写后核验异常 {lane.stages.find(s => s.stage === 'verify')?.fail} 次，刷新回读异常 {lane.stages.find(s => s.stage === 'readback')?.fail} 次。</p>
            <p>{!ready ? '采集不完整，无法确认当前健康。' : lane.pending ? lane.pending + ' 次保存超 30 秒仍缺核验。' : '暂无核验超时。'}
              {lane.origin === 'probe' ? '探针回读不代表客户察觉。' : '客户首次察觉时间未关联。'}</p>
            {overdue && <button type="button" className="lf-return" onClick={() => {
              if (!showingGap) pin(overdue.task);
              inspect('verify');
            }}>查看任务 #{overdue.task} 的核验缺口</button>}
          </section>
          <section>
            <h3><Check size={16} />值班处置{last && <span>{closed ? '上次事件已结案' : last.taken ? '已接手' : '待接手'}</span>}</h3>
            {last?.deliveries.length ? <p>{last.deliveries.map(deliveryText).join('，')}</p> : current ? <p>暂无本事件的投递记录</p> : null}
            <p>{current ? current.review ? current.review === 'incomplete' ? '核查证据不足，等待补齐。' : '已核查。原链路连续两个独立任务通过后自动关闭，已通过 ' + (verifying ? '1' : '0') + '/2。'
              : current.action : closed ? '上次恢复于 ' + stamp(last!.closed!) + '，保留历史观测。' : '出现需要处理的风险后，在这里核查与接手。'}</p>
            {historical && <button type="button" className="lf-return" onClick={() => { pin(undefined); inspect(undefined); }}>返回实时处置</button>}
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
  const { view, issue, reload } = usePerception(open && !!data, source);
  if (!data || !source || Date.now() >= source.expiresAt) return null;
  const lane = target ?? preferred(data);
  const label = data.feed === 'ok' ? channel(lane) + ' · ' + (lane.pending
    ? lane.pending + ' 次保存缺少核验' : coverage(lane) + '/' + lane.stages.length + ' 个触手有样本') : data.issue ? feedIssues[data.issue][0] : feedStatus[data.feed];
  return <Dialog open={open} onOpenChange={value => { warn(false); show(value); }}>
    <DialogTrigger asChild>
      <button type="button" className="lf-launch" aria-label="打开感知系统文学创作关系图">
        <GitFork size={16} /><strong>文学创作</strong><span role="status">{expired ? '通知对应的事件已不在当前窗口，请核对历史记录' : label}</span><b>查看关联<ArrowUpRight size={15} /></b>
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
