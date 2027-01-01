import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { projectActivity, projectLiterary } from './literary-projection.js';
import { join } from 'node:path';
import { projectStartQueue } from './start-queue-projection.js';
import { inspectionStates, perceptionStates, type InspectionCoverage, type PerceptionCase, type PerceptionView } from '../shared/perception-duty.js';

function projectCoverage(input: InspectionCoverage[], now: number): InspectionCoverage[] {
  if (!Array.isArray(input) || input.length !== 2 || new Set(input.map(c => c.kind)).size !== 2) throw new Error('invalid plans');
  return input.map(({ kind, state, checked, skipped, failed, unknown, completedAt, readbackSkipped, noticeFailed }) => {
    if ((kind !== 'models' && kind !== 'core') || !inspectionStates.includes(state)
        || ![checked, skipped, failed, unknown].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 10000)
        || failed + unknown > checked || (completedAt !== 0 && !validTime(completedAt, now))
        || typeof readbackSkipped !== 'boolean' || typeof noticeFailed !== 'boolean'
        || (readbackSkipped && (kind !== 'core' || !skipped))) throw new Error('invalid coverage');
    return { kind, state, checked, skipped, failed, unknown, completedAt, readbackSkipped, noticeFailed };
  });
}

type Target = { id: string; environment?: string; projectId?: string; overviewIncluded?: boolean };
type Projection = { perception?: PerceptionView; perceptionIssue?: string };
const maxSize = 1024 * 1024;
const validText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);
const validTime = (v: number, now: number) => Number.isSafeInteger(v) && v >= 0 && v <= now + 5000;

function projectCase(row: PerceptionCase, now: number, isolated: boolean): PerceptionCase {
  if (!validText(row.id, 12) || !/^[0-9a-f]{12}$/.test(row.id) || !validText(row.projectId, 160)
      || row.environment !== (isolated ? 'isolated' : 'production') || !perceptionStates.includes(row.state)
      || !validText(row.title, 160) || !validText(row.evidence, 512) || !validText(row.action, 512)
      || !validTime(row.openedAt, now) || !validTime(row.observedAt, now)
      || (row.sampledAt !== undefined && !validTime(row.sampledAt, now))
      || (row.recheckedAt !== undefined && !validTime(row.recheckedAt, now))
      || !Array.isArray(row.facts) || row.facts.length > 3
      || row.facts.some(f => !validText(f.label, 24) || !validText(f.value, 64))
      || (row.review != null && (!row.taken || !['tested', 'investigated', 'incomplete'].includes(row.review)))
      || !(row.taken ? ['business', 'monitor', 'verify'].includes(row.work ?? '') : row.work === null)
      || typeof row.taken !== 'boolean' || !Array.isArray(row.targetIds)
      || row.targetIds.length > 32 || !row.targetIds.every(id => validText(id, 160))) {
    throw new Error('invalid case');
  }
  let trail: PerceptionCase['trail'];
  if (row.trail !== undefined) {
    const { firstState, firstEvidence, firstFailureAt, firstBlockedAt, takenAt, reviewedAt } = row.trail;
    if (!perceptionStates.includes(firstState) || !validText(firstEvidence, 512)
        || (firstFailureAt !== undefined && (firstState !== 'warn' || !validTime(firstFailureAt, now)
          || firstFailureAt <= row.openedAt))
        || (firstBlockedAt !== undefined && (firstState !== 'warn' || !validTime(firstBlockedAt, now)
          || firstBlockedAt <= row.openedAt))
        || (takenAt !== undefined && (!row.taken || !validTime(takenAt, now) || takenAt < row.openedAt))
        || (reviewedAt !== undefined && (!validTime(reviewedAt, now) || !takenAt || reviewedAt < takenAt))) {
      throw new Error('invalid trail');
    }
    trail = { firstState, firstEvidence, firstFailureAt, firstBlockedAt, takenAt, reviewedAt };
  }
  let bursts: PerceptionCase['bursts'];
  if (row.bursts !== undefined) {
    const other = row.unmatched;
    if (!Array.isArray(row.bursts) || !row.bursts.length || row.bursts.length > 20
        || typeof other !== 'number' || !Number.isSafeInteger(other) || other < 0
        || row.bursts.some((b, i, all) => !validTime(b.at, now) || (i > 0 && b.at <= all[i - 1].at)
          || !Number.isSafeInteger(b.count) || b.count < 1)
        || row.bursts.reduce((sum, b) => sum + b.count, other) > 5000) throw new Error('invalid handoffs');
    bursts = row.bursts.map(({ at, count }) => ({ at, count }));
  }
  const { id, projectId, environment, state, targetIds, title, evidence, action, openedAt, observedAt, taken, work, review } = row;
  return { id, projectId, environment, state, targetIds, title, evidence, action, openedAt, observedAt, taken, work, review,
    sampledAt: row.sampledAt, recheckedAt: row.recheckedAt, trail, bursts, unmatched: bursts && row.unmatched,
    facts: row.facts.map(({ label, value }) => ({ label, value })) };
}

/** 只读本机挂载。无挂载时行为不变，读不到或已过期时不把旧预告当成当前判断。 */
export async function perceptionProjection(
  scope: string | null, targets: readonly Target[], dir = process.env.CDS_PERCEPTION_VIEW_DIR, now = Date.now(), includeActivity = false,
): Promise<Projection> {
  if (!dir) return {};
  try {
    const handle = await open(join(dir, 'perception.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let doc: PerceptionView & { version: number };
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxSize) throw new Error('invalid file');
      doc = JSON.parse(await handle.readFile('utf8'));
    } finally {
      await handle.close();
    }
    if (doc.version !== 1 || !validTime(doc.generatedAt, now) || !Number.isSafeInteger(doc.expiresAt)
        || doc.expiresAt <= doc.generatedAt || doc.expiresAt - doc.generatedAt > 180_000
        || !Array.isArray(doc.cases) || doc.cases.length > 2000) throw new Error('invalid view');
    if (doc.expiresAt <= now) return { perceptionIssue: '感知结果已过期，请检查感知进程。监控原始读数仍可查看。' };
    const visible = targets.filter(t => t.environment === 'production' && t.overviewIncluded && (!scope || t.projectId === scope));
    const projects = new Set(visible.map(t => t.projectId));
    const targetProjects = new Map(visible.map(t => [t.id, t.projectId]));
    const isolated = doc.isolated === true;
    if (doc.isolated !== undefined && !isolated) throw new Error('invalid scope');
    if (isolated && (doc.cases.some(c => c.projectId !== 'prd-agent' || c.targetIds.length)
        || doc.admission || doc.buildFollowup || doc.inspectionCoverage)) throw new Error('mixed evidence');
    const joint = !isolated && !scope && projects.has('prd-agent') && projects.has('cds-self-monitor');
    const cases = doc.cases.filter(c => projects.has(c.projectId)
        && (joint || (c as { key?: string }).key !== 'preview.map.start-memory'))
      .map(c => projectCase(c, now, isolated))
      .filter(c => c.targetIds.every(id => targetProjects.get(id) === c.projectId));
    const perception: PerceptionView = { generatedAt: doc.generatedAt, expiresAt: doc.expiresAt, cases };
    if (isolated) perception.isolated = true;
    let coverageIssue = false;
    if (projects.has('prd-agent') && doc.inspectionCoverage !== undefined) {
      try {
        perception.inspectionCoverage = projectCoverage(doc.inspectionCoverage, now);
      } catch {
        coverageIssue = true;
      }
    }
    if (joint && doc.admission !== undefined) {
      try {
        perception.admission = projectStartQueue(doc.admission, now);
      } catch {
        perception.admission = { at: 0, state: 'gap', starts: 0, operations: 0, unknown: 0, history: [], roles: [] };
      }
    }
    if (joint && doc.buildFollowup) {
      const { observed, pending, running, cancelled, failed, wait, artifact } = doc.buildFollowup;
      if ([observed, pending, running, cancelled, failed, wait, artifact].every(
        n => Number.isSafeInteger(n) && n >= 0 && n <= 2400,
      ) && observed > 0 && pending + running + cancelled + failed === observed && wait + artifact <= failed) {
        perception.buildFollowup = { observed, pending, running, cancelled, failed, wait, artifact };
      }
    }
    if (projects.has('prd-agent') && doc.literary !== undefined) {
      try {
        perception.literary = projectLiterary(doc.literary, now);
      } catch {
        return { perception, perceptionIssue: '文学创作摘要校验失败，请检查感知进程版本。其他事件仍可查看。' };
      }
      if (includeActivity && doc.literary.activity !== undefined) {
        try {
          perception.literary.activity = projectActivity(doc.literary.activity, perception.literary, now);
        } catch {
          return { perception, perceptionIssue: '任务明细校验失败，请核对感知进程版本。原有事件仍可查看。' };
        }
      }
    }
    return coverageIssue ? { perception, perceptionIssue: '巡检覆盖数据不完整，请核对感知进程的台账读数。' } : { perception };
  } catch {
    return { perceptionIssue: '暂时读不到感知结果，请检查只读挂载。监控原始读数仍可查看。' };
  }
}
