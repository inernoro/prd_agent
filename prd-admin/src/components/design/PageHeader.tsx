import { useContext, useLayoutEffect, useRef, type ReactNode } from 'react';
import { MobilePageTitle } from '@/components/mobile/pageTitle';
import { ArrowLeft } from 'lucide-react';
import { SegmentPills } from '@/components/design/SegmentPills';
import { TipsEntryButton } from '@/components/daily-tips/TipsEntryButton';

type PageHeaderProps = {
  title: string;
  description?: ReactNode;
  /** 子页面给返回；顶级页面不给，左侧全局导航已经能走 */
  onBack?: () => void;
  backLabel?: string;
  tabs?: Array<{ key: string; label: string; icon?: ReactNode; badge?: ReactNode }>;
  activeTab?: string;
  onTabChange?: (key: string) => void;
  /** 标题后面的状态小标 */
  meta?: ReactNode;
  actions?: ReactNode;
};

/**
 * 页头：标题（可带一句说明）、分区、动作，一行放完，不套框。
 *
 * 各页自己拼的「图标方块 + 大标题 + 说明」在 2026-12-03 统一收到这里：图标方块只是把
 * 左侧导航里已经有的图标再画一遍；居中的窄页头让宽屏两侧空着，标题也对不齐内容左边。
 */
export function PageHeader({ title, description, onBack, backLabel = '返回', tabs, activeTab, onTabChange, meta, actions }: PageHeaderProps) {
  const hasTabs = !!tabs?.length;
  const setHeader = useContext(MobilePageTitle);
  const inShell = !!setHeader;
  // 页面常用内联函数返回上一级。回调变更时只更新引用，避免重复设置顶栏。
  const backRef = useRef(onBack);
  const hasBack = !!onBack;
  useLayoutEffect(() => { backRef.current = onBack; }, [onBack]);
  useLayoutEffect(() => {
    if (!setHeader) return;
    setHeader({ title, back: hasBack ? { label: backLabel, run: () => backRef.current?.() } : undefined });
    return () => setHeader(null);
  }, [setHeader, title, hasBack, backLabel]);
  return (
    <header className="flex md:min-h-[40px] shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className={inShell ? 'contents' : 'flex min-w-0 flex-1 basis-60 flex-wrap items-center gap-x-4 gap-y-2'}>
        <div className={inShell && !meta ? 'sr-only' : 'flex min-w-0 items-center gap-2'}>
          {onBack && !inShell && (
            <button type="button" onClick={onBack} aria-label={backLabel} title={backLabel}
              className="-ml-1 inline-flex h-8 w-8 max-md:h-11 max-md:w-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-token-secondary hover-bg-soft">
              <ArrowLeft size={16} />
            </button>
          )}
          <h1 className={inShell ? 'sr-only' : 'truncate text-[18px] font-semibold leading-7 text-token-primary'}>{title}</h1>
          {meta}
        </div>
        {hasTabs ? (
          <SegmentPills
            className="min-w-0"
            ariaLabel={`${title}分区`}
            options={tabs.map(({ key, ...tab }) => ({ ...tab, value: key }))}
            value={activeTab ?? tabs[0].key}
            onChange={(key) => onTabChange?.(key)}
          />
        ) : description ? (
          <p className="hidden min-w-0 truncate text-[13px] text-token-muted md:block">{description}</p>
        ) : null}
      </div>
      <div className="toolbar-actions flex empty:hidden max-md:max-w-full shrink-0 flex-wrap items-center gap-2 max-md:[&>button]:min-h-11 max-md:[&>button]:whitespace-nowrap">
        <TipsEntryButton compact iconOnly={inShell} />
        {actions}
      </div>
    </header>
  );
}
