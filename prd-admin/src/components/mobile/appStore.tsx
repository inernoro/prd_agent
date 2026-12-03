import type { LucideIcon } from 'lucide-react';
import type { CSSProperties } from 'react';
import { AS_SIZE, AS_SPACE } from '@/lib/appStoreTokens';

/**
 * iOS「squircle」连续圆角遮罩 —— 超椭圆 |x|^n+|y|^n=1(n=4.5,最接近苹果 app icon)。
 * 用 SVG mask 而非 border-radius,因为 CSS 圆角是圆弧角、iOS 是连续圆角(角和边平滑过渡)。
 * 计算一次,所有尺寸共用(viewBox 100×100 自动缩放)。阴影须走 filter:drop-shadow 才能跟随形状。
 */
const SQUIRCLE_PATH = (() => {
  const n = 4.5, pts = 96, p: string[] = [];
  for (let i = 0; i < pts; i++) {
    const t = (i / pts) * 2 * Math.PI;
    const ct = Math.cos(t), st = Math.sin(t);
    const x = 50 + 50 * Math.sign(ct) * Math.abs(ct) ** (2 / n);
    const y = 50 + 50 * Math.sign(st) * Math.abs(st) ** (2 / n);
    p.push(`${x.toFixed(2)} ${y.toFixed(2)}`);
  }
  return 'M' + p.join(' L') + ' Z';
})();
const SQUIRCLE_MASK = `url("data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><path d='${SQUIRCLE_PATH}' fill='#000'/></svg>`,
)}")`;
const squircleStyle = (radius: number): CSSProperties => ({
  borderRadius: radius, // 无 mask 支持时的圆角兜底
  WebkitMaskImage: SQUIRCLE_MASK,
  maskImage: SQUIRCLE_MASK,
  WebkitMaskSize: '100% 100%',
  maskSize: '100% 100%',
  WebkitMaskRepeat: 'no-repeat',
  maskRepeat: 'no-repeat',
});

type Accent = { from: string; to: string };

/** iOS 风格的应用图标：连续圆角，渐变底上一个白色线形图标。 */
export function AppStoreAppIcon({ Icon, accent, size = AS_SIZE.appIconSize }: { Icon: LucideIcon; accent: Accent; size?: number }) {
  return (
    <span
      aria-hidden
      className="flex shrink-0 items-center justify-center"
      // iOS 图标圆角按尺寸等比（约 22.37%），固定值会让大图标显方
      style={{ width: size, height: size, ...squircleStyle(Math.round(size * 0.2237)), background: `linear-gradient(135deg, ${accent.from}, ${accent.to})`, color: '#fff' }}
    >
      <Icon size={Math.round(size * 0.48)} strokeWidth={1.9} />
    </span>
  );
}

export interface AppStoreGridItem {
  key: string;
  Icon: LucideIcon;
  accent: Accent;
  label: string;
  onClick: () => void;
}

/** 应用宫格：图标加短名，直接铺在页面上。 */
export function AppStoreGrid({ items, columns = 4 }: { items: AppStoreGridItem[]; columns?: number }) {
  return (
    <div className="grid" style={{ gridTemplateColumns: `repeat(${columns}, 1fr)`, gap: `${AS_SIZE.gridGap}px 8px`, padding: `0 ${AS_SPACE.gutter - 4}px` }}>
      {items.map((it) => (
        <button key={it.key} type="button" onClick={it.onClick} className="flex flex-col items-center gap-2 transition-opacity active:opacity-60">
          <AppStoreAppIcon Icon={it.Icon} accent={it.accent} size={AS_SIZE.gridIconSize} />
          <span className="max-w-full truncate text-[12px] text-token-primary">{it.label}</span>
        </button>
      ))}
    </div>
  );
}
