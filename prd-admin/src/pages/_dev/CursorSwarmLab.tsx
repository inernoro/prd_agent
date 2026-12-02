import { useEffect, useRef, useState } from 'react';
import { Sparkles, Video } from 'lucide-react';
import { start, stop } from '@magnoscg/agent-build';
import { Button } from '@/components/design/Button';
import { ProgressPreview } from '@/pages/quick-creation-agent/ResultPanel';
import { RunProgress } from '@/pages/quick-creation-agent/RunProgress';
import type { QcRun, QcTemplate } from '@/pages/quick-creation-agent/types';
import '@magnoscg/agent-build/agent-build.css';
import '@/pages/quick-creation-agent/quickCreation.css';
import './cursorSwarmLab.css';

const channel = 'map-cursor-swarm';
const reducedQuery = '(prefers-reduced-motion: reduce)';

const template: QcTemplate = {
  id: 'sketchnote', name: '视觉笔记', nameEn: 'Sketchnote', categoryId: '01',
  posterUrl: '', film: '', line: '', durationSec: 60, promptRef: '', frame: 'visual-note',
};
const sampleRun: QcRun = {
  id: 'cursor-swarm-example', kind: 'video', title: '架构决策记录', templateId: template.id,
  status: 'running', aspect: 'portrait', ask: '', attachments: [], elapsedSec: 67, remainSec: 94,
  expectedCompleteAt: new Date(Date.now() + 94_000).toISOString(),
  targetDurationSec: 60, createdAt: '', updatedAt: '', publish: { status: 'none' },
  stages: [
    { key: 'preparing-workspace', label: '准备稿件', status: 'done' },
    { key: 'scene', label: '绘制分镜', status: 'running', progress: 54 },
    { key: 'voice', label: '配音', status: 'pending' },
  ],
  scenes: [
    { index: 1, title: '为什么要留下一份决策记录', status: 'ready', frameScene: 1 },
    { index: 2, title: '让后来的人读懂当时的取舍', status: 'drawing', frameScene: 2 },
    { index: 3, title: '下一次决策怎么写', status: 'waiting' },
  ],
};

function ProgressCanvas() {
  useEffect(() => {
    const origin = window.location.origin;
    const signal = new AbortController();
    const reply = (action: string) => window.parent.postMessage({ channel, action }, origin);
    const receive = (event: MessageEvent) => {
      if (event.origin !== origin || event.source !== window.parent || event.data?.channel !== channel) return;
      if (event.data.action === 'ping') reply('ready');
      if (event.data.action === 'skip') stop();
      if (event.data.action === 'play') {
        const running = start({
          pace: event.data.slow === true ? 1 : 0.55, count: 6,
          accent: getComputedStyle(document.documentElement).getPropertyValue('--accent-primary').trim(),
        });
        if (!running) reply('ended');
      }
    };
    window.addEventListener('message', receive, { signal: signal.signal });
    document.addEventListener('agentbuild:end', () => reply('ended'), { signal: signal.signal });
    window.addEventListener('click', () => { stop(); }, { capture: true, signal: signal.signal });
    reply('ready');
    return () => {
      signal.abort();
      stop();
    };
  }, []);

  return <main className="qc-scope min-h-dvh bg-[var(--panel-solid)] text-token-primary" data-cursor-swarm-canvas>
    <header className="flex items-center justify-between gap-3 border-b border-token-subtle px-5 py-4">
      <div>
        <p className="m-0 text-xs text-token-muted">快速创作</p>
        <h1 className="m-0 mt-0.5 text-lg font-semibold">{sampleRun.title}</h1>
      </div>
      <span className="rounded-full border border-token-subtle px-2 py-1 text-xs">生成中</span>
    </header>
    <div className="grid min-h-[630px] lg:grid-cols-[minmax(280px,0.8fr)_minmax(0,1.4fr)]">
      <section className="space-y-6 border-b border-token-subtle bg-[var(--bg-card)] p-5 lg:border-b-0 lg:border-r" aria-label="创作过程">
        <div className="rounded-xl border border-token-subtle bg-[var(--panel-solid)] p-4">
          <p className="m-0 text-sm font-medium">架构决策记录.md</p>
          <p className="m-0 mt-1 flex items-center gap-1.5 text-xs text-token-muted"><Video size={13} aria-hidden />约 1 分钟 · 视觉笔记 · 竖屏</p>
        </div>
        <div className="flex items-center gap-2 text-sm font-semibold"><Sparkles size={16} aria-hidden />快速创作</div>
        <RunProgress run={sampleRun} />
      </section>
      <section className="min-h-[630px] min-w-0 bg-[var(--panel-solid)] px-2 pt-4 sm:px-4" aria-label="视频预览">
        <h2 className="m-0 ml-2 text-sm font-semibold">视频进度</h2>
        <ProgressPreview run={sampleRun} template={template} />
      </section>
    </div>
  </main>;
}

function CursorSwarmControls() {
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [hasPlayed, setHasPlayed] = useState(false);
  const [slow, setSlow] = useState(false);
  const [reduce, setReduce] = useState(false);
  const [systemReduce, setSystemReduce] = useState(() => window.matchMedia(reducedQuery).matches);
  const send = (action: string) => frame.current?.contentWindow?.postMessage({ channel, action, slow }, window.location.origin);
  const skip = () => send('skip');

  useEffect(() => {
    const media = window.matchMedia(reducedQuery);
    const controller = new AbortController();
    const receive = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== frame.current?.contentWindow || event.data?.channel !== channel) return;
      if (event.data.action === 'ready') setReady(true);
      if (event.data.action === 'ended') setPlaying(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') frame.current?.contentWindow?.postMessage({ channel, action: 'skip' }, window.location.origin);
    };
    media.addEventListener('change', event => setSystemReduce(event.matches), { signal: controller.signal });
    window.addEventListener('message', receive, { signal: controller.signal });
    window.addEventListener('keydown', escape, { signal: controller.signal });
    return () => controller.abort();
  }, []);

  const play = () => {
    if (!ready || playing || reduce || systemReduce) return;
    setPlaying(true);
    setHasPlayed(true);
    send('play');
  };

  return <main className="min-h-dvh bg-[var(--panel-solid)] px-4 pb-6 pt-4 text-token-primary sm:px-7"
    onClick={event => { if (event.target === event.currentTarget && playing) skip(); }}>
    <header className="mx-auto mb-4 flex max-w-[1440px] flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="m-0 text-xl font-semibold">视频进度 · 光标入场预览</h1>
        <p className="m-0 mt-1 text-xs text-token-muted">演示数据，可展开查看过程。</p>
      </div>
      <div className="flex flex-wrap items-center gap-2" aria-label="动效设置">
        <label className="flex items-center gap-2 text-xs text-token-muted">速度
          <select value={slow ? 'slow' : 'normal'} disabled={playing}
            onChange={event => setSlow(event.target.value === 'slow')}
            className="h-8 rounded-md border border-token-subtle bg-[var(--panel-solid)] px-2 text-token-primary">
            <option value="normal">正常速度</option><option value="slow">慢放</option>
          </select>
        </label>
        <label className="flex items-center gap-1.5 text-xs text-token-muted">
          <input type="checkbox" checked={reduce || systemReduce} disabled={systemReduce}
            onChange={event => { setReduce(event.target.checked); if (event.target.checked) skip(); }} />减少动态效果
        </label>
        {playing ? <Button type="button" size="sm" variant="secondary" onClick={skip}>跳过</Button>
          : <Button type="button" size="sm" onClick={play} disabled={!ready || reduce || systemReduce}>{hasPlayed ? '重播' : '播放入场'}</Button>}
      </div>
    </header>
    <iframe ref={frame} src="/_dev/cursor-swarm?canvas=1" title="快速创作视频进度"
      onLoad={() => send('ping')}
      className="mx-auto block h-[max(660px,calc(100dvh-110px))] w-full max-w-[1440px] rounded-xl border border-token-subtle bg-[var(--panel-solid)]" />
  </main>;
}

export default function CursorSwarmLab() {
  return new URLSearchParams(window.location.search).get('canvas') === '1'
    ? <ProgressCanvas /> : <CursorSwarmControls />;
}
