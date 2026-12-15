import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ResultIncident, ResultReading } from '../shared/monitor-result.js';
import type { SourceState } from './monitor-results.js';

type ProjectedRow = ResultReading & { incidents?: ResultIncident[] };

/** 当前读数和当时证据必须来自同一次原子写入。私有游标与匿名用户摘要不能进入挂载目录。 */
export function projectResults(sources: SourceState[]): ProjectedRow[] {
  return sources.flatMap(source => source.tasks.map(({ row }) => {
    const incidents = source.incidents?.filter(i => i.taskId === row.id && i.projectId === row.projectId);
    return incidents?.length ? { ...row, incidents } : row;
  }));
}

export async function monitorProjection(scope: string | null, dir = process.env.CDS_MONITOR_VIEW_DIR, now = Date.now(), event?: string, environment?: ResultReading['environment']) {
  if (!dir) return {};
  try {
    const file = join(dir, 'results.json');
    if ((await stat(file)).size > 16_777_216) throw new Error('snapshot size');
    const rows: ProjectedRow[] = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(rows) || rows.some(r => !r.projectId || !r.id || !Number.isFinite(r.nextAt) || !Number.isFinite(r.checkedAt))) {
      throw new Error('snapshot format');
    }
    let resultIncident: ResultIncident | undefined;
    const results = rows.filter(r => (!scope || r.projectId === scope) && (!environment || r.environment === environment)).map(({ incidents, ...row }) => {
      if (event && /^[0-9a-f]{32}$/.test(event)) {
        resultIncident ??= incidents?.find(i => i.projectId === row.projectId && i.taskId === row.id
          && i.environment === row.environment && (i.failure.id === event || i.recovery?.id === event));
      }
      if (now > row.nextAt + 10_000 || row.checkedAt > now + 5000) return { ...row, gap: '独立监控没有按时更新，正在显示上一次结果' };
      if (!row.gap && row.lastAt && now - row.lastAt > 300_000) return { ...row, gap: '近 5 分钟没有新结果，正在显示上一次记录' };
      return row;
    });
    return resultIncident ? { results, resultIncident } : { results };
  } catch {
    return { resultsIssue: '暂时读不到独立监控的记录，其他检查仍可查看' };
  }
}
