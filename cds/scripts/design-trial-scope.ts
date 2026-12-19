import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { designDigest, designId } from '../src/services/design-package.js';
import type { DesignHandoffCase } from '../src/shared/design-handoff.js';
import type { DesignVisualChecks } from '../src/shared/design-visual.js';
import type { DesignScreen, DesignTheme } from '../src/shared/design-workspace.js';

export type TrialJob = {
  id: string; name: string; kind: '画面' | '场景'; screen: DesignScreen; theme: DesignTheme; programCase?: DesignHandoffCase;
};
export type TrialRow = Pick<TrialJob, 'id' | 'name' | 'kind' | 'theme'> & {
  screenId: string; ok: boolean; seconds: number; note: string; issues: string[];
  comparison?: string; fixtureDigest?: string; difference?: number; images?: string[]; imageDigests?: string[]; pending?: string[]; checks?: DesignVisualChecks;
};
export type TrialInputs = { project: string; manifest: string; prototype: string; build: string; revision: string | null };
export type TrialReport = {
  title: string; scope: 'all' | 'only' | 'retry'; inputs: TrialInputs; demoAt: string; startedAt: string;
  previous?: string; dirty?: boolean; available: number; total: number; failed: number; pending: number; seconds: number; rows: TrialRow[];
};

export function trialJobs(screens: DesignScreen[], cases: DesignHandoffCase[] = []): TrialJob[] {
  const screenOf = new Map<string, DesignScreen>();
  const jobs: TrialJob[] = [];
  for (const screen of screens) {
    if (designId(screen.id, '画面编号') !== screen.id || screenOf.has(screen.id) || !screen.themes?.length)
      throw new Error(`请核对画面编号和主题 ${screen.id}`);
    screenOf.set(screen.id, screen);
    for (const theme of screen.themes) {
      if (theme !== 'light' && theme !== 'dark') throw new Error(`请核对画面主题 ${screen.id}`);
      jobs.push({ kind: '画面', id: `${screen.id}.${theme}`, name: screen.name, screen, theme });
    }
  }
  for (const item of cases) {
    const screen = screenOf.get(item.screenId);
    if (!screen) throw new Error(`场景 ${item.id} 引用的画面 ${item.screenId} 不存在`);
    const theme = item.theme ?? screen.themes[0];
    if (!screen.themes.includes(theme)) throw new Error(`请核对场景主题 ${item.id}`);
    jobs.push({ kind: '场景', id: designId(item.id, '场景编号'), name: item.title, screen, theme, programCase: { ...item, theme } });
  }
  if (!jobs.length) throw new Error('没有要跑的画面或场景');
  if (new Set(jobs.map(job => job.id)).size !== jobs.length) throw new Error('画面和场景中存在重复的试查编号');
  return jobs;
}

export function selectTrialJobs(jobs: TrialJob[], only: string) {
  const ids = only.split(',').map(id => id.trim());
  for (const id of ids) {
    if (!id || !jobs.some(job => id === job.id || id === job.screen.id)) throw new Error(`未找到画面或场景 ${id || '（空编号）'}`);
  }
  return jobs.filter(job => ids.includes(job.screen.id) || ids.includes(job.id));
}

// A retry selects exact failed rows. It never carries forward a pass or uses a path supplied by the old report.
export async function retryTrialJobs(jobs: TrialJob[], inputs: TrialInputs, file: string) {
  const raw = await readFile(file);
  const previous = JSON.parse(raw.toString('utf8')) as TrialReport;
  if (!previous?.inputs || !Array.isArray(previous.rows) || !previous.rows.length || previous.rows.length !== previous.total
    || previous.available !== jobs.length || !['all', 'only', 'retry'].includes(previous.scope)
    || (previous.scope === 'all' && previous.total !== jobs.length) || typeof previous.demoAt !== 'string' || !Number.isFinite(Date.parse(previous.demoAt)))
    throw new Error('旧报告缺少试查范围或构建依据，请重新试查');
  if (Object.entries(inputs).some(([key, value]) => previous.inputs[key as keyof TrialInputs] !== value))
    throw new Error('稿件、提交或前端构建已变化，请用 --only 指定受影响项，或重新完整试查');
  const byId = new Map(jobs.map(job => [job.id, job]));
  const failures = new Map<string, TrialRow>();
  for (const row of previous.rows) {
    const job = byId.get(row?.id);
    if (!job || job.kind !== row.kind || job.screen.id !== row.screenId || job.theme !== row.theme ||
      !Array.isArray(row.issues) || row.ok !== (row.issues.length === 0)) throw new Error('旧报告中存在重复、缺失或不匹配的试查项');
    byId.delete(row.id);
    if (row.ok) continue;
    if (row.issues.includes('fixture')) throw new Error('上轮演示数据发生变化，请重新试查');
    if (row.kind === '画面' && row.fixtureDigest) {
      for (const [index, part] of ['design', 'page'].entries()) {
        const image = await readFile(path.join(path.dirname(file), `${job.id}.${part}.png`));
        if (designDigest(image) !== row.imageDigests?.[index]) throw new Error(`上轮 ${job.id} 的对照图已变化，请核对原报告`);
      }
    }
    failures.set(row.id, row);
  }
  if (failures.size !== previous.failed) throw new Error('旧报告的未通过项数量不一致');
  if (!failures.size) throw new Error('上轮没有程序未通过项。待核对规则请按原报告复核');
  return { jobs: jobs.filter(job => failures.has(job.id)), failures, digest: designDigest(raw), demoAt: previous.demoAt };
}
