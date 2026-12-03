import { useState } from 'react';
import { ArrowUp, Compass, Route, X } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { TraceDialog } from '@/components/emergence/Handoff';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { useIsMobile } from '@/hooks/useBreakpoint';
import type { EmergenceWork } from '@/services/contracts/emergence';
import { kidsOf, parentsOf, WORK_LABEL, type Direction } from './model';
import { Evidence, Score, StatusChip, useOpenWork, WorkThumb } from './pieces';
import { Outlets } from './NodeBar';
import { DirectionFace } from './Stars';
import { growingRun, useSession, useWorkbench } from './store';

/** 已经做出来的：状态、打开、出处 */
function WorkRow({ work, description, onTrace }: { work: EmergenceWork; description: string; onTrace: () => void }) {
  const open = useOpenWork();
  return (
    <li className="emw-work-row" data-testid={`work-${work.kind}`} data-state={work.state}>
      <button type="button" data-testid={`open-${work.kind}`} onClick={() => open(work)}><WorkThumb work={work} description={description} />
        <span><strong>{WORK_LABEL[work.kind]}</strong><em>{work.stateLabel}</em></span></button>
      {work.state !== 'draft' && <Button variant="ghost" size="sm" data-testid={`trace-${work.kind}`} aria-label={`${WORK_LABEL[work.kind]}的出处`} title="出处" onClick={onTrace}><Route size={15} /></Button>}
    </li>
  );
}

/** 改完离开输入框再存：一边打字一边存会和服务端来回打架 */
function Field({ label, value, testId, long, disabled, onSave }: { label: string; value: string; testId: string; long?: boolean; disabled: boolean; onSave: (value: string) => void }) {
  const [text, setText] = useState(value);
  const save = () => { if (text.trim() !== value.trim()) onSave(text.trim()); };
  const props = { 'data-testid': testId, value: text, readOnly: disabled, onBlur: save, onChange: (e: { target: { value: string } }) => setText(e.target.value) };
  return <label className="emw-field"><span>{label}</span>{long ? <textarea rows={2} {...props} /> : <input {...props} placeholder="写一个具体的人" />}</label>;
}

const TIPS = ['第一次来的人也看得懂', '先做最小的一步', '换一种做法试试'];
/** 面板底部一直在的输入框：说一句，马上照这句话往下长 */
function NoteComposer({ direction }: { direction: Direction }) {
  const session = useSession();
  const grow = useWorkbench((s) => s.grow), waiting = useWorkbench((s) => s.busy);
  const [text, setText] = useState('');
  const kids = kidsOf(session, direction.id).length, busy = waiting || Boolean(growingRun(session));
  const say = (value: string) => {
    if (busy || (!value.trim() && kids)) return;
    void grow({ kind: 'explore', nodeId: direction.id, prompt: value.trim() || undefined });
    setText('');
  };
  const label = busy ? '正在长' : text.trim() || kids ? '往下长' : '继续探索';
  return <div className="emw-say" data-testid="composer">
    {/* 点进输入框才给提示，平时不占地方 */}
    <p className="emw-tips">{TIPS.map((t) => <button type="button" key={t} data-testid="note-tip" disabled={busy} onClick={() => say(t)}>{t}</button>)}</p>
    <div className="emw-say-box emw-say-line">
      <label><span className="sr-only">补一句话，照它往下想</span><input data-testid="note-text" value={text} placeholder="补一句话，照它往下想" onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) say(text); }} /></label>
      <div><button type="button" className="emw-say-go" data-testid="say-go" aria-label={label} title={label} disabled={busy || (!text.trim() && kids > 0)} onClick={() => say(text)}>{busy ? <MapSpinner size={15} /> : text.trim() || kids ? <ArrowUp size={18} aria-hidden /> : <Compass size={17} aria-hidden />}</button></div>
    </div>
  </div>;
}

/** 右侧只管两件事：看清这条方向，说一句话。把它做成什么，在画布上的操作条里 */
export function DirectionPanel({ direction, onClose }: { direction: Direction; onClose: () => void }) {
  const session = useSession();
  const patch = useWorkbench((s) => s.patch), editNode = useWorkbench((s) => s.editNode);
  const isMobile = useIsMobile();
  const [tracing, setTracing] = useState<EmergenceWork>();
  const works = session.works.filter((w) => w.nodeId === direction.id);
  const from = parentsOf(session, direction), up = session.directions.find((d) => d.id === direction.parentId);
  const go = (d: Direction) => <button type="button" key={d.id} onClick={() => patch({ selected: d.id })}><DirectionFace session={session} direction={d} size={20} />{d.title}</button>;

  return (
    <div className="emw-panel" data-testid="direction-panel" data-direction={direction.id}>
      <header><DirectionFace session={session} direction={direction} size={34} /><h2>{direction.title}</h2><Button variant="ghost" size="sm" aria-label="收起方向" onClick={onClose}><X size={16} /></Button></header>
      <div className="emw-panel-body">
        <section className="emw-facts" aria-label="现在的情况">
          <p><StatusChip direction={direction} /><Score label="价值" value={direction.value} /><Score label="难度" value={direction.difficulty} /></p>
          {up && <div className="emw-from" data-testid="panel-up">{direction.wish ? `照「${direction.wish}」长自` : '拆自'}{go(up)}</div>}
          {!up && direction.wish && <div className="emw-from">照「{direction.wish}」长出来的</div>}
          {from.length > 0 && <div className="emw-from" data-testid="panel-from">{direction.kind === 'combo' ? '接自' : '想自'}{from.map(go)}</div>}
        </section>
        {isMobile && session.canEdit && <Outlets direction={direction} />}
        {works.length > 0 && <section aria-label="已经做出来的"><h3>已经做出来的</h3><ul className="emw-works">{works.map((w) => <WorkRow key={w.id} work={w} description={direction.description} onTrace={() => setTracing(w)} />)}</ul></section>}

        <p className="emw-lead">{direction.description}</p>
        <section className="emw-plain" aria-label="要交给下一步的内容">
          <Field label="做什么" long testId="direction-task" value={direction.task} disabled={!session.canEdit} onSave={(task) => void editNode(direction.id, { task })} />
          <Field label="给谁看" testId="direction-audience" value={direction.audience} disabled={!session.canEdit} onSave={(audience) => void editNode(direction.id, { audience })} />
        </section>
        {direction.unknown && <section data-testid="panel-unknown"><h3>{direction.kind ? '要先成立' : '要先弄清'}</h3><p className="emw-unknown">{direction.unknown}</p></section>}
        <section><h3>依据</h3><Evidence session={session} direction={direction} /></section>
      </div>
      {session.canEdit && <NoteComposer direction={direction} />}
      {tracing && <TraceDialog workId={tracing.id} onClose={() => setTracing(undefined)} onRead={(ref) => { setTracing(undefined); patch({ reading: ref }); }} onDirection={() => setTracing(undefined)} />}
    </div>
  );
}
