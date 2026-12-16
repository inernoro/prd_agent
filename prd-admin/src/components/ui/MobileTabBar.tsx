import { useState, useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { cn } from '@/lib/cn';
import { BookOpen, Compass, Home, Plus, UserCircle, type LucideIcon } from 'lucide-react';
import { AppGrid } from '@/components/mobile/AppIcon';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { MOBILE_CREATE } from '@/lib/mobileEntries';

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
  homeActions?: { browse: () => void; create: () => void; scrollTop: () => void };
}

/**
 * 手机底部五个固定位置：首页、浏览、新建、知识库、我的。
 * 中间的「+」只做新建，选一项直接落到能说话或打字的地方（mobileEntries 的 MOBILE_CREATE）。
 */
/** 底部 Tab 的根路径集合：tab 根之间互切属同级切换，用 replace 不进 history。 */
const TAB_ROOT_PATHS = new Set(
  FIXED_TABS.filter((t) => !t.isCenter && t.path).map((t) => t.path)
);

export function MobileTabBar({ className, homeActions }: MobileTabBarProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);
  // 视觉值统一由 tokens.css 的主题契约提供；此处不再维护两套明暗分支。
  const T = {
    barBg: 'var(--mobile-tab-bg)',
    barBorder: 'var(--mobile-tab-border)',
    barHighlight: 'var(--mobile-tab-highlight)',
    iconActive: 'var(--mobile-tab-active)',
    iconIdle: 'var(--mobile-tab-idle)',
    labelActive: 'var(--mobile-tab-active)',
    labelIdle: 'var(--mobile-tab-idle)',
    centerBg: 'var(--mobile-tab-center-bg)',
    centerBgOpen: 'var(--mobile-tab-center-bg-open)',
    centerBorder: 'var(--mobile-tab-center-border)',
    centerShadow: 'var(--mobile-tab-center-shadow)',
    centerIcon: 'var(--mobile-tab-center-icon)',
  } as const;

  const handleActionSelect = useCallback((path: string) => {
    setMenuOpen(false);
    navigate(path);
  }, [navigate]);

  const toggleMenu = useCallback(() => {
    setMenuOpen((v) => !v);
  }, []);

  const closeMenu = useCallback(() => {
    setMenuOpen(false);
  }, []);

  return (
    <>
      {!homeActions && <MobileBottomSheet open={menuOpen} onClose={closeMenu} title="新建">
        <div className="px-4 pb-2 pt-2"><AppGrid items={MOBILE_CREATE} onOpen={(item) => handleActionSelect(item.route)} /></div>
      </MobileBottomSheet>}

      {/* ── Tab Bar ── */}
      <nav
        className={cn('fixed left-0 right-0 bottom-0 z-100', className)}
        style={{
          height: 'calc(var(--mobile-tab-height, 60px) + env(safe-area-inset-bottom, 0px))',
          paddingBottom: 'env(safe-area-inset-bottom, 0px)',
        }}
      >
        {/* 玻璃底座 */}
        <div
          className="absolute inset-0"
          style={{
            background: T.barBg,
            borderTop: T.barBorder,
            backdropFilter: 'blur(48px) saturate(200%)',
            WebkitBackdropFilter: 'blur(48px) saturate(200%)',
          }}
        />
        {/* 顶部高光线 */}
        <div
          className="absolute top-0 left-[12%] right-[12%] h-px"
          style={{ background: T.barHighlight }}
        />

        {/* 5 Tabs */}
        <div className="relative h-[var(--mobile-tab-height,60px)] flex items-stretch">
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
                <button
                  key={tab.key}
                  onClick={homeActions?.create ?? toggleMenu}
                  aria-label="新建"
                  title="新建"
                  className="flex-1 flex items-center justify-center active:scale-95 transition-transform"
                  style={{ minHeight: 'var(--mobile-min-touch, 44px)' }}
                >
                  <div
                    style={{
                      width: homeActions ? 48 : 44,
                      height: 44,
                      borderRadius: 'var(--radius-card)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      background: menuOpen ? T.centerBgOpen : T.centerBg,
                      boxShadow: T.centerShadow,
                      border: T.centerBorder,
                      transition: 'background 0.3s ease',
                    }}
                  >
                    <Icon
                      size={homeActions ? 26 : 22}
                      strokeWidth={homeActions ? 2.15 : 2.5}
                      style={{
                        color: T.centerIcon,
                        transform: `rotate(${menuOpen ? '45deg' : '0deg'})`,
                        transition: 'transform 0.3s cubic-bezier(0.34, 1.56, 0.64, 1)',
                      }}
                    />
                  </div>
                </button>
              );
            }

            /* ── 常规 Tab ── */
            return (
              <button
                key={tab.key}
                onClick={() => {
                  if (homeActions && tab.key === 'explore') return homeActions.browse();
                  if (location.pathname === tab.path) return homeActions?.scrollTop();
                  // tab 根之间互切（首页/浏览/知识库/我的）用 replace：不把导航页压进
                  // history，手机右滑返回/浏览器返回直接回到进入 tab 前的真实上一页，
                  // 而不是逐个回放之前点过的每个 tab（2026-07-12 用户反馈的「奇怪导航页」主源）。
                  // 从内容页（非 tab 根）进 tab 仍然 push，保证能返回该内容页。
                  navigate(tab.path, { replace: TAB_ROOT_PATHS.has(location.pathname) });
                }}
                className="flex-1 flex flex-col items-center justify-center gap-[3px] transition-all duration-200 active:scale-95"
                style={{ minHeight: 'var(--mobile-min-touch, 44px)' }}
              >
                <Icon
                  size={homeActions ? 22 : 21}
                  strokeWidth={homeActions ? 1.8 : active ? 2.2 : 1.6}
                  style={{
                    color: active ? T.iconActive : T.iconIdle,
                    transition: 'color 0.2s ease',
                  }}
                />
                <span
                  className={homeActions ? 'text-[11px] leading-[15px]' : cn('text-[10px] leading-none', active ? 'font-semibold' : 'font-normal')}
                  style={{
                    fontWeight: homeActions ? (active ? 650 : 500) : undefined,
                    color: active ? T.labelActive : T.labelIdle,
                    transition: 'color 0.2s ease',
                  }}
                >
                  {tab.label}
                </span>
                {/* 激活指示条 */}
                <div
                  className="rounded-full transition-all duration-300"
                  style={{
                    display: homeActions ? 'none' : undefined,
                    width: active ? 14 : 0,
                    height: 2.5,
                    background: active ? T.iconActive : 'transparent',
                    boxShadow: active ? `0 0 6px 1px ${T.iconActive}59` : 'none',
                    opacity: active ? 1 : 0,
                  }}
                />
              </button>
            );
          })}
        </div>
      </nav>
    </>
  );
}
