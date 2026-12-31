import { MemoryStick } from 'lucide-react';
import type { ReactNode } from 'react';
import { count, stamp } from './startup';

export function Metric({ label, value, unit, tone, icon }: {
  label: string; value: ReactNode; unit?: ReactNode; tone: 'signal' | 'muted' | 'warn' | 'normal'; icon: ReactNode;
}) {
  return <div className="mh-panel st-metric" data-tone={tone}>
    <span>{label}{icon}</span><b>{value}<small>{unit}</small></b>
  </div>;
}

export function CapacityChart({ samples, threshold }: { samples: (number | null)[][]; threshold?: number }) {
  const highest = Math.max(threshold ?? 0, 512, ...samples.map(p => p[1] || 0)) * 1.17;
  return <section className="mh-panel st-chart" data-tone="signal">
    <div className="st-label"><strong><MemoryStick />启动预算内可用内存</strong>
      <span>{threshold ? '单项启动门槛 ' + count(threshold) + ' MB' : '按采样顺序 · MB'}</span></div>
    <div className="st-hist">
      {samples.map(([time, free]) => <i key={time} title={stamp(time!) + '  ' + (free == null ? '无读数' : free + ' MB')}
        style={{ height: Math.max(1, 100 * (free ?? 0) / highest) + '%' }}
        data-tone={free == null ? 'muted' : threshold && free < threshold ? 'warn' : 'signal'} />)}
      {threshold && <b style={{ bottom: 100 * threshold / highest + '%' }} />}
    </div>
    <div className="st-scale"><span>{samples.length ? stamp(samples[0][0]!) : '暂无采样'}</span>
      <span>{samples.length > 1 && '按实际采样顺序'}</span><span>{samples.length > 1 && stamp(samples.at(-1)![0]!)}</span></div>
  </section>;
}
