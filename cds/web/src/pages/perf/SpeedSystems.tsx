import { useMemo, useState } from 'react';
import { ChevronRight, Globe, Search } from 'lucide-react';
import { HEALTH_GOAL, fmtMs, meetsGoal, okPercent, type CurvePoint, type SpeedItem } from '../../../../src/shared/speed';
import { Spark } from './SpeedChart';
import { fmtVisitsCount, nameOf } from './speed-view';

export interface SystemRowData {
  id: string;
  projectId: string;
  site?: string;
  ownerName?: string;
  name: string;
  items: SpeedItem[];
  visits: number;
  few: number;
  curve: CurvePoint[];
}

type FilterMode = 'all' | 'bad' | 'ok';

/**
 * 系统健康榜：默认替代晦涩的对数散点图，一眼看清每个系统（及多网站）达标比例、最慢瓶颈与 30 天走势。
 */
export function SpeedSystems({ systems, onVisit, onOpenEndpoint }: {
  systems: readonly SystemRowData[];
  onVisit: (id: string) => void;
  onOpenEndpoint: (item: SpeedItem) => void;
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<FilterMode>('all');

  const rows = useMemo(() => systems.map(s => {
    const slow = s.items.filter(i => i.state === 'slow');
    const fixed = s.items.filter(i => i.state === 'fixed');
    const percent = okPercent({ ok: s.items.length - slow.length, slow: slow.length }) ?? 0;
    const worst = [...slow].sort((a, b) => b.now.p75 / b.std - a.now.p75 / a.std)[0];
    return { ...s, slowCount: slow.length, fixedCount: fixed.length, okCount: s.items.length - slow.length, percent, good: meetsGoal(percent), worst };
  }), [systems]);

  const badCount = rows.filter(r => !r.good).length;
  const okCount = rows.length - badCount;
  const q = query.trim().toLowerCase();
  const visible = rows.filter(r => {
    if (filter === 'bad' && r.good) return false;
    if (filter === 'ok' && !r.good) return false;
    if (!q) return true;
    return r.name.toLowerCase().includes(q)
      || (r.ownerName ?? '').toLowerCase().includes(q)
      || (r.site ?? '').toLowerCase().includes(q);
  });

  return <div className="sp-plate sp-sys-plate">
    {rows.length > 4 && <div className="sp-sys-toolbar">
      <div className="sp-seg" role="group" aria-label="系统筛选">
        <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>全部<b>{rows.length}</b></button>
        <button type="button" aria-pressed={filter === 'bad'} onClick={() => setFilter('bad')}>未达标<b>{badCount}</b></button>
        <button type="button" aria-pressed={filter === 'ok'} onClick={() => setFilter('ok')}>已达标<b>{okCount}</b></button>
      </div>
      <label className="cds-bl-fill sp-search">
        <Search aria-hidden />
        <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索系统或网站..." aria-label="搜索系统或网站" />
      </label>
    </div>}
    {visible.length === 0 ? <p className="sp-empty-inline">没有匹配当前条件的系统</p> : <ul className="sp-sys-list">
      {visible.map(r => {
        const worstName = r.worst ? nameOf(r.worst.key) : null;
        return <li key={r.id} className="sp-sys-row" data-tone={r.good ? 'ok' : 'bad'}>
          <button type="button" className="sp-sys-main" onClick={() => onVisit(r.id)} aria-label={`进入 ${r.name} 详情，达标率 ${r.percent}%`}>
            <span className="sp-sys-title">
              <strong title={r.name}>{r.name}</strong>
              {r.site && <span className="cds-bl-pill sp-site-badge" title={`独立网站 · 隶属项目「${r.ownerName ?? r.projectId}」`}>
                <Globe aria-hidden />{r.ownerName ?? r.projectId}
              </span>}
              <ChevronRight className="sp-sys-arrow" aria-hidden />
            </span>
            <small className="sp-sys-meta">
              <span>{r.items.length} 个接口</span>
              <span>{r.slowCount ? `${r.slowCount} 个慢` : '全部不慢'}</span>
              {r.fixedCount > 0 && <span className="sp-meta-good">{r.fixedCount} 个已改好</span>}
              <span>近 30 天 {fmtVisitsCount(r.visits)}访问</span>
            </small>
          </button>

          <div className="sp-sys-mid">
            <div className="sp-sys-bar-wrap" aria-label={`达标 ${r.okCount} 个，超标 ${r.slowCount} 个`}>
              <span className="sp-goal sp-goal--lg">
                <i style={{ width: `${r.percent}%` }} />
                <u style={{ left: `${HEALTH_GOAL}%` }} title={`健康目标 ${HEALTH_GOAL}%`} />
              </span>
              <div className="sp-sys-bar-foot">
                <span>{r.okCount} 符合 · {r.slowCount} 超标</span>
                {r.worst && worstName && <button type="button" className="sp-worst-link" onClick={() => onOpenEndpoint(r.worst!)} title={`点击查看 ${worstName.path}`}>
                  最慢：<code>{worstName.path}</code> · {fmtMs(r.worst.now.p75)}
                </button>}
              </div>
            </div>
          </div>

          <button type="button" className="sp-sys-end" onClick={() => onVisit(r.id)} aria-label={`查看 ${r.name}，${r.percent}%`}>
            {r.curve.length > 1 && <Spark points={r.curve} />}
            <span className="sp-sys-pct">
              <b>{r.percent}<i>%</i></b>
              <small>{r.good ? '已达标' : `差 ${HEALTH_GOAL - r.percent}%`}</small>
            </span>
          </button>
        </li>;
      })}
    </ul>}
  </div>;
}
