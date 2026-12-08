import { useEffect, useRef, useState, type RefObject } from 'react';
import { MoreHorizontal } from 'lucide-react';
import ContextMenu, { type ContextMenuItem } from '@/components/ui/ContextMenu';

export interface CardMoreAction {
  label: string;
  icon: React.ReactNode;
  /** 菜单关闭后仍存在的触发按钮，供后续分享浮层锚定。 */
  onClick: (anchor: HTMLElement) => void;
  disabled?: boolean;
  danger?: boolean;
  /** 所在分组；同组连续排列，组首带小标题。不填的是最常用的那组，排在最上面不加标题 */
  group?: SiteMenuGroup;
}

/** 网页「更多」菜单的分组。AI 生成和改写的都归「AI 操作」，其余按用途分开；删除由菜单固定垫底。 */
export const SITE_MENU_GROUPS = { ai: 'AI 操作', share: '公开与互动', organize: '整理' } as const;
export type SiteMenuGroup = keyof typeof SITE_MENU_GROUPS;

/** 卡片底部的常驻操作条。分享/预览靠左，hover 层与 kebab 靠右。 */
export function CardActionBar({ children }: { children: React.ReactNode }) {
  return <div className="mt-1 flex items-center gap-1">{children}</div>;
}

/**
 * 卡片上的一枚操作按钮。
 * `primary` 是这张卡最想让人点的那一个（预览）；`compact` 是 hover 层的图标按钮。
 *
 * hover 层用 opacity + pointer-events 双控：不显形时不可点，避免误触；
 * `group-focus-within` 让键盘 Tab 到卡片时同样展开，触屏则整条不渲染（见 SiteCard 的 sm: 断点）。
 */
export function CardIconAction({
  label,
  icon,
  onClick,
  primary,
  compact,
  onScrim,
}: {
  label: string;
  icon: React.ReactNode;
  /**
   * 回调拿到的是**这枚按钮本身**，给要就地弹下拉的动作（分享）当锚点用。
   * 不关心锚点的调用方照旧写 `() => doSomething()`，多出来的参数不影响类型。
   */
  onClick: (anchor: HTMLElement) => void;
  primary?: boolean;
  compact?: boolean;
  /** 浮在缩略图上（设计稿的 hover 条）：底走暗色蒙版、描边更亮，才在任何画面上都读得出 */
  onScrim?: boolean;
}) {
  // pointer-events-auto 是必须的：这些按钮的容器（卡片 hover 条）恒为 pointer-events-none，
  // 「可点的只有按钮本身」这条契约靠这里成立，去掉了 hover 条会重新以整条宽度吞掉底下的勾选框。
  const base =
    'pointer-events-auto inline-flex h-7 min-h-7 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-md text-[11px] font-medium transition-colors max-sm:h-11 max-sm:min-h-11';
  if (compact) {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onClick(e.currentTarget);
        }}
        title={label}
        aria-label={label}
        data-no-drag
        className={[base, 'w-[26px] min-w-[26px] hover-bg-soft max-sm:w-11 max-sm:min-w-11'].join(' ')}
        style={onScrim
          ? { color: 'var(--text-primary)', background: 'var(--scrim-button-bg)', border: '1px solid var(--border-strong)' }
          : { color: 'var(--text-secondary)', background: 'var(--bg-tertiary)' }}
      >
        {icon}
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick(e.currentTarget);
      }}
      title={label}
      aria-label={label}
      data-no-drag
      className={[base, 'px-[9px]'].join(' ')}
      style={
        primary
          ? { background: 'var(--accent-primary)', color: 'var(--accent-on-primary)', border: '1px solid var(--accent-primary-edge)' }
          : onScrim
            ? { background: 'var(--scrim-button-bg)', color: 'var(--text-primary)', border: '1px solid var(--border-strong)' }
            : { background: 'var(--bg-tertiary)', color: 'var(--text-secondary)', border: '1px solid var(--border-subtle)' }
      }
    >
      {icon}
      <span className="truncate">{label}</span>
    </button>
  );
}

/**
 * kebab 菜单。
 *
 * `touchActions` 是「分享 + hover 层等价项」的条数：这些项在桌面端 hover 条里已经有了，
 * 在菜单里仍然保留并置顶，触屏与键盘用户才有等价可达路径（设计稿屏 2 的操作分层要求）。
 * 置顶那几项与其余低频配置之间画一条分隔线，避免读成同一组。
 */
export function CardMoreButton({ actions, touchActions = 0, onScrim, contextTargetRef, triggerClassName }: {
  actions: CardMoreAction[]; touchActions?: number; onScrim?: boolean; contextTargetRef?: RefObject<HTMLElement | null>;
  /** 列表行等别处复用时换掉触发按钮的样式，菜单本身不变 */
  triggerClassName?: string;
}) {
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    const target = contextTargetRef?.current;
    if (!target || !actions.length) return;
    const open = (event: MouseEvent) => {
      event.preventDefault(); event.stopPropagation();
      setPoint({ x: event.clientX, y: event.clientY });
    };
    target.addEventListener('contextmenu', open);
    return () => target.removeEventListener('contextmenu', open);
  }, [contextTargetRef, actions.length]);
  if (!actions.length) return null;
  const items: ContextMenuItem[] = actions.flatMap((action, index) => [
    ...(index > 0 && ((touchActions > 0 && index === touchActions) || action.group !== actions[index - 1].group)
      ? [{ key: `__divider-${index}`, label: '', divider: true }] : []),
    ...(action.group && action.group !== actions[index - 1]?.group
      ? [{ key: `__group-${action.group}`, label: SITE_MENU_GROUPS[action.group], heading: true }] : []),
    { key: action.label, label: action.label, icon: action.icon, danger: action.danger, disabled: action.disabled, onClick: () => {
      const anchor = anchorRef.current && (anchorRef.current.getClientRects().length || !contextTargetRef)
        ? anchorRef.current : contextTargetRef?.current?.querySelector<HTMLElement>('[aria-label="更多设置"]') ?? contextTargetRef?.current;
      if (anchor) action.onClick(anchor);
    } },
  ]);
  return <>
    <button ref={anchorRef} type="button" aria-label="更多设置" title="更多设置" aria-haspopup="menu" aria-expanded={!!point} data-no-drag
      onClick={event => {
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        setPoint(current => current ? null : { x: rect.left, y: rect.bottom + 4 });
      }}
      className={triggerClassName ?? 'web-hosting-card-more-trigger pointer-events-auto inline-flex h-7 min-h-7 w-[26px] min-w-[26px] shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover-bg-soft max-sm:h-11 max-sm:min-h-11 max-sm:w-11 max-sm:min-w-11'}
      data-scrim={onScrim || undefined}>
      <MoreHorizontal size={14} />
    </button>
    {point && <ContextMenu items={items} x={point.x} y={point.y} anchorRef={anchorRef} minWidth={208}
      label="网页操作" className="web-hosting-card-menu" onClose={() => setPoint(null)} />}
  </>;
}
