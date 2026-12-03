import './siteListView.css';
import { useEffect, useRef, type ReactNode } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';

/**
 * 列表视图的框架：表头 + 分组。行由 SiteListItem 渲染，列宽都取自 siteListView.css 的同一份定义。
 */

type ListColumn = {
  key: string;
  label: string;
  className?: string;
  align?: 'end';
  /** 点表头依次切换的排序值；值来自页面已有的排序选项，表头不另造一套 */
  sorts?: readonly string[];
};

const LIST_COLUMNS: readonly ListColumn[] = [
  { key: 'name', label: '名称', sorts: ['title'] },
  { key: 'share', label: '分享', className: 'site-list__col-share' },
  { key: 'visits', label: '访问', className: 'site-list__col-visits', align: 'end', sorts: ['most-viewed'] },
  { key: 'size', label: '大小', className: 'site-list__col-size', align: 'end', sorts: ['largest'] },
  { key: 'time', label: '创建', className: 'site-list__col-time', align: 'end', sorts: ['newest', 'oldest'] },
];
const ASCENDING_SORTS = new Set(['title', 'oldest']);

export function SiteListView({ sort, onSort, total, selectedCount, selecting, onToggleAll, children }: {
  sort: string;
  onSort: (value: string) => void;
  total: number;
  selectedCount: number;
  selecting: boolean;
  onToggleAll: () => void;
  children: ReactNode;
}) {
  const all = useRef<HTMLInputElement>(null);
  const partial = selectedCount > 0 && selectedCount < total;
  useEffect(() => { if (all.current) all.current.indeterminate = partial; }, [partial]);
  return (
    <div className="site-list" data-selecting={selecting || selectedCount > 0}>
      <div className="site-list__grid">
        <div className="site-list__head" data-no-drag>
          <input ref={all} type="checkbox" className="site-list__check" data-site-select-all
            checked={total > 0 && selectedCount === total} onChange={onToggleAll}
            aria-label={selectedCount === total ? '取消全选' : '全选当前列表'} />
          <span aria-hidden />
          {LIST_COLUMNS.map((column) => {
            const active = !!column.sorts?.includes(sort);
            const className = `${column.className ?? ''} ${column.align === 'end' ? 'site-list__num' : ''}`;
            if (!column.sorts) return <span key={column.key} className={className}>{column.label}</span>;
            const next = column.sorts[(column.sorts.indexOf(sort) + 1) % column.sorts.length];
            const Arrow = ASCENDING_SORTS.has(sort) ? ArrowUp : ArrowDown;
            return (
              <span key={column.key} className={className}>
                <button type="button" className="site-list__sort" data-active={active} data-sort-column={column.key}
                  aria-label={`按${column.label}排序`} aria-pressed={active} onClick={() => onSort(next)}>
                  {column.label}{active && <Arrow size={11} aria-hidden />}
                </button>
              </span>
            );
          })}
          <span aria-hidden />
        </div>
        {children}
      </div>
    </div>
  );
}

export function SiteListGroup({ icon, label, count, children }: {
  icon: ReactNode;
  label: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <section className="site-list__group" aria-label={`${label}，${count} 个`}>
      <div className="site-list__group-head">
        {icon}<span className="truncate">{label}</span><span className="site-list__group-count">{count}</span>
      </div>
      {children}
    </section>
  );
}

/** 列表里的时间：当天写几小时前，一周内按自然日写「昨天 / 几天前」，今年只写月日，往年写到日。完整时刻放在悬停提示里。 */
export function formatListDate(value: string, now = new Date()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((dayStart(now) - dayStart(date)) / 86_400_000);
  if (days <= 0) {
    const minutes = Math.floor((now.getTime() - date.getTime()) / 60_000);
    if (minutes < 1) return '刚刚';
    return minutes < 60 ? `${minutes} 分钟前` : `${Math.floor(minutes / 60)} 小时前`;
  }
  if (days === 1) return '昨天';
  if (days < 7) return `${days} 天前`;
  const monthDay = `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return date.getFullYear() === now.getFullYear() ? monthDay : `${date.getFullYear()}-${monthDay}`;
}
