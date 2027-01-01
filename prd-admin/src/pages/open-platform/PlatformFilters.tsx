import { useState, type ReactNode } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { useIsMobile } from '@/hooks/useBreakpoint';

/** 手机把次要条件放在同一个面板，入口显示已选条件数；桌面保持并排。 */
export function PlatformFilters({ title, active, children }: {
  title: string;
  active: number;
  children: ReactNode;
}) {
  const mobile = useIsMobile();
  const [open, setOpen] = useState(false);
  if (!mobile) return <>{children}</>;
  return (
    <>
      <button type="button" aria-label={title} aria-expanded={open}
        className="flex shrink-0 items-center gap-1 min-h-11 text-sm font-semibold text-token-primary"
        onClick={() => setOpen(true)}>
        <SlidersHorizontal size={16} aria-hidden /> 筛选{active > 0 && ` (${active})`}
      </button>
      <MobileBottomSheet title={title} open={open} onClose={() => setOpen(false)}>
        <div className="op-filter-sheet grid gap-3 px-5 pb-4">
          {children}
          <button type="button" className="min-h-11 text-sm font-semibold text-token-primary" onClick={() => setOpen(false)}>
            查看结果
          </button>
        </div>
      </MobileBottomSheet>
    </>
  );
}
