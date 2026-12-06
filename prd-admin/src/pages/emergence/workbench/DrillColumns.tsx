/**
 * 分栏：一层一列往右排。点哪条，它下面那一层就排在右边；往下多少层，每一层的卡都一样大、字都完整。
 * 顶上一条路径说明走到了哪，点路径上任何一级退回去。整棵树的样子留给「全貌」。
 */
import { useEffect, useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent } from 'react';
import { ChevronRight, Compass, MessagesSquare, PanelRight, Plus, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { cracksOf, growingAt, kidsOf, openPairs, ORIGIN, rootsOf, type Direction, type Session } from './model';
import { ArmedHint } from './LensRail';
import { Score, StatusChip } from './pieces';
import { planetOf } from './Stars';
import { growingRun, probingRun, useWorkbench } from './store';
import { isStill } from './hero/motion';

const dotOf = (s: Session, d: Direction) => ({ '--planet': `var(--emw-planet-${planetOf(s, d)})` }) as CSSProperties;
/** 从最上面一级走到它，组合和设想自己就是最上面一级 */
export function pathTo(s: Pick<Session, 'directions'>, id?: string): Direction[] {
  const out: Direction[] = [];
  let at = s.directions.find(d => d.id === id);
  while (at && out.length < 200) { out.unshift(at); const up = at.parentId; at = s.directions.find(d => d.id === up); }
  return out;
}
const toField = (id: string) => window.setTimeout(() => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)?.focus(), 80);

function Card({ session, d, on, path, ghost }: { session: Session; d: Direction; on?: boolean; path?: boolean; ghost?: boolean }) {
  const { patch, grow, probe } = useWorkbench.getState();
  const armed = useWorkbench(s => s.armed), lit = useWorkbench(s => s.lit), panel = useWorkbench(s => s.selected), busy = useWorkbench(s => s.busy);
  const kids = kidsOf(session, d.id).length, run = growingRun(session), asking = probingRun(session);
  const works = session.works.filter(w => w.nodeId === d.id).length, states = cracksOf(session, d.id);
  const pick = () => {
    if (ghost) return;
    if (armed) { void probe(d.id, armed); return; }
    useWorkbench.setState({ drill: d.id });
    /* 右边开着详情时，详情跟着换 */
    if (panel && panel !== ORIGIN) patch({ selected: d.id });
  };
  const key = (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } };
  return <article className="emw-cc" data-id={ghost ? undefined : d.id} data-testid={ghost ? 'growing' : 'direction-card'} data-kind={d.kind} data-on={on || undefined} data-path={path || undefined}
    data-dim={lit && !lit.includes(d.id) ? '' : undefined} data-ghost={ghost || undefined} style={dotOf(session, d)}>
    <div className="emw-cc-open" role="button" tabIndex={ghost ? -1 : 0} aria-pressed={on || undefined} aria-label={ghost ? undefined : `往下看：${d.title}`} onClick={pick} onKeyDown={key}>
      <small className="emw-cc-kind"><i aria-hidden />{d.kind === 'combo' ? '组合' : d.kind === 'dream' ? '设想' : ghost ? '正在写' : kids ? `往下 ${kids} 条` : '还没往下想'}</small>
      <h3>{d.title || ' '}</h3>
      <p>{d.description || (ghost ? run?.thinkingTail : '') || ' '}</p>
      {!ghost && d.unknown && <p className="emw-cc-need"><TriangleAlert size={13} aria-hidden /><span><b>{d.kind ? '要先成立' : '要先弄清'}</b>{d.unknown}</span></p>}
      {asking?.nodeId === d.id && <p className="emw-cc-asking" role="status"><MapSpinner size={12} />{asking.asking ? `正在用「${asking.asking}」追问` : '正在追问'}</p>}
    </div>
    {!ghost && <footer>
      <StatusChip direction={d} />
      <Score label="价值" value={d.value} /><Score label="难度" value={d.difficulty} />
      {(works > 0 || states.length > 0) && <span className="emw-cc-meta">{works > 0 && `${works} 件作品`}{works > 0 && states.length > 0 && ' · '}{states.length > 0 && (states.includes('open') ? '有问题没处理' : '已加固')}</span>}
      <span className="emw-cc-acts">
        {!kids && !on && session.canEdit && <button type="button" data-testid="explore" disabled={busy || Boolean(run)} onClick={() => { useWorkbench.setState({ drill: d.id }); void grow({ kind: 'explore', nodeId: d.id }); }}>{run?.nodeId === d.id ? <MapSpinner size={13} /> : <Compass size={14} aria-hidden />}继续探索</button>}
        <button type="button" data-testid="open-detail" aria-label={`详情：${d.title}`} title="详情" onClick={() => patch({ selected: d.id })}><PanelRight size={15} aria-hidden /></button>
      </span>
    </footer>}
  </article>;
}

export function DrillColumns({ session }: { session: Session }) {
  const drill = useWorkbench(s => s.drill), selected = useWorkbench(s => s.selected), armed = useWorkbench(s => s.armed), busy = useWorkbench(s => s.busy);
  const { patch, grow, probe } = useWorkbench.getState();
  const run = growingRun(session), ghost = run ? growingAt(session) : undefined, waiting = busy || Boolean(run);
  /* 进来时看着的那一条：地址或结果卡选过的，否则第一个主方向 */
  const known = session.directions.some(d => d.id === drill);
  useEffect(() => {
    if (selected && selected !== ORIGIN && session.directions.some(d => d.id === selected)) useWorkbench.setState({ drill: selected });
    else if (!known) useWorkbench.setState({ drill: rootsOf(session)[0]?.id });
  }, [selected, known, session]);
  const path = pathTo(session, drill);
  const last = path.at(-1);
  const combos = session.directions.filter(d => d.kind === 'combo'), dreams = session.directions.filter(d => d.kind === 'dream');
  const pairs = openPairs(session).length, roots = rootsOf(session);
  const top = (list: Direction[], kind?: 'combo' | 'dream') => [...list, ...(ghost && (kind ? ghost.kind === kind : !ghost.kind && ghost.parentId === ORIGIN) ? [ghost] : [])];
  const card = (d: Direction) => <Card key={d.id} session={session} d={d} on={d.id === drill} path={path.some(p => p.id === d.id)} ghost={d === ghost} />;

  /* 多了一列、正在写的那条落在最右边、右边的详情开合让出或收回地方：滑到最右 */
  const strip = useRef<HTMLDivElement>(null);
  const depth = path.length, writing = ghost?.parentId === last?.id, side = Boolean(selected);
  useLayoutEffect(() => { const el = strip.current; if (el) el.scrollTo({ left: el.scrollWidth, behavior: isStill() ? 'auto' : 'smooth' }); }, [depth, drill, writing, side]);
  /* 拿着论点时点目标也是追问它 */
  const goal = () => { if (armed) void probe(ORIGIN, armed); else patch({ selected: selected === ORIGIN ? undefined : ORIGIN }); };

  return <div className="emw-drill" data-testid="direction-map" data-layout="columns" data-armed={armed ? '' : undefined}>
    <nav className="emw-path" aria-label="走到了哪">
      <button type="button" className="emw-cc-goal" data-id={ORIGIN} data-testid="sun" aria-pressed={selected === ORIGIN} onClick={goal}><span>目标</span>{session.origin?.title}</button>
      {path.map(d => <span key={d.id}><ChevronRight size={14} aria-hidden /><button type="button" aria-current={d.id === drill ? 'step' : undefined} onClick={() => useWorkbench.setState({ drill: d.id })}>{d.title}</button></span>)}
    </nav>
    <ArmedHint />
    <div className="emw-cols" ref={strip}>
      <section className="emw-col" aria-label="主方向">
        <h2>第 1 层 · 主方向</h2>
        <div className="emw-col-list">
          {top(roots).map(card)}
          {session.canEdit && <button type="button" className="emw-cc-add" data-testid="slot" disabled={waiting} onClick={() => { patch({ selected: ORIGIN }); toField('root-wish'); }}><Plus size={16} aria-hidden />再长一个方向</button>}
          {(combos.length > 0 || ghost?.kind === 'combo' || (session.canEdit && pairs > 0)) && <h3>组合</h3>}
          {top(combos, 'combo').map(card)}
          {session.canEdit && pairs > 0 && run?.kind !== 'combine' && <button type="button" className="emw-cc-add" data-testid="mix-combo" disabled={waiting} onClick={() => void grow({ kind: 'combine' })}><Plus size={16} aria-hidden />{combos.length ? '把新方向也接起来' : '把方向两两接起来'}</button>}
          {(dreams.length > 0 || ghost?.kind === 'dream' || session.canEdit) && <h3>设想</h3>}
          {top(dreams, 'dream').map(card)}
          {session.canEdit && !dreams.length && run?.kind !== 'dream' && <button type="button" className="emw-cc-add" data-testid="mix-dream" disabled={waiting} onClick={() => void grow({ kind: 'dream' })}><Plus size={16} aria-hidden />放开了想：先不管现在能不能做到</button>}
          {session.canEdit && <button type="button" className="emw-cc-add" data-quiet onClick={() => patch({ view: 'discussion', selected: undefined })}><MessagesSquare size={15} aria-hidden />回到讨论</button>}
        </div>
      </section>
      {path.map((p, i) => {
        const kids = [...kidsOf(session, p.id), ...(ghost && !ghost.kind && ghost.parentId === p.id ? [ghost] : [])];
        return <section key={p.id} className="emw-col" aria-label={`从「${p.title}」往下`}>
          <h2 title={p.title}>第 {i + 2} 层 · <b>{p.title}</b></h2>
          <div className="emw-col-list">
            {kids.map(card)}
            {!kids.length && <div className="emw-col-empty">
              <p>这一条还没往下想。</p>
              {session.canEdit && <Button size="sm" data-testid="explore-here" disabled={waiting} onClick={() => void grow({ kind: 'explore', nodeId: p.id })}>{run?.nodeId === p.id ? <MapSpinner size={13} /> : <Compass size={15} aria-hidden />}继续探索</Button>}
            </div>}
          </div>
        </section>;
      })}
    </div>
  </div>;
}
