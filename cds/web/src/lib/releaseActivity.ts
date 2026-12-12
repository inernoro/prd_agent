/**
 * 发布活动的展示判定：谁用什么方式发的、什么时候发的、接下来什么时候会自动发。
 * 全部是纯函数，环境总览和发布记录共用同一套口径。
 */

import type { CenterRow, ReleaseRun, ScheduledJobActionSummary, ScheduledJobSummary } from '@/pages/release-center/types';

/** 终端颜色、光标移动和其它控制字符。远端 docker 的输出带着它们，直接显示就是乱码。 */
// eslint-disable-next-line no-control-regex
const TERMINAL_CONTROL = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])|[\u0000-\u0008\u000b-\u001f\u007f]/g;

export function cleanReleaseLog(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(TERMINAL_CONTROL, '');
}

export type ReleaseTrigger = 'rollback' | 'scheduled' | 'agent' | 'manual' | 'unknown';

export const RELEASE_TRIGGER_LABELS: Record<ReleaseTrigger, string> = {
  rollback: '回滚',
  scheduled: '定时',
  agent: 'Agent',
  manual: '手动',
  unknown: '来源未记录',
};

/** 这次发布是怎么触发的。只认后端记下的身份，认不出就说没记录。 */
export function releaseTrigger(run: Pick<ReleaseRun, 'operator' | 'rollbackOf'>): ReleaseTrigger {
  if (run.rollbackOf) return 'rollback';
  const operator = run.operator || '';
  if (operator.startsWith('system:scheduled-job:')) return 'scheduled';
  if (operator.startsWith('ai:')) return 'agent';
  if (operator.startsWith('user:')) return 'manual';
  return 'unknown';
}

const two = (value: number): string => String(value).padStart(2, '0');

/** 「今天 04:05 / 昨天 21:40 / 12 月 3 日 09:00」。不是今年才带年份。 */
export function releaseMoment(value: string | null | undefined, nowMs: number): string {
  const at = value ? new Date(value) : null;
  if (!at || Number.isNaN(at.getTime())) return '';
  const now = new Date(nowMs);
  const dayStart = (date: Date): number => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((dayStart(at) - dayStart(now)) / 86_400_000);
  const clock = `${two(at.getHours())}:${two(at.getMinutes())}`;
  if (days === 0) return `今天 ${clock}`;
  if (days === -1) return `昨天 ${clock}`;
  if (days === 1) return `明天 ${clock}`;
  const date = `${at.getMonth() + 1} 月 ${at.getDate()} 日 ${clock}`;
  return at.getFullYear() === now.getFullYear() ? date : `${at.getFullYear()} 年 ${date}`;
}

export interface ScheduledReleaseEntry {
  key: string;
  job: ScheduledJobSummary;
  action: ScheduledJobActionSummary;
  targetId: string;
  /** 归档或删除的环境查不到名字，此时为空，界面写明环境已不在。 */
  targetName: string;
}

function actionsOf(job: ScheduledJobSummary): ScheduledJobActionSummary[] {
  return job.actions && job.actions.length > 0 ? job.actions : job.target ? [job.target] : [];
}

/**
 * 全项目的自动发布，一个「任务 × 环境」一行。
 * 顺序：会按时触发的按时间先后，其次是推送触发和手动触发，停用的排最后。
 */
export function scheduledReleases(jobs: ScheduledJobSummary[], rows: CenterRow[]): ScheduledReleaseEntry[] {
  const names = new Map(rows.map((row) => [row.target.id, row.target.name]));
  const rank = (entry: ScheduledReleaseEntry): number => (!entry.job.enabled ? 2 : entry.job.nextRunAt ? 0 : 1);
  return jobs
    .flatMap((job) => actionsOf(job)
      .filter((action) => action.type === 'release' && action.targetId)
      .map((action, index) => ({
        key: `${job.id}:${action.targetId}:${index}`,
        job,
        action,
        targetId: action.targetId as string,
        targetName: names.get(action.targetId as string) || '',
      })))
    .sort((a, b) => rank(a) - rank(b)
      || String(a.job.nextRunAt || '').localeCompare(String(b.job.nextRunAt || ''))
      || a.job.name.localeCompare(b.job.name));
}

/** 触发条件的一句话。 */
export function releaseScheduleText(job: ScheduledJobSummary): string {
  const { schedule } = job;
  if (schedule.type === 'daily') return `每天 ${schedule.timeOfDay || '--:--'}`;
  if (schedule.type === 'interval') {
    const minutes = schedule.intervalMinutes || 0;
    return minutes > 0 && minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : `每 ${minutes || '-'} 分钟`;
  }
  if (schedule.type === 'push') {
    return schedule.event === 'pr-open' ? `${schedule.branchPattern || '任意分支'} 开 PR 时` : `推送 ${schedule.branchPattern || '任意分支'} 时`;
  }
  return '手动触发';
}
