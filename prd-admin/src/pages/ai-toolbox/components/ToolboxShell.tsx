import type { ReactNode } from 'react';
import { Package, Wrench } from 'lucide-react';
import { TabBar } from '@/components/design/TabBar';
import { cn } from '@/lib/cn';
import type { ToolboxPageTab } from '@/stores/toolboxStore';

export type ToolboxSegmentedItem = {
  key: string;
  label: string;
  icon?: ReactNode;
};

const TOOLBOX_PAGE_TABS: ToolboxSegmentedItem[] = [
  { key: 'toolbox', label: 'AI 百宝箱', icon: <Package size={14} /> },
  { key: 'capabilities', label: '基础能力', icon: <Wrench size={14} /> },
];

export function ToolboxPageShell({
  pageTab,
  onPageTabChange,
  primaryAction,
  controls,
  children,
  contentClassName,
  className,
}: {
  pageTab: ToolboxPageTab;
  /** 手机不放「基础能力」，这时顶上一行只有动作 */
  onPageTabChange?: (key: ToolboxPageTab) => void;
  primaryAction?: ReactNode;
  controls?: ReactNode;
  children: ReactNode;
  contentClassName?: string;
  className?: string;
}) {
  return (
    <div className={cn("toolbox-page h-full min-h-0 flex flex-col", className)}>
      {onPageTabChange ? (
        <TabBar
          items={TOOLBOX_PAGE_TABS}
          activeKey={pageTab}
          onChange={(key) => onPageTabChange(key as ToolboxPageTab)}
          actions={primaryAction}
        />
      ) : primaryAction}

      {controls && (
        <div className="surface-nav-bar toolbox-filter-bar" data-variant="plain">
          <div className="surface-nav-content toolbox-filter-content">
            {controls}
          </div>
        </div>
      )}

      <div className={cn('toolbox-content flex-1 min-h-0', contentClassName)}>
        {children}
      </div>
    </div>
  );
}
