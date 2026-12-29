import { useEffect, useRef } from 'react';

const LOAD_TIMEOUT = 1800;
const STALL_TIMEOUT = 1950;
const FADE_DURATION = 140;
const TAIL_SAMPLE_MS = 300;
const FRAME_SECONDS = 1 / 60;
let prepared: HTMLVideoElement | undefined;

function covers(ranges: TimeRanges, start: number, end: number) {
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= start && ranges.end(i) >= end) return true;
  }
  return false;
}

function createVideo(src: string) {
  const video = document.createElement('video');
  video.className = 'portrait-arrival';
  video.setAttribute('aria-hidden', 'true');
  video.tabIndex = -1;
  video.preload = 'auto';
  video.playsInline = true;
  video.muted = true;
  video.src = src;
  return video;
}

function release(video: HTMLVideoElement) {
  video.remove();
  video.removeAttribute('src');
  video.load();
}

export function prepareArrivalVideo(src?: string) {
  if (!src || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  if (prepared) release(prepared);
  const video = createVideo(src);
  prepared = video;
  video.load();
  return () => {
    // Give the destination a chance to take ownership across the route change.
    window.setTimeout(() => {
      if (prepared !== video) return;
      prepared = undefined;
      release(video);
    }, LOAD_TIMEOUT);
  };
}

/** The native decoder moves from login to the decorative layer without restarting its request. */
export function ArrivalVideo({ src }: { src: string }) {
  const target = useRef<HTMLDivElement>(null);
  const originalSrc = useRef(src);
  const themeChanged = useRef(false);

  useEffect(() => {
    const host = target.current;
    if (src !== originalSrc.current) themeChanged.current = true;
    if (!host || themeChanged.current) return;
    const video = prepared?.getAttribute('src') === src ? prepared : createVideo(src);
    if (prepared === video) prepared = undefined;
    let timer: number;
    let firstFrame: number;
    let tailTimer: number;
    let finished = false;
    let lastPosition = 0;

    const finish = () => {
      if (finished) return;
      finished = true;
      window.cancelAnimationFrame(firstFrame);
      window.clearTimeout(tailTimer);
      window.clearTimeout(timer);
      video.removeEventListener('playing', playing);
      video.removeEventListener('timeupdate', progress);
      video.removeEventListener('ended', fade);
      video.removeEventListener('error', finish);
      release(video);
    };
    const fade = () => {
      window.clearTimeout(tailTimer);
      window.clearTimeout(timer);
      video.dataset.playback = 'leaving';
      timer = window.setTimeout(finish, FADE_DURATION);
    };
    // Media time can lag the wall clock. Only a stalled decoder needs a
    // fallback. Normal playback hands off at the native ended event.
    const progress = () => {
      if (video.dataset.playback !== 'playing' || video.currentTime <= lastPosition) return;
      lastPosition = video.currentTime;
      window.clearTimeout(timer);
      timer = window.setTimeout(fade, STALL_TIMEOUT);
    };
    // A buffered video can stop just short of EOS without emitting an error.
    // Check the actual clock twice, only after the nominal end. Re-decode one
    // frame at most once. Never advance the clock or manufacture an ended event.
    const checkTail = (sample?: number) => {
      if (document.hidden || video.paused || video.seeking || video.ended) return;
      const position = video.currentTime;
      if (sample === undefined || position > sample) {
        tailTimer = window.setTimeout(() => checkTail(position), TAIL_SAMPLE_MS);
        return;
      }
      if (position !== sample || position < FRAME_SECONDS || video.duration - position > TAIL_SAMPLE_MS / 1000) return;
      const previous = position - FRAME_SECONDS;
      if (!covers(video.buffered, previous, video.duration) || !covers(video.seekable, previous, position)) return;
      video.dataset.playbackRecovery = 'tail-resync';
      console.warn('[gateway] 入场短片尾段已缓冲但播放停滞，重新解码上一帧');
      video.currentTime = previous;
    };
    const playing = () => {
      if (video.dataset.playback !== 'loading') return;
      video.dataset.playback = 'playing';
      window.clearTimeout(timer);
      timer = window.setTimeout(fade, STALL_TIMEOUT);
      if (Number.isFinite(video.duration)) {
        tailTimer = window.setTimeout(checkTail, (video.duration - video.currentTime) * 1000);
      }
    };
    video.dataset.playbackRecovery = 'none';
    video.dataset.playback = 'loading';
    video.addEventListener('playing', playing);
    video.addEventListener('timeupdate', progress);
    video.addEventListener('ended', fade);
    video.addEventListener('error', finish);
    host.append(video);
    timer = window.setTimeout(finish, LOAD_TIMEOUT);
    // Mount the workspace controls before starting the short native media clock.
    firstFrame = window.requestAnimationFrame(() => { void video.play().catch(finish); });

    return finish;
  }, [src]);

  return <div ref={target} className="portrait-arrival-slot" aria-hidden="true" />;
}
