import { CheckCircle2, ChevronDown, ChevronLeft, CircleX, Clock3, GitBranch, PauseCircle } from 'lucide-react';
import { resultAction, resultReason, resultTitle, resultEventPath, type ResultImpact, type ResultIncident, type ResultReading } from '../../../../src/shared/monitor-result';
import type { ResultView } from '@/lib/monitorCenter';
import './result-event-detail.css';

const time = (at: number, now: number) => {
  const date = new Date(at);
  const day = date.toDateString() === new Date(now).toDateString() ? '' : date.toLocaleDateString('zh-CN') + ' ';
  return day + date.toLocaleTimeString('zh-CN', { hour12: false });
};

function people(impact: ResultImpact) {
  if (!impact.users) return '业务未提供用户标识，无法统计人数';
  return `${impact.anonymous || impact.limited ? '至少 ' : ''}${impact.users} 名用户受影响`;
}

function current(incident: ResultIncident, row: ResultReading, gap: string | undefined) {
  const name = incident.name;
  const last = incident.lastFailure;
  const fix = resultAction(last, incident.guidance);
  if (gap) return {
    icon: PauseCircle, tone: 'review', title: name + '暂时没有新结果', text: gap,
    action: '先检查采集是否正常，再核对业务交付记录。', evidence: '尚未取得新的交付证据',
  };
  if (row.state === 'failed') return {
    icon: CircleX, tone: 'failure',
    title: incident.recovery ? name + '再次失败' : resultTitle(row),
    text: incident.recovery ? '原事件已恢复，之后又发生了新的故障。下方只统计原事件。' : row.guidance?.impact,
    action: incident.recovery ? '打开最新事件，核对本轮失败的请求。' : fix,
    evidence: incident.recovery ? '新一轮故障正在处理' : '最近一笔请求仍然失败',
  };
  if (row.state === 'backup') return {
    icon: GitBranch, tone: 'review', title: name + '已由备用线路完成',
    text: '本次交付成功，原线路仍待验证。', action: '保留备用线路，等原线路连续两次成功后再切回。',
    evidence: '备用线路完成了最近一次交付',
  };
  if (row.state === 'verifying') return {
    icon: Clock3, tone: 'review', title: name + '正在确认恢复',
    text: row.businessOnly ? '已有一笔任务完成。' : '原线路已有一笔成功。',
    action: row.businessOnly ? '等待下一笔任务完成，再确认恢复。' : '等待原线路再次成功，再确认恢复。',
    evidence: row.businessOnly ? '已完成 1 笔，还需再成功 1 笔' : '原线路成功 1 次，还需再成功 1 次',
  };
  if (row.state === 'watch') return {
    icon: Clock3, tone: 'review', title: name + '最近一次未完成',
    text: '原事件已结束，最近的失败尚未达到提醒条件。', action: '继续观察下一笔结果。', evidence: '本次失败仅记录',
  };
  if (incident.recovery && (row.state === 'recovered' || row.state === 'delivered')) return {
    icon: CheckCircle2, tone: 'success', title: name + '已恢复',
    text: row.businessOnly ? '连续两笔任务已完成。' : '原线路连续两次交付成功。',
    action: row.businessOnly ? '核对之前失败的任务，只补做未完成的部分。' : '无需再处理线路。请核对之前失败的任务，避免重复补发。',
    evidence: row.businessOnly ? '任务已恢复交付' : '原线路已恢复交付',
  };
  return {
    icon: Clock3, tone: 'review', title: name + '等待确认', text: '还没有足够的恢复证据。',
    action: '核对业务交付记录。', evidence: '等待业务返回结果',
  };
}

export function ResultEventDetail({ summary, eventId, now, readFailed, onBack, onOpen }: {
  summary: ResultView; eventId: string; now: number; readFailed?: boolean;
  onBack: () => void; onOpen?: (id: string) => void;
}) {
  const incident = summary.resultIncident;
  const row = summary.results?.find(r => r.id === incident?.taskId && r.projectId === incident.projectId && r.environment === incident.environment);
  const back = <button type="button" className="re-back" onClick={onBack}><ChevronLeft size={19} aria-hidden />监控总览</button>;
  if (!incident || !row || (incident.failure.id !== eventId && incident.recovery?.id !== eventId)) {
    return <section className="result-event">{back}<div className="re-card" role="status">
      <h2>暂时无法查看这条提醒</h2>
      <p>{summary.resultsIssue || '事件记录已过期，或当前账号没有该项目的查看权限。'}</p>
    </div></section>;
  }
  const { failure, recovery, impact, lastFailure, guidance } = incident;
  const notice = eventId === failure.id ? failure : recovery!;
  const gap = readFailed ? '刷新失败，正在显示上一次记录。' : row.gap ||
    (now > row.nextAt + 10000 ? '独立监控没有按时更新。' : undefined);
  const state = current(incident, row, gap);
  const project = summary.targets.find(t => t.projectId === row.projectId)?.projectName || row.projectId;
  const another = row.event?.hasDetail && row.event.id !== recovery?.id && row.event.id !== failure.id ? row.event.id : undefined;
  const original = notice === failure;
  const showRecovery = !!recovery && original && (state.tone !== 'success' || another);
  const sameFailure = lastFailure.at === failure.resultAt;
  const currentEvidence = recovery && state.tone === 'success' && !another
    ? `${row.businessOnly ? '任务' : '原线路'}于 ${time(recovery.resultAt, now)} 恢复交付` : state.evidence;
  return <section aria-label="事件详情" className="result-event" data-tone={state.tone}>
    <nav>{back}<span>事件详情</span></nav>
    <div className="re-grid">
      <article className="re-card">
        <div className="re-title"><state.icon size={29} aria-hidden /><h2>{state.title}</h2></div>
        <div className="re-context">{row.environment === 'staging' ? '测试环境' : '预览环境'}　·　{project}　·　{incident.priority === 'key' ? '重点任务' : '常规任务'}</div>
        {state.text && <p className="re-summary">{state.text}</p>}
        <dl className="re-facts">
          <dt>{another ? '原事件' : '累计影响'}</dt><dd><strong>{impact.limited ? '至少 ' : ''}{impact.requests} 笔请求失败</strong><br/>{people(impact)}
            {impact.users > 0 && impact.anonymous > 0 && <small>另有 {impact.anonymous} 笔未提供用户标识</small>}
            {impact.limited && <small>仅统计有去重记录的请求</small>}
          </dd>
          <dt>{gap ? '上次失败原因' : '失败原因'}</dt><dd>{resultReason(lastFailure)}
            <small>最近失败于 {time(lastFailure.at, now)}{lastFailure.code && <> · HTTP {lastFailure.code}</>}</small>
          </dd>
          <dt>下一步</dt><dd>{state.action}
            {another && <a className="re-link" href={resultEventPath(another)} onClick={e => {
              if (onOpen) { e.preventDefault(); onOpen(another); }
            }}>查看最新事件</a>}
          </dd>
        </dl>
      </article>
      <article className="re-card re-changes">
        <h3>状态变化</h3>
        <ol>
          <li><state.icon size={20} aria-hidden /><div><header><b>现在</b><time>{time(row.checkedAt, now)}</time></header>
            <p>{currentEvidence}</p>
            {!!gap && <small>最后记录　{row.lastAt ? time(row.lastAt, now) + ' · ' : ''}{resultTitle(row)}</small>}
          </div></li>
          {showRecovery && recovery && <li className="re-ok"><CheckCircle2 size={20} aria-hidden /><div>
            <header><b>原事件恢复</b><time>{time(recovery.at, now)}</time></header><p>{row.businessOnly ? '连续两笔任务完成' : '原线路连续两次成功'}</p>
          </div></li>}
          <li className={original ? 're-bad' : 're-ok'}>{original ? <CircleX size={20} aria-hidden /> : <CheckCircle2 size={20} aria-hidden />}
            <div><header><b>{original ? '失败通知时' : '恢复通知时'}</b><time>{time(notice.at, now)}</time></header>
              <p>{notice.title}</p>
              {original && !sameFailure && <small>{resultReason(failure)}{failure.code ? ' · HTTP ' + failure.code : ''}</small>}
              {notice.impact.requests !== impact.requests && <small>当时有 {notice.impact.requests} 笔失败，{people(notice.impact)}</small>}
            </div>
          </li>
          {!original && <li className="re-bad"><CircleX size={20} aria-hidden /><div>
            <header><b>失败通知时</b><time>{time(failure.at, now)}</time></header><p>{failure.title}</p>
          </div></li>}
        </ol>
        <details><summary>检查记录<ChevronDown size={17} aria-hidden /></summary>
          <dl><dt>检查目标</dt><dd>{guidance?.target || incident.name}</dd>
            <dt>首次失败</dt><dd>{time(incident.startedAt, now)}</dd>
            <dt>触发通知的请求</dt><dd>{time(notice.resultAt, now)}</dd>
            {row.lastSuccessAt && <><dt>最近交付成功</dt><dd>{time(row.lastSuccessAt, now)}</dd></>}
          </dl>
        </details>
      </article>
    </div>
  </section>;
}
