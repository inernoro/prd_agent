import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  displayProjectName,
  writeGlobalProjectScope,
  type ScopedProjectOption,
} from '@/lib/globalProjectScope';

export interface TopBarProjectSwitcherProps {
  /** 当前选中的项目 ID；空字符串表示「全部项目」（或未选中）。 */
  value: string;
  projects: readonly ScopedProjectOption[];
  onChange: (nextProjectId: string) => void;
  /** 是否允许选择「全部项目」（默认 true）。 */
  allowAll?: boolean;
  /** 全部项目文案（默认「全部项目」）。 */
  allLabel?: string;
  /** 当不允许全部项目或当前值不可用时的占位显示文案。 */
  placeholderLabel?: string;
  ariaLabel?: string;
  disabled?: boolean;
  loading?: boolean;
  /** 切换时同步写入全局项目作用域记忆，跨模块保持直到用户切回全部项目（默认 true）。 */
  syncGlobal?: boolean;
  /** 用于保留历史契约样式/测试钩子的附加类名。 */
  className?: string;
  selectClassName?: string;
  /** 当 URL 指向了当前实例不存在的项目时，保留禁用空占位避免误导用户。 */
  unavailableValue?: boolean;
}

/**
 * 全站统一顶栏暖石无描边项目胶囊下拉（R-01 / R-15）。
 *
 * 视觉样式直接继承设计模块备受好评的浅凹暖石无框胶囊（background: hsl(var(--foreground) / .055)），
 * 嵌入现代 <Crumb /> 面包屑中，桌面与移动端均使用原生 <select> 透明浮层以保证无障碍与触控手势一致。
 */
export function TopBarProjectSwitcher({
  value,
  projects,
  onChange,
  allowAll = true,
  allLabel = '全部项目',
  placeholderLabel = '选择项目',
  ariaLabel = '切换项目',
  disabled = false,
  loading = false,
  syncGlobal = true,
  className,
  selectClassName,
  unavailableValue = false,
}: TopBarProjectSwitcherProps): JSX.Element {
  if (loading && projects.length === 0) {
    return (
      <span
        className={cn('cds-loading-skeleton-panel cds-topbar-project-skeleton', className)}
        aria-hidden="true"
      />
    );
  }

  const matched = value ? projects.find((item) => item.id === value) : undefined;
  const effectiveValue = unavailableValue ? '' : matched?.id ?? '';
  // 失效链接的空占位与「全部项目」需要不同的原生值，否则无法可靠触发切换。
  const allOptionValue = unavailableValue ? 'scope:all' : '';
  const pinned = Boolean(matched);
  const label = unavailableValue
    ? placeholderLabel
    : matched
      ? displayProjectName(matched)
      : allowAll
        ? allLabel
        : placeholderLabel;

  return (
    <span
      className={cn('cds-topbar-project-pill', className)}
      data-pinned={pinned ? 'true' : 'false'}
      data-disabled={disabled || undefined}
      title={pinned ? `当前已锁定项目：${label}（点击可切回${allLabel}）` : `当前查看：${label}`}
    >
      <span className="cds-topbar-project-pill-display" aria-hidden="true">
        {pinned ? <span className="cds-topbar-project-dot" /> : null}
        <span className="cds-topbar-project-pill-text">{label}</span>
        <ChevronDown className="cds-topbar-project-pill-chevron" />
      </span>
      <select
        className={cn('cds-topbar-project-pill-native', selectClassName)}
        aria-label={ariaLabel}
        value={effectiveValue}
        disabled={disabled}
        onChange={(event) => {
          const next = event.target.value === allOptionValue ? '' : event.target.value.trim();
          if (syncGlobal) {
            writeGlobalProjectScope(next);
          }
          onChange(next);
        }}
      >
        {unavailableValue || !allowAll ? (
          <option value="" disabled>
            {placeholderLabel}
          </option>
        ) : null}
        {allowAll ? <option value={allOptionValue}>{allLabel}</option> : null}
        {projects.map((item) => (
          <option key={item.id} value={item.id}>
            {displayProjectName(item)}
          </option>
        ))}
      </select>
    </span>
  );
}
