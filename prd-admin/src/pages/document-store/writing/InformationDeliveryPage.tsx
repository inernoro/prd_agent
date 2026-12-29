import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, BookOpen, ChevronDown, FileText, Headphones, Library, List, MonitorPlay, Upload } from 'lucide-react';
import { SegmentPills } from '@/components/design/SegmentPills';
import { Button } from '@/components/design/Button';
import type { KnowledgeEntrySelection } from '@/components/knowledge/KnowledgeEntryPicker';
import KnowledgeInlineBrowser from '@/components/web-hosting/KnowledgeInlineBrowser';
import { runtimeFailureRecoveryMessage } from '@/components/web-hosting/siteGenerateProgress';
import { useOpenDesignAdmission } from '@/components/web-hosting/useOpenDesignAdmission';
import { DESIGN_ATTACHMENT_ACCEPT, MAX_GENERATE_ATTACHMENTS, useDesignAttachmentUploads } from '@/components/web-hosting/designAttachments';
import { useWorkbenchModelPicker } from '@/components/web-hosting/workbench/useWorkbenchModelPicker';
import { ComposerSheet, WorkbenchComposer, type ComposerChip } from '@/components/web-hosting/workbench/WorkbenchParts';
import {
  addInformationDeliveryCorrection, archiveInformationDelivery, assembleInformationDeliveryMedia,
  createDesignArtifactRun, downloadInformationDeliveryMedia, findInformationDeliveryRequest, getDesignArtifactRun, listInformationDeliveryTemplates,
  readInformationDeliveryArchive, readInformationDeliveryFiles, readInformationDeliverySources, restartDesignArtifactRun, streamDesignArtifactRun,
  type DesignArtifactRunSummary, type InformationDeliveryArchive, type InformationDeliveryFile, type InformationDeliverySource,
  type InformationDeliveryFormat, type InformationDeliveryMedia, type InformationDeliveryTarget, type InformationDeliveryTemplate,
} from '@/services/real/webPages';
import { generateSpeech, getSpeechCapabilities } from '@/services/real/mcpSpeech';
import { listRecentDocumentEntries } from '@/services/real/documentStore';
import type { RecentDocumentEntry } from '@/services/contracts/documentStore';
import { useApplyDocumentTheme } from '@/hooks/useApplyDocumentTheme';
import { useAuthStore } from '@/stores/authStore';
import { deliveryVoiceProgress, waitForDeliveryVoice } from './deliverySpeech';
import { deliveryNarrationParts } from './deliveryNarration';
import { resolveCitations, type SourcePassage } from './deliveryCitations';
import { DeliveryInteractiveLesson, interactiveCourse, LessonScene, type InteractiveCourse, type PracticeRequest } from './DeliveryInteractiveLesson';
import { deliveryQuestions, draftCitation, draftPageCitations } from './deliveryQuestions';
import { writingKnowledgeHref, writingMediaTimeReached } from './writingView';

// 触屏预览底部有悬浮入口。末行来源和聚焦的操作都要能滚到入口上方。
const pageClass = 'h-dvh overflow-y-auto bg-[var(--bg-primary)] px-4 pt-6 text-token-primary sm:px-8 '
  + 'pb-[calc(4.5rem+env(safe-area-inset-bottom,0px))] scroll-pb-[calc(4.5rem+env(safe-area-inset-bottom,0px))] md:pb-6 md:scroll-pb-6';
const cardClass = 'min-w-0 break-words py-3';
// A successful HTTP status, an empty response, or a gateway error cannot establish
// whether the command was committed. Release the request id only on a known receipt.
function confirmedRunId(data?: { runId: string } | null): string | undefined {
  return typeof data?.runId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(data.runId) ? data.runId : undefined;
}
const admissionRejected = (code?: string) => code === 'RUNTIME_NOT_READY' || code === 'DESIGN_MODEL_UNAVAILABLE';
const terminal = (status: string) => ['done', 'error', 'cancelled'].includes(status.toLowerCase());
const fileLabels: Record<string, string> = { 'index.html': '网页预览', 'assets/delivery.json': '教程与依据' };
type DeliveryProgress = { code: string; message: string };
type LocalDraft = { owner?: string; store: string; destination: string; text: string };
type CorrectionRequest = { text: string; id: string; revision: number };

function hasReceipt(run: DesignArtifactRunSummary | null | undefined, runId: string, request: CorrectionRequest) {
  return run?.runId === runId && run.deliveryCorrections?.some(item => item.id === request.id && item.text === request.text);
}

// Polling, the terminal event and the correction response can arrive in any order.
// An earlier response can prove receipt, never reopen a closed task or prove application.
function updateDelivery(current: DesignArtifactRunSummary | undefined, next: DesignArtifactRunSummary) {
  if (!current) return next;
  if (current.runId !== next.runId) return current;
  if (terminal(current.status) && !terminal(next.status)) {
    if ((current.deliveryCorrectionRevision ?? 0) >= (next.deliveryCorrectionRevision ?? 0)) return current;
    return { ...current, deliveryCorrections: next.deliveryCorrections, deliveryCorrectionRevision: next.deliveryCorrectionRevision };
  }
  if (!terminal(next.status) && (current.deliveryCorrectionsClosedAt && !next.deliveryCorrectionsClosedAt
    || (current.deliveryCorrectionRevision ?? 0) > (next.deliveryCorrectionRevision ?? 0))) return current;
  return next;
}

function clearPendingDelivery(key: string, id: string) {
  try {
    if (sessionStorage.getItem(key) === id) sessionStorage.removeItem(key);
  } catch { /* Storage is optional. A confirmed task also has its own URL. */ }
}

function pendingRetry(key: string) {
  try { return !!sessionStorage.getItem(key); } catch { return false; }
}

export default function InformationDeliveryPage() {
  useApplyDocumentTheme(useLocation().pathname);
  const { storeId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const runId = params.get('run');
  const actorId = useAuthStore((state) => state.user?.userId);
  const pendingKey = `map-information-delivery-admission:${actorId}:${storeId}`;
  const [templates, setTemplates] = useState<InformationDeliveryTemplate[]>();
  const [template, setTemplate] = useState<InformationDeliveryTemplate>();
  const [view, setView] = useState<'example' | 'outline'>('example');
  const [selected, setSelected] = useState(false);
  const modelPicker = useWorkbenchModelPicker('generate', selected && !runId);
  const [prompt, setPrompt] = useState('');
  const [mediaFormats, setMediaFormats] = useState<InformationDeliveryFormat[]>([]);
  const [speechAvailable, setSpeechAvailable] = useState<boolean>();
  const canGenerateSpeech = useAuthStore((state) => state.isRoot || state.permissions.some(
    (permission) => ['super', 'mcp-speech.generate', 'mcp-speech.manage'].includes(permission),
  ));
  const [knowledge, setKnowledge] = useState<KnowledgeEntrySelection[]>([]);
  const [recent, setRecent] = useState<RecentDocumentEntry[]>([]);
  const [showKnowledge, setShowKnowledge] = useState(false);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const [notReady, setNotReady] = useState(false);
  const admissionStatus = useOpenDesignAdmission(notReady && !runId && !starting);
  // Transfer a draft only on the explicit retry that received this new task ID.
  // No author text in history, the URL, web storage, or the retry request.
  const [carry, setCarry] = useState<LocalDraft>();
  const initialDraft = carry && actorId && carry.owner === actorId && carry.store === storeId && carry.destination === runId
    ? carry.text : '';
  useEffect(() => { setCarry(undefined); }, [actorId, storeId, runId]);
  const [recovering, setRecovering] = useState(false);
  const [recoveryFailed, setRecoveryFailed] = useState(false);
  const [recoveryAttempt, setRecoveryAttempt] = useState(0);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [loadingRecent, setLoadingRecent] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const startGuard = useRef(false);
  const admission = useRef<AbortController>();
  useEffect(() => () => { admission.current?.abort(); }, [pendingKey, runId]);
  const previousRequest = useRef<{ fingerprint: string; id: string }>();
  const uploads = useDesignAttachmentUploads('document', MAX_GENERATE_ATTACHMENTS);

  useEffect(() => {
    setRecovering(false);
    setRecoveryFailed(false);
    if (runId || !actorId) return;
    let requestId: string | null;
    try { requestId = sessionStorage.getItem(pendingKey); } catch { return; }
    if (!requestId) return;
    const pendingId = requestId;
    let active = true;
    let timer: number | undefined;
    setRecovering(true);
    // A 24-second workspace check may need one extra 8-second read. Keep the original request locked during
    // admission and distinguish a confirmed miss from a failed lookup.
    const until = Date.now() + 40_000;
    const resume = async () => {
      const result = await findInformationDeliveryRequest(pendingId, until - Date.now());
      if (!active) return;
      const acceptedId = result.success && confirmedRunId(result.data);
      if (acceptedId) {
        clearPendingDelivery(pendingKey, pendingId);
        setParams({ run: acceptedId }, { replace: true });
      } else if (until - Date.now() > 3000) {
        timer = window.setTimeout(resume, 2000);
        return;
      } else if (result.success && result.data === null) {
        clearPendingDelivery(pendingKey, pendingId);
        setError('没有查到上次提交的任务，请重新选择资料后开始生成。');
      } else {
        setRecoveryFailed(true);
      }
      setRecovering(false);
    };
    void resume();
    return () => { active = false; window.clearTimeout(timer); };
  }, [actorId, pendingKey, runId, setParams, recoveryAttempt]);

  useEffect(() => {
    if (runId) return;
    let active = true;
    void listInformationDeliveryTemplates().then((result) => {
      if (!active) return;
      if (!result.success) {
        setError(result.error?.message || '暂时无法读取模板');
        return;
      }
      setTemplates(result.data.templates);
      setTemplate(current => current ?? result.data.templates[0]);
    });
    return () => { active = false; };
  }, [catalogAttempt, runId]);

  useEffect(() => {
    if (!showKnowledge) return;
    let active = true;
    void listRecentDocumentEntries(20).then((result) => {
      if (!active) return;
      if (result.success) setRecent(result.data.items);
      setLoadingRecent(false);
    });
    return () => { active = false; };
  }, [showKnowledge]);

  useEffect(() => {
    if (!selected || !canGenerateSpeech) return;
    let active = true;
    void getSpeechCapabilities().then((result) => {
      if (active) setSpeechAvailable(result.success && result.data.profiles.some(
        (profile) => profile.isDefault && profile.available && profile.formats.includes('mp3'),
      ));
    });
    return () => { active = false; };
  }, [selected, canGenerateSpeech]);

  const addKnowledge = () => {
    setLoadingRecent(true);
    setShowKnowledge(true);
  };

  const chips: ComposerChip[] = [
    ...knowledge.map((entry) => ({
      key: entry.entryId, label: entry.title, status: '知识库',
      onRemove: () => setKnowledge((current) => current.filter((item) => item.entryId !== entry.entryId)),
    })),
    ...uploads.items.map<ComposerChip>((item) => ({
      key: item.key, label: item.fileName,
      status: item.status === 'ready' ? '上传文件' : item.status === 'failed' ? item.error : '正在读取',
      tone: item.status === 'failed' ? 'danger' : item.status === 'ready' ? 'default' : 'busy',
      onRemove: () => uploads.remove(item.key),
    })),
  ];
  const canStart = !!template && !starting && !recovering && !admissionStatus.blocked && !uploads.busy && !modelPicker.selectionUnavailable
    && (knowledge.length + uploads.readyIds.length > 0)
    && uploads.items.every((item) => item.status === 'ready');

  const start = async () => {
    if (startGuard.current || !canStart || !template) return;
    startGuard.current = true;
    const controller = new AbortController();
    admission.current = controller;
    setStarting(true);
    setNotReady(false);
    setError('');
    const fingerprint = JSON.stringify([template.id, template.version, prompt, modelPicker.value, knowledge.map(({ entryId, storeId }) => [entryId, storeId]), uploads.readyIds, mediaFormats]);
    if (previousRequest.current?.fingerprint !== fingerprint)
      previousRequest.current = { fingerprint, id: crypto.randomUUID() };
    try {
      if (actorId) {
        try { sessionStorage.setItem(pendingKey, previousRequest.current.id); } catch { /* The current page can still retry. */ }
      }
      const result = await createDesignArtifactRun({
        instruction: prompt,
        modelOptionId: modelPicker.value || undefined,
        sourceSurface: 'knowledge-base',
        knowledgeReferences: knowledge,
        attachmentIds: uploads.readyIds,
        deliveryTemplateId: template.id,
        deliveryTemplateVersion: template.version,
        deliveryRequestId: previousRequest.current.id,
        deliveryOriginStoreId: storeId,
        deliveryMediaFormats: mediaFormats,
      }, controller.signal);
      if (controller.signal.aborted) return;
      const acceptedId = result.success && confirmedRunId(result.data);
      if (acceptedId) {
        setParams({ run: acceptedId }, { replace: true });
        clearPendingDelivery(pendingKey, previousRequest.current.id);
        return;
      }
      const code = result.error?.code;
      if (admissionRejected(code)) {
        clearPendingDelivery(pendingKey, previousRequest.current.id);
        setNotReady(code === 'RUNTIME_NOT_READY');
        setError(code === 'RUNTIME_NOT_READY'
          ? '上次未创建任务，资料已保留在本页。恢复接单后请手动开始。'
          : result.error?.message || '无法开始生成');
        return;
      }
      setError(result.error?.message || '暂时未收到确认，请保留资料，核对原任务后再试。');
      if (result.success || !code || ['DISCONNECTED', 'NETWORK_ERROR', 'TIMEOUT', 'UNKNOWN',
        'SERVER_UNAVAILABLE', 'SERVER_ERROR', 'INVALID_FORMAT'].includes(code)) {
        // Only query the original id, never POST from a recovery effect.
        setRecoveryAttempt(value => value + 1);
      }
    } finally {
      admission.current = undefined;
      startGuard.current = false;
      setStarting(false);
    }
  };

  return (
    <main className={pageClass}>
      <div className="mx-auto max-w-5xl">
        <header className="mb-6 flex flex-wrap items-center justify-between gap-4">
          <h1 className="text-2xl font-semibold">信息传递</h1>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-token-secondary">
            <Link className="inline-flex min-h-11 items-center underline md:min-h-6" target="_blank" rel="noopener noreferrer"
              title="在新标签页查看运行状态，当前页面保持打开"
              to={`/web-pages/opendesign${runId ? `?${new URLSearchParams({ run: runId, store: storeId })}` : ''}`}>OpenDesign 运行</Link>
            <Link className="inline-flex min-h-11 items-center underline md:min-h-6" to={writingKnowledgeHref(storeId)}>返回知识库</Link>
          </div>
        </header>
        {runId ? <DeliveryExecution key={JSON.stringify([actorId, storeId, runId])} runId={runId} storeId={storeId}
          initialDraft={initialDraft} onTransfer={setCarry} /> : recovering
          ? <p role="status">正在恢复上次开始的任务，请勿重复提交。核对工作区可能需要约半分钟。</p>
          : recoveryFailed
            ? <div role="alert">暂时无法确认上次生成是否已接单。<Button onClick={() => setRecoveryAttempt((n) => n + 1)}>重新查询原任务</Button></div>
            : <>
          {error && <div role="alert" className="mb-4 text-sm text-token-primary">{error}{!templates && <> <Button onClick={() => { setError(''); setCatalogAttempt((v) => v + 1); }}>重试</Button></>}</div>}
          {!templates && !error && <p role="status">正在读取平台模板</p>}
          {templates && !selected && <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
            <section className={cardClass} aria-label="平台模板">
              <h2 className="mb-4 text-lg font-semibold">选择平台模板</h2>
              <div className="grid gap-2">
                {templates.map((item) => (
                  <button key={item.id} type="button" aria-pressed={template?.id === item.id}
                    className="rounded-lg px-4 py-3 text-left hover-bg-soft aria-pressed:bg-token-nested"
                    onClick={() => { setTemplate(item); setView('example'); }}>
                    <strong>{item.title}</strong><span className="mt-1 block text-sm text-token-secondary">{item.useWhen}</span>
                  </button>
                ))}
              </div>
            </section>
            {template && <section className={cardClass}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="text-lg font-semibold">{template.title}</h2>
                <Button onClick={() => setSelected(true)}>使用模板</Button>
              </div>
              <SegmentPills<'example' | 'outline'> className="my-4" ariaLabel="模板预览" value={view} onChange={setView}
                options={[{ value: 'example', label: '完整示例' }, { value: 'outline', label: '骨架' }]} />
              <h3 className="mb-3 font-medium">{view === 'example' ? template.exampleTitle : '章节与填写说明'}</h3>
              <div className="grid gap-3">
                {template.sections.map((section) => (
                  <section key={section.title}>
                    <h4 className="font-medium">{section.title}</h4>
                    <p className="mt-1 text-sm leading-relaxed text-token-secondary">{view === 'example' ? section.example : section.purpose}</p>
                  </section>
                ))}
              </div>
            </section>}
          </div>}
          {selected && <section className={`${cardClass} relative min-h-[24rem]`}>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-lg font-semibold">{template?.title} · 添加资料</h2>
              <Button variant="secondary" disabled={starting} onClick={() => { setSelected(false); setError(''); }}>查看模板</Button>
            </div>
            <input ref={fileInput} type="file" multiple hidden accept={DESIGN_ATTACHMENT_ACCEPT.document} onChange={(event) => {
              if (event.currentTarget.files) uploads.addFiles(Array.from(event.currentTarget.files));
              event.currentTarget.value = '';
            }} />
            <fieldset disabled={starting || !speechAvailable} className="mb-4 flex flex-wrap gap-4 text-sm">
                <legend className="mb-2 font-medium">{template?.id === 'team-tutorial' ? '生成网页、动态图解和互动练习' : '生成网页与图文教程'}</legend>
                {(['audio', 'video'] as const).map((format) => (
                  <label key={format} className="flex gap-2"><input type="checkbox" checked={mediaFormats.includes(format)}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked;
                      setMediaFormats((current) => checked ? [...current, format] : current.filter((value) => value !== format));
                    }}
                  />{format === 'audio' ? '同时生成音频讲解' : '同时生成视频教程'}</label>
                ))}
                {(!canGenerateSpeech || speechAvailable === false) && <p className="w-full text-xs text-token-secondary">当前账号没有可用语音能力，可以先生成网页与图文教程。</p>}
              </fieldset>
            {/* 接单前仍是作者的待发资料。锁住编辑，不切换到工作台已发送的空输入框。 */}
            <fieldset className="min-w-0 max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11 max-md:[&_select]:min-h-11 max-md:[&_select]:text-base max-md:[&_textarea]:text-base" disabled={starting} aria-busy={starting} aria-label="本次生成的资料与要求">
              <WorkbenchComposer id="information-delivery-instruction" value={prompt} onChange={setPrompt}
                placeholder="想突出哪些信息？可留空"
                plusItems={[
                  { id: 'upload', title: '上传文件', description: '从设备选择文档', icon: Upload, onPick: () => fileInput.current?.click() },
                  { id: 'knowledge', title: '引用知识库', description: '选择你有权读取的文档', icon: Library, onPick: addKnowledge },
                ]}
                chips={chips} modelPicker={modelPicker} sendLabel="开始生成" sendDisabled={!canStart} onSend={() => void start()}
                sendDisabledReason={starting ? '正在核对资料和工作区' : admissionStatus.blocked ? admissionStatus.message
                  : uploads.busy ? '等待资料上传并读取完成' : modelPicker.selectionUnavailable ? '请重新选择可用模型' : '请添加可用资料'} />
            </fieldset>
            {admissionStatus.message && <p role="status" className="mt-3 text-sm">{admissionStatus.message}</p>}
            <p className="mt-2 text-xs text-token-secondary">{template?.id === 'team-tutorial' ? '上传资料后可生成网页、动态图解和角色判断练习。勾选视频教程即可生成配音视频。' : '上传资料后可生成网页和简报。'} 开始后可查看进度，随时补充要求。</p>
            {starting && <p role="status" className="mt-3 text-sm text-token-secondary">正在开始生成，先核对资料和 OpenDesign 工作区，接单后自动进入进度页。</p>}
            {showKnowledge && <ComposerSheet title="引用知识库" onClose={() => setShowKnowledge(false)}>
              <KnowledgeInlineBrowser recentEntries={recent} loadingRecent={loadingRecent} selectedEntries={knowledge}
                onChange={(items) => setKnowledge(items.slice(0, 3))} />
            </ComposerSheet>}
          </section>}
        </>}
      </div>
    </main>
  );
}

function DeliveryExecution({ runId, storeId, initialDraft, onTransfer }: {
  runId: string; storeId: string; initialDraft: string; onTransfer: (draft: LocalDraft) => void;
}) {
  const navigate = useNavigate();
  const [run, setRun] = useState<DesignArtifactRunSummary>();
  const [phase, setPhase] = useState('');
  const [progressLog, setProgressLog] = useState<DeliveryProgress[]>([]);
  const [error, setError] = useState('');
  const [streamDisconnected, setStreamDisconnected] = useState(false);
  const [reconnect, setReconnect] = useState(0);
  const [restarting, setRestarting] = useState(false);
  const [restartError, setRestartError] = useState('');
  const [restartBlocked, setRestartBlocked] = useState(false);
  const [fileState, setFileState] = useState<'reading' | 'ready' | 'unavailable'>('reading');
  const [files, setFiles] = useState<InformationDeliveryFile[]>([]);
  const [selectedFile, setSelectedFile] = useState('index.html');
  const [preview, setPreview] = useState<{ path: string; snapshot: string; text: string }>();
  const [fileError, setFileError] = useState('');
  const [fileRevision, setFileRevision] = useState(-1);
  const [correction, setCorrection] = useState(initialDraft);
  const [transferred, setTransferred] = useState(!!initialDraft);
  const [retryRejected, setRetryRejected] = useState(false);
  const [correctionError, setCorrectionError] = useState('');
  const [sendingCorrection, setSendingCorrection] = useState(false);
  const [sources, setSources] = useState<InformationDeliverySource[]>();
  const [sourceStatus, setSourceStatus] = useState('');
  const afterSeq = useRef(0);
  const previewVersion = useRef(-1);
  const correctionRequest = useRef<CorrectionRequest>();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const restartKey = useRef<string>();
  const author = useAuthStore(state => state.user?.userId);
  const retrySlot = `map-information-delivery-retry:${author}:${storeId}:${runId}`;
  const [course, setCourse] = useState<{ snapshot: string; text?: string; unavailable?: boolean }>();
  const hasRun = !!run;

  useEffect(() => {
    const controller = new AbortController();
    const fetchState = async (opening = false) => {
      let result = await getDesignArtifactRun(runId);
      // The submit receipt is final. A preview update can briefly return HTML on the first
      // status read. Recover only that GET before connecting the stream, never the POST.
      for (const [attempt, delay] of [800, 1600, 3200].entries()) {
        if (!opening || controller.signal.aborted || result.success
          || !['INVALID_FORMAT', 'NETWORK_ERROR', 'DISCONNECTED', 'TIMEOUT', 'SERVER_UNAVAILABLE'].includes(result.error?.code ?? '')) break;
        setPhase(`进度暂时不可用，正在重新读取本次任务（${attempt + 1}/3）`);
        await new Promise<void>(resolve => {
          const finish = () => {
            window.clearTimeout(timer);
            controller.signal.removeEventListener('abort', finish);
            resolve();
          };
          const timer = window.setTimeout(finish, delay);
          controller.signal.addEventListener('abort', finish, { once: true });
        });
        if (controller.signal.aborted) return null;
        result = await getDesignArtifactRun(runId);
      }
      if (controller.signal.aborted) return null;
      if (!result.success || result.data.runId !== runId || !result.data.deliveryTemplateId) {
        setError(result.success ? '这不是信息传递任务' : result.error?.message || '任务不可读');
        return null;
      }
      setRun(current => updateDelivery(current, result.data));
      // A read may restore the retry action. It must never create or bill a new run.
      if (result.data.runId === runId && result.data.retryInstruction && !result.data.deliveryArchive) {
        setRestartBlocked(false);
      }
      setPhase(result.data.phase);
      setError('');
      setStreamDisconnected(false);
      if (result.data.previewRevision != null) {
        previewVersion.current = result.data.previewRevision ?? -1;
        setFileRevision(previewVersion.current);
      }
      return result.data;
    };
    const observe = async () => {
      const initial = await fetchState(true);
      if (!initial || terminal(initial.status)) return;
      try {
        await streamDesignArtifactRun({
          runId, afterSeq: afterSeq.current, signal: controller.signal,
          onEvent: (event) => {
            if (!event.data || controller.signal.aborted) return;
            const sequence = Number(event.id);
            if (Number.isFinite(sequence)) afterSeq.current = Math.max(afterSeq.current, sequence);
            try {
              const data: { message?: string; phaseCode?: string; revision?: number } = JSON.parse(event.data);
              if (event.event === 'phase' && data.message) {
                setPhase(data.message);
                const entry = { code: data.phaseCode || data.message, message: data.message };
                setProgressLog((history) => {
                  const previous = history.at(-1);
                  if (entry.code === previous?.code) {
                    return entry.message === previous.message ? history : [...history.slice(0, -1), entry];
                  }
                  return [...history.slice(-9), entry];
                });
              }
              if (event.event === 'preview' && (data.revision ?? 0) > previewVersion.current) {
                previewVersion.current = data.revision ?? 0;
                setFileRevision(previewVersion.current);
              }
            } catch { /* The status endpoint remains authoritative. */ }
          },
        });
        if (controller.signal.aborted) return;
        const current = await fetchState();
        if (current && !terminal(current.status)) setStreamDisconnected(true);
      } catch {
        if (!controller.signal.aborted) setStreamDisconnected(true);
      }
    };
    void observe();
    return () => controller.abort();
  }, [runId, reconnect]);

  const done = run?.status.toLowerCase() === 'done';
  // A Done notification can arrive before the bytes of the final file.
  const resultHash = done ? run?.deliveryResultHash : undefined;
  // 待答通知可能先于文件。只展示同一次读取的稿件，不能把旧稿问题升级为本轮正式待答。
  const snapshot = JSON.stringify([runId, fileRevision, run?.deliveryCorrectionRevision, run?.deliveryWaitingSince, resultHash, reconnect]);
  const content = preview?.path === selectedFile && preview.snapshot === snapshot ? preview.text : undefined;
  const courseText = course?.snapshot === snapshot ? course.text : undefined;
  const failed = run?.status.toLowerCase() === 'error';
  const failureCode = run?.runtimeFailure?.code ?? run?.failureCode;
  const admission = useOpenDesignAdmission(failed && (retryRejected || failureCode === 'workspace_restart_unverified'
    || failureCode === 'cds_session_lost' || failureCode === 'agent_session_interrupted_by_cds_restart'));
  const cancelled = run?.status.toLowerCase() === 'cancelled';
  const stopped = failed || cancelled;
  const running = !!run && !terminal(run.status);
  const [mediaUpdate, setMediaUpdate] = useState<InformationDeliveryMedia[]>();
  const readyMedia = mediaUpdate ?? run?.deliveryMediaFiles ?? [];
  const mediaRequired = run?.deliveryMediaFormats ?? [];
  const waitingForMedia = mediaRequired.some((format) => !readyMedia.some((entry) => entry.format === format));
  useEffect(() => {
    if (!running) return;
    let active = true;
    const sync = () => void getDesignArtifactRun(runId).then((result) => {
      if (!active || !result.success || result.data.runId !== runId || !result.data.deliveryTemplateId) return;
      const latestRevision = result.data.previewRevision ?? -1;
      if (latestRevision > previewVersion.current) {
        previewVersion.current = latestRevision;
        setFileRevision(latestRevision);
      }
      setPhase(result.data.phase);
      setRun(current => updateDelivery(current, result.data));
    });
    const timer = window.setInterval(sync, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, [runId, running]);

  useEffect(() => {
    if (!hasRun) return;
    let active = true;
    setFileState('reading');
    setFileError('');
    const unavailable = (message: string) => {
      setFileState('unavailable');
      setFileError(message);
      setPreview(undefined);
      if (selectedFile === 'assets/delivery.json') setCourse(undefined);
      if (done) setFiles([]);
    };
    void readInformationDeliveryFiles(runId, selectedFile).then((result) => {
      if (!active) return;
      if (!result.success) {
        unavailable(result.error?.message || '文件读取失败');
        return;
      }
      const { files: available, content: text } = result.data;
      const file = available.find(item => item.path === selectedFile);
      if (done && (!text?.trim() || file?.draft !== false)) {
        unavailable('还没读到当前成品，请重连后再核对。');
        return;
      }
      setFileState('ready');
      setFiles(available);
      if (selectedFile === 'assets/delivery.json') setCourse({ snapshot, text: text ?? undefined });
      setPreview(text ? { path: selectedFile, snapshot, text } : undefined);
      if (available.length && !file) setSelectedFile(available[0].path);
    });
    return () => { active = false; };
  }, [runId, selectedFile, done, stopped, snapshot, hasRun]);

  const hasCourse = files.some(file => file.path === 'assets/delivery.json');
  useEffect(() => {
    if (!hasCourse) { setCourse(undefined); return; }
    if (selectedFile === 'assets/delivery.json') return;
    const controller = new AbortController();
    void readInformationDeliveryFiles(runId, 'assets/delivery.json', controller.signal).then(result => {
      if (!controller.signal.aborted) setCourse(result.success
        ? { snapshot, text: result.data.content ?? undefined }
        : { snapshot, unavailable: true });
    });
    return () => controller.abort();
  }, [runId, snapshot, hasCourse, selectedFile, done]);
  const courseDraft = files.find(file => file.path === 'assets/delivery.json')?.draft;
  const courseQuestions = useMemo(() => courseText ? parseCourse(courseText, courseDraft)?.openQuestions ?? [] : [],
    [courseText, courseDraft]);
  const questions = deliveryQuestions(run?.deliveryPendingBoundaries ?? [], courseQuestions);
  const boundaryActions = questions.filter(item => item.shortcut);
  const canCorrect = running && !run.deliveryCorrectionsClosedAt;
  const localDraft = !canCorrect && !!correction.trim();
  useEffect(() => {
    // A timed-out submission may only show up in a later readback.
    const submitted = correctionRequest.current;
    if (sendingCorrection || !submitted || !hasReceipt(run, runId, submitted)) return;
    correctionRequest.current = undefined;
    setCorrection(value => value.trim() === submitted.text ? '' : value);
    setCorrectionError('');
    setTransferred(false);
  }, [run, runId, sendingCorrection]);
  const questionError = canCorrect && run.deliveryWaitingSince && course?.snapshot === snapshot && course.unavailable
    ? '本轮待答问题读取失败，请重连后核对' : '';
  const answerBoundary = (label: string) => {
    const prefix = `恰好 ${label} 时，`;
    setCorrection(value => value.includes(prefix) ? value : (value.trim() ? value.trim() + '\n' : '') + prefix);
    document.getElementById('delivery-correction')?.focus();
  };
  const sendCorrection = async () => {
    const text = correction.trim();
    if (!text || !run || !canCorrect || sendingCorrection) return;
    if (correctionRequest.current?.text !== text) correctionRequest.current = { text, id: crypto.randomUUID(), revision: run.deliveryCorrectionRevision ?? 0 };
    setSendingCorrection(true);
    setCorrectionError('');
    try {
      const submitted = correctionRequest.current;
      const result = await addInformationDeliveryCorrection(runId, { ...submitted });
      if (!mounted.current) return;
      if (result.success && hasReceipt(result.data, runId, submitted)) {
        setRun(current => updateDelivery(current, result.data));
      } else {
        const current = await getDesignArtifactRun(runId);
        if (!mounted.current) return;
        if (current.success && current.data?.runId === runId && current.data.deliveryTemplateId)
          setRun(previous => updateDelivery(previous, current.data));
        if (!current.success || !hasReceipt(current.data, runId, submitted)) {
          if (['DELIVERY_CORRECTION_CONFLICT', 'DELIVERY_CORRECTION_CLOSED', 'DELIVERY_CORRECTION_PENDING']
            .includes(result.error?.code ?? '')) correctionRequest.current = undefined;
          setCorrectionError(result.error?.message || '暂时未收到补答确认，请保留内容并核对。');
          return;
        }
      }
      setCorrection(value => value.trim() === text ? '' : value);
      setTransferred(false);
      correctionRequest.current = undefined;
    } catch {
      setCorrectionError('暂时未收到补答确认，请保留内容并核对。');
    } finally {
      setSendingCorrection(false);
    }
  };

  // Older records have only a generic code and this fixed server-authored display string.
  // Map it for presentation only, never for recovery or admission.
  const legacySessionLost = (run?.runtimeFailure?.code ?? run?.failureCode) === 'open_design_execution_failed'
    && run?.phase === '网页生成失败：远端已经开始执行，但中途报错退出——CDS 执行会话已中断，当前任务无法继续生成。下一步：请用原资料重新发起，完成后再核对生成结果。';
  const emptyPreview = fileState === 'unavailable' ? '暂时无法预览，请重连后再查看'
    : fileState === 'reading' ? '正在读取文件'
      : stopped && files.length === 0 ? '本次没有可预览的文件，可查看原文快照。'
        : done || stopped ? '选择文件后预览' : '工作区写出首个文件后即可预览';
  const fileList = files.length ? files : content ? [{ path: 'index.html', mediaType: 'text/html', draft: !done }] : [];
  const [revisionNote, setRevisionNote] = useState('');
  const revisionPanel = useRef<HTMLDetailsElement>(null);
  const [archived, setArchived] = useState(false);
  const restartingNow = useRef(false);
  const [archiving, setArchiving] = useState(false);
  // A lost acknowledgement must still be retrievable with the original request ID.
  const retryUnavailable = admission.blocked && !restartKey.current && !pendingRetry(retrySlot);
  const restart = async (revise = false) => {
    if (restartingNow.current || archiving || sendingCorrection || (!revise && (restartBlocked || retryUnavailable))) return;
    const note = revisionNote.trim();
    const review = revise && note && done && run?.deliveryResultHash && !archived && !run.deliveryArchive
      ? { resultHash: run.deliveryResultHash, correction: note }
      : undefined;
    if (revise && !review) return;
    restartingNow.current = true;
    setRestarting(true);
    setRestartError('');
    try {
      let reviewKey = '';
      if (review) {
        // Retrying the same revision after a reload must not bill a second generation.
        const input = JSON.stringify([author, storeId, runId, review.resultHash, note]);
        const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
        reviewKey = 'delivery-review:' + Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('');
      } else {
        try { restartKey.current ??= sessionStorage.getItem(retrySlot) ?? undefined; } catch { /* Memory still protects retries. */ }
        restartKey.current ??= `information-delivery:${crypto.randomUUID()}`;
        try { sessionStorage.setItem(retrySlot, restartKey.current); } catch { /* Storage is optional. */ }
      }
      const response = review
        ? await restartDesignArtifactRun(runId, reviewKey, review)
        : await restartDesignArtifactRun(runId, restartKey.current!);
      if (!mounted.current) return;
      const nextId = response.success && (!response.data?.restartedFromRunId || response.data.restartedFromRunId === runId)
        && confirmedRunId(response.data);
      const accepted = nextId && nextId !== runId;
      const code = response.error?.code;
      if (!review && restartKey.current && (accepted || admissionRejected(code))) {
        clearPendingDelivery(retrySlot, restartKey.current);
        restartKey.current = undefined;
      }
      if (accepted) {
        if (!review && correction.trim()) onTransfer({ owner: author, store: storeId, destination: nextId, text: correction });
        navigate({ search: `?run=${encodeURIComponent(nextId)}` });
      } else if (!review && code === 'DESIGN_ARTIFACT_NOT_RESTARTABLE') {
        setRestartBlocked(true);
      } else if (admissionRejected(code) || code === 'DESIGN_ARTIFACT_RESTART_INPUT_MISSING'
        || code === 'PERMISSION_DENIED' || code === 'DESIGN_ARTIFACT_RESTART_CONFLICT') {
        if (!review && code === 'RUNTIME_NOT_READY') setRetryRejected(true);
        setRestartError(response.error?.message || '暂时无法开始，请核对任务');
      } else setRestartError('暂时未收到确认。请保留本次内容，重试会沿用同一个请求编号。');
    } catch {
      setRestartError('暂时未收到确认，请保留本次内容并重试。');
    } finally { restartingNow.current = false; setRestarting(false); }
  };
  // A late stream error must not offer to reconnect a finished task or mask a file read failure.
  const readError = error || fileError || questionError
    || (running && streamDisconnected ? '进度连接已断开，可以继续查看这次任务' : '');
  if (!hasRun && error) return <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
    {error}
    <Button variant="secondary" onClick={() => { setError(''); setReconnect(v => v + 1); }}>重试</Button>
  </div>;
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
      <section className={cardClass}>
        <h2 className="text-lg font-semibold">{done ? (waitingForMedia ? '网页和图文教程已就绪，正在生成讲解' : '生成结果') : failed ? '生成未完成' : cancelled ? '生成已取消' : '生成进度'}</h2>
        {!stopped && <p role="status" className="my-3 text-sm text-token-secondary">{phase || '正在读取任务'}</p>}
        {cancelled && <p role="status" className="my-3 text-sm text-token-secondary">本次任务已停止，已写出的草稿仅供查看。</p>}
        {run?.deliveryWorkspaceRestartedAt && <p className="mb-3 text-sm text-token-secondary">
          CDS 重启后，系统已尝试用原资料恢复生成。{running && '请继续查看本任务，无需重复提交。'}
        </p>}
        {run?.resolvedModel && <p className="mb-4 text-xs text-token-secondary">
          {run.resolvedModel}{run.resolvedPlatform ? ` · ${run.resolvedPlatform}` : ''}
        </p>}
        {localDraft && <section aria-label="待处理的补答" className="mb-4 grid gap-2 rounded-lg bg-token-nested p-3 text-sm">
          <h3 className="font-medium">{sendingCorrection ? '正在核对补答回执' : '补答草稿 · 未提交或尚未确认'}</h3>
          <textarea aria-label="补答草稿" readOnly rows={3} value={correction} onFocus={event => event.currentTarget.select()}
            className="w-full rounded-lg border border-token-subtle bg-transparent p-2" />
          {correctionError && <p role="alert">{correctionError}</p>}
          <p className="text-xs text-token-secondary">仅保留在本页，离开或刷新前请复制。请对照已收到的纠正，避免重复提交。</p>
          {done && !sendingCorrection && !archived && !run?.deliveryArchive && run?.deliveryResultHash && <div className="flex flex-wrap gap-2">
            <Button variant="secondary" disabled={!!revisionNote.trim() || restarting} onClick={() => {
              setRevisionNote(correction);
              setCorrection('');
              if (revisionPanel.current) revisionPanel.current.open = true;
              document.getElementById('revise-delivery')?.focus();
            }}>填入修订意见</Button>
            <Button variant="secondary" disabled={restarting} onClick={() => setCorrection('')}>舍弃这条草稿</Button>
          </div>}
        </section>}
        {failed && run && <div className="mb-4 grid gap-2 text-sm">
          <p role="alert">{runtimeFailureRecoveryMessage(legacySessionLost ? { failureCode: 'cds_session_lost' } : run, 'generate')}</p>
          {admission.message && <p role="status">当前接单状态 · {admission.message}</p>}
          {!!files.length && <p>已写出的草稿仅供核对，不能作为成品归档。</p>}
          {restartBlocked || !run.retryInstruction?.trim() || run.deliveryArchive ? <>
            <p>当前不能用原资料重试。可先核对任务状态，或返回知识库重新选择资料。</p>
            <Button variant="secondary" onClick={() => setReconnect(v => v + 1)}>重新核对任务</Button>
          </> : <>
            <p>本次已结束，不会自动重发。重试会用原资料和已收到的纠正创建新任务，可能计费。</p>
            {localDraft && !sendingCorrection && <p>重试时，草稿会带到新任务，仍需你核对后发送。</p>}
            <Button variant="secondary" disabled={restarting || sendingCorrection || retryUnavailable} onClick={() => void restart()}>
              {restarting ? '正在重试' : '用原资料和作者纠正重试'}
            </Button>
          </>}
          {restartError && <p role="alert">{restartError}</p>}
        </div>}
        {progressLog.length > 1 && <details className="mb-4 text-sm">
          <summary className="cursor-pointer py-3 md:py-1 font-medium">执行记录</summary>
          <ol className="mt-2 grid list-decimal gap-1 pl-5 text-xs text-token-secondary" aria-label="执行记录">
            {progressLog.map((entry, index) => <li key={`${index}-${entry.code}`}>{entry.message}</li>)}
          </ol>
        </details>}
        {readError && <div role="alert" className="mb-4 text-sm">{readError} <Button variant="secondary" onClick={() => setReconnect((v) => v + 1)}>重连</Button></div>}
        {!!run?.deliveryCorrections?.length && <ol aria-label="作者纠正" className="mb-4 grid gap-2">
          {run.deliveryCorrections.map((message) => <li key={message.id} className="rounded-lg border border-token-subtle p-3 text-sm">
            <span className="block text-xs text-token-secondary">
              {message.revision <= (run.deliveryAppliedRevision ?? 0) ? '已应用，查看修订文件' : stopped || done ? '已收到，本次未应用' : '已收到，等待执行轮次应用'}
            </span>
            <p className="whitespace-pre-wrap break-words">{message.text}</p>
          </li>)}
        </ol>}
        {canCorrect && <form className="mb-4 grid gap-2" onSubmit={(event) => {
          event.preventDefault();
          void sendCorrection();
        }}>
          {!!questions.length && <section aria-label={run.deliveryWaitingSince ? '待作者裁定' : '草稿核对中'} className="rounded-lg bg-token-nested p-3 text-sm">
            <h3 className="mb-1 font-medium">{run.deliveryWaitingSince ? '请核对后补答' : '正在核对草稿，可随时纠正'}</h3>
            <ol className="ml-5 list-decimal space-y-2">
              {questions.filter(item => !item.shortcut).map(({ text, boundary }, index) => <li key={boundary ?? index}>
                {text}
                {boundary && <button type="button" className="ml-2 min-h-11 underline md:min-h-6" disabled={sendingCorrection} onClick={() => answerBoundary(boundary)}>补答此项</button>}
              </li>)}
            </ol>
            {!!boundaryActions.length && <div role="group" aria-label="原文未明确的数量处理" className="mt-3 border-t border-token-subtle pt-2">
              <p className="text-xs text-token-secondary">以下数量的处理方式仍待确认。点选数量，补充做法后一起发送。</p>
              <div className="flex flex-wrap gap-2">
                {boundaryActions.map(({ boundary, text }) => boundary && <button key={boundary} type="button"
                  className="min-h-11 max-w-full break-words text-left underline md:min-h-7"
                  disabled={sendingCorrection} onClick={() => answerBoundary(boundary)}>{text}</button>)}
              </div>
            </div>}
          </section>}
          <label htmlFor="delivery-correction" className="text-sm font-medium">给这次生成补答或纠正</label>
          {transferred && !!correction && <p className="text-xs text-token-secondary">已带入上次的补答草稿，请核对后再发送。</p>}
          <p className="text-xs text-token-secondary">归档后有权读者能查看补答和纠正全文，请勿填写敏感信息或内部路径。</p>
          <textarea id="delivery-correction" className="rounded-lg border border-token-subtle bg-transparent p-2"
            readOnly={sendingCorrection} value={correction} onChange={(event) => {
              setTransferred(false);
              setCorrection(event.currentTarget.value);
            }} maxLength={1000} rows={3} />
          <Button type="submit" disabled={sendingCorrection || !correction.trim()}>{sendingCorrection ? '正在提交' : '发送纠正'}</Button>
          {correctionError && <p role="alert" className="text-sm">{correctionError}</p>}
        </form>}
        <nav aria-label="生成文件" className="grid gap-2">
          {fileList.map((file) => <Button key={file.path} variant="secondary" aria-pressed={selectedFile === file.path}
            onClick={() => setSelectedFile(file.path)}>
            <FileText size={15} /> {fileLabels[file.path] || file.path} {file.draft ? ' · 草稿' : ' · 已就绪'}
          </Button>)}
        </nav>
        {hasRun && <section className="mt-5">
          <Button variant="secondary" aria-expanded={!!sources} disabled={sourceStatus === '正在读取原文'}
            onClick={() => {
              if (sources) { setSources(undefined); return; }
              setSourceStatus('正在读取原文');
              void readInformationDeliverySources(runId).then((result) => {
                if (result.success) { setSources(result.data.sources); setSourceStatus(''); }
                else setSourceStatus(result.error?.message || '原文暂不可读');
              });
            }}>
            <Library size={15} /> 原文快照
          </Button>
          {sourceStatus && <p className="mt-2 text-sm text-token-secondary" role="status">{sourceStatus}</p>}
          {sources && <DeliverySources sources={sources} />}
        </section>}
        {done && run?.deliveryResultHash && !run.deliveryArchive && !archived && (
          <details ref={revisionPanel} className="mt-4 rounded-lg border border-token-subtle p-3 text-sm">
            <summary className="cursor-pointer py-3 md:py-1 font-medium">有内容需要纠正</summary>
            <label htmlFor="revise-delivery" className="mt-3 block">哪里和原文或你的裁定不一致？</label>
            <textarea id="revise-delivery" className="mt-2 w-full rounded-lg border border-token-subtle bg-transparent p-2"
              disabled={restarting || archiving} rows={3} maxLength={1000} value={revisionNote}
              onChange={event => setRevisionNote(event.currentTarget.value)} />
            <p className="my-2 text-xs text-token-secondary">用原资料、之前的裁定和这条纠正重新生成。原版保留，新版需重新核对后才能归档。归档后有权读者能看到纠正全文。</p>
            <Button disabled={restarting || archiving || localDraft || !revisionNote.trim()} variant="secondary" onClick={() => void restart(true)}>
              {restarting ? '正在创建修订版' : '保留原版并修订'}
            </Button>
            {restartError && <p role="alert">{restartError}</p>}
          </details>
        )}
        {done && waitingForMedia && run?.deliveryResultHash && <PrepareDeliveryMedia key={JSON.stringify([author, storeId, runId, run.deliveryResultHash])} storeId={storeId} runId={runId}
          resultHash={run.deliveryResultHash} onReady={setMediaUpdate} />}
        {done && run?.deliveryResultHash && !waitingForMedia && !sendingCorrection && !localDraft && !revisionNote.trim() && (
          <DeliveryArchiveForm key={run.deliveryResultHash} storeId={storeId} run={run}
            fileReady={fileState === 'ready' && Boolean(content)} onArchiving={setArchiving}
            onArchived={() => { setArchived(true); setRevisionNote(''); }} />
        )}
      </section>
      <section className={cardClass} aria-label="文件预览">
        {readyMedia.length > 0 && <DeliveryMediaPreview storeId={storeId} runId={runId} media={readyMedia} course={courseText} />}
        {content ? <InformationDeliveryWorkFile path={selectedFile} content={content}
          draft={fileList.find(file => file.path === selectedFile)?.draft}
          questionsInForm={canCorrect && courseQuestions.length > 0 && content === courseText} />
          : <p className="flex items-center gap-2 text-sm text-token-secondary"><BookOpen size={16} /> {emptyPreview}</p>}
      </section>
    </div>
  );
}

function PrepareDeliveryMedia({ storeId, runId, resultHash, onReady }: {
  storeId: string; runId: string; resultHash: string; onReady: (media: InformationDeliveryMedia[]) => void;
}) {
  const voiceKey = `map-delivery-profile:${runId}:${resultHash}`;
  const [profileId, setProfileId] = useState(() => {
    try { return sessionStorage.getItem(voiceKey) ?? ''; } catch { return ''; }
  });
  const [alternatives, setAlternatives] = useState<{ id: string; name: string }[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState('正在读取讲解脚本');
  const [error, setError] = useState('');
  const [retryPart, setRetryPart] = useState<{ key: string; retry: number; label: string }>();
  const actor = useAuthStore(state => state.user?.userId);
  const [progress] = useState(() => deliveryVoiceProgress(JSON.stringify([actor, storeId, runId, resultHash])));
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const prepare = async () => {
      try {
        const courseFile = await readInformationDeliveryFiles(runId, 'assets/delivery.json');
        if (!active) return;
        const course = courseFile.success && courseFile.data.content ? parseCourse(courseFile.data.content) : null;
        if (!course || !course.chapters.length) throw new Error('无法读取已确认的讲解脚本');
        const capabilities = await getSpeechCapabilities();
        if (!active) return;
        if (!capabilities.success) throw new Error('暂时无法检查可用语音配置，请重试');
        const options = capabilities.data.profiles.filter(item => item.available && item.formats.includes('mp3'));
        const pinned = progress.profile();
        const matching = options.find(item => pinned
          ? item.id === pinned.id && item.revision === pinned.revision
          : profileId ? item.id === profileId : item.isDefault);
        const profile = pinned ?? matching;
        const plan = (item: Pick<typeof options[number], 'maxTextChars' | 'dailyCharacterQuota'>) => {
          try {
            const parts = course.chapters.map(chapter => deliveryNarrationParts(chapter.narration, item.maxTextChars));
            if (parts.flat().length <= 240 && parts.flat().reduce((n, text) => n + Array.from(text).length, 0) <= item.dailyCharacterQuota)
              return parts;
          } catch { /* This profile cannot represent the complete narration. */ }
          return null;
        };
        const parts = profile && plan(profile);
        if (!profile || !parts) {
          const candidates = options.filter(item => item.id !== profile?.id && plan(item));
          setAlternatives(candidates.map(({ id, name }) => ({ id, name })));
          throw new Error(candidates.length
            ? '当前语音配置无法合成完整讲稿。请确认改用以下配置后再配音。'
            : '当前没有能合成完整讲稿的语音配置。请恢复语音能力或提高单次字数和每日额度后重试，成品已保留。');
        }
        setAlternatives([]);
        const ids: string[] = [];
        for (const [index, chapter] of course.chapters.entries()) {
          for (const [part, text] of parts[index].entries()) {
            if (!active) return;
            const position = `第 ${index + 1} / ${course.chapters.length} 章 · 第 ${part + 1} / ${parts[index].length} 段`;
            setPhase(`正在配音 · ${position}`);
            const key = `map-delivery-${runId}-${resultHash}-${profile.id}-${profile.revision}-${index}-${part}`;
            const confirmed = progress.read(key);
            let retry = Number(confirmed || 0);
            if (!confirmed) {
              // 旧版在失败时就写入下一序号，升级后不能视作已批准重配。
              try { retry = Number(sessionStorage.getItem(key)); } catch { /* 初次提交沿用固定编号。 */ }
              if (retry > 0) {
                setRetryPart({ key, retry, label: '确认重试配音（可能计费）' });
                throw new Error(`${position} · 上次配音未确认完成，请先核对是否需要重试`);
              }
            }
            if (!Number.isSafeInteger(retry) || retry < 0) throw new Error('无法核对上次配音的请求序号');
            const clientRequestId = `${key}-${retry}`;
            const resume = { key, retry, label: '重试提交当前段（可能计费）' };
            let id = progress.read(clientRequestId);
            if (id === 'awaiting-receipt') {
              setRetryPart(resume);
              throw new Error(`${position} · 尚未收到配音任务编号。重试将使用上次的请求编号。`);
            }
            if (id && progress.completed.has(id)) {
              ids.push(id);
              continue;
            }
            let initial;
            if (!id) {
              if (!matching) {
                setAlternatives(options.filter(item => plan(item)).map(({ id, name }) => ({ id, name })));
                throw new Error('语音配置已变化。已配音的部分会保留，选用新配置将从头配音，可能计费。');
              }
              progress.pin(profile);
              progress.write(clientRequestId, 'awaiting-receipt');
              setRetryPart(resume);
              const started = await generateSpeech({
                waitForProviderWindow: true,
                text, title: chapter.title, format: 'mp3', profileId: profile.id, profileRevision: profile.revision, clientRequestId,
              });
              if (!active) return;
              if (!started.success || !started.data?.id) {
                throw new Error(`${position} · ${started.error?.message || '未能确认配音任务编号'}`);
              }
              setRetryPart(undefined);
              id = started.data.id;
              initial = started.data;
              progress.write(clientRequestId, id);
            }
            const voice = await waitForDeliveryVoice(id, initial, position, controller.signal, setPhase);
            if (!active || !voice) return;
            if (voice.status !== 'completed') {
              if (voice.status === 'failed' || voice.status === 'cancelled') {
                setRetryPart({ key, retry: retry + 1, label: '重新配音当前段（可能计费）' });
              }
              throw new Error(`${position} · ${voice.errorMessage || voice.stage || '配音未完成'}`);
            }
            progress.completed.add(id);
            ids.push(id);
          }
        }
        if (!active) return;
        setPhase('正在按章节合成已选媒体');
        const result = await assembleInformationDeliveryMedia(storeId, runId, ids);
        if (!active) return;
        if (!result.success) throw new Error(result.error?.message || '讲解未合成');
        onReady(result.data.media);
      } catch (error) {
        if (active) setError(error instanceof Error ? error.message : '讲解暂时未完成');
      }
    };
    void prepare();
    return () => { active = false; controller.abort(); };
  }, [attempt, onReady, resultHash, runId, storeId, profileId, progress]);
  return <div className="mt-4 rounded-lg bg-token-nested p-3 text-sm">
    {error ? <div className="grid gap-2">
      <p role="alert">{error}</p>
      {alternatives.map(item => <Button key={item.id} variant="secondary" onClick={() => {
        try { sessionStorage.setItem(voiceKey, item.id); } catch { /* Memory still preserves this choice. */ }
        progress.write('profile', '');
        setAlternatives([]);
        setAttempt(value => value + 1);
        setError('');
        setProfileId(item.id);
      }}>用「{item.name}」配音</Button>)}
      <Button variant="secondary" onClick={() => {
        if (retryPart) {
          progress.write(retryPart.key, String(retryPart.retry));
          const request = `${retryPart.key}-${retryPart.retry}`;
          if (progress.read(request) === 'awaiting-receipt') progress.write(request, '');
          setRetryPart(undefined);
        }
        setError('');
        setAttempt(value => value + 1);
      }}>{retryPart?.label ?? '继续查看讲解进度'}</Button>
    </div>
      : <p role="status">{phase}</p>}
  </div>;
}

function DeliveryArchiveForm({ storeId, run, fileReady, onArchiving, onArchived }: {
  storeId: string; run: DesignArtifactRunSummary; fileReady: boolean;
  onArchiving: (busy: boolean) => void; onArchived: () => void;
}) {
  const [choice, setChoice] = useState<InformationDeliveryTarget>('knowledge-base');
  const reserved = run.deliveryArchive;
  const target = reserved?.target ?? choice;
  const [confirmed, setConfirmed] = useState(false);
  const [shareUploads, setShareUploads] = useState(false);
  const sharing = reserved?.canShareUploads ?? shareUploads;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [path, setPath] = useState(run.deliveryArchive?.artifactId
    ? `/document-store/${encodeURIComponent(run.deliveryArchive.storeId)}/delivery/${encodeURIComponent(run.runId)}/read`
    : '');
  const [artifactId, setArtifactId] = useState(run.deliveryArchive?.artifactId);
  // Keep destination and permissions when switching tabs in the same version.
  if (!fileReady && !path && !busy) return null;
  const submit = async () => {
    if (!fileReady || !confirmed || !run.deliveryResultHash || busy) return;
    setBusy(true);
    onArchiving(true);
    setError('');
    try {
      const result = await archiveInformationDelivery(run.deliveryArchive?.storeId ?? storeId, run.runId, {
        target, resultHash: run.deliveryResultHash, authorConfirmed: confirmed, canShareUploads: sharing,
      });
      if (result.success) {
        onArchived();
        setChoice(result.data.target);
        setPath(result.data.readerPath);
        setArtifactId(result.data.artifactId);
      }
      else setError(result.error?.message || '归档未完成');
    } finally {
      setBusy(false);
      onArchiving(false);
    }
  };
  return <section className="mt-6 grid gap-3 border-t border-t-token-subtle pt-4">
    <h3 className="font-semibold">{path ? '已归档' : '确认并归档'}</h3>
    {path ? <div className="grid gap-2 text-sm">
      <Link className="inline-flex min-h-11 items-center underline md:min-h-6" to={path}>打开已归档成品</Link>
      {target === 'web-hosting' && artifactId && <Link className="inline-flex min-h-11 items-center underline md:min-h-6" to={`/web-pages?openSite=${encodeURIComponent(artifactId)}`}>在网页托管查看归档入口</Link>}
    </div> : <>
      {reserved && <p role="status" className="text-sm">上次已确认交付去向和原件权限，核对后可继续归档。</p>}
      <label className="grid gap-1 text-sm">交付去向
        <select className="rounded-lg border border-token-subtle bg-[var(--bg-base)] px-3 py-2" disabled={busy || !!reserved} value={target} onChange={(event) => setChoice(event.currentTarget.value as InformationDeliveryTarget)}>
          <option value="knowledge-base">知识库</option>
          <option value="web-hosting">网页托管</option>
        </select>
      </label>
      <p className="text-xs text-token-secondary">{run.uploadedSources?.length && !sharing
        ? '本次有上传资料。当前设置下只有你能打开成品。'
        : '接收者需有当前知识库和引用来源的访问权限。'}</p>
      {!!run.uploadedSources?.length && <label className="flex items-start gap-2 text-sm"><input className="mt-1" type="checkbox" disabled={busy || !!reserved} checked={sharing}
        onChange={(event) => setShareUploads(event.currentTarget.checked)} />允许有权读本库和引用来源的人查阅成品及我上传的原文快照</label>}
      {Boolean(run.deliveryAppliedRevision) && <p className="text-xs text-token-secondary">接收者会先看到已应用的补答。请核对开头的行动和例外，确认旧要求已标明。</p>}
      <label className="flex items-start gap-2 text-sm"><input className="mt-1" type="checkbox" disabled={busy} checked={confirmed}
        onChange={(event) => setConfirmed(event.currentTarget.checked)} />我已核对这版成品和来源</label>
      <Button variant="primary" onClick={() => void submit()} disabled={!confirmed || busy}>{busy ? '正在归档' : reserved ? '继续归档' : '归档'}</Button>
      {error && <p role="alert" className="text-sm">{error}</p>}
    </>}
  </section>;
}

export function InformationDeliveryReaderPage() {
  useApplyDocumentTheme(useLocation().pathname);
  const { storeId = '', runId = '' } = useParams();
  const actorId = useAuthStore(state => state.user?.userId);
  return <InformationDeliveryReader key={JSON.stringify([actorId, storeId, runId])} storeId={storeId} runId={runId} />;
}

// 只读同一归档的授权响应。已有正文和旧引文保持原样，不从补答文本推测哪些条件失效。
function ReaderDecisions({ decisions, onSources }: {
  decisions: InformationDeliveryArchive['authorDecisions'];
  onSources?: () => void;
}) {
  if (!decisions?.length) return null;
  const current = [...decisions].sort((a, b) => b.revision - a.revision);
  const title = '作者裁定与补充' + (current.length > 1 ? '（最新在前）' : '');
  const list = <ol tabIndex={0} aria-label="本版补答原话"
    className="grid max-h-[36dvh] gap-3 overflow-y-auto rounded-sm [overflow-wrap:anywhere]">
    {current.map(item => <li key={item.id} className="min-w-0">
      {current.length > 1 && <span className="text-xs text-token-secondary">第 {item.revision} 次补充</span>}
      <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{item.text}</p>
    </li>)}
  </ol>;
  if (!onSources) return <section aria-label="作者裁定" className="my-4 border-b border-token-subtle pb-4">
    <h3 className="mb-2 font-semibold">{title}</h3>
    {list}
  </section>;
  return <details open aria-label="已应用的作者裁定" className="mt-4 rounded-xl border border-token-subtle bg-token-nested px-4 text-sm">
    <summary className="cursor-pointer py-3 font-semibold">{title}</summary>
    <div className="mb-2 flex items-center justify-between gap-3 text-xs text-token-secondary">
      <span>同一事项以最新明确裁定为准，其他条件仍保留。</span>
      <button type="button" className="min-h-11 shrink-0 text-sm text-token-primary underline md:min-h-8" onClick={onSources}>核对原文</button>
    </div>
    <div className="pb-4">{list}</div>
  </details>;
}

type OpenChapter = (entry: InformationDeliveryMedia, index: number) => void;

function InformationDeliveryReader({ storeId, runId }: { storeId: string; runId: string }) {
  const [result, setResult] = useState<InformationDeliveryArchive>();
  const [error, setError] = useState('');
  const [view, setView] = useState<'course' | 'web' | 'sources'>('course');
  const sourcesHeading = useRef<HTMLHeadingElement>(null);
  const openChapter = useRef<OpenChapter>(null);
  const [reading, setReading] = useState<{ index: number }>();
  const [passages, setPassages] = useState<SourcePassage[]>([]);
  const showSources = (basis: string[] = []) => {
    setPassages(result ? resolveCitations(result.sources, basis) : []);
    setView('sources');
  };
  const lesson = useMemo(() => result && interactiveCourse(result.course), [result]);
  const readChapter = (index: number) => {
    setView('course');
    setReading({ index });
  };
  useEffect(() => {
    if (view === 'sources' && !passages.length) sourcesHeading.current?.focus();
  }, [view, passages]);
  useEffect(() => {
    let active = true;
    void readInformationDeliveryArchive(storeId, runId).then((response) => {
      if (!active) return;
      if (response.success) setResult(response.data);
      else setError(response.error?.message || '成品暂时无法打开');
    });
    return () => { active = false; };
  }, [storeId, runId]);
  if (result && lesson?.chapters.length && !lesson.openQuestions.length) {
    return <GuidedReader storeId={storeId} runId={runId} result={result} lesson={lesson} />;
  }
  return <main className={pageClass}>
    <div className="mx-auto max-w-4xl">
      <Link className="inline-flex min-h-11 items-center text-sm text-token-secondary underline md:min-h-6" to={writingKnowledgeHref(storeId)}>返回知识库</Link>
      {error && <p role="alert" className="mt-4">{error}</p>}
      {!result && !error && <p role="status" className="mt-4">正在读取成品</p>}
      {result && <div className="mt-4">
        <h1 className="text-2xl font-semibold">{result.title || '信息传递'}</h1>
        {view !== 'sources' && <ReaderDecisions decisions={result.authorDecisions} onSources={() => showSources()} />}
        {!!result.media?.length && <DeliveryMediaPreview storeId={storeId} runId={runId} media={result.media} course={result.course}
          chapterControl={openChapter} onReadChapter={readChapter} />}
        <SegmentPills<'course' | 'web' | 'sources'> className="my-4" ariaLabel="成品阅读方式" value={view} onChange={next => { setReading(undefined); setPassages([]); setView(next); }}
          options={[{ value: 'course', label: '按教程阅读' }, { value: 'web', label: '浏览网页' }, { value: 'sources', label: '查看原文' }]} />
        <section className={cardClass}>
          {view === 'course' && <CoursePreview content={result.course} onOpenSources={showSources}
            reading={reading} media={result.media ?? undefined} onOpenChapter={(entry, index) => openChapter.current?.(entry, index)} />}
          {view === 'web' && <DeliveryHtml content={result.html} />}
          {view === 'sources' && <>
            <h2 ref={sourcesHeading} tabIndex={-1} className="text-lg font-semibold">原文与作者裁定</h2>
            <ReaderDecisions decisions={result.authorDecisions} />
            <DeliverySources sources={result.sources} passages={passages} />
          </>}
        </section>
      </div>}
    </div>
  </main>;
}

// MAP 视频以 12 fps 合成。封装 AAC 后首个画面比章节标记晚约 21 ms，
// 暂停时精确跳到标记会留在上一张卡片。只在主动跳章和恢复时进入首帧，
// 不移动音频、字幕边界或自动播放时间轴，也不改变已归档的文件。
function deliverySeekTime(entry: InformationDeliveryMedia, index: number) {
  const chapter = entry.chapters[index];
  if (!chapter) return 0;
  if (entry.format !== 'video' || index === 0) return chapter.start;
  const end = Math.min(
    chapter.start + chapter.duration,
    entry.chapters[index + 1]?.start ?? Infinity,
    chapter.cues?.[1]?.start ?? Infinity,
  );
  const halfFrame = 1 / (2 * 12);
  return chapter.start + Math.min(halfFrame, Math.max(0, end - chapter.start) / 2);
}

function useDeliveryPlayer(storeId: string, runId: string) {
  const [selected, setSelected] = useState<InformationDeliveryMedia>();
  const [status, setStatus] = useState('');
  const [loading, setLoading] = useState(false);
  const [url, setUrl] = useState('');
  const [time, setTime] = useState(0);
  const player = useRef<HTMLMediaElement | null>(null);
  const request = useRef(0);
  useEffect(() => () => { request.current += 1; }, []);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  const startAt = useRef(0);
  const open = useCallback(async (entry: InformationDeliveryMedia, index = 0) => {
    const current = ++request.current;
    setUrl('');
    startAt.current = deliverySeekTime(entry, index);
    setTime(startAt.current);
    setSelected(entry);
    setLoading(true);
    setStatus('正在读取媒体');
    try {
      const result = await downloadInformationDeliveryMedia(storeId, runId, entry.format);
      if (current !== request.current) return;
      setUrl(URL.createObjectURL(result.blob));
      setStatus('');
    } catch (error) {
      if (current === request.current) setStatus(error instanceof Error ? error.message : '无法读取媒体');
    } finally {
      if (current === request.current) setLoading(false);
    }
  }, [storeId, runId]);
  const restoreTime = (element: HTMLMediaElement) => {
    if (startAt.current > 0) element.currentTime = startAt.current;
    startAt.current = 0;
  };
  const seek = (entry: InformationDeliveryMedia, index: number) => {
    if (!entry.chapters[index]) return;
    const target = deliverySeekTime(entry, index);
    startAt.current = target;
    if (player.current) player.current.currentTime = target;
    setTime(target);
  };
  const mediaFailed = (element: HTMLMediaElement) => {
    if (player.current !== element) return;
    setUrl('');
    setStatus('无法播放，请重新打开或选择其他形式。');
  };
  const chapterAt = (seconds: number) => selected?.chapters.reduce((last, chapter, index) =>
    writingMediaTimeReached(seconds, chapter.start) ? index : last, -1) ?? -1;
  const active = chapterAt(time);
  // timeupdate can be one chapter behind a playing element at a boundary.
  const currentChapter = () => {
    const element = player.current;
    return element && element.readyState >= 1 && !element.error ? chapterAt(element.currentTime) : active;
  };
  const syncTime = () => {
    if (player.current && player.current.readyState >= 1) setTime(player.current.currentTime);
  };
  const pause = (force = false) => {
    if (player.current && (force || !player.current.paused)) player.current.pause();
    syncTime();
  };
  const renderPlayer = (videoClass = 'max-h-[60vh] w-full rounded-lg') => !url ? null : (selected?.format === 'video'
      ? <video className={videoClass} controls playsInline src={url}
          onError={event => mediaFailed(event.currentTarget)}
          ref={(element) => { player.current = element; }} onLoadedMetadata={event => restoreTime(event.currentTarget)}
          onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)} />
      : <audio className="w-full" controls src={url}
          onError={event => mediaFailed(event.currentTarget)}
          ref={(element) => { player.current = element; }} onLoadedMetadata={event => restoreTime(event.currentTarget)}
          onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)} />);
  return { selected, status, loading, url, time, active, currentChapter, pause, open, seek, renderPlayer };
}

type LessonMode = InformationDeliveryFormat | 'steps';
type ReaderMode = LessonMode | 'web' | 'sources';

function GuidedReader({ storeId, runId, result, lesson }: {
  storeId: string; runId: string; result: InformationDeliveryArchive; lesson: InteractiveCourse;
}) {
  const actorId = useAuthStore(state => state.user?.userId);
  const scope = JSON.stringify([actorId, storeId, runId, result.resultHash]);
  const positionKey = JSON.stringify(['map-delivery-chapter', actorId, storeId, runId]);
  const { chapters } = lesson;
  const media = useMemo(() => (result.media ?? []).filter(entry =>
    entry.chapters.length === chapters.length && chapters.every((c, i) => c.title === entry.chapters[i].title)
  ), [result, chapters]);
  const [initial] = useState(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(positionKey) ?? 'null');
      if (Number.isInteger(saved?.index) && chapters[saved.index] &&
        (saved.format === 'steps' || media.some(m => m.format === saved.format))) {
        return { mode: saved.format as LessonMode, index: Number(saved.index) };
      }
    } catch { /* A blocked storage area must not disable playback. */ }
    return { mode: media.find(m => m.format === 'video')?.format ?? media[0]?.format ?? 'steps', index: 0 };
  });
  const [mode, setMode] = useState<ReaderMode>(initial.mode);
  const lastMode = useRef<LessonMode>(initial.mode);
  const [textIndex, setTextIndex] = useState(initial.index);
  const [practicing, setPracticing] = useState(false);
  const [request, setRequest] = useState<PracticeRequest>();
  const [passages, setPassages] = useState<SourcePassage[]>([]);
  const [checking, setChecking] = useState(false);
  const sourcesHeading = useRef<HTMLHeadingElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const top = useRef<HTMLElement>(null);
  const focusChapter = useRef(false);
  const player = useDeliveryPlayer(storeId, runId);
  const { selected, open, active, currentChapter, status, loading, renderPlayer, pause, seek } = player;
  const showingMedia = mode === 'video' || mode === 'audio';
  const reading = showingMedia || mode === 'steps';
  const studying = reading && !practicing;
  const progress = showingMedia && selected?.format === mode;
  const index = progress && active >= 0 ? active : textIndex;
  const chapter = chapters[index];
  const atClick = () => {
    const actual = progress ? currentChapter() : -1;
    return actual >= 0 ? actual : index;
  };
  useEffect(() => {
    const entry = media.find(item => item.format === initial.mode);
    if (entry) void open(entry, initial.index);
  }, [initial, media, open]);
  useEffect(() => {
    if (!reading) return;
    try { sessionStorage.setItem(positionKey, JSON.stringify({ format: mode, index })); }
    catch { /* The current chapter is still available in memory. */ }
  }, [index, mode, reading, positionKey]);
  useLayoutEffect(() => {
    if (!practicing && reading && focusChapter.current) {
      focusChapter.current = false;
      heading.current?.focus({ preventScroll: true });
      if (top.current) top.current.scrollTop = 0;
    }
  });
  useEffect(() => {
    if ((checking || mode === 'sources') && !passages.length) sourcesHeading.current?.focus();
  }, [checking, mode, passages]);

  const go = (next: number, returning = false) => {
    if (index === next && !returning) return;
    setTextIndex(next);
    if (progress && (!returning || atClick() !== next)) seek(selected, next);
    focusChapter.current = true;
  };
  const changeMode = (next: ReaderMode, basis?: string[]) => {
    const target = basis?.length ? index : atClick();
    if (mode !== 'web' && mode !== 'sources') lastMode.current = mode;
    if (next !== 'web' && next !== 'sources') focusChapter.current = true;
    pause(true);
    setTextIndex(target);
    setMode(next);
    setPassages(next === 'sources' ? resolveCitations(result.sources, basis ?? chapters[target].basis) : []);
    const entry = media.find(m => m.format === next);
    if (entry) {
      if (selected?.format !== next || (!loading && !player.url)) void open(entry, target);
      else if (currentChapter() !== target) seek(entry, target);
    }
    if (top.current) top.current.scrollTop = 0;
  };
  const checkAnswer = (basis: string[]) => {
    setPassages(resolveCitations(result.sources, basis));
    setChecking(true);
  };
  const practice = () => {
    const target = atClick();
    pause(true);
    // A click at an automatic chapter boundary must not open a different question.
    if (!chapters[target]?.practice) return;
    setRequest({ chapter: target });
  };
  const practiceChanged = useCallback((value: boolean) => {
    if (!value) setRequest(undefined);
    setPracticing(value);
  }, []);
  const cue = progress ? selected.chapters[index]?.cues?.slice().reverse().find(c => writingMediaTimeReached(player.time, c.start)) : undefined;
  const next = index + 1 < chapters.length ? index + 1 : undefined;
  const stepMode = mode === 'steps';
  const ModeIcon = mode === 'video' ? MonitorPlay : mode === 'audio' ? Headphones : BookOpen;
  const labels = { video: '视频讲解', audio: '音频讲解', steps: '图文步骤', web: '浏览网页', sources: '查看原文' };
  const modes: ReaderMode[] = [...media.map(m => m.format), 'steps'];
  if (result.html) modes.push('web');
  modes.push('sources');
  const showSource = checking || mode === 'sources';
  return <main className={pageClass} ref={top}>
    <div className="mx-auto min-w-0 max-w-5xl [overflow-wrap:anywhere]">
      <header className="flex items-center justify-between gap-3">
        <Link to={writingKnowledgeHref(storeId)} className="inline-flex min-h-11 items-center gap-2 text-sm text-token-secondary hover:underline">
          <ArrowLeft aria-hidden size={16} />返回知识库
        </Link>
        {!practicing && <label className="relative inline-flex min-h-11 shrink-0 items-center gap-2 text-sm text-token-secondary focus-within:underline">
          <ModeIcon aria-hidden size={17} />{labels[mode]}<ChevronDown aria-hidden size={15} />
          <select aria-label="阅读方式" className="absolute inset-0 h-full w-full cursor-pointer opacity-0" value={mode}
            onChange={e => changeMode(e.currentTarget.value as ReaderMode)}>
            {modes.map(m => <option key={m} value={m}>{labels[m]}</option>)}
          </select>
        </label>}
      </header>
      <h1 className="mt-3 text-xl font-semibold tracking-tight md:mt-6 md:text-3xl">{result.title || '信息传递'}</h1>
      {!practicing && !showSource && <ReaderDecisions decisions={result.authorDecisions} onSources={() => changeMode('sources', [])} />}
      <div hidden={!reading || practicing} className="mt-5 md:mt-9">
        <div className="delivery-reading">
          {studying && <article aria-label="动态讲解与练习" className="delivery-reading-intro">
            <nav aria-label="讲解章节" className="mb-2 flex items-center text-sm font-medium text-[var(--accent-primary)]">
              {chapters.length > 1 ? <label className="relative inline-flex min-h-11 items-center gap-2 focus-within:underline md:min-h-8">
                <List aria-hidden size={16} />第 {index + 1} / {chapters.length} 章<ChevronDown aria-hidden size={14} />
                <select aria-label="切换章节" className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                  value={index} onChange={e => go(Number(e.currentTarget.value))}>
                  {chapters.map((item, i) => <option value={i} key={i}>{i + 1}. {item.title}</option>)}
                </select>
              </label> : '第 1 章'}
            </nav>
            <h3 tabIndex={-1} ref={heading} className="mb-3 text-2xl font-semibold tracking-tight md:mb-5 md:text-3xl">{chapter.title}</h3>
            <p aria-label="本章讲解" className="whitespace-pre-line text-base leading-loose md:text-lg md:leading-loose">
              {cue ? <>{chapter.narration.slice(0, cue.offset)}<span aria-label="本段字幕">{chapter.narration.slice(cue.offset, cue.offset + cue.length)}</span>{chapter.narration.slice(cue.offset + cue.length)}</> : chapter.narration}
            </p>
          </article>}
          <div className="delivery-reading-visual">
            <div hidden={stepMode}>
              {status && <div role="status" className="flex min-h-24 items-center justify-center gap-3 text-sm text-token-secondary">
                {loading && <span aria-hidden className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />}
                {status}
                {!loading && selected && <Button size="sm" onClick={() => void open(selected, index)}>重试</Button>}
              </div>}
              {renderPlayer('delivery-lesson-video mx-auto block rounded-xl')}
            </div>
            {studying && stepMode && (chapter.scene ? <LessonScene key={index} scene={chapter.scene} /> :
              <p role="alert" className="text-sm text-token-secondary">本章图解数据不完整，请按讲稿阅读并由作者核对。</p>)}
          </div>
          {studying && <div className="delivery-reading-actions">
            {stepMode && <ol aria-label="本章步骤" className="mb-4 list-decimal space-y-2 pl-5 leading-relaxed">
              {chapter.steps.map((s, i) => <li key={i}>{s}</li>)}
            </ol>}
            <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
              <details key={index} className="delivery-reading-basis min-w-0 text-sm">
                <summary className="min-h-11 cursor-pointer py-3 text-token-secondary" onClick={event => {
                  if (showingMedia && !event.currentTarget.closest('details')?.open) pause();
                }}>{stepMode ? '本章依据' : '步骤与依据'}</summary>
                {!stepMode && <ol className="mb-3 list-decimal space-y-2 pl-5 text-base leading-relaxed">
                  {chapter.steps.map((s, i) => <li key={i}>{s}</li>)}
                </ol>}
                {chapter.basis.map((line, i) => <p key={i} className="mb-2 leading-relaxed">{line}</p>)}
                <button type="button" className="min-h-11 underline" onClick={() => changeMode('sources', chapter.basis)}>查看原文与裁定</button>
              </details>
              {chapter.practice ? <Button variant="primary" onClick={practice}>练习本章</Button> :
                next !== undefined && <Button variant="primary" onClick={() => go(next)}>下一章</Button>}
            </div>
          </div>}
        </div>
      </div>
      <div hidden={checking} className="mx-auto max-w-3xl">
        <DeliveryInteractiveLesson course={lesson} scope={scope} references={result} request={request}
          visible={!checking} onOpenSources={checkAnswer} onPracticeChange={practiceChanged} onReturn={i => go(i, true)} />
      </div>
      {mode === 'web' && <div className="mt-5"><DeliveryHtml content={result.html} /></div>}
      {showSource && <section className="mx-auto mt-4 max-w-3xl">
        <div className="sticky top-0 z-10 bg-[var(--bg-primary)] py-2">
          <Button variant="ghost" onClick={() => checking ? setChecking(false) : changeMode(lastMode.current)}>
            {checking ? '返回练习' : '返回讲解'}
          </Button>
        </div>
        <h2 ref={sourcesHeading} tabIndex={-1} className="mb-4 text-xl font-semibold">原文与作者裁定</h2>
        <ReaderDecisions decisions={result.authorDecisions} />
        <DeliverySources sources={result.sources} passages={passages} />
      </section>}
    </div>
  </main>;
}

function DeliveryMediaPreview({ storeId, runId, media, course, chapterControl, onReadChapter }: {
  chapterControl?: Ref<OpenChapter>; onReadChapter?: (index: number) => void;
  storeId: string; runId: string; media: InformationDeliveryMedia[]; course?: string;
}) {
  const { selected, status, loading, url, time, active, currentChapter, pause, open, seek, renderPlayer } = useDeliveryPlayer(storeId, runId);
  const actorId = useAuthStore(state => state.user?.userId);
  const positionKey = JSON.stringify(['map-delivery-chapter', actorId, storeId, runId]);
  useEffect(() => {
    if (selected) return;
    try {
      const saved = JSON.parse(sessionStorage.getItem(positionKey) ?? 'null');
      const entry = media.find(item => item.format === saved?.format);
      if (entry && Number.isInteger(saved.index) && entry.chapters[saved.index]) {
        void open(entry, saved.index);
      }
    } catch { /* Reading does not require persistent browser storage. */ }
  }, [media, positionKey, selected, open]);
  const controls = useRef<HTMLElement>(null);
  useImperativeHandle(chapterControl, () => (entry, index) => {
    if (!entry.chapters[index]) return;
    if (selected?.format === entry.format && url) seek(entry, index);
    else void open(entry, index);
    controls.current?.focus();
    controls.current?.scrollIntoView?.({ block: 'start' });
  });
  useEffect(() => {
    if (!selected || !url || active < 0) return;
    try {
      sessionStorage.setItem(positionKey, JSON.stringify({ format: selected.format, index: active }));
    } catch { /* The player still works in private browsing. */ }
  }, [positionKey, selected, url, active]);
  const chapters = useMemo(() => course ? parseCourse(course)?.chapters : undefined, [course]);
  const transcript = chapters?.[active];
  const goToCurrentChapter = () => {
    const index = currentChapter();
    pause();
    if (chapters?.[index] && selected?.chapters[index]?.title === chapters[index].title) onReadChapter?.(index);
  };
  const cue = selected?.chapters[active]?.cues?.slice().reverse().find(item => writingMediaTimeReached(time, item.start));
  const subtitle = cue && transcript?.narration.slice(cue.offset, cue.offset + cue.length);
  return <section ref={controls} tabIndex={-1} className="my-4 grid scroll-mt-4 gap-3" aria-label="听讲解或看视频">
    <div className="flex flex-wrap gap-2">{media.map((entry) => <Button key={entry.format} variant="secondary"
      aria-pressed={selected?.format === entry.format} disabled={loading && selected?.format === entry.format}
      onClick={() => {
        const sameFormat = selected?.format === entry.format;
        if (sameFormat && url) {
          controls.current?.querySelector<HTMLElement>('video,audio')?.focus();
          return;
        }
        // Chapter offsets differ between MP3 and MP4. Follow the chapter, never copy seconds.
        const index = currentChapter();
        const matching = index >= 0 && entry.chapters[index]?.title === selected?.chapters[index]?.title;
        void open(entry, matching ? index : 0);
      }}>
      {entry.format === 'video' ? '打开视频教程' : '打开音频讲解'}
    </Button>)}</div>
    {status && <p role="status" className="text-sm text-token-secondary">{status}</p>}
    {renderPlayer()}
    {url && subtitle && <p className="rounded-lg bg-token-nested p-3 leading-relaxed" aria-label="本段字幕">{subtitle}</p>}
    {url && <nav aria-label="讲解章节" className="flex flex-wrap gap-2">
      {selected?.chapters.map((chapter, index) => <Button key={index} variant="secondary" size="sm"
        className="h-auto max-w-full whitespace-normal py-2 text-left" aria-current={active === index ? 'step' : undefined}
        onClick={() => seek(selected, index)}>{chapter.title}</Button>)}
    </nav>}
    {url && transcript && onReadChapter && selected?.chapters[active]?.title === transcript.title &&
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={goToCurrentChapter}>
          查看本章步骤{transcript.practice?.question ? '与练习' : ''}
        </Button>
      </div>}
    {url && transcript && <details className="rounded-lg border border-token-subtle p-3 text-sm">
      <summary className="cursor-pointer py-3 md:py-1">本章讲稿与依据</summary>
      <p className="my-2">{transcript.narration}</p>
      <p className="text-token-secondary">{transcript.basis.join(' · ')}</p>
    </details>}
  </section>;
}

// 宽表的最小宽度不应撑开整列正文。仅给预览提供可被原稿覆盖的布局默认值。
const tablePreviewStyle = `<style>@layer {
  :where(body :is(main, section, article, aside, details, div, figure):has(table)) { min-inline-size: 0; }
  :where(body :is(div, figure):has(> table:only-child)) { overflow-x: auto; }
}</style>`;

function DeliveryHtml({ content }: { content: string }) {
  // srcdoc 默认沿用外层页面地址。先把目录锚点限定在文档内，再用 CSP 禁止原稿另设基址。
  return <iframe title="网页预览" className="block h-[60vh] min-h-96 w-full rounded-lg border border-token-subtle" sandbox=""
    referrerPolicy="no-referrer" srcDoc={`<base href="about:srcdoc"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">${tablePreviewStyle}${content}`} />;
}

export function InformationDeliveryWorkFile({ path, content, draft, questionsInForm }: {
  path: string; content: string; draft?: boolean; questionsInForm?: boolean;
}) {
  const html = useMemo(() => path === 'index.html' && draft ? draftPageCitations(content) : content,
    [path, draft, content]);
  return path === 'index.html' ? <DeliveryHtml content={html} />
    : <CoursePreview content={content} draft={draft} questionsInForm={questionsInForm} authorPreview />;
}

function DeliverySources({ sources, passages = [] }: { sources: InformationDeliverySource[]; passages?: SourcePassage[] }) {
  const target = useRef<HTMLElement>(null);
  useEffect(() => {
    target.current?.focus({ preventScroll: true });
    target.current?.scrollIntoView?.({ block: 'center' });
  }, [passages]);
  return <>{sources.map((source, index) => {
    const hits = passages.filter(hit => hit.source === index).sort((a, b) => a.start - b.start);
    return <details key={`${source.kind}-${index}`} open={hits.length > 0 || undefined} className="mt-3 border-t border-t-token-subtle pt-3">
      <summary className="cursor-pointer py-3 md:py-1 break-words text-sm">{source.title}</summary>
      <p className="mt-2 text-xs text-token-secondary">{source.kind === 'upload' ? '上传文件 · 提取的原文' : '知识库 · 开始生成时的原文'}</p>
      <pre className="mt-2 whitespace-pre-wrap break-words text-sm">{hits.map((hit, i) => [
        source.content.slice(hits[i - 1]?.end ?? 0, hit.start),
        <mark tabIndex={-1} key={hit.start} ref={hit === passages[0] ? target : undefined}
          className="bg-token-nested font-semibold text-token-primary underline decoration-dotted underline-offset-4">
          {source.content.slice(hit.start, hit.end)}
        </mark>,
      ])}{source.content.slice(hits.at(-1)?.end ?? 0)}</pre>
    </details>;
  })}</>;
}

type DeliveryCourse = { openQuestions: string[]; chapters: {
  title: string; narration: string; steps: string[]; basis: string[]; practice?: { question: string; answer: string };
}[] };

function parseCourse(content: string, draft = false): DeliveryCourse | null {
  try {
    const course = JSON.parse(content);
    if (!course || !Array.isArray(course.chapters) || !Array.isArray(course.openQuestions)) return null;
    const visible = (text: string) => draft ? draftCitation(text) : text;
    // 普通章可能保留模板的空字段。只处理显示值，草稿中已写出的题目或答案单独保留。
    const practiceText = (value: unknown) => {
      const text = typeof value === 'string' ? visible(value) : '';
      return text.trim() ? text : '';
    };
    const practice = (value?: { question?: unknown; answer?: unknown }) => {
      const question = practiceText(value?.question);
      const answer = practiceText(value?.answer);
      return question || answer ? { question, answer } : undefined;
    };
    const strings = (value: unknown): string[] => Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string').map(visible) : [];
    return {
      openQuestions: strings(course.openQuestions).filter(text => text.trim()),
      chapters: course.chapters.flatMap((chapter: { title?: unknown; narration?: unknown; steps?: unknown; basis?: unknown;
        practice?: { question?: unknown; answer?: unknown } } | null) => chapter && typeof chapter.title === 'string' && typeof chapter.narration === 'string'
        ? [{
            title: visible(chapter.title), narration: visible(chapter.narration), steps: strings(chapter.steps), basis: strings(chapter.basis),
            practice: practice(chapter.practice),
          }] : []),
    };
  } catch {
    return null;
  }
}

function CoursePreview({ content, onOpenSources, draft, questionsInForm, reading, media, onOpenChapter, authorPreview }: {
  authorPreview?: boolean;
  reading?: { index: number }; media?: InformationDeliveryMedia[]; onOpenChapter?: OpenChapter;
  content: string; onOpenSources?: (basis: string[]) => void; draft?: boolean; questionsInForm?: boolean;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!reading) return;
    heading.current?.focus();
    heading.current?.scrollIntoView?.({ block: 'start' });
  }, [reading]);
  const interactive = authorPreview && !draft && interactiveCourse(content);
  if (interactive && !interactive.openQuestions.length) return (
    <DeliveryInteractiveLesson key={content} course={interactive} scope="author-preview" preview />
  );
  const course = parseCourse(content, draft);
  if (!course) return <p role="status" className="text-sm text-token-secondary">课程文件还在写入，完整后即可阅读</p>;
  return <article className="space-y-5 break-words">
    {!questionsInForm && course.openQuestions.length > 0 && <section>
      <h3 className="font-semibold">需要作者确认</h3>
      <ul className="ml-5 list-disc space-y-1 text-sm">{course.openQuestions.map((q, index) => <li key={index}>{q}</li>)}</ul>
    </section>}
    {course.chapters.map((chapter, index) => <section key={index}>
      <h3 tabIndex={-1} ref={reading?.index === index ? heading : undefined}
        className="scroll-mt-4 text-lg font-semibold">{chapter.title}</h3>
      {chapter.practice?.question && chapter.practice.answer && chapter.narration.trim() ===
        chapter.practice.question.trim() + '请先想一想。参考答案是，' + chapter.practice.answer.trim()
        ? <details className="my-2 text-sm">
          <summary className="cursor-pointer py-3 underline md:py-1">展开本章讲稿（含答案）</summary>
          <p className="leading-relaxed">{chapter.narration}</p>
        </details>
        : <p className="my-2 text-sm leading-relaxed">{chapter.narration}</p>}
      <ol className="ml-5 list-decimal text-sm">{chapter.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
      <p className="mt-2 text-xs text-token-secondary">{chapter.basis.join(' · ')}</p>
      {onOpenSources && <div className="mt-2 flex flex-wrap items-center gap-x-4 text-sm">
        <button type="button" className="min-h-11 underline md:min-h-6" onClick={() => onOpenSources(chapter.basis)}>查看原文与裁定</button>
        {onOpenChapter && media?.map(entry => entry.chapters[index]?.title === chapter.title &&
          <button key={entry.format} type="button" className="min-h-11 underline md:min-h-6"
            aria-label={chapter.title + (entry.format === 'audio' ? '，打开本章音频' : '，打开本章视频')}
            onClick={() => onOpenChapter(entry, index)}>{entry.format === 'audio' ? '本章音频' : '本章视频'}</button>)}
      </div>}
      {chapter.practice && <section className="mt-3 rounded-lg border border-token-subtle p-3 text-sm">
        <h4 className="font-medium">{chapter.practice.question ? '试一试' : '参考答案'}</h4>
        <p className="my-2">{chapter.practice.question || chapter.practice.answer}</p>
        {chapter.practice.question && chapter.practice.answer && <details>
          <summary className="cursor-pointer py-3 md:py-1 underline">看参考答案</summary>
          <p className="mt-2">{chapter.practice.answer}</p>
        </details>}
      </section>}
    </section>)}
  </article>;
}
