import type { ReactNode } from 'react';
import { FlaskConical, Moon, Sun } from 'lucide-react';
import { Link } from 'react-router-dom';
import { CdsGem } from '@/components/brand/CdsGem';
import { LoadingWaitHint } from '@/components/skeletons/ContentLoading';
import { useTheme } from '@/lib/theme';
import '../../pages/preview-access.css';

export type PreviewLoginContext = { project?: string; branch?: string; pullRequest?: number; policyUrl?: string };

export function PreviewAccessFrame({ children }: { children: ReactNode }) {
  const { theme, setTheme } = useTheme();
  return <main className="pv-access">
    <header><Link to="/"><CdsGem detail="simple" className="h-6 w-6" /> CDS</Link>
      <button aria-label={theme === 'dark' ? '切换浅色' : '切换深色'} type="button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
        {theme === 'dark' ? <Sun /> : <Moon />}
      </button>
    </header>
    <section className="pv-stage">{children}</section>
  </main>;
}

export function PreviewLabel({ project, branch, pullRequest }: PreviewLoginContext) {
  return <div className="pv-label">
    <strong><FlaskConical />分支预览</strong>
    {(project || branch || pullRequest) && <p>{[project, branch && `分支 ${branch}`, pullRequest && `PR #${pullRequest}`].filter(Boolean).join(' · ')}</p>}
    <small>此预览运行分支代码，使用独立会话。</small>
  </div>;
}

export function WhyPreviewLogin({ policyUrl, decisionUrl }: { policyUrl?: string; decisionUrl?: string }) {
  if (decisionUrl) return <Link className="pv-link" to={decisionUrl}>为什么要单独登录？</Link>;
  return <details className="pv-why"><summary>为什么要单独登录？</summary>
    <p>分支预览和正式 CDS 使用不同的会话。CDS 核对项目权限后签发一次性票据，预览只用它建立自己的会话。</p>
    {policyUrl && <a className="pv-link" href={policyUrl} referrerPolicy="no-referrer">前往 CDS 查看规则依据</a>}
  </details>;
}

export function PreviewAccessSkeleton({ accessEntry }: { accessEntry: boolean }): JSX.Element {
  const label = accessEntry ? '正在核对预览访问权限' : '正在读取访问申请';
  return <PreviewAccessFrame><article className="pv-card" data-inbox={!accessEntry}>
    {accessEntry ? <PreviewLabel /> : <h1>分支预览访问申请</h1>}
    <div role="status" aria-label={label} aria-busy="true" className="space-y-3">
      <div className="rounded-md border border-border p-3 space-y-2" aria-hidden="true">
        <div className="cds-loading-skeleton-line h-4 w-36 max-w-full" />
        <div className="cds-loading-skeleton-line h-3 w-52 max-w-full" />
      </div>
      <LoadingWaitHint label={label} />
    </div>
    {accessEntry ? <WhyPreviewLogin /> : <Link to="/engineering-planning" className="pv-link">返回工程规划</Link>}
  </article></PreviewAccessFrame>;
}
