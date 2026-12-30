import React, { type ReactNode } from 'react';
import { CircleAlert, RefreshCw, RotateCcw } from 'lucide-react';
import { MotionLink as Link } from '@/components/layout/RouteMotion';
import { Button } from '@/components/ui/button';
import { reportDashboardRenderError } from '@/lib/client-diagnostics';
import { isDynamicImportFailure, triggerChunkAutoReload } from '@/lib/chunkReload';

export interface RouteContentErrorBoundaryProps {
  /** 路由路径或查询变化时自动清空错误状态，点击左侧完整导航即可无阻切走。 */
  resetKey: string;
  /** 顶部导航条渲染器，避免循环依赖 AppShell。 */
  renderTopBar: () => ReactNode;
  children: ReactNode;
}

interface RouteContentErrorBoundaryState {
  error: Error | null;
  autoReloading: boolean;
}

/**
 * 位于持久化 <ShellChrome /> 内部、包裹 <Outlet /> 的内容区错误边界。
 *
 * 任何页面组件渲染错误或静态资源分块/CSS 预加载异常都只局限在内容区内：
 * 1. 绝不卸载外壳与左侧完整导航栏（避免 authStatus 归零、左轨塌缩成 4 项）；
 * 2. 若属于版本更新导致的 JS/CSS 预加载失败，优先在 5 秒冷却期内静默重载自愈；
 * 3. 否则在内容区展示柔和的恢复卡片，并支持点击左侧任意导航项即时恢复。
 */
export class RouteContentErrorBoundary extends React.Component<
  RouteContentErrorBoundaryProps,
  RouteContentErrorBoundaryState
> {
  state: RouteContentErrorBoundaryState = { error: null, autoReloading: false };

  static getDerivedStateFromError(error: Error): RouteContentErrorBoundaryState {
    return { error, autoReloading: false };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    reportDashboardRenderError(error, info.componentStack || undefined);
    if (isDynamicImportFailure(error) && triggerChunkAutoReload()) {
      this.setState({ autoReloading: true });
    }
  }

  componentDidUpdate(prevProps: RouteContentErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null, autoReloading: false });
    }
  }

  render(): ReactNode {
    const { error, autoReloading } = this.state;
    if (!error) return this.props.children;

    const isChunkLoad = isDynamicImportFailure(error);
    const detail = error.message || String(error);

    return (
      <>
        {this.props.renderTopBar()}
        <main className="cds-main">
          <div className="cds-workspace">
            <section
              role="alert"
              data-testid="route-content-error-card"
              className="cds-bl-card mx-auto mt-8 max-w-xl space-y-4 p-6"
            >
              <div className="flex items-start gap-3">
                <span
                  aria-hidden="true"
                  className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[hsl(var(--warn-soft))] text-[hsl(var(--warn-ink))]"
                >
                  <CircleAlert className="h-5 w-5" />
                </span>
                <div className="min-w-0 space-y-1">
                  <h1 className="text-base font-semibold text-foreground">
                    {autoReloading
                      ? '正在同步最新版本资源…'
                      : isChunkLoad
                        ? '页面静态资源已更新'
                        : '当前页面暂时无法展示'}
                  </h1>
                  <p className="text-sm leading-6 text-muted-foreground">
                    {autoReloading
                      ? '检测到 CDS 刚完成更新，正在自动刷新页面以加载最新样式与脚本。'
                      : isChunkLoad
                        ? 'CDS 已发布新版本，当前标签页引用的旧静态资源已失效。刷新页面即可加载最新资源，左侧全部导航保持可用。'
                        : '页面内容触发了渲染异常，但主外壳与左侧全部导航已完整保留。你可以重试本页、刷新，或直接切换到其他模块。'}
                  </p>
                </div>
              </div>

              {!autoReloading ? (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button size="sm" onClick={() => window.location.reload()}>
                    <RefreshCw className="h-3.5 w-3.5" />
                    刷新页面
                  </Button>
                  {!isChunkLoad ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => this.setState({ error: null, autoReloading: false })}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      重试本页
                    </Button>
                  ) : null}
                  <Button size="sm" variant="ghost" asChild>
                    <Link to="/project-list">返回项目列表</Link>
                  </Button>
                </div>
              ) : null}

              <details className="rounded-md bg-[hsl(var(--surface-sunken))] px-3 py-2 text-xs text-muted-foreground">
                <summary className="cursor-pointer select-none font-medium">诊断信息</summary>
                <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-[0.72rem]">
                  {detail}
                </pre>
              </details>
            </section>
          </div>
        </main>
      </>
    );
  }
}
