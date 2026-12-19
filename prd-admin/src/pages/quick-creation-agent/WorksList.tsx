import { RelativeTime } from '@/components/ui/RelativeTime';
import { useMemo, useState } from 'react';
import { EmptyState, ListRow } from '@/components/design/ListPage';
import { Badge } from '@/components/design/Badge';
import { SegmentPills } from '@/components/design/SegmentPills';
import { StyleFrame } from './TemplateFrames';
import type { QcTemplate, QcWork } from './types';

type Filter = 'all' | 'active' | 'attention' | 'published';

export function inFilter(w: QcWork, filter: Filter) {
  if (filter === 'all') return true;
  if (filter === 'active') return w.status === 'paused' || w.status === 'queued' || w.status === 'running';
  if (filter === 'attention') return w.status !== 'paused' && (w.status === 'failed' || w.status === 'trial-ready' || w.publishStatus === 'failed');
  return w.publishStatus === 'done';
}

export function workStatus(w: QcWork): { label: string; variant: 'subtle' | 'success' | 'danger' | 'warning' | 'new' } {
  if (w.status === 'paused') return { label: '已暂停', variant: 'subtle' };
  if (w.status === 'queued') return { label: '排队中', variant: 'new' };
  if (w.status === 'running') return { label: '生成中', variant: 'new' };
  if (w.status === 'trial-ready') return { label: '试看待确认', variant: 'warning' };
  if (w.status === 'failed') return { label: '需要处理', variant: 'danger' };
  if (w.publishStatus === 'failed') return { label: '发布未完成', variant: 'warning' };
  if (w.publishStatus === 'done') return { label: '已发布', variant: 'success' };
  return { label: '已生成', variant: 'subtle' };
}

export function WorksList({ works, total, templates, onOpen, feedback }: {
  feedback?: React.ReactNode;
  works: QcWork[];
  total: number | null;
  templates: QcTemplate[];
  onOpen: (runId: string) => void;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const counts = useMemo(() => ({
    active: works.filter(w => inFilter(w, 'active')).length,
    attention: works.filter(w => inFilter(w, 'attention')).length,
    published: works.filter(w => inFilter(w, 'published')).length,
  }), [works]);
  const shown = works.filter(w => inFilter(w, filter));
  const tpl = (id: string) => templates.find(t => t.id === id);

  if (feedback) return <div data-qc="works">{feedback}</div>;
  return (
    <div className="flex w-full flex-col gap-2 px-2 pb-5 md:px-4" data-qc="works">
      <SegmentPills<Filter>
        ariaLabel="按状态筛选"
        className="max-w-full self-start"
        value={filter}
        onChange={setFilter}
        options={[
          { value: 'all', label: total != null && total > works.length ? '最近' : '全部', badge: works.length },
          { value: 'active', label: '进行中', badge: counts.active },
          { value: 'attention', label: '需要处理', badge: counts.attention },
          { value: 'published', label: '已发布', badge: counts.published },
        ]}
      />
      {shown.length > 0 ? (
        <ul className="m-0 list-none p-0">
          {shown.map(w => {
            const t = tpl(w.templateId);
            const st = workStatus(w);
            const portrait = w.kind === 'video' && w.aspect === 'portrait';
            const details = [w.kind === 'video' ? (portrait ? '竖屏视频' : '视频') : '网页', t?.name, w.summary].filter(Boolean).join(' · ');
            return (
              <li key={w.runId}>
                <ListRow onClick={() => onOpen(w.runId)}
                  title={<span data-run-id={w.runId} className="flex items-center gap-3" title={w.title}>
                    <span className="site-thumb flex aspect-video w-16 shrink-0 items-center justify-center md:w-24"
                      data-card-aspect={portrait ? 'portrait' : undefined}>
                      {w.posterUrl ? <img src={w.posterUrl} alt="" loading="lazy" className="block size-full object-contain" />
                        : t && <StyleFrame template={t} scene={1} />}
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate">{w.title}</span>
                      <span className="mt-0.5 block truncate text-xs font-normal text-token-secondary">{details}</span>
                    </span>
                  </span>}
                  trailing={<span className="flex items-center gap-4">
                    <span className="hidden text-xs text-token-muted md:inline"><RelativeTime value={w.updatedAt} refreshIntervalMs={0} /></span>
                    <Badge size="sm" variant={st.variant}>{st.label}</Badge>
                  </span>} />
              </li>
            );
          })}
        </ul>
      ) : <EmptyState title={works.length ? '这个分类下暂时没有作品' : '还没有作品'}
        description={works.length ? '切换到其他分类，查看已有作品。' : '点「新建」，用一份稿件制作网页或视频。'} />}
    </div>
  );
}
