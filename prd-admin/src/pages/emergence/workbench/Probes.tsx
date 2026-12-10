import { useEffect, useRef, useState } from 'react';
import { ChevronDown, CornerDownRight, Plus, RotateCcw, ShieldCheck, Square, X } from 'lucide-react';
import { ReadAgain } from '@/components/emergence/ReadAgain';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { useIsMobile } from '@/hooks/useBreakpoint';
import type { EmergenceProbe, EmergenceProbeState } from '@/services/contracts/emergence';
import { LensArt } from './FlatArt';
import { glyphOf, letterOf } from './lens';
import { LensDialog } from './LensRail';
import { probesOf } from './model';
import { RunClock } from './pieces';
import { Slide } from './Slide';
import { probingRun, runningOf, useSession, useWorkbench } from './store';

const SETTLED: Record<Exclude<EmergenceProbeState, 'open' | 'dropped'>, string> = { firm: '已加固', grown: '已长成方向', clear: '没问出问题' };
/** 场景牌本来就写着怎么做、应该看到什么，说法跟着它 */
const words = (p: EmergenceProbe) => p.lens.code?.startsWith('S-') ? ['怎么做', '应该看到'] : ['怎么看出来', '怎么加固'];

/** 手机上没有左边那一排，论点直接列在面板里，点一下就追问 */
function MobilePick({ target, asked }: { target: string; asked: EmergenceProbe[] }) {
  const lenses = useWorkbench((s) => s.lenses), deck = useWorkbench((s) => s.deck), lensError = useWorkbench((s) => s.lensError), waiting = useWorkbench((s) => s.busy), pinned = useWorkbench((s) => s.pinned);
  const { setDeck, probe, loadLenses } = useWorkbench.getState();
  const busy = Boolean(runningOf(useSession())) || waiting;
  const [adding, setAdding] = useState(false);
  useEffect(() => { void loadLenses(); }, [loadLenses]);
  if (!lenses && lensError) return <ReadAgain text={lensError} onRetry={() => void loadLenses()} />;
  if (!lenses) return <div className="emw-thinking"><MapSpinner size={14} />正在读取论点</div>;
  const fresh = (l: { id: string }) => !asked.some((p) => p.lens.id === l.id);
  /* 置顶的排最前面，下面这一副里就不再重复 */
  const top = pinned.map((id) => lenses.find((l) => l.id === id)).filter((l): l is NonNullable<typeof l> => Boolean(l) && fresh(l!));
  const left = lenses.filter((l) => l.deck === deck && fresh(l) && !pinned.includes(l.id));
  return <Slide className="emw-lens-row" aria-label="用论点追问">
    {top.map((l) => <button type="button" key={l.id} data-testid="lens" data-lens={l.title} data-pinned disabled={busy} onClick={() => void probe(target, { lensId: l.id })}><LensArt glyph={glyphOf(l)} letter={letterOf(l)} />{l.title}</button>)}
    <label><span className="sr-only">哪一副牌</span><select data-testid="deck-select" value={deck} onChange={(e) => setDeck(e.target.value)}>{[...new Set(lenses.map((l) => l.deck))].map((g) => <option key={g}>{g}</option>)}</select></label>
    {left.length > 1 && <button type="button" data-testid="lens" data-whole disabled={busy} onClick={() => void probe(target, { deck })}>整副问一遍</button>}
    {left.slice(0, 20).map((l) => <button type="button" key={l.id} data-testid="lens" data-lens={l.title} disabled={busy} onClick={() => void probe(target, { lensId: l.id })}><LensArt glyph={glyphOf(l)} letter={letterOf(l)} severe={l.severe} />{l.title}</button>)}
    <button type="button" data-testid="lens-add" onClick={() => setAdding(true)}><Plus size={16} aria-hidden />放进来</button>
    {adding && <LensDialog onClose={() => setAdding(false)} />}
  </Slide>;
}

/** 论点问出来的：会出什么问题、怎么看出来、怎么加固。加固以后，办法变成一直带着的要求 */
export function ProbeList({ target }: { target?: string }) {
  const session = useSession();
  const { settle, probe, stop } = useWorkbench.getState();
  const focus = useWorkbench((s) => s.focusProbe), waiting = useWorkbench((s) => s.busy);
  const isMobile = useIsMobile();
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const here = useRef<HTMLLIElement>(null);
  const list = target ? probesOf(session, target) : [];
  const run = probingRun(session), asking = run && run.nodeId === target ? run : undefined;
  const failed = !asking && session.probeFailed?.nodeId === target ? session.probeFailed : undefined;
  const found = focus && list.some((p) => p.id === focus) ? focus : undefined;
  /* 问过的再问一次：翻到上次的结果 */
  useEffect(() => { if (found) { setOpened((o) => ({ ...o, [found]: true })); window.setTimeout(() => here.current?.scrollIntoView({ block: 'nearest' }), 60); } }, [found]);
  if (!target) return null;
  const pick = isMobile && session.canEdit && !asking && <MobilePick target={target} asked={list} />;
  if (!list.length && !asking && !failed) return pick ? <section className="emw-probes"><h3>用一个论点追问它</h3>{pick}</section> : null;
  const open = list.filter((p) => p.state === 'open'), rest = list.filter((p) => p.state !== 'open');
  const mark = (p: EmergenceProbe) => ({ 'data-testid': 'probe', 'data-state': p.state, 'data-lens': p.lens.title, 'data-focus': p.id === found || undefined, ref: p.id === found ? here : undefined });

  return <section className="emw-probes" data-testid="probes" data-open={open.length}>
    <h3>{list.length > 0 ? <>经过 {list.length} 个论点{open.length ? `，${open.length} 处还没处理` : '，都处理了'}</> : asking ? '正在追问' : '追问'}</h3>
    {asking && <div className="emw-asking-row" role="status" data-testid="asking"><MapSpinner size={15} />
      <span><b>{asking.asking ? `正在用「${asking.asking}」追问` : asking.status === 'Queued' || asking.phase === 'read' ? '正在读材料' : asking.deck ? `正在从「${asking.deck}」里挑要紧的` : '正在挑最要紧的问题'}</b>
        <small>{asking.expected > 1 ? `第 ${Math.min(asking.expected, asking.landed + 1)} 张，最多 ${asking.expected} 张` : '就这一张'}，<RunClock /></small></span>
      <button type="button" data-testid="stop-probe" onClick={() => void stop()}><Square size={11} fill="currentColor" aria-hidden />停下</button></div>}
    {failed && <div className="emw-asking-row" role="alert" data-testid="probe-failed"><span><b>没有问成</b><small>{failed.notice}</small></span>
      {session.canEdit && <button type="button" data-testid="probe-retry" disabled={waiting || Boolean(runningOf(session))} onClick={() => void probe(target, failed.lensId ? { lensId: failed.lensId } : { deck: failed.deck ?? '' })}><RotateCcw size={13} aria-hidden />再问一次</button>}</div>}
    {pick}
    <ul>{[...open].reverse().map((p) => { const [see, fix] = words(p); return <li key={p.id} {...mark(p)}>
      <header><LensArt glyph={glyphOf(p.lens)} letter={letterOf(p.lens)} severe={p.lens.severe} /><small><span title={p.lens.source}>{p.lens.deck} · {p.lens.title}</span></small>
        {session.canEdit && <button type="button" aria-label={`不算问题：${p.title}`} title="不算问题" onClick={() => void settle(p.id, 'drop')}><X size={14} /></button>}</header>
      <h4>{p.title}</h4>
      <p>{p.text}</p><dl><dt>{see}</dt><dd>{p.see}</dd><dt>{fix}</dt><dd>{p.fix}</dd></dl>
      {session.canEdit && <footer><button type="button" data-testid="firm" onClick={() => void settle(p.id, 'firm')}><ShieldCheck size={15} aria-hidden />补上，以后都带着</button><button type="button" data-testid="probe-grow" onClick={() => void settle(p.id, 'grow')}><CornerDownRight size={15} aria-hidden />拆出来单独想</button></footer>}
    </li>; })}</ul>
    {/* 处理过的收成一行。点开还看得到当时的问题和办法，去掉了那条要求也在 */}
    {rest.length > 0 && <ul className="emw-mended">{rest.map((p) => { const on = Boolean(opened[p.id]), [see, fix] = words(p); return <li key={p.id} {...mark(p)}>
      <button type="button" aria-expanded={on} onClick={() => setOpened((o) => ({ ...o, [p.id]: !on }))}><i aria-hidden /><span>{p.title}</span><em>{SETTLED[p.state as keyof typeof SETTLED]}</em><ChevronDown size={14} aria-hidden /></button>
      {on && <div data-testid="probe-detail"><small>{p.lens.deck} · {p.lens.title}</small><p>{p.text}</p>{p.fix && <dl><dt>{see}</dt><dd>{p.see}</dd><dt>{fix}</dt><dd>{p.fix}</dd></dl>}</div>}
    </li>; })}</ul>}
  </section>;
}
