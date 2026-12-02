import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { Sparkles, X, Pin, PinOff, MapPin, GraduationCap } from 'lucide-react';
import { OPEN_TIPS_DRAWER_EVENT, START_TUTORIAL_EVENT } from './TipsEntryButton';
import { matchPageGuide, isEditorPageGuide, filterPageTips, isUpdateTip, isUpdateReminderTip, pickAutoOpenUpdateTip, routePathOf } from './pageGuideMatch';
import { difficultyMeta } from './difficultyMeta';
import { useAuthStore } from '@/stores/authStore';
import { useDailyTipsStore } from '@/stores/dailyTipsStore';
import { writeSpotlightPayload, SPOTLIGHT_PAYLOAD_UPDATED_EVENT } from './TipsRotator';
import { trackTip, dismissTipForever } from '@/services/real/dailyTips';

/**
 * 右下角「教程小书」悬浮球。
 *
 * 状态机:
 * - collapsed:常驻显示书图标(默认)
 * - expanded:抽屉展开,显示完整 tip 列表
 * - hidden:用户主动 X 收起,书图标缩到屏幕右边缘只露半截书脊
 * - edge-peek:hidden 状态下,鼠标进入右下 140px 区域时书图标自动滑出
 *
 * pinned 模式:用户点钉子后,小书永远完全显示,不会自动 collapse / hide。
 * 持久化:pinned + hidden 状态走 sessionStorage(用户偏好,关闭标签页重置)。
 *
 * 推送自动展开:有定向 tip 且未 seen 时,自动 collapsed → expanded;5s 内
 * 用户没 hover/点击则自动 collapsed,徽章保留。
 */

const PIN_KEY = 'tipsBookPinned';
const HIDDEN_KEY = 'tipsBookHidden';
/** 已自动弹过的 tip id 集合(按 id 记忆,新推送的 tip 还能再弹)。
 *  2026-07-12 用户反馈「教程有点烦人,不要反复弹出」:从 sessionStorage 升级为 localStorage——
 *  每条更新教程每台设备只自动展开一次,跨 session 不再重弹。属 no-localstorage.md 例外清单
 *  (纯 UI 偏好+用户明确要求跨会话记住,发版后旧值无害:最坏只是不自动弹,入口 pill 始终可手动打开)。 */
const AUTO_OPENED_IDS_KEY = 'tipsBookAutoOpenedIds';
/** 自动弹出的日级节流:记录今日已自动弹过的日期串(YYYY-M-D)。
 *  无论是「首次兜底」还是「新推送定向 tip」,每天只允许自动弹一次。
 *  受 no-localStorage 规则约束走 sessionStorage,同 tab 内严格只弹一次;
 *  新 tab 同日仍会弹一次,这是 sessionStorage 的固有边界。 */
const AUTO_OPEN_DATE_KEY = 'tipsBookAutoOpenedDate';
/** 新手引导的跨 session 记忆:每台设备每条 *-page-guide 一生只自动开讲一次。
 *  2026-07-12 用户反馈「教程有点烦人,以前的教程不要自动触发/不要反复弹出」:
 *  旧行为是「每个新 session 都自动开讲,直到走完最后一步」,用户没走完就会被反复打断。
 *  新行为:自动开讲一次后(无论是否走完)永久记忆,之后进页不再自动弹;
 *  想重看随时可点页头「本页教程」pill(入口常驻,未走完时仍有强调态)。
 *  走 localStorage 属 no-localstorage.md 例外清单(纯 UI 偏好+用户明确要求跨会话记住,
 *  发版后旧值无害:最坏只是不自动弹,不影响任何服务器权威数据)。 */
const AUTO_STARTED_GUIDES_FOREVER_KEY = 'tipsAutoStartedGuidesForever';
function automaticStorageKey(key: string): string {
  return `${key}:${useAuthStore.getState().user?.userId ?? ''}`;
}

function todayStr(): string {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function hasAutoOpenedToday(): boolean {
  try {
    return sessionStorage.getItem(automaticStorageKey(AUTO_OPEN_DATE_KEY)) === todayStr();
  } catch {
    return false;
  }
}

function markAutoOpenedToday() {
  try {
    sessionStorage.setItem(automaticStorageKey(AUTO_OPEN_DATE_KEY), todayStr());
  } catch {
    /* noop */
  }
}
/** 悬浮组整体折叠(书 + AppShell toast 铃铛联动):由任一端写,另一端订阅事件。
 *  AppShell 通过 import 这个常量读同一 key,避免字符串字面量漂移。 */
export const FLOATING_DOCK_COLLAPSED_KEY = 'floatingDockCollapsed';
/** 折叠状态变更事件名(同 tab 内 storage 事件不触发,必须用 CustomEvent) */
export const FLOATING_DOCK_EVENT = 'floating-dock-collapsed-changed';
/** dock 总高度变更事件:TipsDrawer 在抽屉展开/收起时广播,AppShell 通知卡据此动态定位避免重叠 */
export const FLOATING_DOCK_HEIGHT_EVENT = 'floating-dock-height-changed';
const AUTO_COLLAPSE_MS = 5000;

function isVisualAuditMode(search: string): boolean {
  try {
    return new URLSearchParams(search).get('visualAudit') === '1';
  } catch {
    return false;
  }
}

/** 从 storage 读 string 集合(容错:损坏/不可用一律当空集) */
function readIdSet(storage: 'local' | 'session', key: string): Set<string> {
  try {
    const raw = (storage === 'local' ? localStorage : sessionStorage).getItem(key);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

function writeIdSet(storage: 'local' | 'session', key: string, ids: Set<string>) {
  try {
    (storage === 'local' ? localStorage : sessionStorage).setItem(key, JSON.stringify(Array.from(ids)));
  } catch {
    /* noop */
  }
}

// 更新教程抽屉的「已自动弹过」走 localStorage:每条每台设备只自动展开一次(见 key 注释)
function readAutoOpenedIds(): Set<string> {
  return readIdSet('local', automaticStorageKey(AUTO_OPENED_IDS_KEY));
}

function writeAutoOpenedIds(ids: Set<string>) {
  writeIdSet('local', automaticStorageKey(AUTO_OPENED_IDS_KEY), ids);
}

export function TipsDrawer() {
  const navigate = useNavigate();
  const location = useLocation();
  const loaded = useDailyTipsStore((s) => s.loaded);
  const load = useDailyTipsStore((s) => s.load);
  const cardTips = useDailyTipsStore((s) => s.cardTips);
  const dismiss = useDailyTipsStore((s) => s.dismiss);
  const markLearned = useDailyTipsStore((s) => s.markLearned);
  const items = useDailyTipsStore((s) => s.items);
  const updatesMuted = useDailyTipsStore((s) => s.updatesMuted);
  const dismissed = useDailyTipsStore((s) => s.dismissed);
  const visualAuditMode = isVisualAuditMode(location.search);
  const webPagesEntry = (location.state as { webPagesEntry?: 'library' | 'delivery' | 'tutorial' } | null)?.webPagesEntry;
  const deferAutomaticTips = visualAuditMode || (location.pathname === '/web-pages'
    && (new URLSearchParams(location.search).has('focusSite')
      || webPagesEntry === 'delivery' || webPagesEntry === 'tutorial' || (!location.search && !webPagesEntry)));

  useEffect(() => {
    if (!loaded) load();
  }, [loaded, load]);

  // 各页头部内嵌的 <TipsEntryButton/> 点击时派发 OPEN_TIPS_DRAWER_EVENT → 展开抽屉
  useEffect(() => {
    const onOpen = () => { void load({ force: true }); setExpanded(true); };
    window.addEventListener(OPEN_TIPS_DRAWER_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_TIPS_DRAWER_EVENT, onOpen);
  }, [load]);

  // Spotlight 教程一旦「开讲」(任何 writeSpotlightPayload 调用都会广播此事件)就立刻收起教程抽屉。
  // 否则抽屉浮层(右上角,z-301)会盖住页面里被高亮的目标元素 —— 光圈打在抽屉自己的卡片上,
  // 用户看到的是「教程被小技巧(抽屉)拦住了」。抽屉本身已无存在必要:Spotlight 卡片自带步骤清单 + 进度。
  useEffect(() => {
    const onTourStart = () => setExpanded(false);
    window.addEventListener(SPOTLIGHT_PAYLOAD_UPDATED_EVENT, onTourStart);
    return () => window.removeEventListener(SPOTLIGHT_PAYLOAD_UPDATED_EVENT, onTourStart);
  }, []);

  // 编辑器教程(*-editor-page-guide)的锚点只在编辑器深层路由(/{agent}/:id、旧版 -fullscreen/)内存在。
  // 不在对应编辑器路由时,把它从抽屉轮播里过滤掉 —— 否则用户手动翻页到它、点 CTA 会跳到列表页起一个
  // 找不到 visual-editor-* 锚点的 tour,卡 10 秒超时(Codex P2)。在编辑器内则保留,供用户手动重开。
  const tips = cardTips().filter((t) => {
    if (!isEditorPageGuide(t.sourceId)) return true;
    const url = t.actionUrl || '';
    return location.pathname.startsWith(url + '/') || location.pathname.startsWith(url + '-fullscreen/');
  });
  // 触发(重新)挂钩:items / dismissed 变化时列表应刷新
  void items;
  void dismissed;

  // ── pin & hidden 状态(持久化) ──────────────────────────
  const [pinned, setPinned] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem(PIN_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [hiddenByUser, setHiddenByUser] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem(HIDDEN_KEY) === '1';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      if (pinned) sessionStorage.setItem(PIN_KEY, '1');
      else sessionStorage.removeItem(PIN_KEY);
    } catch {
      /* noop */
    }
  }, [pinned]);

  useEffect(() => {
    try {
      if (hiddenByUser) {
        sessionStorage.setItem(HIDDEN_KEY, '1');
        sessionStorage.setItem(FLOATING_DOCK_COLLAPSED_KEY, '1');
      } else {
        sessionStorage.removeItem(HIDDEN_KEY);
        sessionStorage.removeItem(FLOATING_DOCK_COLLAPSED_KEY);
      }
      window.dispatchEvent(new CustomEvent(FLOATING_DOCK_EVENT, {
        detail: { collapsed: hiddenByUser },
      }));
    } catch {
      /* noop */
    }
  }, [hiddenByUser]);

  // ── 订阅 dock 事件:AppShell 的铃铛召回时通知 TipsDrawer 同步 hidden state ──
  // 避免只单向广播(书 → 铃铛)导致铃铛召回后书仍然贴边,两个元素失步
  useEffect(() => {
    const onDockChange = (e: Event) => {
      const detail = (e as CustomEvent<{ collapsed: boolean }>).detail;
      if (detail == null) return;
      // 只处理外部发起的变更(值不同 = 别人广播的),避免自己 useEffect dispatch
      // 触发自己的监听器形成循环
      setHiddenByUser((prev) => (prev === detail.collapsed ? prev : detail.collapsed));
    };
    window.addEventListener(FLOATING_DOCK_EVENT, onDockChange);
    return () => window.removeEventListener(FLOATING_DOCK_EVENT, onDockChange);
  }, []);

  // ── expanded 临时状态 ────────────────────────
  const [expanded, setExpanded] = useState<boolean>(false);
  // 「本页教程」语义:抽屉默认只展示与当前页相关的教程,避免在 A 页打开却弹出 B 页的教程
  //(用户 2026-06-04 反馈:每页顶部「本页教程」打开的却是别人的教程)。
  // 用户可显式切到「全部教程」浏览所有页面的教程;关闭抽屉后自动复位回「本页」。
  const [showAllPages, setShowAllPages] = useState<boolean>(false);

  // 注:右下角「教程小书」入口已删除(改为各页头部内嵌 TipsEntryButton),
  // 本组件只剩「展开后的教程抽屉气泡」一种可见形态——展开 = 渲染抽屉,未展开 = 不渲染。
  // 原先的 collapsed/hidden/edge-peek 状态机随小书一并移除;hiddenByUser 仅保留
  // 用于与 AppShell 通知铃铛的「整组贴边」联动(铃铛自带 edge-peek + 召回,见 AppShell)。

  // ── 本页相关教程子集 ──────────────────────────────────
  // 与 TipsEntryButton 共用 filterPageTips(SSOT):只展示属于本页的教程,
  // 彻底消除「开 A 页弹 B 页教程」。带 location.search 让 query-scoped tip 按 tab 精确匹配(Codex P2)。
  const pageTips = useMemo(
    () => filterPageTips(items, dismissed, location.pathname, location.search),
    [items, dismissed, location.pathname, location.search],
  );
  // 抽屉实际展示的列表:默认「本页」,用户可切「全部」浏览所有页面的教程。
  const viewTips = showAllPages ? tips : pageTips;

  // 服务端确定推荐对象，客户端再按本页路由及已展示记录节流。
  useEffect(() => {
    if (deferAutomaticTips || !loaded || updatesMuted || hasAutoOpenedToday()
        || useDailyTipsStore.getState().spotlightActive) return;

    const opened = readAutoOpenedIds();
    const reminder = pageTips.find(t => t.automatic === 'update' && isUpdateReminderTip(t)
      && !t.learned && !opened.has(t.id) && location.pathname === routePathOf(t.actionUrl));
    const tip = reminder ?? pickAutoOpenUpdateTip(pageTips, opened);
    if (!tip) return;

    opened.add(tip.id);
    writeAutoOpenedIds(opened);
    markAutoOpenedToday();
    if (reminder) {
      void trackTip(reminder.id, 'clicked');
      writeSpotlightPayload(reminder);
      void markLearned(reminder.id);
    } else {
      setHiddenByUser(false);
      setShowAllPages(false);
      setExpanded(true);
    }
  }, [deferAutomaticTips, loaded, updatesMuted, pageTips, location.pathname, markLearned]);

  // ── 新用户兜底自动弹抽屉:已移除 ──────────────────────────
  // 历史上「本日第一次访问且本页有任意 tip 就自动展开抽屉」会在用户没点任何按钮时
  // 自己弹出教程(例如本页 *-page-guide 已学会、却把残留的「本周改动」公告弹出来),
  // 用户 2026-06-04 反馈「没点按钮却弹窗出来教程」。教程入口已是页头常驻按钮(TipsEntryButton),
  // 不需要再自动展开抽屉来「证明书的存在」。保留的自动行为只剩两类(均为明确意图、均按页限定):
  //   1) 本页有未学会的更新教程 → 上面的 effect 自动弹(本页列表);
  //   2) 本页未走完的 *-page-guide → 下面的 effect 走 Spotlight 强制开讲(onboarding 规则)。

  // 关闭抽屉后复位回「本页」,保证下次打开还是本页教程语义
  useEffect(() => {
    if (!expanded) setShowAllPages(false);
  }, [expanded]);

  // ── dock 总高度广播:小书移除后底部不再有悬浮组,抽屉也改到右上角,dockBottom 恒为 20 ──
  // 不再随 expanded 变化、也不需要 ResizeObserver(它过去测书的高度,现在恒定 20,纯属空转,Bugbot)。
  // 只需在挂载时广播一次,把 AppShell 通知卡从书时代的默认底距(136)纠正到 20。
  useEffect(() => {
    window.dispatchEvent(new CustomEvent(FLOATING_DOCK_HEIGHT_EVENT, { detail: { dockBottom: 20 } }));
  }, []);

  // ── 自动收起:expanded 5s 内无 hover / 点击就 collapsed ──────
  const drawerHoveredRef = useRef(false);
  useEffect(() => {
    if (!expanded) return;
    const timer = window.setTimeout(() => {
      if (drawerHoveredRef.current) return; // 鼠标在抽屉上,不收
      setExpanded(false);
    }, AUTO_COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [expanded]);

  // ── 徽章计数 ────────────────────────────────────────

  // ── 上报 seen(列表模式:抽屉展开时把当前可见的每条 tip 各上报一次)──
  const seenReportedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!expanded) return;
    viewTips.forEach((t) => {
      if (seenReportedRef.current.has(t.id)) return;
      seenReportedRef.current.add(t.id);
      void trackTip(t.id, 'seen');
    });
  }, [expanded, viewTips]);

  const handleOpenTip = useCallback(
    (tip: (typeof tips)[number]) => {
      void trackTip(tip.id, 'clicked');
      // writeSpotlightPayload 会广播 SPOTLIGHT_PAYLOAD_UPDATED_EVENT,上面的 effect 据此收起抽屉,
      // 让 Spotlight 高亮的是页面真实元素而非被抽屉浮层挡住(用户:「教程被小技巧拦住了」)。
      writeSpotlightPayload(tip);
      const url = tip.autoAction?.steps?.[0]?.navigateTo ?? (tip.actionUrl || '/');
      // 编辑器教程(*-editor-page-guide)的锚点在编辑器深层路由内 → 已经在该 url 或其子路由
      // (/{agent}/:id、旧版全屏 /{agent}-fullscreen/:id)时不 navigate,否则把用户从编辑器弹回列表页。
      // 普通(列表页)教程的锚点只在列表页存在 → 即便当前停在编辑器子路由(轮播可能先选中同
      // actionUrl 前缀的列表教程),也必须回到 actionUrl,否则 tour 在编辑器里找不到锚点,
      // 卡在「目标未找到」(Codex P2)。
      const isEditorGuide = isEditorPageGuide(tip.sourceId);
      // 编辑器教程的锚点只在深层路由(/{agent}/:id、旧版 -fullscreen/)存在 —— 停在列表页(pathname === url)
      // 不算「已在目标」,否则手动轮播到编辑器教程并在列表页点 CTA 会跳过导航、起一个找不到锚点的 tour(Bugbot)。
      // 故编辑器教程只认深层前缀;普通列表教程才用精确匹配。
      const alreadyAtTarget = isEditorGuide
        ? (location.pathname.startsWith(url + '/')
          || location.pathname.startsWith(url + '-fullscreen/'))
        : location.pathname === url;
      if (!alreadyAtTarget) {
        navigate(url);
      }
    },
    [navigate, location.pathname],
  );

  useEffect(() => {
    if (deferAutomaticTips || !loaded || useDailyTipsStore.getState().spotlightActive) return;
    const guide = matchPageGuide(items, dismissed, location.pathname, location.search);
    if (!guide?.sourceId) return;
    const key = automaticStorageKey(AUTO_STARTED_GUIDES_FOREVER_KEY);
    const started = readIdSet('local', key);
    if (started.has(guide.sourceId)) return;
    started.add(guide.sourceId);
    writeIdSet('local', key, started);
    handleOpenTip(guide);
  }, [loaded, items, dismissed, location.pathname, location.search, handleOpenTip, deferAutomaticTips]);

  // 单套教程直接开讲(TipsEntryButton 派发 START_TUTORIAL_EVENT):找到该 tip 直接走 handleOpenTip,不展开面板。
  useEffect(() => {
    const onStart = (e: Event) => {
      const tipId = (e as CustomEvent<{ tipId?: string }>).detail?.tipId;
      if (!tipId) return;
      const tip = useDailyTipsStore.getState().items.find((t) => t.id === tipId);
      if (tip) handleOpenTip(tip);
    };
    window.addEventListener(START_TUTORIAL_EVENT, onStart);
    return () => window.removeEventListener(START_TUTORIAL_EVENT, onStart);
  }, [handleOpenTip]);

  const handleDismissTip = (tipId: string) => {
    void trackTip(tipId, 'dismissed');
    dismiss(tipId);
  };

  // 永久「不再提示」:写 User.DismissedTipIds,同时本 session 也不再展示
  const handleDismissForever = (tipId: string) => {
    void dismissTipForever(tipId);
    dismiss(tipId);
  };

  // 「我已学会」:写 User.LearnedTips,本地立即移除;
  // 与 dismiss-forever 不同 — 管理员升级 tip.Version 后会重新出现。
  const handleMarkLearned = (tipId: string) => {
    void markLearned(tipId, true);
    // 点「我已学会」即视为确认 → 收起抽屉。page-guide 学会后仍保留在 items 里(可重看),
    // 但此刻关掉抽屉给用户「已确认」的反馈;入口按钮仍在,随时可再点开重看。
    setExpanded(false);
  };

  // 小书「永远存在」:即使 tips 为空、也没 pinned,依然在右下角悬浮,
  // 保证用户随时能点进来看有什么教程。没有 tip 时点开会显示空状态。

  // ── 抽屉本体 ────────────────────────────────────────
  const drawer =
    expanded ? (
      <div
        onMouseEnter={() => {
          drawerHoveredRef.current = true;
        }}
        onMouseLeave={() => {
          drawerHoveredRef.current = false;
        }}
        style={{
          position: 'fixed',
          top: 56, // 头部教程入口下方(右上角)作为下拉气泡展开
          right: 16,
          width: 360,
          maxHeight: 'min(360px, calc(100vh - 120px))',
          borderRadius: 18,
          background: 'var(--overlay-panel-bg)',
          border: '1px solid rgba(196,181,253,0.20)',
          backdropFilter: 'blur(22px) saturate(140%)',
          WebkitBackdropFilter: 'blur(22px) saturate(140%)',
          zIndex: 301,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          boxShadow:
            '0 30px 80px -20px rgba(76,29,149,0.45), 0 0 0 1px rgba(255,255,255,0.03), 0 1px 0 rgba(255,255,255,0.06) inset',
          animation: 'tipsDrawerSlide 260ms cubic-bezier(.2,.8,.2,1)',
        }}
      >
        <div
          className="border-b border-b-token-subtle" style={{ padding: '12px 14px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
        >
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 13,
              fontWeight: 600,
              color: 'var(--text-primary, #fff)',
            }}
          >
            <Sparkles size={14} style={{ color: 'var(--accent-fg-violet)' }} />
            {showAllPages ? '全部教程' : '本页教程'}
            {/* 「本页 / 全部」切换:仅当其它页面还有更多教程时才展示,避免无意义按钮 */}
            {(showAllPages || tips.length > pageTips.length) && (
              <button
                type="button"
                onClick={() => setShowAllPages((v) => !v)}
                title={showAllPages ? '只看本页教程' : '浏览全部页面的教程'}
                style={{
                  border: '1px solid rgba(196,181,253,0.30)',
                  background: 'rgba(196,181,253,0.10)',
                  color: 'var(--accent-fg-violet)',
                  cursor: 'pointer',
                  padding: '2px 7px',
                  borderRadius: 999,
                  fontSize: 10,
                  fontWeight: 600,
                  marginLeft: 2,
                }}
              >
                {showAllPages ? '只看本页' : `全部 ${tips.length}`}
              </button>
            )}
            {viewTips.length > 0 && (
              <span
                style={{
                  fontSize: 11,
                  color: 'var(--text-secondary)',
                  fontFamily: 'ui-monospace, Menlo, monospace',
                  marginLeft: 2,
                }}
              >
                {viewTips.length} 套
              </span>
            )}
            {pinned && (
              <span
                style={{
                  fontSize: 10,
                  padding: '1px 6px',
                  borderRadius: 999,
                  background: 'rgba(196,181,253,0.16)',
                  color: 'var(--accent-fg-violet)',
                }}
              >
                已锁定
              </span>
            )}
          </div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
            <button
              type="button"
              onClick={() => setPinned((v) => !v)}
              title={pinned ? '取消锁定(可被自动收起)' : '锁定(始终显示)'}
              style={{
                border: 'none',
                background: pinned ? 'rgba(196,181,253,0.16)' : 'transparent',
                color: pinned ? 'var(--accent-fg-violet)' : 'var(--text-muted)',
                cursor: 'pointer',
                padding: 5,
                display: 'inline-flex',
                borderRadius: 6,
              }}
            >
              {pinned ? <PinOff size={13} /> : <Pin size={13} />}
            </button>
            <button
              type="button"
              onClick={() => {
                setExpanded(false);
                if (!pinned) setHiddenByUser(true); // 非锁定时收到边缘
              }}
              title={pinned ? '关闭(锁定中,书继续显示)' : '关闭并收起到边缘'}
              style={{
                border: 'none',
                background: 'transparent',
                color: 'var(--text-muted)',
                cursor: 'pointer',
                padding: 5,
                display: 'inline-flex',
                borderRadius: 6,
              }}
            >
              <X size={13} />
            </button>
          </div>
        </div>

        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            overscrollBehavior: 'contain',
            padding: '10px 10px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          {viewTips.length === 0 ? (
            <div
              style={{
                padding: '32px 12px',
                textAlign: 'center',
                color: 'var(--text-muted)',
                fontSize: 12,
                lineHeight: 1.6,
              }}
            >
              {/* 本页没有相关教程时,不再随机展示别页教程,而是给出明确空态 + 可主动浏览全部 */}
              {!showAllPages && tips.length > 0 ? (
                <>
                  本页暂无专属教程
                  <br />
                  <button
                    type="button"
                    onClick={() => setShowAllPages(true)}
                    style={{
                      marginTop: 10,
                      border: '1px solid rgba(196,181,253,0.35)',
                      background: 'rgba(196,181,253,0.12)',
                      color: 'var(--accent-fg-violet)',
                      cursor: 'pointer',
                      padding: '5px 12px',
                      borderRadius: 999,
                      fontSize: 12,
                      fontWeight: 600,
                    }}
                  >
                    浏览全部教程({tips.length})
                  </button>
                </>
              ) : (
                <>
                  暂无教程
                  <br />
                  <span style={{ fontSize: 11, opacity: 0.7 }}>
                    有新教程时这里会自动弹出
                  </span>
                </>
              )}
            </div>
          ) : (
            // 列表模式(选择面板,诉求 4/7):本页每套教程一张卡,展示步数/约时/状态 + 「跟我做」。
            viewTips.map((t) => {
              const stepCount = t.autoAction?.steps?.length ?? 0;
              const estMin = stepCount > 0 ? Math.max(1, Math.round(stepCount * 0.5)) : 0;
              const diff = difficultyMeta(t.difficulty);
              const xpReward = t.xpReward ?? 0;
              const isUpdate = isUpdateTip(t);
              const isPageGuide = t.sourceId?.endsWith('-page-guide') ?? false;
              /*
               * 装饰色与前景色必须分开。
               * 抽屉底翻成 --overlay-panel-bg（浅色档是暖纸）之后，这批为暗底调的
               * pastel 当左边框还行（纯装饰），当图标前景就只剩 1.4~1.7:1。
               * 左边框保留原值，前景一律走双写 token。
               */
              const accentBorder = t.isTargeted
                ? 'rgba(244,63,94,0.95)'
                : t.learned
                  ? 'rgba(52,211,153,0.85)'
                  : 'rgba(167,139,250,0.95)';
              const accentFg = t.isTargeted
                ? 'var(--accent-fg-danger)'
                : t.learned
                  ? 'var(--accent-fg-success)'
                  : 'var(--accent-fg-violet)';
              const chip = t.learned
                ? { text: '已学会', bg: 'rgba(52,211,153,0.14)', fg: 'var(--accent-fg-success)', cap: true }
                : t.isTargeted
                  ? { text: '为你推送', bg: 'rgba(244,63,94,0.14)', fg: 'var(--accent-fg-danger)', cap: false }
                  : isUpdate
                    ? { text: '更新', bg: 'rgba(56,189,248,0.14)', fg: 'var(--accent-fg-blue)', cap: false }
                    : isPageGuide
                      ? { text: '推荐', bg: 'rgba(167,139,250,0.16)', fg: '#c4b5fd', cap: false }
                      : null;
              return (
                <div
                  key={t.id}
                  className="border border-token-subtle bg-token-nested" style={{ position: 'relative', borderRadius: 12, borderLeft: `3px solid ${accentBorder}`, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}
                >
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                    <span style={{ color: accentFg, marginTop: 1, flexShrink: 0, display: 'inline-flex' }}>
                      {stepCount > 0 ? <MapPin size={14} /> : <Sparkles size={14} />}
                    </span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary,#fff)', lineHeight: 1.4 }}>
                        {t.title}
                      </div>
                      {(stepCount > 0 || chip) && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 3, flexWrap: 'wrap' }}>
                          {stepCount > 0 && (
                            <span style={{ fontSize: 10.5, color: 'var(--text-muted)', fontFamily: 'ui-monospace, Menlo, monospace' }}>
                              {stepCount} 步 · 约 {estMin} 分钟 · +{xpReward} 经验
                            </span>
                          )}
                          {stepCount > 0 && (
                            <span style={{ display: 'inline-flex', alignItems: 'center', padding: '1px 7px', borderRadius: 999, fontSize: 10, fontWeight: 600, background: diff.bg, color: diff.fg }}>
                              {diff.label}
                            </span>
                          )}
                          {chip && (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, padding: '1px 7px', borderRadius: 999, fontSize: 10, fontWeight: 600, background: chip.bg, color: chip.fg }}>
                              {chip.cap && <GraduationCap size={10} strokeWidth={2.6} />}
                              {chip.text}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDismissTip(t.id)}
                      title="本次关闭"
                      style={{ border: 'none', background: 'transparent', color: 'var(--text-muted)', cursor: 'pointer', padding: 2, display: 'inline-flex', flexShrink: 0 }}
                    >
                      <X size={12} />
                    </button>
                  </div>
                  {t.body && (
                    <div style={{ fontSize: 11.5, lineHeight: 1.5, color: 'var(--text-secondary)', whiteSpace: 'pre-wrap', paddingLeft: 22 }}>
                      {t.body}
                    </div>
                  )}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 22 }}>
                    <button
                      type="button"
                      onClick={() => handleOpenTip(t)}
                      style={{
                        flex: 1,
                        border: '1px solid rgba(167,139,250,0.4)',
                        background: 'linear-gradient(135deg, rgba(168,85,247,0.22), rgba(99,102,241,0.16))',
                        color: 'var(--accent-fg-violet)',
                        cursor: 'pointer',
                        padding: '6px 10px',
                        borderRadius: 8,
                        fontSize: 12,
                        fontWeight: 600,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 5,
                      }}
                    >
                      <MapPin size={12} />
                      {stepCount > 0 ? (t.learned ? '重看一遍' : '跟我做') : (t.ctaText ?? '去看看')}
                    </button>
                    {!t.learned && stepCount > 0 && (
                      <button
                        type="button"
                        onClick={() => handleMarkLearned(t.id)}
                        title="我已学会，停止自动推送新技巧"
                        style={{ border: 'none', background: 'rgba(52,211,153,0.12)', color: 'var(--accent-fg-emerald)', cursor: 'pointer', padding: '6px 9px', borderRadius: 8, fontSize: 11.5, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 3, flexShrink: 0 }}
                      >
                        <GraduationCap size={12} strokeWidth={2.4} />
                        已会
                      </button>
                    )}
                    {!isPageGuide && (
                      <button
                        type="button"
                        onClick={() => handleDismissForever(t.id)}
                        title="不再提示这条"
                        style={{ border: 'none', background: 'transparent', color: 'var(--text-muted)', cursor: 'pointer', padding: '6px 4px', borderRadius: 8, fontSize: 11, flexShrink: 0 }}
                      >
                        不再提示
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
        <style>{`
          @keyframes tipsDrawerSlide {
            from { opacity: 0; transform: translateY(10px) scale(0.98); }
            to   { opacity: 1; transform: translateY(0) scale(1); }
          }
        `}</style>
      </div>
    ) : null;

  // 入口已改为内嵌进各页头部的 <TipsEntryButton/>(不再悬浮);本组件只负责展开后的教程抽屉气泡。
  return createPortal(drawer, document.body);
}
