import { useEffect, useState } from 'react';
import { ArrowUp, FileText, Plus, Sprout, Target, X } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { locateParagraph } from '@/components/emergence/paragraph';
import { ReadAgain } from '@/components/emergence/ReadAgain';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { readEmergenceMaterial } from '@/services';
import type { EmergenceMaterial, EmergenceMaterialText } from '@/services/contracts/emergence';
import { clip, goalRefs, ORIGIN, unusedCount, usageLine, usesAt } from './model';
import { usePanelDraft } from './panelDrafts';
import { NoteList } from './DirectionPanel';
import { Sun } from './Stars';
import { Field, tone } from './pieces';
import { ProbeList } from './Probes';
import { ScopePicker } from './ScopePicker';
import { DirectionFace } from './Stars';
import { growingRun, runningOf, useSession, useWorkbench } from './store';

/** 一份材料先列这么多段，再多的点开看 */
const PAGE = 30;
/** 先摊开这几份，其余点名字再读。材料很多时不一口气全读出来 */
const OPEN_FIRST = 6;

/** 一份材料的每一段：被谁用了、哪些没人用。指着一段，画布上用到它的方向亮着 */
type Pin = { key: string; uses: string[] };
function Paragraphs({ material, pinned, onPin }: { material: EmergenceMaterial; pinned?: Pin; onPin: (pin?: Pin) => void }) {
  const session = useSession();
  const patch = useWorkbench((s) => s.patch), setGoal = useWorkbench((s) => s.setGoal);
  const [text, setText] = useState<EmergenceMaterialText>();
  const [error, setError] = useState('');
  const [turn, setTurn] = useState(0);
  const [shown, setShown] = useState(PAGE);
  useEffect(() => {
    let alive = true;
    setError('');
    void readEmergenceMaterial(session.id, material.id).then((r) => { if (alive) { if (r.success) setText(r.data); else setError(r.error?.message ?? '原文暂时打不开，请稍后再试'); } });
    return () => { alive = false; };
  }, [session.id, material.id, turn]);
  if (error) return <ReadAgain text={error} onRetry={() => setTurn(turn + 1)} />;
  if (!text) return <div className="emw-thinking"><MapSpinner size={14} />正在读取</div>;
  if (text.state !== 'ok') return <p className="emw-legacy">{text.message}</p>;
  return <>
    <ul className="emw-root-list">{text.paragraphs.slice(0, shown).map((quote, i) => {
      const p = i + 1, key = `${material.id}:${p}`, uses = usesAt(session, material.id, p, text.hashes), on = pinned?.key === key;
      const goal = goalRefs(session).some((r) => r.materialId === material.id && locateParagraph(r, text.hashes) === p);
      const unread = p > material.readTo, left = !unread && !uses.length && !goal, ids = uses.map((d) => d.id);
      return <li key={p}><button type="button" data-testid="root-ref" data-ref={key} data-left={left || undefined} data-unread={unread || undefined} aria-pressed={on}
        onMouseEnter={() => patch({ lit: ids })} onMouseLeave={() => patch({ lit: pinned?.uses })} onFocus={() => patch({ lit: ids })} onBlur={() => patch({ lit: pinned?.uses })}
        onClick={() => onPin(on ? undefined : { key, uses: ids })}>
        <i aria-hidden /><span><q>{quote}</q><small>{uses.slice(0, 5).map((d) => <DirectionFace key={d.id} session={session} direction={d} size={15} />)}{uses.length ? `${uses.length} 条方向用到${goal ? '，目标也用到' : ''}` : goal ? '目标用到' : unread ? '太长，这次没读到' : '还没人用'}</small></span></button>
        {on && <span className="emw-root-acts">
          {session.canEdit && <button type="button" className="emw-as-goal" data-testid="as-goal" onClick={() => { void setGoal(clip(quote, 34), { materialId: material.id, paragraph: p, hash: text.hashes[i] }); onPin(undefined); }}><Target size={14} aria-hidden />把这一段定为目标</button>}
          <button type="button" data-testid="root-read" onClick={() => patch({ reading: { materialId: material.id, paragraph: p, materialTitle: material.title, quote, hash: text.hashes[i] } })}>看上下文</button></span>}</li>;
    })}</ul>
    {text.paragraphs.length > shown && <button type="button" className="emw-more" data-testid="root-more" onClick={() => setShown(shown + PAGE * 3)}>还有 {text.paragraphs.length - shown} 段，再看一些</button>}
  </>;
}

/**
 * 点开花盘看到的：我要做什么，参考了哪几份、每一段被谁用了、哪些还没人用。
 * 底部可以再长一个主方向：说一句想要什么，或者直接用没人用的段落。
 */
/** 对照原话和材料时再展开阅读，原点只占一个标题的位置。 */
function OriginGoals() {
  const session = useSession(), busy = useWorkbench(s => s.busy), grow = useWorkbench(s => s.grow);
  const o = session.origin;
  if (!o) return null;
  const asked = o.asked ?? (session.focus || [...session.messages].reverse().find(m => m.role === 'user')?.text);
  const showAsked = asked && asked.trim() !== o.title.trim();
  if (!showAsked && !o.stated && !o.gap) return null;
  return <dl className="emw-goals" data-testid="origin-goals">
    {showAsked && <div><dt>你的原话</dt><dd data-testid="goal-asked">{asked}</dd></div>}
    {o.stated && <div><dt>材料里的目标</dt><dd data-testid="goal-stated">{o.stated}</dd></div>}
    {o.gap && <div><dt>两者的分歧</dt><dd data-testid="goal-gap">{o.gap}
      {session.canEdit && <Button variant="secondary" size="sm" data-testid="grow-gap" disabled={busy || Boolean(runningOf(session))} onClick={() => void grow({ kind: 'root', prompt: o.gap })}><Sprout size={13} aria-hidden />从这里长一个方向</Button>}</dd></div>}
  </dl>;
}

export function OriginPanel({ onClose }: { onClose: () => void }) {
  const session = useSession();
  const patch = useWorkbench((s) => s.patch), grow = useWorkbench((s) => s.grow), setGoal = useWorkbench((s) => s.setGoal), waiting = useWorkbench((s) => s.busy);
  const [adding, setAdding] = useState(false);
  const { text: wish, edit, accepted } = usePanelDraft(ORIGIN);
  const [pinned, setPinned] = useState<Pin>();
  /* 点住的那一段一直亮着，再点一下或换了目标才放开 */
  const pin = (next?: Pin) => { setPinned(next); patch({ lit: next?.uses }); };
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  useEffect(() => () => patch({ lit: undefined }), [patch]);
  const left = unusedCount(session), busy = waiting || Boolean(growingRun(session));
  const go = async () => {
    if (wish.trim() && !busy && await grow({ kind: 'root', prompt: wish.trim() })) accepted();
  };
  return (
    <div className="emw-panel emw-roots" data-testid="origin-panel" data-left={left}>
      <header><Sun /><h2>我要做什么</h2><Button variant="ghost" size="sm" aria-label="收起目标" onClick={onClose}><X size={16} /></Button></header>
      <div className="emw-panel-body">
        <div className="emw-goal"><Field key={session.origin?.title} label="目标" quiet long required maxLength={60} testId="goal" value={session.origin?.title ?? session.title} disabled={!session.canEdit} onSave={(goal) => void setGoal(goal)} /></div>
        <OriginGoals />
        <ProbeList target={session.origin?.id} />
        {session.origin?.id && <NoteList title="整棵树都带着" nodeId={session.origin.id} own={session.origin.notes} />}
        <h3 className="emw-roots-title">参考的原文</h3>
        <div className="emw-roots-sum"><p>{session.materials.length} 份，{usageLine(session)}</p>
          {session.canEdit && <Button variant="ghost" size="sm" data-testid="add-source" onClick={() => setAdding(true)}><Plus size={15} />放进新材料</Button>}</div>
        {session.materials.map((m, i) => {
          const open = opened[m.id] ?? i < OPEN_FIRST;
          return <section key={m.id} style={tone(session, m.id)}>
            <h3><button type="button" aria-expanded={open} onClick={() => setOpened({ ...opened, [m.id]: !open })}><FileText size={14} aria-hidden />{m.title}</button>
              <small>{m.state === 'ok' ? m.storeName ?? (m.kind === 'upload' ? '本次上传' : m.kind === 'system' ? 'MAP' : `${m.paragraphs} 段`) : ''}</small></h3>
            {/* 材料段数变了说明原文改过，重新读一次 */}
            {m.state !== 'ok' ? <p className="emw-legacy">{m.message}</p> : open && <Paragraphs key={m.paragraphs} material={m} pinned={pinned} onPin={pin} />}
          </section>;
        })}
      </div>
      {session.canEdit && <footer className="emw-say" data-testid="root-composer">
        <div className="emw-say-box"><label><span className="sr-only">想要什么方向</span><input data-testid="root-wish" value={wish} placeholder="再长一个方向，说一句想要什么" onChange={(e) => edit({ text: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void go(); }} /></label>
          <div>{left > 0 && <button type="button" data-testid="grow-left" disabled={busy} onClick={() => void grow({ kind: 'root' })}><Sprout size={14} aria-hidden />用没人用的 {left} 段</button>}
            <button type="button" className="emw-say-go" data-testid="root-go" aria-label={busy ? '正在长' : '长出来'} disabled={busy || !wish.trim()} onClick={go}>{busy ? <MapSpinner size={15} /> : <ArrowUp size={18} aria-hidden />}</button></div></div>
      </footer>}
      {adding && <ScopePicker onClose={() => setAdding(false)} />}
    </div>
  );
}
