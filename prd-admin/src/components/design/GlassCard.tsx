import { cn } from '@/lib/cn';
import React, { createContext, useContext, useMemo } from 'react';
import { useThemeStore } from '@/stores/themeStore';
import { useDataTheme } from '@/pages/report-agent/hooks/useDataTheme';
import { useIsMobile } from '@/hooks/useBreakpoint';

/**
 * 卡片嵌套深度上下文。顶层卡片 depth=0；任意 GlassCard 给子树提供 depth+1。
 * - 桌面 depth=0 但只是页面里的一段内容：没有底色、没有边、没有左右留白，直接写在纸面上。
 *   能点、能拖的内容卡用一块底色分组，浮层和固定暗色画布单独处理。
 * - 桌面 depth>0（卡套卡）：不描边、不投影，只留一块浅底，圆角小一档。
 *   两圈同心的描边就是用户说的「圈圈套圈圈」，层级用底色就说得清。
 * - 手机 depth>0：连底色也去掉，满铺到边。见 .claude/rules/mobile-first-density.md。
 */
const GlassCardDepthContext = createContext(0);
type GlassCardTone = 'adaptive' | 'dark';
const GlassCardToneContext = createContext<GlassCardTone>('adaptive');

export type GlassCardVariant = 'default' | 'subtle';

export interface GlassCardProps {
  className?: string;
  children: React.ReactNode;
  /** subtle：浅色主题下投影更轻 */
  variant?: GlassCardVariant;
  /** 自定义 padding（默认 p-4） */
  padding?: 'none' | 'sm' | 'md' | 'lg';
  /** 是否可交互（hover 效果） */
  interactive?: boolean;
  /** 点击事件 */
  onClick?: React.MouseEventHandler<HTMLDivElement>;
  /** 自定义样式 */
  style?: React.CSSProperties;
  /** 是否隐藏溢出内容（默认 false，不裁剪内容） */
  overflow?: 'hidden' | 'visible' | 'auto';
  /**
   * 手机端满铺：isMobile 时让这张顶层卡片也去掉边框/圆角/底色/投影（透明满铺到边），
   * 内容直接坐在页面底色上，营造手机原生「无卡框」观感。嵌套卡片(depth>0)手机端已自动满铺，无需传此参。
   */
  mobileFlush?: boolean;
  /** 浮在别的内容上面（弹窗、浮层）：保留实底、细边和投影，否则会透出下面的字。 */
  floating?: boolean;
  /** 固定暗色可视化表面会自动向嵌套 GlassCard 继承。 */
  tone?: GlassCardTone;
  /** 是否可被拖拽（HTML5 DnD，已不推荐，新代码用 onPointerDown + useDockDrag） */
  draggable?: boolean;
  /** 拖拽开始回调 */
  onDragStart?: React.DragEventHandler<HTMLDivElement>;
  /** 拖拽结束回调 */
  onDragEnd?: React.DragEventHandler<HTMLDivElement>;
  /** Pointer down 回调（Pointer Events 自定义拖拽，见 useDockDrag） */
  onPointerDown?: React.PointerEventHandler<HTMLDivElement>;
}

/**
 * 一段内容，或者一张可以独立拿走的卡。
 *
 * 默认是前者：什么底都没有，直接写在纸面上，几段内容叠在一页上才不会变成一摞盒子。
 * interactive / onClick / draggable / floating / tone="dark" 的才画边。
 *
 * 光晕、彩色描边、入场动画在 2026-12-03 全部移除：它们不说明任何事，却让每张卡各带一个
 * 滚动监听器、一份状态和两三层渐变；一页十几张卡时，装饰比内容还重。
 */
export function GlassCard({
  className,
  children,
  variant = 'default',
  padding = 'md',
  interactive = false,
  onClick,
  style,
  overflow = 'visible',
  mobileFlush = false,
  floating = false,
  tone = 'adaptive',
  draggable,
  onDragStart,
  onDragEnd,
  onPointerDown,
}: GlassCardProps) {
  const solidSurface = useThemeStore((s) => (s.config.material ?? 'solid') === 'solid');
  const dataTheme = useDataTheme();
  const isLight = dataTheme === 'light';

  // 手机端密度：嵌套卡片(depth>0) 或显式 mobileFlush 的顶层卡，手机端去 chrome 满铺（桌面端零影响）
  const depth = useContext(GlassCardDepthContext);
  const inheritedTone = useContext(GlassCardToneContext);
  const effectiveTone = tone === 'dark' || inheritedTone === 'dark' ? 'dark' : 'adaptive';
  const toneIsLight = effectiveTone === 'dark' ? false : isLight;
  const isMobile = useIsMobile();
  const flush = isMobile && (depth > 0 || mobileFlush);
  const removeChrome = flush && effectiveTone !== 'dark';
  // 浮层、可点、可拖的才是一张卡
  const standalone = interactive || floating || draggable || Boolean(onClick) || Boolean(onPointerDown) || effectiveTone === 'dark';
  const flat = (depth > 0 ? !floating : !standalone) && !flush;
  const section = flat && depth === 0;

  // 普通内容卡与 Surface 共用无描边样式。显式传入的选中、报错和拖放样式仍然优先。
  const contentCard = !flat && !flush && !floating && effectiveTone === 'adaptive';
  const cardStyle = useMemo((): React.CSSProperties => {
    if (contentCard) return style ?? {};
    if (section) return { border: '1px solid transparent', ...style };
    if (flat) return buildFlatStyle(style);
    return solidSurface ? buildSolidStyle(variant, toneIsLight, style) : buildGlassStyle(variant, toneIsLight, style);
  }, [variant, solidSurface, toneIsLight, style, flat, section, contentCard]);

  // 内边距：桌面保持原值；手机端整体收紧一档；嵌套满铺卡再收紧一档；
  // 顶层 mobileFlush 卡手机端直接 p-0（满铺到边，交给内容自己控制间距）
  const topFlush = isMobile && mobileFlush;
  const paddingClass = topFlush
    ? ''
    : section
      ? { none: '', sm: 'py-1', md: 'pb-3 pt-1', lg: 'pb-5 pt-2' }[padding]
    : (
        flush
          ? { none: '', sm: 'p-2', md: 'p-2.5', lg: 'p-3' }
          : isMobile
            ? { none: '', sm: 'p-2.5', md: 'p-3', lg: 'p-4' }
            : { none: '', sm: 'p-3', md: 'p-4', lg: 'p-6' }
      )[padding];
  const overflowClass = { hidden: 'overflow-hidden', visible: 'overflow-visible', auto: 'overflow-auto' };
  // 满铺卡手机端缩小圆角，弱化「卡中卡」框感
  const radiusClass = flush ? 'rounded-lg' : section ? '' : depth > 0 ? 'rounded-lg' : 'rounded-xl';
  // 满铺卡手机端去掉底色/边框/投影，内容直接坐在页面底色上（手机原生无卡框观感）
  const finalStyle: React.CSSProperties = removeChrome
    ? { ...cardStyle, background: 'transparent', border: 'none', boxShadow: 'none' }
    : cardStyle;

  return (
    <GlassCardToneContext.Provider value={effectiveTone}>
      <GlassCardDepthContext.Provider value={depth + 1}>
        <div
          className={cn(
            radiusClass,
            'relative',
            contentCard && 'surface-interactive',
            !solidSurface && !removeChrome && !flat && !contentCard && 'glass-blur-pseudo',
            !contentCard && 'transition-[border-color,box-shadow,opacity] duration-200',
            overflowClass[overflow],
            paddingClass,
            interactive && 'cursor-pointer',
            effectiveTone === 'dark' && 'surface-tone-dark',
            className
          )}
          data-surface-tone={effectiveTone}
          style={finalStyle}
          onClick={onClick}
          tabIndex={interactive ? 0 : undefined}
          draggable={draggable}
          onDragStart={onDragStart}
          onDragEnd={onDragEnd}
          onPointerDown={onPointerDown}
        >
          {children}
        </div>
      </GlassCardDepthContext.Provider>
    </GlassCardToneContext.Provider>
  );
}

// ── 一段内容，或卡片里的卡片 ──

/** 边框留 1px 透明：悬停、选中要亮边时不推动布局；调用方自己传的边框和底色仍然优先 */
function buildFlatStyle(extra?: React.CSSProperties): React.CSSProperties {
  return {
    background: 'var(--nested-block-bg)',
    border: '1px solid transparent',
    boxShadow: 'none',
    ...extra,
  };
}

// ── 实底 ──

function buildSolidStyle(variant: GlassCardVariant, isLight: boolean, extra?: React.CSSProperties): React.CSSProperties {
  return {
    background: 'linear-gradient(180deg, var(--glass-bg-start) 0%, var(--glass-bg-end) 100%)',
    border: '1px solid var(--glass-border, rgba(255, 255, 255, 0.09))',
    // 深色靠描边分层，只留一条发丝级落影；浅色走纸感微影
    boxShadow: isLight ? lightShadow(variant) : '0 1px 2px rgba(0, 0, 0, 0.22)',
    isolation: 'isolate',
    ...extra,
  };
}

const lightShadow = (variant: GlassCardVariant) => (variant === 'subtle' ? 'var(--shadow-card-sm)' : 'var(--shadow-card)');

// ── 液态玻璃 ──

function buildGlassStyle(variant: GlassCardVariant, isLight: boolean, extra?: React.CSSProperties): React.CSSProperties {
  const subtle = variant === 'subtle';
  // 底色与模糊经自定义属性交给 .glass-blur-pseudo 的 ::before，避免 macOS 上相邻模糊元素的接缝
  return {
    '--_gbl': subtle ? 'blur(12px) saturate(160%) brightness(1.04)' : 'blur(16px) saturate(180%) brightness(1.08)',
    '--_gbg': 'linear-gradient(180deg, var(--glass-bg-start, rgba(255, 255, 255, 0.08)) 0%, var(--glass-bg-end, rgba(255, 255, 255, 0.03)) 100%)',
    border: `1px solid var(--glass-border, rgba(255, 255, 255, ${subtle ? 0.1 : 0.14}))`,
    boxShadow: isLight
      ? lightShadow(variant)
      : `0 16px 32px -12px rgba(10, 10, 14, 0.45), inset 0 1px 0 rgba(255, 255, 255, ${subtle ? 0.11 : 0.16})`,
    transform: 'translateZ(0)',
    isolation: 'isolate',
    ...extra,
  } as React.CSSProperties;
}
