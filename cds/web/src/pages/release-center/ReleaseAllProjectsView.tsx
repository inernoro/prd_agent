import { useEffect, useState } from 'react';
import { ArrowRight, CheckCircle2, CircleAlert, Clock, Layers, RefreshCw, Rocket } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/api';
import { writeGlobalProjectScope } from '@/lib/globalProjectScope';
import { toFleetEnv } from '@/lib/releaseFleet';
import { releaseActorLabel } from '@/lib/releaseProvenance';
import { ReleaseCenterSkeleton } from '@/components/skeletons/ReleaseCenterSkeleton';
import type { CenterResponse, ProjectLite, ReleaseRun } from './types';

interface ProjectReleaseBundle {
  project: ProjectLite;
  center?: CenterResponse;
  error?: string;
}

interface ReleaseAllProjectsViewProps {
  projects: readonly ProjectLite[];
  refreshToken: number;
  onRetry?: () => void;
  onSelectProject: (projectId: string, section?: 'fleet' | 'config' | 'evidence') => void;
  onOpenLogs: (run: ReleaseRun) => void;
}

function formatShortTime(iso?: string): string {
  if (!iso) return '尚无记录';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function healthLabel(health: string): { text: string; tone: 'ok' | 'bad' | 'warn' | 'muted' } {
  if (health === 'healthy') return { text: '运行正常', tone: 'ok' };
  if (health === 'failed') return { text: '探测异常', tone: 'bad' };
  return { text: '未监测', tone: 'muted' };
}

function runStatusInfo(status: string): { label: string; className: string } {
  if (status === 'success' || status === 'succeeded') {
    return { label: '发布成功', className: 'text-[hsl(var(--ok-ink))] font-medium' };
  }
  if (status === 'rollback_failed') {
    return { label: '回滚失败', className: 'text-[hsl(var(--bad))] font-medium' };
  }
  if (status === 'failed') {
    return { label: '发布失败', className: 'text-[hsl(var(--bad))] font-medium' };
  }
  if (status === 'rolled_back') {
    return { label: '已回滚', className: 'text-[hsl(var(--warn-ink))] font-medium' };
  }
  if (status === 'cancelled') {
    return { label: '已取消', className: 'text-muted-foreground' };
  }
  if (status === 'rollback_running') {
    return { label: '回滚中', className: 'text-[hsl(var(--warn-ink))] font-medium' };
  }
  if (status === 'running' || status === 'queued' || status === 'healthchecking') {
    return { label: '发布中', className: 'text-[hsl(var(--primary))] font-medium' };
  }
  return { label: status, className: 'text-muted-foreground' };
}

/**
 * 发布中心「全部项目」全景总览：
 * 聚合当前账号有权限访问的所有项目的发布环境与最近发布动态，点击任意环境或项目即可直达单项目完整工作台。
 */
export function ReleaseAllProjectsView({
  projects,
  refreshToken,
  onRetry,
  onSelectProject,
  onOpenLogs,
}: ReleaseAllProjectsViewProps): JSX.Element {
  const [bundles, setBundles] = useState<ProjectReleaseBundle[]>([]);
  const [loading, setLoading] = useState(true);
  const [localRetry, setLocalRetry] = useState(0);
  const projectKey = projects.map((p) => p.id).join(',');

  const handleRetry = () => {
    setLocalRetry((n) => n + 1);
    onRetry?.();
  };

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
        const center = await apiRequest<CenterResponse>(
          `/api/releases/center?project=${encodeURIComponent(project.id)}`,
        );
        return { project, center };
      }),
    ).then((results) => {
      if (cancelled) return;
      const next: ProjectReleaseBundle[] = results.map((res, idx) =>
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
  }, [projectKey, refreshToken, localRetry]);

  if (loading && bundles.length === 0) {
    return <ReleaseCenterSkeleton section="fleet" />;
  }

  const failedBundles = bundles.filter((b) => Boolean(b.error));
  const okBundles = bundles.filter((b) => !b.error);
  const allFailed = bundles.length > 0 && failedBundles.length === bundles.length;

  const allEnvs = okBundles.flatMap((bundle) =>
    (bundle.center?.rows ?? []).map((row) => ({
      project: bundle.project,
      row,
      fleet: toFleetEnv(row),
    })),
  );
  const recentRuns = okBundles
    .flatMap((bundle) =>
      (bundle.center?.runs ?? []).map((run) => ({
        project: bundle.project,
        run,
        targetName:
          bundle.center?.rows.find((r) => r.target.id === run.targetId)?.target.name ||
          run.targetId,
      })),
    )
    .sort((a, b) => Date.parse(b.run.startedAt || '') - Date.parse(a.run.startedAt || ''))
    .slice(0, 12);

  const healthyCount = allEnvs.filter((item) => item.fleet.health === 'healthy').length;
  const unhealthyCount = allEnvs.filter((item) => item.fleet.health === 'failed').length;
  const configuredProjects = okBundles.filter((b) => (b.center?.rows.length ?? 0) > 0);
  const emptyProjects = okBundles.filter((b) => (b.center?.rows.length ?? 0) === 0);

  const enterProject = (projectId: string, section?: 'fleet' | 'config' | 'evidence') => {
    writeGlobalProjectScope(projectId);
    onSelectProject(projectId, section);
  };

  return (
    <div className="space-y-6" data-testid="release-all-projects-overview">
      {failedBundles.length > 0 ? (
        <div
          role="alert"
          data-testid="release-all-projects-partial-error"
          className={
            allFailed
              ? 'flex flex-wrap items-start justify-between gap-3 rounded-lg border border-destructive/35 bg-destructive/10 p-4 text-sm text-destructive'
              : 'flex flex-wrap items-start justify-between gap-3 rounded-lg border border-warn/35 bg-warn-soft p-4 text-sm text-warn'
          }
        >
          <div className="min-w-0 flex-1 space-y-1">
            <div className="font-semibold">
              {allFailed
                ? `全部 ${failedBundles.length} 个项目的发布状态读取失败，无法确认环境配置情况`
                : `有 ${failedBundles.length} / ${bundles.length} 个项目的发布状态读取失败（下方汇总仅包含已读通项目）`}
            </div>
            <ul className="space-y-0.5 text-xs opacity-90">
              {failedBundles.map((b) => (
                <li key={b.project.id}>
                  {b.project.name || b.project.id}：{b.error}
                </li>
              ))}
            </ul>
          </div>
          <Button size="sm" variant="outline" disabled={loading} onClick={handleRetry}>
            <RefreshCw className={loading ? 'animate-spin' : undefined} />
            重试读取
          </Button>
        </div>
      ) : null}

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="cds-bl-card p-4">
          <div className="text-xs text-muted-foreground">已接入项目</div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-semibold tabular-nums">{configuredProjects.length}</span>
            <span className="text-xs text-muted-foreground">
              / {okBundles.length} 个已读通{failedBundles.length > 0 ? `（${failedBundles.length} 失败）` : ''}
            </span>
          </div>
        </div>
        <div className="cds-bl-card p-4">
          <div className="text-xs text-muted-foreground">发布环境总数</div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-semibold tabular-nums">{allEnvs.length}</span>
            <span className="text-xs text-muted-foreground">个线上与验收环境</span>
          </div>
        </div>
        <div className="cds-bl-card p-4">
          <div className="text-xs text-muted-foreground">健康状态</div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-semibold tabular-nums text-[hsl(var(--ok-ink))]">
              {healthyCount}
            </span>
            <span className="text-xs text-muted-foreground">
              正常{unhealthyCount > 0 ? ` · ${unhealthyCount} 异常` : ''}
            </span>
          </div>
        </div>
        <div className="cds-bl-card p-4">
          <div className="text-xs text-muted-foreground">近期发布记录</div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="text-2xl font-semibold tabular-nums">{recentRuns.length}</span>
            <span className="text-xs text-muted-foreground">条跨项目最新动态</span>
          </div>
        </div>
      </section>

      <section className="cds-bl-card p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">全部项目环境矩阵</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              默认展示全部授权项目的线上与验收环境；点任一行进入该项目发布中心。
            </p>
          </div>
          <span className="cds-bl-pill text-xs text-muted-foreground">
            <Layers className="h-3.5 w-3.5" />
            {allEnvs.length} 个环境
          </span>
        </div>

        {allFailed ? (
          <div className="rounded-lg bg-[hsl(var(--surface-sunken))] p-6 text-center text-sm text-muted-foreground">
            当前无法读取任何项目的发布环境，请点击上方「重试读取」或在顶栏选择单个项目重试。
          </div>
        ) : allEnvs.length === 0 ? (
          <div className="rounded-lg bg-[hsl(var(--surface-sunken))] p-6 text-center text-sm text-muted-foreground">
            {failedBundles.length > 0
              ? '已读通的项目尚未配置发布环境（其余读取失败的项目状态待确认）。'
              : '当前授权项目尚未配置发布环境。在上方切换任意项目即可添加首个站点发布环境。'}
          </div>
        ) : (
          <div className="cds-bl-compact-list">
            {allEnvs.map(({ project, row, fleet }) => {
              const health = healthLabel(fleet.health);
              const projectTitle = project.name || project.id;
              return (
                <button
                  key={`${project.id}:${row.target.id}`}
                  type="button"
                  onClick={() => enterProject(project.id, 'fleet')}
                  className="cds-bl-compact-row flex w-full min-w-0 flex-col gap-2 px-3 py-2.5 text-left sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="cds-bl-pill shrink-0 text-[0.72rem] font-medium">
                      {projectTitle}
                    </span>
                    <span className="min-w-0 truncate text-sm font-medium text-foreground">
                      {row.target.name}
                    </span>
                    {fleet.host || row.target.ssh?.healthcheckUrl ? (
                      <span className="hidden min-w-0 truncate font-mono text-xs text-muted-foreground md:inline">
                        {fleet.host || row.target.ssh?.healthcheckUrl}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs sm:gap-3">
                    <span className="font-mono text-muted-foreground">
                      {row.currentRun?.commitSha
                        ? row.currentRun.commitSha.slice(0, 7)
                        : '未发布'}
                    </span>
                    <span
                      className={
                        health.tone === 'ok'
                          ? 'inline-flex items-center gap-1 rounded-full bg-[hsl(var(--ok-soft))] px-2 py-0.5 font-medium text-[hsl(var(--ok-ink))]'
                          : health.tone === 'bad'
                            ? 'inline-flex items-center gap-1 rounded-full bg-[hsl(var(--bad-soft))] px-2 py-0.5 font-medium text-[hsl(var(--bad))]'
                            : 'inline-flex items-center gap-1 rounded-full bg-[hsl(var(--surface-sunken))] px-2 py-0.5 text-muted-foreground'
                      }
                    >
                      {health.tone === 'ok' ? (
                        <CheckCircle2 className="h-3 w-3" />
                      ) : health.tone === 'bad' ? (
                        <CircleAlert className="h-3 w-3" />
                      ) : null}
                      {health.text}
                    </span>
                    <span className="text-muted-foreground">
                      {formatShortTime(row.currentRun?.finishedAt || row.currentRun?.startedAt)}
                    </span>
                    <ArrowRight className="ml-auto h-3.5 w-3.5 text-muted-foreground sm:ml-0" />
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {recentRuns.length > 0 ? (
        <section className="cds-bl-card p-5">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">跨项目最近发布</h2>
            <span className="text-xs text-muted-foreground">按开始时间倒序</span>
          </div>
          <div className="cds-bl-compact-list">
            {recentRuns.map(({ project, run, targetName }) => {
              const statusMeta = runStatusInfo(run.status);
              return (
                <div
                  key={`${project.id}:${run.releaseId}`}
                  className="cds-bl-compact-row flex min-w-0 flex-col gap-1.5 px-3 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="cds-bl-pill shrink-0 font-medium">
                      {project.name || project.id}
                    </span>
                    <span className="min-w-0 truncate font-medium text-foreground">{targetName}</span>
                    <span className="hidden shrink-0 font-mono text-muted-foreground sm:inline">
                      {run.commitSha ? run.commitSha.slice(0, 7) : run.artifact?.branchName || run.branchId || '—'}
                    </span>
                    <span className="hidden min-w-0 truncate text-muted-foreground lg:inline">
                      {run.operator ? `· ${releaseActorLabel(run.operator)}` : ''}
                    </span>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <span className="font-mono text-muted-foreground sm:hidden">
                      {run.commitSha ? run.commitSha.slice(0, 7) : run.artifact?.branchName || run.branchId || '—'}
                    </span>
                    <span className={statusMeta.className}>{statusMeta.label}</span>
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <Clock className="h-3 w-3" />
                      {formatShortTime(run.startedAt)}
                    </span>
                    <div className="ml-auto flex items-center gap-1 sm:ml-0">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs"
                        onClick={() => onOpenLogs(run)}
                      >
                        日志
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs"
                        onClick={() => enterProject(project.id, 'evidence')}
                      >
                        进入
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {emptyProjects.length > 0 ? (
        <section className="cds-bl-card p-5">
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">尚未配置发布环境的项目</h2>
            <span className="text-xs text-muted-foreground">{emptyProjects.length} 个</span>
          </div>
          <div className="flex flex-wrap gap-2">
            {emptyProjects.map(({ project }) => (
              <Button
                key={project.id}
                size="sm"
                variant="outline"
                className="cds-bl-fill border-0"
                onClick={() => enterProject(project.id, 'fleet')}
              >
                <Rocket className="h-3.5 w-3.5" />
                {project.name || project.id}
              </Button>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
