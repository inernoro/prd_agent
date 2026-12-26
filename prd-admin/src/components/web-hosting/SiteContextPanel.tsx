import { useRef, useState } from 'react';
import { Eye, Link2, MoreHorizontal, Plus, Share2, Trash2 } from 'lucide-react';

import type { HostedSite, ShareLinkItem } from '@/services/real/webPages';
import ContextMenu, { type ContextMenuItem } from '@/components/ui/ContextMenu';
import { SitePreview } from '@/components/SitePreview';
import { PdfThumbnail, isPdfSite } from '@/components/PdfThumbnail';
import { daysUntil, linksOfSite } from './siteConclusion';
import { isLinkActive } from './shareStatus';
import { fmtSize, relativeTime } from './siteFormat';
import { normalizeVisibility, VISIBILITY_ACCESS_HINT, visibilityLabelOf } from './shareVisibility';
import type { CardMoreAction } from './SiteCardActions';

/** 快过期：剩这么多天以内就列进「要处理」 */
const EXPIRING_DAYS = 3;

function siteViews(links: ShareLinkItem[], siteId: string) {
  return linksOfSite(links, siteId).reduce((sum, l) => sum + (l.viewCount ?? 0), 0);
}

/** 一条链接：名称、可见范围，次数、期限、密码；快过期的给「续期」，其余给「数据」 */
function LinkItem({ link, now, onRenew, onAnalytics }: {
  link: ShareLinkItem;
  now: number;
  onRenew: (link: ShareLinkItem) => void;
  onAnalytics: () => void;
}) {
  const days = daysUntil(link.expiresAt, now);
  const soon = days !== null && days <= EXPIRING_DAYS;
  const hasPassword = link.accessLevel === 'password' || Boolean(link.password);
  return (
    <div className="qr-item">
      <div className="qr-item__text">
        <b>
          {link.title || '未命名链接'} ·{' '}
          <span title={VISIBILITY_ACCESS_HINT[normalizeVisibility(link.visibility)]}>{visibilityLabelOf(link.visibility)}</span>
        </b>
        <span>
          {link.viewCount} 次 · <span className={soon ? 'is-warn' : undefined}>{days === null ? '永久' : `剩 ${days} 天`}</span> · {hasPassword ? '有密码' : '无密码'}
        </span>
      </div>
      <button type="button" onClick={() => (soon ? onRenew(link) : onAnalytics())}>{soon ? '续期' : '数据'}</button>
    </div>
  );
}

/**
 * 没选中时：要处理的、访问最多的、最近动过的。每一行点了就选中那个网页。
 */
export function SiteContextPanel({
  sites,
  links,
  onPick,
  onRenew,
}: {
  sites: HostedSite[];
  /** 当前用户的全部分享链接 */
  links: ShareLinkItem[];
  onPick: (site: HostedSite) => void;
  onRenew: (link: ShareLinkItem) => void;
}) {
  const now = Date.now();
  if (sites.length === 0) {
    return (
      <section className="qr-section">
        <h3 className="qr-section__title">还没有网页</h3>
      </section>
    );
  }

  const byId = new Map(sites.map((s) => [s.id, s]));
  const expiring = links
    .filter((l) => isLinkActive(l, now))
    .map((l) => ({ link: l, days: daysUntil(l.expiresAt, now), site: byId.get(l.siteId ?? l.siteIds?.[0] ?? '') }))
    .filter((x): x is { link: ShareLinkItem; days: number; site: HostedSite } => x.days !== null && x.days <= EXPIRING_DAYS && Boolean(x.site))
    .sort((a, b) => a.days - b.days)
    .slice(0, 4);

  const viewed = sites
    .map((s) => ({ site: s, views: siteViews(links, s.id) }))
    .filter((x) => x.views > 0)
    .sort((a, b) => b.views - a.views)
    .slice(0, 4);

  const recent = [...sites]
    .sort((a, b) => new Date(b.updatedAt || b.createdAt).getTime() - new Date(a.updatedAt || a.createdAt).getTime())
    .slice(0, 4);

  return (
    <>
      {expiring.length > 0 && (
        <section className="qr-section">
          <h3 className="qr-section__title">要处理<small>{expiring.length}</small></h3>
          {expiring.map(({ link, days, site }) => (
            <div key={link.id} className="qr-item">
              <div className="qr-item__text">
                <b>{site.title}</b>
                <span className="is-warn">链接 {days} 天后过期</span>
              </div>
              <button type="button" onClick={() => onRenew(link)}>续期</button>
            </div>
          ))}
        </section>
      )}

      {viewed.length > 0 && (
        <section className="qr-section">
          <h3 className="qr-section__title">访问最多</h3>
          {viewed.map(({ site, views }) => (
            <button key={site.id} type="button" className="qr-row" onClick={() => onPick(site)}>
              <span>{site.title}</span><small>{views} 次</small>
            </button>
          ))}
        </section>
      )}

      <section className="qr-section">
        <h3 className="qr-section__title">最近动过</h3>
        {recent.map((site) => (
          <button key={site.id} type="button" className="qr-row" onClick={() => onPick(site)}>
            <span>{site.title}</span><small>{relativeTime(site.updatedAt || site.createdAt, now)}</small>
          </button>
        ))}
      </section>
    </>
  );
}

/**
 * 选中一个网页时：它长什么样、对外的数字，分享与访客预览，其余操作收在「⋯」里，下面是它的链接。
 */
export function SiteSelectionPanel({
  site,
  links,
  visitorCount,
  pauseLivePreview,
  menuActions = [],
  onOpenSite,
  onGuestPreview,
  onManageShares,
  onCreateShare,
  onRenew,
  onAnalytics,
  onClearSelection,
}: {
  site: HostedSite;
  links: ShareLinkItem[];
  visitorCount?: number;
  pauseLivePreview?: boolean;
  /** 和卡片「更多」同一份操作 */
  menuActions?: CardMoreAction[];
  onOpenSite: (site: HostedSite) => void;
  onGuestPreview: (site: HostedSite) => void;
  onManageShares: (site: HostedSite) => void;
  /** 分享下拉要就地弹在按钮下方，所以回调带上那枚按钮当锚点 */
  onCreateShare: (site: HostedSite, anchor: HTMLElement) => void;
  onRenew?: (link: ShareLinkItem) => void;
  onAnalytics?: () => void;
  onClearSelection: () => void;
}) {
  const now = Date.now();
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const active = linksOfSite(links, site.id).filter((l) => isLinkActive(l, now));
  const views = active.reduce((sum, l) => sum + (l.viewCount ?? 0), 0);
  const hasLink = active.length > 0;
  const items: ContextMenuItem[] = menuActions.map((a) => ({
    key: a.label, label: a.label, icon: a.icon, danger: a.danger, disabled: a.disabled,
    onClick: () => { if (moreRef.current) a.onClick(moreRef.current); },
  }));

  return (
    <>
      <div className="qr-kicker">
        <span>选中的网页</span>
        <button type="button" onClick={onClearSelection}>取消选择</button>
      </div>
      <div className="site-thumb" style={{ aspectRatio: '16 / 10' }}>
        {pauseLivePreview && site.coverImageUrl ? (
          <img src={site.coverImageUrl} alt="" className="h-full w-full object-cover" />
        ) : isPdfSite(site) ? (
          <PdfThumbnail sizeBytes={site.files.find((f) => f.path?.toLowerCase().endsWith('.pdf'))?.size ?? site.totalSize} className="h-full w-full" />
        ) : (
          <SitePreview site={site} url={site.siteUrl} className="h-full w-full" paused={pauseLivePreview} decorative />
        )}
        <button type="button" aria-label={`打开网页「${site.title}」`} title={`打开网页「${site.title}」`}
          className="absolute inset-0 z-30 cursor-pointer rounded-[inherit] hover:bg-black/5 focus-visible:outline focus-visible:-outline-offset-2"
          onClick={() => onOpenSite(site)} />
      </div>
      <div>
        <h2>
          <button type="button" className="qr-title cursor-pointer text-left hover:underline focus-visible:underline"
            title={site.title} onClick={() => onOpenSite(site)}>{site.title}</button>
        </h2>
        <p className="qr-meta" style={{ marginTop: 2 }}>{fmtSize(site.totalSize)} · 更新于 {relativeTime(site.updatedAt, now)}</p>
      </div>

      <div className="qr-stats">
        <div><b>{active.length}</b>链接</div>
        <div><b>{views}</b>访问</div>
        <div><b>{typeof visitorCount === 'number' ? visitorCount : '—'}</b>访客</div>
      </div>

      <div className="qr-actions">
        <button type="button" className="qr-primary" onClick={(e) => onCreateShare(site, e.currentTarget)}>
          {hasLink ? <Share2 size={14} /> : <Plus size={14} />}{hasLink ? '再建一条链接' : '创建分享链接'}
        </button>
        <button
          type="button"
          className="qr-square"
          data-tour-id="webpages-guest-preview"
          onClick={() => onGuestPreview(site)}
          title={`以访客身份打开「${site.title}」`}
          aria-label="以访客身份预览"
        >
          <Eye size={15} />
        </button>
        {items.length > 0 && (
          <button
            ref={moreRef}
            type="button"
            className="qr-square"
            aria-label="更多操作"
            title="更多操作"
            aria-haspopup="menu"
            aria-expanded={!!menuAt}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenuAt((cur) => (cur ? null : { x: r.right - 208, y: r.bottom + 4 }));
            }}
          >
            <MoreHorizontal size={16} />
          </button>
        )}
      </div>
      {menuAt && (
        <ContextMenu items={items} x={menuAt.x} y={menuAt.y} anchorRef={moreRef} minWidth={208} label="网页操作" onClose={() => setMenuAt(null)} />
      )}

      {hasLink && (
        <section className="qr-section">
          <h3 className="qr-section__title">
            链接
            <button type="button" onClick={() => onManageShares(site)}>管理</button>
          </h3>
          {active.map((l) => (
            <LinkItem key={l.id} link={l} now={now} onRenew={onRenew ?? (() => onManageShares(site))} onAnalytics={onAnalytics ?? (() => onManageShares(site))} />
          ))}
        </section>
      )}
    </>
  );
}

/**
 * 选中多个网页时：数量，以及能一次对它们做的事（分享成合集、互相关联、移入分组、删除）。
 */
export function SiteBatchPanel({
  count,
  canShare,
  canDelete,
  groupPicker,
  onBatchShare,
  onBatchRelate,
  onBatchDelete,
  onClearSelection,
}: {
  count: number;
  canShare: boolean;
  canDelete: boolean;
  /** 团队空间的「移入分组」选择器（页面传入，个人空间为 null——那边还没有批量移动文件夹的接口） */
  groupPicker?: React.ReactNode;
  onBatchShare: () => void;
  /** 把选中的网页并进同一组关联文档 */
  onBatchRelate?: () => void;
  onBatchDelete: () => void;
  onClearSelection: () => void;
}) {
  return (
    <>
      <div className="qr-kicker">
        <span>已选</span>
        <button type="button" onClick={onClearSelection}>取消选择</button>
      </div>
      <div className="qr-big">{count}<small>个网页</small></div>
      {canShare && (
        <button type="button" onClick={onBatchShare} className="qr-primary" style={{ flex: 'none' }}>
          <Share2 size={14} /> 分享成一个合集
        </button>
      )}
      {onBatchRelate && (
        <button type="button" onClick={onBatchRelate} className="qr-ghost" title="把选中的网页互相关联，打开任何一个都能看到其余几个">
          <Link2 size={14} /> 关联这 {count} 个
        </button>
      )}
      {groupPicker}
      {canDelete && (
        <button type="button" onClick={onBatchDelete} className="qr-danger">
          <Trash2 size={14} /> 删除
        </button>
      )}
    </>
  );
}
