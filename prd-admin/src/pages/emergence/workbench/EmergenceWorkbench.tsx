import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, ArrowUp, BookOpen, Check, ChevronRight, Columns3, Download, History, Maximize2, Minimize2, Network, Orbit, Paperclip, Plus, Sparkles, Square, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { Button } from '@/components/design/Button';
import { SegmentPills } from '@/components/design/SegmentPills';
import { StreamingText } from '@/components/streaming/StreamingText';
import { ReadAgain } from '@/components/emergence/ReadAgain';
import { whereOf } from '@/components/emergence/paragraph';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useHistoryBackedView } from '@/hooks/useHistoryBackedView';
import { systemDialog } from '@/lib/systemDialog';
import { useLayoutStore } from '@/stores/layoutStore';
import type { EmergenceTreeSummary } from '@/services/contracts/emergence';
import { DirectionMap, ProbeMark } from './DirectionMap';
import { DirectionPanel } from './DirectionPanel';
import { DrillColumns } from './DrillColumns';
import { HistoryDialog, HistoryGrid } from './HistoryDialog';
import { GatherStage, type GatherPhase } from './GatherStage';
import { LensRail } from './LensRail';
import { OriginPanel } from './OriginPanel';
import { ScopePicker } from './ScopePicker';
import { clip, gathered, halfRead, kidsOf, ORIGIN, paragraphCount, refKey, rootsOf, toneVar, WORK_LABEL, type Direction, type Session } from './model';
import { CitedText, ExportDialog, QuoteRef, RunClock, SourceReader, tone, toneOf, useOpenWork } from './pieces';
import { WORK_REGISTRY } from '@/components/emergence/works';
import { TrialSheet } from './TrialSheet';
import { Sky } from './FlatArt';
import { Core, DirectionFace, Orbits, Planet, planetOf } from './Stars';
import { growingRun, probingRun, runningOf, useSession, useWorkbench } from './store';
import { useKeyboardInset } from './useKeyboardInset';
import { Hero, type Flight } from './hero/Hero';
import { useStill } from './hero/motion';
import { Slide } from './Slide';
import { useRiverLines } from './hero/useRiverLines';
import './workbench.css';

/** 方向怎么看：分栏一层一列、层数不限；全貌是整棵树缩在一张图里。只是这台设备上的习惯，记在本地 */
type MapLayout = 'columns' | 'canvas';
const LAYOUT_KEY = 'emergence.map-layout';
const LAYOUTS = [{ value: 'columns', label: '分栏', icon: <Columns3 size={15} aria-hidden /> }, { value: 'canvas', label: '全貌', icon: <Network size={15} aria-hidden /> }] as const;
function useMapLayout() {
  const [layout, setLayout] = useState<MapLayout>(() => { try { return localStorage.getItem(LAYOUT_KEY) === 'canvas' ? 'canvas' : 'columns'; } catch { return 'columns'; } });
  const pick = (next: MapLayout) => { setLayout(next); try { localStorage.setItem(LAYOUT_KEY, next); } catch { /* 记不住就只管这一次 */ } };
  return [layout, pick] as const;
}
/** 全屏：收起左边的系统导航，再请浏览器铺满屏幕。浏览器不肯时至少导航已经收起；按 Esc 退出时导航跟着回来 */
function useWholeScreen() {
  const [on, setOn] = useState(false);
  const bleed = useLayoutStore(s => s.setFullBleedMain);
  useEffect(() => { bleed(on); }, [on, bleed]);
  useEffect(() => {
    const out = () => { if (!document.fullscreenElement) setOn(false); };
    document.addEventListener('fullscreenchange', out);
    return () => { document.removeEventListener('fullscreenchange', out); bleed(false); if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined); };
  }, [bleed]);
  const toggle = () => {
    if (on) { setOn(false); if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined); return; }
    setOn(true);
    void document.documentElement.requestFullscreen?.().catch(() => undefined);
  };
  return [on, toggle] as const;
}

const QUESTIONS = ['几份材料哪里矛盾？', '真正的问题是什么？', '从哪里破局，能产生什么价值？'];

/* ── 输入框只管提问。涌现是另一件事，有自己的位置：首页在星系核下面，聊天时在右边 ── */
function Composer({ studio }: { studio: boolean }) {
  const session = useSession();
  const { draft, note, waiting } = useWorkbench(useShallow(s => ({ draft: s.draft, note: s.note, waiting: s.busy })));
  const { patch, ask, addFiles, removeMaterial, setSystem } = useWorkbench.getState();
  const [picking, setPicking] = useState(false);
  const [adding, setAdding] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const run = runningOf(session), busy = waiting || adding || Boolean(run);
  const own = session.materials.filter(m => m.kind !== 'system');
  const asked = session.messages.filter(m => m.role === 'user').map(m => m.text);
  const suggestions = own.length && asked.length < 3 ? QUESTIONS.slice(own.length > 1 ? 0 : 1).filter(q => !asked.includes(q)) : [];
  const partial = halfRead(session);

  return (
    <div className="emw-compose" data-studio={studio || undefined} data-tour-id="emergence-seed-input">
      <Slide className="emw-scope" data-testid="scope" data-count={session.materials.length}>
        <span>本次范围</span>
        <button type="button" className="emw-chip" data-testid="scope-system" aria-pressed={session.system} disabled={busy || (session.system && !own.length)}
          style={session.system ? toneOf(session.materials.length ? toneVar(session, 'system') : 'var(--emw-m0)') : undefined} onClick={() => void setSystem(!session.system)}>
          {session.system ? <i aria-hidden /> : <Plus size={12} aria-hidden />}系统能力</button>
        {own.map(m => (
          <span key={m.id} className="emw-chip" data-testid="scope-material" data-state={m.state} title={m.message ?? (m.readTo < m.paragraphs ? `共 ${m.paragraphs} 段，一次只读得完前 ${m.readTo} 段` : undefined)} style={tone(session, m.id)}><i aria-hidden />
            <button type="button" onClick={() => patch({ reading: { materialId: m.id, paragraph: 1, materialTitle: m.title, quote: '', hash: '' } })}>{m.title}</button>
            <button type="button" aria-label={`移除 ${m.title}`} disabled={busy || m.kind === 'seed'} onClick={() => void removeMaterial(m.id)}><X size={12} /></button></span>))}
        {session.materials.length > 0 && <em>{paragraphCount(session)} 段</em>}
      </Slide>
      {partial.length > 0 && <p className="emw-partial" data-testid="partial">材料太长，一次读不完：{partial.map(m => `《${clip(m.title, 14)}》读到第 ${m.readTo} 段，共 ${m.paragraphs} 段`).join('；')}。没读到的不会被引用。</p>}
      {own.some(m => m.state !== 'ok') && <p className="emw-error" role="alert">{own.filter(m => m.state !== 'ok').map(m => `《${m.title}》：${m.message}`).join('；')}</p>}
      <label className="emw-question"><span className="sr-only">围绕材料提问</span>
        <textarea data-testid="question" rows={1} value={draft} placeholder={studio ? '接着问' : '围绕材料问一句'} onChange={e => patch({ draft: e.target.value })}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (!busy) void ask(draft); } }} /></label>
      {suggestions.length > 0 && <Slide className="emw-suggest">{suggestions.map(q => <button type="button" key={q} data-testid="suggestion" disabled={busy} onClick={() => void ask(q)}>{q}</button>)}</Slide>}
      <div className="emw-tools" data-tour-id="emergence-steps">
        <Button variant="ghost" size="sm" data-testid="open-picker" disabled={busy} onClick={() => setPicking(true)}><BookOpen size={16} />选知识库</Button>
        <Button variant="ghost" size="sm" data-testid="upload" disabled={busy} onClick={() => file.current?.click()}>{adding ? <MapSpinner size={14} /> : <Paperclip size={16} />}上传材料</Button>
        <span />
        <Button variant="secondary" size="sm" data-testid="ask" disabled={busy || !draft.trim()} onClick={() => void ask(draft)}>{run?.kind === 'discuss' ? <MapSpinner size={14} /> : <ArrowUp size={15} />}提问</Button>
      </div>
      <input ref={file} data-testid="files" hidden type="file" multiple accept=".txt,.md,.markdown,.csv,.json,.yaml,.yml,.log,.pdf,.docx" onChange={async e => { const list = Array.from(e.currentTarget.files ?? []); e.currentTarget.value = ''; setAdding(true); await addFiles(list); setAdding(false); }} />
      {note && <p className="emw-error" role="alert" data-testid="upload-error">{note}</p>}
      {picking && <ScopePicker onClose={() => setPicking(false)} />}
    </div>
  );
}

/* ── 右边那颗核：引用过的原文一段段攒进来，攒了什么、能拿来做什么，一直看得见 ── */
function GatherRail() {
  const session = useSession();
  const waiting = useWorkbench(s => s.busy);
  const { patch, launch } = useWorkbench.getState();
  const used = gathered(session), count = used.length;
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => { if (list.current) list.current.scrollTop = list.current.scrollHeight; }, [count]);
  return <aside className="emw-rail" aria-label="攒下的原文" data-count={count}>
    <div className="emw-rail-sky"><b aria-hidden="true">{count || ''}</b><Orbits tones={used.map(r => toneVar(session, r.materialId))} /></div>
    <div className="emw-rail-head"><h2>{count ? `攒下 ${count} 段原文` : '还没有攒下原文'}</h2>{!count && <p>提问时引用过的原文会一段段攒到这里。不提问也可以直接涌现。</p>}</div>
    <ul ref={list}>{used.map(ref => <li key={refKey(ref)} style={tone(session, ref.materialId)}><button type="button" onClick={() => patch({ reading: ref })}><i aria-hidden /><span>{clip(ref.quote, 30)}</span></button></li>)}</ul>
    <Button variant="primary" data-testid="launch" disabled={waiting || Boolean(runningOf(session))} onClick={() => count ? patch({ setup: { off: [] }, reading: undefined }) : void launch()}><Sparkles size={17} />{session.directions.length ? '再涌现一次' : count ? '用它们涌现' : '直接涌现'}</Button>
  </aside>;
}

/* ── 涌现选择台：从「聊天」换到「涌现」之前停一下，看清用什么、会得到什么 ── */
function SetupStage() {
  const session = useSession();
  const setup = useWorkbench(s => s.setup), waiting = useWorkbench(s => s.busy);
  const { patch, launch } = useWorkbench.getState();
  const [focus, setFocus] = useState(session.directions.length ? '' : session.focus);
  const off = setup?.off ?? [];
  const used = gathered(session), kept = used.filter(r => !off.includes(refKey(r)));
  const stage = useRef<HTMLElement>(null);
  useEffect(() => { stage.current?.focus({ preventScroll: true }); }, []);
  const rest = session.materials.reduce((n, m) => n + m.readTo, 0) - used.length;
  const back = () => patch({ setup: undefined });
  return <section ref={stage} tabIndex={-1} className="emw-setup" data-testid="setup" aria-label="准备涌现" onKeyDown={e => { if (e.key === 'Escape') back(); }}>
    <header><Button variant="ghost" size="sm" data-testid="setup-back" onClick={back}><ArrowLeft size={15} />接着聊</Button></header>
    <div className="emw-setup-body">
      <h2>让这几句话汇到一起</h2>
      <ul>{used.map(ref => { const on = !off.includes(refKey(ref)); return <li key={refKey(ref)} style={tone(session, ref.materialId)}>
        <button type="button" data-testid="setup-ref" aria-pressed={on} onClick={() => patch({ setup: { off: on ? [...off, refKey(ref)] : off.filter(k => k !== refKey(ref)) } })}>
          <span className="emw-check" aria-hidden>{on && <Check size={13} />}</span><span><q>{ref.quote}</q><small>{whereOf(ref)}</small></span></button></li>; })}</ul>
      <label className="emw-focus"><span>我要做什么</span><input data-testid="setup-focus" value={focus} maxLength={200} placeholder="可以不填，从原文里看出来。比如：让客户自己就能选对" onChange={e => setFocus(e.target.value)} /></label>
      {session.directions.length > 0 && <p className="emw-partial">这次会另开一次涌现，已有的方向和作品留在历史里。</p>}
    </div>
    <footer>
      <Orbits tones={kept.map(r => toneVar(session, r.materialId))} />
      <p><b>{kept.length}</b> 段原文<ArrowRight size={14} aria-hidden /><b>1</b> 个原点<ArrowRight size={14} aria-hidden /><b>3</b> 个方向{rest > 0 && <small>其余 {rest} 段也会读</small>}</p>
      <button type="button" className="emw-corebtn" data-testid="setup-go" disabled={waiting} onClick={() => { useWorkbench.setState(s => ({ session: { ...s.session, focus: focus.trim() } })); void launch(); }}>开始<br />涌现</button>
    </footer>
  </section>;
}

/* ── 涌现的结果也是对话里的一条：对话没有变成别的东西 ── */
function ResultCard() {
  const session = useSession();
  const patch = useWorkbench(s => s.patch);
  const roots = rootsOf(session), more = session.directions.length - roots.length;
  return <article className="emw-result" data-testid="result-card">
    <small><Sparkles size={13} aria-hidden />涌现出 {roots.length} 个方向{more > 0 && `，又长出 ${more} 条`}</small><h3>{session.origin?.title}</h3>
    <ul>{roots.map(d => <li key={d.id}><button type="button" onClick={() => patch({ view: 'map', selected: d.id })}><Planet index={planetOf(session, d)} size={44} /><span>{d.title}</span></button></li>)}</ul>
    <Button variant="secondary" size="sm" data-testid="back-to-map" onClick={() => patch({ view: 'map' })}>看方向<ArrowRight size={14} /></Button>
  </article>;
}

/* ── 手机：画布收成一条有层级的列表，层级和画布一致 ── */
function DirectionList({ session, onScroll }: { session: Session; onScroll: (top: number) => void }) {
  const selected = useWorkbench(s => s.selected), waiting = useWorkbench(s => s.busy);
  const { patch, grow } = useWorkbench.getState();
  const open = useOpenWork();
  const flat = (d: Direction, depth: number): { d: Direction; depth: number }[] => [{ d, depth }, ...kidsOf(session, d.id).flatMap(k => flat(k, Math.min(depth + 1, 3)))];
  const combos = session.directions.filter(d => d.kind === 'combo'), dreams = session.directions.filter(d => d.kind === 'dream');
  const run = growingRun(session), busy = waiting || Boolean(run);
  const rows = (list: Direction[]) => <ul>{list.flatMap(d => flat(d, 1)).map(({ d, depth }) => (
    <li key={d.id} data-planet={planetOf(session, d)} data-depth={depth}>
      <button type="button" data-testid="direction-item" aria-pressed={selected === d.id} onClick={() => patch({ selected: d.id })}>
        <DirectionFace session={session} direction={d} size={depth > 1 ? 30 : 46} />
        <span><strong>{d.title}</strong><small>{d.description}</small><ProbeMark session={session} id={d.id} /></span><ChevronRight size={16} aria-hidden /></button>
      {session.works.filter(w => w.nodeId === d.id).map(w => { const Icon = WORK_REGISTRY[w.kind].icon; return <button type="button" key={w.id} className="emw-list-work" data-testid="list-work" data-kind={w.kind} data-state={w.state} onClick={() => open(w)}><Icon size={15} aria-hidden /><span>{WORK_LABEL[w.kind]}</span><em>{w.stateLabel}</em></button>; })}
    </li>))}</ul>;
  return <div className="emw-list" data-testid="direction-list" onScroll={e => onScroll(e.currentTarget.scrollTop)}>
    <h2 className="emw-list-origin">{session.origin?.title}</h2>
    <Button variant="secondary" data-testid="open-sources" onClick={() => patch({ selected: ORIGIN })}><BookOpen size={16} />参考的 {session.materials.length} 份材料，再长一个方向</Button>
    {rows(rootsOf(session))}
    {(combos.length > 0 || session.canEdit) && <h3>组合</h3>}
    {combos.length ? rows(combos) : session.canEdit && rootsOf(session).length > 1 && <Button variant="secondary" data-testid="mix-combo" disabled={busy} onClick={() => void grow({ kind: 'combine' })}>把方向接起来</Button>}
    {(dreams.length > 0 || session.canEdit) && <h3>设想</h3>}
    {dreams.length ? rows(dreams) : session.canEdit && <Button variant="secondary" data-testid="mix-dream" disabled={busy} onClick={() => void grow({ kind: 'dream' })}>放开了想</Button>}
    {run && <div className="emw-thinking" role="status"><MapSpinner size={15} />正在写第 {Math.min(run.expected, run.landed + 1)} 条，共 {run.expected} 条{run.draftTitle && `：${run.draftTitle}`}</div>}
  </div>;
}

/** 正在回答：字一个个出来，写完换成带引用的那一条 */
function Answering({ session }: { session: Session }) {
  const run = runningOf(session);
  if (run?.kind !== 'discuss') return null;
  const text = run.liveText.replace(/\[\d+\]/g, '');
  return <article className="emw-assistant" data-testid="answering">
    {text ? <p className="emw-answer"><StreamingText text={text} streaming /></p> : run.thinkingTail && <p className="emw-thought">{run.thinkingTail}</p>}
    <div className="emw-thinking" role="status"><MapSpinner size={15} />{text ? '正在回答' : `正在对照 ${session.materials.length} 份材料`}，<RunClock /></div>
  </article>;
}

export function EmergenceWorkbench() {
  const session = useSession();
  const { view, selected, reading, setup, settling, opening, missingReason, missingId, history, historyError } = useWorkbench(useShallow(s => ({
    view: s.view, selected: s.selected, reading: s.reading, setup: s.setup, settling: s.settling, opening: s.opening, missingReason: s.missingReason, missingId: s.missingId, history: s.history, historyError: s.historyError,
  })));
  const { patch, open, startNew, launch, loadHistory, refresh, stop, remove } = useWorkbench.getState();
  const waiting = useWorkbench(s => s.busy);
  const isMobile = useIsMobile();
  const [layout, setLayout] = useMapLayout(), [whole, toggleWhole] = useWholeScreen();
  const [params] = useSearchParams();
  const [allHistory, setAllHistory] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [gatherPhase, setGatherPhase] = useState<GatherPhase>('read');
  const onPhase = useCallback((phase: GatherPhase) => setGatherPhase(phase), []);
  const log = useRef<HTMLDivElement>(null);

  /* 打开的是哪一次写在地址里：刷新、从别的页面回来、浏览器返回都落在同一处 */
  const asked = useRef(params.get('node') ?? undefined);
  useHistoryBackedView({
    param: 'tree', value: session.id || null,
    onExit: () => { startNew(); void loadHistory(); },
    onRestore: id => { void open(id, { node: asked.current }); asked.current = undefined; },
  });
  useEffect(() => { void loadHistory(); }, [loadHistory]);
  /* 从网页或条目回来时，那边可能刚做完 */
  useEffect(() => {
    const now = useWorkbench.getState().session;
    if (now.id) void refresh();
    /* 从网页或条目点「回到方向」，这次涌现本来就开着：直接选中那条 */
    if (now.id && now.id === params.get('tree') && now.directions.some(d => d.id === asked.current)) patch({ view: 'map', selected: asked.current });
    const onShow = () => { if (document.visibilityState === 'visible') void refresh(); };
    document.addEventListener('visibilitychange', onShow);
    return () => document.removeEventListener('visibilitychange', onShow);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在进页面时看一次地址
  }, [refresh]);
  /* 有作品正在做：隔一会儿看一眼它到哪了 */
  const making = session.works.some(w => w.state === 'running');
  useEffect(() => {
    if (!making) return;
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void refresh(); }, 5000);
    return () => window.clearInterval(timer);
  }, [making, refresh]);
  /* 弹窗挂在 body 下面，夜色和动不动也要跟过去 */
  useEffect(() => { document.body.dataset.emwNight = ''; return () => { delete document.body.dataset.emwNight; }; }, []);
  const still = useStill();
  useLayoutEffect(() => { document.body.dataset.emwMotion = still ? 'still' : 'on'; return () => { delete document.body.dataset.emwMotion; }; }, [still]);

  const run = runningOf(session);
  const launching = run?.kind === 'launch' || settling;
  const inMap = view === 'map' && session.directions.length > 0 && !launching;
  const studio = Boolean(session.id);
  const turns = session.messages.length, written = run?.kind === 'discuss' ? run.revision : 0;
  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [turns, written, view, session.id]);

  /* 只放了材料、还没问也没涌现，就还在首页：选进来的句子当场流进河里，点那颗太阳就从它们长出来 */
  const untouched = !session.messages.length && !session.directions.length && !run;
  const mode = launching ? 'gather' : inMap ? 'map' : studio && (opening === 'loading' || !untouched) ? 'discussion' : 'home';
  /* 从首页点进汇聚：画布还在动就走转场，走完换成静态的核，整页始终最多一块画布在动 */
  const [live, setLive] = useState(false), [held, setHeld] = useState(false);
  const [from, setFrom] = useState<{ mode: string; home: boolean; flying: boolean }>({ mode, home: false, flying: false });
  if (from.mode !== mode) setFrom({ mode, home: from.mode === 'home', flying: from.mode === 'home' && mode === 'gather' && live });
  const flying = mode === 'gather' && from.mode === 'gather' && from.flying, flight = useRef<Flight>({ at: 1 });
  const landed = useCallback(() => setFrom(f => ({ ...f, flying: false })), []);
  const river = useRiverLines(session, mode === 'home', isMobile);
  /* 地址里写着要打开哪一次，正要去读：不先亮一下首页 */
  const arriving = !session.id && opening === 'idle' && Boolean(params.get('tree'));
  const go = async () => { setHeld(true); await launch(); setHeld(false); };
  const past = (history ?? []).filter(s => s.id !== session.id);
  const picked = session.directions.find(d => d.id === selected), rooted = selected === ORIGIN;
  const pickHistory = (id: string) => { setAllHistory(false); void open(id); };
  const drop = async (item: EmergenceTreeSummary) => {
    const sure = await systemDialog.confirm({ title: `删除「${item.title}」？`, message: '材料清单、讨论和方向都会删掉，不能恢复。已经存进知识库的条目和做好的网页会留着。', confirmText: '删除', cancelText: '留着', tone: 'danger' });
    return sure ? remove(item.id) : false;
  };
  const growing = growingRun(session), probing = probingRun(session);

  const page = useRef<HTMLElement>(null), keyboard = useKeyboardInset(page, isMobile);
  /* 太阳画在内容后面，跟着一起滚走。换一屏是从头看起，太阳也回到原处 */
  const slide = useCallback((top: number) => { page.current?.style.setProperty('--slide', `${-top}px`); }, []);
  const screen = `${mode}|${Boolean(picked || rooted)}|${session.id}`;
  useLayoutEffect(() => slide(0), [screen, slide]);

  return (
    <main ref={page} className="emw surface-tone-dark" data-typing={keyboard || undefined} style={keyboard ? { height: `calc(100% - ${keyboard}px)` } : undefined} data-testid="emergence-workbench" data-mode={mode} data-flying={flying || undefined} data-held={held || undefined} data-phase={launching ? gatherPhase : undefined} data-setup={setup && mode === 'discussion' ? '' : undefined} data-session-id={session.id}>
      <Sky />
      {(mode === 'home' || flying) && !arriving && <Hero phone={isMobile} lines={river.lines} fed={river.fed} held={held} flying={flying} flight={flight} onLive={setLive} onLanded={landed} />}
      <Core />
      <header className="emw-top">
        <span className="emw-brand" data-tour-id="emergence-about"><Orbit size={19} strokeWidth={1.5} aria-hidden />涌现探索</span>
        {growing && <span className="emw-top-run" role="status"><MapSpinner size={13} />正在写第 {Math.min(growing.expected, growing.landed + 1)} 条，<RunClock /></span>}
        {probing && <span className="emw-top-run"><MapSpinner size={13} />{probing.asking ? `正在用「${probing.asking}」追问` : '正在追问'}，<RunClock /></span>}
        <span className="emw-top-actions">
          {inMap && !isMobile && <SegmentPills ariaLabel="方向的看法" options={LAYOUTS} value={layout} onChange={setLayout} />}
          {(growing ?? probing) && <Button variant="ghost" size="sm" data-testid="stop-growing" onClick={() => void stop()}><Square size={13} fill="currentColor" />停下</Button>}
          {inMap && session.canEdit && <Button variant="ghost" size="sm" data-testid="back-to-talk" onClick={() => patch({ view: 'discussion', selected: undefined })}><ArrowLeft size={15} />讨论</Button>}
          {inMap && !isMobile && <Button variant="ghost" size="sm" data-testid="export" onClick={() => setExporting(true)}><Download size={15} />导出</Button>}
          {studio && <Button variant="ghost" size="sm" data-testid="new-session" data-tour-id="emergence-create-tree" onClick={() => { startNew(); void loadHistory(); }}><Plus size={15} />新的涌现</Button>}
          <Button variant="ghost" size="sm" data-testid="all-history" onClick={() => setAllHistory(true)}><History size={16} />历史</Button>
          {!isMobile && <Button variant="ghost" size="sm" data-testid="whole-screen" aria-pressed={whole} title={whole ? '退出全屏（Esc）' : '全屏'} onClick={toggleWhole}>{whole ? <Minimize2 size={15} /> : <Maximize2 size={15} />}{whole ? '退出全屏' : '全屏'}</Button>}
        </span>
      </header>

      {mode === 'home' && <div className="emw-home" onScroll={e => slide(e.currentTarget.scrollTop)}>
        {opening === 'missing' && (missingId ? <ReadAgain text={missingReason} onRetry={() => void open(missingId)} /> : <p className="emw-error" role="alert">{missingReason}</p>)}
        <section className="emw-hero">
          <div><h1 data-tour-id="emergence-hero-title"><span>材料放进来，</span><span>方向浮出来。</span></h1><Composer studio={false} /><p>不想提问，就点这颗太阳，从{session.materials.some(m => m.kind !== 'system') ? `这 ${session.materials.length} 份材料` : '系统能力'}里长出三个方向。</p></div>
          <div className="emw-ignite" data-tour-id="emergence-dimensions"><button type="button" className="emw-corebtn" data-testid="launch" disabled={waiting} onClick={() => void go()}>{waiting ? <MapSpinner size={22} /> : <>直接<br />涌现</>}</button></div>
        </section>
        <section className="emw-recent" aria-label="最近涌现" data-tour-id="emergence-tree-list"><h2>最近涌现</h2>{historyError ? <ReadAgain text={historyError} onRetry={() => void loadHistory()} /> : !history ? <MapSectionLoader text="正在读取" /> : past.length ? <HistoryGrid row items={past.slice(0, 4)} onOpen={pickHistory} /> : <p>做过的涌现会出现在这里。</p>}</section>
      </div>}
      {mode === 'home' && reading && <SourceReader over />}

      {mode === 'discussion' && (opening === 'loading' ? <MapSectionLoader text="正在打开这次涌现" /> : <div className="emw-talk" data-reading={reading ? '' : undefined}>
        <div className="emw-talk-main">
          <div className="emw-log" ref={log} role="log" aria-label="讨论记录">
            {session.messages.map(m => m.role === 'user' ? <p key={m.id} className="emw-user">{m.text}</p> : (
              <article key={m.id} className="emw-assistant" data-testid="answer"><CitedText session={session} text={m.text} refs={m.refs} />
                {m.refs.length > 0 && <footer className="emw-quotes" data-testid="answer-refs" data-count={m.refs.length}><small>引用 {m.refs.length} 段</small>{m.refs.map(ref => <QuoteRef key={refKey(ref)} session={session} value={ref} />)}</footer>}</article>))}
            <Answering session={session} />
            {session.directions.length > 0 && <ResultCard />}
          </div>
          <Composer studio />
        </div>
        {reading ? <SourceReader /> : <GatherRail />}
        {setup && <SetupStage />}
      </div>)}

      {mode === 'gather' && <GatherStage key={session.id} session={session} onPhase={onPhase} lines={from.home || session.materials.every(m => m.kind === 'system') ? river.lines : []} flight={flight} />}

      {mode === 'map' && <div className="emw-canvas">
        {!isMobile && session.canEdit && <LensRail />}
        {isMobile ? (!picked && !rooted && <DirectionList session={session} onScroll={slide} />) : layout === 'columns' ? <DrillColumns session={session} /> : <DirectionMap session={session} narrow={Boolean(picked || rooted || reading)} />}
        {reading ? <SourceReader /> : null}
        {/* 手机上方向占一整屏，能做成什么排在最上面一行 */}
        {rooted && <aside className="emw-side" aria-label="参考的原文" hidden={Boolean(reading) && !isMobile}><OriginPanel onClose={() => patch({ selected: undefined })} /></aside>}
        {picked && <aside className="emw-side" aria-label="选定的方向" hidden={Boolean(reading) && !isMobile}><DirectionPanel key={picked.id} direction={picked} onClose={() => patch({ selected: undefined })} /></aside>}
      </div>}

      {session.canEdit && <TrialSheet />}
      {exporting && <ExportDialog onClose={() => setExporting(false)} />}
      {allHistory && <HistoryDialog current={session.id} onOpen={pickHistory} onRemove={drop} onClose={() => setAllHistory(false)} />}
    </main>
  );
}
