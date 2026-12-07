import { useEffect, useState } from 'react';
import { Link2Off, PanelRightClose, PanelRightOpen, Share2, Trash2 } from 'lucide-react';
import { DOCK_EVENTS, type DockStartDetail } from '@/components/share-dock';
import './quick-rail.css';

/** 投放槽的落点 key；页面在 DOCK_EVENTS.DROP 里按它分派 */
export const QUICK_RAIL_SLOT = { share: 'quick-rail:share', trash: 'quick-rail:trash' } as const;

const COLLAPSE_KEY = 'web-pages:quick-rail-collapsed';

function readCollapsed() {
  try { return localStorage.getItem(COLLAPSE_KEY) === '1'; } catch { return false; }
}

/**
 * 网页页右侧的快捷面板。
 *
 * 平时只有一个收起 / 展开按钮和 children（没选中、选中一个、选中多个时各放各的内容）。
 * 「分享」「删除」两个落点只在拖网页卡片时出现：不拖的时候它们没有用，常驻只会占地方。
 * 上传不在这里：页面右上角的「上传网页」和整页拖放是同一个入口。
 * 窗口窄于 1280 时面板不占位，拖卡片时落点浮在屏幕右侧。
 */
export function QuickRail({
  mime,
  isShared,
  shareLabel = '分享',
  children,
}: {
  mime: string;
  /** 正在拖的那张已经分享过时，「分享」换成「取消分享」 */
  isShared: (id: string) => boolean;
  shareLabel?: string;
  children: React.ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [draggingId, setDraggingId] = useState<string | null>(null);

  const toggle = () => setCollapsed((c) => {
    const next = !c;
    try { localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0'); } catch { /* 存不下就只在本次生效 */ }
    return next;
  });

  useEffect(() => {
    const onStart = (e: Event) => {
      const d = (e as CustomEvent<DockStartDetail>).detail;
      if (d?.mime === mime) setDraggingId(d.id);
    };
    const onEnd = (e: Event) => {
      if ((e as CustomEvent<DockStartDetail>).detail?.mime === mime) setDraggingId(null);
    };
    window.addEventListener(DOCK_EVENTS.START, onStart);
    window.addEventListener(DOCK_EVENTS.END, onEnd);
    return () => {
      window.removeEventListener(DOCK_EVENTS.START, onStart);
      window.removeEventListener(DOCK_EVENTS.END, onEnd);
    };
  }, [mime]);

  const unshare = draggingId !== null && isShared(draggingId);
  const shareText = unshare ? '取消分享' : shareLabel;
  const drops = draggingId !== null && (
    <div className="quick-rail__drops" role="group" aria-label="拖到这里">
      <div className="quick-rail__drop-slot" data-dock-slot={QUICK_RAIL_SLOT.share} data-dock-mime={mime} title={shareText}>
        {unshare ? <Link2Off size={20} /> : <Share2 size={20} />}<span>{shareText}</span>
      </div>
      <div className="quick-rail__drop-slot" data-danger="true" data-dock-slot={QUICK_RAIL_SLOT.trash} data-dock-mime={mime} title="删除">
        <Trash2 size={20} /><span>删除</span>
      </div>
    </div>
  );

  return (
    <>
      <aside className={`quick-rail${collapsed ? ' quick-rail--slim' : ''}`} data-tour-id="share-dock-panel" aria-label="快捷面板">
        {collapsed ? (
          <button type="button" className="quick-rail__icon" onClick={toggle} aria-label="展开快捷面板" title="展开">
            <PanelRightOpen size={17} />
          </button>
        ) : (
          <div className="quick-rail__head">
            <span>快捷面板</span>
            <button type="button" className="quick-rail__icon" onClick={toggle} aria-label="收起快捷面板" title="收起">
              <PanelRightClose size={16} />
            </button>
          </div>
        )}
        {drops}
        {!collapsed && <div className="quick-rail__body">{children}</div>}
      </aside>
      {/* 窗口不够宽、面板不占位时，拖卡片的落点浮在右侧 */}
      {drops && <div className="quick-rail__float">{drops}</div>}
    </>
  );
}
