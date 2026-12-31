import { MIN_SAMPLES, fmtDay, fmtMs, systemId, type SpeedItem } from '../../../../src/shared/speed';
import { fasterBy, nameOf, overBar, overText, pips, splitPath } from './speed-view';

interface RowsProps { items: SpeedItem[]; /** 系统编号对名字；只看一个系统时不用写。 */ names?: Map<string, string>; onOpen: (i: SpeedItem) => void }

function Name({ item, names, std }: { item: SpeedItem; names?: Map<string, string>; std?: boolean }) {
  const n = nameOf(item.key), [head, tail] = splitPath(n.path), note = [n.tag, names?.get(systemId(item.projectId, item.site)), std && `标准 ${fmtMs(item.std)}`].filter(Boolean).join(' · ');
  return <span className="sp-name"><code title={n.path}><span>{head}</span><b>{tail}</b></code>{item.pending ? <small className="sp-wait"><Pips seen={item.pending.seen} />{names ? `${names.get(systemId(item.projectId, item.site))} · ` : ''}新版本已上线，等访问</small> : note && <small>{note}</small>}</span>;
}
const says = (i: SpeedItem) => { const n = nameOf(i.key); return `${n.tag} ${n.path}，现在 ${fmtMs(i.now.p75)}，标准 ${fmtMs(i.std)}`; };

/** 慢的：左边缘是标准线，往右越长超得越多，刻度和上面的泳道一致，最该先改的在最上面。 */
export function SlowRows({ items, names, onOpen }: RowsProps) {
  const { width, ticks } = overBar(items.map(i => i.now.p75 / i.std)), same = items.every(i => i.std === items[0].std);
  return <div className="sp-plate"><ol className="sp-slow">
    <li className="sp-slow-line" aria-hidden><span /><span /><i><b>{same ? `标准 ${fmtMs(items[0].std)}` : '标准线'}</b>{ticks.map(t => <em key={t.name} style={{ left: `${t.at}%` }}>{t.name}</em>)}</i></li>
    {items.map((i, k) => <li key={i.projectId + i.key}><button type="button" onClick={() => onOpen(i)} aria-label={says(i)}>
      <span className="sp-rank">{k + 1}</span>
      <Name item={i} names={names} std={!same} />
      <span className="sp-over"><i style={{ width: `${width(i.now.p75 / i.std)}%` }} /></span>
      <span className="sp-time"><b>{fmtMs(i.now.p75)}</b><small>{overText(i.now.p75 / i.std)}</small></span>
    </button></li>)}
  </ol></div>;
}

/** 改好的：灰的是原来，绿的是现在，竖线是标准。 */
export function FixedRows({ items, names, onOpen }: RowsProps) {
  return <div className="sp-plate"><ul className="sp-fixed">{items.map(i => {
    const max = Math.max(i.was ?? 0, i.std) * 1.02;
    return <li key={i.projectId + i.key}><button type="button" onClick={() => onOpen(i)} aria-label={`${says(i)}，原来 ${fmtMs(i.was ?? 0)}`}>
      <Name item={i} names={names} />
      <span className="sp-drop"><s style={{ width: `${(i.was ?? 0) / max * 100}%` }} /><i style={{ width: `${Math.max(1, i.now.p75 / max * 100)}%` }} /><u style={{ left: `${i.std / max * 100}%` }} /></span>
      <span className="sp-was"><s>{fmtMs(i.was ?? 0)}</s><b>{fmtMs(i.now.p75)}</b></span>
      <span className="sp-time"><b>快 {fasterBy(i)}%</b><small>{i.since && fmtDay(i.since)}</small></span>
    </button></li>;
  })}</ul></div>;
}

/** 新版本攒访问：满格就出新结果。 */
export function Pips({ seen }: { seen: number }) {
  return <span className="sp-pips" role="img" aria-label={`新版本已有 ${seen} 次访问，满 ${MIN_SAMPLES} 次出结果`} title={`新版本 ${seen} / ${MIN_SAMPLES} 次访问`}>{pips(seen).map((on, i) => <i key={i} data-on={on || undefined} />)}</span>;
}

/** 不慢的：整条槽就是标准，用了多少填多少。 */
export function OkRows({ items, names, onOpen }: RowsProps) {
  return <ul className="sp-fine">{items.map(i => <li key={i.projectId + i.key}><button type="button" onClick={() => onOpen(i)} aria-label={says(i)}>
    <Name item={i} names={names} />
    <span className="sp-used"><i style={{ width: `${Math.min(100, Math.max(2, i.now.p75 / i.std * 100))}%` }} /></span>
    <b>{fmtMs(i.now.p75)}</b>
  </button></li>)}</ul>;
}
