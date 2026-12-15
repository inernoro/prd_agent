import { CircleCheck, CircleX, Clock3, GitBranch, TriangleAlert } from 'lucide-react';
import { resultTitle, type ResultReading } from '../../../../src/shared/monitor-result';
import { formatClock, type UptimeSummary } from '@/lib/monitorCenter';

const order = (r: ResultReading) => r.state === 'failed' ? 0 : r.gap ? 1 : r.state === 'backup' || r.state === 'verifying' ? 2 : r.state === 'recovered' ? 3 : r.state === 'watch' ? 4 : 5;
const icons = { failed: CircleX, verifying: Clock3, watch: TriangleAlert, waiting: Clock3, delivered: CircleCheck, backup: GitBranch, recovered: CircleCheck };

export function BusinessResults({ summary, now, environment, project, compact }: {
  summary: UptimeSummary; now: number; environment?: string; project?: string | null; compact?: boolean;
}) {
  if (summary.resultsIssue) return <div role="alert" className="result-issue">{summary.resultsIssue}</div>;
  const rows = summary.results?.filter(r => (!project || project === r.projectId)
    && (!environment || environment === 'all' || environment === r.environment))
    .map(r => now > r.nextAt + 10_000 ? { ...r, gap: '独立监控没有按时更新' } : r)
    .sort((a, b) => order(a) - order(b) || Number(a.priority !== 'key') - Number(b.priority !== 'key') || (b.lastAt || 0) - (a.lastAt || 0));
  if (!rows?.length) return null;
  const clock = (at: number) => new Date(at).toDateString() === new Date(now).toDateString()
    ? new Date(at).toLocaleTimeString('zh-CN', { hour12: false }) : formatClock(at);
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
            <span>{row.environment === 'staging' ? '测试' : '预览'} · {projects.get(row.projectId) || row.projectId} · {row.priority === 'key' ? '重点任务' : '常规任务'}</span>
          </span>
          <span className="result-time">{row.lastAt ? clock(row.lastAt) : '等待结果'}{row.code ? ` · HTTP ${row.code}` : ''} · 仅演练</span>
        </summary>
        <div className="result-evidence">
          {row.gap && row.lastAt ? <p>上次记录　{resultTitle(row)}</p> : null}
          {row.state === 'failed' && row.guidance ? <div className="result-action">
            <p>{row.guidance.impact}</p>
            <p><strong>下一步</strong>　{row.guidance.action}</p>
          </div> : null}
          <dl>
            <dt>检查目标</dt><dd>{row.guidance?.target || row.name}</dd>
            {row.lastSuccessAt ? <><dt>最近成功</dt><dd>{clock(row.lastSuccessAt)}</dd></> : null}
            <dt>最近采集</dt><dd>{clock(row.checkedAt)}{row.nextAt > now ? ` · 下次 ${clock(row.nextAt)}` : ''}</dd>
            <dt>测试提醒</dt><dd>{row.event ? `${clock(row.event.at)} · ${row.event.state === 'failed' ? '失败' : '恢复'}提醒已记录`
              : row.state === 'watch' ? '尚未达到提醒条件' : '未触发'}</dd>
          </dl>
          {row.event && row.event.title !== resultTitle(row) ? <p className="result-previous">上次提醒　{row.event.title}</p> : null}
          {compact && rows.length > 1 ? <p>监控列表中可查看全部 {rows.length} 项测试记录。</p> : null}
        </div>
      </details>;
    })}
  </section>;
}
