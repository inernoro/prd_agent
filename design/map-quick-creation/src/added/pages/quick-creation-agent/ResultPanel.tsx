import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Captions, Check, Maximize, Monitor, Pause, Play, SkipBack, SkipForward, Smartphone, Volume2, VolumeX } from 'lucide-react';
import { cn } from '@/lib/cn';
import { StyleFrame, TemplatePageBody } from './TemplateFrames';
import type { QcRun, QcScene, QcTemplate } from './types';
import { formatClock } from './format';

const SCENE_STATUS: Record<QcScene['status'], string> = { ready: '已完成', drawing: '正在画', drawn: '待配音', voicing: '配音中', failed: '没有完成', waiting: '等待中' };

function Wave() {
  return <span className="qc-wave" aria-hidden><i /><i /><i /><i /><i /></span>;
}

/** 作品形状的骨架：一帧 16:9 的画面在呼吸 */
function FrameSkeleton({ big }: { big?: boolean }) {
  return (
    <div className="relative flex aspect-video w-full flex-col justify-center gap-[6%] overflow-hidden rounded-[inherit] bg-[var(--bg-secondary)] px-[8%]" aria-hidden>
      <div className="qc-skel h-[9%] w-[46%]" />
      <div className="grid grid-cols-3 gap-[4%]">
        {[0, 1, 2].map(i => <div key={i} className="qc-skel aspect-[4/3]" style={{ animationDelay: `${i * 0.2}s` }} />)}
      </div>
      {big && <div className="qc-skel h-[5%] w-[30%]" />}
    </div>
  );
}

/** 生成中：视频是「当前这一幕的大画面 + 分镜胶片」，网页是「正在写的页面 + 大纲」 */
export function ProgressPreview({ run, template }: { run: QcRun; template: QcTemplate }) {
  if (run.kind === 'web') {
    const sections = run.sections ?? [];
    const live = run.stages.find(s => s.status === 'running');
    const doneCount = run.status === 'queued' || !sections.length ? 0 : Math.max(1, Math.floor(sections.length * ((live?.progress ?? 50) / 100)));
    return (
      <div className="flex h-full min-h-0 flex-col gap-5 overflow-y-auto pb-4 lg:flex-row" data-qc="outline-preview">
        <div className="qc-sheet min-w-0 flex-1 overflow-hidden">
          <div className="flex items-center gap-1.5 px-3 py-2" aria-hidden>
            <i className="qc-dot" /><i className="qc-dot" /><i className="qc-dot" />
            <span className="ml-2 truncate text-[11.5px] text-token-muted">{run.title}</span>
          </div>
          {sections.length ? (
            <div className="bg-white"><StyleFrame template={template} /><TemplatePageBody sections={sections} pendingFrom={doneCount} maxHeight="none" /></div>
          ) : <div className="p-4"><FrameSkeleton big /></div>}
        </div>
        <div className="shrink-0 lg:w-[220px]">
          <div className="mb-1.5 px-2.5 text-[12px] text-token-muted">页面大纲 · {doneCount} / {sections.length || '-'} 节</div>
          <ol className="space-y-0.5">
            {sections.map((s, i) => {
              const st = i < doneCount ? 'done' : i === doneCount ? 'live' : 'wait';
              return (
                <li key={s.anchor} className={cn('flex items-center gap-2 rounded-[10px] px-2.5 py-2 text-[13px]', st === 'live' && 'qc-shimmer bg-[var(--selection-bg)]')}>
                  <span className="w-4 tabular-nums text-token-muted">{i + 1}</span>
                  <span className={cn('min-w-0 flex-1 truncate', st === 'wait' ? 'text-token-muted' : 'text-token-primary')}>{s.title}</span>
                  {st === 'done' && <Check size={13} className="text-[color:var(--accent-fg-success)]" aria-label="已写好" />}
                  {st === 'live' && <span className="text-[11px] font-medium text-[color:var(--accent-primary)]">在写</span>}
                </li>
              );
            })}
          </ol>
        </div>
      </div>
    );
  }
  const scenes = run.scenes ?? [];
  const focus = scenes.find(s => s.status === 'failed') ?? scenes.find(s => s.status === 'voicing') ?? scenes.find(s => s.status === 'drawing')
    ?? [...scenes].reverse().find(s => s.status !== 'waiting');
  const started = scenes.filter(s => s.status !== 'waiting').length;
  return (
    <div className="flex h-full min-h-0 flex-col gap-5 overflow-y-auto pb-4" style={{ overscrollBehavior: 'contain' }} data-qc="storyboard-preview">
      <div className="mx-auto w-full" style={{ maxWidth: 'min(100%, calc((100dvh - 420px) * 16 / 9))' }}>
        <div className="mb-2 flex h-6 items-center gap-2 text-[12.5px]">
          {focus ? (
            <>
              <span className="font-medium text-token-primary">第 {focus.index} 幕 · {focus.title}</span>
              <span className="inline-flex items-center gap-1.5 rounded-full px-2 leading-[22px]" style={{
                background: focus.status === 'failed' ? 'var(--semantic-danger-soft)' : focus.status === 'ready' ? 'var(--semantic-success-soft)' : 'var(--selection-bg)',
                color: focus.status === 'failed' ? 'var(--accent-fg-error)' : focus.status === 'ready' ? 'var(--accent-fg-success)' : 'var(--accent-primary)' }}>
                {focus.status === 'voicing' && <Wave />}{SCENE_STATUS[focus.status]}
              </span>
            </>
          ) : null}
        </div>
        <div className={cn('qc-film relative overflow-hidden',
          focus?.status === 'failed' && 'shadow-[0_0_0_2px_var(--accent-fg-error)]')}>
          {focus ? (
            <div key={focus.index} className={cn('qc-rise', focus.status === 'drawing' && 'qc-shimmer')}><StyleFrame template={template} scene={focus.frameScene} /></div>
          ) : <FrameSkeleton big />}
          {focus && (
            <>
              {focus.status !== 'drawing' && (
                <div className="pointer-events-none absolute bottom-[6%] left-1/2 max-w-[86%] -translate-x-1/2 rounded-md bg-[var(--panel-solid)] px-3 py-1.5 text-center text-[13px] leading-5 text-token-primary shadow-[var(--shadow-card-sm)]">
                  {focus.caption}
                </div>
              )}
            </>
          )}
          {!focus && <div className="absolute inset-x-0 bottom-4 text-center text-[12.5px] text-token-secondary">排到后先出分镜，{scenes.length || 6} 幕会逐个出现在这里</div>}
        </div>
      </div>
      <div>
        <div className="mb-2 text-[12px] tabular-nums text-token-muted">分镜 · {started} / {scenes.length} 幕</div>
        <div className="grid grid-cols-3 gap-2.5 xl:grid-cols-6">
          {scenes.map(s => {
            const on = s.index === focus?.index;
            return (
              <figure key={s.index} className="m-0" data-scene={s.index} data-scene-status={s.status}>
                <div title={s.title} className={cn('overflow-hidden rounded-[8px]',
                  s.status === 'failed' ? 'shadow-[0_0_0_2px_var(--accent-fg-error)]' : on ? 'shadow-[0_0_0_2px_var(--accent-primary)]' : '',
                  s.status === 'drawing' && 'qc-shimmer')}>
                  {s.status === 'waiting' ? <FrameSkeleton /> : <div className={cn('relative', s.status === 'drawn' && 'opacity-80')}><StyleFrame template={template} scene={s.frameScene} />
                    {(run.cover ? run.cover.sceneIndex === s.index : s.role === 'cover') && <span className="qc-menu-surface absolute left-1 top-1 rounded px-1.5 text-[10.5px] font-medium leading-4 text-token-primary">封面</span>}</div>}
                </div>
                <figcaption className="mt-1.5 flex items-center gap-1.5 px-0.5 text-[11.5px] leading-4">
                  <span className="tabular-nums text-token-muted">{s.index}</span>
                  <span className="flex min-w-0 items-center gap-1 truncate" style={{ color: s.status === 'ready' ? 'var(--accent-fg-success)' : s.status === 'failed' ? 'var(--accent-fg-error)' : s.status === 'voicing' || s.status === 'drawing' ? 'var(--accent-primary)' : 'var(--text-muted)' }}>
                    {s.status === 'voicing' && <Wave />}{SCENE_STATUS[s.status]}
                  </span>
                </figcaption>
              </figure>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** 重点列表：没有边框的行，当前那一条有一道强调色的竖线 */
function PointList({ label, items, activeIndex, onPick, disabled, qc }: {
  label: string; items: { key: string; lead: string; text: string }[]; activeIndex: number; onPick: (i: number) => void; disabled?: boolean; qc: string;
}) {
  if (!items.length) return null;
  return (
    <div>
      <div className="mb-1.5 px-3 text-[12px] text-token-muted">{label}</div>
      <div className="grid gap-x-2 sm:grid-cols-3">
        {items.map((k, i) => (
          <button key={k.key} type="button" data-qc={`${qc}-${i + 1}`} disabled={disabled} onClick={() => onPick(i)} aria-current={i === activeIndex ? 'true' : undefined}
            className={cn('qc-point relative flex items-start gap-2.5 rounded-xl px-3 py-2.5 text-left text-[13px] leading-5 max-md:min-h-11', i === activeIndex && 'is-active')}>
            <span className="shrink-0 font-[var(--font-code)] text-[12px] leading-5 text-[color:var(--accent-primary)]">{k.lead}</span>
            <span className="text-token-primary">{k.text}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** 试看在整片里占多少：一幕一格，试看的两幕是实的，其余是确认后才做的 */
function TrialStrip({ run }: { run: QcRun }) {
  const trial = run.trial;
  if (!trial) return null;
  const total = trial.scenes + trial.restScenes;
  return (
    <div className="px-3" data-qc="trial-strip" data-total={total}>
      <div className="flex items-center gap-[3px]" aria-hidden>
        {Array.from({ length: total }, (_, i) => (
          <span key={i} className={cn('h-1.5 flex-1 rounded-full', i < trial.scenes ? 'bg-[var(--accent-primary)]' : 'qc-strip-rest')} />
        ))}
      </div>
      <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-[12.5px]">
        <span className="text-token-secondary">试看是前 {trial.scenes} 幕 · {formatClock(trial.seconds)}</span>
        <span className="text-token-muted">整片 {total} 幕{run.targetSec ? `，约 ${Math.round(run.targetSec / 60)} 分钟` : ''}；剩下的确认后再做</span>
      </div>
    </div>
  );
}

/**
 * 成片播放器：直接播放 run.media（真实的视频文件，含音轨），时间、字幕与重点都跟随 video.currentTime。
 * 画面是唯一的面：没有外框，控件浮在画面底部（暂停时常显，播放时移开鼠标就退场，手机常显）。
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
  const media = run.media;
  /* 试看只放封面和第 1 幕：时长、进度条与重点都只到试看的长度 */
  const isTrial = run.trial?.status === 'ready';
  const limit = isTrial ? run.trial?.seconds : undefined;
  const keyPoints = (run.keyPoints ?? []).filter(k => limit == null || (k.atSec ?? 0) < limit);
  const current = useMemo(() => [...scenes].reverse().find(s => t >= s.startSec) ?? scenes[0], [scenes, t]);

  const seek = (sec: number) => {
    const el = video.current;
    if (!el) return;
    el.currentTime = Math.max(0, Math.min(duration || el.duration || 0, sec));
    setT(el.currentTime);
  };
  /* 开播前显示封面帧（不是第一帧的空白）；一开播就让位给视频 */
  const [started, setStarted] = useState(false);
  const coverScene = run.cover ? scenes.find(s => s.index === run.cover?.sceneIndex) : undefined;
  const play = async () => {
    const el = video.current;
    if (!el) return;
    if (el.ended || (limit != null && el.currentTime >= limit)) el.currentTime = 0;
    try { await el.play(); setBlocked(null); } catch { setBlocked('浏览器拦下了自动播放，请再点一次播放'); }
  };
  const toggle = () => { const el = video.current; if (!el) return; if (el.paused) void play(); else el.pause(); };
  const sceneJump = (dir: -1 | 1) => {
    const idx = scenes.findIndex(s => s === current);
    const next = scenes[Math.max(0, Math.min(scenes.length - 1, idx + dir))];
    if (next) seek(next.startSec);
  };
  const fullscreen = () => { void box.current?.requestFullscreen?.().catch(() => setBlocked('当前环境不支持页面内全屏，可用浏览器的全屏或大屏入口')); };
  const pct = duration > 0 ? Math.min(100, (t / duration) * 100) : 0;
  const activePoint = keyPoints.findIndex(k => current && k.atSec != null && current.startSec === k.atSec);

  return (
    <div className="h-full space-y-5 overflow-y-auto pb-4" style={{ overscrollBehavior: 'contain' }} data-qc="video-player" data-scene-index={current?.index ?? 1} data-playing={playing ? 'true' : 'false'}>
      <div ref={box} className="qc-film group relative mx-auto overflow-hidden" style={{ maxWidth: 'min(100%, calc((100dvh - 340px) * 16 / 9))' }} data-controls={playing ? 'auto' : 'shown'}>
        {media ? (
          <video ref={video} src={media.url} preload="auto" playsInline muted={muted} data-qc="film"
            className="block aspect-video w-full bg-black" aria-label={`${run.title} 成片`} onClick={toggle}
            onLoadedMetadata={e => { const d = e.currentTarget.duration || run.durationSec || 0; setDuration(limit != null ? Math.min(limit, d) : d); }}
            onTimeUpdate={e => { const el = e.currentTarget; if (limit != null && el.currentTime >= limit) { el.pause(); el.currentTime = limit; } setT(el.currentTime); }}
            onPlay={() => { setPlaying(true); setStarted(true); }} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} />
        ) : (
          <StyleFrame template={template} scene={1} />
        )}
        {media && !started && coverScene && (
          <button type="button" data-qc="film-cover" data-scene={coverScene.index} aria-label={`封面：${coverScene.title}，点击播放`} onClick={() => void play()}
            className="group/cover absolute inset-0 block">
            <StyleFrame template={template} scene={coverScene.frameScene} />
            <span className="absolute inset-0 flex items-center justify-center" aria-hidden>
              <span className="qc-film-play inline-flex h-16 w-16 items-center justify-center rounded-full transition-transform duration-200 group-hover/cover:scale-105"><Play size={24} className="ml-1" fill="currentColor" /></span>
            </span>
            <span className="absolute bottom-3 right-3 rounded-md bg-black/60 px-2 py-0.5 font-[var(--font-code)] text-[12px] text-white" aria-hidden>{formatClock(duration)}</span>
          </button>
        )}
        {captions && current && media && started && (
          <div data-qc="caption" className="pointer-events-none absolute bottom-[17%] left-1/2 max-w-[86%] -translate-x-1/2 rounded-md bg-black/70 px-2.5 py-1 text-center text-[12px] leading-5 text-white sm:px-3 sm:py-1.5 sm:text-[15px] sm:leading-6">{current.caption}</div>
        )}
        {/* 控件浮在画面底部；开播前只留封面上的播放键与时长，不叠第二层 */}
        {(started || !coverScene || !media) && (
          <div className="qc-film-controls absolute inset-x-0 bottom-0 px-2 pb-1.5 pt-8 sm:px-3">
            <div className="relative h-4">
              <div className="absolute inset-x-0 top-1/2 h-[3px] -translate-y-1/2 overflow-hidden rounded-full bg-white/25">
                <div className="h-full rounded-full bg-white" style={{ width: `${pct}%` }} />
              </div>
              {duration > 0 && keyPoints.map(k => k.atSec != null && k.atSec > 0 && (
                <span key={k.text} className="pointer-events-none absolute top-1/2 h-[7px] w-[3px] -translate-y-1/2 rounded-full bg-white/80" style={{ left: `${(k.atSec / duration) * 100}%` }} />
              ))}
              <input type="range" min={0} max={Math.max(1, Math.round(duration))} step={1} value={Math.round(t)} disabled={!media} onChange={e => seek(Number(e.target.value))} aria-label="播放进度" className="qc-film-range absolute inset-0 w-full" />
            </div>
            <div className="flex items-center gap-0.5">
              <button type="button" aria-label={playing ? '暂停' : '播放'} data-qc="play-toggle" disabled={!media} onClick={toggle} className="qc-film-btn">
                {playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}
              </button>
              <button type="button" aria-label="上一幕" disabled={!media} onClick={() => sceneJump(-1)} className="qc-film-btn max-sm:hidden"><SkipBack size={16} /></button>
              <button type="button" aria-label="下一幕" disabled={!media} onClick={() => sceneJump(1)} className="qc-film-btn max-sm:hidden"><SkipForward size={16} /></button>
              <span data-qc="clock" className="shrink-0 px-1.5 font-[var(--font-code)] text-[12px] text-white/85">{formatClock(t)} / {formatClock(duration)}</span>
              {current && <span className="min-w-0 flex-1 truncate px-1 text-[12px] text-white/70 max-sm:hidden">{current.role === 'cover' ? '封面' : `第 ${current.index} 幕 · ${current.title}`}</span>}
              <span className="flex-1 sm:hidden" />
              {/* 手机用系统音量键，窄屏不占位置 */}
              <button type="button" aria-label={muted ? '取消静音' : '静音'} aria-pressed={muted} onClick={() => setMuted(v => !v)} className="qc-film-btn max-sm:hidden">{muted ? <VolumeX size={16} /> : <Volume2 size={16} />}</button>
              <button type="button" aria-label={captions ? '关闭字幕' : '打开字幕'} aria-pressed={captions} data-qc="captions-toggle" onClick={() => setCaptions(v => !v)} className={cn('qc-film-btn', !captions && 'opacity-60')}><Captions size={16} /></button>
              <button type="button" aria-label="全屏" onClick={fullscreen} className="qc-film-btn"><Maximize size={16} /></button>
            </div>
          </div>
        )}
      </div>
      {(!media || blocked) && (
        <div role="status" className="px-3 text-[12px] text-token-muted">{!media ? '成片文件正在写入，几秒后可以播放。' : blocked}</div>
      )}
      {isTrial && <div className="mx-auto" style={{ maxWidth: 'min(100%, calc((100dvh - 340px) * 16 / 9))' }}><TrialStrip run={run} /></div>}
      {!isTrial && (
        <div className="mx-auto" style={{ maxWidth: 'min(100%, calc((100dvh - 340px) * 16 / 9))' }}>
          <PointList label={`片头预告的 ${keyPoints.length} 个重点 · 点击跳转`} qc="key-point" disabled={!media} activeIndex={activePoint}
            items={keyPoints.map(k => ({ key: k.text, lead: formatClock(k.atSec ?? 0), text: k.text }))}
            onPick={i => { seek(keyPoints[i].atSec ?? 0); void play(); }} />
        </div>
      )}
    </div>
  );
}

export function WebPreview({ run, template }: { run: QcRun; template: QcTemplate }) {
  const [device, setDevice] = useState<'desktop' | 'phone'>('desktop');
  const [anchor, setAnchor] = useState<string | undefined>();
  const sections = run.sections ?? [];
  const points = run.keyPoints ?? [];
  return (
    <div className="h-full space-y-5 overflow-y-auto pb-4" style={{ overscrollBehavior: 'contain' }} data-qc="web-preview" data-active-anchor={anchor ?? ''}>
      <div className="qc-sheet overflow-hidden">
        <div className="flex items-center gap-2 px-3 py-2">
          <span className="flex items-center gap-1.5" aria-hidden><i className="qc-dot" /><i className="qc-dot" /><i className="qc-dot" /></span>
          <span className="min-w-0 flex-1 truncate text-center text-[12px] text-token-muted">{run.title}</span>
          <div className="hidden rounded-lg bg-[var(--bg-input)] p-0.5 sm:inline-flex" role="group" aria-label="预览尺寸">
            <button type="button" aria-pressed={device === 'desktop'} aria-label="桌面" onClick={() => setDevice('desktop')} className={cn('qc-icon-btn h-7 w-7', device === 'desktop' && 'bg-[var(--bg-card)] text-token-primary')}><Monitor size={14} /></button>
            <button type="button" data-qc="device-phone" aria-pressed={device === 'phone'} aria-label="手机" onClick={() => setDevice('phone')} className={cn('qc-icon-btn h-7 w-7', device === 'phone' && 'bg-[var(--bg-card)] text-token-primary')}><Smartphone size={14} /></button>
          </div>
        </div>
        <div className="flex justify-center bg-[var(--bg-input)] p-3">
          <div className={cn('overflow-hidden rounded-lg bg-white transition-[width] duration-300', device === 'phone' ? 'w-[300px]' : 'w-full')}>
            <StyleFrame template={template} scene={anchor ? sections.findIndex(s => s.anchor === anchor) + 1 : 1} />
            <TemplatePageBody sections={sections} activeAnchor={anchor} maxHeight={300} />
          </div>
        </div>
      </div>
      <PointList label={`页首导读的 ${points.length} 个重点 · 点击定位`} qc="web-point" activeIndex={points.findIndex(k => k.anchor === anchor)}
        items={points.map((k, i) => ({ key: k.text, lead: String(i + 1).padStart(2, '0'), text: k.text }))} onPick={i => setAnchor(points[i].anchor)} />
    </div>
  );
}

/**
 * 任务页右栏的「放映厅」：一行标题（名称 + 淡色说明，页签靠右），下面直接是作品。
 * 不再套公共预览卡的外框——画面自己就是那张面，外面再包一层就是框套框。
 */
export function RunStage({ title, meta, toolbar, actions, children, panel }: {
  title: string; meta?: string; toolbar?: ReactNode; actions?: ReactNode; children: ReactNode;
  /** 资料、产物这类列表：给一张不带边框的面托住 */
  panel?: boolean;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col" data-qc="run-stage">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-1 pb-3.5 lg:px-2 lg:pt-1">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h2 className="m-0 shrink-0 text-[15px] font-semibold tracking-tight text-token-primary" data-qc="stage-title">{title}</h2>
          {meta && <span className="min-w-0 truncate text-[12.5px] text-token-muted" data-qc="stage-meta">{meta}</span>}
        </div>
        <div className="flex shrink-0 items-center gap-2">{toolbar}{actions}</div>
      </div>
      <div className={cn('relative min-h-0 flex-1', panel ? 'qc-stage-panel overflow-hidden' : 'lg:px-2')}>{children}</div>
    </div>
  );
}
