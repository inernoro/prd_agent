import { ArrowRight, Check, Circle, CircleCheck, Clock3, Fingerprint, ListFilter, LockKeyhole, X } from 'lucide-react';
import { budget, checkStart, confirmation, count, earliestWindow, first, kinds, last, runtime, serving, span, stamp, trace, wave, type Evidence, type Frame, type Tone } from './startup';

type Summary = { tone: Tone; name: string; headline: string; number: string; unit?: string; detail: string };
const lead = span(trace.timeout - first);
const second = span(trace.timeout - confirmation);
export function summary(f: Frame): Summary {
  const { at, signal, active, expired, done, verified, external } = f;
  if (!signal) return { tone: 'signal', name: '容量预警', headline: '为什么等了 20 分钟？',
    number: '1,200', unit: '秒 · 启动排队上限', detail: 'CDS 等到超时才判失败。容器数量已超过参考值，现在就查每个服务在等什么。' };
  if (at < confirmation) return { tone: 'warn', name: '首次发现', headline: '5 个服务都在等内存',
    number: count(budget), unit: 'MB 缺口', detail: '启动预算内可用 0 MB。每个请求要留出 1,024 MB 安全余量，先复查同一次部署。' };
  if (!expired) return { tone: 'warn', name: '同一次部署', headline: '5 个服务卡在同一处',
    number: '5 → 1', unit: '条预警', detail: '两次采样确认了同一个内存缺口。合并记录，保留原队列，避免重复告警和重复部署。' };
  if (at < earliestWindow) return { tone: 'bad', name: '原单超时', headline: '比原单报错提前',
    number: lead, detail: '13:35:19 采到第一份证据，13:47:32 报错。按第二次采样确认，也提前了 ' + second + '。' };
  if (at < trace.declined) return { tone: 'signal', name: '余量回升', headline: '先留足一批服务的启动内存',
    number: count(wave), unit: 'MB', detail: '最多并发 3 个启动请求。3 × 512 MB，加上 1,024 MB 安全余量。等待连续 3 次检查通过。' };
  if (at < checkStart) return { tone: 'warn', name: '未受理', headline: '请求被拒绝，暂停重试',
    number: '0', unit: '次启动', detail: 'HTTP 200，事件流返回拒绝。查到镜像核验与立即受理的规则冲突，已确认没有创建新部署。' };
  if (at < trace.dispatched) return { tone: 'signal', name: '再次检查', headline: '锁定原执行器，重新核对余量',
    number: f.checks.length + ' / 3', unit: '次通过', detail: '核对原失败单、当前提交和空闲队列。条件有变化就停止，避免覆盖新部署。' };
  if (!active) return { tone: 'signal', name: '等待受理', headline: '核验同一版本的镜像',
    number: '3 / 3', unit: '次通过', detail: '指定原执行器，先查镜像再申请启动。请求已经提交，等待 CDS 返回新的部署编号。' };
  if (at < trace.ended) return { tone: 'signal', name: '已受理', headline: '原版本已受理，正在启动',
    number: done + ' / 6', unit: '个服务已启动', detail: 'CDS 已受理 ' + trace.sha + '。沿用现有内存限制，不停止其他分支。' };
  if (at < serving) return { tone: 'signal', name: '复核运行版本', headline: '6 个服务都已运行',
    number: verified + ' / 2', unit: '次复查', detail: '核对新部署编号、运行版本和每个服务的镜像摘要。连续通过两次，再检查公网入口。' };
  if (at < trace.denied) return { tone: 'ok', name: '版本通过', headline: '运行清单与目标版本一致',
    number: '6 / 6', unit: '个服务', detail: '2 个镜像使用本次提交，4 个复用已核验的镜像。继续检查两个公开入口。' };
  if (!external.length) return { tone: 'warn', name: '入口待复核', headline: '探测请求在边缘节点被拦截',
    number: 'HTTP 403', detail: '两个入口均拦截了 Python 探测。保留这次失败，按项目的 curl 检查流程核对实际响应。' };
  if (at < last) return { tone: 'signal', name: '公网复测', headline: '逐项核对 MAP 和网关',
    number: external.length + ' / 9', unit: '项通过', detail: '检查首页、就绪接口、脚本和样式。MAP 版本接口还需返回与原提交一致的版本。' };
  return { tone: 'ok', name: '已恢复', headline: 'MAP 测试分支已恢复',
    number: '9 / 9', unit: '项公网检查通过', detail: '原版本 ' + trace.sha + ' 重试获受理 1 次。6 个服务全部运行，MAP 版本接口与原提交一致。' };
}

function Steps({ data }: { data: Frame }) {
  const { at, samples, expired, verified, external } = data;
  const rerun = at >= earliestWindow;
  const proof = at >= trace.ended;
  const after = at >= checkStart;
  const rows: [string, string, number, Tone][] = !rerun ? [
    ['读取部署容量', trace.containers.join(' / ') + ' 个容器', trace.capacityAt, 'signal'],
    ['找到排队原因', '内存不足', first, 'warn'],
    ['合并相同信号', samples.length * 5 + ' 条记录 · 1 起', confirmation, 'warn'],
    ['等待原单结果', '启动超时', trace.timeout, 'bad'],
  ] : !proof ? [
    ['核对可用余量', '已回升', earliestWindow, 'signal'],
    ['初次启动预算复查', at >= trace.declined ? '3 / 3 次通过' : data.checks.length + ' / 3 次通过', trace.oldChecks[0][0], 'signal'],
    ['核对首次受理结果', '拒绝 · 未启动', trace.declined, 'warn'],
    ['再次核对预算', after ? data.checks.length + ' / 3 次通过' : '待检查', checkStart, 'signal'],
    ['原执行器核验镜像', at >= trace.accepted ? '6 / 6 通过' : '核验中', trace.dispatched, 'signal'],
    ['绑定新部署单', '#' + trace.retry, trace.accepted, 'ok'],
  ] : [
    ['服务运行', '6 / 6 正常', trace.ended, 'ok'],
    ['版本清单复查', verified + ' / 2 通过', trace.verified[0], 'ok'],
    ['Python 公网探测', '边缘拦截 403', trace.denied, 'warn'],
    ['MAP 公开入口', Math.min(5, external.length) + ' / 5 通过', trace.tests[0].at, 'ok'],
    ['网关公开入口', Math.max(0, external.length - 5) + ' / 4 通过', trace.tests[5].at, 'ok'],
  ];
  return <ActionSteps at={at} rows={rows} title={proof ? '恢复验证' : rerun ? '处置检查' : '判断过程'}
    note={expired ? '原单 #' + trace.failed : '启动超时线 20 分钟'} />;
}

export function ActionSteps({ at, rows, title, note }: {
  at: number; rows: [string, string, number, Tone][]; title: string; note: string;
}) {
  const active = rows.findIndex(([, , t]) => t > at);
  return <div className="st-steps">
    <div className="st-label"><strong>{title}</strong><span>{note}</span></div>
    <ol>{rows.map(([label, value, t, tone], i) => {
      const lit = t <= at;
      return <li key={label} data-tone={lit ? tone : 'muted'} data-lit={lit || undefined}>
        <span>{lit ? tone === 'bad' ? <X/> : <Check/> : i === active ? <Clock3/> : <Circle/>}</span>
        <time>{lit ? stamp(t) : '—'}</time>
        <b>{label}</b><em>{lit ? value : i === active ? '等待中' : '待检查'}</em>
      </li>;
    })}</ol>
  </div>;
}

export function DecisionPanel({ cue, labels, phase, source, finished }: {
  cue: Summary; labels: string[]; phase: number; source: string; finished: boolean;
}) {
  return <>
    <div className="st-path" style={{ '--step': phase } as React.CSSProperties}>
      {labels.map((text, i) =>
        <span key={text} data-current={phase === i || undefined} data-past={i < phase || undefined}>
          {i < phase || finished ? <CircleCheck /> : <i>{i + 1}</i>}{text}</span>)}
    </div>
    <section className="st-hero" data-tone={cue.tone}>
      <div className="st-meta"><span><i/>{cue.name}</span>
        <code>MAP · {source}</code></div>
      <div className="st-decision" key={cue.name}>
        <h2>{cue.headline}</h2>
        <div className="st-number"><b>{cue.number}</b>{cue.unit && <span>{cue.unit}</span>}</div>
        <p>{cue.detail}</p>
      </div>
    </section>
  </>;
}

export function StartupActions({ data, inspect }: { data: Frame; inspect(): void }) {
  const { at, active, expired } = data;
  const cue = summary(data);
  const phase = at >= trace.ended ? 2 : at >= earliestWindow ? 1 : 0;
  return <>
    <DecisionPanel cue={cue} phase={phase} finished={at >= last} source={trace.sha} labels={['感知预警', '受控重试', '验证恢复']}/>
    <Steps data={data} />
    <button className="st-summary" onClick={inspect}>
      <div><span>{expired ? '首份证据提前量' : '原单已等'}</span><b>{expired ? lead : data.samples.length ? span(data.samples.at(-1)![1] * 1000) : '—'}</b></div>
      <div><span>{active ? '新部署受理至完成' : '已受理重试'}</span>
        <b>{active ? (at >= trace.ended ? runtime + ' 秒' : '执行中') : '0 次'}</b></div>
      <ArrowRight />
    </button>
  </>;
}

export function EvidenceList({ data, close, measured }: {
  data: { events: Evidence[]; active?: boolean }; close(): void; measured?: boolean;
}) {
  return <div className="st-drawer" aria-label="已发生的事件">
    <div className="st-label"><strong><ListFilter />处置时间线</strong><button onClick={close} autoFocus>返回<X /></button></div>
    <div className="st-source"><Fingerprint />{measured ? 'MAP · 本次部署与独立进程的记录' : trace.sha + ' · #' + trace.failed}
      {data.active && <> <ArrowRight /> #{trace.retry}</>}
    </div>
    <div className="st-evidence-list" data-measured={measured || undefined}>
      {data.events.map((e, i) => <div key={i} data-tone={e.tone}>
        <time>{stamp(e.at)}{measured && '.' + String(e.at % 1000).padStart(3, '0')}</time><span>{e.source} · {e.text}</span><b>{e.value}</b>
      </div>)}
    </div>
    <small><LockKeyhole/>只读回放 · 北京时间 · {measured ? '预警时间取自本地账本' : '预警为事后复算'}</small>
  </div>;
}

export function PublicChecks({ data }: { data: Frame }) {
  return <section className="st-public mh-panel">
    <div className="st-label"><strong>公网验证</strong><span>状态码、内容类型与返回值</span></div>
    {['map', 'gateway'].map(service => <div key={service}><b>{service === 'map' ? 'MAP' : '网关'}</b>
      {trace.tests.filter(t => t.entry === service).map(t =>
        <span key={t.kind} data-tone={t.at <= data.at ? 'ok' : 'muted'}>{t.at <= data.at ? <CircleCheck/> : <Circle/>}{kinds[t.kind]}</span>)}</div>)}
  </section>;
}
