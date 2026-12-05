import { Eye, Link2, Plus, Share2, Trash2 } from 'lucide-react';

import type { HostedSite, ShareLinkItem } from '@/services/real/webPages';
import { SitePreview } from '@/components/SitePreview';
import { PdfThumbnail, isPdfSite } from '@/components/PdfThumbnail';
import { buildSiteConclusion, daysUntil, linksOfSite } from './siteConclusion';
import { isLinkActive } from './shareStatus';
import { fmtSize, relativeTime } from './siteFormat';
import type { PulseItem } from './weeklyPulse';
import { normalizeVisibility, VISIBILITY_ACCESS_HINT, visibilityLabelOf } from './shareVisibility';

const PULSE_DOT: Record<PulseItem['tone'], string> = {
  success: 'var(--accent-fg-success)',
  violet: 'var(--accent-fg-violet)',
  warn: 'var(--accent-fg-warning)',
};

/** 分节小标题 */
function Eyebrow({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="text-[14px] font-semibold text-token-primary">{children}</h2>
  );
}

function PulseList({ items }: { items: PulseItem[] }) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col" style={{ gap: 6 }}>
      <Eyebrow>本周分享动态</Eyebrow>
      <div>
        {items.map((p) => (
          <div key={p.key} className="flex items-baseline" style={{ gap: 7, fontSize: 12, lineHeight: '20px', color: 'var(--text-secondary)' }}>
            <span aria-hidden style={{ color: PULSE_DOT[p.tone] }}>·</span>
            <span>{p.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** 和正文同一个面：不画底色和竖线，靠留白分开 */
const RAIL_STYLE: React.CSSProperties = {
  width: 296,
  padding: '4px 20px 24px 8px',
  overscrollBehavior: 'contain',
};

/** 右栏三态共用的外壳（宽度与内边距都在这里，不各写一份） */
function RailShell({ gap = 14, children }: { gap?: number; children: React.ReactNode }) {
  return (
    <aside className="hidden shrink-0 flex-col overflow-y-auto xl:flex" style={{ ...RAIL_STYLE, gap }}>
      {children}
    </aside>
  );
}

/** 三态都在底部收口的「取消选择」 */
function ClearSelectionButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="surface-choice surface-segment h-[34px]"
    >
      取消选择
    </button>
  );
}

/**
 * 选中恰好一个站点时的右栏（设计稿屏 1 的 `oneSelected` 态）。
 *
 * 这一态回答的不是「这个站点怎么样」（那是 noSelection 态的事），而是
 * 「我选中它，现在要拿它做什么」—— 所以主操作是以访客身份看一眼，其次是管理它的分享。
 */
export function SiteSelectionPanel({
  site,
  links,
  visitorCount,
  onGuestPreview,
  onManageShares,
  onCreateShare,
  onClearSelection,
}: {
  site: HostedSite;
  links: ShareLinkItem[];
  visitorCount?: number;
  onGuestPreview: (site: HostedSite) => void;
  onManageShares: (site: HostedSite) => void;
  /** 分享下拉要就地弹在按钮下方，所以回调带上那枚按钮当锚点 */
  onCreateShare: (site: HostedSite, anchor: HTMLElement) => void;
  onClearSelection: () => void;
}) {
  const siteLinks = linksOfSite(links, site.id);
  const active = siteLinks.filter((l) => isLinkActive(l));
  const views = active.reduce((sum, l) => sum + (l.viewCount ?? 0), 0);
  // 没有任何有效链接时，「以访客身份预览这条链接」指着一条不存在的链接，
  // 「管理分享」也没东西可管 —— 这一屏对用户就是空转。这种时候该做的事只有一件：先建一条。
  const hasLink = active.length > 0;

  return (
    <RailShell gap={11}>
      <p className="text-[12px] text-token-muted">选中的站点</p>
      <h2 className="text-[16px] font-semibold leading-6 text-token-primary">{site.title}</h2>

      {hasLink ? (
        <>
          <button
            type="button"
            onClick={() => onGuestPreview(site)}
            className="inline-flex items-center justify-center gap-2"
            style={{
              height: 38,
              fontSize: 13,
              fontWeight: 600,
              borderRadius: 'var(--radius-control)',
              background: 'var(--accent-primary)',
              color: 'var(--accent-on-primary)',
            }}
          >
            <Eye size={14} /> 以访客身份预览这条链接
          </button>
          {/* 设计稿这句写的是「可切换未登录 / 已登录 / 密码未输入三种身份」——身份切换器还没做，
              照抄会承诺一个点不出来的能力，所以先写它真正做的事（no-rootless-tree）。 */}
          <div style={{ fontSize: 11.5, lineHeight: 1.6, color: 'var(--text-muted)' }}>
            用它真实的访客链接打开，看到的和访客一样。
          </div>

          <button
            type="button"
            onClick={() => onManageShares(site)}
            className="toolbar-fill inline-flex h-[34px] cursor-pointer items-center justify-center text-[13px] text-token-primary"
          >
            管理分享
          </button>

          <div className="text-[12px] leading-5 text-token-muted">
            这条站点的链接：{active.length} 条有效
            <br />
            累计 {views} 次访问{typeof visitorCount === 'number' ? ` · ${visitorCount} 位访客` : ''}
          </div>
        </>
      ) : (
        <>
          <button
            type="button"
            onClick={(e) => onCreateShare(site, e.currentTarget)}
            className="inline-flex items-center justify-center gap-2"
            style={{
              height: 38,
              fontSize: 13,
              fontWeight: 600,
              borderRadius: 'var(--radius-control)',
              background: 'var(--accent-primary)',
              color: 'var(--accent-on-primary)',
            }}
          >
            <Plus size={14} /> 创建分享链接
          </button>
          <div style={{ fontSize: 11.5, lineHeight: 1.6, color: 'var(--text-muted)' }}>
            它现在只有你自己能打开。建一条链接，才能把它发给别人，也才会开始有访问数据。
          </div>

          <button
            type="button"
            onClick={() => onGuestPreview(site)}
            className="toolbar-fill inline-flex h-[34px] cursor-pointer items-center justify-center gap-2 text-[13px] text-token-primary"
          >
            <Eye size={13} /> 先自己看一眼
          </button>

          <div className="text-[12px] leading-5 text-token-muted">
            这条站点的链接：还没有
            <br />
            建一条之后，这里会显示访问次数与访客数
          </div>
        </>
      )}

      <div className="flex-1" />
      <ClearSelectionButton onClick={onClearSelection} />
    </RailShell>
  );
}

/**
 * 选中多个站点时的右栏（设计稿屏 1 的 `manySelected` 态）。
 *
 * 批量操作原本摆在列表上方的一条横条里；设计稿把它收进右栏，
 * 因为「选中了什么、能对它们做什么」是同一件事的两半，不该分在屏幕两处。
 */
export function SiteBatchPanel({
  count,
  canShare,
  canDelete,
  groupPicker,
  onBatchShare,
  onBatchDelete,
  onClearSelection,
}: {
  count: number;
  canShare: boolean;
  canDelete: boolean;
  /** 团队空间的「移入分组」选择器（页面传入，个人空间为 null——那边还没有批量移动文件夹的接口） */
  groupPicker?: React.ReactNode;
  onBatchShare: () => void;
  onBatchDelete: () => void;
  onClearSelection: () => void;
}) {
  return (
    <RailShell gap={10}>
      <p className="text-[12px] text-token-muted">批量操作</p>
      <div style={{
        fontSize: 30,
        fontWeight: 600,
        lineHeight: 1,
        color: 'var(--text-primary)',
      }}>
        {count}
        <span style={{ marginLeft: 6, fontFamily: 'var(--font-body)', fontSize: 13, letterSpacing: 0, color: 'var(--text-muted)' }}>
          个站点已选
        </span>
      </div>

      {canShare && (
        <button
          type="button"
          onClick={onBatchShare}
          className="inline-flex items-center justify-center gap-2"
          style={{
            height: 38,
            fontSize: 13,
            fontWeight: 600,
            borderRadius: 'var(--radius-control)',
            background: 'var(--accent-primary)',
            color: 'var(--accent-on-primary)',
          }}
        >
          <Share2 size={14} /> 分享成一个合集
        </button>
      )}

      {groupPicker}

      {canDelete && (
        <button
          type="button"
          onClick={onBatchDelete}
          className="inline-flex items-center justify-center gap-2"
          style={{
            height: 36,
            fontSize: 13,
            borderRadius: 'var(--radius-control)',
            background: 'var(--semantic-danger-soft)',
            color: 'var(--accent-fg-danger)',
          }}
        >
          <Trash2 size={14} /> 删除（危险 · 需二次确认）
        </button>
      )}

      <div className="flex-1" />
      <ClearSelectionButton onClick={onClearSelection} />
    </RailShell>
  );
}

/**
 * 右栏「站点上下文」—— 主控台里回答「这个站点现在对外是什么样」的那一块（设计稿屏 1·右栏）。
 *
 * 自上而下：缩略图 → 标题与更新时间 → 一句结论 → 分享与访客预览 → 链接清单 → 本周分享动态。
 *
 * 第一行永远是一句挂着可点数字的判断，不是一排让人自己算的指标（conclusion-before-numbers）。
 * 「以访客身份预览」只在这一处：它作用于这里显示的这个站点，放在页头上时看不出说的是哪一个。
 */
export function SiteContextPanel({
  site,
  pauseLivePreview,
  links,
  visitorCount,
  pulse,
  onCreateShare,
  onManageShares,
  onAnalytics,
  onRenew,
  onGuestPreview,
}: {
  site: HostedSite | null;
  pauseLivePreview?: boolean;
  /** 当前用户的全部分享链接；面板内部按站点筛 */
  links: ShareLinkItem[];
  /** 该站点的去重访客数（列表接口的 visitors 映射）；拿不到就不写「N 位访客」那半句 */
  visitorCount?: number;
  /** 本周分享动态（页面按真实数据算好传进来） */
  pulse: PulseItem[];
  /** 分享下拉要就地弹在按钮下方，所以回调带上那枚按钮当锚点 */
  onCreateShare: (site: HostedSite, anchor: HTMLElement) => void;
  onManageShares: (site: HostedSite) => void;
  onAnalytics: () => void;
  onRenew: (link: ShareLinkItem) => void;
  onGuestPreview: (site: HostedSite) => void;
}) {
  if (!site) {
    return (
      <RailShell>
        <Eyebrow>还没有网页</Eyebrow>
        <p style={{ fontSize: 12, lineHeight: 1.7, color: 'var(--text-secondary)' }}>
          上传或生成第一个网页后，这里会说明它对外的样子：还有几条链接有效、快过期了没、有没有人在看。
        </p>
        <PulseList items={pulse} />
      </RailShell>
    );
  }

  const siteLinks = linksOfSite(links, site.id);
  const now = Date.now();
  const conclusion = buildSiteConclusion(siteLinks, now, visitorCount);
  const activeLinks = siteLinks.filter((l) => isLinkActive(l, now));

  return (
    <RailShell>
      <p className="text-[12px] text-token-muted">最近动过</p>
      <div className="site-thumb" style={{ aspectRatio: '16 / 10' }}>
          {pauseLivePreview && site.coverImageUrl ? (
            <img src={site.coverImageUrl} alt="" className="h-full w-full object-cover" />
          ) : isPdfSite(site) ? (
            <PdfThumbnail
              sizeBytes={site.files.find((f) => f.path?.toLowerCase().endsWith('.pdf'))?.size ?? site.totalSize}
              className="h-full w-full"
            />
          ) : (
            <SitePreview site={site} url={site.siteUrl} className="h-full w-full" paused={pauseLivePreview} />
          )}
      </div>
      <div>
        <h2 className="line-clamp-2 text-[16px] font-semibold leading-6 text-token-primary">{site.title}</h2>
        <p className="text-[12px] tabular-nums text-token-muted">{fmtSize(site.totalSize)} · 更新于 {relativeTime(site.updatedAt, now)}</p>
      </div>

      {/* 结论先行：一句挂着可点数字的判断，直接坐在栏上，不再套提示框 */}
      <div className="text-[13px] leading-6 text-token-secondary">
        {conclusion.segments.map((seg, i) => {
          if (!seg.drillTo) return <span key={i}>{seg.text}</span>;
          const numeric = seg.numeric === true;
          return (
            <button
              key={i}
              type="button"
              onClick={() => (seg.drillTo === 'analytics' ? onAnalytics() : onManageShares(site))}
              className="underline decoration-dotted underline-offset-2"
              style={numeric
                ? {
                    fontSize: 16,
                    fontWeight: 600,
                    color: 'var(--text-primary)',
                  }
                : { color: 'var(--accent-fg-warning)' }}
            >
              {seg.text}
            </button>
          );
        })}
      </div>

      <div className="flex gap-2">
        <button
          type="button"
          onClick={(e) => onCreateShare(site, e.currentTarget)}
          className="toolbar-fill inline-flex h-[34px] flex-1 cursor-pointer items-center justify-center gap-1.5 text-[13px] text-token-primary"
        >
          <Share2 size={14} aria-hidden />{conclusion.empty ? '创建分享链接' : '再建一条链接'}
        </button>
        <button
          type="button"
          data-tour-id="webpages-guest-preview"
          onClick={() => onGuestPreview(site)}
          title={`以访客身份打开「${site.title}」`}
          aria-label="以访客身份预览"
          className="toolbar-fill inline-flex h-[34px] w-[34px] shrink-0 cursor-pointer items-center justify-center text-token-secondary"
        >
          <Eye size={15} aria-hidden />
        </button>
      </div>

      {activeLinks.length > 0 && (
        <div className="flex flex-col" style={{ gap: 6 }}>
          <Eyebrow>这条站点的链接</Eyebrow>
          {activeLinks.map((l) => {
            const days = daysUntil(l.expiresAt, now);
            const hasPassword = l.accessLevel === 'password' || Boolean(l.password);
            const expiringSoon = days !== null && days <= 3;
            return (
              <div
                key={l.id}
                className="flex items-center"
                style={{
                  gap: 8,
                  padding: '8px 10px',
                  background: 'var(--bg-secondary)',
                  borderRadius: 'var(--radius-control)',
                }}
              >
                <Link2 size={13} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
                <div className="min-w-0 flex-1">
                  <div className="truncate" style={{ fontSize: 12, color: 'var(--text-primary)' }}>
                    {(l.title || '未命名链接')} ·{' '}
                    <span title={VISIBILITY_ACCESS_HINT[normalizeVisibility(l.visibility)]}>
                      {visibilityLabelOf(l.visibility)}
                    </span>
                  </div>
                  <div className="text-[11px] tabular-nums text-token-muted">
                    {l.viewCount} 次 · {days === null ? '永久' : `剩 ${days} 天`} · {hasPassword ? '有密码' : '无密码'}
                  </div>
                </div>
                {/* 快过期的那条给「续期」，其余给「数据」——同一个位置按当下最该做的事换动作 */}
                <button
                  type="button"
                  onClick={() => (expiringSoon ? onRenew(l) : onAnalytics())}
                  className="shrink-0"
                  style={{ fontSize: 11, color: expiringSoon ? 'var(--accent-fg-warning)' : 'var(--text-muted)' }}
                  title={expiringSoon ? `「${l.title || '未命名链接'}」${days} 天后过期，点这里续期` : '看这条链接的访问数据'}
                >
                  {expiringSoon ? '续期' : '数据'}
                </button>
              </div>
            );
          })}
        </div>
      )}

      <PulseList items={pulse} />
    </RailShell>
  );
}
