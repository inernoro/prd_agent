import React from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { EmptyState } from '@/components/design/ListPage';
import { InlinePageLoader } from '@/components/ui/VideoLoader';
import { recordClientError } from '@/lib/clientErrorReporter';

interface Props {
  children: React.ReactNode;
  /** 触发 resetKey 变化时自动清掉错误状态（路由切换后重新渲染） */
  resetKey?: string | number;
}

interface State {
  error: Error | null;
  diagnosticId: string | null;
  /** 变一次就把整页重新挂载一次 */
  attempt: number;
}

const ASSET_RELOAD_KEY = 'prd-admin:asset-load-reloaded-at';
/** 两次自动刷新至少隔这么久，文件真的缺了也不会一直刷 */
const ASSET_RELOAD_INTERVAL_MS = 60_000;

export function isRecoverableAssetLoadError(error: Error): boolean {
  const message = error.message || '';
  return message.includes('Failed to fetch dynamically imported module')
    || message.includes('Importing a module script failed')
    || message.includes('error loading dynamically imported module')
    || message.includes('is not a valid JavaScript MIME type')
    || message.includes('Loading chunk')
    || message.includes('ChunkLoadError')
    || (message.includes('Unable to preload CSS') && message.includes('.css'));
}

/**
 * 发布新版后，开着的旧页面再进一个没打开过的页面，会去取已经不存在的旧文件。刷新一次就好。
 * 以前整个标签页只许自动刷新一次，当天第二次发布起就停在出错页上；改成按时间隔开。
 */
export function claimAssetReload(storage: Pick<Storage, 'getItem' | 'setItem'>, now = Date.now()): boolean {
  try {
    const last = Number(storage.getItem(ASSET_RELOAD_KEY)) || 0;
    if (now - last < ASSET_RELOAD_INTERVAL_MS) return false;
    storage.setItem(ASSET_RELOAD_KEY, String(now));
    return true;
  } catch {
    return false; // 存不下时间就不自动刷，避免反复刷新
  }
}

/**
 * 全局错误边界：某个页面渲染抛错时只影响这一页，不让整个应用变成黑屏。
 *
 * 先自己救一次：旧文件取不到就刷新；其他错误多半是数据到得不齐，把这一页重新挂载一次。
 * 救不回来才显示出错页。每次错误都进 clientErrorReporter，自动恢复的也会留下记录。
 */
export class MobileSafeBoundary extends React.Component<Props, State> {
  state: State = { error: null, diagnosticId: null, attempt: 0 };
  private retried = false;
  private reloadTimer?: number;

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    const diagnosticId = recordClientError({
      kind: 'render',
      message: error.message,
      stack: error.stack,
      componentStack: errorInfo.componentStack ?? undefined,
      url: window.location.href,
      userAgent: navigator.userAgent,
      viewport: `${window.innerWidth}x${window.innerHeight}`,
    });

    if (isRecoverableAssetLoadError(error)) {
      try {
        if (claimAssetReload(window.sessionStorage)) {
          // 用户取消离开页面或浏览器未开始导航时，仍提供手动恢复入口。
          this.reloadTimer = window.setTimeout(() => this.setState({ diagnosticId }), 5000);
          window.location.reload();
          return;
        }
      } catch {
        // 受限的嵌入页可能不允许读取 sessionStorage 或导航。
        window.clearTimeout(this.reloadTimer);
      }
      this.setState({ diagnosticId });
    } else if (this.retried) {
      this.setState({ diagnosticId });
    } else {
      this.retried = true;
      this.remount();
    }
  }

  componentDidUpdate(prevProps: Props, prevState: State): void {
    if (prevProps.resetKey === this.props.resetKey) return;
    this.retried = false;
    // 只清理上一页留下的错误。切换时新页面刚抛出的错误由 componentDidCatch
    // 处理，再挂载一次会触发第二次失败，在自动刷新前闪出手动错误页。
    if (prevState.error) this.remount();
  }

  componentWillUnmount(): void {
    window.clearTimeout(this.reloadTimer);
  }

  remount = () => {
    window.clearTimeout(this.reloadTimer);
    this.setState(({ attempt }) => ({ error: null, diagnosticId: null, attempt: attempt + 1 }));
  };

  retry = () => {
    if (this.state.error && isRecoverableAssetLoadError(this.state.error)) window.location.reload();
    else this.remount();
  };

  render() {
    const { error, diagnosticId, attempt } = this.state;
    if (!error) return <React.Fragment key={attempt}>{this.props.children}</React.Fragment>;
    // 正在自动恢复：不闪一下出错页
    if (!diagnosticId) return isRecoverableAssetLoadError(error) ? <InlinePageLoader /> : null;

    const loadFailed = isRecoverableAssetLoadError(error);
    return (
      // 登录页、全屏页外面没有页面外壳，不自带底色就会露出启动时的黑底，浅色下字看不见
      <div className="flex h-full w-full overflow-auto" style={{ background: 'var(--bg-base)' }} role="alert" data-page-error>
        <EmptyState
          title={loadFailed ? '页面没有加载完整' : '这一页没能打开'}
          description={loadFailed ? '请刷新页面。如果仍然打不开，可以先回首页。' : '请重试。如果仍然打不开，可以先回首页。'}
          action={(
            <div className="flex flex-col items-center gap-4">
              <div className="flex gap-2">
                <Button variant="primary" size="sm" onClick={this.retry}><RefreshCw size={14} />{loadFailed ? '刷新' : '重试'}</Button>
                <Button variant="secondary" size="sm" onClick={() => window.location.assign('/')}>回首页</Button>
              </div>
              <details className="max-w-[min(640px,86vw)] text-left text-[12px] text-token-muted">
                <summary className="cursor-pointer text-center">问题编号</summary>
                <code className="mt-2 block select-all text-center">{diagnosticId}</code>
              </details>
            </div>
          )}
        />
      </div>
    );
  }
}
