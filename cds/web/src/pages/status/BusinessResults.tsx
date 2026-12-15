import { CircleCheck, CircleX, Clock3, GitBranch, TriangleAlert } from 'lucide-react';
import { resultTitle, type ResultReading } from '../../../../src/shared/monitor-result';
import { formatClock, type UptimeSummary } from '@/lib/monitorCenter';

const order = (r: ResultReading) => r.state === 'failed' ? 0 : r.gap ? 1 : r.state === 'backup' ? 2 : r.state === 'watch' ? 3 : 4;
const icons = { failed: CircleX, watch: TriangleAlert, waiting: Clock3, delivered: CircleCheck, backup: GitBranch, recovered: CircleCheck };

export function BusinessResults({ summary, now, environment, project, compact }: {
  summary: UptimeSummary; now: number; environment?: string; project?: string | null; compact?: boolean;
}) {
  if (summary.resultsIssue) return <div role="alert" className="result-issue">{summary.resultsIssue}</div>;
  const rows = summary.results?.filter(r => (!project || project === r.projectId)
    && (!environment || environment === 'all' || environment === r.environment))
    .map(r => now > r.nextAt + 10_000 ? { ...r, gap: '独立监控没有按时更新' } : r)
    .sort((a, b) => order(a) - order(b) || Number(a.priority !== 'key') - Number(b.priority !== 'key') || (b.lastAt || 0) - (a.lastAt || 0));
  if (!rows?.length) return null;
  const projects = new Map(summary.targets.map(t => [t.projectId, t.projectName]));
  return <section className="business-results" aria-label="独立监控测试记录">
    {(compact ? rows.slice(0, 1) : rows).map(row => {
      const Icon = row.gap ? Clock3 : icons[row.state];
      const title = row.gap ? row.name + ' · ' + row.gap : resultTitle(row);
      return <details key={row.id} className="business-result" data-state={row.gap ? 'gap' : row.state}>
        <summary>
          <Icon className="result-symbol" aria-hidden />
          <span className="result-content">
            <strong>{title}</strong>
            <span>{row.environment === 'staging' ? '测试' : '预览'} · {projects.get(row.projectId) || row.projectId} · {row.priority === 'key' ? '重点任务' : '常规任务'}{row.code ? <> · <span className="whitespace-nowrap">HTTP {row.code}</span></> : null}</span>
          </span>
          <span className="result-time">{row.lastAt ? formatClock(row.lastAt) : '等待结果'} · 仅演练</span>
        </summary>
        <div className="result-evidence">
          {row.gap && row.lastAt ? <p>上次记录　{resultTitle(row)}</p> : null}
          <p>检查目标　{row.guidance?.target || row.name}</p>
          {row.lastSuccessAt ? <p>最近成功　{formatClock(row.lastSuccessAt)}</p> : null}
          {row.state === 'failed' && row.guidance ? <p>{row.guidance.impact} {row.guidance.action}</p> : null}
          <p>最近采集　{formatClock(row.checkedAt)} · 下次预计 {formatClock(row.nextAt)}</p>
          <p>{row.event ? `测试收件箱　${formatClock(row.event.at)} · ${row.event.title}` : '尚未触发提醒'} · 未向用户发送</p>
          {compact && rows.length > 1 ? <p>监控列表中可查看全部 {rows.length} 项测试记录。</p> : null}
        </div>
      </details>;
    })}
  </section>;
}
