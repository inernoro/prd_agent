import { Inbox, ChevronLeft, ChevronRight } from 'lucide-react';
import { usePrReviewStore } from './usePrReviewStore';
import { PrItemCard } from './PrItemCard';
import { MapSpinner, MapSectionLoader } from '@/components/ui/VideoLoader';

/**
 * PR 记录列表 + 分页。列表为空/加载中有专门状态。
 */
export function PrItemList() {
  const items = usePrReviewStore((s) => s.items);
  const total = usePrReviewStore((s) => s.total);
  const page = usePrReviewStore((s) => s.page);
  const pageSize = usePrReviewStore((s) => s.pageSize);
  const listLoading = usePrReviewStore((s) => s.listLoading);
  const loadItems = usePrReviewStore((s) => s.loadItems);
  const authStatus = usePrReviewStore((s) => s.authStatus);

  if (!authStatus?.connected) {
    return (
      <div className="flex min-h-[280px] flex-col items-center justify-center gap-3 text-[13px] text-token-muted">
        <Inbox size={32} className="text-token-muted" />
        <div>请先连接 GitHub 账号，然后即可添加并审查任意有访问权限的 PR</div>
      </div>
    );
  }

  if (listLoading && items.length === 0) {
    return (
      <div>
        <MapSectionLoader text="加载列表..." />
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="flex min-h-[280px] flex-col items-center justify-center gap-3 text-[13px] text-token-muted">
        <Inbox size={32} className="text-token-muted" />
        <div className="max-md:hidden">还没有添加任何 PR——在左侧粘贴 GitHub PR 链接即可开始</div>
        <div className="md:hidden">点加号，选择“添加 PR”并粘贴 GitHub 链接</div>
      </div>
    );
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="space-y-3 max-md:space-y-0">
      <div className="flex items-center justify-between px-1">
        <div className="text-xs text-token-muted max-md:hidden">共 {total} 条</div>
        {listLoading && (
          <div className="flex items-center gap-1 text-xs text-token-muted">
            <MapSpinner size={12} />
            刷新中
          </div>
        )}
      </div>

      {items.map((item) => (
        <PrItemCard key={item.id} item={item} />
      ))}

      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-2 pt-2">
          <button
            type="button"
            aria-label="上一页"
            onClick={() => void loadItems(page - 1)}
            disabled={page <= 1 || listLoading}
            className="p-2 max-md:p-3.5 rounded-lg bg-token-nested text-token-secondary hover-bg-soft disabled:opacity-30 transition"
          >
            <ChevronLeft size={16} />
          </button>
          <span className="text-xs text-token-secondary px-3">
            第 {page} / {totalPages} 页
          </span>
          <button
            type="button"
            aria-label="下一页"
            onClick={() => void loadItems(page + 1)}
            disabled={page >= totalPages || listLoading}
            className="p-2 max-md:p-3.5 rounded-lg bg-token-nested text-token-secondary hover-bg-soft disabled:opacity-30 transition"
          >
            <ChevronRight size={16} />
          </button>
        </div>
      )}
    </div>
  );
}
