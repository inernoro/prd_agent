import { Clapperboard, Plus } from 'lucide-react';
import { useEffect } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { VideoPreview, VideoShelf } from './VideoShelf';

export default function VideoLibraryPage() {
  const [query, setQuery] = useSearchParams();
  const { hash } = useLocation();
  const candidate = query.get('watch');
  const watch = /^[a-f0-9]{32}$/.test(candidate ?? '') ? candidate : null;

  useEffect(() => {
    if (hash === '#team' || hash === '#mine') document.getElementById(hash.slice(1))?.scrollIntoView();
  }, [hash]);

  return (
    <main className="mx-auto flex w-full max-w-[1440px] flex-col gap-7 px-4 pb-12 pt-5 md:gap-9 md:px-8 md:pt-7">
      <header className="relative isolate flex min-h-48 flex-col justify-end overflow-hidden rounded-2xl bg-[var(--media-card-base)] px-6 py-7 text-[var(--text-on-media)] md:min-h-60 md:px-10">
        <img alt="" src="/video-library-hero.webp" className="absolute inset-0 -z-20 h-full w-full object-cover object-center" />
        <div className="absolute inset-0 -z-10 bg-gradient-to-r from-[var(--media-card-base)] via-[var(--media-card-glass)] to-transparent" aria-hidden />
        <Clapperboard className="mb-2 text-[var(--text-on-media-muted)]" size={20} aria-hidden />
        <h1 className="m-0 text-3xl font-semibold tracking-tight md:text-4xl">视频</h1>
        <Link to="/quick-creation-agent?from=videos" className="mobile-touch mt-5 inline-flex min-h-10 w-fit items-center gap-2 rounded-lg bg-[var(--button-primary-bg)] px-3 text-sm font-semibold text-[var(--button-primary-fg)] hover:bg-[var(--button-primary-bg-hover)]">
          <Plus size={16} aria-hidden />生成视频
        </Link>
      </header>
      <div id="mine" className="scroll-mt-5"><VideoShelf scope="mine" onWatch={id => setQuery({ watch: id })} /></div>
      <div id="team" className="scroll-mt-5"><VideoShelf scope="team" onWatch={id => setQuery({ watch: id })} /></div>
      {watch && <VideoPreview key={watch} runId={watch} onClose={() => setQuery({}, { replace: true })} />}
    </main>
  );
}
