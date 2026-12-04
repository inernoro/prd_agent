import React from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { EmptyState } from '@/components/design/ListPage';
import { recordClientError } from '@/lib/clientErrorReporter';

interface Props {
  children: React.ReactNode;
  /** 触发 resetKey 变化时自动清掉错误状态（路由切换后重新渲染） */
  resetKey?: string | number;
}

interface State {
  error: Error | null;
  errorInfo: React.ErrorInfo | null;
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
  state: State = { error: null, errorInfo: null, attempt: 0 };
  private retried = false;

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    recordClientError({
      kind: 'render',
      message: error.message,
      stack: error.stack,
      componentStack: errorInfo.componentStack ?? undefined,
      url: window.location.href,
      userAgent: navigator.userAgent,
      viewport: `${window.innerWidth}x${window.innerHeight}`,
    });

    if (isRecoverableAssetLoadError(error)) {
      if (claimAssetReload(sessionStorage)) window.location.reload();
      else this.setState({ errorInfo });
    } else if (this.retried) {
      this.setState({ errorInfo });
    } else {
      this.retried = true;
      this.remount();
    }
  }

  componentDidUpdate(prevProps: Props): void {
    if (prevProps.resetKey === this.props.resetKey) return;
    this.retried = false;
    if (this.state.error) this.remount();
  }

  remount = () => this.setState(({ attempt }) => ({ error: null, errorInfo: null, attempt: attempt + 1 }));

  retry = () => {
    if (this.state.error && isRecoverableAssetLoadError(this.state.error)) window.location.reload();
    else this.remount();
  };

  details(): string {
    const { error, errorInfo } = this.state;
    return [
      `URL: ${window.location.href}`,
      `UA: ${navigator.userAgent}`,
      `Viewport: ${window.innerWidth}x${window.innerHeight}`,
      `Error: ${error?.message}`,
      '',
      error?.stack ?? '(无 stack)',
      errorInfo?.componentStack ?? '',
    ].join('\n');
  }

  render() {
    const { error, errorInfo, attempt } = this.state;
    if (!error) return <React.Fragment key={attempt}>{this.props.children}</React.Fragment>;
    // 正在自动恢复：不闪一下出错页
    if (!errorInfo) return null;

    const outdated = isRecoverableAssetLoadError(error);
    return (
      // 登录页、全屏页外面没有页面外壳，不自带底色就会露出启动时的黑底，浅色下字看不见
      <div className="flex h-full w-full overflow-auto" style={{ background: 'var(--bg-base)' }} role="alert" data-page-error>
        <EmptyState
          title={outdated ? '页面有新版本' : '这一页没能打开'}
          description={outdated ? '刷新后就能继续，已保存的内容不受影响。' : '其他页面可以照常使用。重试还不行的话，把技术信息复制给管理员。'}
          action={(
            <div className="flex flex-col items-center gap-4">
              <div className="flex gap-2">
                <Button variant="primary" size="sm" onClick={this.retry}><RefreshCw size={14} />{outdated ? '刷新' : '重试'}</Button>
                <Button variant="secondary" size="sm" onClick={() => window.location.assign('/')}>回首页</Button>
              </div>
              <details className="max-w-[min(640px,86vw)] text-left text-[12px] text-token-muted">
                <summary className="cursor-pointer text-center">技术信息</summary>
                <pre className="mt-2 max-h-[280px] select-all overflow-auto whitespace-pre-wrap break-words rounded-lg bg-token-nested p-3 text-[11px] leading-[1.5]">{this.details()}</pre>
              </details>
            </div>
          )}
        />
      </div>
    );
  }
}
