import type { ReactNode } from 'react';

/** 读写共用同一套行列顺序。手机上按行阅读，每个值旁边始终能找到列名。 */
export function MobileReportRows({ columns, rows, renderCell, actions }: {
  columns: string[];
  rows: string[][];
  renderCell?: (value: string, row: number, column: number, label: string) => ReactNode;
  actions?: (row: number) => ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-5">
      {rows.map((cells, row) => (
        <div key={row} className="min-w-0 space-y-3">
          {rows.length > 1 && (
            <div className="flex items-center justify-between gap-2 text-[13px] font-medium text-token-secondary">
              第 {row + 1} 行 {actions?.(row)}
            </div>
          )}
          <dl className="m-0 space-y-3">
            {cells.map((cell, column) => {
              const label = columns[column] || `列${column + 1}`;
              return (
                <div key={column} className="min-w-0 [overflow-wrap:anywhere]">
                  <dt className="mb-1 text-[13px] font-medium text-token-secondary">{label}</dt>
                  <dd className="m-0 whitespace-pre-wrap text-[15px] leading-relaxed text-token-primary">
                    {renderCell ? renderCell(cell, row, column, label) : cell || '—'}
                  </dd>
                </div>
              );
            })}
          </dl>
        </div>
      ))}
    </div>
  );
}
