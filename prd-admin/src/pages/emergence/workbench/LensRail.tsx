import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { Check, ChevronDown, FileUp, Pin, Plus, Tags, Trash2, X } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { ReadAgain } from '@/components/emergence/ReadAgain';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { systemDialog } from '@/lib/systemDialog';
import type { EmergenceLens, EmergenceLensKind } from '@/services/contracts/emergence';
import { KIND_ORDER, kindLabel, kindOf, PROBE_KINDS } from './probeKinds';
import { DeckArt, LensArt } from './FlatArt';
import { glyphOf, letterOf, MAX_CARDS, originOf, readLensFile, toLenses, type LensDraft } from './lens';
import { useWorkbench, type LensPick } from './store';

/** 手上拿着的：一张，或者整副 */
type Held = LensPick & { key: string; title: string; ask: string; lens?: EmergenceLens; from: ReturnType<typeof originOf> };
const DROPPABLE = '.react-flow__node-emergence, .react-flow__node-origin';
const nodeAt = (x: number, y: number) => document.elementFromPoint(x, y)?.closest<HTMLElement>(DROPPABLE) ?? undefined;
export const pickKey = (p: LensPick) => p.lensId ?? `deck:${p.deck}`;
const Art = ({ held }: { held: Pick<Held, 'lens'> }) => held.lens ? <LensArt glyph={glyphOf(held.lens)} letter={letterOf(held.lens)} severe={held.lens.severe} /> : <DeckArt />;

/** 牌上的类别：一类一个字，颜色认类别 */
const Kinds = ({ lens }: { lens: EmergenceLens }) => {
  const kinds = lens.kinds?.length ? lens.kinds : [kindOf(lens)];
  return <small className="emw-lens-kinds" data-testid="lens-kinds" aria-label={`类别：${kinds.map(kindLabel).join('、')}`}>{kinds.map((k) => <i key={k} data-kind-tone={k} title={kindLabel(k)}>{PROBE_KINDS[k].name}</i>)}</small>;
};

/** 左边一排论点。拖到任何一条方向、组合、设想或太阳上，它就替你追问一次；也可以点一张，再点节点 */
export function LensRail() {
  const lenses = useWorkbench((s) => s.lenses), deck = useWorkbench((s) => s.deck), armed = useWorkbench((s) => s.armed), lensError = useWorkbench((s) => s.lensError), pinned = useWorkbench((s) => s.pinned);
  const { arm, probe, setDeck, loadLenses, removeDeck, togglePin, setLensKinds } = useWorkbench.getState();
  const [choosing, setChoosing] = useState(false);
  const [drag, setDrag] = useState<{ held: Held; x: number; y: number; over?: string }>();
  const [tip, setTip] = useState<{ held: Held; top: number; left: number }>();
  const [adding, setAdding] = useState<{ files?: File[] }>();
  const [sorting, setSorting] = useState<{ id: string; top: number; left: number }>();
  const rail = useRef<HTMLElement>(null);
  const press = useRef<{ held: Held; x: number; y: number; moved: boolean; node?: HTMLElement } | undefined>(undefined);
  const mark = (node?: HTMLElement) => { const p = press.current; if (p && p.node !== node) { p.node?.removeAttribute('data-over'); node?.setAttribute('data-over', ''); p.node = node; } };

  useEffect(() => { void loadLenses(); }, [loadLenses]);
  useEffect(() => {
    if (!armed) return;
    const off = (e: KeyboardEvent) => { if (e.key === 'Escape') arm(undefined); };
    window.addEventListener('keydown', off);
    return () => window.removeEventListener('keydown', off);
  }, [armed, arm]);
  useEffect(() => {
    if (!sorting) return;
    const shut = (e: Event) => { if (!(e.target as Element).closest?.('.emw-kind-menu, .emw-lens-sort')) setSorting(undefined); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setSorting(undefined); };
    window.addEventListener('pointerdown', shut); window.addEventListener('keydown', esc);
    return () => { window.removeEventListener('pointerdown', shut); window.removeEventListener('keydown', esc); };
  }, [sorting]);
  useEffect(() => {
    if (!choosing) return;
    const shut = (e: Event) => { if (!(e.target as Element).closest?.('.emw-decks, .emw-deck-pick')) setChoosing(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setChoosing(false); };
    window.addEventListener('pointerdown', shut); window.addEventListener('keydown', esc);
    return () => { window.removeEventListener('pointerdown', shut); window.removeEventListener('keydown', esc); };
  }, [choosing]);

  const toggle = (held: Held) => arm(armed && pickKey(armed) === held.key ? undefined : held);
  const move = (e: PointerEvent) => {
    const p = press.current;
    if (!p || (!p.moved && Math.hypot(e.clientX - p.x, e.clientY - p.y) < 6)) return;
    p.moved = true;
    const node = nodeAt(e.clientX, e.clientY);
    mark(node); setTip(undefined);
    setDrag({ held: p.held, x: e.clientX, y: e.clientY, over: node && (node.querySelector('h2, h3')?.textContent ?? '') });
  };
  const drop = (e: PointerEvent, cancelled = false) => {
    const p = press.current;
    if (!p) return;
    const node = p.moved && !cancelled ? nodeAt(e.clientX, e.clientY) : undefined;
    mark(undefined); press.current = undefined; setDrag(undefined);
    if (node?.dataset.id) void probe(node.dataset.id, p.held);
    else if (!p.moved && !cancelled) toggle(p.held);
  };

  if (!lenses && lensError) return <aside className="emw-lenses" aria-label="我的论点" data-testid="lens-rail"><h2>我的论点</h2><ReadAgain text="没读到" onRetry={() => void loadLenses()} /></aside>;
  if (!lenses) return <aside className="emw-lenses" aria-label="我的论点" data-testid="lens-rail"><h2>我的论点</h2><span className="emw-lenses-wait" role="status"><MapSpinner size={16} /><span className="sr-only">正在读取论点</span></span></aside>;
  const decks = [...new Set(lenses.map((l) => l.deck))], cards = lenses.filter((l) => l.deck === deck);
  /* 置顶的按置顶的先后排，不跟着换牌走 */
  const top = pinned.map((id) => lenses.find((l) => l.id === id)).filter((l): l is EmergenceLens => Boolean(l));
  const whole: Held = { key: `deck:${deck}`, deck, title: deck, ask: `${cards.length} 张里挑最要紧的，一次最多问三张`, from: { ...originOf({ ...cards[0], part: undefined }), view: deck } };
  const one = (lens: EmergenceLens): Held => ({ key: lens.id, lensId: lens.id, title: lens.title, ask: lens.ask, lens, from: originOf(lens) });
  const card = (held: Held) => <button type="button" key={held.key} data-testid="lens" data-lens={held.title} data-whole={!held.lens || undefined} aria-pressed={Boolean(armed) && pickKey(armed!) === held.key} aria-label={`${held.title}：${held.ask}`} data-lifted={drag?.held.key === held.key || undefined}
    onPointerDown={(e) => { if (e.button) return; press.current = { held, x: e.clientX, y: e.clientY, moved: false }; if (e.pointerType === 'mouse') e.currentTarget.setPointerCapture(e.pointerId); }}
    onPointerMove={(e) => { if (e.pointerType === 'mouse' || e.pointerType === 'pen') move(e); }} onPointerUp={(e) => drop(e)} onPointerCancel={(e) => drop(e, true)}
    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(held); } }}
    onMouseEnter={(e) => setTip({ held, top: e.currentTarget.getBoundingClientRect().top, left: (rail.current?.getBoundingClientRect().right ?? 0) + 4 })} onMouseLeave={() => setTip(undefined)}>
    <Art held={held} /><span>{held.lens ? held.title : '整副问一遍'}</span>{held.lens && <Kinds lens={held.lens} />}</button>;
  /* 一张牌带一枚图钉：鼠标移上来才出现，置顶了的一直亮着 */
  const cell = (lens: EmergenceLens) => { const on = pinned.includes(lens.id); return <div className="emw-lens-cell" key={lens.id}>{card(one(lens))}
    <button type="button" className="emw-lens-pin" data-testid="lens-pin" aria-pressed={on} aria-label={on ? `取消置顶「${lens.title}」` : `置顶「${lens.title}」`} title={on ? '取消置顶' : '置顶'} onClick={() => void togglePin(lens.id)}><Pin size={13} aria-hidden fill={on ? 'currentColor' : 'none'} /></button>
    {lens.own && <button type="button" className="emw-lens-sort" data-testid="lens-sort" aria-expanded={sorting?.id === lens.id} aria-label={`改「${lens.title}」属于哪几类推演`} title="改类别"
      onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setSorting(sorting?.id === lens.id ? undefined : { id: lens.id, top: r.top, left: (rail.current?.getBoundingClientRect().right ?? r.right) + 4 }); }}><Tags size={13} aria-hidden /></button>}</div>; };
  const parts = [...new Set(cards.map((l) => l.part))];
  const forget = async (name: string) => {
    setChoosing(false);
    if (await systemDialog.confirm({ title: `去掉「${name}」这一副？`, message: '问过的结果都留着，只是左边不再有这副牌。想再用，重新放一次文件就行。', confirmText: '去掉', cancelText: '留着', tone: 'danger' })) await removeDeck(name);
  };

  return <aside ref={rail} className="emw-lenses" aria-label="我的论点" data-testid="lens-rail" data-count={lenses.length}
    onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }} onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); setAdding({ files: Array.from(e.dataTransfer.files) }); } }}>
    {top.length > 0 && <><h2>置顶</h2><section className="emw-lenses-pinned" aria-label="置顶" data-testid="pinned" data-tour-id="emergence-skills">{top.map(cell)}</section></>}
    <h2>我的论点</h2>
    <button type="button" className="emw-deck-pick" data-testid="deck-pick" aria-expanded={choosing} aria-label={`换一副牌，现在是${deck}`} onClick={() => setChoosing((v) => !v)}><span>{deck}</span><ChevronDown size={13} aria-hidden /></button>
    {choosing && <div className="emw-decks" role="menu" aria-label="换一副牌">{decks.map((g) => {
      const of = lenses.filter((l) => l.deck === g);
      return <div key={g}><button type="button" role="menuitemradio" aria-checked={g === deck} data-testid="deck" data-deck={g} onClick={() => { setDeck(g); setChoosing(false); }}><strong>{g}<em>{of.length} 张</em></strong><small>{of[0].source ?? '我写的'}</small></button>
        {of[0].own && <button type="button" className="emw-deck-x" aria-label={`去掉「${g}」`} title="去掉这一副" onClick={() => void forget(g)}><Trash2 size={14} /></button>}</div>;
    })}</div>}
    <div className="emw-lenses-list" key={deck} onScroll={() => setTip(undefined)}>
      <section aria-label="整副">{card(whole)}</section>
      {parts.map((p) => <section key={p ?? ''} aria-label={p ?? deck}>{p && <h3 title={p}>{p}</h3>}{cards.filter((l) => l.part === p).map(cell)}</section>)}
    </div>
    <button type="button" className="emw-lens-add" data-testid="lens-add" onClick={() => setAdding({})}><Plus size={17} aria-hidden />放进来</button>
    {tip && !drag && !armed && <div className="emw-lens-tip" role="tooltip" style={{ top: Math.min(tip.top, window.innerHeight - 150), left: tip.left }}><b>{tip.held.lens?.code && `${tip.held.lens.code} `}{tip.held.title}</b><p>{tip.held.ask}</p>
      <dl className="emw-lens-from">{tip.held.lens && <><dt>类别</dt><dd>{(tip.held.lens.kinds?.length ? tip.held.lens.kinds : ['weigh' as const]).map(kindLabel).join('、')}{tip.held.lens.kindsGuessed && '（自动归的）'}</dd></>}<dt>出自</dt><dd>{tip.held.from.place}</dd>{tip.held.from.view && <><dt>观点</dt><dd>{tip.held.from.view}</dd></>}</dl><small>拖到一条方向上，或点一下再点方向</small></div>}
    {drag && <div className="emw-lens-ghost" style={{ left: drag.x, top: drag.y }} aria-hidden="true"><Art held={drag.held} /><span>{drag.held.title}</span>{drag.over && <em>追问「{drag.over}」</em>}</div>}
    {sorting && (() => { const lens = lenses.find((l) => l.id === sorting.id); if (!lens) return null; const now = lens.kinds?.length ? lens.kinds : [kindOf(lens)];
      const flip = (k: EmergenceLensKind) => { const next = now.includes(k) ? now.filter((x) => x !== k) : [...now, k].slice(-3); if (next.length) void setLensKinds(lens.id, next); };
      return <div className="emw-kind-menu" role="group" aria-label={`「${lens.title}」属于哪几类`} data-testid="kind-menu" style={{ top: Math.min(sorting.top, window.innerHeight - 330), left: sorting.left }}>
        <b>「{lens.title}」属于哪几类</b><small>最多三类，第一类决定卡上的动效{lens.kindsGuessed ? '。现在是按内容自动归的' : ''}</small>
        {KIND_ORDER.map((k) => <button type="button" key={k} data-kind-tone={k} data-testid="kind-option" data-kind={k} aria-pressed={now.includes(k)} disabled={now.length === 1 && now.includes(k)} onClick={() => flip(k)}>
          <i aria-hidden>{now.includes(k) ? <Check size={12} /> : null}</i><span><strong>{kindLabel(k)}</strong><em>{PROBE_KINDS[k].does}</em></span></button>)}
      </div>; })()}
    {adding && <LensDialog files={adding.files} onClose={() => setAdding(undefined)} />}
  </aside>;
}

const HAS: [keyof LensDraft, string][] = [['breaks', '什么时候不成立'], ['see', '怎么验'], ['fix', '怎么兜住']];
/** 放进自己的论点：选文件或粘贴，先看拆成了哪几张，再决定放哪些 */
export function LensDialog({ files, onClose }: { files?: File[]; onClose: () => void }) {
  const addLenses = useWorkbench((s) => s.addLenses), isMobile = useIsMobile();
  const [text, setText] = useState('');
  const [found, setFound] = useState<LensDraft[]>([]);
  const [off, setOff] = useState<string[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState<'read' | 'save'>();
  const input = useRef<HTMLInputElement>(null);
  const read = async (list: File[]) => {
    setBusy('read'); setErrors([]);
    for (const f of list) {
      const got = await readLensFile(f);
      if ('error' in got) { setErrors((e) => [...e, got.error]); continue; }
      const cards = toLenses(got.text, f.name);
      if (cards.length) setFound((old) => [...old.filter((o) => !cards.some((c) => c.id === o.id)), ...cards]);
      else setErrors((e) => [...e, `《${f.name}》里没找到可以当论点的句子。一行写一条，或者表格里有名字和说明两列`]);
    }
    setBusy(undefined);
  };
  const first = useRef(files);
  useEffect(() => { const list = first.current; first.current = undefined; if (list?.length) void read(list); }, []);
  const typed = toLenses(text, '我写的'), all = [...found, ...typed], kept = all.filter((l) => !off.includes(l.id));
  const save = async () => {
    setBusy('save');
    const problem = await addLenses(kept.slice(0, MAX_CARDS));
    setBusy(undefined);
    if (problem) setErrors([problem]); else onClose();
  };
  return <ResponsiveDialog open onOpenChange={(open) => { if (!open) onClose(); }} title="放进你的论点" maxWidth={620} mobileHeight="full" content={
    <div className="emw-lens-dialog">
      <p>评分表、检查清单、你常用的追问，都可以。每一条会变成一张卡，先看拆成了哪几张，再决定放哪些。</p>
      <div className="emw-lens-in">
        <button type="button" data-testid="lens-pick" disabled={busy === 'read'} onClick={() => input.current?.click()}>{busy === 'read' ? <MapSpinner size={20} /> : <FileUp size={20} strokeWidth={1.6} aria-hidden />}<b>选一份文件</b><small>Word、Excel、文本</small></button>
        <label><span className="sr-only">或者直接写</span><textarea data-testid="lens-text" rows={4} value={text} placeholder={'或者直接写，一行一条\n反着想：如果一开始就不做，会怎样'} onChange={(e) => setText(e.target.value)} /></label>
      </div>
      <input ref={input} data-testid="lens-files" hidden type="file" multiple accept=".docx,.xlsx,.txt,.md,.markdown,.csv,.tsv,.doc,.xls,.pdf" onChange={async (e) => { const list = Array.from(e.currentTarget.files ?? []); e.currentTarget.value = ''; await read(list); }} />
      {errors.map((e) => <p key={e} className="emw-error" role="alert" data-testid="lens-error">{e}</p>)}
      {all.length > 0 && <ul aria-label="拆出来的论点">{all.map((l) => { const on = !off.includes(l.id); const has = HAS.filter(([k]) => l[k] && l[k] !== l.ask).map(([, label]) => label); return <li key={l.id}><button type="button" data-testid="lens-found" aria-pressed={on} onClick={() => setOff((o) => on ? [...o, l.id] : o.filter((x) => x !== l.id))}><span className="emw-check" aria-hidden>{on && <Check size={13} />}</span><span><strong>{l.code && `${l.code} `}{l.title}</strong><small>{l.ask}</small>{has.length > 0 && <small className="emw-lens-has">{has.join('、')}，一起带上了</small>}</span></button></li>; })}</ul>}
      <footer><span>{all.length ? `拆出 ${all.length} 张，选了 ${kept.length} 张${kept.length > MAX_CARDS ? `，一次最多放 ${MAX_CARDS} 张` : ''}` : '还没有论点'}</span><Button variant="primary" size="sm" data-testid="lens-apply" disabled={!kept.length || Boolean(busy)} onClick={() => void save()}>{busy === 'save' && <MapSpinner size={14} />}{isMobile ? '放进来' : '放进左边'}</Button></footer>
    </div>} />;
}

/** 拿着一张论点时，画布顶上说清下一步 */
export function ArmedHint() {
  const armed = useWorkbench((s) => s.armed), lenses = useWorkbench((s) => s.lenses), arm = useWorkbench((s) => s.arm);
  if (!armed) return null;
  const name = armed.lensId ? lenses?.find((l) => l.id === armed.lensId)?.title : armed.deck;
  return <p className="emw-armed" role="status" data-testid="armed">拿着「{name}」，点一个节点，键盘选中后按回车也行<button type="button" aria-label="放下" onClick={() => arm(undefined)}><X size={14} /></button></p>;
}
