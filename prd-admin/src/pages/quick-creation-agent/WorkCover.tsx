import { useState } from 'react';
import { Globe, Video } from 'lucide-react';
import { SitePreview } from '@/components/SitePreview';
import type { QcAsset, QcTemplate, QcWork } from './types';

/** 作品封面和风格样片分开。旧网页也能直接显示已托管的首屏，不重新生成。 */
export function WorkCover({ work, template }: { work: QcWork | QcAsset; template?: QcTemplate }) {
  const [broken, setBroken] = useState<string>();
  const web = work.kind === 'web';
  const poster = web ? work.posterUrl : work.posterUrl?.trim();
  if (poster && poster !== broken && poster !== template?.posterUrl) {
    return <img src={poster} alt="" loading="lazy" decoding="async" onError={() => setBroken(poster)}
      className={web ? 'block size-full object-cover object-top' : 'block size-full object-contain'} />;
  }
  if (!web) return <span aria-hidden className="@container absolute inset-0 flex flex-col items-center justify-center gap-1 bg-[var(--bg-secondary)] px-2 text-token-secondary">
    <Video size={16} className="shrink-0" />
    <span className="line-clamp-1 max-w-full break-words text-center text-xs font-medium leading-tight text-token-primary @[80px]:line-clamp-2">
      {work.title?.trim() || '未命名影片'}
    </span>
  </span>;
  const site = work.webPreview;
  if (site) return <span role="img" aria-label={work.title + ' · 网页首屏'} className="pointer-events-none absolute inset-0">
    <SitePreview key={site.id + site.siteUrl} url={site.siteUrl} site={site} decorative staticCover={{ title: work.title }} className="size-full" />
  </span>;
  return <span aria-hidden className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-[var(--bg-secondary)] px-3 text-token-muted">
    <Globe size={18} />
    <span className="line-clamp-2 max-w-full break-words text-center text-xs">{work.title}</span>
  </span>;
}
