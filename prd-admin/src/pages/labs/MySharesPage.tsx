import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, MoreHorizontal } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { EmptyState, ListRow } from '@/components/design/ListPage';
import { PageHeader } from '@/components/design/PageHeader';
import { SegmentPills } from '@/components/design/SegmentPills';
import ContextMenu, { type ContextMenuItem } from '@/components/ui/ContextMenu';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { listMyShares } from '@/services';
import type { MyShareItem } from '@/services';
import { toast } from '@/lib/toast';

/** 我的分享：网页、周报、知识库、工作流、技能里发出去的链接都在这一张表里。 */

const TYPE_LABEL: Record<string, string> = {
  web_page: '网页',
  report: '周报',
  document_store: '知识库',
  workflow: '工作流',
  marketplace_skill: '技能',
};
const typeLabel = (type: string) => TYPE_LABEL[type] ?? '其他';

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric' });
}

/** 现在还打得开吗；能打开就返回 null，不占地方 */
function closedReason(share: MyShareItem): string | null {
  if (share.isRevoked) return '已撤销';
  if (share.expiresAt && new Date(share.expiresAt).getTime() < Date.now()) return '已过期';
  if (!share.viewable) return '暂时打不开';
  return null;
}

export default function MySharesPage() {
  const [items, setItems] = useState<MyShareItem[]>([]);
  const [byType, setByType] = useState<Array<{ targetType: string; count: number }>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [showRevoked, setShowRevoked] = useState(true);
  // 快速切换分类时丢掉旧请求的回包
  const fetchIdRef = useRef(0);

  const load = useCallback(async () => {
    const fetchId = ++fetchIdRef.current;
    setLoading(true);
    setError(null);
    const res = await listMyShares({ targetType: filter || undefined, includeRevoked: showRevoked });
    if (fetchId !== fetchIdRef.current) return;
    if (res.success && res.data) {
      setItems(res.data.items);
      setByType(res.data.byType);
    } else {
      setError(res.error?.message || '网络不通，稍后再试');
    }
    setLoading(false);
  }, [filter, showRevoked]);

  useEffect(() => { void load(); }, [load]);

  const total = byType.reduce((sum, type) => sum + type.count, 0);

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="我的分享"
        actions={(
          <label className="flex cursor-pointer items-center gap-2 text-[13px] text-token-secondary max-md:min-h-11 max-md:pl-4">
            <input type="checkbox" checked={showRevoked} onChange={event => setShowRevoked(event.target.checked)} />
            包括已撤销的
          </label>
        )}
      />
      {byType.length > 1 && (
        <SegmentPills
          ariaLabel="分享的来源"
          className="self-start"
          value={filter}
          onChange={setFilter}
          options={[
            { value: '', label: '全部', badge: total },
            ...byType.map(type => ({ value: type.targetType, label: typeLabel(type.targetType), badge: type.count })),
          ]}
        />
      )}
      <div className="min-h-0 flex-1 overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
        {loading ? <MapSectionLoader text="正在找你发出去的链接" />
          : error ? <EmptyState title="没能读到你的分享" description={error} action={<Button size="sm" onClick={() => void load()}>再试一次</Button>} />
            : items.length === 0 ? <EmptyState title="还没有分享" description="在网页、知识库、周报或工作流里点「分享」，链接就会出现在这里" />
              : items.map(share => <ShareRow key={`${share.targetType}-${share.token}`} share={share} />)}
      </div>
    </div>
  );
}

function ShareRow({ share }: { share: MyShareItem }) {
  const [copied, setCopied] = useState(false);
  const [menuAt, setMenuAt] = useState<DOMRect | null>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const origin = window.location.origin;
  const url = origin + share.primaryPath;
  const closed = closedReason(share);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('没能复制', `手动复制这个链接：${text}`);
    }
  };

  // 数字短链和统一长链都靠同一条短链记录；没有登记（shortSeq 为 0）时两种都打不开，不给
  const otherLinks: ContextMenuItem[] = share.shortSeq > 0
    ? [
        { key: 'short', label: '复制数字短链', hint: `/s/${share.shortSeq}`, icon: <Copy size={14} />, onClick: () => void copy(`${origin}/s/${share.shortSeq}`) },
        { key: 'unified', label: '复制不带分类的长链', icon: <Copy size={14} />, onClick: () => void copy(`${origin}/s/${share.token}`) },
      ]
    : [];
  const iconButton = 'mobile-tap-target inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-token-muted hover-bg-soft hover-text-primary';

  return (
    <>
      <ListRow
        title={<span className={closed ? 'text-token-muted' : undefined} title={share.title}>{share.title || '未命名'}</span>}
        meta={[
          typeLabel(share.targetType),
          closed,
          share.accessLevel === 'password' && '要密码',
          share.accessLevel === 'team-member' && '只限团队',
          `${share.viewCount.toLocaleString()} 次访问`,
          `${formatDate(share.createdAt)} 分享`,
          !closed && share.expiresAt && `${formatDate(share.expiresAt)} 到期`,
        ]}
        trailing={closed ? undefined : (
          <>
            <Button size="sm" onClick={() => void copy(url)}>{copied ? <Check size={13} /> : <Copy size={13} />}{copied ? '已复制' : '复制链接'}</Button>
            <button type="button" className={iconButton} aria-label={`打开${share.title}`} title="打开" onClick={() => window.open(url, '_blank', 'noopener')}><ExternalLink size={15} /></button>
            {otherLinks.length > 0 && (
              <button ref={moreRef} type="button" className={iconButton} aria-label={`${share.title}的其他链接`} title="其他链接"
                onClick={() => setMenuAt(menuAt ? null : moreRef.current!.getBoundingClientRect())}><MoreHorizontal size={15} /></button>
            )}
          </>
        )}
      />
      {menuAt && <ContextMenu items={otherLinks} x={menuAt.left} y={menuAt.bottom + 6} anchorRef={moreRef} onClose={() => setMenuAt(null)} label="其他链接" minWidth={220} />}
    </>
  );
}
