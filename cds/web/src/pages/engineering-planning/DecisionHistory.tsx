import { useState } from 'react';
import { ChevronRight, Search } from 'lucide-react';
import { SurfaceCard } from '@/components/layout/SurfaceCard';
import type { DecisionRecap } from '../../../../src/shared/engineering-planning';
import { decisionLabels } from './planning-ui';
import './decision-history.css';

const dateLabels = { decision: '决定', acceptance: '确认', entry: '录入' };
const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase().trim();

function reasonPreview(reason?: string) {
  if (!reason) return '原记录未说明原因。';
  // Use an intact sentence from the original when an older explanation runs long.
  return reason.length > 72 ? reason.match(/^[^。！？\n]+[。！？]/u)?.[0] ?? reason : reason;
}

export function matchingDecisions(rows: DecisionRecap[], query: string) {
  const terms = normalize(query).split(/\s+/u).filter(Boolean);
  return rows.filter(row => {
    if (row.status === 'proposed') return false;
    if (!terms.length) return true;
    const text = normalize([row.title, row.summary, row.rationale, row.chosenOption, row.id, row.day,
      ...(row.aliases ?? []), ...(row.appliesTo ?? []).map(item => item.ref)].join(' '));
    return terms.every(term => text.includes(term));
  });
}

export function DecisionHistory({ decisions, onOpen }: { decisions: DecisionRecap[]; onOpen: (id: string) => void }) {
  const [query, setQuery] = useState('');
  const matches = matchingDecisions(decisions, query);
  return <section className="ep-recap" aria-label="决策回顾">
    <header className="ep-recap-toolbar">
      <h2>已确认的决定 <span aria-live="polite">{matches.length} 条</span></h2>
      <label className="ep-recap-search cds-bl-fill"><Search aria-hidden />
        <input type="search" value={query} onChange={event => setQuery(event.target.value)}
          aria-label="搜索决策和原因" placeholder="搜索决策和原因" />
      </label>
    </header>
    {!matches.length ? <div className="ep-recap-empty" role="status">
      {query.trim() ? <>未找到相关决定。<button className="ep-text-button" type="button" onClick={() => setQuery('')}>清除搜索</button></>
        : <><p>还没有确认过的决定。</p><p>在对话里请 Agent 记下决定和原因，成员确认后就能在这里回顾。</p></>}
    </div> : <ol className="ep-recap-list">
      {matches.map(row => <li key={row.id}>
        <SurfaceCard asChild surfaceId={'planning:decision:' + row.id} data-surface-target="dialog">
          <button className="ep-recap-entry" type="button" onClick={() => onOpen(row.id)} aria-haspopup="dialog">
            <span className="ep-recap-date"><time dateTime={row.day}>{row.day}</time> <span>{dateLabels[row.dateSource]}</span></span>
            <span className="ep-recap-text">
              <strong>{row.status !== 'accepted' && <span className="ep-recap-past">{decisionLabels[row.status]}</span>}{row.title}</strong>
              <span className="ep-recap-reason">{reasonPreview(row.rationale)}</span>
            </span>
            <ChevronRight aria-hidden />
          </button>
        </SurfaceCard>
      </li>)}
    </ol>}
  </section>;
}
