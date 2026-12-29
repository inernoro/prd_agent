import { useEffect, useRef } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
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
  useEffect(() => {
    strip.current?.children[index]?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [index]);
  const current = assets[index];
  if (!current) return null;
  return (
    <div className="flex flex-col gap-2">
      <WorkImage primary src={current.url} alt={title} onExpand={onExpand} promptText={promptText}
        className="max-w-full rounded-xl object-contain"
        style={{ maxHeight: assets.length > 1 ? 'max(160px, calc(100dvh - 270px - env(safe-area-inset-top) - env(safe-area-inset-bottom)))' : 'max(160px, calc(100dvh - 154px - env(safe-area-inset-top) - env(safe-area-inset-bottom)))' }} />
      {assets.length > 1 && (
        <>
          <div className="flex items-center justify-center gap-3 text-sm text-token-secondary">
            <button type="button" className="grid size-11 place-items-center disabled:opacity-30" aria-label="上一张"
              disabled={index === 0} onClick={() => onChange(index - 1)}><ChevronLeft size={20} /></button>
            <span aria-live="polite" className="tabular-nums">{index + 1} / {assets.length}</span>
            <button type="button" className="grid size-11 place-items-center disabled:opacity-30" aria-label="下一张"
              disabled={index === assets.length - 1} onClick={() => onChange(index + 1)}><ChevronRight size={20} /></button>
          </div>
          <div ref={strip} className="flex gap-2 overflow-x-auto overscroll-x-contain no-scrollbar pb-3 [body:has(#cds-v13-widget)_&]:ml-11">
            {assets.map((asset, i) => (
              <button key={asset.id} type="button" aria-label={`查看第 ${i + 1} 张`} aria-pressed={index === i}
                className="size-14 shrink-0 overflow-hidden rounded-lg p-0.5 opacity-65 aria-pressed:opacity-100 aria-pressed:inset-ring-2"
                onClick={() => onChange(i)}>
                <WorkImage src={asset.url} alt="" className="size-full rounded-md object-cover" loading="lazy" fetchPriority="low" />
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
