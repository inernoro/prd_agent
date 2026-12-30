/*
 * 发布前的待建索引提醒：只提醒，不拦发布。
 * 数据来自各分支最近一次「待建索引」检查的摘要（GET /api/projects/:id/index-plan-summaries）；
 * 没检查过的分支不在这里出现——这里不替用户去连库。
 */
import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { apiRequest } from '@/lib/api';

interface Summary { branchId: string; branch: string; dbName: string; checkedAt: string; missing: number; ready: number; blocked: number }

export function PendingIndexReminder({ projectId }: { projectId: string }): JSX.Element | null {
  const [rows, setRows] = useState<Summary[]>([]);
  const [mobileExpanded, setMobileExpanded] = useState(false);
  useEffect(() => {
    let alive = true;
    setRows([]);
    setMobileExpanded(false);
    if (!projectId) return undefined;
    apiRequest<{ summaries: Summary[] }>(`/api/projects/${encodeURIComponent(projectId)}/index-plan-summaries`)
      .then((r) => { if (alive) setRows(r.summaries.filter((s) => s.missing > 0)); })
      .catch(() => { /* 提醒读不到不影响发布 */ });
    return () => { alive = false; };
  }, [projectId]);
  if (rows.length === 0) return null;
  const totalMissing = rows.reduce((sum, item) => sum + item.missing, 0);
  return (
    <div role="status" className="mb-3 rounded-md border border-warn/30 bg-warn-soft px-3 py-2 text-sm sm:mb-4 sm:px-3.5 sm:py-2.5" data-pending-index-reminder>
      {/* 手机默认收敛为单行紧凑提示，避免 6 行告警墙挤压环境卡片；桌面保持完整展开 */}
      <button
        type="button"
        aria-expanded={mobileExpanded}
        onClick={() => setMobileExpanded((open) => !open)}
        className="cds-touch-target flex w-full items-center justify-between gap-2 text-left text-xs font-medium text-foreground sm:hidden"
      >
        <span className="min-w-0 truncate">有 {rows.length} 条分支缺 {totalMissing} 条索引（不影响发布）</span>
        <span className="inline-flex shrink-0 items-center gap-0.5 text-warn">
          {mobileExpanded ? '收起' : '详情'}
          <ChevronDown className={`h-3.5 w-3.5 transition-transform ${mobileExpanded ? 'rotate-180' : ''}`} />
        </span>
      </button>
      <div className="hidden sm:block">有 {rows.length} 条分支的库还缺索引，发布不受影响，但上线后相关查询可能走全表扫描：</div>
      <ul className={`${mobileExpanded ? 'mt-1.5 block' : 'hidden'} space-y-0.5 text-xs text-muted-foreground sm:mt-1 sm:block`}>
        {rows.map((r) => (
          <li key={r.branchId}>
            {r.branch}（库 {r.dbName}）缺 {r.missing} 条，其中 {r.ready} 条可直接建
            {r.blocked ? `、${r.blocked} 条要先处理` : ''} · {new Date(r.checkedAt).toLocaleString('zh-CN')} 检查 ·
            到该分支详情的「MongoDB 待建索引」确认执行
          </li>
        ))}
      </ul>
    </div>
  );
}
