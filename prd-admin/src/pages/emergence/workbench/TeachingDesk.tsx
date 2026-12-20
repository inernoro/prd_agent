import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, ArrowUp, Bot, GraduationCap, Link2Off, Maximize2, MessageSquare, Mic, RotateCw, Square, UserRound } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { ReadAgain } from '@/components/emergence/ReadAgain';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { useSpeechInput } from '@/lib/useSpeechInput';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { systemDialog } from '@/lib/systemDialog';
import type { Lesson, TeachingAction, TeachingStep } from '@/services/real/emergenceTeaching';
import { nextTeachingTask, teachingCards, type TeachingTask } from './teachingResults';
import { BranchTabs, TeachingStage } from './TeachingStage';
import { teachingBusy, teachingError, useTeachingDetail } from './useTeaching';
import { useKeyboardInset } from './useKeyboardInset';
import './builderDesk.css';

type Desk = ReturnType<typeof useTeachingDetail>;
type Activity = Desk & { lesson: Lesson };
type Write = Exclude<TeachingTask, 'share'>;
const names: Record<TeachingStep, string> = {
  plan: '继续涌现', host: '网页托管', video: '快速创作', tutorial: '教程创作', share: '分享合集',
  unshare: '撤销分享', revoke: '收回交接', cancel: '停止任务',
};
const sendLabels = { plan: '生成教学方向', host: '托管练习页', video: '生成教学短片', tutorial: '创作图文教程' };
const hints = {
  plan: '这次教谁？希望他们在多长时间里学会什么？',
  host: '补充说明（选填）。将保存交接的这版网页。',
  video: '告诉快速创作，教学短片要重点演示哪些操作。',
  tutorial: '哪些步骤要带着学员练？哪里容易出错？',
};

function TeachingLog({ lesson, expanded }: { lesson: Lesson; expanded: boolean }) {
  const log = useRef<HTMLDivElement>(null);
  const lastReply = lesson.turns.at(-1)?.reply;
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [lesson.turns.length, lastReply, lesson.phase, expanded]);
  return <div role="log" ref={log} className="emw-b-turns" aria-label="教学记录">
    <section className="emw-b-source">
      <strong>{lesson.role === 'self' ? '我的成品' : '来自' + lesson.ownerName} · 版本 V{lesson.source.version}</strong>
      <p>{lesson.note || lesson.nodeTitle}</p>
      {!!lesson.source.checks?.length && <details>
        <summary>随成品交接的 {lesson.source.checks.length} 项检查</summary>
        {lesson.source.checks.map((text, i) => <p key={i}>{text}</p>)}
      </details>}
    </section>
    {lesson.turns.map(turn => <div key={turn.requestId}>
      {(turn.words || (turn.step === 'host' && turn.choice)) && <article data-who="user">
        <strong><UserRound size={14} />{lesson.role === 'owner' ? lesson.teacherName : '我'}</strong>
        {turn.step === 'host' && turn.choice && <p>选择「{turn.choice}」</p>}
        {turn.words && <p>{turn.words}</p>}
      </article>}
      {turn.reply && <article data-who="assistant">
        <strong><Bot size={15} />{names[turn.step]}</strong><p>{turn.reply}</p>
      </article>}
    </div>)}
  </div>;
}

function ShareForm({ desk }: { desk: Activity }) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState(false);
  const newest = [...desk.lesson.artifacts].reverse();
  const video = newest.find(i => i.kind === 'video');
  if (confirm) return <section className="emw-b-approval">
    <strong>确认分享这三件成果？</strong>
    <p>图文教程 V{newest[0].version}、教学短片 V{video?.version} 和练习网页。持有链接与密码的人可在 7 天内访问。</p>
    <div>
      <Button size="sm" disabled={desk.sending} onClick={() => setConfirm(false)}>返回修改</Button>
      <Button size="sm" variant="primary" disabled={desk.sending} data-testid="teaching-confirm-share"
        onClick={() => void desk.submit({ step: 'share', words: '', password })}>
        {desk.sending ? <><MapSpinner size={15} />正在保存合集</> : '确认分享'}
      </Button>
    </div>
  </section>;
  return <div className="emw-t-password">
    <label>合集访问密码
      <input type="password" data-testid="teaching-password" autoComplete="new-password" maxLength={64}
        placeholder="另设 6 到 64 位密码" value={password} onChange={e => setPassword(e.target.value)} />
    </label>
    <Button size="sm" variant="primary" disabled={password.trim().length < 6} data-testid="teaching-share"
      onClick={() => setConfirm(true)}>分享合集</Button>
  </div>;
}

function Compose({ desk, step, choice, submitted }: { desk: Activity; step: Write; choice: string; submitted: () => void }) {
  const { lesson, sending, submit, online } = desk;
  const recent = lesson.turns.at(-1);
  const suggested = lesson.role === 'self' && step === 'plan' && !recent
    ? '用这版网页教新同事独立完成一次操作，结合检查项说明怎样判断是否成功。' : '';
  const [words, change] = useState(lesson.state === 'failed' && recent?.step === step ? recent.words : suggested);
  const before = useRef('');
  const [warning, warn] = useState('');
  const speech = useSpeechInput({
    onResult: (final, partial) => change((before.current + final + partial).slice(0, 2000)),
    onError: warn,
  });
  const offline = step !== 'host' && online === false;
  const blocked = sending || speech.listening || offline || (step === 'host' ? !choice : !words.trim());
  const send = async () => {
    if (blocked) return;
    const action: TeachingAction = { step, words: words.trim() };
    if (step === 'host') action.choice = choice;
    if (await submit(action)) submitted();
  };
  const talk = () => {
    warn('');
    if (!speech.listening) before.current = words;
    try { speech.toggle(); } catch { warn('暂时无法使用麦克风，可以直接输入。'); }
  };
  return <>
    {warning && <div role="alert">{warning}</div>}
    {offline && <div role="alert">教学智能体尚未连接。请连接工作区后刷新，已填写的内容会保留。</div>}
    <div className="emw-b-input">
      <textarea placeholder={hints[step]} aria-label={names[step] + '要求'} value={words} data-testid="teaching-words"
        maxLength={2000} rows={2} disabled={sending} readOnly={speech.listening} onChange={e => change(e.target.value)} />
      <div>
        {speech.supported && <Button size="sm" variant="ghost" aria-pressed={speech.listening} disabled={sending}
          aria-label={speech.listening ? '停止听写' : '语音输入'} onClick={talk}>
          {speech.listening ? <Square size={14} /> : <Mic size={17} />}
        </Button>}
        <small>{step === 'host' ? (choice || '先选一个教学方向') : '带上已有成果'}</small>
        <Button size="sm" variant="primary" disabled={blocked} data-testid={'teaching-' + step} onClick={() => void send()}>
          {sending ? <MapSpinner size={15} /> : <ArrowUp size={15} />}{sendLabels[step]}
        </Button>
      </div>
    </div>
  </>;
}

function Actions({ desk, choice, follow }: { desk: Activity; choice: string; follow: () => void }) {
  const { lesson, sending, submit } = desk;
  const next = nextTeachingTask(lesson);
  const [revision, revise] = useState<'video' | 'tutorial'>();
  const step = revision ?? next;
  const stop = async (step: 'revoke' | 'unshare' | 'cancel') => {
    const message = {
      revoke: '讲师将不能再打开这个分支，当前培训合集的分享也会撤销。已托管的作品会保留。',
      unshare: '现有链接和二维码会失效，之后可以重新生成分享。',
      cancel: '尚未完成的作品不会挂到这棵树上，已保存的成果会保留。',
    }[step];
    if (await systemDialog.confirm({ title: names[step] + '？', message, confirmText: names[step], cancelText: '返回', tone: 'danger' })) {
      if (await submit({ step, words: '', previousId: lesson.turns.at(-1)?.requestId })) follow();
    }
  };

  const owner = lesson.role === 'owner';
  const busy = teachingBusy(lesson);
  const action = owner ? 'revoke' : busy ? 'cancel' : 'unshare';
  return <div className="emw-b-composer">
    {desk.error && <ReadAgain text={desk.error} onRetry={desk.refresh} />}
    {lesson.state === 'failed' && <div role="alert">{teachingError(lesson.failure)}</div>}
    {busy && <div className="emw-b-progress" role="status">
      <MapSpinner size={16} /><div>{lesson.phase || '等待教学智能体接手'}<small>预计需要几分钟，可稍后回来查看</small></div>
    </div>}
    {owner || busy || !next ? <div className="emw-t-safety">
      <span>{owner ? '仅讲师可修改教学成果' : busy ? '已保存已有作品' : '请单独告知学员密码'}</span>
      <Button size="sm" variant="ghost" disabled={sending} data-testid={'teaching-' + action} onClick={() => void stop(action)}>
        {action === 'unshare' && <Link2Off size={15} />}{names[action]}
      </Button>
    </div> : <>
      <div className="emw-t-options">
        <strong>{names[step!]}</strong>
        {revision ? <Button size="sm" variant="ghost" disabled={sending} onClick={() => revise(undefined)}>取消调整</Button> : <>
          {(next === 'tutorial' || next === 'share') && <Button size="sm" variant="ghost" disabled={sending}
            data-testid="teaching-revise-video" onClick={() => revise('video')}>调整短片</Button>}
          {next === 'share' && <Button size="sm" variant="ghost" disabled={sending}
            data-testid="teaching-revise-tutorial" onClick={() => revise('tutorial')}>调整教程</Button>}
        </>}
      </div>
      {revision === 'video' && next === 'share' && <p className="emw-b-tip">原版会保留。新短片完成后，需要更新对应的教程再分享。</p>}
      {step === 'share' ? <ShareForm desk={desk} /> : <Compose key={step} desk={desk} step={step!} choice={choice}
        submitted={() => { revise(undefined); follow(); }} />}
    </>}
  </div>;
}

function Workspace({ desk, close, initial }: { desk: Activity; close: () => void; initial?: string }) {
  const { lesson } = desk;
  const [choice, choose] = useState('');
  const cards = teachingCards(lesson);
  const last = cards.at(-1)!;
  const [focus, setFocus] = useState<{ id: string; after: string } | undefined>(() => initial ? { id: initial, after: last.id } : undefined);
  const [reading, setReading] = useState<{ id: string; expanded: boolean }>();
  const view = focus?.after === last.id ? focus.id : last.id;
  const current = view === 'tree' ? undefined : cards.find(card => card.id === view) ?? last;
  const show = (id: string) => setFocus({ id, after: last.id });
  const follow = () => setFocus(undefined);
  const editable = lesson.role === 'teacher' || lesson.role === 'self';
  const content = useRef<HTMLElement>(null);
  const key = current?.id ?? 'tree';
  const expanded = reading?.id === key ? reading.expanded : current?.kind === 'video';
  useEffect(() => {
    const tabs = content.current?.querySelector<HTMLElement>('.emw-t-tabs');
    if (!tabs) return;
    if (key === 'tree') tabs.scrollLeft = 0;
    else tabs.querySelector<HTMLElement>('[aria-pressed=true]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [key, expanded]);
  return <section className="emw-builder emw-teach" aria-label="涌现教学工作区" data-testid="teaching-desk"
    data-expanded={expanded || undefined} data-session-id={lesson.treeId} data-node-id={lesson.nodeId}>
    <header>
      <Button variant="ghost" size="sm" onClick={close} data-testid="teaching-close">
        <ArrowLeft size={16} />{lesson.role === 'self' ? '返回' : editable ? '涌现' : '方向图'}
      </Button>
      <strong title={lesson.nodeTitle}>{lesson.nodeTitle}</strong>
      <span>{lesson.role === 'self' ? '我的教学' : <>{lesson.ownerName} <ArrowRight size={15} /> {lesson.teacherName}</>}</span>
      <Button size="sm" className="emw-t-expand" data-testid="teaching-expand"
        onClick={() => setReading({ id: key, expanded: !expanded })}>
        {expanded ? <><MessageSquare size={16} />教学对话</> : <><Maximize2 size={15} />展开</>}
      </Button>
    </header>
    <div className="emw-b-content">
      <section className="emw-b-stage" ref={content}>
        <BranchTabs cards={cards} current={key} show={show} />
        <TeachingStage lesson={lesson} cards={cards} current={current} show={show} choice={choice} choose={choose}
          editable={editable && !desk.sending && !teachingBusy(lesson)} />
      </section>
      <aside className="emw-b-thread">
        <header><GraduationCap size={24} /><div>
          <strong>{editable ? '讲师' : lesson.teacherName} · 教学创作</strong>
          <small title={lesson.source.title}>{lesson.source.title}</small>
        </div>
        <Button variant="ghost" size="sm" disabled={desk.sending} aria-label="刷新教学分支" onClick={desk.refresh}><RotateCw size={16} /></Button></header>
        <TeachingLog lesson={lesson} expanded={expanded} />
        <Actions desk={desk} choice={choice} follow={follow} />
      </aside>
    </div>
  </section>;
}

/** 讲师打开单独授权的方向，不读取开发者的完整私有树或任何草稿。 */
export function TeachingDesk({ userId, id }: { userId?: string; id: string }) {
  const [params, setParams] = useSearchParams();
  const page = useRef<HTMLElement>(null);
  const keyboard = useKeyboardInset(page, useIsMobile());
  const close = (lesson?: Lesson) => setParams(lesson && lesson.role !== 'teacher' ? { tree: lesson.treeId } : {}, { replace: true });
  return <main className="emw surface-tone-dark" ref={page} data-typing={keyboard || undefined}
    style={keyboard ? { height: `calc(100% - ${keyboard}px)` } : undefined} data-testid="emergence-workbench" data-mode="teaching">
    <TeachingContent userId={userId} id={id} initial={params.get('work') || undefined} close={close} />
  </main>;
}

export function TeachingContent({ userId, id, initial, close }: {
  userId?: string; id: string; initial?: string; close: (lesson?: Lesson) => void;
}) {
  const desk = useTeachingDetail(userId, id);
  const lesson = desk.lesson;
  if (lesson) return <Workspace desk={{ ...desk, lesson }} initial={initial} close={() => close(lesson)} />;
  return <div className="emw-b-wait">
    {desk.error ? (desk.revoked ? <p>{desk.error}</p> : <ReadAgain text={desk.error} onRetry={desk.refresh} />)
      : <MapSectionLoader text="正在打开教学分支" />}
    <Button onClick={() => close()}>返回涌现</Button>
  </div>;
}
