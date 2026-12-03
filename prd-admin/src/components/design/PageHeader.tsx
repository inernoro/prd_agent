import type { ReactNode } from 'react';
import { SegmentPills } from '@/components/design/SegmentPills';
import { TipsEntryButton } from '@/components/daily-tips/TipsEntryButton';

type PageHeaderProps = {
  title: string;
  description?: ReactNode;
  tabs?: Array<{ key: string; label: string; icon?: ReactNode }>;
  activeTab?: string;
  onTabChange?: (key: string) => void;
  actions?: ReactNode;
};

/** 页头：左边是分区或标题，右边是动作。和 TabBar 同一套规矩——不套框，分区用分段控件。 */
export function PageHeader({ title, description, tabs, activeTab, onTabChange, actions }: PageHeaderProps) {
  const hasTabs = !!tabs?.length;
  if (!hasTabs && !actions && !title) return null;

  return (
    <div className="flex min-h-[40px] shrink-0 flex-wrap items-center justify-between gap-3">
      {hasTabs ? (
        <SegmentPills
          className="min-w-0"
          ariaLabel={title || '页面分区'}
          options={tabs.map(({ key, ...tab }) => ({ ...tab, value: key }))}
          value={activeTab ?? tabs[0].key}
          onChange={(key) => onTabChange?.(key)}
        />
      ) : title ? (
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h1 className="truncate text-[18px] font-semibold text-token-primary">{title}</h1>
          {description && <span className="hidden truncate text-[12px] text-token-muted sm:inline">{description}</span>}
        </div>
      ) : <span />}
      <div className="toolbar-actions flex shrink-0 flex-wrap items-center gap-2">
        <TipsEntryButton compact />
        {actions}
      </div>
    </div>
  );
}
