import { useEffect, useRef, useState, type ReactNode, type CSSProperties } from 'react';
import { Download, Pause, Play } from 'lucide-react';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { apiDownload } from '@/services/real/apiClient';
import { useAuthStore } from '@/stores/authStore';

type AudioMetadata = { sizeBytes?: number; duration?: number };
type LoadedAudio = { url: string; original: string; session: string; fileName: string; sizeBytes: number };

/** 私有音频经鉴权取同一 Blob；凭据不进入媒体或下载 URL，点击播放或下载均一步到位。 */
export function AudioAssetPlayer({ url, title, variant = 'native', actions, onMetadata }: {
  url: string;
  title: string;
  variant?: 'native' | 'studio';
  actions?: ReactNode;
  onMetadata?: (metadata: AudioMetadata) => void;
}) {
  // 刷新 access token 不改变登录会话；切换用户或重新登录仍立即释放音频。
  const session = useAuthStore((state) => `${state.user?.userId ?? ''}:${state.sessionKey || state.token || ''}`);
  const [source, setSource] = useState<LoadedAudio | null>(null);
  const [loadingPlay, setLoadingPlay] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const objectUrl = useRef<string | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const autoPlayRef = useRef(false);
  const inFlightRef = useRef<Promise<LoadedAudio | null> | null>(null);
  const generation = useRef(0);
  const privateApi = url.startsWith('/api/');
  const studio = variant === 'studio';

  useEffect(() => {
    generation.current += 1;
    autoPlayRef.current = false;
    inFlightRef.current = null;
    setSource(null);
    setLoadingPlay(false);
    setDownloading(false);
    setError(null);
    setPlaying(false);
    setPosition(0);
    setDuration(0);
    return () => {
      generation.current += 1;
      inFlightRef.current = null;
      if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
      objectUrl.current = null;
    };
  }, [url, session]);

  const loaded = source?.original === url && source.session === session ? source : null;

  const ensureLoaded = (): Promise<LoadedAudio | null> => {
    if (loaded) return Promise.resolve(loaded);
    if (inFlightRef.current) return inFlightRef.current;
    const current = generation.current;
    setError(null);
    const task = (async (): Promise<LoadedAudio | null> => {
      try {
        const file = await apiDownload(url, title);
        if (generation.current !== current) return null;
        if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
        const blobUrl = URL.createObjectURL(file.blob);
        objectUrl.current = blobUrl;
        const next: LoadedAudio = { url: blobUrl, original: url, session, fileName: file.fileName, sizeBytes: file.blob.size };
        setSource(next);
        return next;
      } catch (cause) {
        if (generation.current === current)
          setError(cause instanceof Error ? cause.message : '音频加载失败，请重试。');
        return null;
      } finally {
        if (generation.current === current) inFlightRef.current = null;
      }
    })();
    inFlightRef.current = task;
    return task;
  };

  const loadAndPlay = async () => {
    if (loadingPlay) return;
    setLoadingPlay(true);
    autoPlayRef.current = true;
    const ready = await ensureLoaded();
    if (!ready) autoPlayRef.current = false;
    setLoadingPlay(false);
  };

  const downloadDirect = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const ready = privateApi ? await ensureLoaded() : { url, original: url, session, fileName: title, sizeBytes: 0 };
      if (!ready) return;
      const link = document.createElement('a');
      link.href = ready.url;
      link.download = ready.fileName || title;
      document.body.appendChild(link);
      link.click();
      link.remove();
    } finally {
      setDownloading(false);
    }
  };

  const playableUrl = privateApi ? loaded?.url : url;

  useEffect(() => {
    if (!playableUrl || !autoPlayRef.current) return;
    autoPlayRef.current = false;
    const element = audio.current;
    if (!element || typeof element.play !== 'function') return;
    try {
      const result = element.play();
      if (result && typeof result.catch === 'function') {
        void result.catch(() => {
          setError('音频已加载，点击播放按钮即可收听。');
        });
      }
    } catch {
      // 浏览器限制自动播放时保留手动播放按钮
    }
  }, [playableUrl]);

  const togglePlay = async () => {
    const element = audio.current;
    if (!element) return;
    if (!element.paused) { element.pause(); return; }
    try { await element.play(); setError(null); }
    catch { setError('音频暂时未能播放，请重试或下载后播放。'); }
  };

  return (
    <div className={studio ? 'audio-asset-player audio-asset-player--studio' : 'flex w-full min-w-0 flex-col gap-2'}>
      {playableUrl ? (
        <>
          <audio ref={audio} key={playableUrl} src={playableUrl} controls preload={studio ? 'metadata' : 'none'} aria-label={`播放${title}`} className={studio ? 'sr-only' : undefined}
            onLoadedMetadata={event => { const value = event.currentTarget.duration; const valid = Number.isFinite(value) && value > 0 ? value : 0; setDuration(valid); onMetadata?.({ sizeBytes: loaded?.sizeBytes, duration: valid || undefined }); }}
            onDurationChange={event => { const value = event.currentTarget.duration; if (Number.isFinite(value) && value > 0) setDuration(value); }}
            onTimeUpdate={event => setPosition(event.currentTarget.currentTime)} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
            onError={() => setError('当前浏览器未能播放音频，可下载后使用支持该格式的播放器。')} style={studio ? undefined : { width: '100%', height: 36 }} />
          {studio ? (
            <>
              <div className="speech-audio-timeline">
                <input
                  className="speech-range speech-progress-track"
                  aria-label={`播放进度：${title}`}
                  style={{ '--speech-progress': `${duration ? Math.min(100, Math.max(0, position / duration * 100)) : 0}%` } as CSSProperties}
                  type="range"
                  min={0}
                  max={duration || 1}
                  step={0.01}
                  value={Math.min(position, duration || 1)}
                  disabled={!duration}
                  onChange={event => {
                    const value = event.target.valueAsNumber;
                    if (audio.current && Number.isFinite(value)) { audio.current.currentTime = value; setPosition(value); }
                  }}
                />
                {duration > 0 && (
                  <div className="speech-audio-times">
                    <span>{audioTime(position)}</span>
                    <span>{audioTime(duration)}</span>
                  </div>
                )}
              </div>
              <div className="speech-audio-actions">
                <button
                  type="button"
                  className="speech-audio-load"
                  aria-label={playing ? `暂停${title}` : `播放${title}`}
                  onClick={() => void togglePlay()}
                >
                  {playing ? <Pause size={13} aria-hidden /> : <Play size={13} aria-hidden />}
                  {playing ? '暂停' : '播放'}
                </button>
                <a href={playableUrl} download={loaded?.fileName ?? title} className="speech-audio-download">
                  <Download size={13} aria-hidden />下载音频
                </a>
                {actions && <div className="speech-audio-extra">{actions}</div>}
              </div>
            </>
          ) : (
            <div className="flex items-center gap-2">
              <a href={playableUrl} download={loaded?.fileName ?? title} className="inline-flex items-center justify-center gap-1.5 text-xs" style={{ color: 'var(--text-secondary)' }}>
                <Download size={13} aria-hidden />下载音频
              </a>
              {actions}
            </div>
          )}
        </>
      ) : (
        <>
          {studio && <div className="speech-audio-bar" aria-hidden />}
          <div className={studio ? 'speech-audio-actions' : 'flex flex-wrap items-center gap-2'}>
            <button type="button" disabled={loadingPlay} onClick={() => void loadAndPlay()} className={studio ? 'speech-audio-load' : 'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-3 text-xs'} style={studio ? undefined : { background: 'var(--bg-input)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)' }}>
              {loadingPlay ? <MapSpinner size={13} /> : <Play size={13} aria-hidden />}
              {loadingPlay ? '加载中…' : '播放'}
            </button>
            <button type="button" disabled={downloading} onClick={() => void downloadDirect()} className={studio ? 'speech-audio-download' : 'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-3 text-xs'} style={studio ? undefined : { background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}>
              {downloading ? <MapSpinner size={13} /> : <Download size={13} aria-hidden />}
              {downloading ? '下载中…' : '下载音频'}
            </button>
            {studio ? (actions && <div className="speech-audio-extra">{actions}</div>) : actions}
          </div>
        </>
      )}
      {error && <p role="alert" className="text-xs" style={{ color: 'var(--semantic-danger-text)' }}>{error}</p>}
    </div>
  );
}

function audioTime(seconds: number) {
  const value = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
}
