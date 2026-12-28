import { Check, type LucideIcon } from 'lucide-react';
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

const art: Record<string, string> = {
  'document-store': 'knowledge', 'report-agent': 'report', 'visual-agent': 'image',
  'defect-agent': 'defect', 'literary-agent': 'writing', marketplace: 'market',
  'daily-post': 'news', bookshelf: 'library', changelog: 'updates', 'my-assets': 'files',
  'web-pages': 'slides', 'quick-creation-agent': 'creation', quick: 'creation', record: 'record', doc: 'knowledge', image: 'image',
  article: 'writing', defect: 'defect', 'daily-log': 'report', web: 'slides',
};
const illustrations = import.meta.glob<string>('../../assets/shanye/*.svg', { eager: true, query: '?url', import: 'default' });

export function HomeIcon({ entryKey, size }: { entryKey: string; size?: number }) {
  const src = illustrations[`../../assets/shanye/${art[entryKey] ?? 'files'}.svg`];
  return <span className="mh-icon" aria-hidden style={{ width: size, height: size }}><img alt="" draggable={false} src={src} /></span>;
}

/** 四个一行的入口：图标加短名，整格都能点。 */
export function AppGrid({ items, onOpen, illustrated, selected, unread }: {
  items: MobileEntry[];
  onOpen: (item: MobileEntry) => void;
  illustrated?: boolean;
  selected?: string[];
  unread?: number;
}) {
  return (
    <div className={illustrated ? 'mh-grid' : 'grid grid-cols-4 gap-x-2 gap-y-4'}>
      {items.map((item) => {
        const checked = selected?.includes(item.key);
        return (
          <button key={item.key} type="button" data-mobile-entry={item.key} onClick={() => onOpen(item)} aria-pressed={checked}
            className={illustrated ? 'mh-app' : 'flex min-w-0 flex-col items-center gap-1.5 active:opacity-60'}>
            {illustrated ? <HomeIcon entryKey={item.key} /> : <AppIcon Icon={item.Icon} hue={item.hue} />}
            <span className={illustrated ? 'max-w-full truncate' : 'max-w-full truncate text-[13px] text-token-primary'}>{item.title}</span>
            {selected && <span className="mh-check">{checked && <Check size={15} aria-hidden />}</span>}
            {!selected && item.key === 'changelog' && !!unread && <span className="mh-badge" aria-label={`${unread} 条新内容`}>{unread > 99 ? '99+' : unread}</span>}
          </button>
        );
      })}
    </div>
  );
}
