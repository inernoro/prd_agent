import type { ReactNode } from 'react';

export interface BreakdownRow {
  label: string;
  value: number;
  /** 右边显示的文字，默认就是数字 */
  text?: string;
  /** 横条占满的比例（0 到 1）；不给就和这一组里最大的比 */
  ratio?: number;
}

/**
 * 一组数各占多少：名字、数字、一根横条。
 * 用普通元素画，颜色跟着深浅主题走。echarts 画在画布上，读不到主题变量，坐标轴会变成黑线。
 */
export function Breakdown({ title, rows, empty }: { title: ReactNode; rows: BreakdownRow[]; empty: string }) {
  const max = Math.max(...rows.map(row => row.value), 1);
  return (
    <section className="min-w-0">
      <h3 className="mb-3 text-[13px] font-semibold text-token-primary">{title}</h3>
      {rows.length === 0 ? <p className="text-[13px] leading-6 text-token-muted">{empty}</p> : (
        <ul className="flex flex-col gap-3">
          {rows.map((row, index) => {
            const ratio = row.ratio ?? row.value / max;
            return (
              <li key={`${row.label}-${index}`} className="min-w-0">
                <div className="flex items-baseline justify-between gap-3 text-[13px]">
                  <span className="truncate text-token-secondary">{row.label}</span>
                  <span className="shrink-0 tabular-nums text-token-primary">{row.text ?? row.value.toLocaleString()}</span>
                </div>
                <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-token-nested">
                  {ratio > 0 && <div className="h-full rounded-full" style={{ width: `${Math.max(Math.min(ratio, 1) * 100, 2)}%`, background: 'var(--text-muted)' }} />}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** 一排关键数字，不画盒子。给了 onClick 就能点进对应的列表。 */
export function FigureRow({ items }: { items: Array<{ label: string; value: number | string; onClick?: () => void }> }) {
  return (
    <div className="-mx-3 flex flex-wrap gap-y-2">
      {items.map(item => {
        const body = (
          <>
            <span className="block text-[26px] font-semibold leading-8 tabular-nums text-token-primary">{typeof item.value === 'number' ? item.value.toLocaleString() : item.value}</span>
            <span className="block text-[12px] text-token-muted">{item.label}</span>
          </>
        );
        return item.onClick
          ? <button key={item.label} type="button" onClick={item.onClick} className="min-w-[112px] cursor-pointer rounded-[10px] px-3 py-2 text-left hover-bg-soft">{body}</button>
          : <div key={item.label} className="min-w-[112px] px-3 py-2">{body}</div>;
      })}
    </div>
  );
}
