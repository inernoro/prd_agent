import { useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { formatClock } from './registry';
import type { VideoMedia } from './types';

/* 视频：播放器占满正文栏宽，下面是按章节分组的逐字稿，当前行高亮，点一行跳到那一秒。
 * 位置每 10 秒和暂停时保存；看到 90% 记为看完（由服务端判定）。 */
export function VideoLesson({ video, onProgress }: { video: VideoMedia; onProgress: (positionSec: number, completed: boolean) => void }) {
  const ref = useRef<HTMLVideoElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(0);
  const [resumed, setResumed] = useState<number | null>(null);
  const saved = useRef(0);
  const doneSent = useRef(false);
  const idxAt = (arr: { atSec: number }[]) => arr.reduce((acc, x, i) => (x.atSec <= now + 0.05 ? i : acc), 0);
  const line = useMemo(() => idxAt(video.transcript), [now, video.transcript]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const row = list.current?.querySelector<HTMLElement>(`[data-line="${line}"]`);
    if (row && list.current) list.current.scrollTo({ top: Math.max(0, row.offsetTop - list.current.clientHeight / 3), behavior: 'smooth' });
  }, [line]);

  const seek = (sec: number) => { const el = ref.current; if (!el) return; el.currentTime = sec; setNow(sec); void el.play().catch(() => undefined); };
  const save = (completed = false) => { const el = ref.current; if (!el) return; saved.current = el.currentTime; onProgress(el.currentTime, completed); };

  return (
    <div className="flex flex-col gap-4" data-lc-ready="video">
      <div className="lc-screen">
        <video ref={ref} src={video.url} poster={video.posterUrl} controls playsInline preload="metadata" data-lc="video"
          onLoadedMetadata={() => { const at = video.resumeAtSec ?? 0; if (at > 1 && at < video.durationSec - 2 && ref.current) { ref.current.currentTime = at; setNow(at); setResumed(at); } }}
          onTimeUpdate={e => {
            const t = e.currentTarget.currentTime; setNow(t);
            if (Math.abs(t - saved.current) >= 10) save();
            if (!doneSent.current && t >= video.durationSec * 0.9) { doneSent.current = true; save(true); }
          }}
          onPause={() => save()} />
      </div>
      {resumed != null && (
        <div className="flex items-center gap-2 t-s t-mute" data-lc="resume-note">
          已从上次看到的 {formatClock(resumed)} 继续
          <button type="button" className="lc-tool" onClick={() => { setResumed(null); seek(0); }}><RotateCcw size={14} />从头看</button>
        </div>
      )}
      <div className="lc-block">
        <div className="lc-block-head"><span>逐字稿</span><span className="ml-auto">点一行跳到那里</span></div>
        <div ref={list} className="lc-scroll relative" style={{ maxHeight: 352 }} data-lc="transcript">
          {video.transcript.map((cue, i) => {
            const ch = video.chapters.find(c => c.atSec === cue.atSec);
            return (
              <button key={cue.atSec} type="button" className="lc-cue" data-line={i} aria-current={i === line} onClick={() => seek(cue.atSec)}>
                <span className="lc-cue-time">{formatClock(cue.atSec)}</span>
                <span>{ch && <span className="t-strong mr-2" style={{ color: 'var(--ink)' }}>{ch.title}</span>}{cue.text}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
