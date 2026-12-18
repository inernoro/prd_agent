import { Button } from '@/components/ui/button';
import type { ListReadError } from '@/lib/list-read';

export function ListReadErrorPanel({ error, onRetry }: { error: ListReadError; onRetry: () => void }) {
  const { httpStatus, requestId, resource } = error.failure;
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-4">
      <div className="min-w-0 text-sm">
        <p className="font-medium">{error.message}</p>
        {requestId && <p className="mt-1 text-xs text-muted-foreground">请求编号 <code>{requestId}</code></p>}
      </div>
      {httpStatus !== 401 && httpStatus !== 403 &&
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          {resource === 'projects' ? '重试加载项目' : '重试加载分支'}
        </Button>}
    </div>
  );
}
