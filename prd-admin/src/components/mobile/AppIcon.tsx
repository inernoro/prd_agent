import type { LucideIcon } from 'lucide-react';
import type { MobileEntry } from '@/lib/mobileEntries';

/**
 * 全站只有这一种带底的图标（手机应用图标、知识库卡片）：同一块浅底，图形自己带颜色，里面再淡淡填一层。
 * 不用渐变底配白线，也不给每个图标换一种底色。样子在 tokens.css 的 app-icon 那几行里改。
 */
export function AppIcon({ Icon, hue, size = 58, inCard = false }: {
  Icon: LucideIcon;
  hue: number;
  size?: number;
  /** 已经放在浅底卡片里时，底用再深一档的，不然和卡片融成一片 */
  inCard?: boolean;
}) {
  return (
    <span aria-hidden className="grid shrink-0 place-items-center"
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.27), background: inCard ? 'var(--bg-secondary)' : 'var(--app-icon-bg)', color: `hsl(${hue} 62% var(--app-icon-ink))` }}>
      <Icon size={Math.round(size * 0.5)} strokeWidth={1.9} fill="currentColor" fillOpacity={0.2} />
    </span>
  );
}

/** 四个一行的入口：图标加短名，整格都能点。 */
export function AppGrid({ items, onOpen }: { items: MobileEntry[]; onOpen: (item: MobileEntry) => void }) {
  return (
    <div className="grid grid-cols-4 gap-x-2 gap-y-4">
      {items.map((item) => (
        <button key={item.key} type="button" data-mobile-entry={item.key} onClick={() => onOpen(item)}
          className="flex min-w-0 flex-col items-center gap-1.5 active:opacity-60">
          <AppIcon Icon={item.Icon} hue={item.hue} />
          <span className="max-w-full truncate text-[13px] text-token-primary">{item.title}</span>
        </button>
      ))}
    </div>
  );
}
