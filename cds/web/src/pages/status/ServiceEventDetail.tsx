import { useEffect, useState } from 'react';
import { CheckCircle2, ChevronLeft, CircleX, Clock3 } from 'lucide-react';
import { apiRequest } from '@/lib/api';
import { formatClock, hasIncidentRecoveryEvidence, type UptimeIncidentView, type UptimeSample, type UptimeTargetSummary } from '@/lib/monitorCenter';
import { incidentNotificationSnapshot, measurementView } from '@/lib/monitorMeasurement';
import { targetStory } from '@/lib/statusHome';
import { resultReason } from '../../../../src/shared/monitor-result';
import './result-event-detail.css';

type Entry = { targetId: string; incidentId: string; detectedAt?: string; reportId?: string };

function describe(sample?: UptimeSample, label?: string) {
  if (!sample) return '这次检查没有保留读数';
  if (sample.noData) return '采集未取得有效读数，无法判断业务是否成功';
  const measure = measurementView(sample);
  if (measure) {
    const readable = (value: string) => value.replace(/ count$/, '');
    return `${label || '实际读数'} ${readable(measure.actual)}，预期 ${readable(measure.expected)}`;
  }
  if (sample.code) return `${sample.up ? '检查通过' : '检查失败'} · HTTP ${sample.code}`;
  return sample.up ? '检查通过' : '检查未通过';
}

/** 常规探测没有逐笔交付证据，禁止把采样次数、历史汇总值当成受影响人数。 */
export function ServiceEventFacts({ incident, target, entry, now, readFailed, onService }: {
  incident: UptimeIncidentView; target: UptimeTargetSummary; entry: Entry; now: number; readFailed?: boolean; onService: () => void;
}) {
  const snapshot = incidentNotificationSnapshot(incident, target.id, entry.detectedAt);
  const current = targetStory(target, now);
  const recovery = hasIncidentRecoveryEvidence(incident);
  const latest = target.lastSample;
  const unavailable = readFailed || current.incomplete || current.state === 'unknown' || current.state === 'overdue';
  const down = current.state === 'down';
  const healthy = !unavailable && !down && latest?.up;
  const tone = unavailable ? 'review' : healthy ? 'success' : 'failure';
  const Icon = unavailable ? Clock3 : healthy ? CheckCircle2 : CircleX;
  const Then = !snapshot.sample || snapshot.sample.noData ? Clock3 : snapshot.sample.up ? CheckCircle2 : CircleX;
  const guidance = target.healthCheck?.guidance;
  const failed = incident.startedSample;
  const name = guidance?.target || target.name;
  const title = readFailed ? name + '暂时没有新数据'
    : healthy && !guidance?.windowSeconds ? name + (recovery ? '已恢复' : '最近一次检查通过')
    : !unavailable && down && recovery && !latest?.up ? name + '再次出现异常' : current.title;
  const cause = failed?.noData ? '当时未取得有效读数，先核对采集通道'
    : measurementView(failed) ? describe(failed, guidance?.readingLabel)
    : failed?.code ? resultReason(failed) + ' · HTTP ' + failed.code
    : '原记录没有保留失败原因，可按发生时间核对服务日志';
  const action = unavailable ? '先核对采集状态，再确认业务是否可用。'
    : healthy ? '当前检查已通过。请核对故障期间的业务记录。'
    : latest?.up ? '最近一次检查已通过，等待达到恢复条件。'
    : guidance?.action || (latest?.code === 502 || latest?.code === 504
      ? '按失败时间核对网关和上游服务日志，再复查入口。'
      : '查看服务检查记录，核对最近的异常读数和服务日志。');
  return <div className="re-grid" data-tone={tone}>
    <article className="re-card">
      <div className="re-title"><Icon size={29} aria-hidden /><h2>{title}</h2></div>
      <div className="re-context">{target.environmentLabel} · {target.projectName || target.projectId}</div>
      <dl className="re-facts">
        <dt>检查目标</dt><dd>{name}</dd>
        <dt>影响范围</dt><dd>{guidance?.impact || '该检查只记录服务状态，未统计失败请求或受影响人数。'}</dd>
        <dt>故障记录</dt><dd>{cause}</dd>
        <dt>下一步</dt><dd>{action}</dd>
      </dl>
    </article>
    <article className="re-card re-changes">
      <h3>状态变化</h3>
      <ol>
        <li><Icon size={20} aria-hidden /><div><header><b>现在</b>{latest && <time>{formatClock(latest.t)}</time>}</header>
          <p>{readFailed ? '读取失败，等待下次更新' : current.evidence || describe(latest ?? undefined, guidance?.readingLabel)}</p></div></li>
        {recovery && snapshot.kind !== 'recovery' && <li className="re-ok"><CheckCircle2 size={20} aria-hidden />
          <div><header><b>原事件恢复</b><time>{formatClock(incident.endedAt!)}</time></header></div></li>}
        <li className={snapshot.kind === 'recovery' ? 're-ok' : snapshot.kind === 'alert' ? 're-bad' : ''}><Then size={20} aria-hidden />
          <div><header><b>{snapshot.kind === 'recovery' ? '恢复通知时' : '通知时'}</b>{snapshot.at && <time>{formatClock(snapshot.at)}</time>}</header>
            <p>{snapshot.sample ? describe(snapshot.sample, guidance?.readingLabel) : '没有找到这条通知对应的检查记录'}</p></div></li>
      </ol>
      <div className="re-options">
        <button type="button" onClick={onService}>查看服务检查</button>
        {entry.reportId && <a href={'/reports?report=' + encodeURIComponent(entry.reportId)}>查看事件报告</a>}
      </div>
    </article>
  </div>;
}

export function ServiceEventDetail({ entry, target, generatedAt, now, readFailed, onBack, onService }: {
  entry: Entry; target?: UptimeTargetSummary; generatedAt: number; now: number; readFailed: boolean; onBack: () => void; onService: () => void;
}) {
  const [incident, setIncident] = useState<UptimeIncidentView | null>();
  useEffect(() => {
    if (!target) return;
    const controller = new AbortController();
    void apiRequest<{ incident: UptimeIncidentView }>('/api/uptime/incidents/' + encodeURIComponent(entry.incidentId),
      { signal: controller.signal }).then(({ incident: item }) => {
      if (controller.signal.aborted) return;
      setIncident(item.id === entry.incidentId && item.targetId === entry.targetId && item.projectId === target.projectId ? item : null);
    }).catch(() => { if (!controller.signal.aborted) setIncident(null); });
    return () => controller.abort();
  }, [entry.incidentId, entry.targetId, generatedAt, target?.projectId]);
  return <section className="result-event" aria-label="事件详情">
    <nav><button type="button" className="re-back" onClick={onBack}><ChevronLeft size={19} aria-hidden />监控总览</button><span>事件详情</span></nav>
    {!target || incident === null ? <div role="status" className="re-card">暂时无法查看原事件，请检查项目权限或事件是否仍保留。</div>
      : incident ? <ServiceEventFacts {...{ target, entry, incident, now, readFailed, onService }} />
      : <div role="status" className="re-card">正在核对通知时的记录…</div>}
  </section>;
}
