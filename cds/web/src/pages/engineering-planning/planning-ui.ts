import { useEffect, useState } from 'react';
import { apiRequest, ApiError } from '@/lib/api';
import { afterCardMotion } from '@/lib/surfaceMotion';
import type { DebtStatus, PlanningCommand, PlanningEventKind, PlanningSource } from '../../../../src/shared/engineering-planning';

type WithoutRequest<C> = C extends PlanningCommand ? Omit<C, 'requestId'> : never;
export type PlanningInput = WithoutRequest<PlanningCommand>;
export type PlanningProject = { id: string; name: string; aliasName?: string; mirror?: unknown };
export type WorkspaceProjectList = { projects: PlanningProject[]; workspaceDemoProjectId?: string | null };

export function workspaceProjects(data?: WorkspaceProjectList): PlanningProject[] {
  return (data?.projects ?? []).filter(project => !project.mirror
    && (data?.workspaceDemoProjectId === undefined || project.id === data.workspaceDemoProjectId));
}

export type PlanningView = 'history' | 'plan' | 'timeline' | 'debts' | 'map' | 'evolution';

export const views: readonly PlanningView[] = ['history', 'plan', 'timeline', 'debts', 'map', 'evolution'];
export const viewLabels: Record<PlanningView, string> = {
  history: '决策记录', plan: '看板', timeline: '进度时间线', debts: '清单', map: '图谱', evolution: '演进',
};
export const debtLabels: Record<DebtStatus, string> = {
  open: '待处理', deferred: '已暂缓', in_progress: '处理中', repaid: '已偿还', dropped: '已失效',
};
export const decisionLabels = { proposed: '提议中', accepted: '已采纳', superseded: '已取代', deprecated: '已废弃' };
export const kindLabels = { decision: '决策', debt: '债务', plan: '计划', proposal: '提案' };
export const stepLabels = { todo: '待处理', doing: '进行中', done: '已完成', cancelled: '已取消' };
export const stepKindLabels = { task: '任务', decision: '落地决策', debt: '偿还债务', review: '复核决策', design: '定稿并通过做法验收' };
export const priorityLabels = { high: '高', mid: '中', low: '低' };
export const sourceLabels: Record<PlanningSource['type'], string> = {
  manual: '手动记录', review: '代码审查', test: '测试验收', incident: '故障复盘', code: '代码', adr: '决策文档', import: '历史台账',
};
export const events: Record<PlanningEventKind, string> = {
  created: '登记', imported: '导入', updated: '补充记录', deferred: '暂缓', started: '开始处理', progress: '记录进展',
  repaid: '偿还', reopened: '重开', dropped: '失效', extinct: '随功能消失', merged: '接纳合并', merged_into: '并入其他债务',
  verified: '认证债务', anchor_bound: '绑定功能', anchor_kept: '保留债务', extinct_pending: '疑似随功能消失', not_duplicate: '确认不同问题',
  dup_flagged: '巡检发现疑似重复', planned: '排入计划',
  hit: '又踩到一次', branch_moved: '改挂决策', proposed: '提出', accepted: '确认', rejected: '驳回', withdrawn: '撤回',
  amended: '补充说明', reviewed: '复核', superseded: '取代', deprecated: '废弃', step_added: '添加步骤', step_changed: '更新步骤',
  reached: '里程碑达成', captured: '自然沉淀', curated: '历史整理',
};
export const shortId = (id: string) => id.split('-').slice(0, 2).join('-');
export const closedDebt = (status: DebtStatus) => status === 'repaid' || status === 'dropped';

export interface StrikethroughSegment {
  text: string;
  struck: boolean;
}

/**
 * Splits Markdown `~~strikethrough~~` spans into renderable segments so settled
 * debt titles render semantic `<del>` elements instead of raw `~~` syntax.
 */
export function parseStrikethroughSegments(title: string): StrikethroughSegment[] {
  if (!title.includes('~~')) return [{ text: title, struck: false }];
  const segments: StrikethroughSegment[] = [];
  const pattern = /~~((?:(?!~~)[^\n])+?)~~/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(title)) !== null) {
    if (match.index > cursor) {
      segments.push({ text: title.slice(cursor, match.index), struck: false });
    }
    segments.push({ text: match[1], struck: true });
    cursor = match.index + match[0].length;
  }
  if (cursor < title.length) {
    segments.push({ text: title.slice(cursor), struck: false });
  }
  return segments.length ? segments : [{ text: title, struck: false }];
}

export function stripStrikethroughSyntax(title: string): string {
  return parseStrikethroughSegments(title).map(segment => segment.text).join('');
}
export const planningPath = (id: string) => `/api/projects/${encodeURIComponent(id)}/planning`;
export const dateLabel = (at: string) => new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
}).format(new Date(at));

export function planningError(error: unknown) {
  if (error instanceof ApiError && error.status === 404) return '无法读取此项目或记录，请确认链接或选择已获授权的项目。';
  if (error instanceof ApiError && error.status === 409) return error.message || '记录已经变化，请刷新后重试';
  return error instanceof ApiError ? error.message : '暂时无法连接工程规划，请检查连接后重试';
}

type Read<T> = { key: string; data?: T; error?: string };
export function usePlanningRead<T>(path: string | null, reload: number | string, previousList?: T): Omit<Read<T>, 'key'> & { loading: boolean } {
  const [state, setState] = useState<Read<T>>({ key: '' });
  const key = `${path ?? ''}\n${reload}`;
  useEffect(() => {
    if (path === null) return;
    const controller = new AbortController();
    void apiRequest<T>(path, { signal: controller.signal, headers: { 'X-CDS-Poll': 'true' } })
      .then(async data => {
        if (previousList !== undefined) await afterCardMotion();
        if (!controller.signal.aborted) setState({ key, data });
      })
      .catch(error => { if (!controller.signal.aborted) setState({ key, error: planningError(error) }); });
    return () => controller.abort();
  }, [path, key, previousList]);
  if (path === null) return { loading: false };
  if (state.key === key) return { data: state.data, error: state.error, loading: false };
  return { data: state.key.startsWith(`${path}\n`) ? state.data : previousList, loading: true };
}
