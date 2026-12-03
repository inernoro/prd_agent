import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactNode } from 'react';

/** 目录宽度，单位 rem：跟着界面尺度走，不会在缩放档位之间独自变宽。 */
export const REPORT_NAV_WIDTH = { min: 18, max: 48, initial: 26, step: 1.5, key: 'cds-report-nav-width' } as const;
/** 正文至少留这么宽，窄窗口里目录拖到头也不会把报告挤没。 */
const READER_MIN = 26;

export function clampReportNavWidth(width: number, available = Infinity): number {
  const max = Math.max(REPORT_NAV_WIDTH.min, Math.min(REPORT_NAV_WIDTH.max, available - READER_MIN));
  return Number.isFinite(width) ? Math.round(Math.max(REPORT_NAV_WIDTH.min, Math.min(max, width)) * 100) / 100 : REPORT_NAV_WIDTH.initial;
}

function readSavedWidth(): number {
  try {
    const saved = localStorage.getItem(REPORT_NAV_WIDTH.key);
    return saved === null ? REPORT_NAV_WIDTH.initial : clampReportNavWidth(Number(saved));
  } catch { return REPORT_NAV_WIDTH.initial; }
}
function saveWidth(width: number): void {
  try { localStorage.setItem(REPORT_NAV_WIDTH.key, String(width)); } catch { /* 存不下只影响下次打开的宽度 */ }
}

/**
 * 报告目录与正文的左右分栏。中间整条空隙都是拖拽区，不再要用户去对准一条看不见的细线。
 * 宽度状态只留在这一层：拖动时 list / children 的元素引用不变，目录和报告不会跟着重渲染。
 */
export function ReportSplitPane({ list, children, reading = true, plain = false }: { list: ReactNode; children: ReactNode; /** 没在读报告时清单占满整页，没有分隔线可拖。 */ reading?: boolean; /** 概况是普通长页面，不需要左右分栏。 */ plain?: boolean }): JSX.Element {
  const pane = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; startX: number; startWidth: number; rem: number } | null>(null);
  const [width, setWidth] = useState(readSavedWidth);
  const [dragging, setDragging] = useState(false);
  const latest = useRef(width);

  const measure = (): { rem: number; available: number; current: number } => {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    return {
      rem,
      available: (pane.current?.clientWidth ?? Infinity) / rem,
      // 窄窗口里实际宽度可能小于保存值，从看得见的宽度起拖，才不会有一段拖不动的空程。
      current: (pane.current?.firstElementChild?.getBoundingClientRect().width ?? latest.current * rem) / rem,
    };
  };
  const apply = (next: number): void => { latest.current = next; setWidth(next); };

  const finish = (): void => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
    saveWidth(latest.current);
  };
  useEffect(() => {
    if (!dragging) return;
    const { cursor, userSelect } = document.body.style;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    return () => { document.body.style.cursor = cursor; document.body.style.userSelect = userSelect; };
  }, [dragging]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    const { rem, current } = measure();
    drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: current, rem };
    setDragging(true);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    apply(clampReportNavWidth(active.startWidth + (event.clientX - active.startX) / active.rem, measure().available));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const { available, current } = measure();
    const next = event.key === 'ArrowLeft' ? current - REPORT_NAV_WIDTH.step
      : event.key === 'ArrowRight' ? current + REPORT_NAV_WIDTH.step
        : event.key === 'Home' ? REPORT_NAV_WIDTH.min
          : event.key === 'End' ? REPORT_NAV_WIDTH.max
            : null;
    if (next === null) return;
    event.preventDefault();
    apply(clampReportNavWidth(next, available));
    saveWidth(latest.current);
  };

  return (
    <div ref={pane} className={plain ? undefined : 'relative flex min-h-0 flex-1 flex-col lg:flex-row'} style={{ '--report-nav-width': `min(${width}rem, max(${REPORT_NAV_WIDTH.min}rem, 100% - ${READER_MIN}rem))` } as CSSProperties}>
      {list}
      {list && reading ? <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="调整报告目录宽度"
          aria-valuemin={REPORT_NAV_WIDTH.min}
          aria-valuemax={REPORT_NAV_WIDTH.max}
          aria-valuenow={Math.round(width)}
          title="拖动调整目录宽度，双击恢复默认"
          data-dragging={dragging || undefined}
          className="group relative z-10 -mx-[0.45rem] hidden w-[0.9rem] shrink-0 cursor-col-resize touch-none justify-center outline-none lg:flex"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={finish}
          onPointerCancel={finish}
          onLostPointerCapture={finish}
          onDoubleClick={() => { apply(REPORT_NAV_WIDTH.initial); saveWidth(REPORT_NAV_WIDTH.initial); }}
          onKeyDown={onKeyDown}
        >
          {/* 整个验收中心只保留这一条线：它是唯一需要动手的边界。 */}
          <span aria-hidden="true" className="h-full w-px bg-[hsl(var(--hairline))] transition-all group-hover:w-[3px] group-hover:bg-primary/60 group-focus-visible:w-[3px] group-focus-visible:bg-primary group-data-[dragging]:w-[3px] group-data-[dragging]:bg-primary" />
        </div> : null}
      {children}
      {/* 正文是沙箱 iframe，指针滑进去事件就归它了；拖动期间盖一层，宽度才跟得住手。 */}
      {dragging ? <div aria-hidden="true" className="fixed inset-0 z-[90] cursor-col-resize" /> : null}
    </div>
  );
}
