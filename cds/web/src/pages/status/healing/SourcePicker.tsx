import { ChevronDown } from 'lucide-react';

const sources = {
  business: '实际业务',
  probe: '独立探针',
  deployment: '部署 · 实时队列',
} as const;
export type SignalMode = keyof typeof sources;

export function initialSignalMode(value: string | null): SignalMode {
  return value === 'probe' || value === 'deployment' ? value : 'business';
}

export function SourcePicker({ mode, onMode, unavailable, isolated }: {
  mode: SignalMode; onMode(value: SignalMode): void; unavailable?: boolean; isolated?: boolean;
}) {
  const label = (key: SignalMode) => isolated && key !== 'deployment'
    ? key === 'probe' ? '隔离演练 · 探针' : '隔离演练 · 业务'
    : sources[key];
  return <label className="mh-source" title="切换信号来源" data-off={unavailable || undefined}>
    <i />{mode === 'deployment' ? '实时队列' : label(mode)}<ChevronDown size={14} />
    <select aria-label="信号来源" value={mode} onChange={e => onMode(initialSignalMode(e.target.value))}>
      <option value="business">{label('business')}</option>
      <option value="probe">{label('probe')}</option>
      <option value="deployment">{label('deployment')}</option>
    </select>
  </label>;
}
