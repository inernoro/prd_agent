import { useEffect, useMemo, useRef, useState } from 'react';
import { Captions, Maximize, Monitor, Pause, Play, SkipBack, SkipForward, Smartphone, Volume2, VolumeX } from 'lucide-react';
import { cn } from '@/lib/cn';
import { Button } from '@/components/design/Button';
import { EmptyState } from '@/components/design/ListPage';
import { readQuickCreationFilm, readQuickCreationPage, readQuickCreationScenePreview } from '@/services/real/quickCreation';
import { StyleFrame, TemplatePageBody } from './TemplateFrames';
import type { QcRun, QcScene, QcTemplate } from './types';
import { formatClock } from './format';
import { stageName } from './RunProgress';

const SCENE_STATUS: Record<QcScene['status'], string> = { ready: '已完成', drawing: '正在画', drawn: '待配音', voicing: '配音中', failed: '没有完成', waiting: '等待中' };

function Wave() {
  return <span className="qc-wave" aria-hidden><i /><i /><i /><i /><i /></span>;
}

/** 作品形状的骨架：一帧 16:9 的画面在呼吸 */
function FrameSkeleton({ big, portrait }: { big?: boolean; portrait?: boolean }) {
  return (
    <div className={cn("relative flex w-full flex-col justify-center gap-[6%] overflow-hidden rounded-[inherit] bg-[var(--bg-secondary)] px-[8%]", portrait ? "aspect-[9/16]" : "aspect-video")} aria-hidden>
      <div className="qc-skel h-[9%] w-[46%]" />
      <div className="grid grid-cols-3 gap-[4%]">
        {[0, 1, 2].map(i => <div key={i} className="qc-skel aspect-[4/3]" style={{ animationDelay: `${i * 0.2}s` }} />)}
      </div>
      {big && <div className="qc-skel h-[5%] w-[30%]" />}
    </div>
  );
}

function SceneFrame({ runId, scene, template, portrait, attempt, retry }: {
  runId: string; scene: QcScene; template: QcTemplate; portrait: boolean; attempt: number; retry?: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [loaded, setLoaded] = useState<{ revision: string; html: string }>();
  const revision = scene.previewRevision;
  const [unavailable, setUnavailable] = useState<string>();
  useEffect(() => {
    if (!revision || !container.current || visible) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setVisible(true);
    });
    observer.observe(container.current);
    return () => observer.disconnect();
  }, [revision, visible]);

  useEffect(() => {
    if (!revision || !visible || loaded?.revision === revision) return;
    const controller = new AbortController();
    setUnavailable(undefined);
    const failed = () => { if (!controller.signal.aborted) setUnavailable(revision); };
    void readQuickCreationScenePreview(runId, scene.index, revision, controller.signal).then(response => {
      if (controller.signal.aborted) return;
      if (response.success) setLoaded({ revision, html: response.data.html });
      else failed();
    }, failed);
    return () => controller.abort();
  }, [revision, runId, scene.index, visible, loaded?.revision, attempt]);

  if (!revision) return scene.frameScene == null ? <FrameSkeleton portrait={portrait} /> : <StyleFrame template={template} scene={scene.frameScene} />;
  return <div ref={container} className={cn("w-full", portrait ? "aspect-[9/16]" : "aspect-video")}>
    {loaded?.revision === revision
      ? <iframe title={`${scene.title}的生成预览`} sandbox="allow-scripts" srcDoc={loaded.html}
          tabIndex={-1} data-qc="live-scene-frame" className="pointer-events-none block h-full w-full border-0" />
      : unavailable === revision ? <div className="grid h-full place-items-center text-center text-xs text-token-secondary">
        {retry ? <button type="button" className="min-h-11 rounded-lg border border-token-subtle px-4 text-sm text-token-primary" onClick={retry}>重新加载预览</button> : '预览暂不可用'}
      </div>
        : <FrameSkeleton portrait={portrait} />}
  </div>;
}

/** 生成中：视频是「当前这一幕的大画面 + 分镜胶片」，网页是「正在写的页面 + 大纲」 */
export function ProgressPreview({ run, template, onReview, onShowFailure }: {
  run: QcRun; template: QcTemplate; onReview?: () => void; onShowFailure?: () => void;
}) {
  const [selected, setSelected] = useState<{ runId: string; index: number }>();
  const [attempt, setAttempt] = useState(0);
  const retry = () => setAttempt(n => n + 1);
  const paused = run.status === 'paused';
  if ((paused || run.pausing) && !run.scenes?.some(scene => scene.previewRevision)) {
    return <div className="grid h-full place-items-center p-5 text-center text-sm text-token-secondary" data-qc="paused-empty">
      {run.pausing ? '正在暂停' : run.pause?.from === 'queued' ? '继续排队后，制作进度会显示在这里。'
        : run.pause?.progressUnknown ? '暂时无法读取预览，请稍后重新检查。'
        : run.kind === 'web' ? '继续制作后，这里会显示网页预览。'
        : run.failure?.completedScenes ? '已保留画面，暂时无法预览。' : '这次还没有可预览的画面。'}
    </div>;
  }
  const stage = run.stages.find(item => item.status === 'running');
  const statusText = run.status === 'queued' ? '排队中'
    : run.status === 'failed' ? run.failure?.message ?? '这次没有完成'
      : stage ? `正在${stageName(run.kind, stage.key)}` : '正在生成';
  if (run.kind === 'web') {
    const sections = run.sections ?? [];
    return (
      <div className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-4 lg:flex-row lg:p-5" data-qc="outline-preview">
        <div className="min-w-0 flex-1 overflow-hidden rounded-lg border border-token-subtle bg-[var(--bg-elevated)]">
          <div className="flex items-center gap-1.5 border-b border-token-subtle px-3 py-2" aria-hidden>
            <span className="h-2 w-2 rounded-full bg-[var(--bg-tertiary)]" /><span className="h-2 w-2 rounded-full bg-[var(--bg-tertiary)]" /><span className="h-2 w-2 rounded-full bg-[var(--bg-tertiary)]" />
            <span className="ml-2 truncate text-[11.5px] text-token-muted">{run.title}</span>
          </div>
          {sections.length ? (
            <div className="bg-white"><StyleFrame template={template} /><TemplatePageBody sections={sections} maxHeight="none" /></div>
          ) : <div className="p-4"><FrameSkeleton big /><p className="mb-0 mt-3 text-sm text-token-secondary" role="status">{statusText}</p></div>}
        </div>
        {sections.length > 0 && <div className="shrink-0 lg:w-[220px]">
          <div className="mb-2 text-[12px] font-medium text-token-secondary">页面大纲 · {sections.length} 节</div>
          <ol className="space-y-1.5">
            {sections.map((section, index) => (
              <li key={section.anchor} className="flex items-center gap-2 rounded-lg border border-token-subtle bg-[var(--bg-input)] px-2.5 py-2 text-[12.5px]">
                <span className="w-4 tabular-nums text-token-muted">{index + 1}</span>
                <span className="min-w-0 flex-1 truncate text-token-primary">{section.title}</span>
              </li>
            ))}
          </ol>
        </div>}
      </div>
    );
  }
  if (run.status === 'failed') {
    // 失败时只拿得到检查点摘要，不能从已完成的数量推断总幕数或各幕顺序。
    const saved = run.failure?.completedScenes ?? 0;
    const incomplete = run.failure?.stageKey === 'scene' ? run.failure.unitIndex : undefined;
    const canReview = onReview && run.attachments.some(item => item.status === 'ready');
    return (
      <div className="flex h-full flex-col overflow-y-auto" data-qc="failed-film-preview">
        <EmptyState title="这次没有生成可播放的视频"
          description={[saved > 0 && `已保留 ${saved} 幕`, incomplete && `第 ${incomplete} 幕未完成`].filter(Boolean).join('，')}
          action={<div className="flex flex-wrap justify-center gap-2">
            {canReview && <Button size="sm" variant="secondary" className="max-lg:min-h-11" data-qc="review-failed-film"
              onClick={onReview}>查看原稿</Button>}
            {run.failure && onShowFailure && <Button size="sm" variant="primary" className="min-h-11 lg:hidden"
              data-qc="show-film-failure" onClick={onShowFailure}>查看原因和处理方式</Button>}
          </div>} />
      </div>
    );
  }
  const scenes = run.scenes ?? [];
  const portrait = run.aspect === 'portrait';
  const chosen = paused && selected?.runId === run.id ? scenes.find(s => s.index === selected.index && s.previewRevision) : null;
  const focus = chosen ?? scenes.find(s => s.status === 'failed') ?? scenes.find(s => s.status === 'voicing') ?? scenes.find(s => s.status === 'drawing')
    ?? [...scenes].reverse().find(s => s.status !== 'waiting');
  const ready = scenes.filter(s => s.status === 'ready').length;
  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-2.5 sm:p-4 lg:p-5" style={{ overscrollBehavior: 'contain' }} data-qc="storyboard-preview">
      <div className="mx-auto w-full" style={{ maxWidth: portrait ? 'min(100%, 18rem)' : 'min(100%, calc((100dvh - 430px) * 16 / 9))' }}>
        <div className="mb-2 flex h-6 items-center gap-2 text-[12.5px]">
          {focus ? (
            <>
              <span className="font-medium text-token-primary">{focus.previewRevision ? focus.title : `第 ${focus.index} 幕 · ${focus.title}`}</span>
              <span className="inline-flex items-center gap-1.5 rounded-full px-2 leading-[22px]" style={{
                background: focus.status === 'failed' ? 'var(--semantic-danger-soft)' : focus.status === 'ready' ? 'var(--semantic-success-soft)' : 'var(--selection-bg)',
                color: focus.status === 'failed' ? 'var(--accent-fg-error)' : focus.status === 'ready' ? 'var(--accent-fg-success)' : 'var(--accent-primary)' }}>
                {focus.status === 'voicing' && <Wave />}{SCENE_STATUS[focus.status]}
              </span>
            </>
          ) : <span className="text-token-muted" role="status">{statusText}</span>}
        </div>
        <div className={cn('relative overflow-hidden rounded-lg border shadow-[var(--shadow-card-sm)]',
          focus?.status === 'failed' ? 'border-[color:var(--accent-fg-error)]' : 'border-token-subtle')}>
          {focus ? (
            <div key={focus.index} className={cn('qc-rise', focus.status === 'drawing' && 'qc-shimmer')}><SceneFrame key={`${run.id}-${focus.index}`} runId={run.id} scene={focus} template={template} portrait={portrait} attempt={attempt} retry={retry} /></div>
          ) : <FrameSkeleton big portrait={portrait} />}
          {focus && (
            <>
              {focus.status !== 'drawing' && focus.caption && (
                <div className="pointer-events-none absolute bottom-[6%] left-1/2 max-w-[86%] -translate-x-1/2 rounded-md bg-[var(--panel-solid)] px-3 py-1.5 text-center text-[13px] leading-5 text-token-primary shadow-[var(--shadow-card-sm)]">
                  {focus.caption}
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {scenes.length > 0 && <div>
        <div className="mb-2 flex items-center justify-between text-[12px]">
          <span className="font-medium text-token-secondary">{paused ? '已暂停' : '制作进度'} · {ready} / {scenes.length} 幕已完成</span>
        </div>
        <div className="grid grid-cols-3 gap-2.5 xl:grid-cols-6">
          {scenes.map(s => {
            const on = s.index === focus?.index;
            return (
              <figure key={s.index} className="relative m-0" data-scene={s.index} data-scene-status={s.status}>
                <div className={cn('overflow-hidden rounded-md border',
                  s.status === 'failed' ? 'border-[color:var(--accent-fg-error)]' : on ? 'border-[color:var(--accent-primary)] shadow-[0_0_0_1px_var(--accent-primary)]' : 'border-token-subtle',
                  s.status === 'drawing' && 'qc-shimmer')}>
                  {paused && s.status === 'waiting' ? <div aria-hidden className={cn('bg-token-nested', portrait ? 'aspect-[9/16]' : 'aspect-video')} />
                    : s.status === 'waiting' ? <FrameSkeleton portrait={portrait} /> : <div className={cn(s.status === 'drawn' && 'opacity-80')}><SceneFrame key={run.id} runId={run.id} scene={s} template={template} portrait={portrait} attempt={attempt} /></div>}
                </div>
                <figcaption className="mt-1.5 px-0.5 text-[11.5px] leading-4">
                  <span className="tabular-nums text-token-muted">{s.frameScene == null ? s.title : `第 ${s.index} 幕`}</span>
                  <span className="mt-0.5 flex items-center gap-1" style={{ color: s.status === 'ready' ? 'var(--accent-fg-success)' : s.status === 'failed' ? 'var(--accent-fg-error)' : s.status === 'voicing' || s.status === 'drawing' ? 'var(--accent-primary)' : 'var(--text-muted)' }}>
                    {s.status === 'voicing' && <Wave />}{paused && s.status === 'waiting' ? '待制作' : SCENE_STATUS[s.status]}
                  </span>
                </figcaption>
              {paused && s.previewRevision && <button type="button" className="absolute inset-0 rounded-md focus-visible:outline-offset-2"
                aria-label={'查看' + s.title} aria-pressed={on} onClick={() => { setSelected({ runId: run.id, index: s.index }); retry(); }} />}
              </figure>
            );
          })}
        </div>
      </div>}
    </div>
  );
}

/**
 * 成片播放器：直接播放 run.media（真实的视频文件，含音轨），时间、字幕与重点都跟随 video.currentTime。
 * 没有媒体文件时（理论上只在合成刚结束、文件尚未就绪的瞬间）显示首帧并说明原因，控件不可用。
 */
export function VideoPlayer({ run, template }: { run: QcRun; template: QcTemplate }) {
  const scenes = useMemo(() => run.scenes ?? [], [run.scenes]);
  const video = useRef<HTMLVideoElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [t, setT] = useState(0);
  const [duration, setDuration] = useState(run.durationSec ?? 0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [captions, setCaptions] = useState(true);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [media, setMedia] = useState<{ url: string; subtitleFree: boolean } | null>(null);
  const [filmAttempt, setFilmAttempt] = useState(0);
  const mediaAvailable = !!run.media;
  const subtitleFreePreview = run.hasSubtitleFreePreview === true;
  useEffect(() => {
    setMedia(null);
    setBlocked(null);
    if (!mediaAvailable) return;
    let active = true;
    let objectUrl: string | null = null;
    const read = async () => {
      if (subtitleFreePreview) {
        const preview = await readQuickCreationFilm(run.id, true).catch(() => null);
        if (preview) return { blob: preview, subtitleFree: true };
        if (!active) return null;
      }
      return { blob: await readQuickCreationFilm(run.id), subtitleFree: false };
    };
    void read().then(file => {
      if (!active || !file) return;
      objectUrl = URL.createObjectURL(file.blob);
      setMedia({ url: objectUrl, subtitleFree: file.subtitleFree });
    }).catch(() => {
      if (active) setBlocked('成片暂时没能打开，请重试读取');
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [run.id, mediaAvailable, filmAttempt, subtitleFreePreview]);
  const current = useMemo(() => [...scenes].reverse().find(s => s.startSec !== undefined && t >= s.startSec) ?? scenes[0], [scenes, t]);
  const currentCaption = run.captions?.find(caption => caption.fromSec <= t && t < caption.toSec)?.text;
  const hasCaptions = (!run.captionsBurnedIn || media?.subtitleFree === true) && Boolean(run.captions?.length);
  const captionAction = hasCaptions ? (captions ? '关闭字幕' : '打开字幕')
    : run.captionsBurnedIn ? '字幕已印在画面上' : '本片没有可切换的字幕轨';

  const seek = (sec: number) => {
    const el = video.current;
    if (!el) return;
    el.currentTime = Math.max(0, Math.min(duration || el.duration || 0, sec));
    setT(el.currentTime);
  };
  const play = async () => {
    const el = video.current;
    if (!el) return;
    if (el.ended) el.currentTime = 0;
    try { await el.play(); setBlocked(null); } catch { setBlocked('浏览器拦下了自动播放，请再点一次播放'); }
  };
  const toggle = () => { const el = video.current; if (!el) return; if (el.paused) void play(); else el.pause(); };
  const sceneJump = (dir: -1 | 1) => {
    const idx = scenes.findIndex(s => s === current);
    const next = scenes[Math.max(0, Math.min(scenes.length - 1, idx + dir))];
    if (next?.startSec !== undefined) seek(next.startSec);
  };
  const fullscreen = () => { void box.current?.requestFullscreen?.().catch(() => setBlocked('当前环境不支持页面内全屏，可用浏览器的全屏或大屏入口')); };

  return (
    <div className="h-full space-y-4 overflow-y-auto p-2.5 sm:p-4 lg:p-5" style={{ overscrollBehavior: 'contain' }} data-qc="video-player" data-scene-index={current?.index ?? 1} data-playing={playing ? 'true' : 'false'}>
      <div ref={box} className="mx-auto overflow-hidden rounded-lg border border-token-subtle bg-[var(--bg-elevated)] shadow-[var(--shadow-card-sm)]" style={{ maxWidth: 'min(100%, calc((100dvh - 400px) * 16 / 9))' }}>
        <div className="relative" tabIndex={media ? 0 : undefined} aria-label="影片画面" aria-keyshortcuts="Space"
          onKeyDown={event => {
            if (!media || event.code !== 'Space' || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            event.preventDefault();
            toggle();
          }}>
          {media ? (
            <video ref={video} src={media.url} preload="auto" playsInline muted={muted} data-qc="film"
              className="block aspect-video w-full bg-black" aria-label={`${run.title} 成片`}
              onClick={event => { event.currentTarget.parentElement?.focus({ preventScroll: true }); toggle(); }}
              onLoadedMetadata={e => setDuration(e.currentTarget.duration || run.durationSec || 0)}
              onTimeUpdate={e => setT(e.currentTarget.currentTime)}
              onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} />
          ) : (
            <div className="relative">
              <StyleFrame template={template} scene={1} />
              {mediaAvailable && <div className="absolute inset-x-0 bottom-0 bg-[var(--bg-elevated)] px-3 py-2 text-sm text-token-primary" role="status">
                {blocked ? <button type="button" className="min-h-11 underline" onClick={() => setFilmAttempt(attempt => attempt + 1)}>重试读取成片</button> : '正在读取成片'}
              </div>}
            </div>
          )}
          {hasCaptions && captions && currentCaption && media && (
            <div data-qc="caption" className="pointer-events-none absolute bottom-[6%] left-1/2 max-w-[90%] -translate-x-1/2 rounded-md bg-black/75 px-2.5 py-1 text-center text-[12px] leading-5 text-white sm:px-3 sm:py-1.5 sm:text-[15px] sm:leading-6">{currentCaption}</div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1 bg-[var(--bg-elevated)] px-2 py-1.5">
          <button type="button" aria-label="上一幕" disabled={!media} onClick={() => sceneJump(-1)} className="qc-icon-btn hidden sm:inline-flex"><SkipBack size={16} /></button>
          <button type="button" aria-label={playing ? '暂停' : '播放'} data-qc="play-toggle" disabled={!media} onClick={event => {
            if (event.detail > 0) box.current?.querySelector<HTMLElement>('[aria-keyshortcuts="Space"]')?.focus({ preventScroll: true });
            toggle();
          }} className="qc-icon-btn text-token-primary">
            {playing ? <Pause size={18} /> : <Play size={18} />}
          </button>
          <button type="button" aria-label="下一幕" disabled={!media} onClick={() => sceneJump(1)} className="qc-icon-btn hidden sm:inline-flex"><SkipForward size={16} /></button>
          <span data-qc="clock" className="shrink-0 px-1 text-center font-[var(--font-code)] text-[11.5px] text-token-secondary sm:w-[86px] sm:px-0 sm:text-[12px]">{formatClock(t)} / {formatClock(duration)}</span>
          {/* 窄屏进度条单独占一行，按钮不挤压它 */}
          <div className="relative order-first h-6 max-md:h-11 basis-full px-1 sm:order-none sm:mx-2 sm:flex-1 sm:basis-auto sm:px-0">
            <input type="range" min={0} max={Math.max(1, Math.round(duration))} step={1} value={Math.round(t)} disabled={!media} onChange={e => seek(Number(e.target.value))} aria-label="播放进度" className="qc-range absolute inset-0 w-full" />
            {duration > 0 && (run.keyPoints ?? []).map(k => k.atSec != null && (
              <span key={k.text} className="pointer-events-none absolute top-1/2 h-2.5 w-[2px] -translate-y-1/2 rounded bg-[color:var(--text-muted)]" style={{ left: `${(k.atSec / duration) * 100}%` }} />
            ))}
          </div>
          <span className="flex-1 sm:hidden" />
          {/* 手机用系统音量键，窄屏不占位置 */}
          <button type="button" aria-label={muted ? '取消静音' : '静音'} aria-pressed={muted} onClick={() => setMuted(v => !v)} className="qc-icon-btn hidden sm:inline-flex">{muted ? <VolumeX size={16} /> : <Volume2 size={16} />}</button>
          <button type="button" aria-label={captionAction} title={captionAction} aria-pressed={hasCaptions ? captions : undefined} disabled={!hasCaptions}
            data-qc="captions-toggle" onClick={() => setCaptions(v => !v)} className={cn('qc-icon-btn', hasCaptions && captions && 'text-token-primary')}><Captions size={16} /></button>
          <button type="button" aria-label="全屏" onClick={fullscreen} className="qc-icon-btn"><Maximize size={16} /></button>
        </div>
      </div>
      {!media && <div className="text-[12px] text-token-muted">成片文件正在写入，几秒后可以播放。</div>}
      {blocked && <div role="status" className="text-[12px] text-token-muted">{blocked}</div>}
      {!!run.keyPoints?.length && (
        <div>
          <div className="mb-2 text-[12px] text-token-muted">片头预告的 {run.keyPoints.length} 个重点 · 点击跳转</div>
          <div className="grid gap-2 sm:grid-cols-3">
            {run.keyPoints.map((k, i) => (
              <button key={k.text} type="button" data-qc={`key-point-${i + 1}`} disabled={!media} onClick={() => { seek(k.atSec ?? 0); void play(); }}
                className={cn('flex items-start gap-2.5 rounded-lg border bg-[var(--bg-input)] px-3 py-2.5 text-left text-[12.5px] leading-5 hover-bg-soft max-md:min-h-11',
                  current && k.atSec != null && current.startSec === k.atSec ? 'border-[color:var(--accent-primary)]/60' : 'border-token-subtle')}>
                <span className="font-[var(--font-code)] text-[color:var(--accent-primary)]">{formatClock(k.atSec ?? 0)}</span>
                <span className="text-token-primary">{k.text}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function WebPreview({ run, template }: { run: QcRun; template: QcTemplate }) {
  const [device, setDevice] = useState<'desktop' | 'phone'>('desktop');
  const [anchor, setAnchor] = useState<string | undefined>();
  const [previewUrl, setPreviewUrl] = useState<string | undefined>();
  const [publishedHtml, setPublishedHtml] = useState<string | undefined>();
  const [previewError, setPreviewError] = useState(false);
  useEffect(() => {
    setPreviewUrl(undefined);
    setPublishedHtml(undefined);
    setPreviewError(false);
    if (!run.previewSiteId) return;
    let active = true;
    void readQuickCreationPage(run.previewSiteId).then(result => {
      if (!active) return;
      if (result.success && result.data.siteUrl) {
        setPublishedHtml(result.data.html);
        const url = new URL(result.data.siteUrl, window.location.origin);
        if (url.protocol === 'https:' || url.protocol === 'http:') setPreviewUrl(url.toString());
        else setPreviewError(true);
      } else setPreviewError(true);
    });
    return () => { active = false; };
  }, [run.previewSiteId]);
  const sections = useMemo(() => {
    if (run.sections?.length) return run.sections;
    const html = publishedHtml ?? run.previewHtml;
    if (!html) return [];
    const preview = new DOMParser().parseFromString(html, 'text/html');
    return Array.from(preview.querySelectorAll<HTMLElement>('h2, h3')).slice(0, 12).flatMap(heading => {
      const title = heading.textContent?.trim();
      const anchor = heading.id || heading.closest('section[id]')?.id;
      return title && anchor ? [{ title, anchor, body: '' }] : [];
    });
  }, [run.sections, run.previewHtml, publishedHtml]);
  const points = run.keyPoints?.length ? run.keyPoints : sections.map(section => ({ text: section.title, anchor: section.anchor }));
  const previewDestination = previewUrl && anchor ? `${previewUrl.split('#')[0]}#${encodeURIComponent(anchor)}` : previewUrl;
  return (
    <div className="h-full space-y-4 overflow-y-auto p-2.5 sm:p-4 lg:p-5" style={{ overscrollBehavior: 'contain' }} data-qc="web-preview" data-active-anchor={anchor ?? ''}>
      <div className="overflow-hidden rounded-lg border border-token-subtle bg-[var(--bg-elevated)] shadow-[var(--shadow-card-sm)]">
        <div className="flex items-center gap-2 border-b border-token-subtle px-3 py-1.5">
          <span className="min-w-0 flex-1 truncate text-[12px] text-token-muted">{run.title} · {template.name}</span>
          <div className="hidden rounded-lg border border-token-subtle p-0.5 sm:inline-flex" role="group" aria-label="预览尺寸">
            <button type="button" aria-pressed={device === 'desktop'} aria-label="桌面" onClick={() => setDevice('desktop')} className={cn('qc-icon-btn h-7 w-7', device === 'desktop' && 'bg-token-nested text-token-primary')}><Monitor size={14} /></button>
            <button type="button" data-qc="device-phone" aria-pressed={device === 'phone'} aria-label="手机" onClick={() => setDevice('phone')} className={cn('qc-icon-btn h-7 w-7', device === 'phone' && 'bg-token-nested text-token-primary')}><Smartphone size={14} /></button>
          </div>
        </div>
        <div className="flex justify-center bg-token-nested p-3">
          <div className={cn('overflow-hidden rounded-lg bg-white transition-[width] duration-300', device === 'phone' ? 'w-[300px]' : 'w-full')}>
            {previewDestination || run.previewHtml ? (
              <iframe title={run.title} src={previewDestination} srcDoc={previewDestination ? undefined : run.previewHtml}
                sandbox={previewDestination ? 'allow-scripts' : ''} referrerPolicy="no-referrer"
                className="block h-[560px] w-full border-0" />
            ) : sections.length > 0 ? (
              <TemplatePageBody sections={sections} activeAnchor={anchor} maxHeight={300} />
            ) : <p className="p-4 text-sm text-token-secondary" role="status">
              {previewError ? '暂时无法打开网页预览，可以稍后重新进入任务。' : '正在准备网页预览'}
            </p>}
          </div>
        </div>
      </div>
      {!!points.length && (
        <div>
          <div className="mb-2 text-[12px] text-token-muted">网页章节{previewUrl ? ' · 点击定位' : ''}</div>
          <div className="grid gap-2 sm:grid-cols-3">
            {points.map((k, i) => (
              <button key={(k.anchor ?? '') + k.text} type="button" data-qc={`web-point-${i + 1}`} disabled={!previewUrl || !k.anchor} onClick={() => setAnchor(k.anchor)}
                className={cn('flex items-start gap-2.5 rounded-lg border bg-[var(--bg-input)] px-3 py-2.5 text-left text-[12.5px] leading-5 hover-bg-soft max-md:min-h-11', anchor === k.anchor ? 'border-[color:var(--accent-primary)]/60' : 'border-token-subtle')}>
                <span className="font-[var(--font-code)] text-[color:var(--accent-primary)]">{String(i + 1).padStart(2, '0')}</span>
                <span className="text-token-primary">{k.text}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
