import { createHash } from 'node:crypto';
import type { ResultImpact, ResultIncident, ResultReading, ResultSnapshot } from '../shared/monitor-result.js';

// 仅保存在独立进程的私有检查点。任务间隔离，公开视图只含计数。
interface FailureKey { id: string; user?: string; at: number }
export interface ImpactCursor {
  pending?: FailureKey[];
  affected?: FailureKey[];
  incidentId?: string;
}
const limit = 5000;

export function failedRequest(task: string, id: string, at: number, key?: string): FailureKey {
  const user = typeof key === 'string' && key.trim() && key.length <= 200
    ? createHash('sha256').update(task + '/' + key.trim()).digest('hex') : undefined;
  return { id, at, user };
}

function count(keys: FailureKey[], limited = false): ResultImpact {
  const users = new Set<string>();
  let anonymous = 0;
  for (const key of keys) {
    if (key.user) users.add(key.user);
    else anonymous++;
  }
  return { requests: keys.length, users: users.size, anonymous, ...(limited ? { limited: true } : {}) };
}

export function recordImpact(
  cursor: ImpactCursor, row: ResultReading, incidents: ResultIncident[],
  failure: FailureKey | undefined, change?: 'failed' | 'recovered',
) {
  const entry = row.event;
  if (failure && !cursor.incidentId) {
    // 故障尚未开启，和连续判定保留相同的窗口。兼容升级前缺少人员标识的检查点。
    cursor.pending = [...(cursor.pending ?? []), failure].slice(-row.consecutive);
  }
  const snapshot = (impact: ResultImpact): ResultSnapshot => ({
    id: entry!.id, at: entry!.at, title: entry!.title, resultAt: row.lastAt!,
    block: row.block, code: row.code, reason: row.reason, impact: { ...impact },
  });
  const lastFailure = { at: row.lastAt!, code: row.code, block: row.block, reason: row.reason };
  if (change === 'failed' && entry) {
    const keys = cursor.pending ?? [];
    const impact = count(keys, keys.length < row.consecutive);
    cursor.affected = keys;
    cursor.pending = [];
    cursor.incidentId = entry.id;
    incidents.push({ taskId: row.id, projectId: row.projectId, name: row.name,
      environment: row.environment, priority: row.priority, guidance: row.guidance,
      startedAt: keys[0]?.at ?? row.lastAt!, failure: snapshot(impact), impact, lastFailure });
    entry.hasDetail = true;
    return;
  }
  if (!failure) cursor.pending = [];
  if (!cursor.incidentId) return;
  const incident = incidents.find(item => item.failure.id === cursor.incidentId && item.taskId === row.id);
  if (!incident) return;
  if (failure && cursor.affected) {
    if (cursor.affected.length < limit) {
      cursor.affected.push(failure);
      incident.impact = count(cursor.affected, incident.impact.limited);
    } else incident.impact.limited = true;
    incident.lastFailure = lastFailure;
  }
  if (change === 'recovered' && entry) {
    incident.recovery = snapshot(incident.impact);
    entry.hasDetail = true;
    cursor.affected = undefined;
    cursor.incidentId = undefined;
  }
}
