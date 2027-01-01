/**
 * 体验全景热力图（squarified treemap）：把系统接口面铺成一张地图。
 * 每块=一个端点，面积=访问量。正常的块只是一块浅底，颜色只留给报错（红）和等待过久（黄），
 * 一眼看到的就是要处理的地方。点击痛点块 → 下钻联动到下方痛点榜对应行。
 * 数据源：GET /api/team-activity/experience-map（与 insights 同源 apirequestlogs，target 同口径）。
 */
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { SegmentPills } from '@/components/design/SegmentPills';
import { GlassCard } from '@/components/design';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import type { ExperienceMapGroup, ExperienceMapLeaf, TeamActivityExperienceMapData } from '@/services/contracts/teamActivity';

// 量到容器真实像素前的回退尺寸（SSR / ResizeObserver 首帧）。运行时 viewBox 用容器真实像素，
// 使 viewBox 宽高比恒等于容器 → preserveAspectRatio="meet" 退化为恒等变换 → treemap 永远铺满整格、零 letterbox。
const VW_FALLBACK = 1000;
const VH_FALLBACK = 560;
const PAD = 3;
const HDR = 14;

const ERR = 'var(--semantic-danger-text)';
const SLOW = 'var(--semantic-warning-text)';
const CELL_FILL = {
  error: 'color-mix(in srgb, var(--semantic-danger-text) 26%, transparent)',
  slow: 'color-mix(in srgb, var(--semantic-warning-text) 20%, transparent)',
} as const;
// 换时间窗时块「生长」补间：几何尺寸/位置平滑过渡到新值，让用户看见谁在长大/缩小
const MORPH = 'x .8s cubic-bezier(.45,0,.2,1), y .8s cubic-bezier(.45,0,.2,1), width .8s cubic-bezier(.45,0,.2,1), height .8s cubic-bezier(.45,0,.2,1)';

type Rect = { x: number; y: number; w: number; h: number };
type Placed<T> = T & { rect: Rect };

function worstRatio(row: { value: number }[], side: number, scale: number): number {
  const areas = row.map((r) => r.value * scale);
  const sum = areas.reduce((a, b) => a + b, 0);
  const mx = Math.max(...areas);
  const mn = Math.min(...areas);
  return Math.max((side * side * mx) / (sum * sum), (sum * sum) / (side * side * mn));
}

/** 标准 squarified treemap：把 items 按 value 比例铺满 rect，返回带 rect 的副本 */
function squarify<T extends { value: number }>(items: T[], rect: Rect): Placed<T>[] {
  const sorted = items
    .filter((i) => i.value > 0)
    .map((i) => ({ ...i }))
    .sort((a, b) => b.value - a.value) as Placed<T>[];
  const out: Placed<T>[] = [];
  const free: Rect = { ...rect };
  let freeTotal = sorted.reduce((s, i) => s + i.value, 0);
  let i = 0;
  while (i < sorted.length && freeTotal > 0 && free.w > 0.5 && free.h > 0.5) {
    const scale = (free.w * free.h) / freeTotal;
    const side = Math.min(free.w, free.h);
    const row: Placed<T>[] = [sorted[i]];
    let last = worstRatio(row, side, scale);
    let j = i + 1;
    while (j < sorted.length) {
      row.push(sorted[j]);
      const w = worstRatio(row, side, scale);
      if (w > last) {
        row.pop();
        break;
      }
      last = w;
      j++;
    }
    const rowVal = row.reduce((s, r) => s + r.value, 0);
    const rowArea = rowVal * scale;
    if (free.w >= free.h) {
      const colW = rowArea / free.h;
      let yy = free.y;
      row.forEach((r) => {
        const rh = (r.value * scale) / colW;
        r.rect = { x: free.x, y: yy, w: colW, h: rh };
        yy += rh;
        out.push(r);
      });
      free.x += colW;
      free.w -= colW;
    } else {
      const rowH = rowArea / free.w;
      let xx = free.x;
      row.forEach((r) => {
        const rw = (r.value * scale) / rowH;
        r.rect = { x: xx, y: free.y, w: rw, h: rowH };
        xx += rw;
        out.push(r);
      });
      free.y += rowH;
      free.h -= rowH;
    }
    freeTotal -= rowVal;
    i = j;
  }
  return out;
}

type LeafCell = {
  group: ExperienceMapGroup;
  leaf: ExperienceMapLeaf;
  rect: Rect;
};

// 手机上的分区标题与告警共用一行。中文占一个字宽，数字和小写拉丁字母通常更窄。
function fitMapLabel(value: string, width: number, size: number) {
  let remaining = width;
  let result = '';
  for (const char of value) {
    remaining -= (/[a-z0-9 ._-]/.test(char) ? 0.68 : 1.05) * size;
    if (remaining < 0) return Array.from(result).slice(0, -1).join('') + '…';
    result += char;
  }
  return result;
}

export function ExperienceMap({
  data,
  loading,
  onSelectTarget,
  fullscreen = false,
  initialMode = 'all',
  onRequestFullscreen,
  onExitFullscreen,
  headerExtra,
}: {
  data: TeamActivityExperienceMapData | null;
  loading: boolean;
  onSelectTarget?: (target: string, fallback: { label: string; metric: string; kind?: string }) => void;
  /** 全屏态：放大视口 + 显示更多标签层级（块更大、标签阈值放宽） */
  fullscreen?: boolean;
  initialMode?: 'all' | 'pain';
  /** 非全屏时点右上角「全屏」按钮触发（父组件挂全屏浮层） */
  onRequestFullscreen?: () => void;
  /** 全屏态点「退出全屏」按钮触发 */
  onExitFullscreen?: () => void;
  /** 头部右侧额外控件（四图仪表盘里注入 热力图⇄站点地图 子切换器） */
  headerExtra?: ReactNode;
}) {
  // 两个范围模式：all=全域(全部端点按访问量) / pain=痛点(只看病灶，按问题严重度放大)
  const isMobile = useIsMobile();
  const [mode, setMode] = useState(initialMode);
  // aspect-aware：量出 SVG 容器真实像素宽高比，让 treemap 布局高度跟容器同比例铺满，消除上下 letterbox 空白。
  // ResizeObserver 量到前用回退值（避免 SSR/首帧白屏）。
  const [boxDims, setBoxDims] = useState<{ w: number; h: number } | null>(null);
  const roRef = useRef<ResizeObserver | null>(null);
  // 用「回调 ref」而非 useLayoutEffect(deps=[fullscreen]) 来测量：首屏会先渲染 loader 早退（此时 SVG 容器还没挂载），
  // effect 跑在 el=null 上直接 bail，且依赖不变后不会重跑 → boxDims 永远是 null → 回退到 1000×560 比例 →
  // preserveAspectRatio="meet" 把 treemap 装进信箱框、四周留白（时填满时不填满的随机感即源于此）。
  // 回调 ref 保证「容器一挂载即测量并 observe，一卸载即 disconnect」，根治该 letterbox。
  const measureBoxRef = useCallback((el: HTMLDivElement | null) => {
    roRef.current?.disconnect();
    roRef.current = null;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 4 && r.height > 4) {
        setBoxDims((prev) => (prev && Math.abs(prev.w - r.width) < 1 && Math.abs(prev.h - r.height) < 1 ? prev : { w: Math.round(r.width), h: Math.round(r.height) }));
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    roRef.current = ro;
  }, []);
  // 像素级 viewBox：viewBox 宽高 = 容器真实像素，使 viewBox 宽高比恒等于容器宽高比，
  // preserveAspectRatio="meet" 退化为恒等变换 → treemap 永远铺满整格、零 letterbox、无拉伸变形。
  const VW = boxDims?.w ?? VW_FALLBACK;
  const VH = boxDims?.h ?? VH_FALLBACK;
  const layout = useMemo(() => {
    if (!data || data.groups.length === 0) return { cells: [] as LeafCell[], groupRects: [] as Placed<ExperienceMapGroup>[] };
    let srcGroups = data.groups;
    if (mode === 'pain') {
      // 痛点模式：只留病灶端点，面积改用「问题严重度」(访问量 × 报错/慢率 ≈ 坏请求数)，让病灶占满画布
      srcGroups = data.groups
        .map((g) => {
          const leaves = g.leaves
            .filter((l) => l.status === 'error' || l.status === 'slow')
            .map((l) => ({ ...l, value: Math.max(1, Math.round(l.value * Math.max(l.errorRate, l.slowRate))) }));
          return { ...g, leaves, value: leaves.reduce((s, l) => s + l.value, 0) };
        })
        .filter((g) => g.leaves.length > 0);
    }
    if (srcGroups.length === 0) return { cells: [] as LeafCell[], groupRects: [] as Placed<ExperienceMapGroup>[] };
    const groupRects = squarify(srcGroups, { x: PAD, y: PAD, w: VW - PAD * 2, h: VH - PAD * 2 });
    const cells: LeafCell[] = [];
    groupRects.forEach((g) => {
      const inner: Rect = { x: g.rect.x + 2, y: g.rect.y + HDR, w: g.rect.w - 4, h: g.rect.h - HDR - 2 };
      if (inner.w < 4 || inner.h < 4) return;
      const placed = squarify(g.leaves, inner);
      placed.forEach((lf) => {
        cells.push({ group: g, leaf: lf, rect: lf.rect });
      });
    });
    return { cells, groupRects };
  }, [data, mode, VW, VH]);

  if (loading && !data) {
    return (
      <GlassCard className="h-full" style={{ minHeight: 320 }}>
        <div className="h-full flex items-center justify-center">
          <MapSectionLoader text="正在铺设体验全景热力图…" />
        </div>
      </GlassCard>
    );
  }

  if (!data || data.groups.length === 0) return null;

  // 放宽标签阈值让更多（含较小）块也显示标题——「标题显示不下就铺满」（按宽度截断到能放下的字数，不外溢）
  const labelMinW = fullscreen ? 26 : 30;
  const labelMinH = fullscreen ? 13 : 15;
  const subLabelMinH = fullscreen ? 26 : 32;
  const grpMinW = fullscreen ? 54 : 70;
  const grpMinH = fullscreen ? 24 : 30;

  return (
    <>
      <GlassCard
        className="overflow-hidden h-full flex flex-col"
        style={fullscreen ? { padding: 0, height: '100%', minHeight: 0 } : { padding: 0, minHeight: 0 }}
      >
        {/* 卡头：手机端单行横滚（mobile-first-density：控制条不换行不堆叠），sm 起恢复左右两端布局。
            实时扫描中 chip 与图例手机端隐藏——小屏寸土寸金，颜色语义由块色自明。 */}
        <div className="flex flex-row items-center gap-2 overflow-x-auto sm:overflow-visible sm:justify-between px-3 sm:px-4 pt-3 pb-2 shrink-0" style={{ overscrollBehavior: 'contain' }}>
          <span className="text-[13px] font-semibold text-token-primary inline-flex items-center gap-2.5 shrink-0 sm:min-w-0 sm:flex-wrap">
            <span className="whitespace-nowrap">{isMobile && fullscreen ? '热力图' : '体验全景热力图'}</span>
            <span className="hidden sm:inline text-[11px] text-token-muted font-normal whitespace-nowrap">
              {mode === 'all' ? '面积是访问量，有颜色的要处理' : '面积是严重程度，点一块看明细'}
            </span>
          </span>
          <div className="flex items-center gap-2.5 sm:gap-3.5 text-[11px] text-token-secondary flex-nowrap shrink-0 sm:shrink sm:flex-wrap sm:min-w-0">
            <SegmentPills
              dense
              ariaLabel="端点范围"
              options={[{ value: 'all', label: '全域' }, { value: 'pain', label: '痛点' }]}
              value={mode}
              onChange={setMode}
            />
            {headerExtra ? <span className="shrink-0">{headerExtra}</span> : null}
            <span className="hidden sm:inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
              <i className="w-2.5 h-2.5 rounded-sm" style={{ background: CELL_FILL.error }} />报错
            </span>
            <span className="hidden sm:inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
              <i className="w-2.5 h-2.5 rounded-sm" style={{ background: CELL_FILL.slow }} />等待过久
            </span>
            {fullscreen ? (
              onExitFullscreen ? (
                <button
                  type="button"
                  onClick={onExitFullscreen}
                  title="退出全屏（ESC）"
                  aria-label="退出全屏"
                  style={isMobile ? { width: 44, height: 44 } : undefined}
                  className="inline-flex items-center justify-center w-7 h-7 rounded-md bg-token-nested text-token-secondary hover-text-primary transition-colors cursor-pointer"
                >
                  <Minimize2 size={14} />
                </button>
              ) : null
            ) : onRequestFullscreen ? (
              <button
                type="button"
                onClick={onRequestFullscreen}
                title="全屏放大热力图"
                className="inline-flex items-center justify-center w-7 h-7 rounded-md bg-token-nested text-token-secondary hover-text-primary transition-colors cursor-pointer"
              >
                <Maximize2 size={14} />
              </button>
            ) : null}
          </div>
        </div>
        <div
          ref={measureBoxRef}
          className={`px-2 pb-2 flex-1 min-h-0 flex flex-col${fullscreen ? '' : ' voc-map-body'}`}
        >
          {layout.groupRects.length === 0 ? (
            <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 text-center">
                            <span className="text-sm text-semantic-success">当前范围内没有痛点</span>
              <span className="text-[12px] text-token-muted">系统体验健康，切回「全域」看全部端点</span>
            </div>
          ) : (
          <svg
            viewBox={`0 0 ${VW} ${VH}`}
            preserveAspectRatio="xMidYMid meet"
            style={{ width: '100%', flex: 1, minHeight: 0, height: '100%', display: 'block' }}
          >
            {/* 分区标签 */}
            {layout.groupRects.map((g) => (
              <g key={`grp-${g.key}`}>
                {g.rect.w > grpMinW && g.rect.h > grpMinH ? (
                  <text
                    x={g.rect.x + 5}
                    y={g.rect.y + 11}
                    style={{
                      fill: 'var(--viz-label)',
                      fontSize: 10.5,
                      fontWeight: 700,
                      letterSpacing: '0.3px',
                    }}
                  >
                    {isMobile
                      ? fitMapLabel(g.label, g.rect.w - 10 - (g.errorLeaves + g.slowLeaves ? (g.rect.w < 108 ? 37 : 54) : 0), 10.5)
                      : g.label}
                    {g.errorLeaves + g.slowLeaves > 0 ? (
                      <tspan style={{ fill: g.errorLeaves > 0 ? ERR : SLOW, fontSize: 9.5 }}>
                        {'  '}
                        {isMobile && g.rect.w < 108 ? `告警 ${g.errorLeaves + g.slowLeaves}` : `${g.errorLeaves + g.slowLeaves} 处告警`}
                      </tspan>
                    ) : null}
                  </text>
                ) : null}
              </g>
            ))}
            {/* 叶子块体 */}
            {layout.cells.map((c) => {
              const r = c.rect;
              if (r.w < 1 || r.h < 1) return null;
              const isPain = c.leaf.status === 'error' || c.leaf.status === 'slow';
              const hasBurst = c.leaf.burstPct != null && c.leaf.burstPct >= 50;
              const fill = c.leaf.status === 'error' || c.leaf.status === 'slow' ? CELL_FILL[c.leaf.status] : 'var(--nested-block-bg)';
              const ink = c.leaf.status === 'error' ? ERR : c.leaf.status === 'slow' ? SLOW : 'var(--text-secondary)';
              const showLabel = r.w > labelMinW && r.h > labelMinH;
              const clickable = isPain && !!onSelectTarget;
              return (
                <g key={c.leaf.target} style={{ cursor: clickable ? 'pointer' : 'default' }} onClick={clickable ? () => onSelectTarget!(c.leaf.target, { label: `${c.group.label} · ${c.leaf.label}`, metric: c.leaf.metric, kind: c.leaf.status === 'error' ? 'api-error' : c.leaf.status === 'slow' ? 'slow-endpoint' : undefined }) : undefined}>
                  <title>{`${c.group.label} · ${c.leaf.label}\n${c.leaf.target}\n${c.leaf.metric}`}</title>
                  <rect
                    rx={Math.min(12, r.w / 5, r.h / 5)}
                    style={{
                      x: `${r.x + 2}px`,
                      y: `${r.y + 2}px`,
                      width: `${Math.max(0, r.w - 4)}px`,
                      height: `${Math.max(0, r.h - 4)}px`,
                      fill,
                      transition: `${MORPH}, fill .5s ease`,
                    }}
                  />
                  {showLabel ? (() => {
                    // 「铺满」：窄块用更小字号 + 按可用宽度截断到放得下的字数（多余省略号），标题不外溢到邻块
                    const labelFont = r.w < 56 ? 10 : 11;
                    const maxChars = Math.max(1, Math.floor((r.w - 8) / (labelFont * 0.6)));
                    const full = c.leaf.label ?? '';
                    const text = isMobile ? fitMapLabel(full, r.w - 10, labelFont) : full.length > maxChars ? `${full.slice(0, Math.max(1, maxChars - 1))}…` : full;
                    return (
                      <text
                        x={r.x + 5}
                        y={r.y + (labelFont < 10 ? 13 : 14)}
                        style={{ fill: ink, fontSize: labelFont, fontWeight: isPain ? 600 : 400 }}
                      >
                        {text}
                      </text>
                    );
                  })() : null}
                  {isPain && showLabel && r.h > subLabelMinH ? (
                    <text
                      x={r.x + 5}
                      y={r.y + 26}
                      style={{ fill: ink, fontSize: 10 }}
                    >
                      {hasBurst && r.h > 30 && (!isMobile || r.w > 96)
                        ? `突增 +${c.leaf.burstPct}%`
                        : c.leaf.status === 'error'
                          ? '报错'
                          : '慢'}
                    </text>
                  ) : null}
                </g>
              );
            })}
          </svg>
          )}
        </div>
      </GlassCard>
      <style>{`
        /* 非全屏地图体：grid 格内靠 flex 拉满格子高度（等高仪表盘）。给一个 min-height 兜底，
           确保移动单图（无 grid 撑高）/ 桌面格也不会塌成只剩头部。 */
        .voc-map-body { min-height: 320px; }
        /* 窄屏：让地图长满首屏主要高度（≈视口 66%），吃掉卡片下方空白、块也看得清点得到
           （呼应 mobile-first-density 规则：内容占视口≥60%）。 */
        @media (max-width: 639px) {
          .voc-map-body { min-height: 340px; height: min(66vh, 600px); }
        }
      `}</style>
    </>
  );
}
