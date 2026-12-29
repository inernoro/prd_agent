import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, ArrowUp, ArrowUpRight, BookOpen, ChevronRight, Download, Ellipsis, FilePen, History, Maximize2, MessageCircleQuestion, Minimize2, Orbit, Paperclip, Plus, Sparkles, Square, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { Button } from '@/components/design/Button';
import ContextMenu from '@/components/ui/ContextMenu';
import { StreamingText } from '@/components/streaming/StreamingText';
import { whereOf } from '@/components/emergence/paragraph';
import { ReadAgain } from '@/components/emergence/ReadAgain';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useHistoryBackedView } from '@/hooks/useHistoryBackedView';
import { useAuthStore } from '@/stores/authStore';
import { useLayoutStore } from '@/stores/layoutStore';
import { systemDialog } from '@/lib/systemDialog';
import type { EmergenceTreeSummary } from '@/services/contracts/emergence';
import { DirectionMap, DriveChip, ProbeMark } from './DirectionMap';
import { pathTo, PRIMARY_WIDTH } from './treeLayout';
import { forgetStop, HomeIdeas, useLastStop, ResumeStop, saveStop, stopsOf } from './HomeIdeas';
import { DirectionPanel } from './DirectionPanel';
import { rememberEditor, resumeEditor, type Bookmark } from './drafts';
import { HistoryDialog } from './HistoryDialog';
import { RecentCanvasHistory, type CanvasPreviewCache } from './RecentCanvasHistory';
import { GatherStage, type GatherPhase } from './GatherStage';
import { LensRail } from './LensRail';
import { OriginPanel } from './OriginPanel';
import { ScopePicker } from './ScopePicker';
import { answerPoints, clip, halfRead, kidsOf, ORIGIN, paragraphCount, refKey, rootsOf, STANCE_REGISTRY, toneVar, WORK_LABEL, type Direction, type Session } from './model';
import { AnswerQuote, CitedText, ExportDialog, ReviseDialog, QuoteRef, RunClock, SourceReader, tone, toneOf, useOpenWork } from './pieces';
import { WORK_REGISTRY } from '@/components/emergence/works';
import { TrialSheet } from './TrialSheet';
import { PosterSheet } from './PosterSheet';
import { DreamAsk } from './DreamAsk';
import { Sky } from './FlatArt';
import { Core, DirectionFace, Planet, planetOf } from './Stars';
import { growingRun, probingRun, runningOf, useSession, useWorkbench } from './store';
import { useKeyboardInset } from './useKeyboardInset';
import { Hero, type Flight } from './hero/Hero';
import { Inscription } from './hero/Inscription';
import { OrbitHistory } from './hero/OrbitHistory';
import { Galaxy } from './hero/Galaxy';
import { departure, ReturnToTree, type Passage } from './hero/ReturnToTree';
import './hero/skyline.css';
import { captureIdea, GrowingTree, type Idea } from './hero/GrowingTree';
import { useStill } from './hero/motion';
import { Slide } from './Slide';
import { useRiverLines } from './hero/useRiverLines';
import './workbench.css';
const NO_LINES: never[] = [];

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

/** 菜单挂到页面外，避免被首页滚动区或讨论区裁剪。 */
function MaterialMenu({ busy, adding, onPick, onUpload, hasMaterials }: {
  busy: boolean; adding: boolean; onPick: () => void; onUpload: () => void; hasMaterials: boolean;
}) {
  const system = useWorkbench(s => s.session.system);
  const anchor = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number; above: boolean }>();
  const open = Boolean(pos);
  const width = 184;
  const place = useCallback(() => {
    if (!anchor.current) return;
    const rect = anchor.current.getBoundingClientRect();
    const above = window.innerHeight - rect.bottom < 170 && rect.top > 170;
    setPos({ x: rect.left + (above ? width : 0), y: above ? rect.top - 6 : rect.bottom + 6, above });
  }, []);
  useLayoutEffect(() => {
    if (!open) return;
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [open, place]);
  useEffect(() => { if (busy) setPos(undefined); }, [busy]);
  return <>
    <Button ref={anchor} variant="ghost" className="emw-round emw-add rounded-full" data-testid="add-material" data-tour-id="emergence-scope"
      aria-haspopup="menu" aria-expanded={open} aria-label="添加材料" title="添加材料" disabled={busy} onClick={() => open ? setPos(undefined) : place()}>
      {adding ? <MapSpinner size={18} /> : <Plus size={21} aria-hidden />}
    </Button>
    {pos && !busy && <ContextMenu anchorRef={anchor} x={pos.x} y={pos.y} minWidth={width} placement={pos.above ? 'above' : 'below'}
      label="添加材料" className="surface-tone-dark" note={hasMaterials ? undefined : '当前范围为本系统'}
      onClose={() => setPos(undefined)} items={[
        { key: 'knowledge', label: '选知识库', icon: <BookOpen size={16} />, onClick: onPick },
        { key: 'upload', label: '上传材料', icon: <Paperclip size={16} />, onClick: onUpload },
        ...(hasMaterials ? [{ key: 'system', label: system ? '移除本系统' : '加入本系统', icon: <Orbit size={16} />, onClick: () => void useWorkbench.getState().setSystem(!system) }] : []),
      ]} />}
  </>;
}

/* 请求很快失败时按钮可能在双击之间恢复。只忽略同一串点击的后续事件，键盘激活和主动重试仍有效。 */
function singleClick(send: () => void) {
  return (event: React.MouseEvent<HTMLButtonElement>) => { if (event.detail <= 1) send(); };
}

/* 回车和发送箭头都留在讨论里，只有文字按钮发起涌现。 */
function Composer({ studio, onLaunch, leaving, busy, adding, onUpload }: {
  studio: boolean; leaving?: string; onLaunch: () => void; busy: boolean; adding: boolean; onUpload: (files: File[]) => Promise<void>;
}) {
  const session = useSession();
  const mobileHome = useIsMobile() && !studio;
  const { draft, note } = useWorkbench(useShallow(s => ({ draft: leaving ?? s.draft, note: s.note })));
  const { patch, ask, removeMaterial, setSystem } = useWorkbench.getState();
  const [picking, setPicking] = useState(false);
  const [preview, setPreview] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const run = runningOf(session);
  const own = session.materials.filter(m => m.kind !== 'system');
  const asked = session.messages.filter(m => m.role === 'user').map(m => m.text);
  const typed = draft.trim(), again = session.directions.length > 0;
  const suggestions = own.length && !typed && !asked.length ? QUESTIONS.slice(own.length > 1 ? 0 : 1) : [];
  const partial = halfRead(session);
  const compact = mobileHome && !own.length && !draft && !note;
  const canSend = session.canEdit && !busy && Boolean(typed);
  const send = () => { if (canSend) void ask(draft); };
  const launchLabel = again ? '再次涌现' : '开始涌现';
  const hint = again ? '已有方向会保留在历史里' : typed ? '用输入的内容作为目标生成方向' : asked.length ? '根据讨论和材料生成方向' : `留空也能从${own.length ? '所选材料' : '本系统'}生成方向`;

  const examples = !studio && !own.length && !asked.length && !note && !busy && !typed && !leaving && session.canEdit;
  return (<>
    <div className="emw-compose" data-studio={studio || undefined} data-empty={compact || undefined} data-tour-id="emergence-seed-input">
      {own.length > 0 && <Slide className="emw-scope" data-testid="scope" aria-label="本次范围" role="group" data-count={session.materials.length}>
        {/* 范围只有两种：你放进来的资料，和本系统自己能做什么。没放资料就只看本系统；放了资料就只看资料，要连本系统一起看再点开 */}
        {session.system && <span className="emw-chip" data-testid="scope-system" style={toneOf(toneVar(session, 'system'))}>
          <i aria-hidden />本系统<button type="button" aria-label="移除本系统" disabled={busy} onClick={() => void setSystem(false)}><X size={12} /></button>
        </span>}
        {own.map(m => (
          <span key={m.id} className="emw-chip" data-testid="scope-material" data-state={m.state} title={m.message ?? (m.readTo < m.paragraphs ? `共 ${m.paragraphs} 段，一次只读得完前 ${m.readTo} 段` : undefined)} style={tone(session, m.id)}><i aria-hidden />
            <button type="button" onClick={() => patch({ reading: { materialId: m.id, paragraph: 1, materialTitle: m.title, quote: '', hash: '' } })}>{m.title}</button>
            <button type="button" aria-label={`移除 ${m.title}`} disabled={busy || m.kind === 'seed'} onClick={() => void removeMaterial(m.id)}><X size={12} /></button></span>))}
        {session.materials.length > 0 && <em>{paragraphCount(session)} 段</em>}
      </Slide>}
      {partial.length > 0 && <p className="emw-partial" data-testid="partial">材料太长，一次读不完：{partial.map(m => `《${clip(m.title, 14)}》读到第 ${m.readTo} 段，共 ${m.paragraphs} 段`).join('；')}。没读到的不会被引用。</p>}
      {own.some(m => m.state !== 'ok') && <p className="emw-error" role="alert">{own.filter(m => m.state !== 'ok').map(m => `《${m.title}》：${m.message}`).join('；')}</p>}
      <div className="emw-question">
        <textarea data-testid="question" aria-label="围绕材料提问" rows={1} value={draft} placeholder={examples && preview ? preview : asked.length ? '接着问，或写下新的问题' : mobileHome ? '想解决什么问题？' : '这次想解决什么问题？'} onChange={e => patch({ draft: e.target.value })}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (!e.repeat) send(); } }} />
      </div>
      {suggestions.length > 0 && <Slide className="emw-suggest">{suggestions.map(q => <button type="button" key={q} data-testid="suggestion" disabled={busy} onClick={() => patch({ draft: q })}>{q}</button>)}</Slide>}
      <div className="emw-tools" data-tour-id="emergence-steps">
        <MaterialMenu busy={busy} adding={adding} hasMaterials={own.length > 0} onPick={() => setPicking(true)} onUpload={() => file.current?.click()} />
        {session.canEdit && <Button variant="secondary" className="emw-launch" data-testid="compose-launch" data-tour-id={studio ? undefined : 'emergence-dimensions'}
          title={`${launchLabel}，${hint}`} disabled={busy} onClick={singleClick(onLaunch)}><Sparkles size={16} aria-hidden />{launchLabel}</Button>}
        {!compact && <Button variant="primary" className="emw-send emw-round rounded-full" data-testid="ask" aria-label="发送问题" title="发送问题（Enter）" disabled={!canSend} onClick={singleClick(send)}>
          {run?.kind === 'discuss' ? <MapSpinner size={16} /> : <ArrowUp size={21} strokeWidth={2.3} aria-hidden />}</Button>}
      </div>
      <input ref={file} data-testid="files" hidden type="file" multiple accept=".txt,.md,.markdown,.csv,.json,.yaml,.yml,.log,.pdf,.docx" onChange={e => { const list = Array.from(e.currentTarget.files ?? []); e.currentTarget.value = ''; void onUpload(list); }} />
      {note && <p className="emw-error" role="alert" data-testid="upload-error">{note}</p>}
      {picking && <ScopePicker onClose={() => setPicking(false)} />}
    </div>
    {!studio && <div className="emw-ideas-space">{examples && <HomeIdeas onPreview={setPreview} onPick={text => {
      if (useWorkbench.getState().draft.trim()) return;
      patch({ draft: text });
      document.querySelector<HTMLTextAreaElement>('.emw-hero textarea')?.focus({ preventScroll: true });
    }} />}</div>}
    </>
  );
}

/** 只展示模型给出的下一步问题，正文和引用始终留在回答里。 */
function DiscussionAnswer({ session, message, busy }: { session: Session; message: Session['messages'][number]; busy: boolean }) {
  const ask = useWorkbench(s => s.ask);
  const { text, refs, followUps = [] } = message;
  if (!followUps.length) return <AnswerPoints session={session} text={text} refs={refs} />;
  return <>
    <CitedText session={session} text={text} refs={refs} />
    {refs.length > 0 && <AnswerRefs session={session} refs={refs} />}
    {session.canEdit && <div className="emw-follow-ups" role="group" aria-label="接着问" data-testid="follow-ups">
      <span><MessageCircleQuestion size={15} aria-hidden />接着问</span>
      {followUps.map(question => (
        <button key={question} type="button" data-testid="follow-up" disabled={busy} onClick={singleClick(() => void ask(question, 'followUp'))}>
          <span>{question}</span><ArrowUpRight size={16} aria-hidden />
        </button>
      ))}
    </div>}
  </>;
}

/** 没有追问的历史回答保留原有分点和引用，陈述句不作为按钮。 */
function AnswerPoints({ session, text, refs }: { session: Session; text: string; refs: Session['messages'][number]['refs'] }) {
  const [open, setOpen] = useState<string>();
  const points = answerPoints(text);
  if (points.length < 2) return <><CitedText session={session} text={text} refs={refs} />{refs.length > 0 && <AnswerRefs session={session} refs={refs} />}</>;
  const used = new Set(points.flatMap(p => p.refs)).size;
  return <>
    <ol className="emw-points" data-testid="answer-points">{points.map((p, i) => {
      const shown = p.refs.map(n => ({ n, ref: refs[n - 1] })).filter(x => x.ref), at = shown.find(x => open === `${i}-${x.n}`);
      return <li key={i}>
        <div className="emw-point"><span className="emw-point-index" aria-hidden>{i + 1}</span><span className="emw-point-text">{p.text}</span></div>
        {shown.length > 0 && <span className="emw-point-refs">{shown.map(({ n, ref }) => (
          <button type="button" key={n} className="emw-sup" data-testid="citation" style={tone(session, ref.materialId)} disabled={!ref.quote} aria-pressed={open === `${i}-${n}`} aria-label={`看原文 ${n}：${whereOf(ref)}`} title={whereOf(ref)}
            onClick={() => setOpen(open === `${i}-${n}` ? undefined : `${i}-${n}`)}>{n}</button>))}</span>}
        {at && <AnswerQuote session={session} value={at.ref} />}
      </li>;
    })}</ol>
    {used > 0 && <small className="emw-points-from">{points.length} 点，依据 {used} 段原文</small>}
  </>;
}

/** 回答下面的依据：先收成一行，要看再点开，不和回答抢眼 */
function AnswerRefs({ session, refs }: { session: Session; refs: Session['messages'][number]['refs'] }) {
  const [open, setOpen] = useState(false);
  return <footer className="emw-quotes" data-testid="answer-refs" data-count={refs.length} data-open={open || undefined}>
    <button type="button" className="emw-quotes-toggle" aria-expanded={open} onClick={() => setOpen(!open)}><ChevronRight size={13} aria-hidden />依据 {refs.length} 段原文</button>
    {open && refs.map(ref => <QuoteRef key={refKey(ref)} session={session} value={ref} />)}
  </footer>;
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
function DirectionList({ session, onScroll, onPick }: { session: Session; onScroll: (top: number) => void; onPick: (id: string, button: HTMLElement) => void }) {
  const selected = useWorkbench(s => s.selected), waiting = useWorkbench(s => s.busy);
  const grow = useWorkbench(s => s.grow);
  const open = useOpenWork();
  const flat = (d: Direction, depth: number): { d: Direction; depth: number }[] => [{ d, depth }, ...kidsOf(session, d.id).flatMap(k => flat(k, Math.min(depth + 1, 3)))];
  const combos = session.directions.filter(d => d.kind === 'combo'), dreams = session.directions.filter(d => d.kind === 'dream');
  const run = growingRun(session), busy = waiting || Boolean(run);
  const [dreaming, setDreaming] = useState(false);
  const rows = (list: Direction[]) => <ul>{list.flatMap(d => flat(d, 1)).map(({ d, depth }) => (
    <li key={d.id} data-planet={planetOf(session, d)} data-depth={depth}>
      <button type="button" data-testid="direction-item" data-id={d.id} aria-pressed={selected === d.id} onClick={e => onPick(d.id, e.currentTarget)}>
        <DirectionFace session={session} direction={d} size={depth > 1 ? 30 : 38} />
        <span>{d.stance && <em className="emw-stance" data-testid="stance" data-stance={d.stance}>{STANCE_REGISTRY[d.stance].label}</em>}<strong>{d.title}</strong><small>{d.description}</small><ProbeMark session={session} id={d.id} /></span><ChevronRight size={16} aria-hidden /></button>
      {session.works.filter(w => w.nodeId === d.id).map(w => { const Icon = WORK_REGISTRY[w.kind].icon; return <button type="button" key={w.id} className="emw-list-work" data-testid="list-work" data-kind={w.kind} data-state={w.state} onClick={() => open(w)}><Icon size={15} aria-hidden /><span>{WORK_LABEL[w.kind]}</span><em>{w.stateLabel}</em></button>; })}
    </li>))}</ul>;
  return <div className="emw-list" data-testid="direction-list" onScroll={e => onScroll(e.currentTarget.scrollTop)}>
    <h2 className="emw-list-origin">{session.origin?.title}</h2>
    <div className="emw-list-meta">
      <Button variant="ghost" data-testid="open-sources" data-id={ORIGIN} onClick={e => onPick(ORIGIN, e.currentTarget)}><BookOpen size={16} />{session.materials.length} 份材料{session.canEdit && ' · 再长一个方向'}</Button>
      <DriveChip own={session.canEdit} />
    </div>
    {rows(rootsOf(session))}
    {(combos.length > 0 || session.canEdit) && <h3>组合</h3>}
    {combos.length ? rows(combos) : session.canEdit && rootsOf(session).length > 1 && <Button variant="secondary" data-testid="mix-combo" disabled={busy} onClick={() => void grow({ kind: 'combine' })}>把方向接起来</Button>}
    {(dreams.length > 0 || session.canEdit) && <h3>设想</h3>}
    {dreams.length > 0 && rows(dreams)}
    {session.canEdit && <Button variant="secondary" data-testid="mix-dream" disabled={busy} onClick={() => setDreaming(true)}>放开了想</Button>}
    {dreaming && <DreamAsk onClose={() => setDreaming(false)} />}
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

function MobileMapMenu({ onHistory, onRevise }: { onHistory: () => void; onRevise: () => void }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [at, setAt] = useState<{ x: number; y: number }>();
  return <>
    <Button ref={anchor} variant="ghost" size="sm" aria-label="更多操作" aria-expanded={Boolean(at)} aria-haspopup="menu"
      onClick={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        setAt(at ? undefined : { x: rect.right - 180, y: rect.bottom + 4 });
      }}><Ellipsis size={20} aria-hidden /></Button>
    {at && <ContextMenu anchorRef={anchor} {...at} label="更多操作" className="surface-tone-dark" onClose={() => setAt(undefined)} items={[
      { key: 'revise', label: '改回原文', icon: <FilePen size={16} />, onClick: onRevise },
      { key: 'history', label: '历史涌现', icon: <History size={16} />, onClick: onHistory },
    ]} />}
  </>;
}

export function EmergenceWorkbench() {
  const session = useSession();
  const { view, selected, reading, settling, opening, missingReason, missingId, history, historyError } = useWorkbench(useShallow(s => ({
    view: s.view, selected: s.selected, reading: s.reading, settling: s.settling, opening: s.opening, missingReason: s.missingReason, missingId: s.missingId, history: s.history, historyError: s.historyError,
  })));
  const { patch, open, startNew, launch, loadHistory, refresh, stop, remove, addFiles } = useWorkbench.getState();
  const isMobile = useIsMobile();
  const [whole, toggleWhole] = useWholeScreen();
  const [params] = useSearchParams();
  const [allHistory, setAllHistory] = useState(false);
  const [exporting, setExporting] = useState(false), [revising, setRevising] = useState(false);
  const [gatherPhase, setGatherPhase] = useState<GatherPhase>('read');
  const onPhase = useCallback((phase: GatherPhase) => setGatherPhase(phase), []);
  const log = useRef<HTMLDivElement>(null);

  /* 打开的是哪一次写在地址里：刷新、从别的页面回来、浏览器返回都落在同一处 */
  const asked = useRef(params.get('node') ?? undefined);
  const entry = JSON.stringify([useLocation().key, params.get('node')]);
  const bookmark = useRef<Bookmark>();
  useHistoryBackedView({
    param: 'tree', value: session.id || null,
    onExit: () => { startNew(); void loadHistory(); },
    onRestore: id => {
      const editor = resumeEditor(entry, id);
      bookmark.current = editor?.mark;
      void open(id, { node: editor?.node ?? asked.current, discussion: editor?.node === '' });
      asked.current = undefined;
    },
  });
  useEffect(() => { void loadHistory(); }, [loadHistory]);
  /* 从网页或条目回来时，那边可能刚做完 */
  useEffect(() => {
    const { session: now, opening } = useWorkbench.getState();
    if (now.id && opening === 'idle') void refresh();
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
  // 材料上传完成前，追问、手写提问和涌现都不能先读取旧材料。
  const [adding, setAdding] = useState(false);
  const busy = useWorkbench(s => s.busy) || adding || Boolean(run);
  const composer = { busy, adding, onUpload: async (files: File[]) => {
    setAdding(true);
    try { await addFiles(files); } finally { setAdding(false); }
  } };
  const launching = run?.kind === 'launch' || settling;
  // 只有亲手从首页发起的这一轮带着标题和问题。重开历史、讨论后再涌现仍用原流程。
  const [idea, setIdea] = useState<Idea>();
  const launchedTree = useRef<string>();
  const [prepareTree, setPrepareTree] = useState<string>();
  const growingIdea = launching ? idea : undefined;
  const inMap = view === 'map' && session.directions.length > 0 && (!launching || Boolean(growingIdea && !run && prepareTree === session.id));
  const studio = Boolean(session.id);
  const turns = session.messages.length, written = run?.kind === 'discuss' ? run.revision : 0;
  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [turns, written, view, session.id]);

  /* 只放了材料、还没问也没涌现，就还在首页。 */
  const untouched = !session.messages.length && !session.directions.length && !run;
  const mode = launching ? 'gather' : inMap ? 'map' : studio && (opening === 'loading' || !untouched) ? 'discussion' : 'home';
  /* 从首页点进汇聚：画布还在动就走转场，走完换成静态的核，整页始终最多一块画布在动 */
  const [live, setLive] = useState(false), [held, setHeld] = useState(false);
  const [from, setFrom] = useState<{ mode: string; home: boolean; flying: boolean }>({ mode, home: false, flying: false });
  if (from.mode !== mode) setFrom({ mode, home: from.mode === 'home', flying: from.mode === 'home' && mode === 'gather' && live });
  const flying = mode === 'gather' && (growingIdea ? live && !still : from.mode === 'gather' && from.flying), flight = useRef<Flight>({ at: 1 });
  const landed = useCallback(() => setFrom(f => ({ ...f, flying: false })), []);
  const river = useRiverLines(session, mode === 'home', isMobile);
  /* 地址里写着要打开哪一次，正要去读：不先亮一下首页 */
  const arriving = !session.id && opening === 'idle' && Boolean(params.get('tree'));
  const go = async () => {
    if (held || useWorkbench.getState().busy) return;
    setPrepareTree(undefined);
    setIdea(captureIdea(page.current, useWorkbench.getState().draft));
    setHeld(true);
    try { await launch(); } finally { setHeld(false); }
  };
  useLayoutEffect(() => {
    if (!idea) return;
    if (launching) { launchedTree.current ??= session.id; return; }
    if (held) return;
    // 提交后原草稿会被清掉。只有本轮停在首页且还没有方向时，才把原话交还给输入框。
    if (mode === 'home' && launchedTree.current === session.id && idea.prompt && !useWorkbench.getState().draft) {
      patch({ draft: idea.prompt });
    }
    launchedTree.current = undefined;
    setIdea(undefined);
  }, [idea, held, launching, session.id, mode, patch]);
  const past = useMemo(() => (history ?? []).filter(s => s.id !== session.id).slice(0, 4), [history, session.id]);
  const userId = useAuthStore(state => state.user?.userId);
  const [trailSlot, setTrailSlot] = useState<HTMLDivElement | null>(null);
  const resume = useLastStop(mode === 'home' && !historyError ? userId : undefined, history);
  const [highlight, mark] = useState<string>();
  const [trip, setTrip] = useState<Passage>();
  const finishTrip = useCallback(() => { setTrip(undefined); mark(undefined); }, []);
  const stops = useMemo(() => mode === 'home' && history ? stopsOf(userId) : [], [userId, mode, history]);
  const orbit = mode === 'home' && !arriving && !historyError && past.length > 0;
  const markCard = (el: EventTarget | null) => mark(el instanceof Element ? el.closest<HTMLElement>('[data-session]')?.dataset.session : undefined);
  const atNode = run?.kind === 'explore' ? run.nodeId : selected;
  useEffect(() => {
    if (!inMap || !userId || !atNode || !session.canEdit) return;
    const depth = pathTo(session, atNode).length;
    if (depth) saveStop(userId, { tree: session.id, node: atNode, depth });
  }, [userId, inMap, session, atNode]);
  const canvasPreviews = useMemo<{ userId?: string; cache: CanvasPreviewCache }>(() => ({ userId, cache: new Map() }), [userId]);
  const picked = session.directions.find(d => d.id === selected), rooted = selected === ORIGIN;
  const pickHistory = (id: string, color?: number) => {
    if (trip) return;
    const node = stopsOf(userId).find(s => s.tree === id)?.node;
    const i = color ?? past.findIndex(row => row.id === id);
    const journey = !still && orbit && !allHistory && page.current && i >= 0 && departure(page.current, id, i, node);
    setAllHistory(false);
    mark(undefined);
    if (journey) setTrip(journey);
    else void open(id, { node });
  };
  const drop = async (item: EmergenceTreeSummary) => {
    const sure = await systemDialog.confirm({ title: `删除「${item.title}」？`, message: '材料清单、讨论和方向都会删掉，不能恢复。已经存进知识库的条目和做好的网页会留着。', confirmText: '删除', cancelText: '留着', tone: 'danger' });
    if (!sure || !await remove(item.id)) return false;
    forgetStop(userId, item.id);
    mark(undefined);
    // 第一页删空时仍可能有更早的记录，把后续星球补回近轨。
    void loadHistory();
    return true;
  };
  const growing = growingRun(session), probing = probingRun(session);

  const page = useRef<HTMLElement>(null), keyboard = useKeyboardInset(page, isMobile);
  /* 只在刚生成时检查自动展开的详情。窄窗优先展示三个方向，之后手点卡片和带节点的链接都尊重选择。 */
  const gathering = useRef<string>();
  useLayoutEffect(() => {
    const justOpened = inMap && gathering.current === session.id;
    gathering.current = settling ? session.id : undefined;
    if (!justOpened || !picked || isMobile || session.directions.length !== 3) return;
    const canvas = page.current?.querySelector<HTMLElement>('[data-testid="direction-map"]');
    if (canvas && (canvas.clientWidth < PRIMARY_WIDTH || canvas.clientHeight < canvas.parentElement!.clientHeight)) patch({ selected: undefined });
  }, [settling, inMap, isMobile, session.id, session.directions.length, picked, patch]);
  useLayoutEffect(() => {
    if (opening !== 'idle' || !session.id || params.get('tree') !== session.id) return;
    const node = mode === 'discussion' ? '' : mode === 'map' ? selected : undefined;
    rememberEditor(entry, session.id, session.canEdit ? node : undefined, bookmark.current);
  }, [entry, params, opening, session.id, session.canEdit, mode, selected]);
  /* 手机详情会卸载列表。按点开那张卡距列表顶端的偏移返回，前面增删方向也不会跳行。 */
  const openItem = (id: string, button: HTMLElement) => {
    const list = button.closest('.emw-list');
    if (list) bookmark.current = { tree: session.id, id, offset: button.getBoundingClientRect().top - list.getBoundingClientRect().top, top: list.scrollTop };
    patch({ selected: id });
  };
  const slide = useCallback((top: number) => { page.current?.style.setProperty('--slide', `${-top}px`); }, []);
  const screen = `${mode}|${Boolean(picked || rooted)}|${session.id}`;
  useLayoutEffect(() => {
    const mark = bookmark.current;
    const list = page.current?.querySelector<HTMLElement>('.emw-list');
    if (mark && mark.tree !== session.id) bookmark.current = undefined;
    if (list && mark?.tree === session.id) {
      const item = [...list.querySelectorAll<HTMLElement>('[data-id]')].find(el => el.dataset.id === mark.id);
      // 原本只露出一部分也不擅自挪动。仅当可用高度缩小到看不见它时再往上让。
      const offset = item && mark.offset >= list.clientHeight ? Math.max(0, list.clientHeight - item.offsetHeight) : mark.offset;
      list.scrollTop = item ? list.scrollTop + item.getBoundingClientRect().top - list.getBoundingClientRect().top - offset : mark.top;
      bookmark.current = undefined;
    }
    slide(list?.scrollTop ?? 0);
  }, [screen, isMobile, session.id, slide]);
  const mobileHome = isMobile && mode === 'home';
  const newSessionButton = studio && <Button variant="ghost" size="sm" data-testid="new-session" data-tour-id="emergence-create-tree"
    aria-label="新的涌现" onClick={() => {
      if (trip) return;
      const index = history?.slice(0, 4).findIndex(t => t.id === session.id) ?? -1;
      const journey = !still && !run && inMap && index >= 0 && page.current && departure(page.current, session.id, index, selected, true);
      if (journey) setTrip(journey);
      else { startNew(); void loadHistory(); }
    }}>
    <Plus size={isMobile ? 19 : 15} aria-hidden />{!(isMobile && (growing || probing)) && '新的涌现'}
  </Button>;
  const galaxy = orbit && <Galaxy key={userId} recent={past} stops={stops} exclude={session.id} still={still} busy={!!trip || held || !!reading || allHistory} onPick={pickHistory} />;
  const historyButton = <Button variant="ghost" size="sm" data-testid="all-history" onClick={() => setAllHistory(true)}>
    {mobileHome ? <>全部历史<ChevronRight size={15} aria-hidden /></> : <><History size={16} />历史</>}
  </Button>;

  return (
    <main ref={page} className="emw surface-tone-dark" data-typing={keyboard || undefined} style={keyboard ? { height: `calc(100% - ${keyboard}px)` } : undefined} data-testid="emergence-workbench" data-mode={mode} data-flying={flying || undefined} data-held={held || undefined} data-phase={launching ? gatherPhase : undefined} data-session-id={session.id}
      data-no-motion={still || undefined} data-sprout={growingIdea ? flying ? 'live' : 'still' : undefined}
      data-riding={trip && (trip.back ? 'home' : 'tree')} data-recalling={orbit && highlight || undefined}>
      <Sky />
      {(mode === 'home' || flying) && !arriving && <Hero phone={isMobile} lines={orbit && !river.fed ? NO_LINES : river.lines} fed={river.fed} held={held} flying={flying} flight={flight} onLive={setLive} onLanded={landed} growing={Boolean(growingIdea)} />}
      <Core />
      {!mobileHome && <header className="emw-top">
        <span className="emw-brand" data-tour-id="emergence-about"><Orbit size={19} strokeWidth={1.5} aria-hidden />涌现探索</span>
        {inMap && !isMobile && <div className="emw-trail-slot" ref={setTrailSlot} />}
        {growing && <span className="emw-top-run" role="status"><MapSpinner size={13} />正在写第 {Math.min(growing.expected, growing.landed + 1)} 条，<RunClock /></span>}
        {probing && <span className="emw-top-run"><MapSpinner size={13} />{probing.asking ? `正在用「${probing.asking}」追问` : '正在追问'}，<RunClock /></span>}
        <span className="emw-top-actions">
          {(growing ?? probing) && <Button variant="ghost" size="sm" data-testid="stop-growing" onClick={() => void stop()}><Square size={13} fill="currentColor" />停下</Button>}
          {inMap && session.canEdit && <Button variant="ghost" size="sm" data-testid="back-to-talk" onClick={() => patch({ view: 'discussion', selected: undefined })}><ArrowLeft size={15} />讨论</Button>}
          {inMap && !isMobile && <Button variant="ghost" size="sm" data-testid="revise-open" title="把加固过的、收进袋子的写成修订清单，拿回去改原文档" onClick={() => setRevising(true)}><FilePen size={15} />改回原文</Button>}
          {inMap && !isMobile && <Button variant="ghost" size="sm" data-testid="export" onClick={() => setExporting(true)}><Download size={15} />导出</Button>}
          {galaxy}
          {newSessionButton}
          {inMap && isMobile ? <MobileMapMenu onHistory={() => setAllHistory(true)} onRevise={() => setRevising(true)} /> : historyButton}
          {!isMobile && <Button variant="ghost" size="sm" data-testid="whole-screen" aria-pressed={whole} title={whole ? '退出全屏（Esc）' : '全屏'} onClick={toggleWhole}>{whole ? <Minimize2 size={15} /> : <Maximize2 size={15} />}{whole ? '退出全屏' : '全屏'}</Button>}
        </span>
      </header>}

      {(mode === 'home' || (growingIdea && flying)) && <div className="emw-home" onScroll={e => slide(e.currentTarget.scrollTop)}>
        {mobileHome && newSessionButton}
        {opening === 'missing' && (missingId ? <ReadAgain text={missingReason} onRetry={() => void open(missingId)} /> : <p className="emw-error" role="alert">{missingReason}</p>)}
        <section className="emw-hero">
          <div><Inscription /><Composer {...composer} studio={false} leaving={growingIdea?.prompt} onLaunch={() => void go()} /></div>
        </section>
        {orbit && <OrbitHistory items={past} highlight={highlight} mark={mark} stops={stops} onPick={pickHistory} disabled={!!trip || held} />}
        <section className="emw-recent" aria-label="最近涌现" data-tour-id="emergence-tree-list" data-orbit={past.findIndex(row => row.id === highlight) + 1}
          onPointerOver={e => { if (e.pointerType !== 'touch') markCard(e.target); }} onPointerLeave={() => mark(undefined)}
          onFocus={e => markCard(e.target)} onBlur={() => mark(undefined)}>
          <div className="emw-recent-heading"><h2>最近涌现</h2>{mobileHome && <>{galaxy}{historyButton}</>}
            {resume && !historyError && <ResumeStop stop={resume} onOpen={() => pickHistory(resume.tree)} />}
          </div>
          {historyError ? <ReadAgain text={historyError} onRetry={() => void loadHistory()} /> : !history ? <MapSectionLoader text="正在读取" /> : past.length ? <RecentCanvasHistory key={canvasPreviews.userId} cache={canvasPreviews.cache} items={past} onOpen={pickHistory} onRemove={item => void drop(item)} /> : <p>做过的涌现会出现在这里。</p>}
        </section>
      </div>}
      {mode === 'home' && reading && <SourceReader over />}

      {mode === 'discussion' && (opening === 'loading' ? <MapSectionLoader text="正在打开这次涌现" /> : <div className="emw-talk" data-reading={reading ? '' : undefined}>
        <div className="emw-talk-main">
          <div className="emw-log" ref={log} role="log" aria-label="讨论记录">
            {session.messages.map(m => m.role === 'user' ? <p key={m.id} className="emw-user">{m.text}</p> : (
              <article key={m.id} className="emw-assistant" data-testid="answer"><DiscussionAnswer session={session} message={m} busy={busy} /></article>))}
            <Answering session={session} />
            {session.directions.length > 0 && <ResultCard />}
          </div>
          <Composer {...composer} studio onLaunch={() => void launch()} />
        </div>
        {reading && <SourceReader />}
      </div>)}

      {growingIdea ? <GrowingTree key={session.id} session={session} idea={growingIdea} still={!flying} phone={isMobile} flight={flight} onPrepare={setPrepareTree} />
        : mode === 'gather' && <GatherStage key={session.id} session={session} onPhase={onPhase} lines={from.home || session.materials.every(m => m.kind === 'system') ? river.lines : []} flight={flight} />}

      {inMap && <div key={userId} className="emw-canvas" data-detail={!isMobile && picked && !reading ? '' : undefined}>
        {!isMobile && session.canEdit && <LensRail />}
        {isMobile ? (!picked && !rooted && <DirectionList session={session} onScroll={slide} onPick={openItem} />) : <DirectionMap session={session} trailSlot={trailSlot} preparing={!!growingIdea} arriving={!!trip} narrow={Boolean(picked || rooted || reading)} />}
        {reading ? <SourceReader /> : null}
        {/* 手机上方向占一整屏，能做成什么排在最上面一行 */}
        {rooted && <aside className="emw-side" aria-label="参考的原文" hidden={Boolean(reading) && !isMobile}><OriginPanel onClose={() => patch({ selected: undefined })} /></aside>}
        {picked && <aside className="emw-side" aria-label="选定的方向" hidden={Boolean(reading) && !isMobile}><DirectionPanel key={picked.id} direction={picked} onClose={() => patch({ selected: undefined })} /></aside>}
      </div>}
      {session.canEdit && <TrialSheet />}
      {session.canEdit && <PosterSheet />}
      {exporting && <ExportDialog onClose={() => setExporting(false)} />}
      {revising && <ReviseDialog onClose={() => setRevising(false)} />}
      {allHistory && <HistoryDialog current={session.id} onOpen={pickHistory} onRemove={drop} onClose={() => setAllHistory(false)} />}
      {trip && <ReturnToTree trip={trip} onEnd={finishTrip} />}
    </main>
  );
}
