import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ArrowUp, Cuboid, Globe2, GraduationCap, HandHeart, LockKeyhole, MessageCirclePlus, Mic, Sprout, Square, UsersRound } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { SegmentPills } from '@/components/design/SegmentPills';
import { ReadAgain } from '@/components/emergence/ReadAgain';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';
import type { LiveIdea, LiveRole, LiveRoom } from '@/services/real/emergenceLive';
import { arriveInRoom } from '@/services/real/emergenceLive';
import { LiveGirl } from './LiveGirl';
import { LiveAudienceFeed } from './LiveAudienceFeed';
import { ideaLabel } from './LiveAudienceTree';
import { useLiveSpeech } from './useLiveSpeech';
import type { LiveSend } from './useLiveSession';
import { useKeyboardInset } from './useKeyboardInset';
import './liveJoin.css';

type Actions = { busy: boolean; send: LiveSend; onOpen: (tree: string) => void; signIn?: (idea: string) => void; resume?: string };
const roles = [
  { value: 'build', label: '做个东西', icon: <Cuboid size={17} /> },
  { value: 'teach', label: '教会别人', icon: <GraduationCap size={18} /> },
] as const;

function IdeaInput({ busy, send, roomId, preview, audience, latest, topic }: Pick<Actions, 'busy' | 'send'> & {
  roomId: string; preview?: boolean; audience?: boolean; latest?: LiveIdea; topic?: string;
}) {
  const [role, setRole] = useState<LiveRole>('build');
  const [words, write] = useState('');
  const [publish, setPublish] = useState(false);
  const [error, warn] = useState('');
  const [receipt, confirm] = useState('');
  const before = useRef('');
  const edit = (text: string) => { warn(''); confirm(''); write(text); };
  const speech = useLiveSpeech({
    roomId, guest: preview, audience,
    onResult: (final, partial) => {
      const value = before.current + final + partial;
      edit(value.slice(0, 500));
      if (value.length > 500) warn('已保留前 500 字，发送前请核对。');
    },
    onError: e => warn(toUserReadableErrorMessage(e, { fallbackMessage: '未能完成听写', recoveryMessage: '可以改用键盘上的语音输入或直接打字' })),
  });
  const recording = speech.listening || speech.transcribing;
  const dictate = () => {
    try {
      if (speech.listening) return speech.stop();
      warn('');
      confirm('');
      before.current = words;
      speech.start();
    } catch {
      warn('暂时无法使用麦克风。请允许录音，或改用键盘输入。');
    }
  };
  const submit = async (share = publish) => {
    const text = words.trim();
    if (!text || busy || recording) return;
    warn('');
    confirm('');
    speech.cancel();
    const failure = await send({ text, role, isPublic: share });
    if (failure) { warn(failure); return; }
    write('');
    setPublish(false);
    confirm(share ? (audience ? '已收到' : '已送上大屏，可以在下方查看进展。') : '已存下这句话，只有你能看见。');
  };
  return <section aria-label="说出你的想法" className="live-prompt emw-compose">
    <div data-testid="live-role">
      <SegmentPills<LiveRole> ariaLabel="想做什么" options={roles} value={role} onChange={value => !busy && setRole(value)} />
    </div>
    <div className="live-paper">
      <textarea aria-label="我的想法" data-testid="live-text" rows={3} maxLength={500}
        readOnly={recording || busy} value={words} onChange={e => edit(e.target.value)}
        placeholder={role === 'build' ? '说说你想做什么，想帮谁省下哪一步？' : '你最想把哪件事，教给谁？'} />
      <div className="live-mic-row">
        {audience && speech.transcribing ? <Button variant="ghost" onClick={() => speech.cancel()}>
          <MapSpinner size={16} />{speech.requesting ? '打开麦克风中' : '正在识别'} · 改打字</Button> :
          speech.supported ? <Button variant="ghost" className="live-mic" data-testid="live-mic" aria-pressed={speech.listening}
          disabled={busy || speech.transcribing || (!speech.listening && words.length >= 500)} onClick={dictate}>
          {speech.transcribing ? <><MapSpinner size={16} />{speech.requesting ? '正在打开麦克风' : '正在识别'}</>
            : speech.listening ? <><Square size={14} />说好了</> : <><Mic size={17} />说一说</>}
        </Button> : <small>也可以用键盘上的语音输入</small>}
        <small aria-live="polite">
          {speech.supported && speech.hint}
          {speech.listening ? ' · 正在听' : words.length > 0 && <span> {words.length} / 500</span>}
        </small>
      </div>
    </div>
    {preview ? <>
      <p className="live-consent">{audience ? '确认后，大家可看原话并接手，智能体会归类，主持人可选读。请勿填写个人信息。' :
        '核对后再公开。大家可以看到原话、接手想法，智能体会归类。请勿填写个人信息。'}</p>
      <Button variant="primary" className="live-send" data-testid="live-submit" onClick={() => void submit(true)}
        disabled={busy || recording || !words.trim()}>{audience && busy ? <><MapSpinner size={16} />正在确认</> :
          <><ArrowUp size={17} />{audience ? '确认公开，挂到树上' : '确认公开，送上大屏'}</>}</Button>
      <Button variant="ghost" data-testid="live-save" disabled={busy || recording || !words.trim()} onClick={() => void submit(false)}>
        <LockKeyhole size={16} />仅自己保存</Button>
    </> : <>
    <label className="live-permission">
      <input type="checkbox" data-testid="live-public" checked={publish} disabled={busy}
        onChange={e => { setPublish(e.currentTarget.checked); confirm(''); }} />
      <span><strong>公开到会场</strong>
        <small>{publish ? '不显示姓名。智能体会归类，其他人可以接手。' : '不勾选就只存给你，不上屏，也不参与归类。'}</small>
      </span>
    </label>
    <Button variant="primary" className="live-send" data-testid="live-submit" onClick={() => void submit()}
      disabled={busy || recording || !words.trim()}>
      {publish ? <><ArrowUp size={17} />送上大屏</> : <><LockKeyhole size={16} />仅自己保存</>}
    </Button>
    </>}
    {error && <p role="alert">{error}</p>}
    {receipt && <p role="status" data-testid="live-receipt">
      {receipt}{receipt === '已收到' && latest?.number && <> {ideaLabel(latest.number)} · {topic ? '已归入「' + topic + '」' : '等待归类'}</>}
    </p>}
  </section>;
}

function LiveResponse({ idea, busy, send, signIn, resume }: { idea: LiveIdea } & Pick<Actions, 'busy' | 'send' | 'signIn' | 'resume'>) {
  const [extra, select] = useState<'note' | 'take' | undefined>(!signIn && !idea.mine && resume === idea.id && !idea.takes.some(t => t.mine) ? 'take' : undefined);
  const [text, write] = useState('');
  const [error, warn] = useState('');
  const taken = idea.takes.find(t => t.mine && t.state !== 'failed');
  const retry = idea.takes.some(t => t.mine && t.state === 'failed');
  const open = (kind?: 'note' | 'take') => { select(kind); write(''); warn(''); };
  const submit = async (action: 'echo' | 'note' | 'take') => {
    if (busy) return;
    warn('');
    const message = text.trim();
    const failure = await send({ ideaId: idea.id, action, ...(action !== 'echo' && message ? { text: message } : {}) });
    if (failure) warn(failure);
    else open();
  };
  return <>
    {extra ? <div className="live-extra emw-compose">
      <label>
        <strong>{extra === 'note' ? '给这条想法加一句' : '你想怎样接着做？'}</strong>
        <small>{extra === 'note' ? '补充会对整个会场公开。' : idea.number ?
          '智能体会结合公开补充生成三个方向。会场只显示接手状态，新树和具体方向只有你能看见。' :
          '智能体会结合公开补充，生成三个方向。方向会回到大屏，新树只归你。'}</small>
        <textarea rows={2} data-testid="live-extra" disabled={busy} value={text} onChange={e => write(e.target.value)}
          placeholder={extra === 'note' ? '补充一个场景或需求' : '给智能体的要求（选填）'} maxLength={extra === 'note' ? 500 : 1000} />
      </label>
      <div>
        <Button variant="ghost" disabled={busy} onClick={() => open()}>取消</Button>
        <Button variant="primary" data-testid="live-send" disabled={busy || (extra === 'note' && !text.trim())}
          onClick={() => void submit(extra)}>{extra === 'note' ? '公开补充' : '接手并涌现'}</Button>
      </div>
    </div> : <div className="live-respond">
      <Button data-testid="live-echo" variant="ghost" disabled={busy || idea.mine || idea.echoed} aria-pressed={idea.echoed}
        onClick={() => void submit('echo')}><HandHeart size={16} />{idea.echoed ? '已共鸣' : '共鸣'}{idea.echoes ? ' ' + idea.echoes : ''}</Button>
      <Button data-testid="live-note" variant="ghost" disabled={busy} onClick={() => open('note')}><MessageCirclePlus size={16} />补充</Button>
      {!idea.mine && !taken && <Button variant="ghost" data-testid="live-take" disabled={busy} onClick={() => signIn ? signIn(idea.id) : open('take')}>
        <Sprout size={16} />{signIn ? '登录 MAP 接手' : retry ? '重试接手' : '接手'}
      </Button>}
    </div>}
    {error && <p role="alert">{error}</p>}
  </>;
}

function Thought({ idea, group, closed, onOpen, ...actions }: Actions & { idea: LiveIdea; group?: string; closed: boolean }) {
  return <article className="live-thought" data-testid="live-idea" data-idea-id={idea.id} data-mine={idea.mine} data-public={idea.isPublic}>
    <header>
      {idea.isPublic ? <Globe2 size={14} /> : <LockKeyhole size={14} />}
      {idea.isPublic && idea.number ? <span>{ideaLabel(idea.number)}</span> : null}
      {!idea.isPublic ? '仅自己可见' : idea.mine ? '我公开的想法' : idea.role === 'build' ? '做个东西' : '教会别人'}
      {idea.isPublic && (group || idea.number) && <b>{group || '等待归类'}</b>}
    </header>
    <p>{idea.text}</p>
    {idea.isPublic && <>
      {idea.notes.map((note, i) => <p className="live-note" key={i}><b>补充</b>{note}</p>)}
      {idea.takes.map((take, i) => <section className="live-growth" key={i}>
        {take.state === 'done' ? <>
          <strong>{take.mine ? '你的新方向' : '有人接手了这条想法'}</strong>
          {(!idea.number || take.mine) && take.directions.map((direction, j) => <details key={j}><summary>{direction.title}</summary><p>{direction.detail}</p></details>)}
          {take.mine && take.treeId && <Button data-testid="live-open-tree" variant="primary" onClick={() => onOpen(take.treeId!)}>
            打开我的涌现树 <ArrowRight size={16} />
          </Button>}
        </> : take.state === 'failed' ? <p>{take.mine ? (closed ? '这次没能完成，现场已结束。' : '这次没有生成方向，可以重新接手。') : '本次接手未完成'}</p> :
          <span role="status"><MapSpinner size={15} />{take.phase || '等待智能体接手'}，预计几分钟</span>}
      </section>)}
      {!closed && <LiveResponse idea={idea} {...actions} />}
    </>}
  </article>;
}

function Landing({ id, sync }: { id: string; sync: boolean }) {
  const [at, land] = useState<number | null>(sync ? null : 0);
  useEffect(() => {
    if (!sync) return;
    const controller = new AbortController();
    let timer = 0, started = false;
    const join = async () => {
      if (started || document.hidden) return;
      started = true;
      const sprite = new Image();
      sprite.src = '/emergence/live/land.webp';
      try {
        if (sprite.decode) await Promise.race([sprite.decode(), new Promise(resolve => window.setTimeout(resolve, 2200))]);
      } catch { /* 仍然可以发言 */ }
      if (controller.signal.aborted) return;
      const start = performance.now();
      try {
        const result = await arriveInRoom(id, controller.signal);
        if (!result.success || !result.data.flightAt || !result.data.serverTime) throw new Error();
        const jump = result.data.flightAt;
        const wait = jump + 1430 - result.data.serverTime - (performance.now() - start) / 2;
        if (!controller.signal.aborted) timer = window.setTimeout(() => land(jump), Math.max(0, Math.min(3200, wait)));
      } catch { if (!controller.signal.aborted) land(0); }
    };
    void join();
    document.addEventListener('visibilitychange', join);
    return () => { controller.abort(); window.clearTimeout(timer); document.removeEventListener('visibilitychange', join); };
  }, [id, sync]);
  return <div className="live-girl" data-testid="live-girl" data-flight={at}>
    {at == null ? <span className="live-enroute" role="status">我从大屏过来啦…</span> : <LiveGirl mode={sync && !at ? 'idle' : 'land'} />}
  </div>;
}

export function LiveJoin({ room, onExit, error, refresh, ...actions }: Actions & {
  room: LiveRoom; onExit: () => void; error: string; refresh: () => void;
}) {
  const area = useRef<HTMLDivElement>(null);
  const [resume] = useState(() => {
    if (room.preview && !actions.signIn) {
      try { return sessionStorage.getItem('live-take-' + room.id) ?? undefined; } catch { return; }
    }
  });
  useEffect(() => {
    if (!resume) return;
    try { sessionStorage.removeItem('live-take-' + room.id); } catch { /* 可以手动选中 */ }
    Array.from(area.current?.querySelectorAll<HTMLElement>('[data-idea-id]') ?? [])
      .find(el => el.dataset.ideaId === resume)?.scrollIntoView?.({ block: 'center' });
  }, [resume, room.id]);
  const keyboard = useKeyboardInset(area, true);
  const visible = room.ideas.filter(i => i.mine || i.isPublic).reverse();
  const latest = visible.find(i => i.mine && i.isPublic);
  const titles = new Map(room.groups.flatMap(g => g.ideaIds.map(id => [id, g.title] as const)));
  return <main className="live-join" data-audience={room.audience || undefined} data-theme={room.audience ? undefined : 'light'} data-testid="live-join">
    <div ref={area} className="live-join-body" style={keyboard ? { height: `calc(100% - ${keyboard}px)` } : undefined}>
      <header className="live-heading">
        {actions.signIn ? <span>MAP · 预演</span> : <Button variant="ghost" onClick={onExit}><ArrowLeft size={16} />涌现</Button>}
        <span><UsersRound size={16} />{room.closed ? '已收尾' : room.audience ? '全员共创' : '现场共创'} · {room.people} 人已公开</span>
      </header>
      <section className="live-intro">
        <div>
          <h1>{room.closed ? '回看这棵树' : <>这一次，<br />换你了。</>}</h1>
          {room.audience ? <p className="live-question">{room.seed}</p> :
            <details><summary>{room.sourceTitle}</summary><p>{room.seed}</p></details>}
        </div>
        <Landing id={room.id} sync={!!room.serverTime && !room.closed && (!room.preview || !!actions.signIn)} />
      </section>
      {error && <ReadAgain text={error} onRetry={refresh} />}
      {!room.closed && <IdeaInput busy={actions.busy} send={actions.send} roomId={room.id} preview={room.preview}
        audience={room.audience} latest={latest} topic={latest && titles.get(latest.id)} />}
      {!!visible.length && <section className="live-stream" aria-label="会场想法">
        <h2>{room.closed ? '留下来的想法' : '大家的想法'}</h2>
        {room.phase && <div role="status"><MapSpinner size={16} />{room.phase}</div>}
        {room.error && <p role="alert">{toUserReadableErrorMessage(room.error, { fallbackMessage: '智能体暂时没有完成归类', recoveryMessage: '请稍后查看进展' })}</p>}
        {room.audience ? <LiveAudienceFeed room={room} guest={!!actions.signIn} resume={resume} send={actions.send}
          renderIdea={(i, submit) => <Thought key={i.id} idea={i} group={titles.get(i.id)} closed={room.closed}
            {...actions} resume={resume} send={submit} />} /> :
          visible.map(i => <Thought key={i.id} idea={i} group={titles.get(i.id)} closed={room.closed} resume={resume} {...actions} />)}
      </section>}
    </div>
  </main>;
}
