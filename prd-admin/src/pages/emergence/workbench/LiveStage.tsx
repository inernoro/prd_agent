import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, ArrowUpRight, ChevronLeft, ChevronRight, Maximize, Minimize, RotateCcw, Sprout, X } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { Button } from '@/components/design/Button';
import type { LiveIdea, LiveRoom } from '@/services/real/emergenceLive';
import { LiveGirl } from './LiveGirl';
import { LiveAudienceStage } from './LiveAudienceStage';
import { grownFrom, leafHeight, leafPosition, leafWidth, perPage, publicBoughs, type Bough } from './LiveTree';
import { LiveTreeArt, Stem } from './LiveTreeArt';
import { allowMotion, useStill } from './hero/motion';
import './liveStage.css';

type Props = {room: LiveRoom; joinUrl: string; onExit: () => void; onClose: () => void};
type Mode = 'idle' | 'jump' | 'return';
const roleName = (idea: LiveIdea) => idea.role === 'build' ? '开发者' : '讲师';

function IdeaCard({ bough, slot, fresh, open, roomy }: {
  bough: Bough; slot: number; fresh: string; open: (id: string) => void; roomy:boolean;
}) {
  const [x, y] = leafPosition(slot);
  const {group, ideas} = bough;
  const idea = ideas.find(i => i.id === fresh) ?? ideas.at(-1)!;
  const reachable = [idea, ...ideas.filter(i => i.id !== idea.id)].map(grownFrom);
  const directions = reachable.flatMap(r => r.directions);
  const busy = reachable.some(r => r.busy);
  return <>
    <Stem slot={slot} />
    <button className="lv-slip" type="button" data-testid="live-branch" data-idea-id={idea.id} data-group={group}
      data-state={group ? 'grouped' : 'pending'} data-slot={slot} data-fresh={idea.id === fresh}
      style={{left:x/10 + '%',top:y/7 + '%',width:leafWidth/10 + '%',height:leafHeight/7 + '%'}}
      onClick={() => open(idea.id)}>
      <span className="lv-slip-label"><b>{group ?? roleName(idea) + '的想法'}</b>
        {ideas.length > 1 && <span>{ideas.length} 条</span>}<ArrowUpRight size={17} /></span>
      <span className="lv-slip-text">{idea.text}</span>
      {directions.length ? <span className="lv-offshoot" data-roomy={roomy}>
        <span className="lv-child"><Sprout size={17} />
          <b data-testid={roomy ? undefined : 'live-direction'}>{roomy ? '接手后继续涌现' : directions[0].title}</b><span>{directions.length} 个方向</span></span>
        {roomy && directions.slice(0,3).map((d, index) =>
          <span className="lv-fork" key={index} data-testid="live-direction" style={{animationDelay: `${.08 + index*.16}s`}}>
            <b>{d.title}</b>
          </span>)}
      </span>
        : busy ? <span className="lv-child"><Sprout size={17} />有人接手，正在涌现</span> : null}
    </button>
  </>;
}

function Detail({ bough, first, close }: {bough:Bough; first:string; close:()=>void}) {
  const items = [...bough.ideas].sort((a,b) => Number(b.id === first) - Number(a.id === first));
  return <section data-testid="live-detail" aria-label="想法详情" className="lv-detail">
    <div><h2>{bough.group ?? '刚刚收到的想法'}</h2>
      <Button variant="ghost" onClick={close} data-testid="live-back"><X size={18} />回到树上</Button>
    </div>
    <div tabIndex={0}>{items.map(idea => {
      const {directions, busy} = grownFrom(idea);
      return <article key={idea.id}>
        <small>{roleName(idea)}的想法{idea.echoes > 0 && ` · ${idea.echoes} 次共鸣`}</small>
        <p>{idea.text}</p>
        {idea.notes.map((text,index) => <blockquote key={index}>补充 {text}</blockquote>)}
        {!!directions.length && <h3><Sprout size={18} />接手后长出的方向</h3>}
        {directions.map(({title, detail}, index) => <section key={index} data-testid="live-direction"><b>{title}</b><p>{detail}</p></section>)}
        {busy && <small role="status">有人接手，正在涌现新方向</small>}
      </article>;
    })}</div>
  </section>;
}

/** 只投映真实的公开内容。主持节奏是本屏的本地状态，与是否继续接收投稿分开。 */
export function LiveStage(props: Props) {
  return props.room.audience ? <LiveAudienceStage room={props.room} joinUrl={props.joinUrl} /> : <ClassicStage {...props} />;
}

function ClassicStage({room, joinUrl, onClose, onExit}: Props) {
  const still = useStill(true);
  const [mode, setMode] = useState<Mode>('idle');
  const [flight, setFlight] = useState(0);
  const lastFlight = useRef(0);
  useEffect(() => {
    const at = room.flightAt;
    if (!at || !room.serverTime || lastFlight.current >= at || room.closed) return;
    const wait = at - room.serverTime;
    if (wait < -1200 || wait > 2500) return;
    const timer = window.setTimeout(() => {
      lastFlight.current = at;
      setFlight(at);
      setMode('jump');
    }, Math.max(0, wait));
    return () => window.clearTimeout(timer);
  }, [room.flightAt, room.serverTime, room.closed]);
  const [page, showPage] = useState(0);
  const [view, open] = useState('');
  const [fresh, highlight] = useState('');
  const [full, setFull] = useState(false);
  const [error, warn] = useState('');
  const before = useRef(new Map<string,string>());
  const boughs = useMemo(() => publicBoughs(room), [room]);
  const ideas = boughs.flatMap(b => b.ideas);
  const pages = Math.ceil(boughs.length / perPage);
  const active = Math.max(0, Math.min(page, pages - 1));
  const visible = boughs.slice(active*perPage,(active+1)*perPage);
  const selected = boughs.find(b => b.ideas.some(i => i.id === view));
  const total = ideas.reduce((n,i) => n + grownFrom(i).directions.length,0);
  const count = boughs.filter(b => b.group).length;
  useEffect(() => {
    const signatures = new Map<string,string>();
    let latest = '', newestPage = 0;
    boughs.forEach((b, index) => b.ideas.forEach(i => {
      const key = [b.id, i.notes.length, ...i.takes.map(t => t.state)].join('/');
      signatures.set(i.id, key);
      if (before.current.get(i.id) !== key) {
        latest = i.id;
        newestPage = Math.floor(index/perPage);
      }
    }));
    before.current = signatures;
    if (latest) { highlight(latest); showPage(newestPage); }
  }, [boughs]);
  useEffect(() => {
    function screen() { setFull(Boolean(document.fullscreenElement)); }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape') open('');
      if (view || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'ArrowRight' && active + 1 < pages) showPage(active + 1);
      if (e.key === 'ArrowLeft' && active > 0) showPage(active - 1);
    }
    document.addEventListener('fullscreenchange', screen);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('fullscreenchange', screen); document.removeEventListener('keydown', key); };
  }, [active, pages, view]);
  async function fullscreen() {
    warn('');
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch { warn('无法进入全屏，请使用浏览器全屏放映。'); }
  }
  const local = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])[:/]/i.test(joinUrl);
  return <div className="lv-stage" data-testid="live-stage" data-mode={mode} data-still={still || undefined} data-groups={count} data-ideas={ideas.length}>
    <header className="lv-heading">
      <p><Sprout /> MAP / 涌现 · {room.preview ? '现场共创预演' : '现场共创'}</p>
      <h1>{mode === 'return' ? '一棵树，长出更多可能。' : '下一位 Builder，是你。'}</h1>
    </header>
    <div className="lv-figures" aria-live="polite">
      <span><b>{room.people}</b> 人参与</span><span><b>{ideas.length}</b> 个想法</span>
      {total > 0 && <span><b>{total}</b> 个新方向</span>}
    </div>
    <div className="lv-tree" data-testid="live-tree">
      <LiveTreeArt />
      <div className="lv-ancestor lv-built">{room.preview ? '话题' : '开发者'} <span>{room.sourceTitle}</span></div>
      {room.hasTeaching && <div className="lv-ancestor lv-taught">讲师 <span>培训合集</span></div>}
      <details className="lv-seed"><summary><span>原点</span><b>{room.seed}</b></summary><p>{room.seed}</p></details>
      {visible.map((b, slot) => <IdeaCard key={b.id} bough={b} slot={slot} fresh={fresh} open={open} roomy={slot < 3 && !visible[slot+3]} />)}
      {pages > 1 && <div className="lv-pages">
        <Button variant="ghost" aria-label="上一组" disabled={active===0} data-testid="live-prev" onClick={() => showPage(active - 1)}><ChevronLeft /></Button>
        {active + 1} / {pages}
        <Button variant="ghost" aria-label="下一组" disabled={active+1===pages} data-testid="live-next" onClick={() => showPage(active + 1)}><ChevronRight /></Button>
      </div>}
      {selected && <Detail bough={selected} first={view} close={() => open('')} />}
    </div>
    <div className="lv-actor" key={flight} data-flight={flight} data-testid="live-actor"><LiveGirl mode={mode} /></div>
    <aside className="lv-sign">
      <div className="lv-invite">
        <h2>{room.closed ? '投稿已结束' : '扫码，说出你的想法'}</h2>
        {!room.closed && <>
          <QRCodeSVG data-testid="live-qr" value={joinUrl} size={360} level="M" marginSize={4} title="扫码加入现场共创" />
          <p>{room.preview ? '免登录发言 · 确认公开后上树' : local ? '本机预演 · 仅本机可用' : '登录 MAP，选择公开上树'}</p>
        </>}
        {room.closed && <p>已保留公开想法与接手成果</p>}
      </div>
      <div className="lv-status" role="status">
        {error || room.error || room.phase || (count > 0 ? `智能体已归为 ${count} 类` : room.closed ? '' : '公开的想法会长在树上')}
      </div>
      <div className="lv-host">
        {mode === 'idle' && (room.preview ? <span>扫码后，她会跳进你的手机</span> : <Button variant="ghost" data-testid="live-jump" onClick={() => setMode('jump')}>请大家接手 <ArrowRight size={18} /></Button>)}
        {mode === 'jump' && <Button variant="ghost" data-testid="live-return" onClick={() => setMode('return')}>收尾 <ArrowRight size={18} /></Button>}
        {mode === 'return' && <Button variant="ghost" data-testid="live-restart" onClick={() => setMode('idle')}><RotateCcw size={17} />回到开场</Button>}
      </div>
    </aside>
    <footer className="lv-nav">
      {still && <Button size="sm" variant="ghost" data-testid="live-motion" onClick={allowMotion}>播放动效</Button>}
      <Button size="sm" variant="ghost" data-testid="live-fullscreen" onClick={() => void fullscreen()}>{full ? <Minimize size={15} /> : <Maximize size={15} />}{full ? '退出全屏' : '全屏'}</Button>
      {!room.preview && !room.closed && <Button size="sm" variant="ghost" data-testid="live-close" onClick={onClose}>结束投稿</Button>}
      {!room.preview && <Button size="sm" variant="ghost" data-testid="live-exit" onClick={onExit}>回到涌现</Button>}
    </footer>
  </div>;
}
