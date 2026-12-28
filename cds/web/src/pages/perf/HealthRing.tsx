import { useState } from 'react';
import { HEALTH_GOAL, meetsGoal } from '../../../../src/shared/speed';

export interface RingPart { id: string; name: string; percent: number | null }

const SIZE = 280, WIDTH = 22, R = (SIZE - WIDTH) / 2 - 2, C = SIZE / 2;
const point = (deg: number) => { const a = (deg - 90) * Math.PI / 180; return `${(C + R * Math.cos(a)).toFixed(2)},${(C + R * Math.sin(a)).toFixed(2)}`; };
const arc = (from: number, to: number) => `M${point(from)}A${R},${R} 0 ${to - from > 180 ? 1 : 0} 1 ${point(to)}`;

/** 一段是一个系统（或一类标准）：绿达标，红没达标，灰还没有数据。指到哪段，中间就说哪段。 */
export function HealthRing({ parts, percent, unit, onOpen }: { parts: RingPart[]; percent: number; unit: string; onOpen: (id: string) => void }) {
  const [at, setAt] = useState<RingPart | null>(null);
  const step = 360 / Math.max(1, parts.length), gap = parts.length > 1 ? Math.min(3, step * 0.22) : 0.01;
  const lit = parts.filter(p => p.percent !== null), good = lit.filter(p => meetsGoal(p.percent!)).length;
  return <div className="sp-ring">
    <svg viewBox={`0 0 ${SIZE} ${SIZE}`} role="img" aria-label={`${parts.length} ${unit}，${lit.length} 个有数据，${good} 个达标`} onPointerLeave={() => setAt(null)}>
      {parts.map((p, i) => <path key={p.id} d={arc(i * step + gap / 2, (i + 1) * step - gap / 2)} strokeWidth={WIDTH}
        data-tone={p.percent === null ? 'none' : meetsGoal(p.percent) ? 'ok' : 'bad'} data-at={at?.id === p.id || undefined}
        style={{ animationDelay: `${i * 18}ms` }} onPointerEnter={() => setAt(p)} onClick={() => { if (p.percent !== null) onOpen(p.id); }} />)}
    </svg>
    <div className="sp-ring-mid" aria-hidden={at ? true : undefined}>
      <strong data-none={at?.percent === null || undefined}>{at ? at.percent ?? '—' : percent}{at?.percent !== null && <i>%</i>}</strong>
      <span>{at ? at.percent === null ? `${at.name} · 没人访问` : at.name : `目标 ${HEALTH_GOAL}%`}</span>
    </div>
  </div>;
}
