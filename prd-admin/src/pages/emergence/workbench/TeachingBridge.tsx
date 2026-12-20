import { useContext, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ArrowRight, Check, GraduationCap, UserRound, UserRoundPlus } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { UserSearchSelect, type UserSearchSelectProps } from '@/components/UserSearchSelect';
import { AnchoredMenu } from '@/components/ui/AnchoredMenu';
import { Dialog } from '@/components/ui/Dialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { handoffToTeacher, type Lesson } from '@/services/real/emergenceTeaching';
import { TeachingContext, type HandoffTarget } from './teachingContext';
import { TeachingContent } from './TeachingDesk';
import { teachingCards } from './teachingResults';
import { teachingBusy, teachingError, useTeachingList } from './useTeaching';
import './teaching.css';

type Target = HandoffTarget & { anchor: HTMLElement };

function HandoffMenu({ target, userId, treeId, close, saved }: {
  target: Target; userId: string; treeId: string; close: () => void; saved: (item: Lesson) => void;
}) {
  const [stage, setStage] = useState<'choose' | 'search' | 'review'>('choose');
  const [recipient, select] = useState<UserSearchSelectProps['selectedUser']>();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const self = stage === 'choose';
  const review = stage === 'review';
  const ownAccount = recipient?.userId === userId;

  const send = async () => {
    if (pending.current || (!self && (!review || !recipient || ownAccount))) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const source = { treeId, nodeId: target.nodeId, version: target.version };
      const result = await handoffToTeacher(self ? { ...source, self: true, note: '' }
        : { ...source, teacherId: recipient!.userId, note: note.trim() });
      if (!result.success) throw result.error;
      const item = result.data;
      if (item.treeId !== treeId || item.nodeId !== target.nodeId || item.source.version !== target.version ||
        item.role !== (self ? 'self' : 'owner')) throw new Error('交接结果与当前成品不符，请刷新核对。');
      saved(item);
    } catch (e) { setError(teachingError(e)); }
    finally { pending.current = false; setBusy(false); }
  };

  if (self) return <AnchoredMenu open anchorEl={target.anchor} onClose={() => { if (!busy) close(); }} minWidth={284}>
    <div role="group" aria-label="交给讲师" className="emw-transfer-choice">
      <Button data-testid="teaching-self" variant="ghost" disabled={busy} onClick={() => void send()}>
        {busy ? <><MapSpinner size={16} />正在接手</> : <><UserRound size={17} />交给自己</>}
      </Button>
      <Button data-testid="teaching-other" variant="ghost" disabled={busy}
        onClick={() => { setError(''); setStage('search'); }}>
        <UserRoundPlus size={17} />交给别人
      </Button>
      {error && <p role="alert">{error}</p>}
    </div>
  </AnchoredMenu>;

  return <Dialog open onOpenChange={show => { if (!show && !busy) close(); }} maxWidth={486}
    title={review ? '确认交接' : '交给别人'} description={target.title + ' · 成品 V' + target.version}
    content={<div className="emw-transfer">
      {review && recipient ? <>
        <strong>交给 {recipient.displayName} @{recipient.username}</strong>
        {note.trim() && <p>{note.trim()}</p>}
      </> : <>
        <div role="group" aria-label="接手讲师">
          <UserSearchSelect value={recipient?.userId ?? ''} selectedUser={recipient} placeholder="搜索讲师姓名或用户名"
            onChange={id => { if (!id) select(undefined); }} onSelectUser={select} />
          {ownAccount && <p role="alert">这是你的账号。请返回选择「交给自己」。</p>}
        </div>
        <label>交接说明（选填）
          <textarea data-testid="teaching-note" maxLength={1000} rows={3} value={note}
            onChange={e => setNote(e.target.value)} placeholder="谁来学，希望学会什么？" />
        </label>
      </>}
      <p>讲师能查看这版网页和检查项，创建、托管并分享培训资料。其他方向、草稿和开发对话仍由你保管。</p>
      {error && <p role="alert">{error}</p>}
    </div>}
    actions={<>
      <Button disabled={busy} onClick={() => { setStage(review ? 'search' : 'choose'); setError(''); }}>
        {review ? '返回修改' : '返回'}
      </Button>
      {review ? <Button data-testid="teaching-confirm" variant="primary" disabled={busy} onClick={() => void send()}>
        {busy ? <><MapSpinner size={16} />正在交接</> : '确认交接'}
      </Button> : <Button data-testid="teaching-check" variant="primary" disabled={!recipient || ownAccount}
        onClick={() => setStage('review')}>核对交接</Button>}
    </>} />;
}

type ProviderProps = { userId?: string; treeId: string; children: ReactNode };

export function TeachingProvider(props: ProviderProps) {
  return <TeachingSession key={JSON.stringify([props.userId, props.treeId])} {...props} />;
}

function TeachingSession({ userId, treeId, children }: ProviderProps) {
  const [inline, setInline] = useState<{ id: string; work?: string }>();
  const list = useTeachingList(inline ? undefined : userId, treeId);
  const [, setParams] = useSearchParams();
  const [target, setTarget] = useState<Target>();
  const [saved, setSaved] = useState<Lesson>();
  const open = (teaching: string, work?: string) => {
    if (list.items.some(item => item.id === teaching && item.role === 'self')) setInline({ id: teaching, work });
    else setParams({ teaching, ...(work ? { work } : {}) });
  };
  const handoff = (item: HandoffTarget, anchor: HTMLElement) =>
    setTarget(previous => previous?.anchor === anchor ? undefined : { ...item, anchor });

  return <TeachingContext.Provider value={userId ? { lessons: list.items, open, handoff, anchor: target?.anchor } : null}>
    {treeId ? <div className="emw-teach-origin" hidden={!!inline}>{children}</div> : children}
    {inline && <TeachingContent userId={userId} id={inline.id} initial={inline.work} close={() => setInline(undefined)} />}
    {target && treeId && userId && <HandoffMenu target={target} userId={userId} treeId={treeId}
      close={() => setTarget(undefined)} saved={item => {
        setTarget(undefined);
        if (item.role === 'self') setInline({ id: item.id });
        else { setSaved(item); list.refresh(); }
      }} />}
    {saved && <Dialog open onOpenChange={() => setSaved(undefined)} title="交接已送达"
      content={<p>{saved.teacherName} 现在可以在涌现首页打开这份成品。教学成果会挂在「{saved.nodeTitle}」下面。</p>}
      actions={<>
        <Button onClick={() => open(saved.id, 'tree')}>查看教学分支</Button>
        <Button variant="primary" data-testid="teaching-done" onClick={() => setSaved(undefined)}>知道了</Button>
      </>} />}
  </TeachingContext.Provider>;
}

function progress(lesson: Lesson) {
  if (teachingBusy(lesson)) return lesson.phase || '正在创作';
  if (lesson.state === 'failed') return '需要确认';
  if (lesson.share?.active) return '已分享';
  if (lesson.artifacts.length) return lesson.artifacts.length + ' 件成果';
  return lesson.directions.length ? '已生成教学方向' : '待继续涌现';
}

export function ReceivedLessons() {
  const context = useContext(TeachingContext);
  const received = context?.lessons.filter(item => item.role === 'teacher');
  if (!context || !received?.length) return null;
  return <section aria-label="交给我的成品" className="emw-received">
    {received.map(item => <button key={item.id} type="button" data-testid="teaching-received" onClick={() => context.open(item.id)}>
      <GraduationCap size={24} />
      <span><small>交给我的成品 · 来自{item.ownerName}</small><strong>{item.source.title} · V{item.source.version}</strong></span>
      <span>{progress(item)}</span><ArrowRight size={18} />
    </button>)}
  </section>;
}

export function TeachingLinks({ nodeId, title, version, place }: HandoffTarget & { place: 'shelf' | 'panel' | 'preview' | 'list' }) {
  const context = useContext(TeachingContext);
  const trigger = useRef<HTMLButtonElement>(null);
  if (!context) return null;
  const items = context.lessons.filter(item => item.role !== 'teacher' && item.nodeId === nodeId);
  const Wrapper = place === 'panel' ? 'li' : 'div';
  return <Wrapper className="emw-teach-links nodrag" data-place={place} onClick={event => event.stopPropagation()}>
    {items.map(item => <div className="emw-teach-link" key={item.id}>
      <button type="button" data-testid="teaching-branch" aria-label={(item.role === 'self' ? '我的教学' : item.teacherName + '的教学分支') + ' · ' + progress(item)}
        onClick={() => context.open(item.id, item.role === 'self' ? undefined : 'tree')}>
        <GraduationCap size={16} /><span>{item.role === 'self' ? '我的教学' : item.teacherName}</span><small>{progress(item)}</small>
      </button>
      {place !== 'preview' && <div className="emw-teach-results">
        {teachingCards(item).slice(1).map(card =>
          <button key={card.id} type="button" onClick={() => context.open(item.id, card.id)} title={card.title}
            data-testid={'teaching-result-' + card.kind}>
            <card.icon size={16} /><span>{card.label}</span><small>{card.caption}</small>
          </button>)}
      </div>}
    </div>)}
    <Button size="sm" variant={items.length ? 'ghost' : 'secondary'} data-testid={'teaching-handoff-' + place}
      ref={trigger} aria-expanded={context.anchor === trigger.current}
      onClick={event => context.handoff({ nodeId, title, version }, event.currentTarget)}>
      <GraduationCap size={16} />交给讲师
    </Button>
    {place === 'preview' && !!items.length && <small><Check size={14} />交接成果保存在原方向下</small>}
  </Wrapper>;
}
