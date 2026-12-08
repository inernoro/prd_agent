import { useEffect, useState, type MouseEvent } from 'react';
import { Heart } from 'lucide-react';
import type { MarketplaceSkill } from '@/lib/marketplaceTypes';
import { favoriteMarketplaceSkill, unfavoriteMarketplaceSkill } from '@/services';

/** 收藏按钮。没收藏时和其他次要操作一起藏着，收藏过的一直亮着。 */
export function SkillFavorite({ item, onChange }: { item: MarketplaceSkill; onChange?: (item: MarketplaceSkill) => void }) {
  const { isFavoritedByCurrentUser: serverFavorited, favoriteCount: serverCount } = item;
  const [confirmed, setConfirmed] = useState({ favorited: serverFavorited, count: serverCount });
  const [pendingTarget, setPendingTarget] = useState<boolean | null>(null);
  const pending = pendingTarget !== null;
  const favorited = pendingTarget ?? confirmed.favorited;
  // 在最新服务端快照上投影当前意图；刷新和失败回滚都不再叠加增减量。
  const count = Math.max(0, confirmed.count + Number(favorited) - Number(confirmed.favorited));

  useEffect(() => {
    setConfirmed(previous => previous.favorited === serverFavorited && previous.count === serverCount
      ? previous : { favorited: serverFavorited, count: serverCount });
  }, [item.id, serverFavorited, serverCount]);

  const toggle = async (e: MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (pending) return;
    const next = !favorited;
    setPendingTarget(next);
    try {
      const res = next
        ? await favoriteMarketplaceSkill({ id: item.id })
        : await unfavoriteMarketplaceSkill({ id: item.id });
      if (res.success && res.data?.item) {
        // 官方虚拟行等后端 no-op 场景：以服务端返回的实际状态为准
        setConfirmed({ favorited: res.data.item.isFavoritedByCurrentUser, count: res.data.item.favoriteCount });
        onChange?.(res.data.item);
      }
    } catch {
      // 失败时撤掉意图，保留期间收到的最新服务端计数。
    } finally {
      setPendingTarget(null);
    }
  };

  return (
    <button
      type="button"
      onClick={toggle}
      disabled={pending}
      title={favorited ? '取消收藏' : '收藏'}
      className="mkt-tile-action mkt-tile-favorite"
      data-quiet={favorited ? undefined : true}
      data-active={favorited ? 'true' : 'false'}
    >
      <Heart size={14} fill={favorited ? 'currentColor' : 'none'} />
      {count > 0 && <span>{count}</span>}
    </button>
  );
}
