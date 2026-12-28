import { useState } from 'react';
import { Globe } from 'lucide-react';
import { SitePreview } from '@/components/SitePreview';
import { StyleFrame } from './TemplateFrames';
import type { QcAsset, QcTemplate, QcWork } from './types';

/** 作品封面和风格样片分开。旧网页也能直接显示已托管的首屏，不重新生成。 */
export function WorkCover({ work, template }: { work: QcWork | QcAsset; template?: QcTemplate }) {
  const [broken, setBroken] = useState<string>();
  const web = work.kind === 'web';
  const poster = work.posterUrl;
  if (poster && poster !== broken && (!web || poster !== template?.posterUrl)) {
    return <img src={poster} alt="" loading="lazy" decoding="async" onError={() => setBroken(poster)}
      className={web ? 'block size-full object-cover object-top' : 'block size-full object-contain'} />;
  }
  if (!web) return template ? <span className="absolute inset-0 grid content-center">
    <StyleFrame template={{ ...template, frame: undefined }} />
  </span> : null;
  const site = work.webPreview;
  if (site) return <span role="img" aria-label={work.title + ' · 网页首屏'} className="pointer-events-none absolute inset-0">
    <SitePreview key={site.id + site.siteUrl} url={site.siteUrl} site={site} decorative staticCover={{ title: work.title }} className="size-full" />
  </span>;
  return <span aria-hidden className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-[var(--bg-secondary)] px-3 text-token-muted">
    <Globe size={18} />
    <span className="line-clamp-2 max-w-full break-words text-center text-xs">{work.title}</span>
  </span>;
}
