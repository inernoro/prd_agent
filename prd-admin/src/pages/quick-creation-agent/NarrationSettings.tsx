import { useState } from 'react';
import { Volume2 } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { sampleQuickCreationNarration } from '@/services/real/quickCreation';
import type { QcNarrationChoice, QcNarrationOptions } from './types';

export function defaultNarration(options: QcNarrationOptions): QcNarrationChoice {
  return { profileId: options.profileId, profileRevision: options.profileRevision, voiceId: options.defaultVoiceId, speed: 1 };
}

export function NarrationSettings({ options, value, onChange, disabled }: {
  options: QcNarrationOptions;
  value: QcNarrationChoice;
  onChange: (value: QcNarrationChoice) => void;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [sample, setSample] = useState<string>();
  const [error, setError] = useState<string>();
  const change = (next: QcNarrationChoice) => {
    setSample(undefined);
    setError(undefined);
    onChange(next);
  };
  const preview = async () => {
    setSample(undefined);
    setError(undefined);
    setBusy(true);
    const result = await sampleQuickCreationNarration(value).finally(() => setBusy(false));
    if (result.success && (result.data.mime === 'audio/wav' || result.data.mime === 'audio/mpeg')) {
      setSample(`data:${result.data.mime};base64,${result.data.audio}`);
    } else {
      setError(result.success ? '试听音频暂时无法打开' : result.error?.message || '这次没有生成试听，请稍后重试');
    }
  };
  return <fieldset className="min-w-0 space-y-2" disabled={disabled || busy} data-qc="narration-settings">
    <legend className="mb-2 text-[12.5px] text-token-muted">配音</legend>
    <div className="flex items-end gap-2">
      <label className="min-w-0 flex-1 text-xs text-token-secondary">
        音色
        <select className="mt-1 block h-9 w-full rounded-md border border-token-subtle bg-[var(--bg-input)] px-2 text-token-primary"
          value={value.voiceId} onChange={event => change({ ...value, voiceId: event.target.value })}>
          {options.voices.map(voice => <option key={voice.id} value={voice.id}>{voice.name}</option>)}
        </select>
      </label>
      <Button type="button" size="sm" variant="secondary" onClick={() => void preview()}>
        {busy ? <MapSpinner size={14} /> : <Volume2 size={14} />}试听
      </Button>
    </div>
    <label className="block text-xs text-token-secondary">
      语速 <span className="tabular-nums">{value.speed.toFixed(2)} 倍</span>
      {options.minSpeed < options.maxSpeed && <input type="range" className="mt-1 block w-full accent-[var(--accent-primary)]"
        min={options.minSpeed} max={options.maxSpeed} step={0.01} value={value.speed}
        onChange={event => change({ ...value, speed: event.target.valueAsNumber })} />}
    </label>
    {busy && <span role="status" className="text-xs text-token-muted">正在合成试听</span>}
    {sample && <audio controls autoPlay src={sample} aria-label="配音试听" className="block h-10 w-full" />}
    {error && <p role="alert" className="text-xs text-token-secondary">{error}</p>}
  </fieldset>;
}
