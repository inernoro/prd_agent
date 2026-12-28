import { XiaoheSamples } from './XiaoheSamples';
import { useState } from 'react';
import { Volume2 } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { speechQuotaSummary } from '@/lib/speechQuota';
import { getQuickCreationNarration, sampleQuickCreationNarration } from '@/services/real/quickCreation';
import type { QcNarrationChoice, QcNarrationOptions, QcNarrationProfile } from './types';

// 只透传配音服务给用户写的恢复指引。网关原文及网络异常不直接进入界面。
export function narrationIssue(error?: { code?: string; message?: string } | null) {
  switch (error?.code) {
    case 'VOICE_PROVIDER_RESTRICTED':
    case 'VOICE_MODEL_CHANGED':
    case 'VOICE_RESOURCE_CHANGED':
    case 'NARRATION_CONFIG_UNAVAILABLE':
    case 'NARRATION_ROUTE_UNAVAILABLE':
    case 'NARRATION_UPSTREAM_UNAVAILABLE':
    case 'NARRATION_UPSTREAM_LIMIT':
      return error.message?.trim() || '当前配音服务不可用，请联系管理员检查配音设置。';
    default:
      return '';
  }
}

export function defaultNarration(options: QcNarrationOptions): QcNarrationChoice {
  const voiceId = options.voices.find(voice => voice.recommended)?.id ?? options.defaultVoiceId;
  return { profileId: options.profileId, profileRevision: options.profileRevision, voiceId, speed: 1 };
}

export function refreshNarrationChoice(options: QcNarrationOptions, choice: QcNarrationChoice): QcNarrationChoice {
  const profile = (options.profiles ?? [options]).find(item => item.profileId === choice.profileId);
  if (!profile?.voices.some(voice => voice.id === choice.voiceId)) return choice;
  return { ...choice, profileRevision: profile.profileRevision,
    speed: Math.min(profile.maxSpeed, Math.max(profile.minSpeed, choice.speed)) };
}

export function NarrationSettings({ options, value, onChange, disabled, previewText, projectVideo = false }: {
  previewText?: string;
  projectVideo?: boolean;
  options: QcNarrationOptions;
  value: QcNarrationChoice;
  onChange: (value: QcNarrationChoice) => void;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [take, setSample] = useState<{ key: string; url: string }>();
  const [error, setError] = useState<string>();
  const profiles = options.profiles ?? [options];
  const voiceCount = profiles.reduce((count, profile) => count + profile.voices.length, 0);
  const activeProfile = profiles.find(profile => profile.profileId === value.profileId);
  const [snapshot, setSnapshot] = useState<{ source: QcNarrationOptions; profiles: QcNarrationProfile[] }>();
  const quota = (snapshot?.source === options ? snapshot.profiles.find(p => p.profileId === value.profileId)?.quota : null)
    ?? activeProfile?.quota;
  const currentVoice = activeProfile?.voices.find(voice => voice.id === value.voiceId);
  const styles = currentVoice?.styles ?? [];
  const limit = activeProfile?.previewTextLimit ?? 0;
  const script = limit && previewText ? Array.from(previewText.trim()) : [];
  const excerpt = script.slice(0, limit).join('');
  const automatic = activeProfile?.autoTone;
  const takeKey = JSON.stringify([value.profileId, value.profileRevision, value.voiceId, value.styleId, value.speed, excerpt]);
  const sample = take?.key === takeKey ? take.url : undefined;
  const selectedStyle = styles.find(style => style.id === value.styleId);
  const styleGroups = [
    { label: '说话方式', once: false, lowLatency: false },
    { label: '仅在开头加入一次', once: true, lowLatency: false },
    { label: '更多读法 · 低延迟', once: false, lowLatency: true },
    { label: '开头音效 · 低延迟', once: true, lowLatency: true },
  ];
  const staleStyle = !!value.styleId && !selectedStyle;
  const voiceKey = (profileId: string, voiceId: string) => JSON.stringify([profileId, voiceId]);
  const selectedKey = voiceKey(value.profileId, value.voiceId);
  const selectVoice = (key: string) => {
    const [profileId, voiceId] = JSON.parse(key) as [string, string];
    const profile = profiles.find(item => item.profileId === profileId);
    if (!profile) return;
    change({
      profileId, profileRevision: profile.profileRevision, voiceId,
      speed: Math.min(profile.maxSpeed, Math.max(profile.minSpeed, value.speed)),
    });
  };
  const voiceOptions = (profile: QcNarrationProfile) => profile.voices.map(voice => (
    <option key={voice.id} value={voiceKey(profile.profileId, voice.id)}>
      {voice.name}{voice.recommended ? ' · 推荐' : ''}
    </option>
  ));
  const change = (next: QcNarrationChoice) => {
    setSample(undefined);
    setError(undefined);
    onChange(next);
  };
  const preview = async () => {
    setSample(undefined);
    setError(undefined);
    setBusy(true);
    const choice = refreshNarrationChoice(options, value);
    const result = await sampleQuickCreationNarration(excerpt ? { ...choice, previewText: excerpt } : choice)
      .catch(() => null).finally(() => setBusy(false));
    if (!result) {
      setError('暂时无法确认试听结果，请检查网络后查看用量。');
      return;
    }
    if (result.success && (result.data.mime === 'audio/wav' || result.data.mime === 'audio/mpeg')) {
      setSample({ key: takeKey, url: `data:${result.data.mime};base64,${result.data.audio}` });
    } else {
      setError(result.success ? '试听音频暂时无法打开' : result.error?.message || '这次没有生成试听，请稍后重试');
    }
    if (quota) {
      const latest = await getQuickCreationNarration(undefined, projectVideo).catch(() => null);
      if (latest?.success && latest.data.options) {
        const fresh = latest.data.options;
        setSnapshot({ source: options, profiles: fresh.profiles ?? [fresh] });
      }
    }
  };
  return <fieldset className="min-w-0 space-y-2" disabled={disabled || busy} data-qc="narration-settings">
    <legend className="mb-2 text-[12.5px] text-token-muted">配音</legend>
    <div className="flex items-end gap-2">
      <label className="min-w-0 flex-1 text-xs text-token-secondary">
        音色 <span className="text-token-muted">· {voiceCount} 种可选</span>
        <select className="mt-1 block h-9 w-full rounded-md border border-token-subtle bg-[var(--bg-input)] px-2 text-token-primary"
          value={selectedKey} onChange={event => selectVoice(event.target.value)}>
          {!currentVoice && <option value={selectedKey} disabled>原音色暂不可用，请选择一个音色</option>}
          {profiles.length === 1 ? voiceOptions(profiles[0]) : profiles.map(profile => (
            <optgroup key={profile.profileId} label={profile.profileName || '配音'}>
              {voiceOptions(profile)}
            </optgroup>
          ))}
        </select>
      </label>
      <Button type="button" size="sm" variant="secondary" disabled={!currentVoice || staleStyle}
        onClick={() => void preview()}>
        {busy ? <MapSpinner size={14} /> : <Volume2 size={14} />}{excerpt ? '试听文案' : '试听'}
      </Button>
    </div>
    {script.length > limit && <p className="text-xs text-token-muted">试听前 {limit} 字，成片使用完整配音稿。</p>}
    {currentVoice?.description && <div className="space-y-1 text-xs leading-5 text-token-secondary">
      <p>{currentVoice.description}</p>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-token-muted">
        {currentVoice.tags?.map(tag => <span key={tag}>#{tag}</span>)}
      </div>
    </div>}
    <details className="space-y-2" key={selectedKey}>
      <summary className="cursor-pointer py-1 text-xs text-token-secondary">
        {staleStyle ? '请重新选择读法' : selectedStyle?.name ?? (automatic ? '自动把握语气' : '语速设置')}
        {value.speed !== 1 && ` · ${value.speed.toFixed(2)} 倍`}
        {styles.length > 0 && <span className="ml-2 text-token-muted">调整读法和语速</span>}
      </summary>
      {currentVoice && (styles.length > 0 || staleStyle) && <label className="block text-xs text-token-secondary">
        读法
        <select aria-label="配音读法" className="toolbar-fill mt-1 block h-9 w-full rounded-md px-2 text-token-primary"
          value={value.styleId ?? ''} onChange={event => change({ ...value, styleId: event.target.value || undefined })}>
          <option value="">{automatic ? '自动把握语气' : '自然原声'}</option>
          {staleStyle && <option disabled value={value.styleId}>读法已变更，请重新选择</option>}
          {styleGroups.map(group => {
            const choices = styles.filter(style => !!style.once === group.once && !!style.lowLatency === group.lowLatency);
            return choices.length ? <optgroup key={group.label} label={group.label}>
              {choices.map(style => <option value={style.id} key={style.id}>{style.name}</option>)}
            </optgroup> : null;
          })}
        </select>
        {selectedStyle?.lowLatency && <span className="mt-1 block leading-5 text-token-muted">这项读法使用低延迟模式，音质可能略有变化。</span>}
        {selectedStyle?.once && <span className="mt-1 block leading-5 text-token-muted">只在开头加入一次{selectedStyle.name}，后面的字幕照常朗读。</span>}
      </label>}
      <label className="block text-xs text-token-secondary">
        语速 <span className="tabular-nums">{value.speed.toFixed(2)} 倍</span>
        {activeProfile && activeProfile.minSpeed < activeProfile.maxSpeed && <input type="range" className="mt-1 block w-full accent-[var(--accent-primary)]"
          min={activeProfile.minSpeed} max={activeProfile.maxSpeed} step={0.01} value={value.speed}
          onChange={event => change(refreshNarrationChoice(options, { ...value, speed: event.target.valueAsNumber }))} />}
      </label>
    </details>
    {quota && <p className="text-xs leading-5 text-token-muted">
      {quota.includeQuickCreation
        ? '配音和试听共用每日额度。' + speechQuotaSummary(quota)
        : '配音和试听仅统计字数，不扣每日额度。'}
    </p>}
    {busy && <span role="status" className="text-xs text-token-muted">正在合成试听</span>}
    {sample && <div className="flex items-center gap-2">
      <audio controls autoPlay src={sample} aria-label="配音试听" className="block h-10 min-w-0 flex-1" />
      {excerpt && <a className="text-xs text-token-secondary underline underline-offset-2" href={sample}
        download={`${currentVoice?.name}-试听.${sample.startsWith('data:audio/wav') ? 'wav' : 'mp3'}`}>下载</a>}
    </div>}
    {error && <p role="alert" className="text-xs text-token-secondary">{error}</p>}
    {!sample && !busy && !limit && <XiaoheSamples hasChoices />}
  </fieldset>;
}
