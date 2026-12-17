import { MobileToolShortcuts } from './MobileToolShortcuts';
import { useNavigate } from 'react-router-dom';
import type { ContextMenuItem } from '@/components/ui/ContextMenu';
import { MOBILE_CREATE } from '@/lib/mobileEntries';
import { AppGrid } from './AppIcon';
import { MobileBottomSheet } from './MobileBottomSheet';

export function MobileCreateSheet({ open, onClose, items, title }: {
  open: boolean;
  onClose: () => void;
  items?: ContextMenuItem[];
  title?: string;
}) {
  const navigate = useNavigate();
  return (
    <MobileBottomSheet variant="home" open={open} onClose={onClose} title={title ?? (items ? '知识库新增' : '新建')}>
      {items && <>
        <div className="grid grid-cols-2 gap-2">
          {items.map(item => (
            <button type="button" key={item.key} disabled={item.disabled}
              className="flex min-h-11 items-center gap-2 rounded-xl bg-token-card px-3 text-left text-[14px] active:opacity-60"
              onClick={() => { onClose(); item.onClick?.(); }}>
              <span className="shrink-0 text-token-secondary">{item.icon}</span>{item.label}
            </button>
          ))}
        </div>
        <h3>快捷创建</h3>
      </>}
      <AppGrid illustrated items={MOBILE_CREATE} onOpen={item => { onClose(); navigate(item.route); }} />
      <MobileToolShortcuts onClose={onClose} />
    </MobileBottomSheet>
  );
}
