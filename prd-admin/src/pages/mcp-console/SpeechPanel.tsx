import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  AudioLines,
  Check,
  ChevronDown,
  Clapperboard,
  Clock3,
  Copy,
  Download,
  FileAudio,
  FileText,
  Folder,
  Gauge,
  Headphones,
  MessageSquareText,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Settings,
  SlidersHorizontal,
  Smile,
  Sparkles,
  Volume2,
} from 'lucide-react';
import { Button } from '@/components/design/Button';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { RelativeTime } from '@/components/ui/RelativeTime';
import { EmptyState, SearchField } from '@/components/design/ListPage';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import type { MobileHeader } from '@/components/mobile/pageTitle';
import { useIsDesktop, useIsMobile } from '@/hooks/useBreakpoint';
import { AudioAssetPlayer } from '@/components/assets/AudioAssetPlayer';
import {
  generateSpeech,
  getSpeechCapabilities,
  getSpeechRun,
  getSpeechSettings,
  listSpeechPresets,
  listSpeechRuns,
  saveSpeechPreset,
} from '@/services/real/mcpSpeech';
import type {
  SpeechCapabilities,
  SpeechPreset,
  SpeechProfile,
  SpeechRun,
  SpeechSettings,
  SpeechVoice,
} from '@/services/contracts/mcpSpeech';
import { toast } from '@/lib/toast';
import { openLlmGateway } from '@/lib/openLlmGateway';
import { speechQuotaSummary } from '@/lib/speechQuota';
import { useAuthStore } from '@/stores/authStore';
import {
  EMPTY_SPEECH_DRAFT,
  applySpeechPreset,
  isSpeechRunActive,
  repeatSpeechRun,
  selectSpeechProfile,
  speechDraftIssue,
  speechRunRequest,
} from './speechForm';
import { SpeechSettingsPanel } from './SpeechSettingsPanel';
import { SpeechQuickStart } from './SpeechQuickActions';
import { buildSpeechTaskPrompt, type SpeechQuickTask } from './clientRegistry';
import { copyToClipboard } from './clipboard';
import './SpeechStudio.css';

const RUN_STATUS: Record<string, { label: string; icon: typeof Check; color: string }> = {
  queued: { label: '排队中', icon: Clock3, color: 'var(--text-secondary)' },
  preparing: { label: '准备生成', icon: Clock3, color: 'var(--text-secondary)' },
  generating: { label: '正在生成', icon: Volume2, color: 'var(--accent-primary)' },
  saving: { label: '正在保存', icon: Save, color: 'var(--accent-primary)' },
  completed: { label: '已完成', icon: Check, color: 'var(--semantic-success-text)' },
  failed: { label: '生成失败', icon: AlertTriangle, color: 'var(--semantic-danger-text)' },
  unknown: { label: '结果待核查', icon: AlertTriangle, color: 'var(--semantic-warning-text)' },
};

type VoiceCategory = 'all' | 'expressive' | 'bilingual' | 'dialect' | 'presets';

interface UnifiedVoiceItem {
  key: string;
  profile: SpeechProfile;
  voice: SpeechVoice;
  recommended: boolean;
  expressive: boolean;
  bilingual: boolean;
  dialect: boolean;
}

const DIALECT_KEYWORDS = ['川', '京', '粤', '广州', '广西', '湾区', '豫州', '台湾', '妹坨'];
const SPEED_OPTIONS = [0.7, 0.85, 1, 1.15, 1.3, 1.5, 2];

function isDialectVoice(voice: SpeechVoice): boolean {
  const haystack = `${voice.name} ${voice.description ?? ''} ${(voice.tags ?? []).join(' ')}`;
  return DIALECT_KEYWORDS.some(keyword => haystack.includes(keyword));
}

function estimateSeconds(charCount: number, speed: number): number {
  if (charCount <= 0) return 0;
  const safeSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1;
  return Math.max(1, Math.round(charCount / (4.5 * safeSpeed)));
}

const AGENT_TASKS: Array<{
  key: SpeechQuickTask;
  title: string;
  subtitle: string;
  icon: typeof MessageSquareText;
}> = [
  { key: 'tts', title: '文字转语音', subtitle: '发一段话直接存成音频', icon: MessageSquareText },
  { key: 'doc', title: '朗读文档', subtitle: '把文章或纪要读成音频', icon: FileText },
  { key: 'video', title: '视频旁白配音', subtitle: '按解说节奏生成旁白', icon: Clapperboard },
];

interface SpeechPanelProps {
  refreshToken: number;
  toolsHost?: HTMLElement | null;
  endpointUrl?: string;
  onMobileBackChange?: (back: MobileHeader['back']) => void;
}

export function SpeechPanel({ refreshToken, toolsHost, endpointUrl, onMobileBackChange }: SpeechPanelProps) {
  const mobile = useIsMobile();
  const desktop = useIsDesktop();
  const [toolsOpen, setToolsOpen] = useState(false);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const [copiedTask, setCopiedTask] = useState<SpeechQuickTask | null>(null);
  const [voiceCatalogOpen, setVoiceCatalogOpen] = useState(false);
  const [voiceCategory, setVoiceCategory] = useState<VoiceCategory>('all');
  const [voiceSearch, setVoiceSearch] = useState('');
  const [paramsOpen, setParamsOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const focusedRunId = searchParams.get('run') || '';
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [showPresetEditor, setShowPresetEditor] = useState(false);
  const [capabilities, setCapabilities] = useState<SpeechCapabilities | null>(null);
  const [settings, setSettings] = useState<SpeechSettings | null>(null);
  const [presets, setPresets] = useState<SpeechPreset[]>([]);
  const [runs, setRuns] = useState<SpeechRun[]>([]);
  const [focusedRun, setFocusedRun] = useState<SpeechRun | null>(null);
  const [focusedRunError, setFocusedRunError] = useState('');
  const [expandedRunId, setExpandedRunId] = useState<string>('');
  const [draft, setDraft] = useState(EMPTY_SPEECH_DRAFT);
  const [presetName, setPresetName] = useState('');
  const [presetId, setPresetId] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [savingPreset, setSavingPreset] = useState(false);
  const [error, setError] = useState('');
  const [historyError, setHistoryError] = useState('');
  const [settingsError, setSettingsError] = useState('');
  const [presetError, setPresetError] = useState('');
  const showSettings = searchParams.get('view') === 'settings' && !!settings?.canManage;
  const [manualSetup, setManualSetup] = useState(false);
  const generation = useRef(0);
  const submitIdentity = useRef<{ payload: string; key: string } | null>(null);
  const agentMenuRef = useRef<HTMLDivElement | null>(null);
  const invalidate = useCallback(() => { generation.current++; }, []);

  const resolvedEndpoint = endpointUrl || `${window.location.origin}/api/mcp`;

  useEffect(() => {
    if (!agentMenuOpen) return;
    const onPointer = (event: MouseEvent) => {
      if (agentMenuRef.current && !agentMenuRef.current.contains(event.target as Node)) {
        setAgentMenuOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAgentMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [agentMenuOpen]);

  const refresh = useCallback(async () => {
    const gen = ++generation.current;
    setRefreshing(true);
    try {
      const [capsRes, runsRes, presetsRes, settingsRes, focusedRes] = await Promise.all([
        getSpeechCapabilities(),
        listSpeechRuns(),
        listSpeechPresets(),
        getSpeechSettings(),
        focusedRunId ? getSpeechRun(focusedRunId) : Promise.resolve(null),
      ]);
      if (gen !== generation.current) return;
      if (capsRes.success && capsRes.data) {
        setCapabilities(capsRes.data);
        setError('');
        setDraft(current => {
          if (current.profileId) return current;
          const initial = capsRes.data.profiles.find(profile => profile.isDefault) ?? capsRes.data.profiles[0];
          return initial ? selectSpeechProfile(current, initial) : current;
        });
      } else setError(capsRes.error?.message || '语音能力暂时无法加载，请刷新重试。');
      if (runsRes.success && runsRes.data) { setRuns(runsRes.data.items); setHistoryError(''); }
      else setHistoryError(runsRes.error?.message || '历史暂时无法刷新，当前保留上次结果。');
      if (focusedRes?.success) {
        setFocusedRun(focusedRes.data);
        setFocusedRunError('');
        setExpandedRunId(focusedRes.data.id);
      } else {
        setFocusedRun(null);
        setFocusedRunError(focusedRes?.error?.message || '');
      }
      if (presetsRes.success && presetsRes.data) { setPresets(presetsRes.data.items); setPresetError(''); }
      else setPresetError(presetsRes.error?.message || '声音预设暂时无法加载。');
      if (settingsRes.success && settingsRes.data) { setSettings(settingsRes.data); setSettingsError(''); }
      else setSettingsError(settingsRes.error?.message || '音色配置暂时无法加载。');
    } catch {
      if (gen === generation.current) setError('连接中断，请检查网络后刷新。已有语音任务会继续执行。');
    } finally {
      if (gen === generation.current) { setLoading(false); setRefreshing(false); }
    }
  }, [focusedRunId]);
  useEffect(() => { void refresh(); return invalidate; }, [refresh, refreshToken, invalidate]);

  const visibleRuns = useMemo(
    () => (focusedRun && !runs.some(run => run.id === focusedRun.id) ? [focusedRun, ...runs] : runs),
    [focusedRun, runs],
  );
  const hasActiveRuns = visibleRuns.some(isSpeechRunActive);
  const hadActiveRuns = useRef(false);
  useEffect(() => {
    if (hadActiveRuns.current && !hasActiveRuns) {
      const gen = generation.current;
      void getSpeechCapabilities().then(result => {
        if (gen === generation.current && result.success && result.data) setCapabilities(result.data);
      }).catch(() => { /* 保留上次额度，可随时手动刷新 */ });
    }
    hadActiveRuns.current = hasActiveRuns;
  }, [hasActiveRuns]);

  useEffect(() => {
    if (!hasActiveRuns) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const gen = generation.current;
        const [result, focusedRes] = await Promise.all([
          listSpeechRuns(),
          focusedRunId ? getSpeechRun(focusedRunId) : Promise.resolve(null),
        ]);
        if (disposed) return;
        if (gen !== generation.current) { timer = setTimeout(() => void poll(), 4000); return; }
        if (result.success && result.data) { setRuns(result.data.items); setHistoryError(''); }
        else setHistoryError(result.error?.message || '进度刷新失败，后台任务仍会继续。');
        if (focusedRes?.success) setFocusedRun(focusedRes.data);
      } catch { if (!disposed) setHistoryError('进度连接中断，后台任务仍会继续。'); }
      if (!disposed) timer = setTimeout(() => void poll(), 4000);
    };
    timer = setTimeout(() => void poll(), 4000);
    return () => { disposed = true; clearTimeout(timer); };
  }, [hasActiveRuns, focusedRunId]);

  const loadedFocusId = focusedRun?.id;
  useEffect(() => {
    if (loadedFocusId) document.getElementById(`speech-run-${loadedFocusId}`)?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [loadedFocusId]);

  // 跨所有已启用能力统一汇总全部音色（豆包 1.0 的 32 音色 + 小何 2.0 + 小何 3.0 = 34+ 音色）
  const unifiedVoices = useMemo<UnifiedVoiceItem[]>(() => {
    const profiles = capabilities?.profiles ?? [];
    const items: UnifiedVoiceItem[] = [];
    for (const p of profiles) {
      for (const v of p.voices) {
        const expressive = p.supportsEmotion || p.supportsInstructions || (v.styles?.length ?? 0) > 0;
        const bilingual = v.languages.includes('en') || (v.tags ?? []).some(t => t.includes('双语'));
        items.push({
          key: `${p.id}:${v.id}`,
          profile: p,
          voice: v,
          recommended: Boolean(p.isDefault && v.id === p.defaultVoiceId) || v.name.includes('小何') || v.name.includes('渊博小叔'),
          expressive,
          bilingual,
          dialect: isDialectVoice(v),
        });
      }
    }
    return items;
  }, [capabilities]);

  const pinnedVoices = useMemo(() => {
    const picked: UnifiedVoiceItem[] = [];
    const seen = new Set<string>();
    const add = (item?: UnifiedVoiceItem) => {
      if (!item || seen.has(item.key)) return;
      seen.add(item.key);
      picked.push(item);
    };
    const current = unifiedVoices.find(item => item.profile.id === draft.profileId && item.voice.id === draft.voiceId);
    add(current);
    // 优先展示小何 3.0 / 湾湾小何 / 渊博小叔等代表音色
    for (const preferredName of ['小何3.0', '湾湾小何', '渊博小叔', '小何2.0']) {
      if (picked.length >= 3) break;
      add(unifiedVoices.find(item => item.voice.name === preferredName));
    }
    for (const item of unifiedVoices) {
      if (picked.length >= 3) break;
      if (item.recommended) add(item);
    }
    for (const item of unifiedVoices) {
      if (picked.length >= 3) break;
      add(item);
    }
    return picked;
  }, [draft.profileId, draft.voiceId, unifiedVoices]);

  const filteredCatalogVoices = useMemo(() => {
    const q = voiceSearch.trim().toLocaleLowerCase();
    return unifiedVoices.filter(item => {
      if (voiceCategory === 'expressive' && !item.expressive) return false;
      if (voiceCategory === 'bilingual' && !item.bilingual) return false;
      if (voiceCategory === 'dialect' && !item.dialect) return false;
      if (!q) return true;
      const hay = `${item.voice.name} ${item.voice.id} ${item.voice.description ?? ''} ${(item.voice.tags ?? []).join(' ')} ${item.profile.name}`.toLocaleLowerCase();
      return hay.includes(q);
    });
  }, [unifiedVoices, voiceCategory, voiceSearch]);

  const profile = capabilities?.profiles.find(item => item.id === draft.profileId);
  const quota = profile?.quota;
  useEffect(() => {
    if (!quota) return;
    const next = Math.min(Date.parse(quota.resetsAt), quota.expandedUntil ? Date.parse(quota.expandedUntil) : Infinity);
    if (!Number.isFinite(next) || next <= Date.now()) return;
    const timer = setTimeout(() => void refresh(), next - Date.now() + 1000);
    return () => clearTimeout(timer);
  }, [quota, refresh]);

  const selectedPreset = presets.find(item => item.id === presetId);
  const selectedVoice = profile?.voices.find(voice => voice.id === draft.voiceId);
  const staleProfile = !!profile && draft.profileRevision !== undefined && draft.profileRevision !== profile.revision;
  const issue = speechDraftIssue(draft, profile);

  const navigateWorkspace = useCallback((view: 'compose' | 'settings', runId?: string) => {
    setManualSetup(false);
    setSearchParams(current => {
      const next = new URLSearchParams(current);
      next.set('tab', 'speech');
      if (view === 'compose') next.delete('view'); else next.set('view', view);
      if (runId) next.set('run', runId); else next.delete('run');
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  useLayoutEffect(() => {
    if (!mobile || loading || !onMobileBackChange || !showSettings) return;
    onMobileBackChange({ label: '返回语音创作', run: () => navigateWorkspace('compose') });
    return () => onMobileBackChange(undefined);
  }, [mobile, loading, onMobileBackChange, showSettings, navigateWorkspace]);

  const pickUnifiedVoice = (item: UnifiedVoiceItem) => {
    setPresetId('');
    setDraft(current => {
      if (current.profileId === item.profile.id && current.profileRevision === item.profile.revision) {
        return { ...current, voiceId: item.voice.id };
      }
      const switched = selectSpeechProfile(current, item.profile);
      return { ...switched, voiceId: item.voice.id };
    });
  };

  const selectPreset = (id: string) => {
    const preset = presets.find(item => item.id === id);
    setPresetId(preset?.id || '');
    setPresetName(preset?.name || '');
    if (preset) setDraft(current => applySpeechPreset(current, preset));
  };

  const changeProfile = (id: string) => {
    const next = capabilities?.profiles.find(item => item.id === id);
    setPresetId('');
    setDraft(current => next ? selectSpeechProfile(current, next) : { ...EMPTY_SPEECH_DRAFT, title: current.title, text: current.text });
  };

  const generate = async () => {
    if (!profile || issue) { toast.error(issue || '请先选择可用的语音能力。'); return; }
    const payload = JSON.stringify(speechRunRequest(draft, profile, ''));
    if (submitIdentity.current?.payload !== payload) submitIdentity.current = { payload, key: crypto.randomUUID() };
    setSubmitting(true);
    try {
      const result = await generateSpeech(speechRunRequest(draft, profile, submitIdentity.current.key));
      if (!result.success) { toast.error(result.error?.message || '任务未提交，请检查配置后重试。'); return; }
      submitIdentity.current = null;
      toast.success('语音任务已提交，生成完成后可直接播放和下载');
      setExpandedRunId('');
      await refresh();
    } catch { toast.error('提交结果暂未确认，请先刷新结果；直接重试同一内容不会重复提交。'); }
    finally { setSubmitting(false); }
  };

  const savePreset = async () => {
    if (!profile || !presetName.trim()) { toast.error('请为声音预设填写名称，并选择语音能力。'); return; }
    const configIssue = speechDraftIssue({ ...draft, text: '声音预设' }, profile);
    if (configIssue) { toast.error(configIssue); return; }
    setSavingPreset(true);
    try {
      const result = await saveSpeechPreset({
        id: selectedPreset?.id,
        revision: selectedPreset?.revision,
        name: presetName.trim(),
        profileId: profile.id,
        profileRevision: profile.revision,
        voiceId: draft.voiceId,
        format: draft.format,
        speed: draft.speed,
        instructions: draft.instructions.trim() || undefined,
        emotion: draft.emotion || undefined,
      });
      if (!result.success) { toast.error(result.error?.message || '预设未保存，请重试。'); return; }
      toast.success('声音预设已保存');
      setPresetId(result.data.id);
      setShowPresetEditor(false);
      await refresh();
    } catch { toast.error('保存中断，请刷新确认预设后再试。'); }
    finally { setSavingPreset(false); }
  };

  const copyAgentTask = async (task: SpeechQuickTask) => {
    const prompt = buildSpeechTaskPrompt(resolvedEndpoint, task, selectedVoice?.name);
    if (await copyToClipboard(prompt)) {
      setCopiedTask(task);
      toast.success('配音指令已复制，直接发送给任意智能体即可');
      window.setTimeout(() => setCopiedTask(cur => cur === task ? null : cur), 2000);
    } else {
      toast.error('复制失败，请检查浏览器剪贴板权限');
    }
  };

  const showStarter = settings?.canManage && settings.profiles.length === 0 && !capabilities?.profiles.length &&
    !settingsError && (showSettings ? !manualSetup : true);

  useLayoutEffect(() => {
    if (!desktop) toolsHost?.closest('header')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [desktop, toolsHost, showSettings, showStarter]);

  const matchingRuns = visibleRuns.filter(run => (
    (!statusFilter || run.status === statusFilter)
    && (!query.trim() || `${run.title} ${run.text}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  ));
  const characterCount = Array.from(draft.text).length;
  const estSeconds = estimateSeconds(characterCount, draft.speed);
  const partCount = profile && characterCount <= (profile.maxRequestChars ?? profile.maxTextChars)
    ? Math.ceil(characterCount / profile.maxTextChars) : 0;
  const repeat = (run: SpeechRun) => {
    setDraft(repeatSpeechRun(run));
    setPresetId('');
    toast.success('已按该条音频回填文案与音色');
  };

  const speedChoices = useMemo(() => {
    if (!profile) return [1];
    const inRange = SPEED_OPTIONS.filter(v => v >= profile.minSpeed && v <= profile.maxSpeed);
    if (!inRange.includes(draft.speed) && Number.isFinite(draft.speed)) {
      inRange.push(draft.speed);
      inRange.sort((a, b) => a - b);
    }
    return inRange.length > 0 ? inRange : [1];
  }, [profile, draft.speed]);

  if (loading) return <MapSectionLoader text="正在读取当前环境的语音能力" />;

  const environment = capabilities?.environment || settings?.environment || '暂未读取';
  const overQuota = quota && characterCount > quota.remaining;

  // 头部精简锚定气泡：对齐审批稿 06-speech-mobile-after，不透明实底且贴紧触发按钮下方
  const agentPopover = (
    <div className="speech-agent-anchor" ref={agentMenuRef}>
      <Button
        size="sm"
        aria-haspopup="dialog"
        aria-expanded={agentMenuOpen}
        onClick={() => setAgentMenuOpen(open => !open)}
      >
        <Sparkles size={14} aria-hidden />
        <span>让智能体配音</span>
        <ChevronDown size={13} aria-hidden className={agentMenuOpen ? 'rotate-180' : undefined} />
      </Button>
      {agentMenuOpen && (
        <div className="speech-agent-popover" role="dialog" aria-label="让智能体配音">
          <div className="speech-agent-popover-head">
            <div className="speech-agent-popover-title">
              <Sparkles size={14} aria-hidden style={{ color: 'var(--accent-primary)' }} />
              <strong>让智能体帮你配音</strong>
              <span className="speech-agent-popover-voice">
                <Volume2 size={11} aria-hidden />
                {selectedVoice ? selectedVoice.name : '默认音色'}
                {unifiedVoices.length > 0 && ` · 共 ${unifiedVoices.length} 音色`}
              </span>
            </div>
            <span className="speech-agent-popover-sub">点按钮复制指令，发给智能体即可直接拿到语音文件：</span>
          </div>
          <div className="speech-agent-task-list">
            {AGENT_TASKS.map(item => {
              const Icon = item.icon;
              const done = copiedTask === item.key;
              return (
                <div className="speech-agent-task" key={item.key}>
                  <span className="speech-agent-task-icon"><Icon size={15} aria-hidden /></span>
                  <div className="speech-agent-task-text">
                    <strong>{item.title}</strong>
                    <span>{item.subtitle}</span>
                  </div>
                  <Button size="sm" onClick={() => void copyAgentTask(item.key)}>
                    {done ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                    {done ? '已复制' : '复制指令'}
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );

  // 顶栏严格收拢为 2 个核心动作（对齐审批稿 04-speech-onepage-after）：「让智能体配音」+「音色设置」
  const tools = showSettings ? (
    <>
      {(!mobile || !toolsHost) && (
        <Button size="sm" onClick={() => navigateWorkspace('compose')}>
          <ArrowLeft size={14} aria-hidden />返回语音创作
        </Button>
      )}
      {settings?.canManage && (
        <Button
          size="sm"
          title="在新标签页调整个人配音请求频率"
          onClick={() => void openLlmGateway('/logs?speechRate=1', { newTab: true })}
        >
          <Clock3 size={14} aria-hidden />语音临时扩容
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        disabled={refreshing}
        aria-label="刷新语音记录"
        title="刷新语音记录"
        onClick={() => void refresh()}
      >
        {refreshing ? <MapSpinner size={14} /> : <RefreshCw size={14} aria-hidden />}
      </Button>
    </>
  ) : (
    <>
      {!mobile && agentPopover}
      {settings?.canManage && (
        <Button
          size="sm"
          className="speech-config-button"
          title={'当前环境：' + environment}
          onClick={() => navigateWorkspace('settings')}
        >
          <Settings size={14} aria-hidden />音色设置
        </Button>
      )}
    </>
  );

  const toolbar = mobile ? (
    <Button
      variant="ghost"
      size="sm"
      aria-label="更多语音操作"
      aria-haspopup="dialog"
      aria-expanded={toolsOpen}
      onClick={() => setToolsOpen(true)}
    >
      <MoreHorizontal size={18} />
    </Button>
  ) : tools;

  return (
    <section className="speech-studio" aria-label="语音创作" data-testid="speech-studio">
      <span className="sr-only">当前环境：{environment}</span>
      {toolsHost ? createPortal(toolbar, toolsHost) : <div className="flex flex-wrap justify-end gap-2">{toolbar}</div>}
      {mobile && (
        <MobileBottomSheet open={toolsOpen} title="语音创作" onClose={() => setToolsOpen(false)}>
          <div className="speech-mobile-tools">
            <div className="speech-agent-task-list">
              {AGENT_TASKS.map(item => {
                const Icon = item.icon;
                const done = copiedTask === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    className="speech-mobile-agent-btn"
                    onClick={() => { void copyAgentTask(item.key); setToolsOpen(false); }}
                  >
                    <Icon size={16} aria-hidden />
                    <span>让智能体：{item.title}</span>
                    {done && <Check size={14} aria-hidden />}
                  </button>
                );
              })}
            </div>
            <Link className="speech-mobile-agent-btn" to="/my-assets?tab=audio" onClick={() => setToolsOpen(false)}>
              <Folder size={16} aria-hidden />
              <span>我的音频资产</span>
            </Link>
            <div
              className="flex flex-col gap-2"
              onClick={event => {
                if ((event.target as Element).closest('button, a')) setToolsOpen(false);
              }}
            >
              {tools}
            </div>
          </div>
        </MobileBottomSheet>
      )}

      {error && <SpeechAlert>{error}</SpeechAlert>}
      {settingsError && <SpeechAlert>{settingsError}</SpeechAlert>}
      {historyError && <SpeechAlert>{historyError}</SpeechAlert>}

      {showStarter && settings ? (
        <div key="starter" className="speech-setup">
          <SpeechQuickStart
            settings={settings}
            refresh={refresh}
            onEnabled={() => navigateWorkspace('compose')}
            onManual={() => { navigateWorkspace('settings'); setManualSetup(true); }}
          />
        </div>
      ) : showSettings ? (
        <div className="speech-setup">
          {settings?.canManage && <SpeechSettingsPanel key={settings.revision} settings={settings} onSaved={refresh} />}
        </div>
      ) : (
        <div className="speech-onepage">
          {/* 左侧唯一整卡创作区：音色与参数在上方 -> 文案输入在中间 -> 字数与生成按钮在卡片底部 */}
          <section className="speech-composer" aria-label="朗读稿">
            {!capabilities?.profiles.length ? (
              <EmptyState
                icon={<Volume2 size={26} />}
                title="当前环境尚未配置语音能力"
                description={settings?.canManage
                  ? '在音色设置中添加语音能力，绑定可用的模型池与音色。'
                  : '请联系管理员配置语音模型与音色。已有历史和音频资产仍可查阅。'}
              />
            ) : (
              <div className="speech-composer-card">
                {/* 顶部单行音色与紧凑参数条 */}
                <div className="speech-toolbar" aria-label="音色选择">
                  <div className="speech-voice-chips" role="radiogroup" aria-label="常用推荐音色">
                    {pinnedVoices.map(item => {
                      const active = item.profile.id === draft.profileId && item.voice.id === draft.voiceId;
                      return (
                        <button
                          key={item.key}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className="speech-pill-btn"
                          data-active={active || undefined}
                          onClick={() => pickUnifiedVoice(item)}
                        >
                          {item.expressive ? <Sparkles size={12} aria-hidden /> : <Volume2 size={12} aria-hidden />}
                          <span>{item.voice.name}</span>
                        </button>
                      );
                    })}
                    {presets.slice(0, 1).map(preset => (
                      <button
                        key={`preset-chip-${preset.id}`}
                        type="button"
                        className="speech-pill-btn"
                        data-active={presetId === preset.id || undefined}
                        onClick={() => selectPreset(preset.id)}
                      >
                        <Sparkles size={12} aria-hidden />
                        <span>{preset.name}</span>
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    className="speech-pill-btn speech-catalog-trigger"
                    data-open={voiceCatalogOpen || undefined}
                    aria-expanded={voiceCatalogOpen}
                    onClick={() => setVoiceCatalogOpen(open => !open)}
                  >
                    <SlidersHorizontal size={12} aria-hidden />
                    <span>全部音色（{unifiedVoices.length}）</span>
                    <ChevronDown size={12} aria-hidden className={voiceCatalogOpen ? 'rotate-180' : undefined} />
                  </button>

                  {profile?.supportsEmotion && (
                    <label className="speech-pill-select" title="语气与情绪">
                      <Smile size={12} aria-hidden />
                      <select
                        aria-label="情绪（可选）"
                        value={draft.emotion}
                        onChange={event => setDraft(current => ({ ...current, emotion: event.target.value }))}
                      >
                        <option value="">{profile.protocol === 'doubao-tts' && profile.supportsInstructions ? '自动语气' : '默认语气'}</option>
                        {profile.emotions.map(emotion => (
                          <option key={emotion} value={emotion}>
                            {profile.voices.find(v => v.id === draft.voiceId)?.styles?.find(style => style.id === emotion)?.name ?? emotion}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                  {profile && (
                    <label className="speech-pill-select" title="朗读语速">
                      <Gauge size={12} aria-hidden />
                      <select
                        aria-label="语速"
                        value={String(draft.speed)}
                        onChange={event => setDraft(current => ({ ...current, speed: Number(event.target.value) }))}
                      >
                        {speedChoices.map(val => (
                          <option key={val} value={String(val)}>{val.toFixed(val % 1 === 0 ? 1 : 2)}×</option>
                        ))}
                      </select>
                    </label>
                  )}

                  {profile && (
                    profile.formats.length > 1 ? (
                      <label className="speech-pill-select" title="输出音频格式">
                        <Headphones size={12} aria-hidden />
                        <select
                          aria-label="输出格式"
                          value={draft.format}
                          onChange={event => setDraft(current => ({ ...current, format: event.target.value }))}
                        >
                          {!profile.formats.includes(draft.format) && <option value={draft.format}>选择格式</option>}
                          {profile.formats.map(format => <option key={format} value={format}>{format.toUpperCase()}</option>)}
                        </select>
                      </label>
                    ) : (
                      <span className="speech-pill-static">
                        <Headphones size={12} aria-hidden />
                        {draft.format.toUpperCase()}
                      </span>
                    )
                  )}

                  <button
                    type="button"
                    className="speech-pill-btn speech-more-btn"
                    data-open={paramsOpen || undefined}
                    aria-expanded={paramsOpen}
                    onClick={() => setParamsOpen(open => !open)}
                  >
                    <span>{paramsOpen ? '收起' : '更多'}</span>
                  </button>
                </div>

                {/* 展开态：3 列全量音色目录（原位展开在输入框正上方，选完自动收起） */}
                {voiceCatalogOpen && (
                  <div className="speech-voice-catalog" aria-label="全部音色目录">
                    <div className="speech-catalog-controls">
                      <div className="speech-catalog-search">
                        <Search size={13} aria-hidden />
                        <input
                          aria-label="搜索音色"
                          placeholder={`搜索 ${unifiedVoices.length} 个音色（如 小何 / 川妹 / 京腔）`}
                          value={voiceSearch}
                          onChange={e => setVoiceSearch(e.target.value)}
                        />
                      </div>
                      <div className="speech-catalog-tabs" role="tablist" aria-label="音色分类">
                        {([
                          { key: 'all', label: `全部 ${unifiedVoices.length}` },
                          { key: 'expressive', label: '情绪演绎' },
                          { key: 'bilingual', label: '中英双语' },
                          { key: 'dialect', label: '方言特色' },
                          ...(presets.length > 0 ? [{ key: 'presets' as const, label: `预设 ${presets.length}` }] : []),
                        ] as Array<{ key: VoiceCategory; label: string }>).map(cat => (
                          <button
                            key={cat.key}
                            type="button"
                            role="tab"
                            aria-selected={voiceCategory === cat.key}
                            className="speech-catalog-tab"
                            data-active={voiceCategory === cat.key || undefined}
                            onClick={() => setVoiceCategory(cat.key)}
                          >
                            {cat.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {voiceCategory === 'presets' ? (
                      <div className="speech-catalog-grid">
                        {presets.map(preset => (
                          <button
                            key={preset.id}
                            type="button"
                            className="speech-catalog-item"
                            data-active={presetId === preset.id || undefined}
                            onClick={() => { selectPreset(preset.id); setVoiceCatalogOpen(false); }}
                          >
                            <strong>{preset.name}</strong>
                            <p>{preset.speed}× · {preset.format.toUpperCase()}</p>
                          </button>
                        ))}
                        {presets.length === 0 && <p className="speech-muted">暂无保存的声音预设</p>}
                      </div>
                    ) : (
                      <div className="speech-catalog-grid">
                        {filteredCatalogVoices.map(item => {
                          const active = item.profile.id === draft.profileId && item.voice.id === draft.voiceId;
                          return (
                            <button
                              key={item.key}
                              type="button"
                              className="speech-catalog-item"
                              data-active={active || undefined}
                              onClick={() => { pickUnifiedVoice(item); setVoiceCatalogOpen(false); }}
                            >
                              <div className="speech-catalog-item-head">
                                <strong>{item.voice.name}</strong>
                                {item.voice.languages.includes('en') && <span>双语</span>}
                              </div>
                              <p>{item.voice.description || item.profile.name}</p>
                            </button>
                          );
                        })}
                        {filteredCatalogVoices.length === 0 && (
                          <p className="speech-muted">没有匹配的音色，换个关键词试试。</p>
                        )}
                      </div>
                    )}

                    <div className="speech-catalog-foot">
                      已汇总全部已启用语音能力，选中即自动切换对应模型。
                    </div>
                  </div>
                )}

                {/* 按需折叠的高级项：自定义标题、声音指令、预设管理 */}
                {paramsOpen && (
                  <div className="speech-advanced-params">
                    <div className="speech-advanced-grid">
                      <Field label="成品名称（选填）">
                        <input
                          aria-label="成品名称（选填）"
                          className="speech-input toolbar-fill"
                          placeholder="留空自动取正文开头"
                          value={draft.title}
                          onChange={event => setDraft(current => ({ ...current, title: event.target.value }))}
                        />
                      </Field>
                      <Field label="语音能力">
                        <select
                          aria-label="语音能力"
                          className="speech-input toolbar-fill"
                          value={draft.profileId}
                          onChange={event => changeProfile(event.target.value)}
                        >
                          <option value="">选择语音能力</option>
                          {!profile && draft.profileId && <option value={draft.profileId}>原语音能力已不可用</option>}
                          {capabilities.profiles.map(item => (
                            <option key={item.id} value={item.id}>
                              {item.name}{!item.available ? '（暂不可用）' : ''}
                            </option>
                          ))}
                        </select>
                      </Field>
                    </div>

                    {profile?.supportsInstructions && (
                      <Field label="声音指令（可选）">
                        <textarea
                          aria-label="声音指令（可选）"
                          rows={2}
                          className="speech-input toolbar-fill"
                          value={draft.instructions}
                          onChange={event => setDraft(current => ({ ...current, instructions: event.target.value }))}
                          placeholder={profile.protocol === 'doubao-tts' ? '留空时按文案自动调整语气' : '描述希望的朗读方式'}
                        />
                      </Field>
                    )}

                    <div className="speech-preset-settings">
                      {presets.length > 0 && (
                        <Field label="我的声音预设">
                          <select
                            aria-label="我的声音预设"
                            className="speech-input toolbar-fill"
                            value={presetId}
                            onChange={event => selectPreset(event.target.value)}
                          >
                            <option value="">自定义声音配置</option>
                            {presets.map(preset => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
                          </select>
                        </Field>
                      )}
                      {!showPresetEditor ? (
                        <Button variant="ghost" size="sm" disabled={!profile} onClick={() => setShowPresetEditor(true)}>
                          <Save size={13} aria-hidden />{selectedPreset ? '编辑声音预设' : '保存为预设'}
                        </Button>
                      ) : (
                        <div className="speech-preset-editor">
                          <input
                            aria-label="声音预设名称"
                            className="speech-input toolbar-fill"
                            value={presetName}
                            onChange={event => setPresetName(event.target.value)}
                            placeholder="预设名称"
                          />
                          <Button size="sm" disabled={savingPreset || !profile} onClick={() => void savePreset()}>
                            {savingPreset ? <MapSpinner size={13} /> : <Save size={13} />}
                            {selectedPreset ? '更新预设' : '保存预设'}
                          </Button>
                          {selectedPreset && <Button size="sm" onClick={() => selectPreset('')}>另存为</Button>}
                          <Button variant="ghost" size="sm" onClick={() => setShowPresetEditor(false)}>取消</Button>
                        </div>
                      )}
                      {presetError && <SpeechAlert>{presetError}</SpeechAlert>}
                    </div>
                  </div>
                )}

                {selectedVoice?.previewUrl && (
                  <audio controls preload="none" className="w-full" src={selectedVoice.previewUrl} aria-label="音色试听" />
                )}

                {profile && !profile.available && (
                  <SpeechAlert>{profile.unavailableReason || '此能力暂不可用，请联系管理员检查配置。'}</SpeechAlert>
                )}

                {staleProfile && profile && (
                  <div className="speech-version-warning">
                    <span>原声音配置已更新，需重新确认音色。</span>
                    <Button size="sm" onClick={() => changeProfile(profile.id)}>载入最新声音配置</Button>
                  </div>
                )}

                {/* 纯净正文输入区 */}
                <div className="speech-textarea-wrap">
                  <textarea
                    aria-label="需要朗读的文字"
                    value={draft.text}
                    onChange={event => setDraft(current => ({ ...current, text: event.target.value }))}
                    placeholder="输入或粘贴要朗读的文字，点击「生成语音」后同屏即可试听或下载…"
                  />
                </div>

                {/* 卡片底部同行：字数与预计时长 + 生成语音主按钮 */}
                <div className="speech-composer-footer">
                  <div className="speech-composer-meta">
                    <span className="speech-char-stat tabular-nums">
                      <Clock3 size={13} aria-hidden />
                      {characterCount} 字{estSeconds > 0 ? ` · 约 ${estSeconds} 秒` : ''}
                    </span>
                    {partCount > 1 && (
                      <span className="speech-meta-note">自动分 {partCount} 段</span>
                    )}
                    {quota && (
                      <span className="speech-meta-note" title={speechQuotaSummary(quota)}>
                        今日已用 {quota.used.toLocaleString()} 字 · 剩余 {quota.remaining.toLocaleString()} 字
                      </span>
                    )}
                    {overQuota && (
                      <span role="status" className="speech-warning">
                        还差 {(characterCount - quota.remaining).toLocaleString()} 字，可联系管理员扩容。
                      </span>
                    )}
                  </div>
                  {overQuota && !issue ? (
                    <Button disabled={refreshing} onClick={() => void refresh()}>
                      <RefreshCw size={15} />刷新额度
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      className="speech-generate-button"
                      disabled={submitting || !!issue}
                      onClick={() => void generate()}
                    >
                      {submitting ? <MapSpinner size={16} /> : <AudioLines size={16} />}
                      {submitting ? '正在生成…' : '生成语音'}
                    </Button>
                  )}
                </div>

                {issue && (!profile || (draft.text.trim() && profile.available && !staleProfile)) && (
                  <p className="speech-warning" role="status">{issue}</p>
                )}
              </div>
            )}
          </section>

          {/* 右侧无外框「生成结果」列：直接播放与一键下载 */}
          <aside className="speech-results" aria-label="生成结果">
            <div className="speech-results-head">
              <h2>
                <AudioLines size={15} aria-hidden />
                <span>生成结果</span>
                {matchingRuns.length > 0 && <span className="speech-results-count tabular-nums">{matchingRuns.length}</span>}
              </h2>
              <div className="speech-results-head-right">
                <span className="speech-results-hint">
                  <Download size={12} aria-hidden />一键直存本地
                </span>
                <Link className="speech-results-asset-link" aria-label="我的音频资产" to="/my-assets?tab=audio">
                  音频资产
                </Link>
                {visibleRuns.length > 0 && (
                  <button
                    type="button"
                    className="speech-results-filter-btn"
                    data-active={filtersOpen || Boolean(query || statusFilter) || undefined}
                    aria-label="筛选生成结果"
                    aria-expanded={filtersOpen}
                    onClick={() => setFiltersOpen(open => !open)}
                  >
                    <Search size={13} aria-hidden />
                  </button>
                )}
              </div>
            </div>

            {(filtersOpen || query || statusFilter) && (
              <div className="speech-results-filters">
                <SearchField
                  className="min-w-0 flex-1"
                  ariaLabel="搜索成品名称或朗读文字"
                  placeholder="搜索名称或原文"
                  value={query}
                  onChange={setQuery}
                />
                <select
                  className="toolbar-fill"
                  aria-label="任务状态"
                  value={statusFilter}
                  onChange={event => setStatusFilter(event.target.value)}
                >
                  <option value="">全部状态</option>
                  {Object.entries(RUN_STATUS).map(([key, value]) => (
                    <option key={key} value={key}>{value.label}</option>
                  ))}
                </select>
              </div>
            )}

            {focusedRunError && <SpeechAlert>{focusedRunError}</SpeechAlert>}

            <div className="speech-results-list">
              {matchingRuns.map(run => (
                <SpeechInlineRunCard
                  key={run.id}
                  run={run}
                  profiles={capabilities?.profiles || []}
                  focused={run.id === focusedRunId}
                  expanded={expandedRunId === run.id || run.id === focusedRunId}
                  onToggleExpand={() => setExpandedRunId(cur => cur === run.id ? '' : run.id)}
                  onRepeat={() => repeat(run)}
                />
              ))}
              {!matchingRuns.length && !historyError && !focusedRunError && (
                <div className="speech-results-empty">
                  <FileAudio size={22} aria-hidden />
                  <strong>{query || statusFilter ? '没有匹配的语音任务' : '还没有语音成品'}</strong>
                  <p>{query || statusFilter
                    ? '试试其他关键词或清除筛选。'
                    : '输入文字点「生成语音」，成品会直接出现在这里，点击即可试听或下载。'}</p>
                </div>
              )}
            </div>
          </aside>
        </div>
      )}
    </section>
  );
}

function SpeechRunStatus({ run }: { run: SpeechRun }) {
  const status = RUN_STATUS[run.status] ?? { label: run.stage || run.status, icon: Clock3, color: 'var(--text-muted)' };
  const active = isSpeechRunActive(run);
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!active) return;
    const update = () => setElapsed(Math.max(0, Math.floor((Date.now() - Date.parse(run.createdAt)) / 1000)));
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [active, run.createdAt]);
  const Icon = status.icon;
  return (
    <span className="speech-run-status" style={{ color: status.color }}>
      {active ? <MapSpinner size={12} /> : <Icon size={12} aria-hidden />}
      {status.label}{active ? ` · ${elapsed}s` : ''}
    </span>
  );
}

function SpeechRunMessage({ run }: { run: SpeechRun }) {
  return (
    <>
      {isSpeechRunActive(run) && run.stage && <p className="speech-run-message" role="status">{run.stage}</p>}
      {run.errorMessage && <p className="speech-run-message" role="status">{run.errorMessage}</p>}
      {run.status === 'unknown' && (
        <p className="speech-run-message">上游是否完成尚未确认，请联系管理员核查此任务，避免重复生成和计费。</p>
      )}
    </>
  );
}

function SpeechInlineRunCard({
  run,
  profiles,
  focused,
  expanded,
  onToggleExpand,
  onRepeat,
}: {
  run: SpeechRun;
  profiles: SpeechCapabilities['profiles'];
  focused: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  onRepeat: () => void;
}) {
  const owner = useAuthStore(({ user }) => user && user.userId === run.userId ? user.displayName || user.username : null);
  const billing = run.billingMode === 'per_call' ? '按次计费' : run.billingMode === 'per_million_tokens' ? '按百万 Token 计费' : null;
  const [metadata, setMetadata] = useState<{ sizeBytes?: number; duration?: number } | null>(null);
  const voice = profiles.find(profile => profile.id === run.profileId)?.voices.find(item => item.id === run.voiceId);
  const active = isSpeechRunActive(run);
  const durationLabel = metadata?.duration
    ? `${String(Math.floor(metadata.duration / 60)).padStart(2, '0')}:${String(Math.round(metadata.duration % 60)).padStart(2, '0')}`
    : null;

  const extraActions = (
    <>
      <button
        type="button"
        className="speech-run-action-btn"
        disabled={active || run.status === 'unknown'}
        onClick={onRepeat}
      >
        <RotateCcw size={12} aria-hidden />重填
      </button>
      <button
        type="button"
        className="speech-run-action-btn"
        aria-label="查看原文与详情"
        aria-expanded={expanded}
        onClick={onToggleExpand}
      >
        <ChevronDown size={13} aria-hidden className={expanded ? 'rotate-180' : undefined} />
      </button>
    </>
  );

  return (
    <article
      id={`speech-run-${run.id}`}
      className="speech-run-card"
      data-focused={focused || undefined}
      aria-current={focused ? 'true' : undefined}
    >
      <div className="speech-run-card-head">
        <strong className="speech-run-card-snippet">{run.title || run.text || '语音生成'}</strong>
        <div className="speech-run-card-right">
          {run.status !== 'completed' ? (
            <SpeechRunStatus run={run} />
          ) : (
            <span className="speech-run-card-meta">
              <Volume2 size={11} aria-hidden />
              <span>{voice?.name || run.voiceId}</span>
              <span>·</span>
              {durationLabel ? <span>{durationLabel}</span> : <RelativeTime value={run.createdAt} />}
            </span>
          )}
        </div>
      </div>

      <SpeechRunMessage run={run} />

      {run.status === 'completed' && run.audioUrl ? (
        <div className="speech-run-card-player">
          <AudioAssetPlayer
            url={run.audioUrl}
            title={run.title || '生成的语音'}
            variant="studio"
            actions={extraActions}
            onMetadata={setMetadata}
          />
        </div>
      ) : (
        <div className="speech-run-card-fallback-actions">{extraActions}</div>
      )}

      {expanded && (
        <div className="speech-run-card-details">
          <p className="speech-run-card-script">{run.text}</p>
          <dl className="speech-detail-metadata">
            {run.userId && <div><dt>使用者</dt><dd>{owner || run.userId}</dd></div>}
            {run.usageSourceName && <div><dt>使用来源</dt><dd>{run.usageSourceName}</dd></div>}
            {billing && <div><dt>计费模式</dt><dd>{billing}</dd></div>}
            {run.segments && run.segments.length > 1 && <div><dt>合成段数</dt><dd>{run.segments.length} 段</dd></div>}
            <div><dt>音色</dt><dd>{voice?.name || run.voiceId}</dd></div>
            {!!voice?.languages.length && <div><dt>语言</dt><dd>{voice.languages.join(' / ')}</dd></div>}
            {metadata && (
              <div>
                <dt>文件</dt>
                <dd>
                  {metadata.sizeBytes !== undefined ? `${(metadata.sizeBytes / 1024).toFixed(1)} KB` : ''}
                  {metadata.duration ? ` · ${metadata.duration.toFixed(1)} 秒` : ''}
                </dd>
              </div>
            )}
            {run.instructions && <div><dt>声音指令</dt><dd>{run.instructions}</dd></div>}
            {run.emotion && <div><dt>情绪</dt><dd>{run.emotion}</dd></div>}
            {run.actualModel && <div><dt>实际模型</dt><dd>{run.actualModel}{run.actualPlatformName ? ` · ${run.actualPlatformName}` : ''}</dd></div>}
            {run.profileRevision !== undefined && <div><dt>配置版本</dt><dd>{run.profileRevision}{run.environment ? ` · ${run.environment}` : ''}</dd></div>}
          </dl>
        </div>
      )}
    </article>
  );
}

function Field({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return <label className="speech-field"><span className="speech-field-label">{label}</span>{children}</label>;
}

function SpeechAlert({ children }: { children: React.ReactNode }) {
  return <div className="speech-alert" role="status"><AlertTriangle size={15} aria-hidden />{children}</div>;
}
