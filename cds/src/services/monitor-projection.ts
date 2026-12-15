import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ResultReading } from '../shared/monitor-result.js';

/** 仅挂载 view 子目录，业务请求标识、地址与采集游标从不进入 CDS。 */
export async function monitorProjection(scope: string | null, dir = process.env.CDS_MONITOR_VIEW_DIR, now = Date.now()) {
  if (!dir) return {};
  try {
    const file = join(dir, 'results.json');
    if ((await stat(file)).size > 4_194_304) throw new Error('snapshot size');
    const rows: ResultReading[] = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(rows) || rows.some(r => !r.projectId || !r.id || !Number.isFinite(r.nextAt) || !Number.isFinite(r.checkedAt))) {
      throw new Error('snapshot format');
    }
    const results = rows.filter(r => !scope || r.projectId === scope).map(row => {
      if (now > row.nextAt + 10_000 || row.checkedAt > now + 5000) return { ...row, gap: '独立监控没有按时更新，正在显示上一次结果' };
      if (!row.gap && row.lastAt && now - row.lastAt > 300_000) return { ...row, gap: '近 5 分钟没有新结果，正在显示上一次记录' };
      return row;
    });
    return { results };
  } catch {
    return { resultsIssue: '暂时读不到独立监控的记录，其他检查仍可查看' };
  }
}
