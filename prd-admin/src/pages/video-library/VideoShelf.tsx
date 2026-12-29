import * as Dialog from '@radix-ui/react-dialog';
import { ArrowRight, Film, Play, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/design/Button';
import { useWorkPreview } from '@/components/showcase/useWorkPreview';
import { RelativeTime } from '@/components/ui/RelativeTime';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { getQuickCreationRun, listQuickCreationAssets } from '@/services/real/quickCreation';
import { formatClock } from '@/pages/quick-creation-agent/format';
import type { AssetScope, QcAsset, QcRun } from '@/pages/quick-creation-agent/types';
import './video-preview.css';

const FilmPlayer = lazy(() => import('@/pages/quick-creation-agent/BrowserExport')
  .then(module => ({ default: module.BrowserFilmPlayer })));

export function VideoPreview({ runId, onClose }: { runId: string; onClose: () => void }) {
  const [run, setRun] = useState<QcRun>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setRun(undefined);
    setError('');
    void getQuickCreationRun(runId, controller.signal).then(response => {
      if (controller.signal.aborted) return;
      if (response.success && response.data.kind === 'video') setRun(response.data);
      else setError('视频暂时无法打开，或你没有查看权限。');
    });
    return () => controller.abort();
  }, [runId, attempt]);

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[100] bg-[var(--modal-overlay)]" />
        <Dialog.Content aria-describedby={undefined} data-video-preview style={{ maxHeight: 'calc(100dvh - 24px - env(safe-area-inset-top) - env(safe-area-inset-bottom))' }} className="fixed left-1/2 top-1/2 z-[101] flex overflow-y-auto overscroll-contain w-[min(960px,calc(100vw-24px))] -translate-x-1/2 -translate-y-1/2 flex-col rounded-3xl border border-token-subtle bg-[var(--bg-secondary)] text-token-primary shadow-2xl max-md:rounded-2xl max-md:border-0">
          <div className="flex items-center justify-between gap-3 border-b border-token-subtle p-4 max-md:h-12 max-md:shrink-0 max-md:border-0 max-md:py-0 max-md:pr-1">
            <Dialog.Title className="m-0 min-w-0 truncate text-base font-semibold">{run?.title ?? '视频预览'}</Dialog.Title>
            <Dialog.Close aria-label="关闭预览" className="inline-flex size-9 max-md:size-11 shrink-0 items-center justify-center rounded-lg hover-bg-soft"><X size={18} /></Dialog.Close>
          </div>
          <div className="shrink-0 md:min-h-36">
            {error ? (
              <div role="status" className="flex flex-wrap items-center gap-3 p-5 text-sm text-token-secondary">
                {error}<Button size="sm" variant="secondary" onClick={() => setAttempt(value => value + 1)}>重新打开</Button>
              </div>
            ) : !run ? (
              <p role="status" className="flex items-center gap-2 p-5 text-sm text-token-secondary"><MapSpinner size={16} />正在打开视频</p>
            ) : run.bundleUrl ? (
              <div className="video-preview-frame min-h-0" data-aspect={run.aspect} data-owner={run.isOwner}>
                <Suspense fallback={<p role="status" className="flex items-center gap-2 p-5 text-sm"><MapSpinner size={16} />正在打开播放器</p>}>
                  <FilmPlayer run={run} />
                </Suspense>
              </div>
            ) : (
              <p className="p-5 text-sm"><Link className="underline max-md:inline-flex max-md:min-h-11 max-md:items-center" to={run.isOwner
                ? `/quick-creation-agent?run=${encodeURIComponent(run.id)}&from=videos`
                : run.publish.siteId ? `/web-pages?focusSite=${encodeURIComponent(run.publish.siteId)}` : '/videos'}>
                {run.isOwner ? '打开作品播放' : run.publish.siteId ? '打开发布页播放' : '回到视频库'}
              </Link></p>
            )}
          </div>
          {run?.bundleUrl && run.isOwner && (
            <div className="px-4 pb-4 max-md:pb-2">
              <Link className="inline-flex min-h-9 max-md:min-h-11 max-md:font-medium items-center gap-1.5 text-sm text-token-secondary hover:text-token-primary" to={`/quick-creation-agent?run=${encodeURIComponent(run.id)}&from=videos`}>
                打开创作记录<ArrowRight size={15} aria-hidden />
              </Link>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function VideoShelf({ scope, compact = false, search = '', onWatch, onShowAll, hideWhenEmpty = false, className = '' }: {
  scope: AssetScope | 'showcase';
  compact?: boolean;
  search?: string;
  onWatch?: (runId: string) => void;
  /** 放在别的页面里当一段内容时用：读取中、没有或没读到都不占位置 */
  hideWhenEmpty?: boolean;
  onShowAll?: () => void;
  className?: string;
}) {
  const [list, setList] = useState<{ items: QcAsset[]; total: number }>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useWorkPreview('filmPreview', scope === 'showcase' && !onWatch);
  const mine = scope === 'mine';

  useEffect(() => {
    let current = true;
    setError(false);
    void listQuickCreationAssets(scope, 'video').then(response => {
      if (!current) return;
      if (response.success) setList(response.data);
      else setError(true);
    });
    return () => { current = false; };
  }, [scope, attempt]);

  const showcase = scope === 'showcase';
  const searchTerm = search.trim().toLocaleLowerCase();
  const matching = list?.items?.filter(asset => !searchTerm || [asset.title, asset.ownerName, asset.templateName]
    .some(value => value?.toLocaleLowerCase().includes(searchTerm)));
  return (
    <>
    {(!hideWhenEmpty || !!matching?.length) && <section className={`min-w-0 text-token-primary ${className}`} data-video-shelf={scope}>
      <div className={`mb-3 flex flex-wrap items-baseline justify-between gap-2 ${showcase && !compact ? 'max-md:hidden' : ''}`}>
        <h2 className="m-0 text-lg font-semibold tracking-tight">{mine ? '我的视频' : '看看别人在做什么'}
          {mine && list && <span className="ml-2 text-sm font-normal tabular-nums text-token-muted">{list.total}</span>}
        </h2>
        {compact && <Link to={showcase ? '/showcase?type=video' : mine ? '/videos#mine' : '/videos#team'} className="inline-flex items-center gap-1.5 text-sm text-token-secondary hover:text-token-primary">{showcase ? '查看广场视频' : '全部视频'}<ArrowRight size={15} aria-hidden /></Link>}
      </div>
      {error ? (
        <div role="status" className="flex flex-wrap items-center gap-3 rounded-xl border border-token-subtle p-4 text-sm text-token-secondary">
          视频暂时没能读到。<Button size="sm" variant="secondary" onClick={() => setAttempt(value => value + 1)}>重试</Button>
        </div>
      ) : !list ? (
        <p role="status" className="flex items-center gap-2 rounded-xl border border-token-subtle p-4 text-sm text-token-secondary"><MapSpinner size={14} />正在读取视频</p>
      ) : !matching?.length ? (
        <>
          {showcase && onShowAll && (
            <div className="flex flex-col items-center gap-2 py-16 text-center md:hidden">
              <h3 className="text-base font-semibold text-token-primary">{searchTerm ? '没有匹配的视频' : '暂时没有可见的视频'}</h3>
              <button type="button" className="inline-flex min-h-11 items-center gap-1 text-[15px] font-medium text-token-secondary"
                onClick={onShowAll}>看全部作品<ArrowRight size={16} aria-hidden /></button>
            </div>
          )}
          <p className={`rounded-xl border border-token-subtle p-4 text-sm text-token-secondary ${showcase && onShowAll ? 'max-md:hidden' : ''}`}>
          {searchTerm ? '没有找到符合条件的视频。' : mine ? '完成的成片会自动出现在这里。进行中的作品可在快速创作里查看。' : '发布到你可见范围的成片会出现在这里。'}
          </p>
        </>
      ) : (
        <ul className="m-0 grid list-none grid-cols-2 items-start gap-3 p-0 md:grid-cols-3 lg:grid-cols-4">
          {matching.slice(0, compact ? 4 : undefined).map(asset => (
            <li key={asset.id} className="min-w-0">
              <button type="button" aria-label={`预览 ${asset.title}`} data-video-card={asset.runId}
                onClick={() => onWatch ? onWatch(asset.runId) : setSelected(asset.runId)}
                className={`group block w-full overflow-hidden rounded-xl border border-token-subtle bg-[var(--bg-secondary)] text-left transition-colors hover:bg-[var(--bg-tertiary)] max-md:rounded-none max-md:border-0 max-md:bg-transparent ${asset.aspect === 'portrait' ? 'mx-auto max-w-40' : ''}`}>
                <span data-card-aspect={asset.aspect === 'portrait' ? 'portrait' : 'landscape'}
                  className={`relative block overflow-hidden bg-[var(--media-card-base)] max-md:rounded-xl ${asset.aspect === 'portrait' ? 'aspect-[9/16]' : 'aspect-video'}`}>
                  <img src={asset.posterUrl || '/video-library-hero.webp'} alt="" loading="lazy" decoding="async"
                    className={`h-full w-full transition-transform duration-300 ${asset.aspect === 'portrait' ? 'object-contain' : 'object-cover group-hover:scale-105'}`} />
                  {asset.aspect === 'portrait' && <span className="absolute right-2 top-2 rounded-md bg-black/70 px-1.5 py-0.5 text-xs text-white">竖屏</span>}
                  <span className="absolute inset-0 bg-gradient-to-t from-black/50 to-transparent" aria-hidden />
                  <span className="absolute bottom-2 left-2 inline-flex size-8 items-center justify-center rounded-full bg-black/70 text-white" aria-hidden><Play size={13} fill="currentColor" /></span>
                  {asset.durationSec != null && asset.durationSec > 0 && (
                    <span className="absolute bottom-2 right-2 rounded-md bg-black/70 px-1.5 py-0.5 text-xs tabular-nums text-white">{formatClock(asset.durationSec)}</span>
                  )}
                </span>
                <span className="block truncate px-3 pt-2.5 text-sm font-semibold max-md:line-clamp-2 max-md:whitespace-normal max-md:px-0 max-md:text-[15px] max-md:[overflow-wrap:anywhere]">{asset.title}</span>
                <span className="flex items-center gap-1.5 px-3 pb-3 pt-1 text-xs text-token-muted max-md:px-0 max-md:pb-1 max-md:text-[13px] max-md:text-token-secondary">
                  <Film size={12} className="shrink-0" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{asset.mine && !showcase ? asset.templateName : asset.ownerName}</span>
                  <RelativeTime value={asset.homeAt ?? asset.updatedAt} refreshIntervalMs={0} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>}
    {selected && <VideoPreview key={selected} runId={selected} onClose={() => setSelected(null)} />}
    </>
  );
}
