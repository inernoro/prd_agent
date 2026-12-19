import { useState } from 'react';
import { ArrowLeftRight, ChevronDown } from 'lucide-react';
import { durationBins, durationStep, filterDuration } from './durationScale';
import './duration-ruler.css';

type Props = {
  rows: Parameters<typeof durationBins>[0];
  minimum: number;
  onChange: (minimum: number) => void;
  compact?: boolean;
};

function label(ms: number) {
  if (!ms) return '全部';
  if (ms >= 60000 && ms % 60000 === 0) return ms / 60000 + ' 分钟';
  return ms < 1000 ? ms + ' ms' : ms / 1000 + ' 秒';
}

export function DurationRuler({ rows, minimum, onChange, compact }: Props) {
  const [open, setOpen] = useState(false);
  if (!rows.length && !minimum) return null;
  const step = durationStep(rows, minimum);
  const bins = durationBins(rows, step);
  const peak = Math.max(1, ...bins.map(bin => bin.count));
  const threshold = minimum ? '≥ ' + label(minimum) : '全部';
  const readout = (
    <>
      <span>本页耗时 {threshold}</span>
      <strong>{filterDuration(rows, minimum).length} / {rows.length} 条</strong>
    </>
  );
  return (
    <section className={compact ? 'duration-ruler compact' : 'duration-ruler'} aria-label="按本页耗时筛选">
      {compact ? (
        <button type="button" className="duration-summary" aria-expanded={open} onClick={() => setOpen(!open)}>
          {readout}<ChevronDown size={14} className={open ? 'rotate-180' : ''} />
        </button>
      ) : <div className="duration-summary">{readout}</div>}
      {(!compact || open) && (
        <>
          <div className="duration-track" title={'橙色表示失败，最右一格包含 ' + label(step * 39) + ' 及以上'}>
            {bins.map(({ count, failed }, index) => (
              <i key={index} data-muted={!count || index * step < minimum}
                style={{ height: count ? Math.max(10, Math.sqrt(count / peak) * 100) + '%' : 2 }}>
                {failed > 0 && <b style={{ height: failed / count * 100 + '%' }} />}
              </i>
            ))}
            <input type="range" min={0} max={39} value={minimum / step} aria-label="本页最低耗时"
              aria-valuetext={threshold} onChange={e => onChange(Number(e.target.value) * step)} />
            <span className="duration-thumb" style={{ left: minimum / step * 2.5 + '%' }}><ArrowLeftRight size={14} /></span>
          </div>
          <div className="duration-scale">
            {[0, 10, 20, 30].map(n => (
              <button type="button" key={n} onClick={() => onChange(n * step)} aria-pressed={minimum === n * step}>
                {label(n * step)}
              </button>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
