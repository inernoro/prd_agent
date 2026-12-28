import { forwardRef, useEffect, useRef, useState, type ComponentPropsWithoutRef } from 'react';
import { Play } from 'lucide-react';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { CodeFilmTitleCover, useCodeFilmPoster, useHostedVideoAspect } from './AssetCardMedia';

type Props = ComponentPropsWithoutRef<'iframe'> & {
  frameKey: string;
  publicationUrl?: string;
  pending: boolean;
};

type Film = { id: string; title: string; coverImageUrl?: string | null } & (
  | { siteUrl: string; quickAspect?: never }
  | { siteUrl?: never; quickAspect: 'portrait' | 'landscape' }
);

export const PublishedPreviewFrame = forwardRef<HTMLIFrameElement, Props & { film?: Film }>(
  function PublishedPreviewFrame({ film, ...props }, ref) {
    return film
      ? <FilmFrame key={film.id + ':' + (film.siteUrl ?? props.frameKey)} film={film} {...props} ref={ref} />
      : <PreviewFrame {...props} ref={ref} />;
  },
);

function FilmWaitHint() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setShow(true), 5_000);
    return () => window.clearTimeout(timer);
  }, []);
  return show ? (
    <span role="status" className="absolute bottom-3 flex max-w-full items-center gap-2 rounded-full px-3 py-1.5 text-xs text-token-primary"
      style={{ backgroundColor: 'var(--scrim-badge-bg)' }}>
      <MapSpinner size={14} />正在准备影片，就绪后自动打开
    </span>
  ) : null;
}

// 首屏用列表已有的封面，不等包含配音的 HTML。只在用户主动点击时记住一次播放意图。
// 切换作品、版本、失败重试都会丢弃这次意图，不把上一个视频的点击带给新片。
const FilmFrame = forwardRef<HTMLIFrameElement, Props & { film: Film }>(
  function FilmFrame({ film, onLoad, onError, ...props }, ref) {
    const [ready, setReady] = useState(false);
    const [requested, setRequested] = useState(false);
    const startButton = useRef<HTMLButtonElement>(null);
    const focusRequested = useRef(false);
    useEffect(() => {
      if (!requested) return;
      // Safari 点工具栏可能不会改变 activeElement。后续指针操作取消交接与首帧补焦，不取消播放。
      const releaseFocus = () => { focusRequested.current = false; };
      document.addEventListener('pointerdown', releaseFocus, { capture: true, once: true });
      return () => document.removeEventListener('pointerdown', releaseFocus, true);
    }, [requested]);
    const { showTitle, onPosterError } = useCodeFilmPoster(true, film.coverImageUrl ?? undefined);
    const { portrait: detectedPortrait, onPosterLoad } = useHostedVideoAspect(true, film.coverImageUrl ?? undefined);
    const portrait = film.quickAspect ? film.quickAspect === 'portrait' : detectedPortrait;
    return <>
      {!props.pending && props.srcDoc && <PreviewFrame {...props} ref={ref}
        allow={requested ? [props.allow, 'autoplay *'].filter(Boolean).join('; ') : props.allow}
        onLoad={event => {
          if (!ready && requested) {
            const frame = event.currentTarget;
            // 快速创作直接挂载播放器，托管站点的播放器则在内层沙箱中。
            const player = film.quickAspect ? frame.contentWindow : frame.contentWindow?.frames[0];
            player?.postMessage({ type: 'map-film-play' }, '*');
            // 封面撤下时把空格键交给内层播放器。用户在等待期间已切到讨论或工具栏时，保留原焦点。
            const active = document.activeElement;
            if (player && focusRequested.current && (active === startButton.current || active === document.body || active === frame)) {
              player.focus();
              // 跨进程加载的沙箱有时在首帧后又聚焦外框。仅对同一部影片补交一次焦点，不延迟播放。
              if (!film.quickAspect) window.setTimeout(() => {
                if (focusRequested.current && frame.isConnected && document.hasFocus() && document.activeElement === frame &&
                  frame.contentWindow?.frames[0] === player) player.focus();
              }, 400);
            }
          }
          setReady(true);
          onLoad?.(event);
        }}
        onError={event => { setReady(true); onError?.(event); }} />}
      {!ready && (
        <div className="absolute inset-0 z-10 overflow-hidden bg-token-nested" style={{ containerType: 'size' }} data-film-start="">
          {/* 跟影片沙箱的窄屏顶对齐、宽屏居中一致，按实际预览区尺寸计算，交接时画面不跳。 */}
          <div className="flex h-full items-center justify-center @max-[641px]:items-start">
            <div className="relative grid w-full place-items-center"
              style={{ aspectRatio: portrait ? '9 / 16' : '16 / 9', maxWidth: portrait ? 'calc(100cqh * 9 / 16)' : 'calc(100cqh * 16 / 9)' }}>
              {showTitle ? <CodeFilmTitleCover title={film.title} /> :
                <img alt={film.title + ' 封面'} src={film.coverImageUrl ?? undefined} onError={onPosterError} onLoad={onPosterLoad}
                  className="absolute inset-0 h-full w-full object-contain" />}
              <button type="button" className="absolute flex min-h-12 min-w-12 items-center justify-center gap-2 rounded-full px-4 text-sm text-token-primary"
                style={{ backgroundColor: 'var(--scrim-badge-bg)', border: '1px solid var(--scrim-badge-border)' }}
                ref={startButton} aria-label={requested ? '取消播放' : '播放'} aria-pressed={requested}
                onClick={event => {
                  // 部分浏览器点击按钮时焦点仍在弹窗。只在点播当下聚焦，等待期间仍可切到讨论。
                  focusRequested.current = !requested;
                  if (!requested) event.currentTarget.focus({ preventScroll: true });
                  setRequested(v => !v);
                }}>
                {requested ? <><MapSpinner size={18} />准备好后播放 · 取消</> : <Play size={22} fill="currentColor" />}
              </button>
              {!requested && <FilmWaitHint />}
            </div>
          </div>
        </div>
      )}
    </>;
  },
);

/**
 * 仅在当前页面微替换或撤回时保留上一帧。旧页只负责显示，不能接收输入、
 * 标注消息或新版的下载指令。新页按原有的选源、沙箱规则加载一次，绘制后原位接手。
 */
const PreviewFrame = forwardRef<HTMLIFrameElement, Props>(function PreviewFrame(
  { frameKey, publicationUrl, pending, src, srcDoc, sandbox, onLoad, ...props }, ref,
) {
  const next = { key: frameKey + ':' + (publicationUrl ?? ''), src, srcDoc, sandbox, publicationUrl };
  const [shown, setShown] = useState(next);
  const swapping = !!publicationUrl && publicationUrl !== shown.publicationUrl && !!(shown.src || shown.srcDoc);
  // 减少动态效果会给所有元素设置极短的过渡时间，旧帧撤下的瞬间新帧仍可能透明一帧。
  // 这里已有双缓冲，必须在同一次绘制里直接切换可见性。
  const frameStyle = { ...props.style, transitionProperty: 'none' };
  const paint = useRef(0);
  useEffect(() => () => cancelAnimationFrame(paint.current), []);

  // 站点切换、历史版本、首次加载等路径不能沿用旧正文。
  if (!swapping && (shown.key !== next.key || shown.src !== src || shown.srcDoc !== srcDoc || shown.sandbox !== sandbox)) {
    setShown(next);
  }
  return <>
    {swapping && <iframe key={shown.key} className={props.className} title={props.title} tabIndex={-1}
      aria-hidden="true" style={{ ...frameStyle, pointerEvents: 'none' }}
      sandbox={shown.sandbox} src={shown.src} srcDoc={shown.srcDoc} />}
    {!(swapping && pending) && <iframe key={next.key} {...props} ref={ref}
      src={src} srcDoc={srcDoc} sandbox={sandbox}
      aria-hidden={swapping || undefined} tabIndex={swapping ? -1 : props.tabIndex}
      style={swapping ? { ...frameStyle, position: 'absolute', inset: 0, opacity: 0, pointerEvents: 'none' } : frameStyle}
      onLoad={event => {
        onLoad?.(event);
        if (!swapping) return;
        const frame = event.currentTarget;
        cancelAnimationFrame(paint.current);
        paint.current = requestAnimationFrame(() => {
          paint.current = requestAnimationFrame(() => {
            if (frame.isConnected) setShown(next);
          });
        });
      }} />}
  </>;
});
