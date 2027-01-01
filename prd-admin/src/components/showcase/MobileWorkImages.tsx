import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, RotateCw } from 'lucide-react';
import type { RelatedAsset } from '@/services/real/submissions';
import { WorkImage } from './WorkImage';

export function MobileWorkImages({ assets, index, title, promptText, onChange, onExpand }: {
  assets: RelatedAsset[];
  index: number;
  title: string;
  promptText?: string;
  onChange: (index: number) => void;
  onExpand: (url: string) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const [failedPrimary, setFailedPrimary] = useState('');
  const [failedThumbs, setFailedThumbs] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    strip.current?.children[index]?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [index]);
  const current = assets[index];
  if (!current) return null;
  // 主图及整组缩略图都确认失败后再收起图带。仍在加载或只有一张失败都允许继续翻图。
  const unavailable = assets.length > 1 && (!current.url || failedPrimary === current.url)
    && assets.every(asset => !asset.url || failedThumbs.has(asset.url));
  if (unavailable) return (
    <section className="py-5">
      <h3 className="text-[17px] font-semibold text-token-primary" role="status">这组 {assets.length} 张图片暂时无法打开</h3>
      <button type="button" className="mt-1 inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-token-secondary"
        onClick={() => { setFailedThumbs(new Set()); setFailedPrimary(''); }}>
        <RotateCw size={15} />重新加载图片
      </button>
      {promptText && (
        <div className="mt-5">
          <h4 className="mb-2 text-sm font-semibold text-token-secondary">创作提示词</h4>
          <p className="whitespace-pre-wrap text-base leading-relaxed text-token-primary [overflow-wrap:anywhere]">{promptText}</p>
        </div>
      )}
    </section>
  );
  return (
    <div className="flex flex-col gap-2">
      <WorkImage primary src={current.url} onUnavailable={() => setFailedPrimary(current.url)}
        onLoad={() => setFailedPrimary('')} alt={title} onExpand={onExpand} promptText={promptText}
        className="max-w-full rounded-xl object-contain"
        style={{ maxHeight: assets.length > 1 ? 'max(160px, calc(100dvh - 270px - env(safe-area-inset-top) - env(safe-area-inset-bottom)))' : 'max(160px, calc(100dvh - 154px - env(safe-area-inset-top) - env(safe-area-inset-bottom)))' }} />
      {assets.length > 1 && (
        <>
          <div className="flex items-center justify-center gap-3 text-sm text-token-secondary">
            <button type="button" className="grid size-11 place-items-center disabled:opacity-30" aria-label="上一张"
              disabled={index === 0} onClick={() => onChange(index - 1)}><ChevronLeft size={20} /></button>
            <span aria-live="polite" className="font-medium tabular-nums text-token-primary">{index + 1} / {assets.length}</span>
            <button type="button" className="grid size-11 place-items-center disabled:opacity-30" aria-label="下一张"
              disabled={index === assets.length - 1} onClick={() => onChange(index + 1)}><ChevronRight size={20} /></button>
          </div>
          <div ref={strip} className="flex gap-2 overflow-x-auto overscroll-x-contain no-scrollbar pb-3">
            {assets.map((asset, i) => (
              <button key={asset.id} type="button" aria-label={`查看第 ${i + 1} 张`} aria-pressed={index === i}
                className="size-14 shrink-0 overflow-hidden rounded-lg p-0.5 opacity-65 aria-pressed:opacity-100 aria-pressed:inset-ring-2"
                onClick={() => onChange(i)}>
                <WorkImage src={asset.url} alt="" className="size-full rounded-md object-cover"
                  onUnavailable={() => setFailedThumbs(prev => new Set(prev).add(asset.url))}
                  loading={failedPrimary && assets.length <= 12 ? 'eager' : 'lazy'} fetchPriority="low" />
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
