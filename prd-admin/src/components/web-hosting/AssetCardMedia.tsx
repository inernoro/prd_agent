import { useState, type SyntheticEvent } from 'react';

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
