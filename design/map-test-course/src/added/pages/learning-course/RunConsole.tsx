import { formatDuration } from './registry';
import type { AgentRun } from './types';

const TAG = { done: ['OK', 'ok'], running: ['RUN', 'run'], failed: ['FAIL', 'bad'], waiting: ['', ''] } as const;

/* 智能体运行日志：阶段逐行出现，可插入产出行（例如拟出的一课）；进度与预计时间做配角。模型名来自运行记录（网关返回）。 */
export function RunConsole({ run, title, lines = [] }: { run: AgentRun; title: string; lines?: { tag: string; text: string }[] }) {
  const live = run.status === 'queued' || run.status === 'running';
  const shown = run.stages.filter(s => s.status !== 'waiting');
  const pending = run.stages.length - shown.length;
  return (
    <div className="flex flex-col gap-3" data-lc="agent-run" data-run-status={run.status}>
      <div>
        <div className="t-strong">{title}</div>
        {run.model && <div className="t-xs t-mute lc-mono" data-lc="run-model">{run.model.model} · {run.model.platform}</div>}
      </div>
      {live && <div className="lc-meter"><span style={{ width: `${run.progress}%` }} /></div>}
      <div className="lc-log" aria-live="polite">
        {shown.map((s, i) => {
          const [tag, tone] = TAG[s.status];
          return (
            <div key={s.key} className="lc-log-line" data-stage={s.key} data-stage-status={s.status}>
              <span>{i + 1}/{run.stages.length}</span>
              <span className="lc-log-tag" data-tone={tone}>{tag}</span>
              <span style={{ color: 'var(--ink)' }}>{s.label}{s.detail ? <span className="t-mute"> · {s.detail}</span> : null}{s.status === 'running' && <span className="lc-caret" />}</span>
            </div>
          );
        })}
        {lines.map((l, i) => (
          <div key={`${l.tag}-${i}`} className="lc-log-line"><span>#{i + 1}</span><span className="lc-log-tag" data-tone="find">{l.tag}</span><span style={{ color: 'var(--ink)' }}>{l.text}</span></div>
        ))}
        {pending > 0 && live && <div className="lc-log-line"><span>…</span><span /><span>还有 {pending} 步</span></div>}
      </div>
      {live && (
        <div className="t-xs t-mute">
          {run.status === 'queued' ? '排队中' : `已用 ${formatDuration(run.elapsedSec)}`}{run.remainSec != null ? ` · 预计还需约 ${formatDuration(run.remainSec)}` : ''}
          <br />依据{run.estimateBasis}。可以先离开，回来会接着显示。
        </div>
      )}
    </div>
  );
}
