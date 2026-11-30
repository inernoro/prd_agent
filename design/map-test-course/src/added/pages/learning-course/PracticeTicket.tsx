import { useState } from 'react';
import { ArrowRight, RotateCcw } from 'lucide-react';
import { Act } from './primitives';
import { SKILL_REGISTRY } from './registry';
import type { PracticeSummary } from './types';

const STATUS: Record<PracticeSummary['status'], string> = { todo: '未开始', doing: '进行中', done: '已完成' };

/* 章末练习：三选一（默认本课配套），像目录一样一行一个，下面一个开始按钮。 */
export function PracticeTicket({ practices, suggestedId, onStart }: { practices: PracticeSummary[]; suggestedId?: string; onStart: (p: PracticeSummary) => void }) {
  const [pick, setPick] = useState(suggestedId ?? practices[0]?.id);
  const chosen = practices.find(p => p.id === pick) ?? practices[0];
  if (!chosen) return null;
  return (
    <section className="lc-sec" data-tour-id="course-practice-cta" aria-label="动手练习">
      <h2 className="t-l">动手练习</h2>
      <p className="t-mute mt-2">选一个，约 10 分钟走完一遍：Agent 检查、你判断、修复、复测、交付。</p>
      <ul className="lc-outline mt-6" role="radiogroup">
        {practices.map((p, i) => (
          <li key={p.id}>
            <button type="button" role="radio" aria-checked={p.id === chosen.id} className="lc-outline-row" data-pick={p.id} data-lc="practice-card" data-practice={p.id} data-status={p.status} onClick={() => setPick(p.id)}>
              <span className="lc-radio" />
              <span className="lc-outline-no">{String(i + 1).padStart(2, '0')}</span>
              <span className="truncate">{p.title}</span>
              <span className="t-s t-mute pr-2">{SKILL_REGISTRY[p.skill].label} · {STATUS[p.status]}{p.id === suggestedId ? ' · 本课配套' : ''}</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="mt-6">
        <Act tone="primary" onClick={() => onStart(chosen)} data-lc="start-practice">
          {chosen.status === 'doing' ? <><RotateCcw size={16} />接着做</> : chosen.status === 'done' ? <><RotateCcw size={16} />再做一遍</> : <>开始练习<ArrowRight size={16} /></>}
        </Act>
      </div>
    </section>
  );
}
