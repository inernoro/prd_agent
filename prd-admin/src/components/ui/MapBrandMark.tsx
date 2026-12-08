/** 折起来的地图，正面看就是一个 M。两侧是朝前的两页，中间两页退后半档。标签页图标和桌面图标由同一份图形导出。 */
export const MAP_MARK = {
  front: 'M5 7.4 10 12.8v12.8H5ZM27 7.4 22 12.8v12.8h5Z',
  back: 'm10 12.6 6 6.2v6.6l-6-6.2ZM22 12.6l-6 6.2v6.6l6-6.2Z',
} as const;

/** 导航顶上的品牌标识：直接画在页面上，不套底座。 */
export function MapBrandMark() {
  return (
    <span role="img" aria-label="MAP" data-testid="map-brand-mark" className="inline-flex">
      <MapMarkGlyph size={32} tone="var(--accent-primary)" />
    </span>
  );
}

/** 裸字形。只有一种颜色，深浅靠中间两页的透明度，放在任何底色和任何尺寸上都成立。 */
export function MapMarkGlyph({ size = 18, tone = 'currentColor', className }: { size?: number; tone?: string; className?: string }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} className={className} aria-hidden="true" style={{ flexShrink: 0 }} fill={tone}>
      <path d={MAP_MARK.back} opacity="0.5" />
      <path d={MAP_MARK.front} stroke={tone} strokeWidth="1.8" strokeLinejoin="round" />
    </svg>
  );
}
