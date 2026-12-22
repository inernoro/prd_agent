import { useState } from 'react';
import { AudioLines, RefreshCw, Settings2, Undo2, Zap } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { SPEECH_DAILY_MAX } from '@/lib/speechQuota';
import { toast } from '@/lib/toast';
import type { SpeechSettings } from '@/services/contracts/mcpSpeech';
import { saveSpeechSettings, setSpeechTodayBoost } from '@/services/real/mcpSpeech';

type Props = { settings: SpeechSettings; refresh: () => Promise<void> };

export function SpeechQuickStart({ settings, refresh, onManual, onEnabled }: Props & {
  onManual: () => void; onEnabled: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!settings.canManage || settings.profiles.length) return null;
  const starter = settings.starter;
  const pool = settings.modelPools?.find(item => item.id === starter?.modelPoolId);
  const preferred = starter?.voices.find(voice => voice.id === starter.defaultVoiceId);
  const enable = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (!starter) { await refresh(); return; }
      const result = await saveSpeechSettings({ revision: settings.revision, profiles: [starter], quotaRules: [] });
      if (!result.success) {
        setError(result.error?.message || '启用失败，请刷新后重试。');
        if (result.error?.code === 'SETTINGS_CHANGED') await refresh();
        return;
      }
      toast.success('豆包配音已启用，可以开始创作');
      await refresh();
      onEnabled();
    } catch { setError('暂时无法确认启用结果，请刷新后查看。'); }
    finally { setBusy(false); }
  };
  return <section aria-label="配音设置" className="max-w-3xl">
    <div className="speech-page-heading">
      <h2>{starter ? '启用豆包配音' : '当前环境还没有配音'}</h2>
      <p className="break-all">当前环境 · {settings.environment}</p>
      <p>{starter ? '启用后，语音创作、MCP 和快速创作共用同一份音色目录。' :
        settings.directoryError || (settings.modelPools?.length
          ? '当前模型池没有可用的豆包配音线路。请在模型网关检查语音合成授权，或手动添加其他语音能力。'
          : '请先在模型网关为 MCP 语音合成开通语音模型，再回到这里重新检测。')}</p>
    </div>
    {starter && <>
      <dl className="my-5 grid grid-cols-1 gap-4 rounded-xl p-5 sm:grid-cols-3" style={{ background: 'var(--bg-card)' }}>
        {[
          ['语音模型', pool?.name || starter.modelPoolId],
          ['默认音色', preferred?.name || starter.defaultVoiceId],
          ['每人每日额度', starter.dailyCharacterQuota.toLocaleString('zh-CN') + ' 字'],
        ].map(([label, value]) => <div key={label} className="min-w-0">
          <dt className="text-xs" style={{ color: 'var(--text-muted)' }}>{label}</dt>
          <dd className="mt-1 break-words text-base font-semibold">{value}</dd>
        </div>)}
      </dl>
      <details className="mb-4 text-sm">
        <summary className="cursor-pointer">查看 {starter.voices.length} 个预设音色</summary>
        <ul className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4" style={{ color: 'var(--text-secondary)' }}>
          {starter.voices.map(voice => <li key={voice.id}>{voice.name}</li>)}
        </ul>
      </details>
      <p className="text-xs leading-5" style={{ color: 'var(--text-secondary)' }}>
        仅启用当前环境。启用不扣费，生成时按模型计费。实际可用音色以豆包账号授权为准。
      </p>
    </>}
    {error && <p className="mt-3" role="alert" style={{ color: 'var(--semantic-warning-text)' }}>{error}</p>}
    <div className="mt-5 flex flex-wrap items-center gap-3">
      <Button variant="primary" className="speech-generate-button" onClick={() => void enable()} disabled={busy}>
        {busy ? <MapSpinner size={16} /> : starter ? <AudioLines size={16} /> : <RefreshCw size={16} />}
        {starter ? (busy ? '正在启用' : '一键启用豆包配音') : (busy ? '正在检测' : '重新检测')}
      </Button>
      <Button disabled={busy} onClick={onManual}><Settings2 size={16} />手动配置</Button>
    </div>
  </section>;
}

export function SpeechTodayBoost({ settings, profileId, refresh }: Props & { profileId: string }) {
  const [busy, setBusy] = useState(false);
  const profile = settings.profiles.find(p => p.id === profileId);
  if (!settings.canManage || !profile?.enabled) return null;
  const extra = settings.quotaRules?.find(r => r.profileId === profileId)?.expansion;
  const active = extra && (!extra.expiresAt || Date.parse(extra.expiresAt) > Date.now());
  if (active && (extra.scope !== 'all' || extra.duration !== 'today' || extra.multiplier !== 2)) return null;
  if (!active && profile.dailyCharacterQuota * 2 > SPEECH_DAILY_MAX) return null;
  const change = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await setSpeechTodayBoost({ revision: settings.revision, profileId, enabled: !active });
      if (res.success) toast.success(active ? '已恢复基础额度，当天用量保留' : '全员额度已翻倍，下次重置时自动恢复');
      else toast.error(res.error?.message || '额度未更新，请刷新后重试。');
      await refresh();
    } catch { toast.error('额度调整结果待确认，请刷新查看。'); }
    finally { setBusy(false); }
  };
  return <Button size="sm" disabled={busy} onClick={() => void change()}
    title={profile.name + ' · ' + (active ? '恢复后保留今日已用字数' : '下次北京时间 08:00 重置时恢复')}>
    {busy ? <MapSpinner size={14} /> : active ? <Undo2 size={14} /> : <Zap size={14} />}
    {active ? '恢复基础额度' : '全员今日翻倍'} · 每人 {(profile.dailyCharacterQuota * (active ? 1 : 2)).toLocaleString('zh-CN')} 字
  </Button>;
}
