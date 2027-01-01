import type { PerceptionView } from '../../../../src/shared/perception-duty';
import type { UptimeTargetSummary } from '@/lib/monitorCenter';
import './perception-panel.css';

/** A cleared queue and a successful build are different observations. */
export function BuildFollowup({ target, view, now }: {
  target: UptimeTargetSummary;
  view?: PerceptionView;
  now: number;
}) {
  const counts = view?.buildFollowup;
  if (!counts || !view || now >= view.expiresAt || target.projectId !== 'cds-self-monitor'
    || target.environment !== 'production' || target.healthCheck?.componentId !== 'deploy.stuck') return null;
  const { observed, running, failed, cancelled, pending, wait, artifact } = counts;
  return <section className="pc-builds" aria-label="MAP 构建结果">
    <div><strong>近一小时 · MAP 超时构建 {observed} 个</strong>
      <span data-state={running ? 'running' : undefined}>已运行 <b>{running}</b></span>
      <span data-state={failed ? 'failed' : undefined}>失败 <b>{failed}</b></span>
      {cancelled > 0 && <span>已取消 <b>{cancelled}</b></span>}
      <span>终态待确认 <b>{pending}</b></span>
    </div>
    {failed > 0 && <div>
      {wait > 0 && <span>阶段等待超时 {wait}</span>}
      {artifact > 0 && <span>本地产物未确认 {artifact}</span>}
      {failed > wait + artifact && <span>其他失败 {failed - wait - artifact}，请核查部署记录</span>}
    </div>}
  </section>;
}
