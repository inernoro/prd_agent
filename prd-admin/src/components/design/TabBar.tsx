import { useState } from 'react';
import { SegmentPills } from '@/components/design/SegmentPills';
import { TipsEntryButton } from '@/components/daily-tips/TipsEntryButton';
import { useIsMobile } from '@/hooks/useBreakpoint';

export interface TabBarItem {
  key: string;
  label: string;
  icon?: React.ReactNode;
  /** 可选：转发到 tab 按钮的 data-tour-id，供新手引导锚点（TabBar 默认不转发 data-*，见 onboarding-tips 规则） */
  dataTourId?: string;
}

interface TabBarProps {
  /** 标题模式：显示 icon + title */
  title?: React.ReactNode;
  /** 标题图标 */
  icon?: React.ReactNode;
  /** 切换模式：显示 tabs */
  items?: TabBarItem[];
  activeKey?: string;
  onChange?: (key: string) => void;
  /** 这组分区的名称，给读屏用 */
  tabGroupLabel?: string;
  /** 右侧操作按钮 */
  actions?: React.ReactNode;
  /** 操作按钮在窄屏也能完整排下时，关闭右侧滚动和渐隐。 */
  actionsFit?: boolean;
}

export function TabBar({ title, icon, items, activeKey, onChange, tabGroupLabel, actions, actionsFit }: TabBarProps) {
  const isMobile = useIsMobile();
  const [internalKey, setInternalKey] = useState(items?.[0]?.key ?? '');
  const currentKey = activeKey ?? internalKey;

  const handleChange = (key: string) => {
    setInternalKey(key);
    onChange?.(key);
  };

  // 是否为切换模式
  const hasTabs = items && items.length > 0;

  return (
    <div
      className="surface-nav-bar shrink-0"
      // 一律不套框：页签自己已经有一条底槽，外面再来一圈边框和底色，
      // 用户看到的就是「圈套圈」，首行内容也白白往下掉一截。
      data-variant="plain"
    >
      <div className="surface-nav-content">
        {/* 左侧：标题或切换栏 */}
        {hasTabs ? (
          <SegmentPills
            className="surface-nav-tabs"
            ariaLabel={tabGroupLabel ?? '页面分区'}
            options={items.map(({ key, ...item }) => ({ ...item, value: key }))}
            value={currentKey}
            onChange={handleChange}
          />
        ) : (
          // 标题模式
          <div className="surface-nav-title">
            {icon && (
              <div className="surface-nav-icon">
                {icon}
              </div>
            )}
            {title && (
              <span className="surface-nav-title-text">
                {title}
              </span>
            )}
          </div>
        )}

        {/* 右侧：本页教程入口(内嵌页头,非悬浮) + 操作按钮。
            移动端隐藏教程 pill（用户要求；教程仍可从「我的 → 学习中心」进入），让出顶部空间给操作。 */}
        {(actions || (!isMobile && (title || (items && items.length > 0)))) && (
          <div className="surface-nav-actions" data-fit={actionsFit || undefined}>
            {!isMobile && (title || (items && items.length > 0)) && <TipsEntryButton compact />}
            {actions}
          </div>
        )}
      </div>
    </div>
  );
}
