import { memo, useEffect, useMemo, useState } from 'react';
import { ArrowRight, ChevronRight, EyeOff, Maximize, Minimize, Pin, RotateCcw, Sprout } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import type { LiveIdea, LiveRoom } from '@/services/real/emergenceLive';
import { allowMotion, useStill } from './hero/motion';
import { LiveGirl } from './LiveGirl';
import { audienceTree, ideaLabel, LiveAudienceTree } from './LiveAudienceTree';
import './liveAudience.css';

const Invitation = memo(function Invitation({ joinUrl, closed }: { joinUrl: string; closed: boolean }) {
  return <div className="ga-invitation">
    {!closed && <QRCodeSVG value={joinUrl} size={420} level="M" marginSize={4} title="扫码加入全员共创" data-testid="live-qr" />}
    <div><h2>{closed ? '投稿已结束' : '扫码参与'}</h2>
      <p>{closed ? '可以回看公开的想法' : '免登录发言'}</p></div>
  </div>;
});

function NumberPicker({ ideas, onSelect }: { ideas: LiveIdea[]; onSelect: (idea: LiveIdea) => void }) {
  const [number, type] = useState('');
  const [missing, warn] = useState(false);
  return <form className="ga-picker" onSubmit={e => {
    e.preventDefault();
    const idea = ideas.find(i => i.number === Number(number));
    if (!idea) { warn(true); return; }
    type('');
    warn(false);
    onSelect(idea);
  }}>
    <input aria-label="发言编号" placeholder="发言编号" inputMode="numeric" autoComplete="off" maxLength={6} value={number}
      onChange={e => { type(e.currentTarget.value.replace(/\D/g, '')); warn(false); }} />
    <button disabled={!number} type="submit">选读</button>
    {missing && <small role="alert">未找到，请核对编号。</small>}
  </form>;
}

const completed = (idea: LiveIdea) => idea.takes.some(t => t.state === 'done');

export function LiveAudienceStage({ room, joinUrl }: { room: LiveRoom; joinUrl: string }) {
  const still = useStill(true);
  const [flight, jump] = useState(0);
  const [ending, end] = useState(false);
  const [returned, returnToStage] = useState(false);
  const [pinned, pin] = useState('');
  const [finalId, recall] = useState('');
  const [full, setFull] = useState(Boolean(document.fullscreenElement));
  const [error, warn] = useState('');
  const { topics, publicIdeas, pending } = useMemo(() => audienceTree(room), [room]);

  // 所有手机独立落地。主持人所在屏只响应首个起跳信号，收尾和晚到的扫码互不影响。
  useEffect(() => {
    const at = room.flightAt;
    if (flight || returned || ending || room.closed || !at || !room.serverTime) return;
    const wait = at - room.serverTime;
    if (wait < -1200 || wait > 2500) return;
    const timer = window.setTimeout(() => jump(at), Math.max(0, wait));
    return () => window.clearTimeout(timer);
  }, [room.flightAt, room.serverTime, room.closed, flight, returned, ending]);
  useEffect(() => {
    const update = () => setFull(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', update);
    return () => document.removeEventListener('fullscreenchange', update);
  }, []);
  async function fullscreen() {
    warn('');
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch { warn('无法进入全屏，请使用浏览器全屏放映。'); }
  }

  const chosen = publicIdeas.find(i => i.id === (ending ? finalId : pinned));
  const topic = chosen && topics.find(t => t.ideas.includes(chosen));
  const next = topic && topic.ideas.length > 1 ? topic.ideas[(topic.ideas.indexOf(chosen!) + 1) % topic.ideas.length] : undefined;
  const taking = chosen?.takes.some(t => t.state === 'queued' || t.state === 'running');
  const mode = ending ? 'return' : flight && !returned ? 'jump' : 'idle';
  const select = (idea: LiveIdea) => pin(idea.id);
  const total = room.publicCount ?? publicIdeas.length;
  const waiting = pending > 0;
  const message = waiting ? pending + ' 条待归类' : total ? '全部已归类' : '等待第一句话';
  const takeCount = room.completedTakes ?? publicIdeas.reduce((n,i) => n + i.takes.filter(t => t.state === 'done').length, 0);

  function finish() {
    if (ending) returnToStage(true);
    else {
      const highlighted = chosen && completed(chosen) ? chosen : publicIdeas.find(completed) ?? publicIdeas[0];
      recall(highlighted?.id ?? '');
    }
    end(!ending);
  }

  return <main className="lv-stage ga-stage" data-testid="live-stage" data-mode={mode}
    data-still={still || undefined} data-groups={topics.length} data-ideas={total}>
    <header className="ga-heading">
      <div>
        <p><Sprout /> MAP / 涌现 · 全员共创彩排</p>
        <h1>{ending ? '这棵树，是我们一起种的。' : '下一位 Builder，是你。'}</h1>
      </div>
      <div className="ga-counts">
        <span><b>{room.arrivals ?? 0}</b> 次入场</span>
        <span><b>{total}</b> 条想法</span>
        <span><b>{takeCount}</b> 次接手</span>
      </div>
    </header>
    <div className="ga-layout">
      <div className="ga-forest" data-testid="live-tree">
        <LiveAudienceTree topics={topics} pending={pending} selected={ending ? undefined : topic?.title}
          onSelect={select} ending={ending} />
        <div className="lv-actor ga-actor" key={flight} data-flight={flight} data-testid="live-actor">
          <LiveGirl mode={mode} />
        </div>
        <div className="ga-progress" data-waiting={waiting} data-testid="live-progress">
          {waiting && !room.error ? <MapSpinner size={16} /> : <Sprout size={17} />}{message}
        </div>
      </div>
      <aside className="ga-reader">
        <Invitation joinUrl={joinUrl} closed={room.closed} />
        <section className="ga-note" aria-label="主持人选读">
          <div className="ga-pin"><Pin size={17} />
            {ending ? chosen && completed(chosen) ? '有人接手了这句话' : '第一句话' : '主持人选读'}
            {chosen && <span>{chosen.number && ideaLabel(chosen.number)}</span>}
          </div>
          <div className="ga-scroll" key={chosen?.id ?? 'empty'} tabIndex={0}>
            {chosen ? <>
              <p className="ga-topic">{topic?.title ?? '等待归类'}</p>
              <blockquote data-testid="live-quote">“{chosen.text}”</blockquote>
              {!ending && completed(chosen) && <p className="ga-epilogue">已有人接手 · 在个人树中继续涌现</p>}
              {taking && <div role="status"><MapSpinner size={15} />有人接手，正在涌现</div>}
              {ending && <p className="ga-epilogue">{completed(chosen) ? '从一句话，到另一个人愿意接着做。' : '有人开了个头，谁愿意接下去？'}</p>}
            </> : <p className="ga-instruction">
              {!total ? '用手机说一句，确认公开后，看看它在哪根枝头发芽。' :
                topics.length ? '点选枝头的主题，读一读大家的原话。' : '已收到公开发言。金色花苞正等着归类，大家可以继续说。'}
            </p>}
          </div>
          {!ending && (chosen ? <div className="ga-actions">
            <button type="button" onClick={() => pin('')}><EyeOff size={16} />收起</button>
            {next && <button type="button" onClick={() => select(next)} data-testid="live-next-quote">换一句<ChevronRight size={17} /></button>}
          </div> : total > 0 && <NumberPicker ideas={publicIdeas} onSelect={select} />)}
        </section>
      </aside>
    </div>
    <footer className="ga-footer">
      <div className="ga-origin"><span>{ending ? '接力' : '原点'}</span>
        <b>{ending ? '想法留在这里，下一步由你接手。' : room.seed}</b></div>
      <div className="ga-phase" role="status">{error || room.error || room.phase}</div>
      <div className="ga-controls">
        {still && <Button size="sm" variant="ghost" data-testid="live-motion" onClick={allowMotion}>播放动效</Button>}
        <Button size="sm" variant="ghost" data-testid="live-fullscreen" onClick={() => void fullscreen()}>
          {full ? <Minimize size={17} /> : <Maximize size={17} />}{full ? '退出全屏' : '全屏'}</Button>
        <Button variant="ghost" data-testid={ending ? 'live-restart' : 'live-return'} onClick={finish} disabled={!total}>
          {ending ? <><RotateCcw size={17} />回到现场</> : <>收尾<ArrowRight size={17} /></>}
        </Button>
      </div>
    </footer>
  </main>;
}
