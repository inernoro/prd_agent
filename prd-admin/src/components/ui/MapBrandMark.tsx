/** M 同时是一条带三个节点的路径，表达“从目标到智能体再到结果”。只用主题 token，深浅皮肤同一结构。 */
export const MAP_MARK_PATH = 'M7.5 23.5V9.5L16 19l8.5-9.5v14';

/** 导航顶上的品牌标识：直接画在页面上，不套底座。 */
export function MapBrandMark() {
  return (
    <span role="img" aria-label="MAP" data-testid="map-brand-mark" className="inline-flex">
      <MapMarkGlyph size={30} tone="var(--accent-primary)" />
    </span>
  );
}

/**
 * 品牌标的裸字形：只有 M 与三个节点，没有外面那枚圆角底片。
 *
 * 抽出来是因为它现在有第二个宿主——访客页那枚会形变的提问坞，在胶囊/长条里
 * 塞不下 32px 的底片。路径数据只许有一份：抄一遍的下场是哪天改了品牌标，
 * 另一处还是旧形状，而两边看着都「对」。
 */
export function MapMarkGlyph({
  size = 18, tone = 'currentColor', nodes = true, className,
}: {
  size?: number;
  /** M 那一笔的颜色。默认继承，长条里给 accent，胶囊里给按钮前景色 */
  tone?: string;
  /** 三个节点点。尺寸很小时（≤14px）点会糊成一团，那时传 false */
  nodes?: boolean;
  className?: string;
}) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} className={className} aria-hidden="true" style={{ flexShrink: 0 }}>
      <path
        d={MAP_MARK_PATH}
        fill="none"
        stroke={tone}
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {nodes && (
        <>
          <circle cx="7.5" cy="9.5" r="2" fill="var(--semantic-info-text)" />
          <circle cx="16" cy="19" r="2" fill="var(--semantic-success-text)" />
          <circle cx="24.5" cy="9.5" r="2" fill="var(--launcher-theme-icon)" />
        </>
      )}
    </svg>
  );
}
