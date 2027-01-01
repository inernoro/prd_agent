/**
 * Agent 全屏布局 — 左侧持久导航栏 + 右侧主内容区（跨智能体共享）。
 *
 * 由 product-agent 的 ProductAgentLayout 抽取而来，供产品管理 / 项目管理等
 * 全屏智能体复用。导航行和其他页面的侧栏是同一套。
 */
import { useState, type ReactNode } from 'react';
import { formatListSectionTitle } from '@/lib/listSectionTitle';
import { ChevronDown, PanelLeftClose, PanelLeftOpen, type LucideIcon } from 'lucide-react';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { SystemDialogHost } from '@/components/ui/SystemDialogHost';

export interface NavItem<K extends string = string> {
  key: K;
  label: string;
  icon: LucideIcon;
  hidden?: boolean;
  /** 分隔线（在该项之前画一条分隔） */
  dividerBefore?: boolean;
  /** 分隔线上方显示的组标题（如「应用」） */
  groupLabel?: string;
}

export function AgentFullscreenLayout<K extends string>({
  title,
  subtitle,
  topSlot,
  items,
  active,
  onSelect,
  children,
}: {
  title: string;
  subtitle?: string;
  topSlot?: ReactNode;
  items: NavItem<K>[];
  active: K;
  onSelect: (key: K) => void;
  children: ReactNode;
}) {
  const mobile = useIsMobile();
  const [navOpen, setNavOpen] = useState(false);
  // 手机分区菜单不读写桌面侧栏的开合偏好。
  const [collapsed, setCollapsed] = useState(() => {
    const saved = sessionStorage.getItem('agent-nav-collapsed');
    return saved === '1';
  });
  const toggleCollapsed = () => setCollapsed((v) => {
    const next = !v;
    sessionStorage.setItem('agent-nav-collapsed', next ? '1' : '0');
    return next;
  });

  return (
    <div className="h-screen min-h-0 flex bg-[var(--bg-base)] max-md:h-dvh max-md:flex-col">
      {mobile ? (
        <header className="flex shrink-0 items-center gap-3 px-3 pt-[env(safe-area-inset-top)]">
          <div className="shrink-0 [&>div]:mb-0 [&_button]:min-h-11 [&_button]:min-w-11 [&_button]:text-[13px]">{topSlot}</div>
          <button type="button" aria-label="切换工作分区" aria-expanded={navOpen} aria-haspopup="dialog"
            className="ml-auto flex min-h-11 min-w-0 items-center gap-1 text-[15px] font-semibold text-token-primary"
            onClick={() => setNavOpen(true)}>
            <span className="truncate">{items.find(item => item.key === active && !item.hidden)?.label || title}</span>
            <ChevronDown size={16} className="shrink-0" />
          </button>
          <MobileBottomSheet title={title} note={subtitle} open={navOpen} onClose={() => setNavOpen(false)}>
            <nav className="px-4 pb-2" aria-label="工作分区">
              {items.filter(it => !it.hidden).map(({ key, label, groupLabel, icon: Icon }) => (
                <div key={key}>
                  {groupLabel && <p className="pt-2 text-[13px] text-token-secondary">{groupLabel}</p>}
                  <button type="button" aria-current={key === active ? 'page' : undefined}
                    className="flex min-h-11 w-full items-center gap-3 text-left text-[15px] text-token-primary aria-[current=page]:font-bold"
                    onClick={() => { setNavOpen(false); onSelect(key); }}>
                    <Icon size={18} aria-hidden />{label}
                  </button>
                </div>
              ))}
            </nav>
          </MobileBottomSheet>
        </header>
      ) : <aside className={`app-rail relative z-10 ${collapsed ? 'w-14' : 'w-52'} shrink-0 flex flex-col transition-[width] duration-150`}>
        <div className={`${collapsed ? 'px-2' : 'px-4'} pb-2 pt-4 shrink-0`}>
          {!collapsed && topSlot}
          <div className={`flex items-center ${collapsed ? 'justify-center' : 'justify-between gap-2'}`}>
            {!collapsed && (
              <div className="min-w-0">
                <div className="text-token-primary font-semibold truncate">{title}</div>
                {subtitle && <div className="text-[11px] text-token-muted mt-0.5 truncate">{subtitle}</div>}
              </div>
            )}
            <button
              onClick={toggleCollapsed}
              title={collapsed ? '展开导航' : '收起导航'}
              className="p-1.5 rounded hover-bg-soft text-token-secondary hover:text-token-primary shrink-0"
            >
              {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
            </button>
          </div>
        </div>
        <nav className="flex-1 min-h-0 overflow-y-auto p-2 flex flex-col gap-0.5" style={{ overscrollBehavior: 'contain' }}>
          {items
            .filter((it) => !it.hidden)
            .map((it) => {
              const Icon = it.icon;
              const isActive = it.key === active;
              return (
                <div key={it.key}>
                  {it.dividerBefore && (
                    (it.groupLabel && !collapsed) ? (
                      <div className="px-3 pt-3 pb-1 text-[11px] font-medium text-token-muted">{it.groupLabel}</div>
                    ) : (
                      <div className="my-1.5 mx-2 border-t border-token-subtle" />
                    )
                  )}
                  <button
                    onClick={() => onSelect(it.key)}
                    title={collapsed ? it.label : undefined}
                    aria-current={isActive ? 'page' : undefined}
                    data-active={isActive || undefined}
                    className={`side-nav-item w-full ${collapsed ? 'justify-center' : ''}`}
                  >
                    <Icon size={16} className="shrink-0" />
                    {!collapsed && <span className="truncate">{it.label}</span>}
                  </button>
                </div>
              );
            })}
        </nav>
      </aside>}

      {/* 主内容 */}
      <main className="flex-1 min-h-0 flex flex-col overflow-hidden max-md:min-w-0 max-md:pb-[env(safe-area-inset-bottom)]">{children}</main>

      {/* 全屏布局不经 AppShell，需自挂确认/提示弹窗宿主（systemDialog 才能在本页生效） */}
      <SystemDialogHost />
    </div>
  );
}

/** 区块容器：标题栏 + 可滚动内容（统一各 section 的页头与留白）。 */
export function SectionShell({
  title,
  desc,
  actions,
  count,
  children,
}: {
  title: string;
  desc?: string;
  actions?: ReactNode;
  /** 当前列表真实条数；传入后在标题后展示「（N）」 */
  count?: number;
  children: ReactNode;
}) {
  const displayTitle = count == null ? title : formatListSectionTitle(title, count);
  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="shrink-0 flex items-center justify-between gap-3 px-6 pb-1 pt-4 max-md:flex-wrap max-md:gap-1 max-md:px-3 max-md:pt-1 max-md:[&>*]:max-w-full">
        <div>
          <h2 className="text-base font-semibold text-token-primary">{displayTitle}</h2>
          {desc && <p className="text-xs text-token-muted mt-0.5">{desc}</p>}
        </div>
        {actions}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto p-6 max-md:p-3" style={{ overscrollBehavior: 'contain' }}>
        {children}
      </div>
    </div>
  );
}
