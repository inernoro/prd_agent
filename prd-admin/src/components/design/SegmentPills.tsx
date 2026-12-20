import { useSelectionGlide } from './useSelectionGlide';
import { useEffect, useRef, type FocusEvent, type MouseEvent, type ReactNode } from 'react';
import { cn } from '@/lib/cn';

export interface SegmentOption<T extends string = string> {
  value: T;
  label: string;
  icon?: ReactNode;
  /** 跟在文字后面的数字或小标记 */
  badge?: ReactNode;
  /** 只显示图标；文字留给读屏与悬停提示 */
  iconOnly?: boolean;
  title?: string;
  /** 新手引导锚点 */
  dataTourId?: string;
}

/**
 * 全站唯一的分段控件：一条浅底槽，选中的那段浮起来，段与段之间不描边。
 * 页头分区、范围、排序、视图切换都用它。自己再写一份下划线页签或描边胶囊，
 * 用户在页面之间切换时看到的就是几套不同的产品（2026-12-03 反馈）。
 */
export function SegmentPills<T extends string>({
  options, value, onChange, ariaLabel, semantics = 'group', className, dense, onOptionEnter, onOptionLeave,
}: {
  options: readonly SegmentOption<T>[];
  /** 没有任何一段匹配时，整条都不选中（例如时间范围走了自定义） */
  value: T | null;
  onChange: (value: T, event: MouseEvent<HTMLButtonElement>) => void;
  ariaLabel?: string;
  /** 下方内容整块随它切换、且页面按页签语义组织时用 tabs */
  semantics?: 'group' | 'tabs';
  className?: string;
  /** 放进卡片头部时用小一号；页头一律用默认 */
  dense?: boolean;
  onOptionEnter?: (value: T, event: MouseEvent<HTMLButtonElement> | FocusEvent<HTMLButtonElement>) => void;
  onOptionLeave?: () => void;
}) {
  const marker = useSelectionGlide(value);
  const groupRef = useRef<HTMLDivElement | null>(null);
  const selectedRef = useRef<HTMLButtonElement | null>(null);
  // 窄屏横滚时，选中的那段不能停在屏外。只滚这条槽自己：scrollIntoView 会连外层
  // 横滚的工具行一起带走，打开页面时前面的搜索框就被推出屏外。
  useEffect(() => {
    const group = groupRef.current;
    const selected = selectedRef.current;
    if (!group || !selected) return;
    const reveal = () => {
      const groupBox = group.getBoundingClientRect();
      const box = selected.getBoundingClientRect();
      if (box.left < groupBox.left) group.scrollLeft -= groupBox.left - box.left;
      else if (box.right > groupBox.right) group.scrollLeft += box.right - groupBox.right;
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(group);
    return () => observer.disconnect();
  }, [value]);

  return (
    <div
      ref={groupRef}
      role={semantics === 'tabs' ? 'tablist' : 'group'}
      aria-label={ariaLabel}
      data-dense={dense || undefined}
      className={cn('surface-choice-group no-scrollbar max-w-full overflow-x-auto', className ?? 'shrink-0')}
    >
      {options.map(option => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            ref={selected ? selectedRef : undefined}
            type="button"
            role={semantics === 'tabs' ? 'tab' : undefined}
            aria-selected={semantics === 'tabs' ? selected : undefined}
            aria-pressed={semantics === 'tabs' ? undefined : selected}
            aria-label={option.iconOnly ? option.label : undefined}
            title={option.title ?? (option.iconOnly ? option.label : undefined)}
            data-tour-id={option.dataTourId}
            data-icon-only={option.iconOnly || undefined}
            className="surface-choice surface-segment"
            onClick={event => onChange(option.value, event)}
            onMouseEnter={onOptionEnter && (event => onOptionEnter(option.value, event))}
            onMouseLeave={onOptionLeave}
            onFocus={onOptionEnter && (event => onOptionEnter(option.value, event))}
            onBlur={onOptionLeave}
          >
            {selected && <span ref={marker} className="surface-segment-marker" aria-hidden />}
            {option.icon}
            {!option.iconOnly && option.label}
            {option.badge != null && <span className="surface-segment-badge">{option.badge}</span>}
          </button>
        );
      })}
    </div>
  );
}
