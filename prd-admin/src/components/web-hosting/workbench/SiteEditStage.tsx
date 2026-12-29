import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ExternalLink, FileDown, ImagePlus, Library, RefreshCw, RotateCcw, Share2, X } from 'lucide-react';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { toast } from '@/lib/toast';
import { listSiteShares } from '@/services';
import { downloadSiteOfflineHtml, rateHostedSiteRevision } from '@/services/real/webPages';
import type { HostedSite, HostedSiteRevision, ShareLinkItem } from '@/services/real/webPages';
import KnowledgeInlineBrowser from '../KnowledgeInlineBrowser';
import { ChangeDiff, ChangeGroup, groupChanges, RestoreChange } from '../../context-ask/TextHistory';
import { PublishedPreviewFrame } from '../PublishedPreviewFrame';
import { QuickSharePopover } from '../QuickSharePopover';
import { pickQuickShareLink } from '../quickShare';
import { describeOfflineExportResult } from '../offlineExport';
import { sanitizeFileBaseName } from '../sourceDownload';
import { useOfflineExport } from '../useOfflineExport';
import {
  AI_STREAM_PREVIEW_SANDBOX,
  DESIGN_PREVIEW_EVENT_SANDBOX,
  VERIFIED_PACKAGE_PREVIEW_SANDBOX,
  revisionChangeSummary,
  revisionLabel,
  runningGenerationActivity,
} from '../siteEditPreview';
import { formatGenerationClock, runProvenanceText } from '../siteGenerateProgress';
import { DESIGN_ATTACHMENT_ACCEPT, DESIGN_ATTACHMENT_DESCRIPTION, MAX_EDIT_SCREENSHOTS, recordedDesignAttachments, sentDesignAttachments, type DesignAttachmentItem } from '../designAttachments';
import { runtimeCardTitle } from '../siteGenerateOptions';
import {
  GENERATION_STAGES,
  createRevisionMutationIdempotencyKey,
  formatRevisionTime,
  siteEditStageState,
  useSiteEditSession,
} from './useSiteEditSession';
import type { GenerationIntro } from './NewSiteStage';
import { RevisionRunRecord } from './RevisionRunRecord';
import { EditRoundFooter, nextDirections } from './EditRoundFooter';
import { missingRuntimeBlocker } from './missingRuntimeBlocker';
import {
  AssistantBubble,
  PageSkeleton,
  PreviewPanel,
  RunProgressCard,
  Segmented,
  UserBubble,
  WorkbenchComposer,
  WorkbenchLayout,
  WorkbenchPreview,
  type ComposerChip,
  type PlusMenuItem,
  type WorkbenchPane,
} from './WorkbenchParts';
import { useWorkbenchModelPicker } from './useWorkbenchModelPicker';

const MAX_KNOWLEDGE = 3;

/** 对话里一轮修改的结论：用户看得懂的状态，而不是内部枚举。 */
function roundOutcome(revision: HostedSiteRevision): { text: string; tone: 'default' | 'success' | 'warning' } {
  if (revision.isCurrent) return { text: '客户现在看到的就是这一版', tone: 'success' };
  if (revision.status === 'draft') return { text: '草稿，只有你能看到，确认后再发布', tone: 'default' };
  if (revision.status === 'publishing') return { text: '发布没有完成，可以重试发布', tone: 'warning' };
  if (revision.status === 'rejected') return { text: '这版草稿已放弃，线上没有变化', tone: 'default' };
  return { text: '曾经发布过，可以换回这一版', tone: 'default' };
}

export default function SiteEditStage({
  site,
  intro,
  pane,
  onPaneChange,
  onSiteChanged,
  onOpenShareSettings,
  onBusyChange,
}: {
  site: HostedSite;
  intro?: GenerationIntro | null;
  pane: WorkbenchPane;
  onPaneChange: (pane: WorkbenchPane) => void;
  onSiteChanged: (site: HostedSite) => void;
  onOpenShareSettings?: (site: HostedSite) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const modelPicker = useWorkbenchModelPicker('edit');
  const session = useSiteEditSession(site, {
    onPublished: onSiteChanged,
    prefillInstructionFromDraft: false,
    modelOptionId: modelPicker.value || undefined,
  });
  const {
    instruction, setInstruction, phase, elapsedSeconds, resolvedModel,
    previewHtml, previewUrl, previewedRevision, previewFromEvent, revisions, loadingHistory,
    generating, mutatingId, mutatingAction, recentKnowledge, selectedKnowledge, setSelectedKnowledge,
    loadingKnowledge, screenshots, runInfo, activeRunId,
    stopRequested, recoveryNotice, runtimeRecoveryGate, runtimesLoaded, activeRuntime, requestRuntime,
    screenshotsSupported, addScreenshots, generationStageIndex, openRevision, generate, stopGeneration,
    publish, rollback, reject, retryRecovery, progress,
  } = session;
  const [sheet, setSheet] = useState<'knowledge' | null>(null);
  const [sentRound, setSentRound] = useState<{ text: string; chips: string[]; attachments: DesignAttachmentItem[] } | null>(null);
  const [completedRounds, setCompletedRounds] = useState<Record<string, NonNullable<typeof sentRound>>>({});
  const replacingScreenshotRef = useRef<string | null>(null);
  const [confirmRollbackId, setConfirmRollbackId] = useState<string | null>(null);
  const [shareAnchor, setShareAnchor] = useState<HTMLElement | null>(null);
  const [shareLinks, setShareLinks] = useState<ShareLinkItem[]>([]);
  const { busy: exportingOffline, label: offlineExportLabel, run: runOfflineExport } = useOfflineExport();
  const screenshotInputRef = useRef<HTMLInputElement | null>(null);
  const openedInitialRef = useRef(false);
  const conversationEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => { onBusyChange?.(generating); }, [generating, onBusyChange]);

  /**
   * 下载离线 HTML：服务端把这个网页的样式、脚本、图片、字体都装进一个文件（线上版，不含草稿）。
   * 结论用 toast 交代：全装进去了说能断网打开；有资源没装进去说清缺了几处、为什么。
   */
  const downloadOfflineHtml = async () => {
    const outcome = await runOfflineExport(
      () => downloadSiteOfflineHtml(site.id, `${sanitizeFileBaseName(site.title)}.html`),
    );
    if (outcome.ok === null) return;
    if (!outcome.ok) {
      toast.error('离线版网页没有下载成功', outcome.failure.detail
        ? `${outcome.failure.text}（${outcome.failure.detail}）`
        : outcome.failure.text);
      return;
    }
    const result = describeOfflineExportResult(outcome.summary, site.entryFile);
    if (result.tone === 'warning') toast.warning(`已下载 ${outcome.fileName}`, result.text, 8000);
    else toast.success(`已下载 ${outcome.fileName}`, result.text, 5000);
  };

  const loadShares = () => {
    void listSiteShares(false, site.id).then((result) => {
      if (result.success) setShareLinks(result.data.items);
    });
  };
  useEffect(loadShares, [site.id]);

  const ordered = useMemo(
    () => [...revisions].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)),
    [revisions],
  );
  const liveRevision = revisions.find((item) => item.isCurrent) ?? null;
  // 评分先在页面上换过来，保存失败再退回；版本列表刷新后以服务端为准
  const [ratings, setRatings] = useState<Record<string, number>>({});
  const rateRound = async (revisionId: string, rating: number) => {
    const before = ratings[revisionId];
    setRatings((prev) => ({ ...prev, [revisionId]: rating }));
    const res = await rateHostedSiteRevision(site.id, revisionId, rating);
    if (!res.success) {
      setRatings((prev) => { const next = { ...prev }; if (before) next[revisionId] = before; else delete next[revisionId]; return next; });
      throw new Error(res.error?.message || '评分没有保存，请重试。');
    }
  };
  const pickDirection = (direction: string) => {
    setInstruction(direction);
    onPaneChange('chat');
    requestAnimationFrame(() => {
      const box = document.getElementById(`workbench-edit-instruction-${site.id}`) as HTMLTextAreaElement | null;
      box?.focus();
      box?.setSelectionRange(direction.length, direction.length);
    });
  };
  const sentInstructions = ordered.map((revision, index) =>
    (index === 0 ? intro?.request : null) ?? completedRounds[revision.id]?.text ?? revision.sourceInputs?.instruction ?? revision.instruction);
  const pendingDraft = [...ordered].reverse().find((item) => item.status === 'draft' || item.status === 'publishing') ?? null;
  const view: 'live' | 'draft' = pendingDraft && previewedRevision?.id === pendingDraft.id ? 'draft' : 'live';
  const shareLink = pickQuickShareLink(shareLinks, site.id);
  const showRevision = useCallback((revisionId: string) => {
    // 默认打开和“看这版”必须走同一可见预览路径，不能在尚未切到预览时启动首个 iframe 导航。
    onPaneChange('preview');
    void openRevision(revisionId);
  }, [onPaneChange, openRevision]);

  // 进来先让右边有东西：有待确认的草稿就看草稿，否则看线上版。
  useEffect(() => {
    if (openedInitialRef.current || loadingHistory || generating) return;
    const target = pendingDraft ?? liveRevision;
    if (!target) return;
    openedInitialRef.current = true;
    showRevision(target.id);
  }, [generating, liveRevision, loadingHistory, pendingDraft, showRevision]);

  // 一轮修改做完（出了新草稿）就清空输入框：那一轮已经作为对话显示在上面了。
  const lastDraftRef = useRef<string | null>(null);
  const resetScreenshots = screenshots.reset;
  useEffect(() => {
    const draftId = pendingDraft?.id ?? null;
    if (draftId && draftId !== lastDraftRef.current && !generating && sentRound) {
      setCompletedRounds((current) => ({ ...current, [draftId]: sentRound }));
      setInstruction('');
      setSentRound(null);
      resetScreenshots();
    }
    if (!generating) lastDraftRef.current = draftId;
  }, [generating, pendingDraft?.id, resetScreenshots, sentRound, setInstruction]);

  const readingHistory = !!previewedRevision && !previewedRevision.isCurrent;
  useEffect(() => {
    if (readingHistory && !generating && !recoveryNotice) return;
    conversationEndRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [generating, revisions.length, recoveryNotice, readingHistory]);

  const send = () => {
    if (!instruction.trim() || generating || sendBlocker) return;
    setSentRound({
      text: instruction.trim(),
      chips: selectedKnowledge.map((item) => `知识库 · ${item.title}`),
      attachments: sentDesignAttachments(screenshots.items),
    });
    void generate();
    onPaneChange('preview');
  };

  const openScreenshotPicker = (replaceKey: string | null = null) => {
    replacingScreenshotRef.current = replaceKey;
    screenshotInputRef.current?.click();
  };

  const plusItems: PlusMenuItem[] = [
    {
      id: 'knowledge',
      title: '引用知识库',
      description: `改的时候对照知识库里的稿子，最多 ${MAX_KNOWLEDGE} 篇`,
      icon: Library,
      onPick: () => { setSheet('knowledge'); onPaneChange('preview'); },
    },
    {
      id: 'screenshot',
      title: '附上截图',
      description: DESIGN_ATTACHMENT_DESCRIPTION.image,
      icon: ImagePlus,
      onPick: () => openScreenshotPicker(),
      disabledReason: !screenshotsSupported
        ? '设计服务就绪后可以附上截图'
        : screenshots.items.length >= MAX_EDIT_SCREENSHOTS
          ? `最多 ${MAX_EDIT_SCREENSHOTS} 张，先移除一张`
          : undefined,
    },
  ];

  const chips: ComposerChip[] = [
    ...selectedKnowledge.map((entry) => ({
      key: `kb-${entry.entryId}`,
      label: entry.title,
      status: '知识库',
      icon: Library,
      onRemove: () => setSelectedKnowledge(selectedKnowledge.filter((item) => item.entryId !== entry.entryId)),
    })),
  ];

  const sendBlocker = !requestRuntime
    ? missingRuntimeBlocker(runtimesLoaded)
    : screenshots.busy ? '截图上传完成后可发送'
      : screenshots.hasFailed ? '请处理或移除失败的截图后再发送'
        : modelPicker.selectionUnavailable ? '请重新选择可用模型' : '';

  const steps = GENERATION_STAGES.map((stage, index) => {
    const { complete, current } = siteEditStageState(index, generationStageIndex, generating, progress);
    return { key: stage.label, label: stage.label, state: complete ? 'done' as const : current ? 'active' as const : 'todo' as const };
  });

  const renderRound = (revision: HostedSiteRevision) => {
    const index = ordered.indexOf(revision);
    const outcome = roundOutcome(revision);
    const isFirst = index === 0;
    const showIntro = isFirst && intro;
    const completed = completedRounds[revision.id];
    const previewing = previewedRevision?.id === revision.id;
    const canRollback = revision.status === 'published' && !revision.isCurrent;
    const change = revision.textChange;
    const latestAtPosition = change && ordered.slice(index + 1).reverse().find(item =>
      item.status === 'published' && item.textChange?.index === change.index && (item.textChange.kind ?? null) === (change.kind ?? null));
    const canRestoreText = change && !change.undo && revision.status === 'published'
      && (!latestAtPosition || latestAtPosition.textChange?.after === change.after);
    return (
      <div key={revision.id} className="flex flex-col gap-2">
        {showIntro ? (
          <UserBubble text={intro.request} chips={intro.chips} attachments={intro.attachments} />
        ) : completed ? (
          <UserBubble {...completed} />
        ) : revision.sourceInputs?.instruction ? (
          <UserBubble text={revision.sourceInputs.instruction} chips={revision.sourceInputs.chips} attachments={recordedDesignAttachments(revision.sourceInputs.attachments)} />
        ) : !change && revision.source === 'ai-edit' && revision.instruction ? (
          <UserBubble text={revision.instruction} chips={revision.knowledgeEntryIds.length > 0 ? [`引用了 ${revision.knowledgeEntryIds.length} 篇知识`] : undefined} />
        ) : null}
        <AssistantBubble tone={change && revision.status === 'published' ? 'default' : outcome.tone}>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="font-semibold">
                {change ? [revision.versionLabel, change.undo ? '撤回 AI 改写' : 'AI 改写',
                  change.kind === 'choice' ? '选项组' : '第 ' + (change.index + 1) + ' 段', revision.isCurrent ? '当前版' : null].filter(Boolean).join(' · ') : showIntro
                  ? `网页已生成，用时 ${intro.durationText}`
                  : isFirst ? '最初的版本' : revisionLabel(revision)}
              </p>
              {(!change || revision.status !== 'published') && <p className="text-[12px] text-token-secondary">
                {showIntro
                  ? `${intro.runtimeLabel}${intro.styleName ? ` · 风格：${intro.styleName}` : ''}。可以直接说想改哪里，或点「发布给客户」创建分享链接。`
                  : `${outcome.text}。${revision.source === 'ai-edit' ? revisionChangeSummary(revision, null) : ''}`}
              </p>}
              <p className="mt-0.5 text-xs text-token-muted">{formatRevisionTime(revision.publishedAt || revision.createdAt)}</p>
              {isFirst && <RevisionRunRecord siteId={site.id} sourceRunId={revision.sourceRunId} />}
            </div>
            <button
              type="button"
              onClick={() => showRevision(revision.id)}
              disabled={previewing}
              className="shrink-0 min-h-8 rounded-lg px-2 py-1 text-xs text-token-secondary hover-bg-soft disabled:bg-token-nested disabled:text-token-primary max-md:min-h-11"
            >
              {previewing ? '正在看' : '看这版'}
            </button>
          </div>
          {change && <ChangeDiff change={change} />}
          {canRestoreText &&
            <RestoreChange web disabled={generating || !!mutatingId || loadingHistory || !!pendingDraft}
              run={() => session.restoreChange(revision.id)} />}
          {(showIntro ? intro.referenceStyleCheck : revision.sourceInputs?.referenceStyleCheck) === 'mismatch' && (
            <p role="status" className="text-[12px] text-token-secondary">网页已保存。首屏样式和参考网页仍有偏差，可以继续调整标题、留白或正文宽度。</p>
          )}
          {(showIntro ? intro.referenceStyleCheck : revision.sourceInputs?.referenceStyleCheck) === 'unavailable' && (
            <p role="status" className="text-[12px] text-token-secondary">这版网页缺少参考风格的对照结果，可打开参考网页并排检查。</p>
          )}
          {canRollback && (confirmRollbackId === revision.id ? (
            <div className="flex flex-wrap items-center gap-2 rounded-lg p-2" style={{ background: 'var(--bg-card)' }}>
              <span className="text-[12px] text-token-secondary">确认换回？客户打开同一个链接会看到这一版，现有版本都会保留。</span>
              <button
                type="button"
                onClick={() => {
                  setConfirmRollbackId(null);
                  void rollback(revision.id, createRevisionMutationIdempotencyKey());
                }}
                className="inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-[12px] font-semibold"
                style={{ background: 'var(--accent-primary)', color: 'var(--accent-on-primary)' }}
              >
                <RotateCcw size={12} />确认换回
              </button>
              <button type="button" onClick={() => setConfirmRollbackId(null)} className="h-8 rounded-lg px-2 text-[12px] text-token-secondary hover-bg-soft">取消</button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmRollbackId(revision.id)}
              disabled={mutatingId !== null}
              className="inline-flex min-h-8 items-center gap-1 self-start text-[12px] max-md:min-h-11 text-token-secondary underline-offset-2 hover:underline disabled:opacity-50"
            >
              {mutatingId === revision.id && mutatingAction === 'rollback' ? <MapSpinner size={12} /> : <RotateCcw size={12} />}
              换回这一版
            </button>
          ))}
        </AssistantBubble>
        {!change && index === ordered.length - 1 && !generating && !sentRound && (
          <EditRoundFooter
            key={revision.id}
            rating={ratings[revision.id] ?? revision.rating}
            directions={nextDirections(sentInstructions, ordered.length)}
            blocked={mutatingId !== null}
            onRate={(value) => rateRound(revision.id, value)}
            onPick={pickDirection}
          />
        )}
      </div>
    );
  };

  const roundBubbles = groupChanges(ordered).map(group => {
    const latest = group.at(-1)!;
    if (group.length === 1) return renderRound(latest);
    return <div className="flex flex-col gap-2" key={group[0].id}>
      <ChangeGroup count={group.length} label={[group[0].versionLabel, latest.versionLabel].join(' – ')}>
        <div className="flex flex-col gap-2">{group.slice(0, -1).map(renderRound)}</div>
      </ChangeGroup>
      {renderRound(latest)}
    </div>;
  });

  const recoveryLabel = runtimeRecoveryGate
    ? `正在回收运行环境，已检查 ${runtimeRecoveryGate.checks + 1} 次`
    : recoveryNotice?.action === 'restart' ? '按原要求重新开始'
    : recoveryNotice?.action === 'publish' ? '重试发布'
      : recoveryNotice?.action === 'rollback' ? '重试换回'
        : recoveryNotice?.action === 'reject' ? '重试放弃草稿'
          : recoveryNotice?.action === 'history' ? '刷新版本记录'
            : recoveryNotice?.action === 'preview' ? '重新打开这一版'
              : '按原要求重试';

  const conversation = (
    <>
      {loadingHistory && revisions.length === 0 && (
        <AssistantBubble><p className="flex items-center gap-2 text-[12px] text-token-secondary"><MapSpinner size={12} />正在读取这个网页的修改记录</p></AssistantBubble>
      )}
      {roundBubbles}
      {sentRound && <UserBubble {...sentRound} />}
      {generating && (
        <RunProgressCard
          title="正在修改，先出草稿"
          clock={formatGenerationClock(elapsedSeconds)}
          runtimeLabel={activeRuntime ? runtimeCardTitle(activeRuntime) : undefined}
          resolvedModel={resolvedModel}
          provenance={runProvenanceText(runInfo)}
          steps={steps}
          activity={runningGenerationActivity(phase, elapsedSeconds)}
          stopHint="线上版本不变，客户看到的还是原来那版；可以关掉窗口，回来接着看。"
        />
      )}
      {runtimesLoaded && !requestRuntime && !generating && !recoveryNotice && (
        <AssistantBubble tone="warning">
          <p role="status">设计服务暂时不可用。你可以先写下修改要求，服务恢复后再发送。</p>
        </AssistantBubble>
      )}
      {recoveryNotice && (
        <AssistantBubble tone="warning">
          <p className="font-semibold">{recoveryNotice.title}</p>
          <p className="text-[12px] text-token-secondary">{recoveryNotice.detail}</p>
          <button
            type="button"
            onClick={retryRecovery}
            disabled={generating || mutatingId !== null || runtimeRecoveryGate !== null}
            className="inline-flex h-9 items-center gap-1.5 self-start rounded-lg px-3 text-[12px] font-semibold disabled:opacity-50"
            style={{ background: 'var(--accent-primary)', color: 'var(--accent-on-primary)' }}
          >
            <RefreshCw size={12} className={runtimeRecoveryGate ? 'animate-spin motion-reduce:animate-none' : ''} />{recoveryLabel}
          </button>
        </AssistantBubble>
      )}
      <div ref={conversationEndRef} />
    </>
  );

  const composer = (
    <>
      <WorkbenchComposer
        id={`workbench-edit-instruction-${site.id}`}
        value={instruction}
        onChange={setInstruction}
        placeholder={generating ? '修改完成后可继续调整…' : '想改哪里？比如「把首屏标题改短」'}
        disabled={generating}
        plusItems={plusItems}
        modelPicker={modelPicker}
        chips={chips}
        attachments={{
          items: [...screenshots.items, ...screenshots.rejections],
          onRemove: screenshots.remove,
          onRetry: screenshots.retry,
          onReplace: openScreenshotPicker,
        }}
        onPaste={(event) => {
          if (!screenshotsSupported) return;
          const files = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith('image/'));
          if (files.length === 0) return;
          event.preventDefault();
          addScreenshots(files);
        }}
        sendLabel={generating ? '正在修改…' : '生成修改草稿 · 线上不变'}
        sendDisabled={generating || !instruction.trim() || Boolean(sendBlocker)}
        sendDisabledReason={generating ? undefined : sendBlocker || '先写一句想改哪里'}
        onSend={send}
        onStop={() => void stopGeneration()}
        stopDisabled={!activeRunId || stopRequested}
      />
      <input
        ref={screenshotInputRef}
        type="file"
        multiple
        accept={DESIGN_ATTACHMENT_ACCEPT.image}
        className="hidden"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          if (files.length > 0 && replacingScreenshotRef.current) screenshots.remove(replacingScreenshotRef.current);
          replacingScreenshotRef.current = null;
          addScreenshots(files);
          event.target.value = '';
        }}
      />
    </>
  );

  const draftId = pendingDraft?.id ?? null;
  const pickingKnowledge = sheet === 'knowledge' && !generating;
  const currentVersionLabel = intro && site.visibility !== 'public' && !shareLink ? '已保存版' : '线上版';
  const previewTitle = generating
    ? '正在修改'
    : view === 'draft' ? '草稿' : previewedRevision && !previewedRevision.isCurrent ? revisionLabel(previewedRevision) : currentVersionLabel;
  const previewNote = generating
    ? shareLink ? '客户仍会看到原来那版' : '修改完成后会生成一份草稿'
    : previewedRevision?.status === 'published' && !previewedRevision.isCurrent
      ? '正在查看历史内容，线上网页保持不变'
    : view === 'draft'
      ? '只有你能看到；发布后客户打开同一个链接就是这一版'
      : shareLink ? '客户打开分享链接看到的就是这一版' : '已存进网页托管，还没有发给客户';
  const nextHint = generating
    ? `修改写好一段就显示一段。做好后可在「${currentVersionLabel}」和「草稿」之间切换。`
    : view === 'draft'
      ? '满意就点「发布这版」，旧版留在对话里可随时换回；不满意继续在对话里说，或点「放弃草稿」。'
      : draftId
        ? '有一版草稿还没发布：切到「草稿」看改了什么。'
        : shareLink
          ? '继续在对话里说想改哪里，先出草稿，确认后再发布；分享链接不用重发。'
          : '满意就点「发布给客户」，拿到链接和二维码；不满意直接在对话里说想改哪里。';

  const toolbar = draftId && !generating ? (
    <Segmented
      label={`对比${currentVersionLabel}与草稿`}
      value={view}
      onChange={(next) => {
        const target = next === 'draft' ? draftId : liveRevision?.id;
        if (target) void openRevision(target);
      }}
      options={[{ value: 'live', label: currentVersionLabel }, { value: 'draft', label: '草稿' }]}
    />
  ) : null;

  const actions = (
    <>
      {view === 'draft' && draftId && !generating && (
        <>
          <button
            type="button"
            onClick={() => {
              void reject(draftId, '').then(() => { if (liveRevision) void openRevision(liveRevision.id); });
            }}
            disabled={mutatingId !== null}
            className="inline-flex h-9 items-center gap-1 rounded-lg px-3 text-[13px] text-token-secondary hover-bg-soft disabled:opacity-50"
            style={{ background: 'var(--nested-block-bg)' }}
          >
            {mutatingId === draftId && mutatingAction === 'reject' ? <MapSpinner size={12} /> : <X size={13} />}
            放弃草稿
          </button>
          <button
            type="button"
            onClick={() => void publish(draftId)}
            disabled={mutatingId !== null}
            className="inline-flex h-9 items-center gap-1 rounded-lg px-3 text-[13px] font-semibold disabled:opacity-50"
            style={{ background: 'var(--accent-primary)', color: 'var(--accent-on-primary)' }}
          >
            {mutatingId === draftId && mutatingAction === 'publish' ? <MapSpinner size={12} /> : <Check size={13} />}
            {pendingDraft?.status === 'publishing' ? '重试发布' : '发布这版'}
          </button>
        </>
      )}
      {view === 'live' && (
        <>
          {site.siteUrl && (
            <a
              href={site.siteUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-9 items-center gap-1 rounded-lg px-2.5 text-[13px] text-token-secondary hover-bg-soft"
            >
              <ExternalLink size={13} />新窗口打开
            </a>
          )}
          <button
            type="button"
            onClick={() => void downloadOfflineHtml()}
            disabled={exportingOffline}
            aria-busy={exportingOffline}
            title="下载线上版 HTML，超过 20 MB 时改为下载完整源文件 ZIP"
            className="inline-flex h-9 items-center gap-1 rounded-lg px-2.5 text-[13px] text-token-secondary hover-bg-soft disabled:opacity-70"
          >
            {exportingOffline ? <MapSpinner size={12} /> : <FileDown size={13} />}
            {exportingOffline ? offlineExportLabel : '下载源文件'}
          </button>
          <button
            type="button"
            onClick={(event) => setShareAnchor(event.currentTarget)}
            className="inline-flex h-9 items-center gap-1 rounded-lg px-3 text-[13px] font-semibold"
            style={shareLink
              ? { background: 'var(--nested-block-bg)', color: 'var(--text-primary)' }
              : { background: 'var(--accent-primary)', color: 'var(--accent-on-primary)' }}
          >
            <Share2 size={13} />
            {shareLink ? '分享链接' : '发布给客户'}
          </button>
        </>
      )}
    </>
  );

  const frameSandbox = previewUrl ? VERIFIED_PACKAGE_PREVIEW_SANDBOX : previewFromEvent ? DESIGN_PREVIEW_EVENT_SANDBOX : AI_STREAM_PREVIEW_SANDBOX;
  const previewDocument = useMemo(() => {
    const change = previewedRevision?.textChange;
    if (!change || previewUrl || previewedRevision?.isCurrent || previewedRevision?.status !== 'published') return previewHtml;
    // 只标记静态历史预览中能按源坐标精确核实的文字，不改在线页面或已保存的 HTML。
    const start = change.offset;
    const end = previewHtml.indexOf('<', start);
    if (end < start) return previewHtml;
    const raw = previewHtml.slice(start, end).trimEnd();
    const decoded = new DOMParser().parseFromString('<body>' + raw, 'text/html').body.textContent;
    if (!raw || decoded !== change.after) return previewHtml;
    // 历史作品有自己的配色，随正文取色，保留原文对比度。
    const mark = '<mark style="color:inherit;background:transparent;text-decoration:underline;text-underline-offset:.22em;text-decoration-thickness:.13em">';
    return previewHtml.slice(0, start) + mark + raw + '</mark>' + previewHtml.slice(start + raw.length);
  }, [previewHtml, previewUrl, previewedRevision]);
  const preview = (
    <>
      <WorkbenchPreview
        title={pickingKnowledge ? '引用知识库' : previewTitle}
        note={pickingKnowledge ? `改的时候对照这些稿子，最多 ${MAX_KNOWLEDGE} 篇；放入后输入框上方会列出来` : previewNote}
        nextHint={pickingKnowledge ? '选好点右上角「放入」，这里换回网页预览。' : nextHint}
        toolbar={pickingKnowledge ? null : toolbar}
        actions={pickingKnowledge ? (
          <button
            type="button"
            onClick={() => setSheet(null)}
            className="inline-flex h-9 items-center rounded-lg px-3 text-[13px] font-semibold"
            style={{ background: 'var(--accent-primary)', color: 'var(--accent-on-primary)' }}
          >
            {selectedKnowledge.length > 0 ? `放入 ${selectedKnowledge.length} 篇` : '完成'}
          </button>
        ) : actions}
      >
        {pickingKnowledge ? (
          <PreviewPanel>
            <KnowledgeInlineBrowser
              recentEntries={recentKnowledge}
              loadingRecent={loadingKnowledge}
              selectedEntries={selectedKnowledge}
              onChange={setSelectedKnowledge}
              onLimitReached={() => toast.info(`最多引用 ${MAX_KNOWLEDGE} 篇`, '取消一篇后再选')}
            />
          </PreviewPanel>
        ) : previewHtml || previewUrl ? (
          <PublishedPreviewFrame
            key={site.id}
            frameKey={`${previewUrl ? 'url' : 'doc'}-${frameSandbox}`}
            publicationUrl={previewedRevision?.id} pending={false}
            src={previewUrl || undefined}
            srcDoc={previewUrl ? undefined : previewDocument}
            sandbox={frameSandbox}
            referrerPolicy="no-referrer"
            title={previewedRevision ? `${revisionLabel(previewedRevision)}预览` : '网页预览'}
            className="h-full w-full bg-white"
          />
        ) : (
          <PageSkeleton caption={generating ? '正在找要改的位置，写好的部分会先显示在这里' : '正在打开这个网页'} />
        )}
      </WorkbenchPreview>
      {shareAnchor && (
        <QuickSharePopover
          anchorEl={shareAnchor}
          site={{ id: site.id, title: site.title }}
          links={shareLinks}
          onClose={() => setShareAnchor(null)}
          onLinksChanged={loadShares}
          onOpenAdvanced={() => {
            setShareAnchor(null);
            if (onOpenShareSettings) onOpenShareSettings(site);
            else toast.info('高级分享设置在网页托管列表里', '关掉工作台后在网页卡片上点「分享」');
          }}
        />
      )}
    </>
  );

  return <WorkbenchLayout pane={pane} conversation={conversation} composer={composer} preview={preview} />;
}
