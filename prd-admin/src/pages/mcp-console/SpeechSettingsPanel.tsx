import { lazy, Suspense, useState } from 'react';
import { ChevronDown, ChevronRight, Plus, Save, ToggleLeft, ToggleRight } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { saveSpeechSettings } from '@/services/real/mcpSpeech';
import type { SpeechProfile, SpeechSettings, SpeechQuotaRule, SpeechQuotaExpansion } from '@/services/contracts/mcpSpeech';
import { toast } from '@/lib/toast';
import { SPEECH_DAILY_DEFAULT, SPEECH_DAILY_MAX, speechQuotaTime } from '@/lib/speechQuota';
import { SpeechTodayBoost } from './SpeechQuickActions';

const UserSearchSelect = lazy(() => import('@/components/UserSearchSelect').then(m => ({ default: m.UserSearchSelect })));

const speechInputClass = 'speech-input toolbar-fill';

const PROTOCOL_LABELS: Record<string, string> = { openai: 'OpenAI 语音接口', 'doubao-tts': '豆包语音合成' };

function newProfile(): SpeechProfile {
  return { id: crypto.randomUUID().replaceAll('-', ''), name: '', protocol: 'openai', model: '', modelPoolId: '', revision: 0, enabled: false, available: false, isDefault: false, maxTextChars: 2000, voices: [], formats: ['mp3'], supportsInstructions: false, supportsEmotion: false, emotions: [], minSpeed: 1, maxSpeed: 1, defaultVoiceId: '', defaultFormat: 'mp3', dailyCharacterQuota: SPEECH_DAILY_DEFAULT, maxConcurrentRuns: 2 };
}

export function SpeechSettingsPanel({ settings, onSaved }: { settings: SpeechSettings; onSaved: () => Promise<void> }) {
  const [initial] = useState(settings);
  const [profiles, setProfiles] = useState(() => settings.profiles.length ? settings.profiles : [newProfile()]);
  const additions = (settings.additionalStarters ?? []).filter(starter =>
    !profiles.some(p => p.id === starter.id || (p.modelPoolId === starter.modelPoolId && p.voices.some(v => v.id === starter.defaultVoiceId))));
  const addStarter = (starter: SpeechProfile) => setProfiles(items => {
    const hasBlank = items.length === 1 && !items[0].name && !items[0].modelPoolId && !items[0].voices.length && items[0].revision === 0;
    const existing = hasBlank ? [] : items;
    return [...existing, { ...starter, isDefault: existing.length === 0 && starter.isDefault }];
  });
  const [collapsed, setCollapsed] = useState(() => profiles.filter(p => p.voices.length > 5).map(p => p.id));
  const [rules, setRules] = useState<SpeechQuotaRule[]>(settings.quotaRules ?? []);
  const updateRule = (rule: SpeechQuotaRule) => setRules(old => [...old.filter(r => r.profileId !== rule.profileId), rule]);
  const [saving, setSaving] = useState(false);
  const clean = profiles === initial.profiles && (initial.quotaRules ? rules === initial.quotaRules : rules.length === 0);
  const patch = (id: string, values: Partial<SpeechProfile>) => setProfiles(items => items.map(profile => profile.id === id ? { ...profile, ...values } : profile));
  const save = async () => {
    const quotaRules = rules.filter(r => r.expansion || r.includeQuickCreation);
    for (const profile of profiles) {
      const error = quotaError(profile, quotaRules.find(r => r.profileId === profile.id)?.expansion);
      if (error) { toast.error((profile.name || '新语音能力') + ' · ' + error); return; }
    }
    setSaving(true);
    try {
      const res = await saveSpeechSettings({ revision: settings.revision, profiles, quotaRules });
      if (!res.success) { toast.error(res.error?.message || '配置未保存，请检查后重试。'); return; }
      toast.success('当前环境的语音配置已保存');
      await onSaved();
    } catch { toast.error('保存中断，请刷新确认配置后再试。'); }
    finally { setSaving(false); }
  };
  return <section className="speech-settings" aria-label="管理当前环境的语音能力">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h2>管理当前环境的语音能力</h2>
      <span className="break-all text-xs text-token-muted">{settings.environment} · 配置版本 {settings.revision}</span>
    </div>
    <p className="my-3 text-xs leading-6" style={{ color: 'var(--text-muted)' }}>{settings.profiles.length
      ? '展开可修改音色和每日额度，保存后生效。快捷调整会立即应用到当前环境。'
      : '请选择已授权的模型池，添加可用音色并启用能力。服务地址和凭据由模型网关管理。'}</p>
    {settings.directoryError && <p role="status" className="mb-3 text-xs" style={{ color: 'var(--semantic-warning-text)' }}>{settings.directoryError}</p>}
    <div className="flex flex-col gap-3">{profiles.map(profile => <div key={profile.id} className="speech-profile flex flex-wrap items-center gap-3">
      <details className="peer min-w-0 grow basis-64 open:basis-full" open={profile.revision === 0}>
      <summary className="cursor-pointer text-sm font-medium">
        {profile.name || '新语音能力'}
        <span className="speech-profile-summary">
          {profile.enabled ? '已启用' : '未启用'} · {profile.voices.length} 个音色 · {quotaLabel(profile, rules)}
        </span>
      </summary>
      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <SettingsField label="能力名称"><input className={speechInputClass} value={profile.name} onChange={event => patch(profile.id, { name: event.target.value })} placeholder="例如：中文解说" /></SettingsField>
        <SettingsField label="上游协议"><select aria-label="上游协议" className={speechInputClass} value={profile.protocol} onChange={event => patch(profile.id, { protocol: event.target.value })}>{Object.entries(PROTOCOL_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></SettingsField>
        <SettingsField label="模型网关中的语音模型池"><select aria-label="模型网关中的语音模型池" className={speechInputClass} value={profile.modelPoolId} onChange={event => patch(profile.id, { modelPoolId: event.target.value })}><option value="">请选择已配置的模型池</option>{!(settings.modelPools ?? []).some(pool => pool.id === profile.modelPoolId) && profile.modelPoolId && <option value={profile.modelPoolId}>{profile.modelPoolId}（当前目录不可用）</option>}{(settings.modelPools ?? []).map(pool => <option value={pool.id} key={pool.id}>{pool.name}</option>)}</select></SettingsField>
        <SettingsField label="默认音色"><select aria-label="默认音色" className={speechInputClass} value={profile.defaultVoiceId} onChange={event => patch(profile.id, { defaultVoiceId: event.target.value })}><option value="">请选择音色</option>{profile.voices.map(voice => <option key={voice.id} value={voice.id}>{voice.name || voice.id}</option>)}</select></SettingsField>
      </div>
      <div className="mt-4 flex flex-wrap gap-4 text-xs">
        <label className="flex items-center gap-2"><input type="checkbox" checked={profile.enabled}
          onChange={event => patch(profile.id, { enabled: event.target.checked })} />启用能力</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={profile.isDefault}
          onChange={event => patch(profile.id, { isDefault: event.target.checked })} />作为默认能力</label>
      </div>
      <h3 className="mt-6 text-sm font-semibold">用量与额度</h3>
      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <SettingsField label="每人每日基础额度（默认 10,000 字）"><NumberInput value={profile.dailyCharacterQuota} min={2000} max={SPEECH_DAILY_MAX} onChange={dailyCharacterQuota => patch(profile.id, { dailyCharacterQuota })} /></SettingsField>
        <SettingsField label="每段字数上限"><NumberInput value={profile.maxTextChars} min={1} onChange={maxTextChars => patch(profile.id, { maxTextChars })} /></SettingsField>
      </div>
      <QuotaEditor profile={profile} settings={settings} onChange={updateRule}
        rule={rules.find(r => r.profileId === profile.id) ?? { profileId: profile.id, includeQuickCreation: false }} />
      <details className="mt-4">
        <summary className="cursor-pointer text-sm font-medium">输出格式、语速与高级参数</summary>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <SettingsField label="输出格式（逗号分隔）"><ListInput value={profile.formats} onChange={formats => patch(profile.id, { formats })} /></SettingsField>
          <SettingsField label="默认输出格式"><select aria-label="默认输出格式" className={speechInputClass} value={profile.defaultFormat} onChange={event => patch(profile.id, { defaultFormat: event.target.value })}><option value="">请选择格式</option>{profile.formats.map(format => <option key={format}>{format}</option>)}</select></SettingsField>
          <SettingsField label="最小语速"><NumberInput value={profile.minSpeed} min={0.01} step={0.1} onChange={minSpeed => patch(profile.id, { minSpeed })} /></SettingsField>
          <SettingsField label="最大语速"><NumberInput value={profile.maxSpeed} min={0.01} step={0.1} onChange={maxSpeed => patch(profile.id, { maxSpeed })} /></SettingsField>
          <SettingsField label="每用户同时生成数"><NumberInput value={profile.maxConcurrentRuns} min={1} onChange={maxConcurrentRuns => patch(profile.id, { maxConcurrentRuns })} /></SettingsField>
          <SettingsField label="支持的情绪（逗号分隔）"><ListInput value={profile.emotions} onChange={emotions => patch(profile.id, { emotions })} /></SettingsField>
        </div>
        <div className="mt-4 flex flex-wrap gap-4 text-xs">
          <label className="flex items-center gap-2"><input type="checkbox" checked={profile.supportsInstructions}
            onChange={event => patch(profile.id, { supportsInstructions: event.target.checked })} />支持声音指令</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={profile.supportsEmotion}
            onChange={event => patch(profile.id, { supportsEmotion: event.target.checked })} />支持情绪参数</label>
        </div>
      </details>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <button className="speech-voices-toggle flex items-center gap-1 text-sm font-medium" aria-expanded={!collapsed.includes(profile.id)}
          onClick={() => setCollapsed(ids => ids.includes(profile.id) ? ids.filter(id => id !== profile.id) : [...ids, profile.id])}>
          {collapsed.includes(profile.id) ? <ChevronRight size={14} /> : <ChevronDown size={14} />}可用音色（{profile.voices.length}）
        </button>
        <Button size="sm" onClick={() => {
          setCollapsed(ids => ids.filter(id => id !== profile.id));
          patch(profile.id, { voices: [...profile.voices, { id: '', name: '', languages: [] }] });
        }}><Plus size={12} aria-hidden />添加音色</Button>
      </div>
      {!collapsed.includes(profile.id) && profile.voices.map((voice, index) => <div className="mt-4 grid grid-cols-1 items-end gap-3 sm:grid-cols-2 lg:grid-cols-3" key={index}>
        <SettingsField label={`音色 ${index + 1} 标识`}><input className={speechInputClass} value={voice.id} onChange={event => patch(profile.id, { voices: profile.voices.map((item, n) => n === index ? { ...item, id: event.target.value } : item) })} /></SettingsField>
        <SettingsField label="显示名称"><input className={speechInputClass} value={voice.name} onChange={event => patch(profile.id, { voices: profile.voices.map((item, n) => n === index ? { ...item, name: event.target.value } : item) })} /></SettingsField>
        <SettingsField label="语言（逗号分隔）"><ListInput value={voice.languages} onChange={languages => patch(profile.id, { voices: profile.voices.map((item, n) => n === index ? { ...item, languages } : item) })} /></SettingsField>
        <SettingsField label="音色试听地址（可选 HTTPS）"><input className={speechInputClass} value={voice.previewUrl ?? ''} onChange={event => patch(profile.id, { voices: profile.voices.map((item, n) => n === index ? { ...item, previewUrl: event.target.value || undefined } : item) })} /></SettingsField>
        <Button size="sm" onClick={() => patch(profile.id, { voices: profile.voices.filter((_, n) => n !== index) })}>移除此音色</Button>
      </div>)}
      {!profile.voices.length && <p className="mt-2 text-xs" style={{ color: 'var(--text-muted)' }}>请按此上游账号实际开通的资源添加音色，音色名称不会自动跨上游转换。</p>}
      </details>
      {clean && !saving && <div className="peer-open:hidden">
        <SpeechTodayBoost settings={settings} profileId={profile.id} refresh={onSaved} />
      </div>}
    </div>)}</div>
    <div className="mt-5 flex flex-wrap gap-2">
      {additions.map(starter => <Button key={starter.id} variant="secondary" disabled={saving} onClick={() => addStarter(starter)}>
        <Plus size={15} aria-hidden />添加{starter.name} · {settings.modelPools?.find(pool => pool.id === starter.modelPoolId)?.name ?? starter.name}
      </Button>)}
      <Button onClick={() => setProfiles(items => [...items, newProfile()])}>
        <Plus size={15} aria-hidden />添加语音能力
      </Button>
      <Button variant="primary" disabled={saving || clean} onClick={() => void save()}>
        {saving ? <MapSpinner size={15} /> : <Save size={15} aria-hidden />}{saving ? '正在保存' : '保存当前环境配置'}
      </Button>
    </div>
    {!!settings.quotaHistory?.length && <details className="mt-4 text-xs leading-6">
      <summary className="cursor-pointer">额度变更记录（最近 {settings.quotaHistory.length} 条）</summary>
      {[...settings.quotaHistory].reverse().map((entry, i) => <div key={i} className="mt-2 break-words py-2">
        <p>{new Date(entry.changedAt).toLocaleString()} · {entry.profileName} · 操作人 {entry.operatorId}</p>
        <p style={{ color: 'var(--text-muted)' }}>{describeRule(entry.previousBase, entry.previousRule)} → {describeRule(entry.currentBase, entry.currentRule)}</p>
      </div>)}
    </details>}
  </section>;
}

const durations = { today: '当日', '7d': '7 天', '30d': '30 天', permanent: '长期' };
const multipliers = [2, 5, 10];

function quotaLabel(profile: SpeechProfile, rules: SpeechQuotaRule[]) {
  const extra = rules.find(r => r.profileId === profile.id)?.expansion;
  const base = Number.isFinite(profile.dailyCharacterQuota) ? '每日基础 ' + profile.dailyCharacterQuota.toLocaleString() + ' 字' : '请填写基础额度';
  if (!extra) return base;
  if (extra.expiresAt && Date.parse(extra.expiresAt) <= Date.now()) return base + ' · 扩容已到期';
  const scope = extra.scope === 'all' ? '全员' : extra.userIds.length + ' 人';
  return base + ' · ' + scope + '扩容 ' + extra.multiplier + ' 倍';
}

function describeRule(base?: number, rule?: SpeechQuotaRule) {
  if (!base) return '未配置';
  const extra = rule?.expansion;
  return [base.toLocaleString() + ' 字', extra && (extra.scope === 'all' ? '全员' : extra.userIds.join('、')),
    extra && extra.multiplier + ' 倍', extra && (extra.expiresAt ? new Date(extra.expiresAt).toLocaleString() + ' 到期' : '长期'),
    rule?.includeQuickCreation ? '快速创作共用' : '快速创作仅统计'].filter(Boolean).join(' · ');
}

function quotaError(profile: SpeechProfile, extra?: SpeechQuotaExpansion | null) {
  const base = profile.dailyCharacterQuota;
  if (!Number.isInteger(base) || base < 2000 || base > SPEECH_DAILY_MAX) return '基础额度须为 2,000 到 50,000 的整数。';
  if (!extra || (extra.expiresAt && Date.parse(extra.expiresAt) <= Date.now())) return '';
  if (!Number.isInteger(extra.multiplier) || extra.multiplier < 2 || extra.multiplier * base > SPEECH_DAILY_MAX)
    return '倍数须为至少 2 的整数，扩容后每人每天最多 50,000 字。';
  if (extra.scope === 'users' && !extra.userIds.length) return '请先添加使用者。';
  return '';
}

function QuotaSwitch({ label, checked, disabled, onCheckedChange }: {
  label: string; checked: boolean; disabled?: boolean; onCheckedChange: (value: boolean) => void;
}) {
  const Toggle = checked ? ToggleRight : ToggleLeft;
  return <Button role="switch" variant="ghost" className="speech-quota-switch"
    aria-checked={checked} disabled={disabled} onClick={() => onCheckedChange(!checked)}>
    <Toggle size={25} aria-hidden />{label}
  </Button>;
}

function QuotaEditor({ profile, rule, settings, onChange }: {
  profile: SpeechProfile; rule: SpeechQuotaRule; settings: SpeechSettings; onChange: (rule: SpeechQuotaRule) => void;
}) {
  const extra = rule.expansion;
  const maxMultiplier = Number.isInteger(profile.dailyCharacterQuota) && profile.dailyCharacterQuota >= 2000
    ? Math.floor(SPEECH_DAILY_MAX / profile.dailyCharacterQuota) : 0;
  const choices = multipliers.filter(n => n <= maxMultiplier);
  const [custom, setCustom] = useState(false);
  const showCustom = custom || (!!extra && !choices.includes(extra.multiplier));
  const usage = settings.quickUsage?.find(item => item.profileId === profile.id);
  const error = quotaError(profile, extra);
  const expired = extra?.expiresAt && new Date(extra.expiresAt).getTime() <= Date.now();
  const update = (patch: Partial<SpeechQuotaExpansion>) => {
    if (extra) onChange({ ...rule, expansion: { ...extra, ...patch, renew: true, expiresAt: null } });
  };
  return <div className="mt-3 space-y-2 text-[13px] leading-5">
    <p style={{ color: 'var(--text-muted)' }}>每人每天最多 50,000 字。{maxMultiplier >= 2
      ? `按当前基础额度，最高可扩至 ${maxMultiplier} 倍。` : '基础额度在 25,000 字以内可按倍数扩容。'}</p>
    <QuotaSwitch label="扩大每日额度" disabled={maxMultiplier < 2 && (!extra || !!expired)} checked={!!extra && !expired} onCheckedChange={checked => {
        if (expired && extra) { update({ multiplier: Math.min(extra.multiplier, maxMultiplier) }); return; }
        setCustom(false);
        onChange({ ...rule, expansion: checked ? { scope: 'users', userIds: [], multiplier: 2, duration: 'today' } : null });
      }} />
    {expired && <p>上次扩容已到期。{maxMultiplier >= 2 && '打开开关可重新设置，保存后生效。'}</p>}
    {extra && !expired && <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <SettingsField label="适用范围"><select className={speechInputClass} value={extra.scope}
          onChange={e => update({ scope: e.target.value === 'all' ? 'all' : 'users', userIds: [] })}>
          <option value="users">指定用户</option><option value="all">全员</option>
        </select></SettingsField>
        <SettingsField label="扩容倍数"><select className={speechInputClass}
          value={showCustom ? 'custom' : extra.multiplier} onChange={e => {
            setCustom(e.target.value === 'custom');
            if (e.target.value !== 'custom') update({ multiplier: Number(e.target.value) });
          }}>{choices.map(n => <option key={n} value={n}>{n} 倍</option>)}<option value="custom">自定义</option></select></SettingsField>
        <SettingsField label="有效期"><select className={speechInputClass} value={extra.duration}
          onChange={e => update({ duration: e.target.value as SpeechQuotaExpansion['duration'] })}>
          {Object.entries(durations).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></SettingsField>
        {showCustom && <SettingsField label="自定义倍数"><NumberInput value={extra.multiplier} min={2} max={Math.max(2, maxMultiplier)} onChange={multiplier => update({ multiplier })} /></SettingsField>}
      </div>
      {extra.scope === 'users' && <Suspense fallback={<MapSpinner size={14} />}>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {extra.userIds.map(id => <UserSearchSelect value={id} key={id} onChange={next =>
            update({ userIds: [...new Set(extra.userIds.map(item => item === id ? next : item).filter(Boolean))] })} />)}
          {extra.userIds.length < 50 && <UserSearchSelect value="" placeholder="添加使用者（最多 50 人）"
            onChange={id => { if (id && !extra.userIds.includes(id)) update({ userIds: [...extra.userIds, id] }); }} />}
        </div>
      </Suspense>}
      {!error && <p>{extra.scope === 'all' ? '全员' : extra.userIds.length + ' 位使用者'} · 每人每天 {(profile.dailyCharacterQuota * extra.multiplier).toLocaleString()} 字
        {' · '}{extra.expiresAt ? '北京时间 ' + speechQuotaTime(extra.expiresAt) + ' 到期' : extra.duration === 'today' ? '下次重置时到期' : durations[extra.duration] + '有效'}</p>}
    </>}
    {error && <p role="alert" style={{ color: 'var(--semantic-warning-text)' }}>{error}</p>}
    {(profile.protocol === 'doubao-tts' || rule.includeQuickCreation || usage) && <>
      <QuotaSwitch label="快速创作配音和试听计入每日额度"
        checked={rule.includeQuickCreation} onCheckedChange={includeQuickCreation => onChange({ ...rule, includeQuickCreation })} />
      <p style={{ color: 'var(--text-muted)' }}>今日共 {usage?.users ?? 0} 人，配音 {(usage?.narration ?? 0).toLocaleString()} 字，试听 {(usage?.preview ?? 0).toLocaleString()} 字。关闭时仅统计，开启后只扣新用量。</p>
    </>}
    <p style={{ color: 'var(--text-muted)' }}>接入台、MCP 和 API 共用额度。每日北京时间 08:00 重置，调整额度保留当日已用字数。</p>
  </div>;
}

function SettingsField({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="flex min-w-0 flex-col gap-1.5 text-[13px]"><span style={{ color: 'var(--text-secondary)' }}>{label}</span>{children}</label>;
}
function NumberInput({ value, onChange, min, max, step = 1 }: { value: number; onChange: (value: number) => void; min: number; max?: number; step?: number }) {
  return <input type="number" className={speechInputClass} value={Number.isFinite(value) ? value : ''} min={min} max={max} step={step} onChange={event => onChange(event.target.valueAsNumber)} />;
}
function ListInput({ value, onChange }: { value: string[]; onChange: (value: string[]) => void }) {
  const [text, setText] = useState(value.join(', '));
  return <input className={speechInputClass} value={text} onChange={event => { setText(event.target.value); onChange([...new Set(event.target.value.split(/[,，]/).map(item => item.trim()).filter(Boolean))]); }} />;
}
