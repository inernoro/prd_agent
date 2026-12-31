import { RefreshCw } from 'lucide-react';
import './PageSkeleton.css';

const BAR_HEIGHTS = [24, 38, 18, 46, 30, 62, 52, 86, 40, 22, 58, 34, 44, 28, 72, 36];

/** 概览页结构化骨架：对齐日历消费、6 KPI、柱图与待办列，避免整页闪烁「正在读取…」。 */
export function OverviewSkeleton({ label = '正在加载概览数据' }: { label?: string }) {
  return (
    <div className="lg-skel-wrap is-a3" role="status" aria-busy="true" aria-label={label} data-a3="page-skeleton-overview">
      <div className="lg-skel-cal">
        {[0, 1, 2].map((i) => (
          <div key={i} className="lg-skel-cell-stack">
            <span className="lg-skel-line is-sm" style={{ width: '34%', animationDelay: `${i * 70}ms` }} />
            <span className="lg-skel-line is-lg" style={{ width: '56%', animationDelay: `${i * 70 + 40}ms` }} />
            <span className="lg-skel-line is-sm" style={{ width: '48%', animationDelay: `${i * 70 + 80}ms` }} />
          </div>
        ))}
      </div>

      <div className="lg-skel-kpis">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="lg-skel-kpi">
            <span className="lg-skel-line is-sm" style={{ width: '52%', animationDelay: `${i * 55}ms` }} />
            <span className="lg-skel-line is-lg" style={{ width: '74%', animationDelay: `${i * 55 + 35}ms` }} />
            <span className="lg-skel-line is-sm" style={{ width: '64%', animationDelay: `${i * 55 + 70}ms` }} />
          </div>
        ))}
      </div>

      <div className="lg-skel-ov-grid">
        <div>
          <span className="lg-skel-line" style={{ width: 96, marginBottom: 14 }} />
          <div className="lg-skel-bars">
            {BAR_HEIGHTS.map((h, i) => (
              <span
                key={i}
                className="lg-skel-bar"
                style={{ height: `${h}%`, animationDelay: `${(i % 6) * 65}ms` }}
              />
            ))}
          </div>
        </div>
        <div className="lg-skel-todo-list">
          <span className="lg-skel-line" style={{ width: 84, marginBottom: 4 }} />
          {[0, 1, 2].map((i) => (
            <div key={i} className="lg-skel-todo-row">
              <span className="lg-skel-line" style={{ width: `${72 + (i % 2) * 14}%`, animationDelay: `${i * 80}ms` }} />
              <span className="lg-skel-line is-sm" style={{ width: `${54 + (i % 3) * 12}%`, animationDelay: `${i * 80 + 40}ms` }} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** 列表/表格页结构化骨架：保留真实页头与工具栏位置，局部脉冲渐显。 */
export function TableSkeleton({
  rows = 8,
  columns = 5,
  withToolbar = false,
  a3 = false,
  label = '正在加载列表',
}: {
  rows?: number;
  columns?: number;
  withToolbar?: boolean;
  a3?: boolean;
  label?: string;
}) {
  const colTemplate = columns === 4
    ? 'minmax(0, 2.2fr) minmax(0, 1.5fr) minmax(0, 1fr) minmax(0, 0.9fr)'
    : columns === 6
      ? 'minmax(0, 2fr) minmax(0, 1.4fr) minmax(0, 1.2fr) minmax(0, 1fr) minmax(0, 0.9fr) minmax(0, 0.8fr)'
      : 'minmax(0, 2.2fr) minmax(0, 1.4fr) minmax(0, 1.1fr) minmax(0, 0.9fr) minmax(0, 0.9fr)';

  return (
    <div
      className={`lg-skel-wrap${a3 ? ' is-a3' : ' is-padded'}`}
      role="status"
      aria-busy="true"
      aria-label={label}
      data-a3="page-skeleton-table"
    >
      {withToolbar ? (
        <div className="lg-skel-toolbar">
          <span className="lg-skel-block" style={{ width: 230, height: 32 }} />
          <span className="lg-skel-block" style={{ width: 180, height: 32, animationDelay: '70ms' }} />
          <span className="lg-skel-block" style={{ width: 92, height: 32, animationDelay: '140ms' }} />
        </div>
      ) : null}

      <div className="lg-skel-table">
        <div className="lg-skel-tr is-head" style={{ gridTemplateColumns: colTemplate }}>
          {Array.from({ length: columns }).map((_, colIdx) => (
            <span
              key={colIdx}
              className="lg-skel-line is-sm"
              style={{ width: colIdx === 0 ? '42%' : '56%', opacity: 0.7 }}
            />
          ))}
        </div>
        {Array.from({ length: rows }).map((_, rowIdx) => (
          <div key={rowIdx} className="lg-skel-tr" style={{ gridTemplateColumns: colTemplate }}>
            <div className="lg-skel-cell-stack">
              <span
                className="lg-skel-line"
                style={{ width: `${56 + ((rowIdx * 13) % 30)}%`, animationDelay: `${rowIdx * 45}ms` }}
              />
              <span
                className="lg-skel-line is-sm"
                style={{ width: `${34 + ((rowIdx * 9) % 24)}%`, animationDelay: `${rowIdx * 45 + 30}ms` }}
              />
            </div>
            {Array.from({ length: columns - 1 }).map((__, colIdx) => (
              <span
                key={colIdx}
                className="lg-skel-line"
                style={{
                  width: `${44 + (((rowIdx + colIdx) * 17) % 38)}%`,
                  animationDelay: `${rowIdx * 45 + (colIdx + 1) * 28}ms`,
                }}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

/** 卡片/配置面板骨架：用于防中断检查、预算与用量、转接上游等结构。 */
export function CardsSkeleton({
  count = 4,
  a3 = false,
  label = '正在加载内容',
}: {
  count?: number;
  a3?: boolean;
  label?: string;
}) {
  return (
    <div
      className={`lg-skel-wrap${a3 ? ' is-a3' : ' is-padded'}`}
      role="status"
      aria-busy="true"
      aria-label={label}
      data-a3="page-skeleton-cards"
    >
      <div className="lg-skel-cards">
        {Array.from({ length: count }).map((_, i) => (
          <div key={i} className="lg-skel-card">
            <span className="lg-skel-line" style={{ width: '48%', animationDelay: `${i * 65}ms` }} />
            <span className="lg-skel-line is-lg" style={{ width: '68%', animationDelay: `${i * 65 + 35}ms` }} />
            <span className="lg-skel-line is-sm" style={{ width: '82%', animationDelay: `${i * 65 + 70}ms` }} />
            <span className="lg-skel-line is-sm" style={{ width: '58%', animationDelay: `${i * 65 + 105}ms` }} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** 标题旁轻量局部刷新状态：数据已在屏时静默后台同步，不闪烁整页。 */
export function InlineRefreshBadge({ label = '正在同步最新数据' }: { label?: string }) {
  return (
    <span className="lg-inline-refresh" role="status" aria-label={label} title={label} data-a3="inline-refresh">
      <RefreshCw size={13} aria-hidden="true" />
    </span>
  );
}
