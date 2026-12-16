import { useState, type SyntheticEvent } from 'react';

/** 取帧前只绘制片名。卡片不加载影片，也不把这个临时画面写回封面。 */
export function CodeFilmTitleCover({ title, compact = false }: { title: string; compact?: boolean }) {
  const [first, second, ...rest] = title.split(' - ');
  const label = (first === second && !rest.length ? first : title).trim() || '未命名影片';
  const palette = [
    ['var(--accent-fg-emerald)', 'var(--accent-fg-amber)'],
    ['var(--accent-fg-violet)', 'var(--accent-fg-warning)'],
    ['var(--accent-fg-blue)', 'var(--accent-fg-emerald)'],
  ];
  const index = Array.from(label).reduce((value, ch) => (value * 31 + ch.charCodeAt(0)) % palette.length, 0);
  const [line, sun] = palette[index];
  const paper = `color-mix(in srgb, ${line} 15%, var(--bg-elevated))`;
  return (
    <div data-film-title-cover="" aria-hidden className="relative h-full w-full overflow-hidden"
      style={{ containerType: 'inline-size', backgroundColor: paper }}>
      <svg className="absolute inset-0 h-full w-full" viewBox="0 0 320 200" preserveAspectRatio="xMidYMid slice">
        <circle cx="255" cy="64" r="29" fill={sun} />
        {Array.from({ length: 18 }, (_, i) => (
          <path key={i} fill="none" stroke={line} strokeWidth={1.3}
            strokeOpacity={0.86 - i * 0.035}
            d={`M -5 ${167 + i * 3} C 105 ${221 - i * 5}, 188 ${103 + i * 9}, 330 ${74 + i * 6}`} />
        ))}
      </svg>
      {!compact && <div className="absolute left-[7%] top-[29%] w-[59%]">
        <div className="mb-[3cqw] h-[0.65cqw] w-[9cqw]" style={{ backgroundColor: sun }} />
        <div className="line-clamp-2 break-words font-semibold text-token-primary" style={{ fontSize: '6.4cqw', lineHeight: 1.32 }}>{label}</div>
      </div>}
    </div>
  );
}

export function useCodeFilmPoster(isCodeFilm: boolean, url?: string) {
  const [failed, setFailed] = useState<string>();
  return {
    showTitle: isCodeFilm && (!url || url === failed),
    onPosterError: isCodeFilm ? () => setFailed(url) : undefined,
  };
}

export function useHostedVideoAspect(isVideo: boolean, posterUrl?: string) {
  const [portraitUrl, setPortraitUrl] = useState<string | null>(null);
  return {
    portrait: isVideo && Boolean(posterUrl) && portraitUrl === posterUrl,
    onPosterLoad(event: SyntheticEvent<HTMLImageElement>) {
      if (isVideo && event.currentTarget.naturalHeight > event.currentTarget.naturalWidth) {
        setPortraitUrl(posterUrl ?? null);
      }
    },
  };
}
