import { useContext, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ArrowRight, Check, GraduationCap, UserRoundPlus } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { Dialog } from '@/components/ui/Dialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { handoffToTeacher, type Lesson } from '@/services/real/emergenceTeaching';
import { TeachingContext, type HandoffTarget } from './teachingContext';
import { teachingCards } from './teachingResults';
import { teachingBusy, teachingError, useTeachingList } from './useTeaching';
import './teaching.css';

function HandoffDialog({ target, treeId, close, saved }: {
  target: HandoffTarget; treeId: string; close: () => void; saved: (item: Lesson) => void;
}) {
  const [username, setUsername] = useState('');
  const [note, setNote] = useState('');
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);

  const send = async () => {
    if (!review || !username.trim() || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await handoffToTeacher({ treeId, nodeId: target.nodeId, username: username.trim(), note: note.trim() });
      if (!result.success) throw result.error;
      saved(result.data);
    } catch (e) { setError(teachingError(e)); }
    finally { pending.current = false; setBusy(false); }
  };

  return <Dialog open onOpenChange={show => { if (!show && !busy) close(); }} maxWidth={486}
    title={review ? '确认交接' : '交给讲师'} contentClassName="surface-tone-dark"
    description={target.title + ' · 成品 V' + target.version}
    content={<div className="emw-transfer">
      {review ? <>
        <strong>将这版成品交给 @{username.trim()}</strong>
        {note.trim() && <p>{note.trim()}</p>}
      </> : <>
        <label>讲师的 MAP 用户名
          <input data-testid="teaching-username" autoComplete="off" maxLength={128} value={username}
            onChange={e => setUsername(e.target.value)} placeholder="输入对方的登录用户名" />
        </label>
        <label>交接说明（选填）
          <textarea data-testid="teaching-note" maxLength={1000} rows={3} value={note}
            onChange={e => setNote(e.target.value)} placeholder="谁来学，希望学会什么？" />
        </label>
      </>}
      <p>讲师能查看这版网页和检查项，创建、托管并分享培训资料。其他方向、草稿和开发对话仍由你保管。</p>
      {error && <p role="alert">{error}</p>}
    </div>}
    actions={<>
      <Button disabled={busy} onClick={() => { if (review) { setReview(false); setError(''); } else close(); }}>{review ? '返回修改' : '取消'}</Button>
      {review ? <Button data-testid="teaching-confirm" variant="primary" disabled={busy} onClick={() => void send()}>
        {busy ? <><MapSpinner size={16} />正在交接</> : '确认交接'}
      </Button> : <Button data-testid="teaching-check" variant="primary" disabled={!username.trim()} onClick={() => setReview(true)}>核对交接</Button>}
    </>} />;
}

export function TeachingProvider({ userId, treeId, children }: { userId?: string; treeId: string; children: ReactNode }) {
  const list = useTeachingList(userId, treeId);
  const [, setParams] = useSearchParams();
  const [target, setTarget] = useState<HandoffTarget>();
  const [saved, setSaved] = useState<Lesson>();
  const open = (teaching: string, work?: string) => setParams({ teaching, ...(work ? { work } : {}) });
  const context = { lessons: list.items, open, handoff: setTarget };
  return <TeachingContext.Provider value={userId ? context : null}>
    {children}
    {target && treeId && <HandoffDialog target={target} treeId={treeId} close={() => setTarget(undefined)}
      saved={item => { setTarget(undefined); setSaved(item); list.refresh(); }} />}
    {saved && <Dialog open onOpenChange={() => setSaved(undefined)} title="交接已送达" contentClassName="surface-tone-dark"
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
  if (!context) return null;
  const items = context.lessons.filter(item => item.role === 'owner' && item.nodeId === nodeId);
  const Wrapper = place === 'panel' ? 'li' : 'div';
  return <Wrapper className="emw-teach-links nodrag" data-place={place} onClick={event => event.stopPropagation()}>
    {items.map(item => <div className="emw-teach-link" key={item.id}>
      <button type="button" data-testid="teaching-branch" aria-label={item.teacherName + '的教学分支 · ' + progress(item)}
        onClick={() => context.open(item.id, 'tree')}>
        <GraduationCap size={16} /><span>{item.teacherName}</span><small>{progress(item)}</small>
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
      onClick={() => context.handoff({ nodeId, title, version })}>
      {items.length ? <UserRoundPlus size={15} /> : <GraduationCap size={16} />}
      {items.length ? '交给另一位讲师' : '交给讲师'}
    </Button>
    {place === 'preview' && !!items.length && <small><Check size={14} />交接成果保存在原方向下</small>}
  </Wrapper>;
}
