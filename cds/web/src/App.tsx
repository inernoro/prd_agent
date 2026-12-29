import { loadingSceneForPath } from '@/components/skeletons/loadingScenes';
import { pageSkeletonForPath } from '@/components/skeletons/PageSkeletons';
import { Component, lazy, Suspense, useContext, useEffect, type ErrorInfo, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { SurfaceRouter } from '@/components/layout/RouteMotion';
import { createPortal } from 'react-dom';
import { reportDashboardRenderError } from '@/lib/client-diagnostics';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
// ConsoleLayout 故意走静态 import:外壳(侧栏/命令面板/全局徽章)进入口 chunk,
// 首次进控制台立即渲染 chrome,只有页面内容走 lazy —— 这是"切页不卡"的另一半。
import { ConsoleLayout, ConsoleAuthContext, ConsolePageBoundary, OwnerConsoleRoute, canManageSystemSettings } from '@/components/layout/AppShell';
import { GlobalAgentAccess } from '@/components/GlobalAgentAccess';
// 首页首屏与开场帷幕随入口一起就绪，避免先显示通用骨架再播放开场动画。
// HomePage 内的 3D 叙事场景仍在首次滚动时按需加载。
import { HomePage } from '@/pages/HomePage';
import type { ProjectArea } from '../../src/shared/project-activity';
const ProjectActivityPage = lazy(() => import('@/pages/ProjectActivityPage').then(m => ({ default: m.ProjectActivityPage })));

function ProjectConsoleRoute({ area }: { area: Exclude<ProjectArea, 'improvements'> }): JSX.Element {
  const { status } = useContext(ConsoleAuthContext);
  const owner = canManageSystemSettings(status);
  if (owner || !status?.user?.id) return <OwnerConsoleRoute />;
  return <ConsolePageBoundary><ProjectActivityPage key={status.user.id} area={area} /></ConsolePageBoundary>;
}

/** 「持续优化」只保留项目性能。旧地址带着项目参数转到 /perf，书签和外部链接不失效。 */
function ImprovementsMovedRoute(): JSX.Element {
  const project = new URLSearchParams(useLocation().search).get('project');
  return <Navigate replace to={project ? `/perf?project=${encodeURIComponent(project)}` : '/perf'} />;
}

const AgentRequestsPage = lazy(() => import('@/pages/AgentRequestsPage').then((m) => ({ default: m.AgentRequestsPage })));
const BranchDetailPage = lazy(() => import('@/pages/BranchDetailPage').then((m) => ({ default: m.BranchDetailPage })));
const BranchListPage = lazy(() => import('@/pages/BranchListPage').then((m) => ({ default: m.BranchListPage })));
const BranchTopologyPage = lazy(() => import('@/pages/BranchTopologyPage').then((m) => ({ default: m.BranchTopologyPage })));
const BranchRelationsPage = lazy(() => import('@/pages/BranchRelationsPage').then((m) => ({ default: m.BranchRelationsPage })));
const CdsSettingsPage = lazy(() => import('@/pages/CdsSettingsPage').then((m) => ({ default: m.CdsSettingsPage })));
const PersonalSettingsPage = lazy(() => import('@/pages/PersonalSettingsPage').then((m) => ({ default: m.PersonalSettingsPage })));
const HelloPage = lazy(() => import('@/pages/HelloPage').then((m) => ({ default: m.HelloPage })));
const LoginPage = lazy(() => import('@/pages/LoginPage').then((m) => ({ default: m.LoginPage })));
const AccountActivationPage = lazy(() => import('@/pages/AccountActivationPage').then(m => ({ default: m.AccountActivationPage })));

// Previously issued invitations and recovery links use /login#invite=…
function LoginEntry(): JSX.Element {
  const { hash } = useLocation();
  return new URLSearchParams(hash.slice(1)).has('invite')
    ? <Navigate replace to={{ pathname: '/activate', hash }} />
    : <LoginPage />;
}
const DeviceConnectPage = lazy(() => import('@/pages/DeviceConnectPage').then((m) => ({ default: m.DeviceConnectPage })));
const DecisionConfirmationPage = lazy(() => import('@/pages/DecisionConfirmationPage').then(m => ({ default: m.DecisionConfirmationPage })));
const TicketSsoPage = lazy(() => import('@/pages/LoginPage').then((m) => ({ default: m.TicketSsoPage })));
const PreviewAccessPage = lazy(() => import('@/pages/PreviewAccessPage').then(m => ({ default: m.PreviewAccessPage })));
const PreviewPreparingPage = lazy(() => import('@/pages/PreviewPreparingPage').then((m) => ({ default: m.PreviewPreparingPage })));
const ProjectListPage = lazy(() => import('@/pages/ProjectListPage').then((m) => ({ default: m.ProjectListPage })));
const PublicStatusPage = lazy(() => import('@/pages/PublicStatusPage').then((m) => ({ default: m.PublicStatusPage })));
const ProjectSettingsPage = lazy(() => import('@/pages/ProjectSettingsPage').then((m) => ({ default: m.ProjectSettingsPage })));
const ReleaseApprovalPage = lazy(() => import('@/pages/release-center/ReleaseApprovalPage').then(m => ({ default: m.ReleaseApprovalPage })));
const ReleaseCenterPage = lazy(() => import('@/pages/ReleaseCenterPage').then((m) => ({ default: m.ReleaseCenterPage })));
const ReleaseConsolePage = lazy(() => import('@/pages/ReleaseConsolePage').then((m) => ({ default: m.ReleaseConsolePage })));
const ReportsPage = lazy(() => import('@/pages/ReportsPage').then((m) => ({ default: m.ReportsPage })));
const PerceptionPage = lazy(() => import('@/pages/PerceptionPage').then(m => ({ default: m.PerceptionPage })));
const PerfPage = lazy(() => import('@/pages/PerfPage').then(m => ({ default: m.PerfPage })));
const DtsPage = lazy(() => import('@/pages/DtsPage').then(m => ({ default: m.DtsPage })));
const CodeReviewsPage = lazy(() => import('@/pages/CodeReviewsPage').then((m) => ({ default: m.CodeReviewsPage })));
const DesignWorkspacePage = lazy(() => import('@/pages/DesignWorkspacePage').then(m => ({ default: m.DesignWorkspacePage })));
const EngineeringPlanningPage = lazy(() => import('@/pages/EngineeringPlanningPage').then(m => ({ default: m.EngineeringPlanningPage })));
const ProjectStatusPage = lazy(() => import('@/pages/ProjectStatusPage').then((m) => ({ default: m.ProjectStatusPage })));
const StatusPage = lazy(() => import('@/pages/StatusPage').then((m) => ({ default: m.StatusPage })));
const TaskSchedulePage = lazy(() => import('@/pages/TaskSchedulePage').then((m) => ({ default: m.TaskSchedulePage })));

/**
 * 独立页面代码尚未到达时，使用共享内容骨架。
 * 2026-05-28 用户反馈:之前是裸 <div>加载中...</div> 一行小字,丑爆。
 */
function RouteFallback(): JSX.Element {
  const { pathname, search } = useLocation();
  if (loadingSceneForPath(pathname)?.scope === 'standalone') return pageSkeletonForPath(pathname, { search });
  return (
    <div className="flex min-h-screen items-center justify-center bg-background">
      <ContentLoading label="加载页面" variant="panel" className="max-w-5xl p-6" />
    </div>
  );
}

class DashboardErrorBoundary extends Component<{ children: ReactNode }, { message: string | null; isChunkLoad: boolean }> {
  state = { message: null as string | null, isChunkLoad: false };

  static getDerivedStateFromError(error: unknown): { message: string; isChunkLoad: boolean } {
    const message = error instanceof Error ? error.message : String(error);
    return { message, isChunkLoad: isDynamicImportFailure(error) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    // Keep the dashboard debuggable without crashing the whole React tree.
    // eslint-disable-next-line no-console
    console.error('[cds-dashboard] render failed', error, info.componentStack);
    reportDashboardRenderError(error, info.componentStack || undefined);
    // 2026-05-28 用户反馈"chunk-load 失败大面板太可怕":
    //   chunk hash 失效是部署后的正常代价,**唯一正确处理是静默自动 reload**。
    //   - 用 5s 冷却而非 60s(失败一次就 reload,不要看到 banner)
    //   - 即使冷却内再次失败,也只显示**右下角小 toast**(见 render 里 isChunkLoad 分支)
    //     绝不在主区域显示红色大面板。
    if (isDynamicImportFailure(error) && shouldAutoReloadAfterChunkFailure()) {
      window.location.reload();
    }
  }

  render(): ReactNode {
    if (!this.state.message) return this.props.children;
    // chunk-load 失败:右下角小 toast(冷却期内的二次失败才会到这里 — 一般用户看不到)
    // 普通 runtime 错误:也走右下角小 toast,绝不占满主区
    // 主区继续渲染 children,让用户能继续操作其他路由
    const isChunkLoad = this.state.isChunkLoad;
    return (
      <>
        {this.props.children}
        <ErrorToastPortal
          message={this.state.message}
          isChunkLoad={isChunkLoad}
          onDismiss={() => this.setState({ message: null, isChunkLoad: false })}
        />
      </>
    );
  }
}

/**
 * 右下角小 toast 错误提示。
 *
 * 2026-05-28 设计意图:用户反馈"右上左下都不行,绝不允许占满主区"。
 * 这里走 createPortal 挂到 document.body,position:fixed 右下角,
 * z-index 99999(toast 顶级层,见 .claude/rules/cds-theme-tokens.md #4)。
 * 双主题适配:用 var(--bg-card) + var(--text-primary) + var(--destructive)
 * 边框,跟主题自动翻转。
 */
function ErrorToastPortal({
  message,
  isChunkLoad,
  onDismiss,
}: {
  message: string;
  isChunkLoad: boolean;
  onDismiss: () => void;
}): JSX.Element | null {
  // chunk-load 错误:5s 后自动消失(冷却期一般会自动 reload,toast 只是兜底)
  // 普通错误:不自动消失,用户点 X 关闭
  useEffect(() => {
    if (!isChunkLoad) return;
    const t = window.setTimeout(onDismiss, 5_000);
    return () => window.clearTimeout(t);
  }, [isChunkLoad, onDismiss]);

  if (typeof document === 'undefined') return null;
  const toast = (
    <div
      style={{
        position: 'fixed',
        right: '1rem',
        bottom: '1rem',
        zIndex: 99999,
        maxWidth: '22.5rem',
        // --card 是 HSL 三元组（如 '240 4% 12%'），必须 hsl() 包裹才是合法颜色；
        // 旧写法 var(--card, #1E1F20) 解析出非法值导致属性整体失效（fallback 不触发），
        // Toast 双主题下都没有背景。不写 fallback——缺定义时 bug 立刻可见。
        background: 'hsl(var(--card))',
        color: 'hsl(var(--card-foreground))',
        border: '1px solid hsl(var(--destructive) / 0.45)',
        borderRadius: '0.5rem',
        padding: '0.75rem 0.875rem',
        boxShadow: '0 0.5rem 1.5rem rgba(0,0,0,0.18)',
        fontSize: '0.8125rem',
        lineHeight: 1.5,
      }}
      role="alert"
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', marginBottom: '0.375rem' }}>
        <strong style={{ color: 'hsl(var(--destructive))' }}>
          {isChunkLoad ? '前端代码已更新,正在刷新…' : '页面渲染异常'}
        </strong>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="关闭提示"
          style={{
            background: 'transparent',
            border: 'none',
            color: 'inherit',
            cursor: 'pointer',
            opacity: 0.6,
            fontSize: '1rem',
            lineHeight: 1,
            padding: 0,
          }}
        >
          ×
        </button>
      </div>
      <div style={{ opacity: 0.85, marginBottom: '0.5rem' }}>
        {isChunkLoad
          ? 'CDS 已部署新版本,旧的页面代码片段已失效。如果几秒后仍未自动刷新,请手动刷新。'
          : '当前操作触发了一个未捕获的错误,主面板已保留。点下方刷新或继续浏览其它页面。'}
      </div>
      <div style={{ display: 'flex', gap: '0.5rem' }}>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            // 2026-05-28: 改走 token 防止白天主题硬编码暗色违反 cds-theme-tokens 规则
            background: 'hsl(var(--destructive))',
            color: 'hsl(var(--destructive-foreground))',
            border: 'none',
            borderRadius: '0.375rem',
            padding: '0.375rem 0.75rem',
            fontSize: '0.75rem',
            cursor: 'pointer',
          }}
        >
          刷新页面
        </button>
        {!isChunkLoad ? (
          <button
            type="button"
            onClick={onDismiss}
            style={{
              background: 'transparent',
              color: 'inherit',
              border: '1px solid rgba(127,127,127,0.35)',
              borderRadius: '0.375rem',
              padding: '0.375rem 0.75rem',
              fontSize: '0.75rem',
              cursor: 'pointer',
            }}
          >
            继续浏览
          </button>
        ) : null}
      </div>
      <details style={{ marginTop: '0.5rem', opacity: 0.55, fontSize: '0.6875rem' }}>
        <summary style={{ cursor: 'pointer' }}>错误详情</summary>
        <pre style={{ marginTop: '0.375rem', whiteSpace: 'pre-wrap', wordBreak: 'break-all', maxHeight: '7.5rem', overflow: 'auto' }}>
          {message}
        </pre>
      </details>
    </div>
  );
  return createPortal(toast, document.body);
}

function isDynamicImportFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|ChunkLoadError|Loading chunk \d+ failed/i
    .test(message);
}

function shouldAutoReloadAfterChunkFailure(): boolean {
  // 2026-05-28 改:60s → 5s。chunk-load 失败的根因是部署后旧 SPA 引用了
  // 不存在的 chunk hash,reload 加载新 HTML + 新 chunks 后就好。
  // 60s 冷却太长 → 部署当下 5-10s 内必出 reload 风暴误报,误把用户暴露给大红面板。
  // 改 5s 后:正常部署只会 reload 一次(因为 reload 后 SPA 拿到的就是新代码),
  // 5s 内连发两次基本只可能是真的网络问题,这时候 toast 提示就够了。
  const key = 'cds:chunk-load-reload-at';
  const now = Date.now();
  const last = Number(window.sessionStorage.getItem(key) || '0');
  if (Number.isFinite(last) && now - last < 5_000) return false;
  window.sessionStorage.setItem(key, String(now));
  return true;
}

/*
 * Router root for the React-based CDS Dashboard.
 *
 * The Express server (cds/src/server.ts) serves the built React index.html
 * for every non-API dashboard route. React Router owns the page map; legacy
 * static HTML is no longer a runtime fallback.
 *
 * Currently migrated:
 *   /                       CDS marketing/control-plane home
 *   /login                  React basic-auth login page
 *   /preview-preparing      Preview-window handoff loading page
 *   /hello                  Foundation demo page (Tailwind / theme / API / Dialog)
 *   /cds-settings           CDS system settings
 *   /project-list           Project list
 *   /branches/:projectId    Branch list + one-click preview
 *   /branch-list?project=   Back-compat entry to the React branch list
 *   /branch-panel/:branchId Branch detail + logs + single-service actions
 *   /branch-topology        Project service topology
 *   /release-center         Release targets, runs, logs and rollback
 *   /release-console        发布控制台三栏版：左项目环境 / 中发布实况 / 右历史与 Agent
 *   /reports                CDS self-hosted acceptance reports (HTML / Markdown)
 *   /perception             感知（部署信号、关联和结果核验）
 *   /status                 监控中心（存活探测 / 可用率与响应曲线 / 故障时间线 / 自定义监控）
 *   /task-schedule          Project scheduled jobs
 *   /settings/:projectId    Project settings
 */
export function App(): JSX.Element {
  return (
    <DashboardErrorBoundary>
      <SurfaceRouter>
        <GlobalAgentAccess />
        <Suspense fallback={<RouteFallback />}>
          <Routes>
            {/* 独立页面:营销首页 / 登录 / 预览过渡 / 基建演示,不带控制台外壳。 */}
            <Route path="/" element={<HomePage />} />
            <Route path="/login" element={<LoginEntry />} />
            <Route path="/activate" element={<AccountActivationPage />} />
            <Route path="/connect-device" element={<DeviceConnectPage />} />
            <Route path="/confirm-decision" element={<DecisionConfirmationPage />} />
            <Route path="/preview-access" element={<PreviewAccessPage />} />
            <Route path="/auth/sso" element={<TicketSsoPage />} />
            <Route path="/preview-preparing" element={<PreviewPreparingPage />} />
            <Route path="/hello" element={<HelloPage />} />
            {/* 公开状态页：token 自鉴权，匿名可达，不带控制台外壳（也不该带——
                外壳里的项目切换、命令面板、Agent 浮层都不该出现在对外页上）。 */}
            <Route path="/s/:token" element={<PublicStatusPage />} />
            {/* 控制台页面:共享持久化外壳(ConsoleLayout),切页只换 Outlet 内容,
                侧栏/命令面板/全局浮层永不卸载 —— 布局归一 + 切页流畅的架构保证。 */}
            <Route element={<ConsoleLayout />}>
              <Route path="/cds-settings" element={<CdsSettingsPage />} />
              <Route path="/personal-settings" element={<PersonalSettingsPage />} />
              <Route path="/project-list" element={<ProjectListPage />} />
              <Route path="/branches/:projectId" element={<BranchListPage />} />
              <Route path="/branch-list" element={<BranchListPage />} />
              <Route path="/branch-panel" element={<BranchDetailPage />} />
              <Route path="/branch-panel/:branchId" element={<BranchDetailPage />} />
              <Route path="/branch-relations/:branchId" element={<BranchRelationsPage />} />
              <Route path="/dts" element={<DtsPage />} />
              <Route path="/code-reviews" element={<CodeReviewsPage />} />
              <Route path="/engineering-planning" element={<EngineeringPlanningPage />} />
              <Route path="/design" element={<DesignWorkspacePage />} />
              <Route path="/perf" element={<PerfPage />} />
              <Route path="/release-center/approval/:authorizationId?" element={<ReleaseApprovalPage />} />
              <Route element={<ProjectConsoleRoute area="release-center" />}>
                <Route path="/release-center" element={<ReleaseCenterPage />} />
              </Route>
              <Route element={<ProjectConsoleRoute area="task-schedule" />}>
                <Route path="/task-schedule" element={<TaskSchedulePage />} />
              </Route>
              <Route element={<ProjectConsoleRoute area="reports" />}>
                <Route path="/reports" element={<ReportsPage />} />
              </Route>
              <Route element={<ProjectConsoleRoute area="status" />}>
                <Route path="/status" element={<StatusPage />} />
                <Route path="/status/:projectId" element={<ProjectStatusPage />} />
              </Route>
              <Route path="/improvements" element={<ImprovementsMovedRoute />} />
              <Route element={<OwnerConsoleRoute />}>
              <Route path="/perception" element={<PerceptionPage />} />
              <Route path="/branch-topology" element={<BranchTopologyPage />} />
              <Route path="/release-console" element={<ReleaseConsolePage />} />
              <Route path="/settings/:projectId" element={<ProjectSettingsPage />} />
              <Route path="/agent-requests/:projectId" element={<AgentRequestsPage />} />
              </Route>
            </Route>
            <Route path="*" element={<Navigate to="/project-list" replace />} />
          </Routes>
        </Suspense>
      </SurfaceRouter>
    </DashboardErrorBoundary>
  );
}
