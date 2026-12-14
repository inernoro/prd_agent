import { useState } from 'react';
import { ChevronRight, Globe, PlayCircle, Plus } from 'lucide-react';
import { Badge } from '@/components/design/Badge';
import { Button } from '@/components/design/Button';
import { SearchField } from '@/components/design/ListPage';
import { Select } from '@/components/design/Select';
import { SegmentPills } from '@/components/design/SegmentPills';
import { RelativeTime } from '@/components/ui/RelativeTime';
import { StyleFrame } from './TemplateFrames';
import type { OutputKind, QcTemplate, QcWork } from './types';

type Filter = 'all' | 'active' | 'attention' | 'published';

export function workStatus(w: QcWork): { label: string; variant: 'subtle' | 'success' | 'danger' | 'warning' | 'new' } {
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
  const [kind, setKind] = useState<OutputKind | 'all'>('all');
  const [query, setQuery] = useState('');
  const keyword = query.trim().toLowerCase();
  const recentOnly = total != null && total > works.length;
  const matched = works.filter(w =>
    (kind === 'all' || w.kind === kind) && (!keyword || w.title.toLowerCase().includes(keyword)),
  );
  const groups = {
    all: matched,
    active: matched.filter(w => w.status === 'queued' || w.status === 'running'),
    attention: matched.filter(w => w.status === 'failed' || w.status === 'trial-ready' || w.publishStatus === 'failed'),
    published: matched.filter(w => w.publishStatus === 'done'),
  };
  const statuses = [
    { value: 'all', label: '全部状态' },
    { value: 'active', label: '进行中' },
    { value: 'attention', label: '需要处理' },
    { value: 'published', label: '已发布' },
  ] as const;
  const shown = groups[filter];
  const tpl = (id: string) => templates.find(t => t.id === id);

  return (
    <div className="mx-auto flex w-full max-w-[1100px] flex-col gap-4 px-4 py-5 md:px-8 md:py-7" data-qc="works">
      <div className="flex items-center gap-3">
        <h1 className="sr-only">创作任务</h1>
        <SearchField
          ariaLabel="搜索作品标题"
          placeholder={recentOnly ? `搜索最近 ${works.length} 个作品的标题` : '搜索作品标题'}
          value={query}
          onChange={setQuery}
          className="min-w-0 flex-1 sm:max-w-[320px] max-md:[&>input]:min-h-11 max-md:[&>button]:size-11 max-md:[&>button]:right-0 max-md:[&>input]:pr-11"
        />
        <Button variant="primary" className="ml-auto max-md:min-h-11" onClick={onCreate}><Plus size={15} />新建</Button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentPills<OutputKind | 'all'>
          ariaLabel="按作品类型筛选"
          value={kind}
          onChange={setKind}
          options={[
            { value: 'all', label: '全部类型' },
            { value: 'video', label: '视频' },
            { value: 'web', label: '网页' },
          ]}
        />
        <div className="hidden md:block">
          <SegmentPills<Filter>
            ariaLabel="按状态筛选"
            value={filter}
            onChange={setFilter}
            options={statuses.map(option => ({ ...option, badge: groups[option.value].length }))}
          />
        </div>
        <div className="w-32 md:hidden">
          <Select aria-label="按状态筛选" className="min-h-11" value={filter} uiSize="sm" onValueChange={value => setFilter(value as Filter)}>
            {statuses.map(({ value, label }) => (
              <option key={value} value={value}>{`${label} · ${groups[value].length}`}</option>
            ))}
          </Select>
        </div>
      </div>
      <p className={recentOnly ? 'm-0 text-xs text-token-muted' : 'sr-only'} role="status">
        {recentOnly && `共 ${total} 个任务，仅显示和筛选最近 ${works.length} 个任务。 `}
        {keyword ? `找到 ${shown.length} 个作品` : `显示 ${shown.length} 个作品`}
      </p>
      <ul className="m-0 list-none divide-y divide-[var(--border-faint)] p-0">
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
                    <span className="min-w-0 truncate">{t?.name ?? ''} · {w.summary}</span>
                  </span>
                </span>
                <span className="hidden shrink-0 text-[12px] text-token-muted md:block"><RelativeTime value={w.updatedAt} refreshIntervalMs={0} /></span>
                <ChevronRight size={16} className="shrink-0 text-token-muted" aria-hidden />
              </button>
            </li>
          );
        })}
        {!shown.length && (
          <li className="px-4 py-10 text-center text-[13px] text-token-muted">
            {works.length ? (
              <>
                <p className="mb-2 mt-0">{recentOnly ? '最近的任务中没有符合条件的作品' : '没有符合条件的作品'}</p>
                <Button variant="secondary" onClick={() => { setQuery(''); setKind('all'); setFilter('all'); }}>清除筛选</Button>
              </>
            ) : '暂时没有作品'}
          </li>
        )}
      </ul>
    </div>
  );
}
