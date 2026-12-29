import { useEffect, useState } from 'react';
import { ArrowRight, BookOpen, List, RefreshCw, Target } from 'lucide-react';
import { apiRequest } from '@/lib/api';
import { writeGlobalProjectScope } from '@/lib/globalProjectScope';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import type { PlanningBoard } from '../../../../src/shared/engineering-planning';
import { planningPath, type PlanningProject, type PlanningView } from './planning-ui';
import { planningBoardSummary } from './PlanningDecisionViews';

interface ProjectPlanningBundle {
  project: PlanningProject;
  board?: PlanningBoard;
  error?: string;
}

interface PlanningAllProjectsViewProps {
  projects: readonly PlanningProject[];
  reload: number;
  onEnterProject: (projectId: string, view: PlanningView) => void;
}

/**
 * 工程规划「全部项目」全景总览：
 * 聚合当前用户所有授权项目的决策、落地计划、待确认提案与工程债务，支持一键下钻至单项目工作区。
 */
export function PlanningAllProjectsView({
  projects,
  reload,
  onEnterProject,
}: PlanningAllProjectsViewProps): JSX.Element {
  const [bundles, setBundles] = useState<ProjectPlanningBundle[]>([]);
  const [loading, setLoading] = useState(true);
  const [localRetry, setLocalRetry] = useState(0);
  const projectKey = projects.map((p) => p.id).join(',');

  useEffect(() => {
    let cancelled = false;
    if (projects.length === 0) {
      setBundles([]);
      setLoading(false);
      return undefined;
    }
    setLoading(true);
    void Promise.allSettled(
      projects.map(async (project) => {
        const board = await apiRequest<PlanningBoard>(planningPath(project.id));
        return { project, board };
      }),
    ).then((results) => {
      if (cancelled) return;
      const next: ProjectPlanningBundle[] = results.map((res, idx) =>
        res.status === 'fulfilled'
          ? res.value
          : {
              project: projects[idx]!,
              error: res.reason instanceof Error ? res.reason.message : '暂时无法读取',
            },
      );
      setBundles(next);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [projectKey, reload, localRetry]);

  if (loading && bundles.length === 0) {
    return <ContentLoading variant="table" label="正在读取全部项目的工程规划" />;
  }

  const rows = bundles
    .map((bundle) => {
      const board = bundle.board;
      const summary = board ? planningBoardSummary(board) : undefined;
      const unpaidDebts = board?.debtBranches
        ? Object.values(board.debtBranches).reduce((sum, item) => sum + item.unpaid, 0)
        : 0;
      const activePlans =
        board?.plans.filter(
          (p) => p.steps.length === 0 || p.steps.some((s) => s.status === 'todo' || s.status === 'doing'),
        ).length ?? 0;
      const pendingProposals = summary?.pending ?? 0;
      const stuckPlans = summary?.stuck ?? 0;
      const decisionsCount = board?.decisions.length ?? 0;
      return {
        ...bundle,
        unpaidDebts,
        activePlans,
        pendingProposals,
        stuckPlans,
        decisionsCount,
        attentionScore: stuckPlans * 100 + pendingProposals * 10 + unpaidDebts + activePlans,
      };
    })
    .sort((a, b) => b.attentionScore - a.attentionScore);

  const failedRows = rows.filter((r) => Boolean(r.error));
  const okRows = rows.filter((r) => !r.error);
  const activeRows = rows.filter(
    (r) =>
      Boolean(r.error) ||
      r.decisionsCount > 0 ||
      r.activePlans > 0 ||
      r.unpaidDebts > 0 ||
      r.pendingProposals > 0 ||
      r.stuckPlans > 0,
  );
  const emptyRows = okRows.filter(
    (r) =>
      r.decisionsCount === 0 &&
      r.activePlans === 0 &&
      r.unpaidDebts === 0 &&
      r.pendingProposals === 0 &&
      r.stuckPlans === 0,
  );
  const totalPending = okRows.reduce((s, r) => s + r.pendingProposals, 0);
  const totalPlans = okRows.reduce((s, r) => s + r.activePlans, 0);
  const totalDebts = okRows.reduce((s, r) => s + r.unpaidDebts, 0);
  const totalDecisions = okRows.reduce((s, r) => s + r.decisionsCount, 0);

  const openProject = (projectId: string, view: PlanningView) => {
    writeGlobalProjectScope(projectId);
    onEnterProject(projectId, view);
  };

  return (
    <div className="space-y-5" data-testid="planning-all-projects-overview">
      {failedRows.length > 0 ? (
        <div role="alert" className="ep-error flex flex-wrap items-center justify-between gap-2">
          <span>
            有 {failedRows.length} / {rows.length} 个项目的工程规划读取失败（下方汇总仅含已读通项目）。
          </span>
          <button
            type="button"
            className="ep-button"
            disabled={loading}
            onClick={() => setLocalRetry((n) => n + 1)}
          >
            <RefreshCw size={13} aria-hidden="true" />
            重试读取
          </button>
        </div>
      ) : null}
      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="cds-bl-card p-4">
          <div className="text-xs text-muted-foreground">已登记规划项目</div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-semibold tabular-nums">{activeRows.length - failedRows.length}</span>
            <span className="text-xs text-muted-foreground">
              / {okRows.length} 个已读通{failedRows.length > 0 ? `（${failedRows.length} 失败）` : ` · ${totalDecisions} 条决策`}
            </span>
          </div>
        </div>
        <div className="cds-bl-card p-4">
          <div className="text-xs text-muted-foreground">待确认提案</div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span
              className={
                totalPending > 0
                  ? 'text-2xl font-semibold tabular-nums text-[hsl(var(--primary))]'
                  : 'text-2xl font-semibold tabular-nums'
              }
            >
              {totalPending}
            </span>
            <span className="text-xs text-muted-foreground">跨项目待拍板</span>
          </div>
        </div>
        <div className="cds-bl-card p-4">
          <div className="text-xs text-muted-foreground">进行中落地计划</div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-semibold tabular-nums">{totalPlans}</span>
            <span className="text-xs text-muted-foreground">项正在推进</span>
          </div>
        </div>
        <div className="cds-bl-card p-4">
          <div className="text-xs text-muted-foreground">未偿工程债务</div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-semibold tabular-nums">{totalDebts}</span>
            <span className="text-xs text-muted-foreground">笔登记在册</span>
          </div>
        </div>
      </section>

      <section className="cds-bl-card p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">活跃工程规划项目</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              按待处理优先级排序；点击任一入口即可进入该项目的完整决策、计划与债务视图。
            </p>
          </div>
        </div>

        {activeRows.length === 0 ? (
          <div className="rounded-lg bg-[hsl(var(--surface-sunken))] p-5 text-center text-sm text-muted-foreground">
            当前授权项目尚未登记决策、计划或工程债务；可在下方展开或顶栏切换任意项目开始登记。
          </div>
        ) : (
          <div className="cds-bl-compact-list">
            {activeRows.map((row) => {
              const label = row.project.aliasName || row.project.name || row.project.id;
              return (
                <div
                  key={row.project.id}
                  className="cds-bl-compact-row flex flex-wrap items-center justify-between gap-3 px-3.5 py-3"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className="text-sm font-semibold text-foreground hover:text-primary"
                        onClick={() => openProject(row.project.id, 'history')}
                      >
                        {label}
                      </button>
                      {row.stuckPlans > 0 ? (
                        <span className="rounded-full bg-[hsl(var(--bad-soft))] px-2 py-0.5 text-[0.72rem] font-medium text-[hsl(var(--bad))]">
                          卡住 {row.stuckPlans}
                        </span>
                      ) : null}
                      {row.pendingProposals > 0 ? (
                        <span className="rounded-full bg-[hsl(var(--warn-soft))] px-2 py-0.5 text-[0.72rem] font-medium text-[hsl(var(--warn-ink))]">
                          待确认 {row.pendingProposals}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      {row.error ? (
                        <span>{row.error}</span>
                      ) : (
                        <>
                          <span>决策 {row.decisionsCount}</span>
                          <span>进行中计划 {row.activePlans}</span>
                          <span>未偿债务 {row.unpaidDebts}</span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      className="ep-button"
                      onClick={() => openProject(row.project.id, 'history')}
                    >
                      <BookOpen size={13} aria-hidden="true" />
                      决策记录
                    </button>
                    <button
                      type="button"
                      className="ep-button"
                      onClick={() => openProject(row.project.id, 'plan')}
                    >
                      <Target size={13} aria-hidden="true" />
                      落地计划
                    </button>
                    <button
                      type="button"
                      className="ep-button"
                      onClick={() => openProject(row.project.id, 'debts')}
                    >
                      <List size={13} aria-hidden="true" />
                      工程债务
                      <ArrowRight size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {emptyRows.length > 0 ? (
        <details className="cds-bl-card px-5 py-3.5" data-testid="planning-empty-projects-fold">
          <summary className="flex cursor-pointer select-none list-none items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
            <span>其余 {emptyRows.length} 个项目当前无待处理决策、计划或工程债务</span>
            <span className="text-[0.72rem] text-primary">展开进入</span>
          </summary>
          <div className="mt-3 flex flex-wrap gap-2">
            {emptyRows.map((row) => (
              <button
                key={row.project.id}
                type="button"
                className="ep-button"
                onClick={() => openProject(row.project.id, 'history')}
              >
                {row.project.aliasName || row.project.name || row.project.id}
              </button>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
