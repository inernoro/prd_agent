import type { ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Search, X } from 'lucide-react';
import { cn } from '@/lib/cn';

/** 列表页的四件共用件：查找框、列表行、空状态、翻页。列表直接铺在页面上，行与行只隔一条细线。 */

export function SearchField({ value, onChange, placeholder, ariaLabel, className, dataTourId }: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel?: string;
  className?: string;
  dataTourId?: string;
}) {
  return (
    <div className={cn('relative w-full sm:w-[320px]', className)}>
      <Search size={14} aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-token-muted" />
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel ?? placeholder}
        data-tour-id={dataTourId}
        className="toolbar-fill h-[34px] w-full pl-9 pr-8 text-[13px] text-token-primary"
      />
      {value && (
        <button type="button" aria-label="清空搜索" onClick={() => onChange('')}
          className="absolute right-2 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-token-muted hover-text-primary">
          <X size={13} />
        </button>
      )}
    </div>
  );
}

export function ListRow({ title, meta, trailing, onClick, selected }: {
  title: ReactNode;
  /** 第二行的补充信息，按顺序用间隔点连起来；空值自动略过 */
  meta?: ReactNode[];
  trailing?: ReactNode;
  onClick?: () => void;
  selected?: boolean;
}) {
  const details = meta?.filter(Boolean) ?? [];
  const body = (
    <>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[14px] font-medium text-token-primary">{title || '未命名'}</div>
        {details.length > 0 && (
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-3 text-[12px] text-token-muted">
            {details.map((item, index) => <span key={index} className="truncate">{item}</span>)}
          </div>
        )}
      </div>
      {trailing && <div className="flex shrink-0 items-center gap-2 text-[12px]">{trailing}</div>}
    </>
  );
  return onClick
    ? <button type="button" className="list-row" data-active={selected || undefined} onClick={onClick}>{body}<ChevronRight size={15} aria-hidden className="shrink-0 text-token-muted" /></button>
    : <div className="list-row" data-active={selected || undefined}>{body}</div>;
}

export function EmptyState({ icon, title, description, action, className }: {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex min-h-[240px] flex-1 flex-col items-center justify-center gap-2 px-6 text-center', className)}>
      {icon && <div className="mb-1 text-token-muted">{icon}</div>}
      <p className="text-[15px] font-semibold text-token-primary">{title}</p>
      {description && <p className="max-w-[460px] text-[13px] leading-6 text-token-muted">{description}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function Pager({ page, totalPages, onChange }: { page: number; totalPages: number; onChange: (page: number) => void }) {
  if (totalPages <= 1) return null;
  const step = 'toolbar-fill inline-flex h-8 w-8 cursor-pointer items-center justify-center text-token-secondary disabled:cursor-not-allowed disabled:opacity-40';
  return (
    <nav aria-label="翻页" className="flex shrink-0 items-center gap-3 pt-4">
      <button type="button" className={step} aria-label="上一页" disabled={page <= 1} onClick={() => onChange(page - 1)}><ChevronLeft size={15} /></button>
      <span className="text-[13px] tabular-nums text-token-secondary">第 {page} / {totalPages} 页</span>
      <button type="button" className={step} aria-label="下一页" disabled={page >= totalPages} onClick={() => onChange(page + 1)}><ChevronRight size={15} /></button>
    </nav>
  );
}
