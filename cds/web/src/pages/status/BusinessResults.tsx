import { Bell, BellOff, Check, ChevronDown, CircleCheck, CircleX, Clock3, GitBranch, PauseCircle, X } from 'lucide-react';
import { resultTitle, resultAction, resultEventPath, type ResultReading } from '../../../../src/shared/monitor-result';
import { formatClock, type ResultView } from '@/lib/monitorCenter';
import './business-results.css';

const states = {
  failed: { icon: CircleX, label: '需要处理', order: 0 },
  gap: { icon: PauseCircle, label: '缺少新数据', order: 1 },
  backup: { icon: GitBranch, label: '备用线路交付', order: 2 },
  verifying: { icon: Clock3, label: '恢复确认中', order: 2 },
  recovered: { icon: CircleCheck, label: '已恢复', order: 3 },
  watch: { icon: Clock3, label: '仅记录', order: 4 },
  waiting: { icon: Clock3, label: '等待结果', order: 5 },
  delivered: { icon: CircleCheck, label: '已成功', order: 6 },
};
const status = (row: ResultReading) => states[row.gap ? 'gap' : row.state];
const order = (row: ResultReading) => row.state === 'failed' ? 0 : status(row).order;
const time = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
const clock = (at: number, now: number) => new Date(at).toDateString() === new Date(now).toDateString() ? time(at) : formatClock(at);

function conclusion(row: ResultReading): [string, string?, string?] {
  if (row.gap) return [`${row.name}暂时没有新结果`, row.gap,
    row.lastAt ? `上次记录　${resultTitle(row)}` : undefined];
  if (row.state === 'failed') {
    const action = resultAction(row, row.guidance);
    return [resultTitle(row), row.guidance?.impact, action];
  }
  if (row.state === 'recovered') return [`${row.name}已恢复`, row.businessOnly ? '连续两笔任务已完成。' : '原线路已连续两次成功。', '此前失败的任务仍需单独核对。'];
  if (row.state === 'verifying') return [`${row.name}已成功一次`, row.businessOnly ? '下一笔任务也完成后，再确认恢复。' : '原线路再成功一次，才能确认恢复。'];
  if (row.state === 'backup') return [`${row.name}已由备用线路完成`, '原线路仍待验证。'];
  if (row.state === 'watch') return [
    row.code === 429 ? `${row.name}最近一次被限流` : row.reason === 'request_limit' ? `${row.name}触发请求限制` : resultTitle(row),
    '这次失败只做记录，不发送提醒。',
  ];
  return [resultTitle(row)];
}

function RecentResults({ row, now }: { row: ResultReading; now: number }) {
  if (!row.recent?.length) return null;
  return <ol className="br-history" aria-label="最近的交付结果，按时间从早到晚">
    {row.recent.map((entry, index) => {
      const failed = entry.outcome === 'failed';
      const Icon = failed ? X : entry.route === 'backup' ? GitBranch : Check;
      const label = failed ? '失败' : entry.route === 'backup' ? '备用成功' : '成功';
      return <li key={index} data-outcome={entry.outcome}>
        <Icon aria-hidden size={22} strokeWidth={3} />
        <span>{label}{failed && entry.code ? ` ${entry.code}` : ''}</span>
        <time dateTime={new Date(entry.at).toISOString()}>{clock(entry.at, now)}</time>
      </li>;
    })}
  </ol>;
}

function Evidence({ row, now, context }: { row: ResultReading; now: number; context: string }) {
  const event = row.event;
  const isFailure = event?.state === 'failed';
  const Receipt = isFailure ? CircleX : CircleCheck;
  return <div className="br-evidence">
    {event && <div className="br-receipt" data-kind={event.state}>
      <Receipt size={21} aria-hidden />
      <div><strong>{event.title}</strong><div>{context}</div></div>
    </div>}
    <dl>
      {event && <><dt>上次提醒</dt><dd>{clock(event.at, now)} · {isFailure ? '失败' : '恢复'}提醒已记录</dd></>}
      <dt>检查目标</dt><dd>{row.guidance?.target || row.name}</dd>
      {row.code && <><dt>最近响应</dt><dd>HTTP {row.code}</dd></>}
      {row.lastSuccessAt && <><dt>最近成功</dt><dd>{clock(row.lastSuccessAt, now)}</dd></>}
      <dt>最近采集</dt><dd>{clock(row.checkedAt, now)}</dd>
    </dl>
    {event?.hasDetail && <a className="br-event-link" href={resultEventPath(event.id)}>查看事件详情</a>}
  </div>;
}

function ResultCard({ row, context, now, featured }: { row: ResultReading; context: string; now: number; featured: boolean }) {
  const { icon: Icon, label, order: rank } = status(row);
  const [title, impact, action] = conclusion(row);
  const at = row.gap ? row.checkedAt : row.lastAt;
  const content = <>
    {(impact || action) && <div className="br-guidance">
      {impact && <p>{impact}</p>}{action && <p>{action}</p>}
    </div>}
    <RecentResults row={row} now={now} />
  </>;
  const evidence = <Evidence row={row} context={context} now={now} />;
  const receipt = row.event
    ? `${row.event.state === row.state && !row.gap ? '' : '上次'}${row.event.state === 'failed' ? '失败' : '恢复'}提醒已记录`
    : '未触发提醒';
  const brief = row.state === 'watch' ? row.name + (row.code === 429 ? '被限流' : row.reason === 'request_limit' ? '触发请求限制' : '未完成') : row.name;
  const state = row.gap ? 'gap' : row.state;
  if (!featured) return <details data-state={state} className="br-brief">
    <summary>
      <Icon aria-hidden size={21} />
      <div><strong>{rank <= 3 ? title : brief}</strong><div className="br-context">{context}</div></div>
      <span>{label}</span><ChevronDown aria-hidden size={16} />
    </summary>
    <div className="br-body">
      {rank > 3 && <strong>{title}</strong>}{content}{evidence}
    </div>
  </details>;
  const Notify = row.event ? Bell : BellOff;
  return <article data-state={state} className="br-lead">
    <div className="br-body">
      <div className="br-state"><Icon size={23} strokeWidth={2.3} aria-hidden />{label}
        {at && <time dateTime={new Date(at).toISOString()}>{clock(at, now)}</time>}
      </div>
      <h2>{title}</h2>
      <div className="br-context">{context}</div>
      {content}
    </div>
    {row.event?.hasDetail ? <div className="br-more">
      <a className="br-event-link" href={resultEventPath(row.event.id)}><Notify size={17} aria-hidden />{receipt}<strong>查看事件详情</strong></a>
    </div> : <details className="br-more">
      <summary><Notify size={17} aria-hidden />{receipt}<span><span className="br-show">查看详情</span><span className="br-hide">收起详情</span></span><ChevronDown aria-hidden size={16} /></summary>
      {evidence}
    </details>}
  </article>;
}

export function BusinessResults({ summary, now, environment, project }: {
  summary: ResultView; now: number; environment?: string; project?: string | null;
}) {
  if (summary.resultsIssue) return <div role="alert" className="result-issue">{summary.resultsIssue}</div>;
  const rows = summary.results?.filter(r => (!project || project === r.projectId)
    && (!environment || environment === 'all' || environment === r.environment))
    .map(r => !r.gap && now > r.nextAt + 10_000 ? { ...r, gap: '独立监控没有按时更新' } : r)
    .sort((a, b) => order(a) - order(b) || Number(a.priority !== 'key') - Number(b.priority !== 'key') || (b.lastAt || 0) - (a.lastAt || 0));
  if (!rows?.length) return null;
  const projects = new Map(summary.targets.map(t => [t.projectId, t.projectName]));
  const card = (row: ResultReading, featured = false) => {
    const context = [row.environment === 'staging' ? '测试环境' : '预览环境', projects.get(row.projectId) || row.projectId,
      row.priority === 'key' ? '重点任务' : '常规任务'].join('  ·  ');
    return <ResultCard key={row.id} row={row} context={context} now={now} featured={featured} />;
  };
  const other = rows.slice(1);
  const urgent = other.filter(row => status(row).order <= 2);
  const quiet = other.filter(row => status(row).order > 2);
  return <section className="business-results" aria-label="独立监控测试记录">
    {card(rows[0], true)}
    {urgent.length > 0 && <div className="br-others">{urgent.map(row => card(row))}</div>}
    {quiet.length > 0 && (quiet.length > 3
      ? <details className="br-others br-fold">
        <summary>其他任务（{quiet.length}）<ChevronDown aria-hidden size={16} /></summary>
        {quiet.map(row => card(row))}
      </details>
      : <div className="br-others"><h3>其他任务</h3>{quiet.map(row => card(row))}</div>)}
  </section>;
}
