import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { BookOpenText, CornerDownRight, FileText, Globe2, Orbit, type LucideIcon } from 'lucide-react';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { changeEmergenceStore, getEmergenceHandoff, getEmergenceHandoffBySite, readEmergenceMaterial } from '@/services';
import { listDocumentStoresWithPreview } from '@/services/real/documentStore';
import { toast } from '@/lib/toast';
import type { EmergenceHandoff, EmergenceMaterialText, EmergenceRef, EmergenceWorkKind } from '@/services/contracts/emergence';
import './handoff.css';

/**
 * 从涌现交出来的内容，在接手的页面上怎么看：交代、材料、出处、原文。
 * 涌现页和各个接手页用的是同一份，不在各自的页面里再写一遍。
 */
const WORK: Record<EmergenceWorkKind, { icon: LucideIcon; label: string }> = { web: { icon: Globe2, label: '网页' }, knowledge: { icon: BookOpenText, label: '条目' } };
const TONES = 5;
/** 材料颜色按第一次出现的先后给，和涌现页的用色同一组 */
const tone = (refs: EmergenceRef[], ref: EmergenceRef) =>
  ({ '--tone': `var(--emw-m${Math.max(0, [...new Set(refs.map((r) => r.materialId))].indexOf(ref.materialId)) % TONES})` }) as CSSProperties;

export const directionPath = (h: EmergenceHandoff) => `/emergence?tree=${h.work.treeId}&node=${h.work.nodeId}`;

/** 引用的那一段现在在第几段。原文改过、找不到了就是 0 */
export function locateParagraph(ref: Pick<EmergenceRef, 'paragraph' | 'hash'>, hashes: string[]) {
  if (hashes[ref.paragraph - 1] === ref.hash) return ref.paragraph;
  return hashes.indexOf(ref.hash) + 1;
}

/** 整篇原文，被引用的那一段标出来。每次打开都重新读，权限也重新核对 */
export function MaterialReader({ treeId, value, style }: { treeId: string; value: EmergenceRef; style?: CSSProperties }) {
  const [state, setState] = useState<{ id: string; text?: EmergenceMaterialText; error?: string }>({ id: '' });
  const hit = useRef<HTMLParagraphElement>(null);
  const { materialId } = value;
  useEffect(() => {
    let alive = true;
    void readEmergenceMaterial(treeId, materialId).then((r) => {
      if (alive) setState(r.success ? { id: materialId, text: r.data } : { id: materialId, error: r.error?.message ?? '原文暂时打不开，请稍后再试' });
    });
    return () => { alive = false; };
  }, [treeId, materialId]);
  const text = state.id === materialId ? state.text : undefined;
  const at = text && value.hash ? locateParagraph(value, text.hashes) : value.paragraph;
  useEffect(() => { if (text) hit.current?.scrollIntoView({ block: 'center' }); }, [text, at]);
  if (state.id === materialId && (state.error || (text && text.state !== 'ok'))) return <p className="emw-reader-note" role="alert">{state.error ?? text?.message}</p>;
  if (!text) return <MapSectionLoader text="正在打开原文" />;
  return <div className="emw-reader-body" style={style} data-testid="source-reader" data-material={materialId} data-paragraph={at}>
    {at === 0 && <blockquote className="emw-reader-note" data-testid="source-changed"><b>原文已更新</b>当时引用的是：「{value.quote}」</blockquote>}
    {text.paragraphs.map((p, i) => <p key={i} ref={i + 1 === at ? hit : undefined} data-hit={i + 1 === at || undefined}><span>{i + 1}</span>{p}</p>)}
  </div>;
}

const where = (r: EmergenceRef) => r.quote ? `${r.materialTitle} · 第 ${r.paragraph} 段` : '你没有权限查看这份材料';
/** 引用的原文。点开就是那一段 */
export function QuoteList({ treeId, refs, onRead }: { treeId: string; refs: EmergenceRef[]; onRead?: (ref: EmergenceRef) => void }) {
  const [reading, setReading] = useState<EmergenceRef>();
  return <><ul className="emw-evidence">{refs.map((ref) => (
    <li key={`${ref.materialId}:${ref.paragraph}`} style={tone(refs, ref)}><button type="button" data-testid="evidence" disabled={!ref.quote} onClick={() => onRead ? onRead(ref) : setReading(ref)}>{ref.quote && <q>{ref.quote}</q>}<small>{where(ref)}</small></button></li>
  ))}</ul>
    {reading && <ResponsiveDialog open onOpenChange={(open) => { if (!open) setReading(undefined); }} title={reading.materialTitle} maxWidth={640} mobileHeight="full" content={<div className="emw-reader-dialog"><MaterialReader treeId={treeId} value={reading} style={tone(refs, reading)} /></div>} />}
  </>;
}

/** 接手的页面一打开就看到：来自哪条方向，做什么、给谁看，材料是哪几段 */
export function HandoffStrip({ handoff, children }: { handoff: EmergenceHandoff; children?: ReactNode }) {
  const navigate = useNavigate();
  const [tracing, setTracing] = useState(false);
  const { refs } = handoff;
  return <section className="emw-handoff" data-testid="handoff-strip" data-kind={handoff.work.kind} aria-label="从涌现带入">
    <header><Orbit size={15} aria-hidden /><span>从涌现带入</span>
      <button type="button" data-testid="handoff-direction" onClick={() => navigate(directionPath(handoff))}>{handoff.nodeTitle}</button>
      <button type="button" data-testid="handoff-trace" onClick={() => setTracing(true)}>出处</button></header>
    <h3>交代<small>只给智能体看，不写进作品</small></h3>
    <dl>
      <dt>做什么</dt><dd data-testid="handoff-task">{handoff.task}</dd>
      {handoff.audience && <><dt>给谁看</dt><dd data-testid="handoff-audience">{handoff.audience}</dd></>}
      {handoff.unknown && <><dt>还不知道</dt><dd data-testid="handoff-unknown">{handoff.unknown}</dd></>}
    </dl>
    <h3>材料<small>作品里的说法从这里来</small></h3>
    {refs.length > 0 ? <QuoteList treeId={handoff.work.treeId} refs={refs} /> : <p className="emw-legacy">{handoff.legacyGrounding || '没有写下依据。'}<small>来自方向说明，不是能逐段核对的原文。</small></p>}
    {children}
    {tracing && <TraceDialog workId={handoff.work.id} onClose={() => setTracing(false)} onDirection={() => navigate(directionPath(handoff))} />}
  </section>;
}

/** 出处：从作品往回走到原文的每一步，每一步都能打开 */
export function TraceDialog({ workId, onClose, onRead, onDirection }: { workId: string; onClose: () => void; onRead?: (ref: EmergenceRef) => void; onDirection: () => void }) {
  const [state, setState] = useState<{ handoff?: EmergenceHandoff; error?: string }>({});
  useEffect(() => {
    let alive = true;
    void getEmergenceHandoff(workId).then((r) => { if (alive) setState(r.success ? { handoff: r.data } : { error: r.error?.message ?? '出处暂时打不开，请稍后再试' }); });
    return () => { alive = false; };
  }, [workId]);
  const { handoff: h, error } = state;
  const row = (Icon: LucideIcon, label: string, title: string, note: ReactNode, action?: () => void) => (
    <li data-testid="trace-step"><span className="emw-trace-icon"><Icon size={16} /></span><div><small>{label}</small>
      {action ? <button type="button" onClick={action}>{title}</button> : <strong>{title}</strong>}{note}</div></li>
  );
  return <ResponsiveDialog open onOpenChange={(open) => { if (!open) onClose(); }} title={h ? `《${h.work.title}》的出处` : '出处'} maxWidth={620} mobileHeight="full" content={
    error ? <p role="alert">{error}</p> : !h ? <MapSectionLoader text="正在查出处" /> : <ol className="emw-trace" data-testid="trace">
      {row(WORK[h.work.kind].icon, WORK[h.work.kind].label, h.work.title, <p>{h.work.stateLabel}</p>)}
      {row(CornerDownRight, '选定的方向', h.nodeTitle, <p>{h.task}</p>, () => { onClose(); onDirection(); })}
      {row(Orbit, '原点', h.originTitle ?? '', <p>{h.rounds ? `来自 ${h.rounds} 轮讨论` : '直接涌现，没有讨论'}</p>)}
      <li data-testid="trace-step"><span className="emw-trace-icon"><FileText size={16} /></span><div><small>原文</small>
        {h.refs.length ? <QuoteList treeId={h.work.treeId} refs={h.refs} onRead={onRead} /> : <p>{h.legacyGrounding} 来自方向说明，不是能逐段核对的原文。</p>}</div></li>
    </ol>} />;
}

/** 一张做好的网页，来自哪条方向。不是从涌现来的什么都不显示 */
export function HandoffBar({ siteId }: { siteId: string }) {
  const navigate = useNavigate();
  const [handoff, setHandoff] = useState<EmergenceHandoff | null>(null);
  const [tracing, setTracing] = useState(false);
  useEffect(() => {
    let alive = true;
    void getEmergenceHandoffBySite(siteId).then((r) => { if (alive && r.success) setHandoff(r.data); });
    return () => { alive = false; };
  }, [siteId]);
  if (!handoff) return null;
  const back = () => navigate(directionPath(handoff));
  return <div className="emw-handoff-bar" data-testid="handoff-bar"><Orbit size={14} aria-hidden /><span>来自方向</span><button type="button" data-testid="handoff-direction" onClick={back}>{handoff.nodeTitle}</button>
    <button type="button" data-testid="handoff-trace" onClick={() => setTracing(true)}>出处</button>
    {tracing && <TraceDialog workId={handoff.work.id} onClose={() => setTracing(false)} onDirection={back} />}</div>;
}

/** 从方向存下来的知识条目：正文下面是给下一个智能体的交代，也可以在这里换一个知识库 */
export function EntryHandoff({ workId, onMoved }: { workId: string; onMoved: (storeId: string) => void }) {
  const [handoff, setHandoff] = useState<EmergenceHandoff | null>(null);
  const [stores, setStores] = useState<{ id: string; name: string }[]>([]);
  const [moving, setMoving] = useState(false);
  useEffect(() => {
    let alive = true;
    /* 交代只有存它的人看得到，别人打开这篇条目只看正文 */
    void getEmergenceHandoff(workId).then((r) => { if (alive && r.success) setHandoff(r.data); });
    void listDocumentStoresWithPreview(1, 200).then((r) => { if (alive && r.success) setStores(r.data.items.map((s) => ({ id: s.id, name: s.name }))); });
    return () => { alive = false; };
  }, [workId]);
  if (!handoff) return null;
  const move = async (storeId: string) => {
    setMoving(true);
    const result = await changeEmergenceStore(workId, storeId);
    setMoving(false);
    if (!result.success) { toast.error(result.error?.message ?? '没有换成，请再试一次'); return; }
    toast.success(result.data.work.stateLabel);
    onMoved(storeId);
  };
  return <HandoffStrip handoff={handoff}>
    <label className="emw-store"><span>存在哪个知识库</span><select data-testid="store-select" disabled={moving || !stores.length} value={handoff.work.storeId ?? ''} onChange={(e) => void move(e.target.value)}>
      {!stores.some((s) => s.id === handoff.work.storeId) && <option value={handoff.work.storeId ?? ''}>{handoff.work.storeName ?? '当前知识库'}</option>}
      {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
  </HandoffStrip>;
}
