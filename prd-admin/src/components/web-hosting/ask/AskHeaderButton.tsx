import { useState } from 'react';
import { MessageCircleQuestion } from 'lucide-react';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { getSiteAskConfig, updateSiteAskConfig } from '@/services/real/webPages';

/** 视频、图片页没有可读的正文，后端不给提问（AskAccessPolicy.UnsupportedReason），入口也不出现 */
export function siteSupportsAsk(wrappedAssetType?: string | null) {
  return wrappedAssetType !== 'video' && wrappedAssetType !== 'image';
}

/** 作者一键开启提问：沿用站点原有的匿名与每日上限，只把开关打开 */
export async function enableSiteAsk(siteId: string): Promise<string | null> {
  const current = await getSiteAskConfig(siteId);
  if (!current.success) return current.error?.message || '读取提问设置失败，请重试';
  if (current.data.supported === false) return current.data.unsupportedReason || '这个网页暂不支持提问';
  const saved = await updateSiteAskConfig(siteId, {
    enabled: true, allowAnonymous: current.data.allowAnonymous, dailyLimit: current.data.dailyLimit,
  });
  return saved.success ? null : saved.error?.message || '开启提问失败，请重试';
}

/**
 * 页头右上角的「提问」。网页详情（预览弹窗）与分享页共用，不再浮在右下角挡住网页。
 * - 已开启：强调色，点一下展开或收起右侧提问面板；
 * - 未开启、当前人是作者：灰色，点一下开启并直接展开；
 * - 未开启、访客：灰色且不可点。
 */
export function AskHeaderButton({ on, active, canEnable, disabled, onOpen, onEnable, menu }: {
  menu?: boolean;
  on: boolean;
  active: boolean;
  canEnable: boolean;
  disabled?: boolean;
  onOpen: () => void;
  onEnable: () => Promise<string | null>;
}) {
  const [enabling, setEnabling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = on ? (active ? '收起提问' : '向这个网页提问')
    : canEnable ? '提问未开启，点一下开启' : '作者未开启提问';
  return <span className="review-ask-wrap">
    <button type="button" role={menu ? 'menuitem' : undefined} data-menu-keep-open={menu ? '' : undefined}
      className="share-topbar-btn review-ask-trigger" data-off={on ? undefined : ''}
      aria-pressed={on ? active : undefined} aria-label={on ? '提问' : canEnable ? '开启提问' : '提问未开启'} title={error ?? title}
      disabled={disabled || enabling || (!on && !canEnable)}
      onClick={async () => {
        if (on) { onOpen(); return; }
        setEnabling(true); setError(null);
        const failure = await onEnable();
        setEnabling(false);
        if (failure) setError(failure); else onOpen();
      }}>
      {enabling ? <MapSpinner size={15} /> : <MessageCircleQuestion size={16} />}<span>{menu ? '开启提问' : '提问'}</span>
    </button>
    {error && <span className="review-ask-error" role="alert">{error}</span>}
  </span>;
}
