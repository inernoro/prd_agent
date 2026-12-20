import { Plus, type LucideIcon } from 'lucide-react';

/**
 * 移动端浮动操作按钮（FAB）—— 承载页面主操作（新建/提交）。
 *
 * 固定在右下、底部 Tab 栏之上，让主操作一眼可见、单手可达，
 * 把次要操作让给「⋯」Sheet（chief-designer-usability 第三原则：主操作明显）。
 */
export interface MobileFabProps {
  onClick: () => void;
  icon?: LucideIcon;
  label?: string;
  tourId?: string;
  /** 渐变起止色 */
  accent?: { from: string; to: string };
}

export function MobileFab({ onClick, icon: Icon = Plus, label, tourId, accent }: MobileFabProps) {
  const from = accent?.from ?? 'var(--mobile-fab-from)';
  const to = accent?.to ?? 'var(--mobile-fab-to)';
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label ?? '新建'}
      data-tour-id={tourId}
      className="fixed flex items-center justify-center motion-safe:active:scale-[.97] active:opacity-80"
      style={{
        right: 18,
        bottom: 'calc(var(--mobile-tab-height, 60px) + env(safe-area-inset-bottom, 0px) + 16px)',
        height: 44,
        paddingLeft: label ? 14 : 0,
        paddingRight: label ? 14 : 0,
        width: label ? undefined : 44,
        gap: label ? 6 : 0,
        borderRadius: 'var(--radius-panel)',
        border: 'none',
        background: `linear-gradient(135deg, ${from}, ${to})`,
        boxShadow: accent ? `0 3px 9px -3px ${from}99` : '0 3px 9px -3px var(--mobile-fab-shadow)',
        color: accent ? '#fff' : 'var(--mobile-fab-text)',
        // 页面级主操作必须低于 Dialog/SitePreviewModal 的 z=100，避免弹窗打开后继续浮在内容上方。
        zIndex: 90,
        transition: 'transform 0.15s ease',
      }}
    >
      <Icon size={19} strokeWidth={2} />
      {label && <span style={{ fontSize: 14, fontWeight: 600 }}>{label}</span>}
    </button>
  );
}
