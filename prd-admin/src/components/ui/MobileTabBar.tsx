import { useDockLens } from './useDockLens';
import type { HomeDockActions } from '@/components/mobile/createSlot';
import { useState, useCallback, type RefObject } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import './MobileTabBar.css';
import { cn } from '@/lib/cn';
import { BookOpen, Compass, Home, Plus, UserCircle, type LucideIcon } from 'lucide-react';
import { MobileCreateSheet } from '@/components/mobile/MobileCreateSheet';

/* ── 底部 5 个固定 Tab ── */
interface FixedTab {
  key: string;
  label: string;
  icon: LucideIcon;
  path: string;
  matchPrefix?: string;
  exactMatch?: boolean;
  alsoMatch?: string[];   // 额外精确匹配路径（如 /executive 也算首页）
  isCenter?: boolean;
}

const FIXED_TABS: FixedTab[] = [
  { key: 'home',    label: '首页',   icon: Home,       path: '/',               matchPrefix: '/', exactMatch: true },
  { key: 'explore', label: '浏览',   icon: Compass,    path: '/ai-toolbox',     matchPrefix: '/ai-toolbox' },
  { key: 'create',  label: '',       icon: Plus,       path: '',                isCenter: true },
  { key: 'kb',      label: '知识库', icon: BookOpen,   path: '/document-store', matchPrefix: '/document-store' },
  { key: 'me',      label: '我的',   icon: UserCircle, path: '/profile',        matchPrefix: '/profile' },
];

interface MobileTabBarProps {
  className?: string;
  createSlotRef?: (node: HTMLDivElement | null) => void;
  homeActions?: RefObject<HomeDockActions>;
}

/**
 * 手机底部五个固定位置：首页、浏览、新建、知识库、我的。
 * 中间的「+」只做新建，选一项直接落到能说话或打字的地方（mobileEntries 的 MOBILE_CREATE）。
 */
/** 底部 Tab 的根路径集合：tab 根之间互切属同级切换，用 replace 不进 history。 */
const TAB_ROOT_PATHS = new Set(
  FIXED_TABS.filter((t) => !t.isCenter && t.path).map((t) => t.path)
);

export function MobileTabBar({ className, homeActions, createSlotRef }: MobileTabBarProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const { railRef, select } = useDockLens(location.pathname);
  const [menuOpen, setMenuOpen] = useState(false);
  const toggleMenu = useCallback(() => {
    setMenuOpen((v) => !v);
  }, []);

  const closeMenu = useCallback(() => {
    setMenuOpen(false);
  }, []);

  return (
    <>
      {!homeActions && <MobileCreateSheet open={menuOpen} onClose={closeMenu} />}

      <nav aria-label="主导航" className={cn('mobile-dock fixed inset-x-0 bottom-0 z-100', className)}>
        <div className="mobile-dock-rail" ref={railRef}>
          <span className="mobile-dock-marker" aria-hidden hidden />
          {FIXED_TABS.map((tab) => {
            const prefix = tab.matchPrefix ?? tab.path;
            const active = !tab.isCenter && (
              tab.exactMatch
                ? location.pathname === prefix || (tab.alsoMatch?.includes(location.pathname) ?? false)
                : location.pathname === prefix || location.pathname.startsWith(prefix + '/')
            );
            const Icon = tab.icon;

            if (tab.isCenter) {
              /* ── 中间 "+" 按钮（展开创建抽屉） ── */
              return (
                <div key={tab.key} ref={createSlotRef} className="mobile-create-slot flex">
                  <button type="button" onClick={homeActions ? () => homeActions.current?.create() : toggleMenu}
                    aria-label="新建" aria-haspopup="dialog" aria-expanded={homeActions ? undefined : menuOpen} className="mobile-create-trigger">
                    <span><Icon size={24} strokeWidth={2.15} /></span>
                  </button>
                </div>
              );
            }

            /* ── 常规 Tab ── */
            return (
              <button
                type="button" key={tab.key}
                onClick={(event) => {
                  if (homeActions && tab.key === 'explore') return homeActions.current?.browse();
                  // 阅读器与列表共用 pathname。重按知识库时清除详情参数，交给历史路由退出。
                  if (location.pathname === tab.path && !(tab.key === 'kb' && location.search)) {
                    return homeActions?.current?.scrollTop();
                  }
                  // tab 根之间互切（首页/浏览/知识库/我的）用 replace：不把导航页压进
                  // history，手机右滑返回/浏览器返回直接回到进入 tab 前的真实上一页，
                  // 而不是逐个回放之前点过的每个 tab（2026-07-12 用户反馈的「奇怪导航页」主源）。
                  // 从内容页（非 tab 根）进 tab 仍然 push，保证能返回该内容页。
                  select(event.currentTarget);
                  navigate(tab.path, { replace: TAB_ROOT_PATHS.has(location.pathname) });
                }}
                aria-current={active ? 'page' : undefined}
                className="mobile-dock-tab"
              >
                <Icon aria-hidden size={21} strokeWidth={1.9} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </>
  );
}
