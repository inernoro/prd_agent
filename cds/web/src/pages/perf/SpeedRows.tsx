import { Clock3 } from 'lucide-react';
import { MIN_SAMPLES, fmtDay, fmtMs, speedKindName, systemId, type PendingSample, type SpeedItem } from '../../../../src/shared/speed';
import { clock, fasterBy, fmtVisitsCount, nameOf, overBar, overText, pips, splitPath } from './speed-view';

interface RowsProps { items: SpeedItem[]; /** 系统编号对名字；只看一个系统时不用写。 */ names?: Map<string, string>; onOpen: (i: SpeedItem) => void }

function Name({ item, names, std }: { item: SpeedItem; names?: Map<string, string>; std?: boolean }) {
  const n = nameOf(item.key), [head, tail] = splitPath(n.path);
  const kindName = speedKindName(item.kind);
  const metaParts = [
    n.tag && (!std || n.tag !== kindName) ? n.tag : '',
    names?.get(systemId(item.projectId, item.site)),
    std && `${kindName} · 标准 ${fmtMs(item.std)}`,
    item.visits30d ? `近 30 天 ${fmtVisitsCount(item.visits30d)}` : '',
  ].filter(Boolean).join(' · ');
  return <span className="sp-name">
    <span className="sp-name-top">
      <code title={n.path}><span>{head}</span><b>{tail}</b></code>
      {item.causeTag && <span className="sp-cause-tag" data-warn={item.causeTag === '伴随报错' || item.causeTag === '近期变慢' || undefined} data-wait={item.causeTag === '新版本待验证' || undefined}>{item.causeTag}</span>}
    </span>
    {item.pending ? <small className="sp-wait"><Pips seen={item.pending.seen} />{names ? `${names.get(systemId(item.projectId, item.site))} · ` : ''}{item.pending.branch} 新版本已上线，还差 {Math.max(1, MIN_SAMPLES - item.pending.seen)} 次访问出结果</small> : metaParts && <small>{metaParts}</small>}
  </span>;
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

/** 刚部署的新版本：清晰追踪 5 次验证访问的倒计时进度。 */
export function PendingVerifyStrip({ items, names, onOpen }: RowsProps) {
  if (!items.length) return null;
  return <section className="sp-plate sp-pending-strip" aria-label={`等待验证 ${items.length} 个`}>
    <div className="sp-pending-head">
      <span className="sp-pending-title"><Clock3 aria-hidden /><b>新版本已部署，正在等待真实访问验证</b><span className="cds-bl-pill">{items.length} 个</span></span>
      <small>每个接口在新版本上满 {MIN_SAMPLES} 次访问后，约 1 分钟自动刷新耗时并回写曲线</small>
    </div>
    <ul className="sp-pending-list">
      {items.slice(0, 6).map(i => {
        const n = nameOf(i.key), p = i.pending!;
        const sys = names?.get(systemId(i.projectId, i.site));
        return <li key={i.projectId + i.key}>
          <button type="button" onClick={() => onOpen(i)}>
            <span className="sp-pending-path">
              <code title={n.path}>{n.path}</code>
              <small>{[sys, `${p.branch} · ${clock(p.at)} 上线`].filter(Boolean).join(' · ')}</small>
            </span>
            <span className="sp-pending-progress">
              <Pips seen={p.seen} />
              <b>{p.seen} / {MIN_SAMPLES} 次</b>
            </span>
          </button>
        </li>;
      })}
    </ul>
  </section>;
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

/** 已自动采集但近 7 天未满 5 次的接口，帮助开发者确认新接口已纳入监控。 */
export function PendingSamplesList({ samples, names }: { samples: readonly PendingSample[]; names?: Map<string, string> }) {
  if (!samples.length) return <p className="sp-empty-inline">当前没有待积累样本的接口</p>;
  return <ul className="sp-samples">{samples.map(s => {
    const n = nameOf(s.key), [head, tail] = splitPath(n.path);
    const kindName = speedKindName(s.kind);
    const meta = [n.tag !== kindName ? n.tag : '', kindName, `标准 ${fmtMs(s.std)}`, names?.get(systemId(s.projectId, s.site))].filter(Boolean).join(' · ');
    return <li key={s.projectId + s.key}>
      <span className="sp-name"><code title={n.path}><span>{head}</span><b>{tail}</b></code><small>{meta}</small></span>
      <span className="sp-sample-cnt"><Pips seen={s.n} /><b>{s.n} / {MIN_SAMPLES} 次</b></span>
    </li>;
  })}</ul>;
}
