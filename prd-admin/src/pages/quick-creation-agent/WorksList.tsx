import { useMemo, useState } from 'react';
import { ChevronRight, Globe, PlayCircle, Plus } from 'lucide-react';
import { Badge } from '@/components/design/Badge';
import { Button } from '@/components/design/Button';
import { SegmentPills } from '@/components/design/SegmentPills';
import { RelativeTime } from '@/components/ui/RelativeTime';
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

export function WorksList({ works, total, templates, onOpen, onCreate }: {
  works: QcWork[];
  total: number | null;
  templates: QcTemplate[];
  onOpen: (runId: string) => void;
  onCreate: () => void;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const counts = useMemo(() => ({
    active: works.filter(w => inFilter(w, 'active')).length,
    attention: works.filter(w => inFilter(w, 'attention')).length,
    published: works.filter(w => inFilter(w, 'published')).length,
  }), [works]);
  const shown = works.filter(w => inFilter(w, filter));
  const tpl = (id: string) => templates.find(t => t.id === id);

  return (
    <div className="mx-auto flex w-full max-w-[1100px] flex-col gap-4 px-4 py-5 md:px-8 md:py-7" data-qc="works">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[12px] text-token-muted">快速创作 · 我的作品</div>
          <h1 className="m-0 mt-1 text-[20px] font-semibold text-token-primary">创作任务{total != null ? ` · ${total}` : ''}</h1>
          <p className="mb-0 mt-1 text-xs text-token-secondary">此环境的网页、视频和待确认试看。成片可在视频库单独查看。</p>
        </div>
        <Button variant="primary" className="max-md:min-h-11" onClick={onCreate}><Plus size={15} />新建</Button>
      </div>
      <SegmentPills<Filter>
        ariaLabel="按状态筛选"
        className="self-start"
        value={filter}
        onChange={setFilter}
        options={[
          { value: 'all', label: total != null && total > works.length ? '最近' : '全部', badge: works.length },
          { value: 'active', label: '进行中', badge: counts.active },
          { value: 'attention', label: '需要处理', badge: counts.attention },
          { value: 'published', label: '已发布', badge: counts.published },
        ]}
      />
      <ul className="m-0 list-none divide-y divide-[var(--border-faint)] overflow-hidden rounded-[var(--radius-card)] border border-token-subtle bg-[var(--bg-card)] p-0">
        {shown.map(w => {
          const t = tpl(w.templateId);
          const st = workStatus(w);
          const portrait = w.kind === 'video' && w.aspect === 'portrait';
          return (
            <li key={w.runId}>
              <button type="button" data-run-id={w.runId} onClick={() => onOpen(w.runId)} className="flex min-h-[64px] w-full items-center gap-3 px-3 py-2.5 text-left hover-bg-soft md:px-4">
                <span className="flex w-[88px] shrink-0 justify-center md:w-[104px]">
                  <span data-card-aspect={portrait ? 'portrait' : undefined}
                    className={`relative block overflow-hidden rounded-md border border-token-subtle bg-token-nested ${portrait ? 'w-12 aspect-[9/16]' : 'w-full aspect-video'}`}>
                    {w.posterUrl ? <img src={w.posterUrl} alt="" loading="lazy" className="block h-full w-full object-contain" />
                      : w.teachingId ? <span className="absolute inset-0 grid place-items-center"><PlayCircle size={22} /></span>
                      : t ? <span className="absolute inset-0 flex items-center"><StyleFrame template={t} scene={1} /></span> : null}
                  </span>
                </span>
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2 text-[13.5px] font-medium leading-5 text-token-primary md:line-clamp-1">{w.title}</span>
                  <span className="mt-1 flex min-w-0 items-center gap-1.5 text-[12px] text-token-muted">
                    <span className="shrink-0 whitespace-nowrap"><Badge size="sm" variant={st.variant}>{st.label}</Badge></span>
                    <span className="inline-flex shrink-0 items-center gap-1">
                      {w.kind === 'video' ? <><PlayCircle size={12} aria-hidden />视频</> : <><Globe size={12} aria-hidden />网页</>}
                    </span>
                    {w.aspect === 'portrait' && <Badge size="sm" variant="subtle">竖屏</Badge>}
                    <span className="min-w-0 truncate">{w.teachingId ? '涌现教学' : t?.name ?? ''} · {w.summary}</span>
                  </span>
                </span>
                <span className="hidden shrink-0 text-[12px] text-token-muted md:block"><RelativeTime value={w.updatedAt} refreshIntervalMs={0} /></span>
                <ChevronRight size={16} className="shrink-0 text-token-muted" aria-hidden />
              </button>
            </li>
          );
        })}
        {!shown.length && <li className="px-4 py-10 text-center text-[13px] text-token-muted">这个分类下暂时没有作品</li>}
      </ul>
    </div>
  );
}
