/**
 * 快速创作智能体：一份文档 + 一个模板 → 能播放的视频或能浏览的网页，并发布到网页托管。
 * - 生成在服务端排队执行，离开页面不取消；地址里的 ?run= 让用户回到同一个任务。
 * - 版式沿用网页生成工作台（WorkbenchLayout）：左栏一个对话 + 底部一个输入框；右栏是选模板、管理资料和预览。窄屏切成「对话 / 预览」。
 * - 与「视频创作智能体」的区别：那边用生成式视频模型出镜头，这里用文稿 + 配音 + 可复用的模板画面代码。
 */
import { createPortal } from 'react-dom';
import { PageHeader } from '@/components/design/PageHeader';
import { SegmentPills } from '@/components/design/SegmentPills';
import { MobileCreateSlot } from '@/components/mobile/createSlot';
import { lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ClipboardEvent, type ReactNode } from 'react';
import { creativeId } from '../cds-agent/projectCreation';
import { useAuthStore } from '@/stores/authStore';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowUp, BookOpen, Check, ChevronDown, ChevronLeft, CircleCheck, ExternalLink, FileText, Github, Globe, LayoutList, Paperclip, Plus, Video, X } from 'lucide-react';
import * as Popover from '@radix-ui/react-popover';
import { useIsDesktop, useIsMobile } from '@/hooks/useBreakpoint';
import { Composer, useComposerVoice } from './Composer';
import { lessonPatterns, lessonRequest, type LessonPattern } from './lessonPatterns';
import { LessonPatterns } from './LessonGallery';
import { toast } from '@/lib/toast';
import { TEAM_ID_PATTERN } from '@/lib/designArtifactLaunch';
import { Button } from '@/components/design/Button';
import { Badge } from '@/components/design/Badge';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { sameGitHubFile } from './githubSource';
import { KnowledgePicker } from './KnowledgePicker';
import { VideoShareCard } from './VideoShareCard';
import { VideoShelf } from '@/pages/video-library/VideoShelf';
import { ContinuedFilm, PauseActions, PauseCreation, PausedCreation } from './PauseCreation';
import { createHostedSiteEditRun } from '@/services/real/webPages';
import { activeSiteEditRunStorageKey } from '@/components/web-hosting/siteEditPreview';
import { WorkbenchLayout, WorkbenchPreview, type WorkbenchPane } from '@/components/web-hosting/workbench/WorkbenchParts';
import {
  addKnowledgeAttachment, approveQuickCreationTrial, createQuickCreationRun, estimateQuickCreation, getQuickCreationRun, listQuickCreationAssets, listQuickCreationTemplates, listQuickCreationWorks,
  addTextAttachment, getQuickCreationNarration, getQuickCreationPreferences, setQuickCreationPreferences, publishQuickCreationRun, replaceQuickCreationNarration, retryAttachmentRead, retryQuickCreationRun, uploadQuickCreationAttachment,
} from '@/services/real/quickCreation';
import { HandoffBar, HandoffStrip } from '@/components/emergence/Handoff';
import { clearEmergenceReturn, emergenceReturn } from '@/components/emergence/returnTo';
import { ReadAgain } from '@/components/emergence/ReadAgain';
import { useEmergenceHandoff } from '@/components/emergence/useHandoff';
import { AttachmentTray, MaterialsPanel, SentAttachments } from './AttachmentTray';
import { AgentTurn, UserTurn } from './Conversation';
import { BriefConversation, BriefPill } from './BriefChat';
import { useQuickCreationBrief } from './useQuickCreationBrief';
import { FailureCard, QueueCard, RunProgress } from './RunProgress';
import { ProgressPreview, VideoPlayer, WebPreview } from './ResultPanel';
import { AspectOptions, DurationOptions, durationShort, minutesLabel, TrialToggle } from './Duration';
import { BrowserExport, BrowserFilmPlayer } from './BrowserExport';
import { RunNoteComposer, RunNoteHistory } from './RunNotes';
import { FilmCoverSettings } from './FilmCoverSettings';
import { XiaoheSamples } from './XiaoheSamples';
import { defaultNarration, narrationIssue, NarrationSettings, refreshNarrationChoice } from './NarrationSettings';
import { readNarrationCommand, type NarrationCommand } from './narrationCommand';
import { StyleLibrary, StylePickerChip } from './StyleLibrary';
import { AssetLibrary } from './AssetLibrary';
import { WorksList } from './WorksList';
import { lessonEntries } from './lesson';
import { RecentWorks, Sheet, Starters, StyleInspiration } from './Landing';
import { formatClock, summarizeAttachments } from './format';
import type { AssetScope, DurationChoice, OutputKind, QcAspect, QcAsset, QcAttachment, QcBriefContext, QcBriefSession, QcEstimate, QcFailure, QcNarrationChoice, QcNarrationOptions, QcRun, QcTemplate, QcTemplateCategory, QcTemplateSource, QcWork } from './types';
import './quickCreation.css';

const OUTPUT_LABEL: Record<OutputKind, string> = { video: '视频', web: '网页' };
const GitHubPicker = lazy(() => import('./GitHubPicker'));
const SAMPLE_KB_ENTRY = 'sample-review-habits';
const RETRY_RUN_READ_ERRORS = new Set(['DISCONNECTED', 'NETWORK_ERROR', 'SERVER_ERROR', 'SERVER_UNAVAILABLE', 'TIMEOUT']);

function runBadge(run: QcRun) {
  if (run.continuation) return { label: '已有结果', variant: 'success' as const };
  if (run.pausing) return { label: '正在暂停', variant: 'subtle' as const };
  if (run.status === 'paused') return { label: '已暂停', variant: 'subtle' as const };
  if (run.status === 'queued') return { label: `排队中 · 第 ${run.queue?.position ?? '-'} 位`, variant: 'new' as const };
  if (run.status === 'running') return { label: '生成中', variant: 'new' as const };
  if (run.status === 'trial-ready') return { label: '试看待确认', variant: 'warning' as const };
  if (run.status === 'failed') return { label: '需要处理', variant: 'danger' as const };
  if (run.videoHome || run.publish.status === 'done') return { label: '已发布', variant: 'success' as const };
  if (run.publish.status === 'failed') return { label: '发布未完成', variant: 'warning' as const };
  return { label: '已生成', variant: 'subtle' as const };
}

export function QuickCreationAgentPage() {
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const splitView = useIsDesktop();
  const createSlot = useContext(MobileCreateSlot);
  const [params, setParams] = useSearchParams();
  const runId = params.get('run');
  const briefId = params.get('brief');
  const view = params.get('view');
  const filmComparison = params.get('filmComparison') ?? undefined;
  const projectSession = creativeId(params.get('projectSession'));
  const locationState = useLocation().state;
  const fromHosting = params.get('from') === 'web-pages';
  const fromVideos = params.get('from') === 'videos';
  const requestedTeam = params.get('destTeam');
  /* 从涌现的一条方向来：做什么、给谁看、依据哪几段都带着，放不放稿件都能开始 */
  const workId = runId ? null : params.get('emergenceWork');
  const lesson = params.get('webdev') === 'lesson' && !projectSession && !workId && !briefId
    && !fromHosting && !fromVideos && !filmComparison;
  const { handoff, error: handoffError, gone: handoffGone, loading: handoffLoading, retry: readHandoff } = useEmergenceHandoff(workId);
  const [revisingRunId, setRevisingRunId] = useState<string>();
  const destinationTeamId = fromHosting && requestedTeam && TEAM_ID_PATTERN.test(requestedTeam) ? requestedTeam : undefined;

  const [templates, setTemplates] = useState<QcTemplate[]>([]);
  const [categories, setCategories] = useState<QcTemplateCategory[]>([]);
  const [styleSource, setStyleSource] = useState<QcTemplateSource | undefined>();
  const [works, setWorks] = useState<QcWork[]>([]);
  const [worksTotal, setWorksTotal] = useState<number | null>(null);
  const [run, setRun] = useState<QcRun | null>(null);
  const originSession = run?.isOwner && run.id === runId ? creativeId(run.project?.sessionId ?? null) : undefined;
  const projectPath = '/cds-agent?sessionId=' + (originSession ?? projectSession);
  const [pausePending, setPausePending] = useState(false);
  const [recoverBusy, setRecoverBusy] = useState(false);
  const [recoverError, setRecoverError] = useState('');
  const [runError, setRunError] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);

  const [kind, setKind] = useState<OutputKind>((fromHosting || lesson) ? 'web' : 'video');
  const [templateId, setTemplateId] = useState<string>('');
  const pattern = lesson ? lessonPatterns.find(item => item.id === params.get('pattern')) : undefined;
  const setPattern = (item?: LessonPattern) => {
    const next = new URLSearchParams(params);
    if (item) next.set('pattern', item.id);
    else next.delete('pattern');
    setParams(next, { replace: true });
  };
  const [stylePicked, setStylePicked] = useState(false);
  const [duration, setDuration] = useState<DurationChoice>('auto');
  const [defaultAspect, setDefaultAspect] = useState<QcAspect>('landscape');
  const [aspectOverride, setAspectOverride] = useState<QcAspect>();
  const [savingAspect, setSavingAspect] = useState(false);
  const aspect = aspectOverride ?? defaultAspect;
  useEffect(() => {
    const controller = new AbortController();
    void getQuickCreationPreferences(controller.signal).then(result => {
      if (result.success && !controller.signal.aborted) setDefaultAspect(result.data.aspect);
    });
    return () => controller.abort();
  }, []);
  const selectAspect = async (next: QcAspect) => {
    const previous = aspect;
    setAspectOverride(next);
    setSavingAspect(true);
    try {
      const result = await setQuickCreationPreferences(next);
      if (!result.success) {
        setAspectOverride(previous);
        toast.error('画面方向未保存', result.error.message);
        return;
      }
      setDefaultAspect(result.data.aspect);
    } finally { setSavingAspect(false); }
  };
  const [estimate, setEstimate] = useState<QcEstimate | null>(null);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  const [estimateRetry, setEstimateRetry] = useState(0);
  const [browserFilm, setBrowserFilm] = useState(false);
  const [trialChoice, setTrialChoice] = useState<boolean | null>(null);
  const [approving, setApproving] = useState(false);
  const [trialApprovalError, setTrialApprovalError] = useState<{ runId: string; message: string; notRetained: boolean }>();
  const [narrationOptions, setNarrationOptions] = useState<QcNarrationOptions | null>();
  const [narrationLoadError, setNarrationLoadError] = useState('');
  const [narrationRetry, setNarrationRetry] = useState(0);
  const [narrationChoice, setNarrationChoice] = useState<QcNarrationChoice>();
  const [voiceEditChoice, setVoiceEditChoice] = useState<QcNarrationChoice>();
  const [changingNarration, setChangingNarration] = useState(false);
  const [narrationChangeError, setNarrationChangeError] = useState<string>();
  const [attachments, setAttachments] = useState<QcAttachment[]>([]);
  const [projectAttachment, setProjectAttachment] = useState<string>();
  const projectVideo = runId ? Boolean(originSession || projectSession)
    : Boolean(projectSession && projectAttachment && attachments.some(item => item.id === projectAttachment));
  const voiceScope = useRef(projectVideo);
  const [ask, setAsk] = useState('');
  // Consume once on this navigation only. Refreshing a URL must never resubmit a manuscript.
  useEffect(() => {
    const script = locationState?.projectScript;
    if (!projectSession || !script || runId || briefId || view || workId) return;
    if (script.id === projectSession && script.user === useAuthStore.getState().user?.userId
      && script.attachment?.id && script.attachment.status === 'ready') {
      setProjectAttachment(script.attachment.id);
      setAttachments([script.attachment]);
      setKind('video');
    }
    setParams(params, { replace: true, state: null });
  }, [locationState, projectSession, params, setParams, runId, briefId, view, workId]);
  const [plusOpen, setPlusOpen] = useState(false);
  /* 「+」菜单里要开弹窗的选项，等菜单真正卸载后再开：菜单的 Esc 监听还在时，刚打开的弹窗按 Esc 关不掉 */
  const afterPlusClose = useRef<(() => void) | null>(null);
  const [styleSheetOpen, setStyleSheetOpen] = useState(false);
  const recentWorks = useRef<HTMLElement>(null);
  const [recentTab, setRecentTab] = useState<'mine' | 'team'>('mine');
  const speech = useComposerVoice(ask, setAsk);
  const [submitting, setSubmitting] = useState(false);
  const [adding, setAdding] = useState(false);
  const addingFiles = useRef(false);
  const failedUploads = useRef(new Map<string, File>());
  const userId = useAuthStore(s => s.user?.userId);
  const [githubTrigger, setGitHubTrigger] = useState<HTMLButtonElement | null>(null);
  const pickedOutput = useRef(false);
  const [knowledgeTrigger, setKnowledgeTrigger] = useState<HTMLButtonElement | null>(null);
  const plusTrigger = useRef<HTMLButtonElement>(null);
  /* 右栏此刻显示什么：资料面板（发送前管理 / 发送后回看）优先，否则按任务状态显示模板、过程或成品 */
  const [panel, setPanel] = useState<{ mode: 'manage' | 'review'; id?: string } | null>(null);
  const [pane, setPane] = useState<WorkbenchPane>('chat');
  /* 右栏「选择与资产」：select 是选风格（新建）或看本次（任务中），assets 是回看已生成的产物 */
  const [rightTab, setRightTab] = useState<'select' | 'assets'>('select');
  const [assetScope, setAssetScope] = useState<AssetScope>('mine');
  const [assets, setAssets] = useState<QcAsset[]>([]);
  const [assetsLoading, setAssetsLoading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const askRef = useRef<HTMLTextAreaElement>(null);
  const landingComposer = useRef<HTMLDivElement>(null);
  const revealComposer = (focus: boolean) => {
    // 选材和模板都会改变输入区高度。等布局更新后展示整个输入区，手机上避免弹出键盘。
    requestAnimationFrame(() => {
      const composer = landingComposer.current;
      if (!composer) return;
      composer.scrollIntoView?.({ block: isMobile ? 'end' : 'nearest' });
      if (focus && !isMobile) askRef.current?.focus({ preventScroll: true });
    });
  };
  const focusChatOnOpen = useRef(false);
  const restoreBrief = useCallback((value: QcBriefSession) => {
    setKind(value.kind);
    setDuration(value.durationChoice ?? 'auto');
    setTemplateId(value.styleId);
    setStylePicked(value.brief.fields.find(field => field.key === 'style')?.source === 'pick');
    setAttachments(value.attachments);
    if (value.draft && !value.busy) setAsk(current => current || value.draft || '');
  }, []);
  const briefFlow = useQuickCreationBrief(briefId, restoreBrief);
  const { session: brief, pending: pendingBrief, restoring: restoringBrief, syncing: syncingBrief, sync: syncBrief, error: briefError } = briefFlow;
  useEffect(() => {
    void listQuickCreationTemplates().then(res => { if (res.success) { setTemplates(res.data.items); setCategories(res.data.categories); setStyleSource(res.data.source); setBrowserFilm(res.data.browserFilm === true); } });
  }, []);
  useEffect(() => {
    if (!browserFilm) return;
    const controller = new AbortController();
    setNarrationLoadError('');
    setNarrationOptions(undefined);
    if (voiceScope.current !== projectVideo) {
      voiceScope.current = projectVideo;
      setNarrationChoice(undefined);
      setVoiceEditChoice(undefined);
    }
    void getQuickCreationNarration(controller.signal, projectVideo).then(result => {
      if (controller.signal.aborted) return;
      if (!result.success) { setNarrationLoadError(narrationIssue(result.error) || '暂时没能读取配音选项，请在视频设置里重新加载音色。'); return; }
      const options = result.data.options;
      setNarrationOptions(options);
      setNarrationChoice(current => options ? current ?? defaultNarration(options) : undefined);
    }).catch(() => { if (!controller.signal.aborted) setNarrationLoadError('读取配音选项时连接中断，请在视频设置里重新加载音色。'); });
    return () => controller.abort();
  }, [browserFilm, narrationRetry, projectVideo]);
  useEffect(() => { setVoiceEditChoice(undefined); setNarrationChangeError(undefined); }, [runId]);
  const [worksAttempt, setWorksAttempt] = useState(0);
  const [worksFailed, setWorksFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setWorksFailed(false);
    void listQuickCreationWorks().then(res => {
      if (!active) return;
      if (res.success) {
        setWorks(res.data.items);
        setWorksTotal(res.data.total ?? res.data.items.length);
      } else setWorksFailed(true);
    }).catch(() => { if (active) setWorksFailed(true); });
    return () => { active = false; };
  }, [worksAttempt, runId, view]);
  const worksFeedback = worksFailed ? (
    <div className="flex items-center justify-center gap-2 py-6 text-sm text-token-secondary" role="status">
      暂时无法读取作品
      <Button variant="secondary" size="sm" onClick={() => setWorksAttempt(n => n + 1)}>重试</Button>
    </div>
  ) : worksTotal == null ? (
    <div className="flex items-center justify-center gap-2 py-6 text-sm text-token-secondary" role="status">
      <MapSpinner size={14} />正在读取作品
    </div>
  ) : null;
  /* 产物在打开「产物」页签或切换范围时读取 */
  useEffect(() => {
    if (rightTab !== 'assets') return;
    let stop = false;
    setAssetsLoading(true);
    void listQuickCreationAssets(assetScope).then(res => {
      if (stop) return;
      setAssetsLoading(false);
      if (res.success) setAssets(res.data.items); else toast.error('产物没有读到', res.error?.message || '请稍后重试');
    });
    return () => { stop = true; };
  }, [rightTab, assetScope]);

  /* 风格与产出相互独立：同一个风格既能出视频也能出网页；默认选「视觉笔记」 */
  const DEFAULT_STYLE = 'sketchnote';
  const suggestedStyle = lesson && !stylePicked ? pattern?.styleId : undefined;
  const template = templates.find(t => t.id === (run?.templateId ?? suggestedStyle ?? templateId)) ?? templates.find(t => t.id === DEFAULT_STYLE) ?? templates[0];
  useEffect(() => {
    if (!templateId && templates.length) setTemplateId((templates.find(t => t.id === DEFAULT_STYLE) ?? templates[0]).id);
  }, [templates, templateId]);

  /* 首次进入与自动恢复都按地址里的任务编号读取。 */
  useEffect(() => {
    setPausePending(false); setRecoverBusy(false); setRecoverError('');
    setRun(null); setRunError(null); setReconnecting(false); setPanel(null); setRightTab('select');
    if (!runId) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const load = async () => {
      const res = await getQuickCreationRun(runId, controller.signal);
      if (controller.signal.aborted) return;
      if (res.success) {
        setReconnecting(false);
        setRun(res.data);
      } else if (RETRY_RUN_READ_ERRORS.has(res.error.code)) {
        setReconnecting(true);
        timer = window.setTimeout(load, 4000);
      } else {
        setReconnecting(false);
        setRunError(res.error.message || '没有找到这个任务');
      }
    };
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [runId]);

  /* 读失败时保留上次进度，自动回查同一个任务。 */
  const isLive = !!run && run.id === runId && (run.status === 'queued' || run.status === 'running' || run.publish.status === 'publishing');
  useEffect(() => {
    if (!isLive || !runId) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      const res = await getQuickCreationRun(runId, controller.signal);
      if (controller.signal.aborted) return;
      setReconnecting(!res.success);
      if (res.success) setRun(res.data);
      timer = window.setTimeout(poll, res.success ? 1000 : 4000);
    };
    timer = window.setTimeout(poll, 1000);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [isLive, runId]);

  const showPage = (target: Record<string, string>, replace = false) => {
    const query = new URLSearchParams(target);
    if (projectSession) query.set('projectSession', projectSession);
    if (lesson && !target.emergenceWork && !target.brief) query.set('webdev', 'lesson');
    if (fromHosting) query.set('from', 'web-pages');
    if (fromVideos) query.set('from', 'videos');
    if (destinationTeamId) query.set('destTeam', destinationTeamId);
    setParams(query, { replace });
  };
  const openRun = (id: string) => showPage({ run: id });
  const approveTrial = async (item: QcRun) => {
    setApproving(true);
    setTrialApprovalError(undefined);
    const result = await approveQuickCreationTrial(item.id).finally(() => setApproving(false));
    if (result.success) openRun(result.data.id);
    else setTrialApprovalError({ runId: item.id, message: result.error?.message ?? '试看仍可播放，可以重试续做',
      notRetained: result.error?.code === 'FILM_CHECKPOINT_NOT_RETAINED' });
  };
  /* 已经在做或做过的，回到那一支；还没开始的，把写好的要求放进输入框 */
  const prefilled = useRef<string>();
  useEffect(() => {
    if (!handoff || revisingRunId) return;
    if (handoff.work.runId) { showPage({ run: handoff.work.runId }, true); return; }
    if (prefilled.current === handoff.work.id) return;
    prefilled.current = handoff.work.id;
    setKind('video'); setAsk(handoff.request); setAttachments([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在交接内容读到的时候放一次，之后用户改的不覆盖
  }, [handoff, revisingRunId]);
  const reviseRun = (item: QcRun) => {
    setRevisingRunId(item.emergenceWorkId ? item.id : undefined);
    showPage(item.emergenceWorkId ? { emergenceWork: item.emergenceWorkId } : {}); setKind(item.kind); setTemplateId(item.templateId); setStylePicked(true);
    setAspectOverride(item.aspect ?? 'landscape');
    setDuration(item.durationChoice ?? 'auto'); setTrialChoice(item.status === 'trial-ready' ? true : null); setAsk(item.briefUserRequests ?? item.ask);
    setAttachments(item.attachments.filter(a => !item.carriedAttachmentIds?.includes(a.id))); setPane('chat'); setPanel(null); setRightTab('select');
    const choice = item.narration;
    setNarrationChoice(narrationOptions
      ? choice ? refreshNarrationChoice(narrationOptions, choice) : defaultNarration(narrationOptions)
      : undefined);
  };
  const changeRunNarration = async (item: QcRun, choice: QcNarrationChoice) => {
    setChangingNarration(true);
    setNarrationChangeError(undefined);
    const result = await replaceQuickCreationNarration(item.id, narrationOptions ? refreshNarrationChoice(narrationOptions, choice) : choice, item.status === 'trial-ready')
      .catch(() => undefined).finally(() => setChangingNarration(false));
    if (result?.success) {
      setRun(current => current?.id === item.id ? result.data : current);
      // 相同设置也可能用于重试或刷新字幕，以服务端实际保存的配音版本为准。
      if (item.narrationRevision && result.data.narrationRevision === item.narrationRevision) {
        const message = '影片已在使用这组配音设置。';
        toast.info('配音未变', message);
        return { message };
      }
      setVoiceEditChoice(undefined);
      toast.success('已换配音', '原画面已保留，字幕已对齐');
      return { applied: true, message: `${result.data.voice ? `当前配音为「${result.data.voice}」。` : '配音已更新。'}原画面已保留，字幕已对齐。` };
    }
    const message = result?.error?.message || '这次配音没有换成功，原影片仍可播放。';
    setNarrationChangeError(message);
    return { applied: false, message };
  };
  const applyNarrationCommand = async (item: QcRun, command: NarrationCommand) => {
    if (item.status !== 'trial-ready' && item.status !== 'done') {
      return { message: '视频还在生成。试看或成片就绪后，可以在这里换配音。' };
    }
    if (!item.bundleUrl) return { message: '这条视频暂时无法单独换配音，原影片仍可播放。' };
    if (approving || changingNarration) return { message: '当前操作还在处理，请完成后再换配音。' };
    if (command.kind === 'message') return { message: command.text };
    if (command.kind === 'choose' && narrationOptions) {
      setNarrationChangeError(undefined);
      setVoiceEditChoice(item.narration ?? defaultNarration(narrationOptions));
      return { message: '请在上方选一个音色，再点「只换配音」。' };
    }
    return command.kind === 'apply' ? changeRunNarration(item, command.choice)
      : { message: '当前没有可用的音色。' };
  };
  const startNew = () => {
    speech.cancel();
    failedUploads.current.clear();
    showPage({});
    pickedOutput.current = false;
    setKind((fromHosting || lesson) ? 'web' : 'video');
    setAspectOverride(undefined);
    setDuration('auto');
    setTrialChoice(null);
    setAsk('');
    setAttachments([]);
    setPanel(null);
    setPane('chat');
    setRecentTab('mine');
    if (narrationOptions) setNarrationChoice(defaultNarration(narrationOptions));
  };

  /* ---------- 附件 ---------- */
  const uploadFileRow = async (id: string, file: File) => {
    const res = await uploadQuickCreationAttachment(file);
    if (res.success) {
      failedUploads.current.delete(id);
      setPanel(current => current?.mode === 'manage' && current.id === id ? { ...current, id: res.data.id } : current);
    }
    setAttachments(list => list.map(item => item.id !== id ? item : res.success ? res.data : {
      ...item, status: 'failed', progress: undefined, error: res.error?.message || '这次没有上传成功，请重试',
    }));
  };
  const addFiles = async (files: File[]) => {
    if (!files.length || adding || addingFiles.current || restoringBrief || submitting) return;
    const rows: QcAttachment[] = files.map(file => ({
      id: `upload-${crypto.randomUUID()}`, name: file.name, kind: /\.(png|jpe?g|webp)$/i.test(file.name) ? 'image' : 'doc',
      meta: `${(file.size / 1024).toLocaleString('zh-CN', { maximumFractionDigits: 1 })} KB`, status: 'reading',
    }));
    addingFiles.current = true;
    setAdding(true);
    setAttachments(list => [...list, ...rows]);
    rows.forEach((row, index) => failedUploads.current.set(row.id, files[index]));
    try {
      for (const [index, row] of rows.entries()) {
        if (failedUploads.current.has(row.id)) await uploadFileRow(row.id, files[index]);
      }
    } finally {
      addingFiles.current = false;
      setAdding(false);
    }
  };
  const removeAttachment = (id: string) => {
    failedUploads.current.delete(id);
    setAttachments(list => list.filter(item => item.id !== id));
  };
  const addSample = async () => {
    if (adding || addingFiles.current || submitting) return;
    setAdding(true);
    try {
      const res = await addKnowledgeAttachment(SAMPLE_KB_ENTRY);
      if (res.success) setAttachments(list => [...list.filter(a => a.id !== res.data.id), res.data]);
      else toast.error('没有添加示例稿件', res.error?.message || '请稍后重试');
    } finally { setAdding(false); }
  };
  const allowGitHub = !!userId && !lesson && !runId && !run && !view && !workId && !projectSession && !briefId && !brief
    && !revisingRunId && !fromHosting && !fromVideos && !filmComparison;
  const githubLink = params.get('source') === 'github';
  const openGitHub = (event?: React.MouseEvent<HTMLButtonElement>) => {
    if (allowGitHub && !adding && !addingFiles.current && !restoringBrief && !submitting) {
      setGitHubTrigger(event?.currentTarget ?? plusTrigger.current);
    }
  };
  const closeGitHub = () => {
    setGitHubTrigger(null);
    if (githubLink) {
      const next = new URLSearchParams(params);
      next.delete('source');
      next.delete('intent');
      setParams(next, { replace: true });
    }
  };
  const openKnowledge = (event?: React.MouseEvent<HTMLButtonElement>) => {
    if (!adding && !addingFiles.current && !restoringBrief && !submitting) {
      // 从加号菜单进入时菜单项已经卸载，返回仍在输入区的加号按钮。
      setKnowledgeTrigger(event?.currentTarget ?? plusTrigger.current);
    }
  };
  const retryRead = async (id: string) => {
    setAttachments(list => list.map(a => (a.id === id ? { ...a, status: 'reading', progress: 0, error: undefined } : a)));
    const file = failedUploads.current.get(id);
    if (file) { await uploadFileRow(id, file); return; }
    const res = await retryAttachmentRead(id);
    /* 重试本身失败时退回「读取失败」并写明原因，不能停在读取中 */
    setAttachments(list => list.map(a => (a.id !== id ? a : res.success ? res.data
      : { ...a, status: 'failed', progress: undefined, error: `${res.error?.message || '这次重试也没有成功'}，可以稍后再试或换一个文件` })));
  };
  /* 粘贴的长正文（一次增加 300 字以上）转成一份稿件附件，输入框只留给「要求」 */
  const PASTE_AS_DOC = 300;
  const onAskPaste = async (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = event.clipboardData.getData('text/plain');
    if (pasted.length < PASTE_AS_DOC || adding || addingFiles.current) return;
    event.preventDefault();
    setAdding(true);
    const res = await addTextAttachment({ text: pasted });
    setAdding(false);
    if (res.success) { setAttachments(list => [...list, res.data]); toast.info('已作为稿件附件', `粘贴的 ${pasted.length.toLocaleString('zh-CN')} 字已放进附件，输入框留给要求`); }
    else { setAsk(value => value ? value + '\n' + pasted : pasted); toast.error('没能转成附件', `${res.error?.message || '请稍后重试'}，正文暂时留在输入框里`); }
  };
  const sum = summarizeAttachments(attachments);
  const lessonSources = lesson ? lessonEntries(attachments) : null;
  const hasText = !!handoff || attachments.some(a => a.status === 'ready' && a.kind !== 'image');
  const attachmentBlockReason = adding || sum.reading ? '还有附件在读取，读完即可生成' : null;
  const blockReason = attachmentBlockReason ?? (!hasText ? '放进稿件才能生成，或者直接说想做什么' : null);
  const draftTitle = attachments.find(a => a.status === 'ready' && a.kind !== 'image')?.name.replace(/\.(md|markdown|txt)$/i, '') ?? (template ? `未命名 · ${template.name}` : '未命名');
  const briefContext = useMemo<QcBriefContext>(() => ({
    revision: brief?.revision ?? 0, kind, templateId: template?.id ?? '', stylePicked,
    attachmentIds: attachments.filter(a => a.status === 'ready').map(a => a.id),
    duration: kind === 'video' ? duration : undefined,
  }), [brief?.revision, kind, template?.id, stylePicked, attachments, duration]);
  const briefMatches = !!brief && brief.kind === kind && brief.styleId === template?.id
    && (kind !== 'video' || (brief.durationChoice ?? 'auto') === duration)
    && brief.attachments.map(a => a.id).join(',') === briefContext.attachmentIds.join(',');
  const estimateKey = briefContext.attachmentIds.join(',');
  useEffect(() => {
    const controller = new AbortController();
    setEstimate(null);
    setEstimateError(null);
    if (runId || kind !== 'video') return;
    void estimateQuickCreation(estimateKey ? estimateKey.split(',') : [], duration, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (result.success) setEstimate(result.data);
      else setEstimateError(result.error?.message ?? '暂时无法估算');
    });
    return () => controller.abort();
  }, [duration, estimateKey, estimateRetry, kind, runId]);
  const latestMaterials = useRef({ ids: '', blocked: false });
  latestMaterials.current = { ids: briefContext.attachmentIds.join(','), blocked: attachmentBlockReason !== null };
  const syncAttempt = useRef('');
  useEffect(() => {
    if (!brief || briefMatches || pendingBrief || restoringBrief || syncingBrief || !briefContext.templateId) return;
    const key = JSON.stringify([brief.id, briefContext]);
    if (key === syncAttempt.current) return;
    syncAttempt.current = key;
    void syncBrief(briefContext);
  }, [brief, briefContext, briefMatches, pendingBrief, restoringBrief, syncingBrief, syncBrief]);

  const checkingProjectVoice = projectVideo && browserFilm && kind === 'video' && narrationOptions === undefined;
  const originalAudio = projectVideo && browserFilm && kind === 'video' && narrationOptions === null;
  const submitLock = useRef(false);
  const submit = async (fromBrief?: QcBriefSession, mode: 'confirm' | 'skip' = 'skip', extraAsk = ask) => {
    if (lesson && (!lessonSources || fromBrief)) return;
    if (submitLock.current || checkingProjectVoice || (!fromBrief && (blockReason || pendingBrief || restoringBrief)) || !template
      || (fromBrief && !fromBrief.brief.ready)) return;
    if (fromBrief && (latestMaterials.current.blocked || fromBrief.attachments.map(item => item.id).join(',') !== latestMaterials.current.ids)) {
      toast.info('请先确认资料', '检查读取状态和数量，再按当前简报生成');
      return;
    }
    if (browserFilm && !filmComparison && (fromBrief?.kind ?? kind) === 'video' && narrationOptions === undefined) {
      toast.info(narrationLoadError ? '配音尚未就绪' : '正在读取配音选项',
        narrationLoadError || '请稍候再生成视频。');
      return;
    }
    speech.cancel();
    submitLock.current = true;
    setSubmitting(true);
    const output = lesson ? 'web' : fromBrief?.kind ?? kind;
    const res = await createQuickCreationRun({
      ...(lessonSources ? { lessonEntries: lessonSources } : {}),
      kind: output, templateId: fromBrief?.styleId ?? template.id, ask: lessonSources ? lessonRequest(extraAsk, pattern) : extraAsk.trim(),
      attachmentIds: fromBrief?.attachments.map(a => a.id) ?? briefContext.attachmentIds, title: fromBrief?.brief.title ?? draftTitle,
      destinationTeamId: output === 'web' ? destinationTeamId : undefined,
      duration: output === 'video' ? (fromBrief ? fromBrief.durationChoice ?? 'auto' : duration) : undefined,
      aspect: output === 'video' && browserFilm ? aspect : undefined,
      trial: browserFilm && output === 'video' ? (filmComparison ? false : trialChoice ?? undefined) : undefined,
      narration: browserFilm && output === 'video' && !filmComparison ? narrationChoice : undefined,
      ...(handoff && !fromBrief ? { title: handoff.work.title, emergenceWorkId: handoff.work.id, reviseRunId: revisingRunId } : {}),
      ...(fromBrief ? { briefId: fromBrief.id, briefRevision: fromBrief.revision, briefMode: mode } : {}),
    }, filmComparison).finally(() => { submitLock.current = false; setSubmitting(false); });
    if (!res.success) {
      toast.error('没有提交成功', `稿件仍在输入框里。${res.error?.message || '请稍后重试。'}`);
      return;
    }
    openRun(res.data.id);
  };
  const loadingBrief = restoringBrief || (!!briefId && !brief && !pendingBrief && !briefError);
  const briefNeedsSync = !!brief && !briefMatches;
  const updatingBrief = syncingBrief || (briefNeedsSync && !!template && !briefError);
  const briefBusy = !!pendingBrief || loadingBrief || updatingBrief || !!attachmentBlockReason || submitting;
  const briefDisabled = briefBusy || briefNeedsSync || !!briefError;
  const briefReady = !!brief?.brief.ready && !briefDisabled;
  let quickBlockReason: string | null = null;
  if (submitting) quickBlockReason = '正在提交生成任务，请稍候';
  else if (pendingBrief) quickBlockReason = pendingBrief.mode === 'script'
    ? '正在编写分镜，完成后可以确认并生成' : '正在整理创作简报，回复完成后可继续';
  else if (loadingBrief) quickBlockReason = '正在恢复创作简报，请稍候';
  else if (attachmentBlockReason) quickBlockReason = attachmentBlockReason;
  else if (lesson && !lessonSources) quickBlockReason = '请从知识库选择 1 至 3 篇教材';
  else if (updatingBrief) quickBlockReason = '正在同步资料和设置，请稍候';
  else if (briefError) quickBlockReason = briefError;
  else if (checkingProjectVoice) quickBlockReason = narrationLoadError || '正在核对项目可用音色';
  else if (browserFilm && kind === 'video' && !filmComparison && narrationLoadError) quickBlockReason = narrationLoadError;
  else if (!template) quickBlockReason = '正在加载风格，请稍候';
  else if (brief && !brief.brief.ready) quickBlockReason = `请补充${brief.brief.missing.join('、') || '创作要求'}，然后发送`;
  else if (!brief && !hasText) quickBlockReason = '写下想做什么，或添加一份稿件';

  const acceptBrief = (value: QcBriefSession) => {
    setKind(value.kind);
    setDuration(value.durationChoice ?? 'auto');
    setTemplateId(value.styleId);
    setStylePicked(value.brief.fields.find(field => field.key === 'style')?.source === 'pick');
  };
  const requestScript = async (value: QcBriefSession) => {
    const result = await briefFlow.send({
      id: value.id, turnId: crypto.randomUUID().replaceAll('-', ''), mode: 'script', text: '',
      context: { ...briefContext, kind: value.kind, templateId: value.styleId, revision: value.revision,
        stylePicked: value.brief.fields.find(field => field.key === 'style')?.source === 'pick',
        attachmentIds: value.attachments.map(a => a.id) },
    });
    if (result) acceptBrief(result.session);
  };
  const continueBrief = async (result: { session: QcBriefSession; start: boolean } | null) => {
    if (!result) return;
    acceptBrief(result.session);
    if (!result.start) return;
    if (result.session.kind === 'video') {
      if (result.session.script.length === 0) await requestScript(result.session);
    } else {
      await submit(result.session, 'skip', '');
    }
  };
  const sendToBrief = async (value: string) => {
    const text = value.trim();
    if (!text || !template || briefBusy || briefNeedsSync || submitLock.current) return;
    speech.cancel();
    const id = briefId ?? crypto.randomUUID().replaceAll('-', '');
    if (!briefId) {
      focusChatOnOpen.current = !isMobile;
      showPage({ brief: id }, true);
    }
    if (ask.trim() === text) setAsk('');
    await continueBrief(await briefFlow.send({ id, turnId: crypto.randomUUID().replaceAll('-', ''), mode: 'message', text, context: briefContext }));
  };
  const selectStyle = (id: string) => { setStylePicked(true); setTemplateId(id); setPanel(null); };
  const retryBrief = () => {
    if (briefNeedsSync && briefContext.templateId) {
      void syncBrief(briefContext);
      return;
    }
    void briefFlow.recover().then(continueBrief);
  };
  const hasScript = !!brief?.script.length;
  const trialWillRun = browserFilm && !filmComparison && (trialChoice ?? estimate?.trialDefault ?? false);
  const submitLabel = lesson ? '生成交互课' : !brief ? '生成' : kind === 'web' ? '生成网页' : !hasScript ? '生成分镜' : trialWillRun ? '先做试看' : '生成视频';
  const quickSubmit = () => {
    if (quickBlockReason) return;
    if (brief?.kind === 'video' && !hasScript) void requestScript(brief);
    else void submit(brief ?? undefined, hasScript ? 'confirm' : 'skip');
  };

  /* ---------- 任务动作 ---------- */
  const onRecover = async (action: QcFailure['actions'][number]) => {
    if (!run) return;
    const res = await retryQuickCreationRun(run.id, { action, unitIndex: run.failure?.unitIndex });
    if (res.success) { setRun(res.data); showPage({ run: res.data.id }, true); }
    else toast.error('没有重新开始', res.error?.message || '请稍后再试');
  };
  const publishStoredRun = useCallback(async (item: QcRun) => {
    setRun(current => current?.id === item.id
      ? { ...current, publish: { ...current.publish, status: 'publishing', error: undefined } } : current);
    const res = await publishQuickCreationRun(item.id);
    setRun(current => current?.id !== item.id ? current
      : res.success ? res.data
      : { ...current, publish: { status: 'failed', error: res.error?.message || '网页托管这次没有响应' } });
  }, []);
  const backfilledHostingRun = useRef<string>();
  useEffect(() => {
    // 新任务的保存由后台排队。先前已完成的代码视频在作者回看时补存。
    if (!run || run.id !== runId || run.kind !== 'video' || run.status !== 'done'
      || !run.bundleUrl || run.isOwner === false || run.publish.status !== 'none'
      || backfilledHostingRun.current === run.id) return;
    backfilledHostingRun.current = run.id;
    void publishStoredRun(run);
  }, [run, runId, publishStoredRun]);

  const chatting = Boolean(briefId || brief || pendingBrief);
  useEffect(() => {
    if (!chatting || !focusChatOnOpen.current || !askRef.current) return;
    focusChatOnOpen.current = false;
    askRef.current.focus({ preventScroll: true });
  }, [chatting]);
  const badge = run && view !== 'works' ? runBadge(run) : null;
  const inCreationProject = Boolean(runId || view === 'works' || chatting);
  const backToEmergence = emergenceReturn(handoff?.work.id ?? workId ?? (runId ? run?.emergenceWorkId : null));
  const title = view === 'works' ? '我的作品' : run?.title ?? (runId || chatting || attachments.length ? draftTitle : lesson ? '交互课' : '快速创作');
  const backLabel = backToEmergence ? '回到涌现' : inCreationProject ? '返回快速创作首页'
    : lesson ? '返回快速创作' : projectSession ? '回到项目对话'
    : fromHosting ? '返回网页托管' : fromVideos ? '返回视频库' : '返回百宝箱';
  const goBack = () => {
    if (backToEmergence) { clearEmergenceReturn(); navigate(backToEmergence); return; }
    if (inCreationProject) startNew();
    else if (lesson) setParams({});
    else if (projectSession) navigate(projectPath);
    else navigate(fromHosting ? '/web-pages' : fromVideos ? '/videos' : '/ai-toolbox');
  };
  const newAction = createSlot
    ? createPortal(<button type="button" className="mobile-create-trigger" aria-label="新建" onClick={startNew}>
        <span><Plus size={21} aria-hidden /></span>
      </button>, createSlot)
    : <Button variant={view === 'works' ? 'primary' : 'secondary'} size="sm" onClick={startNew}>
        <Plus size={15} aria-hidden />新建
      </Button>;
  const header = (
    <div className="qc-page-head shrink-0 px-2 md:px-4 md:pb-2">
      <PageHeader title={title} onBack={goBack} backLabel={backLabel}
        meta={view === 'works' ? null : run && !runError && !splitView ? (
          <SegmentPills<WorkbenchPane> ariaLabel="创作视图" semantics="tabs" value={pane} onChange={setPane}
            options={[{ value: 'chat', label: '对话' }, { value: 'preview', label: '预览' }]} />
        ) : badge && <Badge variant={badge.variant}>{badge.label}</Badge>}
        actions={<>
          {(originSession || projectSession) && <Button variant="secondary" size="sm" onClick={() =>
            navigate(run?.isOwner ? projectPath + '&creation=' + encodeURIComponent(run.id) : projectPath)}>
            {originSession ? '查看项目作品' : run?.isOwner ? '带回项目' : '回到项目'}
          </Button>}
          {view !== 'works' && (
            <Button variant="ghost" size="sm" className="min-w-11" data-qc="works-link"
              onClick={() => {
                if (!recentWorks.current) { showPage({ view: 'works' }); return; }
                setRecentTab('mine');
                recentWorks.current.scrollIntoView({ block: 'start' });
              }} aria-label="我的作品">
              <LayoutList size={16} aria-hidden /><span className={runId ? 'hidden sm:inline' : ''}>我的作品</span>
            </Button>
          )}
          {inCreationProject && newAction}
        </>} />
    </div>
  );

  if (view === 'works') {
    return (
      <div className="qc-scope flex h-full min-h-0 flex-col" data-qc-ready="works">
        {header}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <WorksList feedback={worksFeedback} works={works} total={worksTotal} templates={templates} onOpen={openRun} />
        </div>
      </div>
    );
  }

  const openManage = () => { setPanel({ mode: 'manage' }); };
  const openMaterial = (id: string) => { setPanel({ mode: 'manage', id }); };
  const openReview = (id?: string) => { setPanel({ mode: 'review', id }); setPane('preview'); };

  const chatFeed = (
    <BriefConversation session={brief} pending={pendingBrief} templates={templates} disabled={briefDisabled}
      ready={briefReady || !!brief?.script.length}
      onSend={text => void sendToBrief(text)} onPick={selectStyle} targetDuration={estimate?.targetSec}
      trialControl={browserFilm && kind === 'video' ? <TrialToggle on={trialChoice ?? estimate?.trialDefault ?? false} estimate={estimate} onChange={setTrialChoice} /> : null}
      trialOn={trialWillRun}
      onGenerate={mode => { if (brief && !briefDisabled) void submit(brief, mode); }} />
  );

  const showSend = !lesson && !!ask.trim() && (!hasText || chatting);
  const showComposerStatus = !!briefId || !!brief || briefBusy || !!briefError || attachments.length > 0;
  const composerStatus = quickBlockReason ?? (lesson ? '可以生成交互课' : hasScript ? '分镜已就绪，可以确认并继续'
    : briefReady ? `可以${submitLabel}` : `可以生成${OUTPUT_LABEL[kind]}`);
  const outputSwitch = (
    <SegmentPills<OutputKind> ariaLabel="选择产出" value={kind} onChange={next => { pickedOutput.current = true; setKind(next); }}
        options={[{ value: 'video', label: '视频', title: '能播放的成片：配音、字幕与画面' }, { value: 'web', label: '网页', title: '能浏览的网页：桌面与手机都能读' }]} />
  );
  /* 「做成什么」按钮：产出、时长、先试看都收在这里，输入框上只露一个词 */
  const durationLabel = durationShort(duration, estimate);
  const outputChip = (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" data-qc="output-chip" data-output={kind} data-duration={kind === 'video' ? String(duration) : undefined} data-aspect={kind === 'video' ? aspect : undefined}
          aria-label={`做成${OUTPUT_LABEL[kind]}${kind === 'video' ? `，${durationLabel}` : ''}，点此更换`}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-[13px] text-token-primary hover-bg-soft max-md:h-11 max-md:px-1">
          {kind === 'video' ? <Video size={15} className="text-token-muted" aria-hidden /> : <Globe size={15} className="text-token-muted" aria-hidden />}
          {OUTPUT_LABEL[kind]}{kind === 'video' && <span className="text-token-muted">{durationLabel.replace(/^约 /, '')}{aspect === 'portrait' && <span> · 竖屏</span>}</span>}
          <ChevronDown size={13} className="text-token-muted" aria-hidden />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content side="top" align="start" sideOffset={8} collisionPadding={12} data-qc="output-popover" aria-label="做成什么"
          className="qc-menu-surface max-h-[var(--radix-popover-content-available-height)] overflow-y-auto z-[110] w-[360px] max-w-[calc(100vw-24px)] rounded-2xl border border-[var(--border-default)] p-4 shadow-lg">
          <div className="text-[12.5px] text-token-muted">做成什么</div>
          <div className="mt-2">{handoff ? <span className="text-[13px] text-token-primary">视频</span> : outputSwitch}</div>
          {kind === 'video' ? (
            <>
              <div className="mt-4 text-[12.5px] text-token-muted">多长</div>
              <div className="mt-2"><DurationOptions compact value={duration} estimate={estimate} onChange={setDuration} /></div>
              {browserFilm && <div className="mt-4 space-y-1.5">
                <div className="text-[12.5px] text-token-muted">画面方向</div>
                <AspectOptions value={aspect} onChange={next => void selectAspect(next)} disabled={savingAspect} />
                {!savingAspect && <p className="m-0 text-[11.5px] text-token-muted">之后新建默认{defaultAspect === 'portrait' ? '竖屏' : '横屏'}</p>}
              </div>}
              {browserFilm && narrationOptions && narrationChoice && <div className="mt-4">
                <NarrationSettings projectVideo={projectVideo} options={narrationOptions} value={narrationChoice} onChange={setNarrationChoice} disabled={submitting}
                  previewText={brief?.script.map(step => step.narration).join('\n').trim() || ask} />
              </div>}
              {browserFilm && narrationOptions === undefined && (narrationLoadError
                ? <div role="alert" className="mt-3 flex items-center gap-2 text-xs text-token-secondary">
                  {narrationLoadError}<Button type="button" size="sm" variant="ghost"
                    onClick={() => setNarrationRetry(n => n + 1)}>重新加载音色</Button>
                </div>
                : <p role="status" className="mt-3 text-xs text-token-muted">正在读取配音选项</p>)}
              {browserFilm && narrationOptions === null && (projectVideo
                ? <p className="mt-3 text-xs text-token-muted">当前项目暂时无法替换音色，成片将保留原音轨。</p>
                : <XiaoheSamples />)}
              {browserFilm && <div className="mt-2"><TrialToggle on={trialChoice ?? estimate?.trialDefault ?? false} estimate={estimate} onChange={setTrialChoice} /></div>}
              {estimateError && <div className="mt-2 flex items-center gap-2 text-[12px] text-token-muted" role="status">
                {estimateError}<button type="button" className="underline" onClick={() => setEstimateRetry(n => n + 1)}>重新估算</button>
              </div>}
            </>
          ) : (
            <div className="mt-3 text-[13px] leading-5 text-token-secondary">
              桌面和手机都能浏览的网页
              {!projectSession && !fromHosting && !fromVideos && !filmComparison && !chatting && !handoff
                && (!attachments.length || lessonEntries(attachments)) && (
                <button type="button" className="mt-2 flex min-h-11 w-full items-center gap-2 rounded-lg bg-[var(--bg-input)] px-3 text-token-primary hover-bg-soft"
                  disabled={submitting || adding} onClick={() => { setKind('web'); showPage({ webdev: 'lesson' }); }}>
                  <BookOpen size={16} aria-hidden />用知识库教材做交互课
                  <ChevronLeft size={14} className="ml-auto rotate-180" aria-hidden />
                </button>
              )}
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
  const placeholder = lesson ? '希望谁学会什么？比如，让新同事能独立处理一次故障'
    : hasScript ? '想改哪一幕？比如，把开头换成一个提问'
    : briefReady ? '还想调整什么？也可以直接生成'
    : brief && brief.brief.missing.length ? `说说${brief.brief.missing.join('、')}`
    : hasText ? '补充要求，或按 Enter 先聊聊'
    : '想做什么？输入想法，或添加一份稿件';
  const composer = (
    <Composer id="qc-ask" inputRef={askRef} label="发给快速创作" value={ask} onChange={setAsk}
      placeholder={placeholder} compact={chatting} voice={speech} disabled={submitting}
      onPaste={lesson ? undefined : e => void onAskPaste(e)}
      onEnter={direct => {
        if (direct || handoff || lesson) quickSubmit();
        else void sendToBrief(ask);
      }}
      shortcut={handoff || lesson ? `Enter ${submitLabel}，Shift + Enter 换行` : `Enter 发给快速创作，Shift + Enter 换行，Ctrl / ⌘ + Enter ${submitLabel}`}
      context={(showComposerStatus || (lesson && pattern)) && (
        <div className="qc-composer-context" data-qc="composer-status">
          {lesson && pattern && (
            <button type="button" className="qc-brief-pill" aria-label={`移除${pattern.title}模板`}
              onClick={() => setPattern(undefined)}>{pattern.title}<X size={13} aria-hidden /></button>
          )}
          {brief && briefMatches && !briefBusy && !briefError && <BriefPill session={brief} ready={briefReady} />}
          <div id="qc-composer-status" role="status" className="inline-flex min-w-0 items-center gap-1.5">
            {briefBusy && <MapSpinner size={14} />}
            {lesson && !attachments.length ? '选好教材，就能使用这个模板' : composerStatus}
            {originalAudio && !quickBlockReason && ' · 保留原音轨'}
          </div>
          {briefError && !briefBusy && <Button size="sm" variant="secondary" onClick={retryBrief}>重试</Button>}
        </div>
      )}
      attachments={<AttachmentTray items={attachments} managing={panel?.mode === 'manage'} onRemove={removeAttachment} onManage={openManage} onOpen={openMaterial} />}
      tools={(
        <>
          <input ref={fileInput} type="file" accept=".md,.markdown,.txt,.png,.jpg,.jpeg,.webp" multiple hidden data-qc="file-input"
            onChange={e => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              void addFiles(files);
            }} />
          {lesson ? (
            <Button type="button" size="sm" variant="secondary" className="qc-pick-lesson toolbar-fill" onClick={openKnowledge}>
              <BookOpen size={15} aria-hidden />选教材
            </Button>
          ) : <Popover.Root open={plusOpen} onOpenChange={setPlusOpen}>
            <Popover.Trigger asChild>
              <button ref={plusTrigger} type="button" aria-label="放进稿件" disabled={adding || submitting} title="放进稿件" data-qc="composer-plus" className="qc-icon-btn"><Plus size={19} /></button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content side="top" align="start" sideOffset={6} collisionPadding={12} data-qc="plus-menu"
                onCloseAutoFocus={e => {
                  const next = afterPlusClose.current;
                  afterPlusClose.current = null;
                  if (next) { e.preventDefault(); next(); }
                }}
                className="qc-menu-surface z-[110] flex w-60 flex-col rounded-xl border border-[var(--border-default)] p-1 shadow-lg">
                {[
                  { qc: 'plus-upload', icon: Paperclip, label: '上传稿件或图片', on: () => fileInput.current?.click() },
                  { qc: 'plus-knowledge', icon: BookOpen, label: '从知识库选择', on: openKnowledge, afterClose: true },
                  ...(allowGitHub ? [{ qc: 'plus-github', icon: Github, label: '从 GitHub 开始', on: openGitHub, afterClose: true }] : []),
                  { qc: 'plus-sample', icon: FileText, label: '用示例稿件试一下', on: () => void addSample() },
                ].map(o => (
                  <button key={o.qc} type="button" data-qc={o.qc} className="flex h-11 items-center gap-2.5 rounded-lg px-2.5 text-left text-[14px] text-token-primary hover-bg-soft md:h-10"
                    onClick={() => {
                      // 文件选择框只能在点击当下打开，其余等菜单收起
                      if (o.afterClose) afterPlusClose.current = o.on; else o.on();
                      setPlusOpen(false);
                    }}><o.icon size={16} className="text-token-secondary" aria-hidden />{o.label}</button>
                ))}
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>}
          {!lesson && outputChip}
          <StylePickerChip templates={templates} categories={categories} selected={template} onSelect={selectStyle}
            onBrowse={() => setStyleSheetOpen(true)} />
        </>
      )}
      action={showSend ? (
        <button className="qc-face qc-face-send relative inline-flex items-center justify-center" type="button"
          aria-label="发给快速创作" title="发给快速创作" data-qc="brief-send" disabled={briefBusy || briefNeedsSync || !template}
          onClick={() => void sendToBrief(ask)}>{pendingBrief ? <MapSpinner size={15} /> : <ArrowUp size={19} strokeWidth={2.4} aria-hidden />}</button>
      ) : (
        <Button variant="primary" size="sm" className="qc-face qc-face-primary relative shrink-0 px-3"
          disabled={!!quickBlockReason} onClick={quickSubmit} data-qc="submit"
          data-block-reason={quickBlockReason ?? undefined} title={quickBlockReason ?? `${submitLabel}（Ctrl / ⌘ + Enter）`}
          aria-describedby={showComposerStatus ? 'qc-composer-status' : undefined}>
          {submitting ? <MapSpinner size={15} /> : <ArrowUp size={16} aria-hidden />}{submitLabel}
        </Button>
      )} />
  );

  /* 从涌现来的：先看清带来了什么，再挑风格开始。不要求放稿件 */
  const handoffBody = (
    <div className="h-full overflow-y-auto" data-qc="handoff">
      <div className="mx-auto flex w-full max-w-[780px] flex-col gap-5 px-4 pb-24 pt-8 max-md:pt-4">
        {handoffLoading ? <div role="status" className="flex items-center gap-2 text-[13px] text-token-muted"><MapSpinner size={14} />正在读取从涌现带来的内容…</div>
          : handoffError && !handoffGone ? <ReadAgain text={handoffError} onRetry={readHandoff} /> : handoffError ? <p role="alert" className="m-0 text-[13px] text-token-secondary">{handoffError}</p>
            : handoff && <HandoffStrip handoff={handoff} />}
        {composer}
        <StyleInspiration templates={templates} selectedId={template?.id} onSelect={selectStyle} onBrowseAll={() => setStyleSheetOpen(true)} />
      </div>
    </div>
  );
  const landingBody = (
    <div className="qc-landing h-full overflow-y-auto" data-qc="landing">
      <div className="mx-auto w-full max-w-[792px] px-3 pb-8 pt-[clamp(2rem,8vh,5.5rem)] max-md:pt-4 md:px-4">
        <h2 className="m-0 text-center text-[28px] font-semibold leading-tight tracking-tight text-token-primary max-md:text-[21px]">{lesson ? '把知识库教材做成交互课' : '把一份文档，变成视频或网页'}</h2>
        {lesson && <p className="mt-2 text-center text-[14px] leading-relaxed text-token-secondary">
          选 1 至 3 篇教材，套用模板或自己设计练习。
        </p>}
        <div ref={landingComposer} className="mt-6 scroll-my-2 max-md:mt-4">{composer}</div>
        {lesson && <LessonPatterns current={pattern} onPick={item => {
          setPattern(item);
          revealComposer(true);
        }} />}
        {!lesson && <Starters onSample={() => void addSample()} onKnowledge={openKnowledge} onGitHub={allowGitHub ? openGitHub : undefined} onSay={t => void sendToBrief(t)} showSay={!attachments.length && !!template} />}
        {fromHosting && <div className="mt-3 text-center">
          <Button variant="ghost" size="sm" onClick={() => navigate('/web-pages?legacyCreate=1')}>照着一个网页来做</Button>
        </div>}
        <StyleInspiration templates={templates} selectedId={template?.id} onSelect={selectStyle} onBrowseAll={() => setStyleSheetOpen(true)} />
        {!lesson && browserFilm && <div className="mt-12"><VideoShelf scope="team" compact /></div>}
        <RecentWorks feedback={worksFeedback} sectionRef={recentWorks} tab={recentTab} onTabChange={setRecentTab} works={works} total={worksTotal} templates={templates} onOpenWork={openRun} onAllWorks={() => showPage({ view: 'works' })} currentStyleId={template?.id}
          onUseStyle={a => { selectStyle(a.templateId); toast.info(`已换成「${templates.find(t => t.id === a.templateId)?.name ?? ''}」风格`, '放进你自己的稿件就能用这个风格生成'); }}
          onOpenAsset={a => openRun(a.runId)}
          onOpenHosting={a => navigate(`/web-pages?focusSite=${encodeURIComponent(a.siteId ?? '')}`)} />
      </div>
    </div>
  );
  const chatBody = (
    <div className="flex h-full min-h-0 flex-col" data-qc="chat">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[780px] flex-col gap-6 px-4 py-8">{chatFeed}</div>
      </div>
      <div className="mx-auto w-full max-w-[780px] shrink-0 px-4 pb-4 pt-2">{composer}</div>
    </div>
  );
  /* 新建时的两个浮层：风格库（全部 99 种）与资料管理 */
  const composeSheets = (
    <>
      <Sheet open={styleSheetOpen} onOpenChange={setStyleSheetOpen} title={`风格库 · ${templates.length} 种`} qc="style-sheet" wide>
        {template && <StyleLibrary templates={templates} categories={categories} source={styleSource} selected={template} onSelect={selectStyle} kind={kind} />}
      </Sheet>
      <Sheet open={!run && panel?.mode === 'manage'} onOpenChange={v => { if (!v) setPanel(null); }} title={`资料 · ${sum.total} 份`} qc="materials-sheet" wide>
        <MaterialsPanel mode="manage" items={attachments} activeId={panel?.id} onSelect={id => setPanel({ mode: 'manage', id })}
          onRemove={removeAttachment} onRetry={id => void retryRead(id)} onClearFailed={() => {
            attachments.filter(item => item.status === 'failed').forEach(item => failedUploads.current.delete(item.id));
            setAttachments(list => list.filter(item => item.status !== 'failed'));
          }} />
      </Sheet>
    </>
  );

  /* ---------- 左栏 · 任务：你的那一条 + 助手这一轮 ---------- */
  const runTemplate = templates.find(t => t.id === run?.templateId);
  const approvalIssue = trialApprovalError?.runId === run?.id ? trialApprovalError : undefined;
  const agentStatus = run?.status === 'failed' && !run.continuation ? '需要你处理'
    : run?.status === 'trial-ready' ? (approvalIssue?.notRetained ? '试看可播放' : '等你确认试看') : null;
  const narrationEditor = run && voiceEditChoice && narrationOptions ? (
    <div className="max-w-sm space-y-2 rounded-lg bg-[var(--bg-input)] p-3">
      <NarrationSettings projectVideo={projectVideo} options={narrationOptions} value={voiceEditChoice} onChange={setVoiceEditChoice} disabled={changingNarration} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={changingNarration || approving} onClick={() => void changeRunNarration(run, voiceEditChoice)}>只换配音</Button>
        <Button size="sm" variant="secondary" disabled={changingNarration} onClick={() => { setVoiceEditChoice(undefined); setNarrationChangeError(undefined); }}>取消</Button>
      </div>
      {changingNarration && <p role="status" className="flex items-center gap-2 text-xs"><MapSpinner size={14} />正在换配音和对齐字幕</p>}
      {narrationChangeError && <p role="alert" className="text-xs">{narrationChangeError}</p>}
    </div>
  ) : null;
  const runVoiceChoice = run?.narration ?? (narrationOptions ? defaultNarration(narrationOptions) : undefined);
  const recovery = run?.status === 'paused' && !run.continuation ? {
    run, busy: recoverBusy, error: recoverError, onRefresh: async () => {
      setRecoverBusy(true);
      try {
        const result = await getQuickCreationRun(run.id);
        if (result.success) setRun(current => current?.id === run.id ? result.data : current);
        setRecoverError(result.success && !result.data.pause?.progressUnknown ? '' : '暂时查不到进度，请稍后再试。');
      } catch {
        setRecoverError('暂时查不到进度，请稍后再试。');
      } finally { setRecoverBusy(false); }
    },
  } : null;
  const runConversation = run && (
    <>
      <UserTurn meta={<>{run.kind === 'video' ? <Video size={12} aria-hidden /> : <Globe size={12} aria-hidden />}{OUTPUT_LABEL[run.kind]}{run.targetDurationSec ? ` · 约 ${minutesLabel(run.targetDurationSec)}` : ''} · {runTemplate?.name}{run.aspect === 'portrait' ? ' · 竖屏' : ''}{run.revision ? ` · 第 ${run.revision.number} 版` : ''}</>}>
        {(run.briefUserRequests || run.ask) && (
          <details className="group px-1 text-[13px] text-token-primary" data-qc="brief-run-requests">
            <summary className="cursor-pointer py-0.5">创作要求</summary>
            <div className="mt-1 hidden max-h-32 space-y-2 overflow-y-auto overscroll-contain whitespace-pre-wrap break-words leading-5 group-open:block">
              {run.briefUserRequests && run.briefUserRequests !== run.ask && <p className="m-0">{run.briefUserRequests}</p>}
              {run.ask && <p className="m-0">{run.ask}</p>}
            </div>
          </details>
        )}
        {run.lessonSources?.map(source => (
          <a key={source.entryId} className="flex items-center gap-1.5 px-1 text-xs text-token-secondary underline"
            target="_blank" rel="noopener noreferrer"
            href={`/document-store?store=${encodeURIComponent(source.storeId)}&entry=${encodeURIComponent(source.entryId)}`}>
            <BookOpen size={14} aria-hidden />查看知识库原文 · {source.title}
          </a>
        ))}
        {run.source && <div className="px-1 text-xs text-token-secondary">来自{run.source.kind === 'site' ? '网页托管' : '知识库'} · {run.source.title}</div>}
        {run.revision && <p className="m-0 whitespace-pre-wrap break-words px-1 text-[13px]" data-qc="revision-request">{run.revision.text}</p>}
        {run.attachments.length
          ? <SentAttachments items={run.attachments} onOpenAll={() => openReview()} onOpen={id => openReview(id)} />
          : run.contentSource === 'chat' ? <p className="px-1 text-[13px] text-token-secondary">没有稿件，内容来自和快速创作的对话</p> : null}
      </UserTurn>
      <RunNoteHistory run={run} />
      <AgentTurn status={agentStatus}>
        {run.revision && <p className="m-0 text-xs text-token-secondary">
          这版只做{run.revision.scene === 1 ? '片头' : `第 ${run.revision.scene - 1} 幕`}的修改。
          <button type="button" className="ml-1 underline" onClick={() => showPage({ run: run.revision!.parentRunId })}>查看原成片</button>
        </p>}
        {run.status === 'queued' && !run.pausing && <QueueCard run={run} />}
        {run.continuation ? (
          <ContinuedFilm result={run.continuation} onOpen={openRun} onRevise={() => reviseRun(run)} />
        ) : recovery ? (
          <PausedCreation key={`paused-${run.id}`} {...recovery} mobileActions={isMobile} />
        ) : run.status !== 'queued' && !run.pausing && <RunProgress run={run} />}
        <PauseCreation key={run.id} run={run} onPending={setPausePending} />
        {!run.continuation && run.status === 'failed' && run.failure && <FailureCard failure={run.failure} onAction={a => void onRecover(a)} />}
        {run.status === 'trial-ready' && run.trial && (
          <section className="qc-rise space-y-2" data-qc="trial-ready">
            <div className="text-[20px] font-semibold tracking-tight text-token-primary">试看好了</div>
            <div className="text-[13px] text-token-secondary">片头和第 1 幕{run.trial.seconds ? `，约 ${Math.round(run.trial.seconds)} 秒` : ''}</div>
            {!approvalIssue?.notRetained && <p className="m-0 text-xs text-token-secondary">先{splitView ? '在右侧' : '点「预览」'}看画面和配音，确认后再继续生成。</p>}
            {run.trial.restScenes > 0 && <p className="m-0 text-xs text-token-secondary" data-qc="trial-remaining">
              剩下 {run.trial.restScenes} 幕{run.trial.remainingWorkMinutes
                ? `预计制作 ${run.trial.remainingWorkMinutes.join('–')} 分钟` : ''}，确认前不占排队名额。
            </p>}
            <div className="flex flex-wrap gap-2">
              {!approvalIssue?.notRetained && <Button size="sm" variant="primary" className="max-md:min-h-11" data-qc="trial-approve" disabled={approving || changingNarration}
                onClick={() => void approveTrial(run)}>{approvalIssue ? '重试续做' : '满意，继续做完'}</Button>}
              {run.bundleUrl && narrationOptions && !voiceEditChoice && <Button size="sm" variant="secondary" className="max-md:min-h-11" disabled={approving}
                onClick={() => setVoiceEditChoice(run.narration ?? defaultNarration(narrationOptions))}>换配音</Button>}
              <Button size="sm" variant="ghost" className="max-md:min-h-11" data-qc="trial-revise" disabled={approving || changingNarration} onClick={() => reviseRun(run)}>
                {approvalIssue?.notRetained ? (run.attachments.some(item => item.status === 'ready') ? '回去用原稿重新开始' : '回去添加原稿') : '不满意，回去改'}
              </Button>
            </div>
            {approvalIssue && <p role="alert" className="m-0 text-xs text-token-secondary">{approvalIssue.message}</p>}
            {narrationEditor}
          </section>
        )}
        {(run.narrationError || (run.status === 'done' && run.isOwner !== false && run.bundleUrl && runVoiceChoice)) && (
          <section className="space-y-2 text-xs text-token-secondary">
            {run.narrationError && <p role="status">{run.narrationError}{/原配音|原音轨/.test(run.narrationError) ? '' : ' 当前可播放原配音。'}</p>}
            {run.status === 'done' && run.isOwner !== false && run.bundleUrl && runVoiceChoice && !voiceEditChoice && <>
              <div className="flex flex-wrap gap-2">
                {run.narrationError && (!projectVideo || narrationOptions) && <Button size="sm" disabled={changingNarration}
                  onClick={() => void changeRunNarration(run, runVoiceChoice)}>重试配音</Button>}
                {narrationOptions && <Button size="sm" variant="secondary" disabled={changingNarration}
                  onClick={() => { setNarrationChangeError(undefined); setVoiceEditChoice(runVoiceChoice); }}>换音色</Button>}
              </div>
              {changingNarration && <p role="status">正在重试配音和对齐字幕</p>}
              {narrationChangeError && <p role="alert">{narrationChangeError}</p>}
            </>}
            {run.status === 'done' && narrationEditor}
          </section>
        )}
        {run.trial?.status === 'approved' && run.status !== 'done' && <p className="m-0 text-xs" data-qc="trial-approved">试看已确认，接着做剩下的 {run.trial.restScenes} 幕。</p>}
        {run.status === 'done' && (
          <section className="qc-rise" data-qc="done-card">
            <div className="flex items-start">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[20px] font-semibold tracking-tight text-token-primary"><CircleCheck size={19} className="shrink-0 text-[color:var(--accent-fg-success)]" aria-hidden />{run.kind === 'video' ? '成片好了' : '网页好了'}</div>
                <div className="mt-0.5 text-[12.5px] leading-5 text-token-secondary">
                  {run.kind === 'video' ? [
                    run.durationSec ? `实际 ${formatClock(run.durationSec)}` : null,
                    run.targetDurationSec ? `目标 ${formatClock(run.targetDurationSec)}` : null,
                    run.sceneCount ? `${run.sceneCount} 幕` : null,
                    run.aspect === 'portrait' ? '竖屏 1080×1920' : null,
                    splitView ? '在右侧播放' : '点「预览」播放',
                  ].filter(Boolean).join(' · ') : splitView ? '在右侧预览网页' : '点「预览」查看网页'}
                </div>
              </div>
            </div>
            {run.isOwner !== false && <div className="mt-3.5">
              {run.publish.status === 'none' && !run.bundleUrl && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <Button variant={run.bundleUrl ? 'ghost' : 'primary'} className="max-md:min-h-11" onClick={() => void publishStoredRun(run)} data-qc="publish"><Globe size={14} />发布到网页托管</Button>
                  <span className="text-[12px] text-token-muted">{run.bundleUrl
                    ? `发布的是能播放的网页${run.bundleBytes ? `（约 ${Math.max(1, Math.round(run.bundleBytes / (1024 * 1024)))} MB）` : ''}，不传视频文件`
                    : '发布后得到可分享的链接'}</span>
                </div>
              )}
              {(run.publish.status === 'publishing' || (run.bundleUrl && run.publish.status === 'none')) && <div className="flex h-9 items-center gap-2 text-[12.5px] text-token-secondary"><MapSpinner size={13} />正在保存到网页托管…</div>}
              {run.publish.status === 'unavailable' && (
                <p className="text-[13px] leading-5 text-token-secondary" data-qc="hosting-unavailable">
                  原托管页已不可用。你仍可在这里播放和导出影片。
                </p>
              )}
              {run.publish.status === 'failed' && (
                <div className="rounded-lg border p-3" style={{ borderColor: 'var(--semantic-danger-border)', background: 'var(--semantic-danger-soft)' }} role="alert" data-qc="publish-failed">
                  <div className="text-[13px] font-medium" style={{ color: 'var(--accent-fg-error)' }}>网页托管未保存</div>
                  <div className="mt-0.5 text-[12px] leading-5 text-token-secondary">{run.publish.error}。{run.kind === 'video' ? '成片' : '网页'}已保存在作品里，仍可预览。可以单独重试保存。</div>
                  <Button size="sm" variant="primary" className="mt-2.5 max-md:min-h-11" data-qc="publish-retry" onClick={() => void publishStoredRun(run)}>重试保存</Button>
                </div>
              )}
              {run.publish.status === 'done' && run.kind === 'video' && run.publish.siteId && (
                <VideoShareCard key={run.publish.siteId} site={{ id: run.publish.siteId, title: run.title }} />
              )}
              {run.publish.status === 'done' && run.kind === 'web' && (
                <div className="rounded-lg bg-[var(--semantic-success-soft)] p-3" data-qc="published">
                  <div className="flex items-center gap-2 text-[13px] font-medium text-token-primary">
                    <Check size={15} className="shrink-0 text-[color:var(--accent-fg-success)]" aria-hidden />已保存到网页托管
                  </div>
                  <div className="mt-0.5 truncate pl-[23px] text-[12px] text-token-secondary">{run.publish.siteTitle}</div>
                  <Button size="sm" variant="secondary" className="ml-[23px] mt-2.5 max-md:min-h-11" data-qc="open-hosting" onClick={() => navigate(`/web-pages?focusSite=${encodeURIComponent(run.publish.siteId ?? '')}`)}>
                    <ExternalLink size={13} />在网页托管中查看
                  </Button>
                </div>
              )}
            </div>}
            {run.isOwner !== false && <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button size="sm" variant="secondary" data-qc="edit-new-version" onClick={() => reviseRun(run)}>编辑新版本</Button>
              <span className="text-xs text-token-muted">原成品会保留</span>
              {run.videoHome && <Button size="sm" variant="ghost" onClick={() => navigate('/showcase?type=video')}>在作品广场查看</Button>}
            </div>}
            {run.linkedSource && <p className="mt-2 text-xs text-token-secondary">
              {run.publish.status === 'unavailable' ? '来源' : '已关联'}{run.linkedSource.kind === 'site' ? '网页' : '知识库文档'}
              <button type="button" className="ml-1 underline" onClick={() => navigate(run.linkedSource!.href)}>{run.linkedSource.title}</button>
            </p>}
            {run.cover && run.publish.siteId && run.isOwner !== false && <FilmCoverSettings key={run.id} run={run}
              onSaved={updated => setRun(current => current?.id === updated.id ? updated : current)} />}
            {run.bundleUrl && run.isOwner !== false && <BrowserExport run={run} />}
          </section>
        )}
      </AgentTurn>
    </>
  );
  const runFooter = run?.isOwner !== false && run && !run.continuation && (
    <>
      {recovery && isMobile && <div className="mb-2"><PauseActions key={run.id} {...recovery} /></div>}
      <RunNoteComposer key={run.id} run={pausePending && (run.status === 'running' || run.status === 'queued') ? { ...run, pausing: true } : run}
        onBusy={setRecoverBusy} onActionError={setRecoverError} onChangeNarration={text => {
        if (run.kind !== 'video' || run.status === 'failed' || run.status === 'paused') return;
        const command = readNarrationCommand(text, narrationOptions, run.narration);
        if (command) return applyNarrationCommand(run, command);
      }} onSaved={updated => {
        setRun(current => current?.id === run.id ? updated : current);
        if (updated.id !== run.id) showPage({ run: updated.id }, true);
      }} onOpenWebEdit={async (instruction, requestId) => {
        const siteId = run.publish.siteId;
        if (!siteId) return '网页仍在保存，请稍后再试。';
        const result = await createHostedSiteEditRun(siteId, instruction, [], { requestId });
        if (!result.success) return result.error.message || '暂时无法开始修改，请重试。';
        try { sessionStorage.setItem(activeSiteEditRunStorageKey(siteId), result.data.runId); }
        catch { /* The workbench also discovers the current run from the server. */ }
        navigate(`/web-pages?focusSite=${encodeURIComponent(siteId)}`, { state: { quickCreationEditSite: siteId } });
      }} />
    </>
  );

  /* ---------- 右栏 ---------- */
  let previewTitle = '风格库';
  let previewNote = `${categories.length} 类 · ${templates.length} 种风格，按画面像什么分类；当前做${OUTPUT_LABEL[kind]}`;
  let nextHint = '选好风格后，放进稿件，点「生成」；也可以在输入框的风格按钮里就地换。';
  let toolbar: ReactNode = null;
  let actions: ReactNode = null;
  let body: ReactNode = null;
  const showingCodeFilm = run?.kind === 'video' && !!run.bundleUrl && (run.status === 'trial-ready' || run.status === 'done');
  const controlsBelow = showingCodeFilm && Boolean(run.project || run.captionsBurnedIn || run.captions?.length);

  if (runError) {
    previewTitle = '没有找到任务'; previewNote = runError; nextHint = '';
    body = <div className="flex h-full items-center justify-center p-6 text-center text-[13px] text-token-secondary">{runError}。可以从「我的作品」重新进入，或新建一个。</div>;
  } else if (panel?.mode === 'review' && run) {
    previewTitle = `原稿 · ${run.attachments.filter(a => a.status === 'ready').length} 份资料`;
    previewNote = '提交时交给生成的资料，只读';
    nextHint = '';
    actions = <Button size="sm" variant="secondary" className="max-md:min-h-11" data-qc="review-back" onClick={() => setPanel(null)}>回到预览</Button>;
    body = <MaterialsPanel mode="review" items={run.attachments} activeId={panel.id} onSelect={id => setPanel({ mode: 'review', id })} />;
  } else if (rightTab === 'assets') {
    previewTitle = '产物';
    previewNote = `${assetScope === 'mine' ? '我' : '团队'}生成过的视频与网页，可回看、打开原任务或把风格带回输入框`;
    nextHint = '';
    body = <AssetLibrary assets={assets} loading={assetsLoading} scope={assetScope} onScopeChange={setAssetScope} templates={templates} currentStyleId={run ? undefined : template?.id}
      onOpen={a => openRun(a.runId)}
      onUseStyle={a => {
        const name = templates.find(t => t.id === a.templateId)?.name ?? '';
        setTemplateId(a.templateId); setRightTab('select');
        if (run) { showPage({}); setPane('chat'); }
        toast.info(`已换成「${name}」风格`, run ? '放进稿件后即可用这个风格生成' : '输入框里的风格已同步');
      }}
      onOpenHosting={a => navigate(`/web-pages?focusSite=${encodeURIComponent(a.siteId ?? '')}`)} />;
  } else if (run?.continuation) {
    previewTitle = '原稿';
    previewNote = '本次提交的资料与要求';
    nextHint = '';
    body = run.attachments.some(a => a.status === 'ready')
      ? <MaterialsPanel mode="review" items={run.attachments} onSelect={id => openReview(id)} />
      : <div className="h-full overflow-y-auto whitespace-pre-wrap break-words p-3 text-sm text-token-secondary">{run.briefUserRequests || run.ask || run.title}</div>;
  } else if (run && runTemplate) {
    if (run.status === 'done' || run.status === 'trial-ready') {
      previewTitle = run.status === 'trial-ready' ? '试看' : run.kind === 'video' ? '成片' : '网页';
      previewNote = [run.kind === 'video' && run.durationSec ? formatClock(run.durationSec) : null,
        run.kind === 'video' && run.voice ? `配音 ${run.voice}` : null, `风格 ${runTemplate.name}`].filter(Boolean).join(' · ');
      nextHint = run.status === 'trial-ready' ? ''
        : run.kind === 'video' && run.bundleUrl ? (run.videoHome ? '已发布到作品广场。' : '')
          : run.publish.status === 'done' ? '已发布，网页托管里能找到它；改了稿件可以用同一份资料再做一个。' : '可从对话中发布到网页托管，发布不会重新生成。';
      body = run.kind === 'video' ? run.bundleUrl ? <BrowserFilmPlayer run={run} controlsBelow={controlsBelow} /> : <VideoPlayer run={run} template={runTemplate} /> : <WebPreview run={run} template={runTemplate} />;
    } else {
      previewTitle = run.kind === 'video' ? '画面' : '页面';
      const failedPage = run.kind === 'web' && run.status === 'failed';
      previewNote = failedPage ? run.failure?.message ?? '没有完成' : '';
      nextHint = failedPage ? '可回看原稿与要求，再重试。' : '';
      body = run.kind === 'web' && run.previewHtml
        ? <WebPreview run={run} template={runTemplate} />
        : <ProgressPreview run={run} template={runTemplate} onReview={() => openReview()} onShowFailure={() => setPane('chat')} />;
    }
  }

  /* 选择与资产的页签：资料面板打开时让位给面板的动作 */
  if (run && !panel && !runError) toolbar = (
    <SegmentPills<'select' | 'assets'> ariaLabel="选择与资产" value={rightTab} onChange={setRightTab}
      options={[{ value: 'select', label: '本次', title: '这次任务的过程与成品' }, { value: 'assets', label: '产物', title: '回看已生成的视频与网页' }]} />
  );
  const trial = run?.status === 'trial-ready' && rightTab === 'select' && !panel ? run.trial : undefined;
  const preview = run && rightTab === 'select' && !panel && !runError ? (
    <div className={`flex h-full min-h-0 flex-col gap-3${controlsBelow ? ' max-lg:overflow-y-auto' : ''}`} data-qc="run-stage">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="m-0 truncate text-sm font-semibold text-token-primary">{previewTitle}</h2>
          {previewNote && <p className="m-0 text-xs text-token-muted">{previewNote}</p>}
        </div>
        {toolbar}
      </div>
      <div className={`relative min-h-0 overflow-hidden ${showingCodeFilm ? 'shrink-0 lg:flex-1' : 'flex-1'}`}>{body}</div>
      {trial && (
        <div className="space-y-1.5 pb-1" data-qc="trial-coverage">
          <div className="flex flex-wrap justify-between gap-1 text-xs text-token-secondary">
            <span>已做好 {trial.scenes} / {trial.scenes + trial.restScenes} 幕</span>
            {trial.restScenes > 0 && <span>确认后做剩下 {trial.restScenes} 幕</span>}
          </div>
          <div aria-hidden="true" className="flex gap-1">
            {Array.from({ length: trial.scenes + trial.restScenes }, (_, index) => (
              <span key={index} className="h-1.5 min-w-0 flex-1 rounded-full"
                style={{ background: index < trial.scenes ? 'var(--accent-primary)' : 'var(--border-subtle)' }} />
            ))}
          </div>
        </div>
      )}
      {isMobile && run.continuation && <Button type="button" variant="primary" className="min-h-11" data-qc="open-continuation-mobile" onClick={() => openRun(run.continuation!.id)}>
        {run.continuation.status === 'trial-ready' ? '查看试看' : '查看成片'}
      </Button>}
      {nextHint && <p className="m-0 text-xs text-token-secondary">{nextHint}</p>}
    </div>
  ) : (
    <WorkbenchPreview title={previewTitle} note={previewNote} toolbar={toolbar} actions={actions} nextHint={nextHint}>
      {body}
    </WorkbenchPreview>
  );

  const loading = runId && !run && !runError;
  /* 风格目录读到之前不标「可以创作」：输入框里的风格按钮和右栏风格库都依赖它 */
  const ready = loading ? undefined : run ? `run-${run.status}` : templates.length ? 'compose' : undefined;
  return (
    <div className="qc-scope flex h-full min-h-0 flex-col" data-qc-ready={ready} data-output={run?.kind ?? kind} data-run-id={run?.id ?? ''}>
      {header}
      {allowGitHub && (githubTrigger || githubLink) && <Suspense fallback={<span role="status">正在打开 GitHub 选择器…</span>}>
        <GitHubPicker key={userId} userId={userId} trigger={githubTrigger ?? undefined}
          allowCode={!attachments.length} ask={ask} startCode={githubLink && params.get('intent') === 'code'} onClose={closeGitHub}
          onPick={item => {
            if (!attachments.length && !pickedOutput.current) setKind('web');
            setAttachments(current => [...current.filter(a => a.id !== item.id && !sameGitHubFile(a.github, item.github)), item]);
            closeGitHub();
            setPanel(null);
            revealComposer(true);
          }} />
      </Suspense>}
      {knowledgeTrigger && <KnowledgePicker items={attachments} trigger={knowledgeTrigger} onClose={() => setKnowledgeTrigger(null)}
        onPick={added => {
          setAttachments(current => [...current.filter(a => !a.knowledge && !added.some(b => b.id === a.id)), ...added]);
          setKnowledgeTrigger(null);
          setPanel(null);
          if (lesson) revealComposer(false);
        }} />}
      <div className="min-h-0 flex-1">
        {loading ? (
          <div role="status" className="flex h-full items-center justify-center gap-2 text-[13px] text-token-muted"><MapSpinner size={14} />{reconnecting ? '任务状态暂时没有读到，正在重新连接…' : '正在打开任务…'}</div>
        ) : runId ? (
          <div className="flex h-full min-h-0 flex-col">
            {run?.emergenceWorkId && <HandoffBar key={run.emergenceWorkId} workId={run.emergenceWorkId} />}
            {reconnecting && <p role="status" data-qc="reconnecting" className="m-0 shrink-0 px-3 py-2 text-[13px] text-token-secondary">连接暂时中断，正在恢复状态。这里保留了上一次读到的进度。</p>}
            <div className="min-h-0 flex-1"><WorkbenchLayout pane={runError ? 'preview' : pane} conversation={runConversation} composer={runFooter} preview={preview} /></div>
          </div>
        ) : workId ? handoffBody : chatting ? chatBody : landingBody}
      </div>
      {!runId && composeSheets}
    </div>
  );
}

export default QuickCreationAgentPage;
