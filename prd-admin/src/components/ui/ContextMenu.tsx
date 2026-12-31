import { useEffect, useLayoutEffect, useRef, useState, useCallback, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown } from 'lucide-react';

export type ContextMenuItem = {
  key: string;
  label: string;
  icon?: React.ReactNode;
  disabled?: boolean;
  danger?: boolean;
  divider?: boolean;
  /** 一组操作上方的小标题（如「AI 操作」），不可点 */
  heading?: boolean;
  /**
   * 一个月也用不到几次的操作。收在「更多」后面，点开才出现，不和常用的抢位置。
   * 危险操作不用标：danger 的项固定排在最后一组。
   */
  rare?: boolean;
  /** 当前勾选，例如正在用的分类 */
  checked?: boolean;
  /** 右侧的补充说明，例如快捷键 */
  hint?: string;
  dataTourId?: string;
  onClick?: () => void;
};

/**
 * 菜单的三层：常用在前，冷门收进「更多」，危险操作单独垫底。顺序由这里定，调用方只说每项属于哪一层。
 * 冷门只有一项时不折叠：为一项多点一下不值得。
 */
export function menuTiers(items: ContextMenuItem[]) {
  // 去掉打头、收尾和连续的分隔线；标题后面没有操作时也一起去掉
  const tail = (list: ContextMenuItem[]) => list
    .filter((item, index) => !item.heading || (index < list.length - 1 && !list[index + 1].divider && !list[index + 1].heading))
    .filter((item, index, kept) => !item.divider || (index > 0 && index < kept.length - 1 && !kept[index - 1].divider));
  const rare = items.filter(item => item.rare && !item.danger);
  const fold = rare.length > 1;
  return {
    common: tail(items.filter(item => !item.danger && (!item.rare || !fold))),
    rare: fold ? rare : [],
    danger: items.filter(item => item.danger),
  };
}

type ContextMenuProps = {
  items: ContextMenuItem[];
  x: number;
  y: number;
  onClose: () => void;
  anchorRef?: RefObject<HTMLElement | null>;
  label?: string;
  minWidth?: number;
  className?: string;
  /** above：菜单落在 (x, y) 的左上方，给右下角的按钮用 */
  placement?: 'below' | 'above';
  /** 菜单顶上一行说明，例如这个对象有多大；不是操作 */
  note?: React.ReactNode;
};

function ContextMenuPortal({ items, x, y, onClose, anchorRef, label = '操作菜单', minWidth = 180, className, placement = 'below', note }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [expanded, setExpanded] = useState(false);
  const tiers = menuTiers(items);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    // 手机横竖切换、收起键盘和展开次级操作后都要重新量。入场缩放不改变布局尺寸。
    const fit = () => {
      const mobile = window.innerWidth < 768;
      const viewport = mobile ? window.visualViewport : null;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const right = left + (viewport?.width ?? window.innerWidth);
      const bottom = top + (viewport?.height ?? window.innerHeight);
      const { width, height } = mobile ? { width: el.offsetWidth, height: el.offsetHeight } : el.getBoundingClientRect();
      const nx = Math.max(left + 8, Math.min(placement === 'above' ? x - width : x, right - width - 8));
      const ny = Math.max(top + 8, Math.min(placement === 'above' ? y - height : y, bottom - height - 8));
      setPos(prev => prev.x === nx && prev.y === ny ? prev : { x: nx, y: ny });
    };
    fit();
    window.addEventListener('resize', fit);
    window.visualViewport?.addEventListener('resize', fit);
    return () => {
      window.removeEventListener('resize', fit);
      window.visualViewport?.removeEventListener('resize', fit);
    };
  }, [x, y, placement, expanded]);

  useEffect(() => {
    menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, []);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !anchorRef?.current?.contains(target)) onClose();
    };
    const handleContextMenu = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('contextmenu', handleContextMenu, true);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('contextmenu', handleContextMenu, true);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose, anchorRef]);

  const renderItem = (item: ContextMenuItem) => item.divider ? <div key={item.key} className="menu-divider" />
    : item.heading ? <div key={item.key} className="menu-heading" role="presentation">{item.label}</div> : (
    <button
      key={item.key}
      type="button"
      role="menuitem"
      disabled={item.disabled}
      data-danger={item.danger || undefined}
      data-tour-id={item.dataTourId}
      aria-current={item.checked || undefined}
      className="menu-item"
      onClick={(e) => {
        e.stopPropagation();
        if (item.disabled || !item.onClick) return;
        item.onClick();
        onClose();
      }}
    >
      {item.icon && <span className="menu-item-icon">{item.icon}</span>}
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      {item.hint && <span className="menu-item-hint">{item.hint}</span>}
    </button>
  );

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={label}
      onContextMenu={event => event.preventDefault()}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); anchorRef?.current?.focus(); return; }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next]?.focus();
      }}
      className={['surface-popover fixed z-[10000] rounded-lg p-1', className].filter(Boolean).join(' ')}
      style={{
        left: pos.x,
        top: pos.y,
        minWidth: window.innerWidth < 768 ? `min(${minWidth}px, calc(100vw - 16px))` : minWidth,
        maxWidth: 'calc(100vw - 16px)',
        maxHeight: 'calc(100dvh - 16px)',
        minHeight: 0,
        overflowY: 'auto',
      }}
    >
      {note && <div className="menu-note">{note}</div>}
      {tiers.common.map(renderItem)}
      {tiers.rare.length > 0 && (
        <>
          <div className="menu-divider" />
          {expanded ? tiers.rare.map(renderItem) : (
            <button type="button" role="menuitem" aria-expanded={false} className="menu-item" onClick={(e) => { e.stopPropagation(); setExpanded(true); }}>
              <span className="menu-item-icon"><ChevronDown size={15} /></span>
              <span className="flex-1">更多</span>
            </button>
          )}
        </>
      )}
      {tiers.danger.length > 0 && <><div className="menu-divider" />{tiers.danger.map(renderItem)}</>}
    </div>,
    document.body
  );
}

export type ContextMenuState = {
  visible: boolean;
  x: number;
  y: number;
  items: ContextMenuItem[];
};

export function useContextMenu() {
  const [state, setState] = useState<ContextMenuState>({
    visible: false,
    x: 0,
    y: 0,
    items: [],
  });

  const show = useCallback((e: React.MouseEvent, items: ContextMenuItem[]) => {
    e.preventDefault();
    e.stopPropagation();
    setState({ visible: true, x: e.clientX, y: e.clientY, items });
  }, []);

  const hide = useCallback(() => {
    setState((s) => ({ ...s, visible: false }));
  }, []);

  const Menu = state.visible ? (
    <ContextMenuPortal items={state.items} x={state.x} y={state.y} onClose={hide} />
  ) : null;

  return { show, hide, Menu };
}

export default ContextMenuPortal;
