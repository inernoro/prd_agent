import './recording-deck.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import * as Modal from '@radix-ui/react-dialog';
import {
  AlertTriangle, BookOpen, Bookmark, Check, ChevronDown, ChevronRight, CloudUpload, FileCheck2,
  FileUp, Lock, Mic, MoreHorizontal, Pause, Play, ShieldCheck, Square, X,
} from 'lucide-react';
import { Dialog } from '@/components/ui/Dialog';
import { RecordingTranscript, recordingTime as formatElapsed } from './RecordingTranscript';
import { motion } from 'motion/react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import {
  appendRecordingUploadChunk,
  cancelRecordingUpload,
  completeRecordingUpload,
  getRecordingUpload,
  listDocumentStoresWithPreview,
  startRecordingUpload,
} from '@/services';
import type { DocumentEntry } from '@/services/contracts/documentStore';
import {
  vaultStartSession,
  vaultAppendChunk,
  vaultClearServerCompletion,
  vaultDeleteSession,
  vaultMarkServerCompletion,
  vaultUpdateSessionStore,
} from './recordingVault';
import { recordingExtension, selectRecordingMimeType } from './recordingMedia';
import {
  flushRecording, keepRecordingScreenAwake, RecordingInputWatch, RecordingUploadBuffer,
  type RecordingInputIssue,
} from './recordingContinuity';
import { createRecordingClock } from './recordingDuration';
import { describeMicHealth } from './recordingCompletionView';
import {
  advanceLiveSentenceLog,
  describeCaptureChips,
  matchesRecordingMark,
  recordingSyncSummary,
  toggleRecordingMark,
  describeLiveTranscriptTitle,
  describeRetryCountdown,
  formatCapturedSize,
  type RecordingMark,
  type LiveSentence,
} from './recordingCaptureView';
import { useAuthStore } from '@/stores/authStore';
import {
  LiveTranscriptionSocket,
  bufferPendingLivePcm,
  reduceLiveTranscriptionView,
  prepareLivePcmCapture,
  type LivePcmCaptureController,
  type LiveTranscriptionState,
} from './liveTranscription';

/**
 * 录音转笔记的「现场录音」面板：打开即请求麦克风并开始录音（MediaRecorder），
 * 计时 + 实时电平波形 + 暂停/继续，点「完成」产出音频 File 交给父页面走
 * 既有的 TranscribeFlowDrawer 转录链路。
 *
 * 历史背景（2026-07-12 用户反馈）：原「录音转笔记」点击后直接弹文件选择器——
 * 名叫录音、行为却是上传，违反最小惊讶。本面板补上真实录音；没有麦克风权限、
 * 浏览器不支持、或用户手头已有录音文件时，仍保留「上传音频文件」双通道兜底
 * （zero-friction-input：不确定就两个都给）。
 *
 * 手机全屏，桌面磁带与原文并排。
 */
export type RecordAudioSheetProps = {
  /** 当前知识库：保险箱会话记录归属库，恢复时只在同库提示（避免笔记落错库） */
  storeId?: string;
  storeName?: string;
  onClose: () => void;
  /**
   * 录音完成：产出音频 File（命名「录音 YYYY-MM-DD HH-mm」+ 按容器定扩展名）。
   * vaultSessionId 是本机保险箱会话 id——调用方必须在【上传成功】后才删除它，
   * 上传失败/断网时保留，下次进页可恢复（不丢数据）。
   */
  onComplete: (file: File, vaultSessionId: string, targetStoreId?: string) => void;
  /** 实时分片已在服务端合并为条目，直接进入转录，避免再次上传整段文件。 */
  onUploaded: (
    entry: DocumentEntry,
    vaultSessionId: string,
    targetStoreId?: string,
    deferredTranscriptionRunId?: string | null,
  ) => void;
  /** 前台有界等待结束、服务端仍持有完成流程时通知父页转入后台。 */
  onServerCompletionDeferred: () => void;
  /** 「上传音频文件」兜底：打开既有的 audio file input */
  onPickFile: (targetStoreId?: string) => void;
};

type RecState = 'requesting' | 'recording' | 'paused' | 'finalizing' | 'unavailable';

/** 后端单文件上限 20MB；录到接近上限时自动收尾，避免上传被拒 */
const MAX_BYTES = 19 * 1024 * 1024;
const MAX_UNCERTAIN_COMPLETION_ATTEMPTS = 32;
const MAX_SERVER_OWNED_COMPLETION_ATTEMPTS = 24;
const MAX_FOREGROUND_COMPLETION_WAIT_MS = 45_000;

function buildFileName(ext: string): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `录音 ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}${ext}`;
}

export function canDiscardRecording(finalizationLocked: boolean): boolean {
  return !finalizationLocked;
}

export function nextRecordingFinalizationLock(
  finalizationLocked: boolean,
  mode: 'complete' | 'discard',
): boolean {
  return finalizationLocked || mode === 'complete';
}

export function shouldForwardLivePcm(
  liveCaptureEnabled: boolean,
  recorderState: 'inactive' | 'recording' | 'paused',
  finalizationLocked: boolean,
): boolean {
  return liveCaptureEnabled
    && (recorderState === 'recording' || finalizationLocked);
}

type RecordingCompletionRetryStatus =
  | { success: true; data: { status: string } }
  | { success: false; error: { code: string } };

type RecordingCompletionAttempt =
  | { success: true }
  | { success: false; error: { code: string } }
  | null;

export function shouldStopRecordingCompletionRetry(
  status: RecordingCompletionRetryStatus | null,
): boolean {
  if (!status) return false;
  if (status.success) return status.data.status === 'cancelled';
  return status.error.code === 'NOT_FOUND'
    || status.error.code === 'SESSION_NOT_FOUND'
    || status.error.code === 'SESSION_EXPIRED';
}

export function nextRecordingCompletionOwnership(
  serverOwnsCompletion: boolean,
  status: RecordingCompletionRetryStatus | null,
): boolean {
  if (!status?.success) return serverOwnsCompletion;
  return status.data.status === 'completing'
    || status.data.status === 'completed';
}

export function shouldFallbackCompletedRecording(
  status: RecordingCompletionRetryStatus | null,
  completion: RecordingCompletionAttempt,
): boolean {
  if (!status?.success || status.data.status !== 'completed' || completion?.success !== false) {
    return false;
  }
  return completion.error.code === 'INVALID_FORMAT'
    || completion.error.code === 'NOT_FOUND'
    || completion.error.code === 'SESSION_NOT_FOUND'
    || completion.error.code === 'SESSION_EXPIRED';
}

export function shouldContinueRecordingCompletionRetry(
  completionSucceeded: boolean,
  uncertainAttempts: number,
  serverOwnedAttempts: number,
  elapsedMs: number,
): boolean {
  return !completionSucceeded
    && uncertainAttempts < MAX_UNCERTAIN_COMPLETION_ATTEMPTS
    && serverOwnedAttempts < MAX_SERVER_OWNED_COMPLETION_ATTEMPTS
    && elapsedMs < MAX_FOREGROUND_COMPLETION_WAIT_MS;
}

export function recordingCompletionOwnershipTransition(
  previous: boolean,
  next: boolean,
): 'acquired' | 'released' | 'unchanged' {
  if (!previous && next) return 'acquired';
  if (previous && !next) return 'released';
  return 'unchanged';
}

/**
 * `/complete` 一旦发出，响应超时就是未知结果而不是失败。直到服务端明确回到可上传态
 * 或明确表示会话不存在，本地整文件都必须保持保护，避免同一录音生成第二条 entry。
 */
export function recordingCompletionOwnershipAfterRequestIssued(): boolean {
  return true;
}

export function enqueueRecordingDestinationChange(
  currentQueue: Promise<void>,
  replayChunks: readonly Blob[],
  switchDestination: () => Promise<void>,
  uploadChunk: (chunk: Blob) => Promise<void>,
): Promise<void> {
  return currentQueue.then(async () => {
    await switchDestination();
    for (const chunk of replayChunks) await uploadChunk(chunk);
  });
}

// 固定插画独立于电平与计时，避免每秒重新生成松林。
const trees = Array.from({ length: 58 }, (_, index) => {
  const x = index * 6;
  const height = 37 * (Math.abs(x - 170) / 170) ** 3 + 10 + Math.sin(index * 61) * 9;
  return <use key={index} href="#recorder-pine" transform={`translate(${x} ${150 - height}) scale(${height / 37})`} />;
});

function TapeLandscape() {
  return (
    <svg className="scene" viewBox="0 0 340 148" preserveAspectRatio="none" fill="none">
      <circle cx="247" cy="31" r="10" fill="#eac182" opacity=".86"/>
      <path d="M0 56L22 65 50 50 65 59 89 50 120 75 174 56 197 62 205 42 210 43 225 29 232 34 239 37 252 33 263 37 277 32 305 60 323 42 340 50V148H0Z" fill="#80947d" opacity=".7"/>
      <path d="M0 79L26 69 63 89 90 80 180 91 234 83 286 110 311 78 340 73V148H0Z" fill="#536e5c"/>
      <path d="M0 82Q75 132 157 112T291 104L340 87V148H0Z" fill="#365346"/>
      <path d="M0 110L30 116 84 131 208 135 285 122 340 108V148H0" fill="#213931"/>
      <defs><path id="recorder-pine" d="M0 0l-2 9 1-1-3 8 2-1-4 9 4-1-6 11 7-2v5h2v-5l7 2-6-11 4 1-4-9 2 1-3-8 1 1Z"/></defs>
      <g fill="#1b3028">{trees}</g>
    </svg>
  );
}

/** 波形按 100ms 一格取峰值：按帧取的话一屏只装得下两秒，看不出「录了多久」。 */
const WAVEFORM_BUCKET_MS = 150;

export function RecordAudioSheet({
  storeId,
  storeName,
  onClose,
  onComplete,
  onUploaded,
  onServerCompletionDeferred,
  onPickFile,
}: RecordAudioSheetProps) {
  const stacked = useBreakpoint().width < 960;
  const [state, setState] = useState<RecState>('requesting');
  const [unavailableReason, setUnavailableReason] = useState('');
  const [activeSeconds, setActiveSeconds] = useState(0);
  const [audioMs, setAudioMs] = useState<number | null>(null);
  const elapsed = audioMs === null ? activeSeconds : Math.floor(audioMs / 1000);
  const [finalizingSeconds, setFinalizingSeconds] = useState(0);
  const [finalizationStage, setFinalizationStage] = useState<1 | 2 | 3>(1);
  const [targetStoreId, setTargetStoreId] = useState(storeId ?? '');
  const [protectedBytes, setProtectedBytes] = useState(0);
  const [localBytes, setLocalBytes] = useState(0);
  /*
   * 本机保险箱到底写住了没有。IndexedDB 不可用、隐私模式、配额满时写入会被拒，
   * 而录制照常进行、字节数照常涨——不记这一位的话，界面会一直说「已保护 · 无丢失」
   * 而分片其实只在内存里，刷新或关页就没了（Codex P1）。
   */
  const [vaultPersisted, setVaultPersisted] = useState(true);
  const vaultMetadataFailed = useRef(false);
  const [panel, setPanel] = useState<'more' | 'status' | 'discard' | 'pick' | 'finish' | null>(null);
  const [marks, setMarks] = useState<RecordingMark[]>([]);
  /** 这次录音将来的名字（录音 YYYY-MM-DD HH-mm）：顶栏归属那一行的第二段 */
  const [recordingName, setRecordingName] = useState('');
  const [liveSentences, setLiveSentences] = useState<LiveSentence[]>([]);
  /** 已排期的下一次实时转写重连时刻；null 表示没有排期，那就不许显示倒计时。 */
  const [liveRetryAt, setLiveRetryAt] = useState<number | null>(null);
  const [retryNow, setRetryNow] = useState(() => Date.now());
  /** 实时字幕是在录音的第几秒断的——用于「中断（12:19）」那句话。 */
  const [degradedAtSec, setDegradedAtSec] = useState<number | null>(null);
  /** 设备自检用的峰值电平（稿面 cap-S1 那句「麦克风正常 · 音量适中」的唯一依据） */
  const [peakLevel, setPeakLevel] = useState(0);
  /** 「前往系统设置」展开的那段路径说明（网页开不了系统面板，只能告诉你在哪一格） */
  const [permissionHelpOpen, setPermissionHelpOpen] = useState(false);
  const [liveProtection, setLiveProtection] = useState<'pending' | 'active' | 'local'>('pending');
  const [liveTranscript, setLiveTranscript] = useState('');
  const [liveTranscriptExpanded, setLiveTranscriptExpanded] = useState(false);
  const liveTranscriptValueRef = useRef('');
  const [liveTranscriptState, setLiveTranscriptState] = useState<LiveTranscriptionState>('connecting');
  const [liveTranscriptMessage, setLiveTranscriptMessage] = useState('正在连接实时转写');
  const [changingDestination, setChangingDestination] = useState(false);
  const changingDestinationRef = useRef(false);
  const [storeOptions, setStoreOptions] = useState<{ id: string; name: string }[]>(
    storeId ? [{ id: storeId, name: storeName || '当前知识库' }] : [],
  );
  const targetStoreIdRef = useRef(targetStoreId);
  targetStoreIdRef.current = targetStoreId;
  // 静音守卫：整段峰值电平过低时，完成前先确认（避免上传一段空录音）
  const peakLevelRef = useRef(0);
  // 本机保险箱会话：分片实时落 IndexedDB，云端归档可用前不删（断网/崩溃可恢复）
  const vaultIdRef = useRef(`rec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

  const elapsedRef = useRef(0);
  elapsedRef.current = elapsed;
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const bytesRef = useRef(0);
  const mimeRef = useRef('audio/webm');
  const fileNameRef = useRef('');
  const uploadSessionIdRef = useRef<string | null>(null);
  const uploadSessionPromiseRef = useRef<Promise<string | null> | null>(null);
  /**
   * 上传会话的代次。切知识库时 +1，让**已经飞出去**的那一发 `startRecordingUpload` 作废。
   *
   * 只把 promise 的引用清掉是不够的：请求还在路上，它的回调会无条件把
   * `uploadSessionIdRef` 装成**旧库**那条会话，并把实时转写连上去——此后的分片与结束时的
   * 落库都会写进旧库，而界面显示的是用户刚选的新库（Codex 第四十一轮 P1）。
   * 所以回调回来先认代次：不是当初那一代就不装、不连，并把那条白建的会话取消掉。
   */
  const uploadSessionEpochRef = useRef(0);
  const uploadQueueRef = useRef<Promise<void>>(Promise.resolve());
  // IndexedDB 写入也必须串行并在完成录音前收口。否则结果页可能先于最后一个
  // 分片落盘读取保险箱，表现为同一条录音偶发没有播放按钮。
  const vaultWriteQueueRef = useRef<Promise<void>>(Promise.resolve());
  const uploadBufferRef = useRef(new RecordingUploadBuffer());
  const liveUploadFailedRef = useRef(false);
  const liveTranscriptionRef = useRef<LiveTranscriptionSocket | null>(null);

  const pendingLivePcmRef = useRef<Int16Array[]>([]);
  const livePcmCompleteRef = useRef(true);
  const liveCaptureRef = useRef<LivePcmCaptureController | null>(null);
  const liveCaptureEnabledRef = useRef(true);
  // MediaRecorder.onstop 一旦进入完成链路，就由该链路独占终态。关闭、背景点击、
  // Escape 或上传文件入口都不能再把 complete 改写为 discard。
  const finalizationLockedRef = useRef(false);
  // 完成/取消/组件卸载 的意图标记：onstop 回调按它决定产出 File / 删保险箱 / 保留保险箱。
  // abandon = 录音中组件被卸载（如 SPA 路由跳走）：保留保险箱数据，下次进页可恢复。
  const finishModeRef = useRef<'recording' | 'complete' | 'discard' | 'abandon'>('recording');
  // 系统终止轨道也会触发 stop。收齐最后一片再交给用户决定保存或放弃。
  const stoppedActionRef = useRef<(() => void) | null>(null);
  const [interrupted, setInterrupted] = useState(false);
  const [micMuted, setMicMuted] = useState(false);
  const [returned, setReturned] = useState(false);
  const [inputIssue, setInputIssue] = useState<RecordingInputIssue | null>(null);
  const [offline, setOffline] = useState(!navigator.onLine);
  const [waitingForNetwork, setWaitingForNetwork] = useState(false);
  const resumeSavingRef = useRef<(() => void) | null>(null);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  const onUploadedRef = useRef(onUploaded);
  onUploadedRef.current = onUploaded;
  const onServerCompletionDeferredRef = useRef(onServerCompletionDeferred);
  onServerCompletionDeferredRef.current = onServerCompletionDeferred;

  const connectLiveTranscription = useCallback((sessionId: string) => {
    if (liveTranscriptionRef.current) return;
    if (!livePcmCompleteRef.current) {
      setLiveTranscriptState('degraded');
      setLiveTranscriptMessage('实时音频未完整保留，录音结束后将自动完整转写');
      return;
    }
    const token = useAuthStore.getState().token;
    if (!token) {
      setLiveTranscriptState('degraded');
      setLiveTranscriptMessage('登录状态不可用，录音结束后将自动转写');
      return;
    }
    const socket = new LiveTranscriptionSocket(
      sessionId,
      token,
      (event) => {
        const view = reduceLiveTranscriptionView(liveTranscriptValueRef.current, event);
        liveTranscriptValueRef.current = view.text;
        setLiveTranscript(view.text);
        setLiveTranscriptMessage(view.message);
      },
      (nextState) => {
        setLiveTranscriptState(nextState);
        if (nextState === 'degraded') setDegradedAtSec(prev => prev ?? elapsedRef.current);
        if (nextState === 'live') setDegradedAtSec(null);
        if (nextState === 'live') setLiveTranscriptMessage('正在实时转写');
        if (nextState === 'finalizing') setLiveTranscriptMessage('正在确认最后一句');
        if (nextState === 'completed') setLiveTranscriptMessage('实时转写已完成');
        if (nextState === 'degraded') setLiveTranscriptMessage('实时转写已降级，结束后将自动校准');
      },
      (nextRetryAt) => {
        setLiveRetryAt(nextRetryAt);
        if (nextRetryAt != null) setDegradedAtSec(prev => prev ?? elapsedRef.current);
      },
    );
    liveTranscriptionRef.current = socket;
    socket.connect();
    for (const pcm of pendingLivePcmRef.current.splice(0)) socket.send(pcm);
  }, []);

  // 隐藏时录音与实时 PCM 可能被系统分别挂起，不能用半段实时原文覆盖完整音频。
  const deferToFullRecording = useCallback(() => {
    if (!livePcmCompleteRef.current) return;
    livePcmCompleteRef.current = false;
    // 已决定用完整录音转写，停止后台 PCM 消息，保留独立的 MediaRecorder 和电平检测。
    liveCaptureEnabledRef.current = false;
    liveCaptureRef.current?.stop();
    liveCaptureRef.current = null;
    pendingLivePcmRef.current = [];
    liveTranscriptionRef.current?.close();
    liveTranscriptionRef.current = null;
    setLiveTranscriptState('degraded');
    setDegradedAtSec(prev => prev ?? elapsedRef.current);
    setLiveTranscriptMessage('结束后将根据完整录音转写');
  }, []);

  const ensureUploadSession = useCallback(async (): Promise<string | null> => {
    if (uploadSessionIdRef.current) return uploadSessionIdRef.current;
    if (!navigator.onLine || liveUploadFailedRef.current) return null;
    if (uploadSessionPromiseRef.current) return await uploadSessionPromiseRef.current;
    const destination = targetStoreIdRef.current || storeId;
    if (!destination || !fileNameRef.current) return null;
    // 这一发属于哪一代（哪一个目标库）。回来时拿它认人，认不上就整发作废
    const epoch = uploadSessionEpochRef.current;
    const stale = () => uploadSessionEpochRef.current !== epoch;
    uploadSessionPromiseRef.current = startRecordingUpload(destination, fileNameRef.current, mimeRef.current)
      .then((res) => {
        if (!res.success) {
          // 失败也要认代次：旧库那一发失败了，不该把新库这一条打成降级
          if (stale()) return null;
          liveUploadFailedRef.current = true;
          setLiveProtection('local');
          setLiveTranscriptState('degraded');
          setLiveTranscriptMessage('网络不可用，录音结束后将自动转写');
          return null;
        }
        if (stale()) {
          /*
           * 这条会话建在用户已经不要的那个库下：不装 ref、不连实时转写，
           * 并把它取消掉——不取消的话，旧库下会留一条谁也不认领的空会话。
           */
          void cancelRecordingUpload(res.data.sessionId).catch(() => null);
          return null;
        }
        uploadSessionIdRef.current = res.data.sessionId;
        setLiveProtection('active');
        if (finishModeRef.current === 'recording' && livePcmCompleteRef.current) {
          connectLiveTranscription(res.data.sessionId);
        }
        return res.data.sessionId;
      })
      .catch(() => {
        if (stale()) return null;
        liveUploadFailedRef.current = true;
        setLiveProtection('local');
        setLiveTranscriptState('degraded');
        setLiveTranscriptMessage('网络不可用，录音结束后将自动转写');
        return null;
      });
    return await uploadSessionPromiseRef.current;
  }, [connectLiveTranscription, storeId]);

  const flushUpload = useCallback(async (retry = false) => {
    const buffer = uploadBufferRef.current;
    if (!buffer.hasPending || finishModeRef.current === 'discard' || finishModeRef.current === 'abandon') return;
    if (retry && navigator.onLine && liveUploadFailedRef.current) {
      liveUploadFailedRef.current = false;
      // 建会话失败的 Promise 不能一直缓存。已建立的会话仍按原序号重试。
      if (!uploadSessionIdRef.current) uploadSessionPromiseRef.current = null;
    }
    if (liveUploadFailedRef.current) return;
    const sessionId = await ensureUploadSession();
    const confirmed = sessionId && await buffer.drain(async (index, part) => {
      if (!navigator.onLine) return null;
      const res = await appendRecordingUploadChunk(sessionId, index, part);
      return res.success ? res.data : null;
    }, setProtectedBytes).catch(() => false);
    liveUploadFailedRef.current = !confirmed;
    setLiveProtection(confirmed ? 'active' : 'local');
  }, [ensureUploadSession]);

  const uploadLiveChunk = useCallback(async (blob: Blob) => {
    uploadBufferRef.current.append(blob);
    await flushUpload();
  }, [flushUpload]);

  const queueLiveChunk = useCallback((blob?: Blob) => {
    uploadQueueRef.current = uploadQueueRef.current.then(
      () => blob ? uploadLiveChunk(blob) : flushUpload(true),
    ).catch(() => {
      liveUploadFailedRef.current = true;
      setLiveProtection('local');
    });
  }, [flushUpload, uploadLiveChunk]);

  const changeDestination = useCallback(async (nextStoreId: string) => {
    if (changingDestinationRef.current) return;
    changingDestinationRef.current = true;
    setChangingDestination(true);
    setTargetStoreId(nextStoreId);
    targetStoreIdRef.current = nextStoreId;
    /*
     * 挂在本机保险箱那条写队列上，不能裸发：建会话本身是排队进去的，抢在它前面跑的话
     * `vaultUpdateSessionStore` 找不到那条会话记录，这次改动落不到任何地方（它对不存在的
     * id 返回 false），分片于是全留在最初那个库下。恢复弹窗按 `storeId` 过滤，用户在
     * 新选的库里就看不到这段录音——像丢了（Codex 第十八轮 P2）。
     */
    vaultWriteQueueRef.current = vaultWriteQueueRef.current
      .then(() => vaultUpdateSessionStore(vaultIdRef.current, nextStoreId))
      // 与另外两个 vault 写一样读返回值：改不动归属库时分片留在旧库下，
      // 「已保护」这句就成了假话，凭据要跟着降级
      .catch(() => false)
      .then((ok) => {
        vaultMetadataFailed.current = !ok;
        if (!ok) setVaultPersisted(false);
      });

    // 已开始实时保护时，切库会重新建立会话，并把内存中的既有分片顺序补传到新库。
    // 这样用户不必在录音前做选择，也不会出现 UI 显示新库而文件实际留在旧库。
    try {
      if (!uploadSessionIdRef.current && !uploadSessionPromiseRef.current && !liveUploadFailedRef.current) return;
      // 同步把切换任务插进分片队列。此刻之后到达的新分片只能排在切换和历史重放之后，
      // 不会继续使用即将取消的旧会话，也不会与新会话的 index=0 竞争。
      const replayChunks = chunksRef.current.slice();
      uploadQueueRef.current = enqueueRecordingDestinationChange(
        uploadQueueRef.current,
        replayChunks,
        async () => {
          /*
           * 先把代次推掉：此刻可能有一发 startRecordingUpload 还在路上（用户在录音刚开始、
           * 会话还没建好时就切了库）。推代次让它回来时认不上人，既不会把旧库那条会话装进来，
           * 也不会把实时转写连过去。
           */
          uploadSessionEpochRef.current += 1;
          const previousSessionId = uploadSessionIdRef.current;
          // 已说出的 PCM 无法重放到新会话。新知识库只保留完整的 MediaRecorder 分片，
          // 并在结束后做全文件校准，禁止把切换后的尾段误标为完整实时原文。
          deferToFullRecording();
          setLiveTranscript('');
          liveTranscriptValueRef.current = '';
          setLiveTranscriptState('degraded');
          setLiveTranscriptMessage('已切换知识库，录音结束后将自动完整转写');
          if (previousSessionId) await cancelRecordingUpload(previousSessionId).catch(() => null);
          uploadSessionIdRef.current = null;
          uploadSessionPromiseRef.current = null;
          uploadBufferRef.current = new RecordingUploadBuffer();
          liveUploadFailedRef.current = false;
          setProtectedBytes(0);
          setLiveProtection('pending');
        },
        uploadLiveChunk,
      ).catch(() => {
        liveUploadFailedRef.current = true;
        setLiveProtection('local');
      });
      await uploadQueueRef.current;
    } finally {
      changingDestinationRef.current = false;
      setChangingDestination(false);
    }
  }, [deferToFullRecording, uploadLiveChunk]);

  useEffect(() => {
    void listDocumentStoresWithPreview(1, 200, { scope: 'mine' }).then((res) => {
      if (!res.success) return;
      const mine = res.data.items.map((item) => ({ id: item.id, name: item.name }));
      if (storeId && !mine.some(item => item.id === storeId)) {
        mine.unshift({ id: storeId, name: storeName || '当前知识库' });
      }
      setStoreOptions(mine);
      if (!targetStoreIdRef.current && mine[0]) setTargetStoreId(mine[0].id);
    });
  }, [storeId, storeName]);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef(0);
  // 电平历史（滚动波形）：ref 存储避免高频 setState
  const levelsRef = useRef<number[]>([]);
  const stateRef = useRef<RecState>('requesting');
  stateRef.current = state;

  const cleanup = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    liveCaptureEnabledRef.current = false;
    liveCaptureRef.current?.stop();
    liveCaptureRef.current = null;
    liveTranscriptionRef.current?.close();
    liveTranscriptionRef.current = null;
    pendingLivePcmRef.current = [];
    // 录音进行中被卸载（SPA 路由跳走等）：标记 abandon —— 停轨会触发 onstop，
    // 保留保险箱，等待联网时离开也交给下次进库恢复
    if (finishModeRef.current === 'recording' || resumeSavingRef.current) {
      finishModeRef.current = 'abandon';
      resumeSavingRef.current?.();
    }
    streamRef.current?.getTracks().forEach(t => t.stop());
    streamRef.current = null;
    void audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
  }, []);

  const stopRecorder = useCallback((mode: 'complete' | 'discard') => {
    if (finishModeRef.current !== 'recording') return;
    if (mode === 'discard' && !canDiscardRecording(finalizationLockedRef.current)) return;
    // 完成意图一旦被接受就同步锁定，不能等异步 onstop 才加锁；否则用户在
    // recorder.stop() 与 onstop 之间点击关闭，仍可能把完整录音改写为 discard。
    if (mode === 'complete') {
      finalizationLockedRef.current = nextRecordingFinalizationLock(
        finalizationLockedRef.current,
        mode,
      );
      setFinalizationStage(1);
      setFinalizingSeconds(0);
      setState('finalizing');
    }
    finishModeRef.current = mode;
    if (mode === 'complete') {
      // 先刷新不足 100ms 的最后一帧，再关闭采集开关。
      liveCaptureRef.current?.stop();
      liveCaptureEnabledRef.current = false;
    } else {
      liveCaptureEnabledRef.current = false;
      liveCaptureRef.current?.stop();
    }
    liveCaptureRef.current = null;
    if (mode === 'discard') {
      liveTranscriptionRef.current?.close();
      liveTranscriptionRef.current = null;
    }
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') rec.stop();
    else if (stoppedActionRef.current) stoppedActionRef.current();
    // inactive 到 stop 事件之间仍可能有最后一片，不能提前完成。
    else if ((!rec || stateRef.current === 'unavailable') && mode === 'discard') onClose();
  }, [onClose]);

  // 打开即请求麦克风并开始录音（快启动：不让用户再点一次「开始」）
  useEffect(() => {
    let disposed = false;
    finishModeRef.current = 'recording';
    const events = new AbortController();
    (async () => {
      if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        setUnavailableReason('当前浏览器不支持录音');
        setState('unavailable');
        return;
      }
      try {
        const mic = navigator.mediaDevices.getUserMedia({ audio: true });
        const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        let attachPcm: ReturnType<typeof prepareLivePcmCapture> | undefined;
        try {
          if (AudioCtx) {
            audioCtxRef.current = new AudioCtx();
            attachPcm = prepareLivePcmCapture(audioCtxRef.current);
          }
        } catch { /* 电平和实时转写不可用时，仍保留独立录音。 */ }
        const stream = await mic;
        if (disposed) { stream.getTracks().forEach(t => t.stop()); return; }
        streamRef.current = stream;

        const mime = selectRecordingMimeType((candidate) => MediaRecorder.isTypeSupported(candidate));
        mimeRef.current = mime || 'audio/webm';
        fileNameRef.current = buildFileName(recordingExtension(mimeRef.current));
        // 顶栏归属那一行的第二段：只留「月-日 时:分」。整段文件名会把库名挤到省略号，
        // 而库名是这一行更要紧的那一半（稿面 R1 只画了它）。
        const d = new Date();
        const two = (n: number) => String(n).padStart(2, '0');
        setRecordingName(`${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`);
        const rec = new MediaRecorder(stream, {
          ...(mime ? { mimeType: mime } : {}),
          audioBitsPerSecond: 64_000,
        });
        recorderRef.current = rec;
        /*
         * 这两个 vault 函数都是 best-effort：失败时**返回 false 而不是抛异常**。
         * 所以只挂 `.catch` 接不到任何东西（上一版就是这么写的，等于没修）——
         * 必须读返回值。
         */
        vaultWriteQueueRef.current = vaultStartSession(
          vaultIdRef.current,
          mime || 'audio/webm',
          // 建会话就要盖当前选中的库：用户在按下录音之前就把目的地改掉是常态，
          // 用路由那个 storeId 会把分片存到他没选的库下，恢复弹窗按库过滤，
          // 于是在他选的那一档里看不到（与下面切库那处同一个口径）
          targetStoreIdRef.current || storeId,
        ).catch(() => false).then((ok) => {
          vaultMetadataFailed.current = !ok;
          if (!ok) setVaultPersisted(false);
        });
        // 只追加连续的前缀。离线时浏览器可能暂时无法读取 Blob，保留失败位置，
        // 新分片和联网事件都从这里继续，避免草稿缺了中段却仍可正常打开。
        let persistedCount = 0;
        const persistPending = () => {
          const end = chunksRef.current.length;
          const captured = bytesRef.current;
          vaultWriteQueueRef.current = vaultWriteQueueRef.current.then(async () => {
            while (persistedCount < end) {
              const ok = await vaultAppendChunk(vaultIdRef.current, chunksRef.current[persistedCount]);
              if (!ok) setVaultPersisted(false);
              if (!ok) return;
              persistedCount++;
            }
            if (!vaultMetadataFailed.current) setVaultPersisted(true);
          }).catch(() => setVaultPersisted(false)).then(() => setLocalBytes(captured));
        };
        void ensureUploadSession();
        const track = stream.getAudioTracks()[0];
        const input = new RecordingInputWatch();
        let backgrounded = false;
        // 独立串行读，不阻塞保险箱写入、补传或收尾。只按完整的音频包走秒。
        let clock = createRecordingClock(rec.mimeType || mime);
        if (clock) setAudioMs(0);
        let measurements = Promise.resolve();
        rec.ondataavailable = (e) => {
          if (e.data.size > 0) {
            chunksRef.current.push(e.data);
            bytesRef.current += e.data.size;
            persistPending();
            queueLiveChunk(e.data);
            const at = performance.now();
            const usable = !backgrounded && rec.state === 'recording' && track.readyState === 'live' && !track.muted && track.enabled;
            if (clock) {
              measurements = measurements.then(async () => {
                if (disposed) return;
                const ms = clock ? clock.append(new Uint8Array(await e.data.arrayBuffer())) : null;
                input.received(at, ms, usable);
                if (ms === null) clock = null;
                if (!disposed) setAudioMs(ms);
              }).catch(() => {
                clock = null;
                input.received(at, null, usable);
                if (!disposed) setAudioMs(null);
              });
            } else input.received(at, null, usable);
            // 接近后端 20MB 上限：自动收尾并直接进转录，不让录音白费
            if (bytesRef.current >= MAX_BYTES && rec.state !== 'inactive') {
              // 与用户点击完成共用同一条收尾路径，先 flush 不足一百毫秒的 PCM
              // 尾帧，再停止 MediaRecorder，禁止实时原文漏掉最后几个字。
              stopRecorder('complete');
            }
          }
        };
        const settle = async () => {
          if (finishModeRef.current === 'complete' && chunksRef.current.length > 0) {
            setFinalizationStage(2);
            await liveTranscriptionRef.current?.finish();
            const liveSessionId = uploadSessionIdRef.current;
            if (liveSessionId && livePcmCompleteRef.current && navigator.onLine) {
              // upstream final 先到浏览器，MAP 随后才把最终原文写入会话。
              // 完成音频条目前短轮询确认持久化，避免极小竞态让已成功实时转写又跑一遍批处理。
              for (let attempt = 0; attempt < 10; attempt++) {
                const liveStatus = await getRecordingUpload(liveSessionId).catch(() => null);
                if (!liveStatus?.success
                    || liveStatus.data.liveTranscriptStatus === 'completed'
                    || liveStatus.data.liveTranscriptStatus === 'degraded') break;
                await new Promise((resolve) => window.setTimeout(resolve, 200));
              }
            }
            await vaultWriteQueueRef.current;
            // 离线结束时先停麦、落盘，留在这里等联网。离开时不再自动提交。
            do {
              if (!navigator.onLine) {
                if (disposed) return;
                setWaitingForNetwork(true);
                await new Promise<void>(resolve => { resumeSavingRef.current = resolve; });
                resumeSavingRef.current = null;
                if (disposed || finishModeRef.current !== 'complete') return;
                setWaitingForNetwork(false);
              }
              queueLiveChunk();
              await uploadQueueRef.current;
            } while (!navigator.onLine);
            await vaultWriteQueueRef.current;
            setFinalizationStage(3);
            const sessionId = uploadSessionIdRef.current;
            if (sessionId && !liveUploadFailedRef.current && uploadBufferRef.current.fullyConfirmed(bytesRef.current)) {
              const completionStartedAt = Date.now();
              let serverOwnsCompletion = recordingCompletionOwnershipAfterRequestIssued();
              await vaultMarkServerCompletion(vaultIdRef.current, sessionId);
              let completed = await completeRecordingUpload(
                sessionId,
                MAX_FOREGROUND_COMPLETION_WAIT_MS,
              ).catch(() => null);
              // 弱网下 /complete 的响应可能丢失，而服务端其实已创建条目。直接回退整文件
              // 上传会造成重复录音，所以先回读会话状态并幂等重试 /complete：服务端对已完成
              // 会话会返回同一条目（reused），不会重复创建。
              // completing / completed 表示服务端已经拥有完成流程。即使对象存储重试超过
              // 普通弱网窗口，也禁止转整文件上传制造第二条记录。前台等待达到硬上限后，
              // 将服务端会话写入本地保险箱并退出抽屉；下次进页先恢复同一幂等会话。
              let uncertainAttempts = 0;
              let serverOwnedAttempts = 0;
              while (shouldContinueRecordingCompletionRetry(
                completed?.success === true,
                uncertainAttempts,
                serverOwnedAttempts,
                Date.now() - completionStartedAt,
              )) {
                const delayMs = serverOwnsCompletion
                  ? 5000
                  : Math.min(5000, 1000 * (uncertainAttempts + 1));
                const remainingBeforeDelay = Math.max(
                  0,
                  MAX_FOREGROUND_COMPLETION_WAIT_MS - (Date.now() - completionStartedAt),
                );
                if (remainingBeforeDelay === 0) break;
                await new Promise((r) => setTimeout(r, Math.min(delayMs, remainingBeforeDelay)));
                const remainingForStatus = Math.max(
                  0,
                  MAX_FOREGROUND_COMPLETION_WAIT_MS - (Date.now() - completionStartedAt),
                );
                if (remainingForStatus === 0) break;
                const status = await getRecordingUpload(sessionId, remainingForStatus).catch(() => null);
                // cancel/过期清理会直接删除会话并返回 NOT_FOUND，不能继续空转重试
                // 两分多钟。仅网络错误保留重试，因为此时无法判断服务端是否已完成。
                if (shouldStopRecordingCompletionRetry(status)) {
                  serverOwnsCompletion = false;
                  await vaultClearServerCompletion(vaultIdRef.current);
                  break;
                }
                const previousOwnership = serverOwnsCompletion;
                serverOwnsCompletion = nextRecordingCompletionOwnership(
                  serverOwnsCompletion,
                  status,
                );
                const ownershipTransition = recordingCompletionOwnershipTransition(
                  previousOwnership,
                  serverOwnsCompletion,
                );
                if (ownershipTransition === 'acquired') {
                  // 首次确认服务端已接管就立即持久化绑定。不等前台轮询耗尽，
                  // 因为移动系统可能在等待期间回收页面。
                  await vaultMarkServerCompletion(vaultIdRef.current, sessionId);
                } else if (ownershipTransition === 'released') {
                  await vaultClearServerCompletion(vaultIdRef.current);
                }
                if (serverOwnsCompletion) {
                  serverOwnedAttempts++;
                } else {
                  uncertainAttempts++;
                }
                // uploading / completing / completed 均可安全重试（幂等），completed 通常直接回条目。
                const remainingForCompletion = Math.max(
                  0,
                  MAX_FOREGROUND_COMPLETION_WAIT_MS - (Date.now() - completionStartedAt),
                );
                if (remainingForCompletion === 0) break;
                if (!serverOwnsCompletion) {
                  serverOwnsCompletion = recordingCompletionOwnershipAfterRequestIssued();
                  await vaultMarkServerCompletion(vaultIdRef.current, sessionId);
                }
                completed = await completeRecordingUpload(
                  sessionId,
                  remainingForCompletion,
                ).catch(() => null);
                // completed 会话的条目若已被另一标签页删除，后端会明确返回不可恢复错误。
                // 此时结束服务端恢复循环，转用本地保险文件；网络空响应和 5xx 仍保留归属。
                if (shouldFallbackCompletedRecording(status, completed)) {
                  serverOwnsCompletion = false;
                  await vaultClearServerCompletion(vaultIdRef.current);
                  break;
                }
              }
              if (completed?.success) {
                if (finishModeRef.current !== 'complete') return;
                onUploadedRef.current(
                  completed.data.entry,
                  vaultIdRef.current,
                  targetStoreIdRef.current || storeId,
                  completed.data.deferredTranscriptionRunId,
                );
                onClose();
                return;
              }
              if (serverOwnsCompletion) {
                await vaultMarkServerCompletion(vaultIdRef.current, sessionId);
                setLiveProtection('local');
                onServerCompletionDeferredRef.current();
                return;
              }
              liveUploadFailedRef.current = true;
              setLiveProtection('local');
            }
            const baseMime = (rec.mimeType || mimeRef.current).split(';')[0] || 'audio/webm';
            const blob = new Blob(chunksRef.current, { type: baseMime });
            const file = new File([blob], fileNameRef.current || buildFileName(recordingExtension(baseMime)), { type: baseMime });
            if (sessionId) void cancelRecordingUpload(sessionId);
            if (finishModeRef.current !== 'complete') return;
            onCompleteRef.current(file, vaultIdRef.current, targetStoreIdRef.current || storeId);
          } else if (finishModeRef.current === 'discard') {
            // 用户主动放弃：保险箱一并清掉，不留恢复弹窗骚扰
            await vaultWriteQueueRef.current;
            void vaultDeleteSession(vaultIdRef.current);
            await uploadQueueRef.current;
            const sessionId = uploadSessionIdRef.current;
            if (sessionId) void cancelRecordingUpload(sessionId);
          }
          // abandon（录音中被卸载）：保留保险箱，下次进页提示恢复
          if (finishModeRef.current !== 'abandon') onClose();
        };
        rec.onstop = () => {
          stream.getTracks().forEach(track => track.stop());
          if (finishModeRef.current === 'abandon') return;
          if (!bytesRef.current && finishModeRef.current === 'complete') {
            setUnavailableReason('未收到音频，无法保存。请检查麦克风后重新录音。');
            setState('unavailable');
            return;
          }
          if (finishModeRef.current === 'recording') {
            deferToFullRecording();
            setPanel(null);
            if (!bytesRef.current) {
              setUnavailableReason('麦克风已停止，未收到音频。请检查权限后重新录音。');
              setState('unavailable');
            } else {
              setInterrupted(true);
              setState('paused');
            }
            stoppedActionRef.current = () => {
              stoppedActionRef.current = null;
              void settle();
            };
            return;
          }
          void settle();
        };
        const options = { signal: events.signal };
        const checkTrack = () => {
          if (disposed || finishModeRef.current !== 'recording' || rec.state === 'inactive') return;
          if (track.readyState === 'ended') {
            deferToFullRecording();
            rec.stop();
          } else {
            const muted = track.muted || !track.enabled;
            setMicMuted(muted);
            if (muted && rec.state === 'recording') deferToFullRecording();
          }
        };
        for (const event of ['mute', 'unmute', 'ended']) track.addEventListener(event, checkTrack, options);
        const checkpoint = () => {
          if (rec.state !== 'recording') return;
          flushRecording(rec);
          deferToFullRecording();
        };
        const startChecking = () => {
          input.restart(performance.now());
          setInputIssue(null);
        };
        const background = () => {
          backgrounded = true;
          setInputIssue(null);
          // 隐藏后可能仍在收音，随后冻结或退出时仍要再冲刷一次。
          checkpoint();
        };
        const foreground = () => {
          if (document.hidden) return;
          if (backgrounded) {
            backgrounded = false;
            setReturned(true);
            startChecking();
          }
          checkTrack();
          if (rec.state === 'recording') {
            void audioCtxRef.current?.resume().catch(() => {});
          }
          if (navigator.onLine) retryUploads();
        };
        const retryUploads = () => {
          setOffline(false);
          if (persistedCount < chunksRef.current.length && finishModeRef.current !== 'discard') persistPending();
          resumeSavingRef.current?.();
          if (finishModeRef.current === 'recording' && liveUploadFailedRef.current) queueLiveChunk();
        };
        document.addEventListener('visibilitychange', () => {
          if (document.hidden) background();
          else foreground();
        }, options);
        document.addEventListener('freeze', background, options);
        document.addEventListener('resume', foreground, options);
        window.addEventListener('pagehide', background, options);
        window.addEventListener('pageshow', foreground, options);
        rec.addEventListener('resume', startChecking, options);
        window.addEventListener('offline', () => {
          setOffline(true);
          checkpoint();
          deferToFullRecording();
        }, options);
        window.addEventListener('online', retryUploads, options);
        // 运营商切网可能不发 online 事件。暂停时也应当补齐已经录下的部分。
        const retryTimer = window.setInterval(() => {
          if (navigator.onLine && (liveUploadFailedRef.current || resumeSavingRef.current)) retryUploads();
        }, 8000);
        events.signal.addEventListener('abort', () => window.clearInterval(retryTimer));
        const ctx = audioCtxRef.current;
        if (ctx && attachPcm) {
          try {
            const source = ctx.createMediaStreamSource(stream);
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 512;
            source.connect(analyser);
            analyserRef.current = analyser;
            liveCaptureRef.current = attachPcm(source, (pcm) => {
              // liveCapture.stop 会同步冲刷不足 100ms 的尾帧。用户可能在暂停时
              // 点击完成，此时 recorder.state 仍是 paused，但完成锁已取得，尾帧仍须发送。
              if (!shouldForwardLivePcm(
                liveCaptureEnabledRef.current,
                rec.state,
                finalizationLockedRef.current,
              )) return;
              if (liveTranscriptionRef.current) {
                liveTranscriptionRef.current.send(pcm);
                return;
              }
              if (!livePcmCompleteRef.current) return;
              // API 会话建立前只短时保留 PCM。超过上限立即整路降级，禁止静默丢掉
              // 中段后继续发送连续序号并把不完整原文误标为 completed。
              if (!bufferPendingLivePcm(pendingLivePcmRef.current, pcm)) {
                deferToFullRecording();
                setLiveTranscriptMessage('连接耗时过长，录音结束后将自动完整转写');
              }
            });
          } catch {
            deferToFullRecording();
            setLiveTranscriptMessage('当前浏览器无法实时取流，录音结束后将自动转写');
          }
        } else {
          deferToFullRecording();
          setLiveTranscriptMessage('当前浏览器无法实时取流，录音结束后将自动转写');
        }
        // PCM 捕获必须先于 MediaRecorder。只有覆盖录音全生命周期的连续 PCM
        // 才允许实时原文标记 completed；捕获初始化失败时则明确走完整文件校准。
        // 1s 一片：既能实时统计体积，又保证中途异常时已录内容不整段丢失。
        rec.start(1000);
        startChecking();
        setState('recording');
        checkTrack();
        if (document.hidden) background();
        else if (!navigator.onLine) checkpoint();
        // 系统可能不派发 mute，也可能只停止交出音频。手动暂停和收尾期间不检查、不续录。
        const inputTimer = window.setInterval(() => {
          if (backgrounded || document.hidden || stateRef.current !== 'recording' || finishModeRef.current !== 'recording') return;
          checkTrack();
          setInputIssue(input.issue(performance.now(), rec.state, track));
        }, 500);
        events.signal.addEventListener('abort', () => window.clearInterval(inputTimer));
      } catch {
        if (disposed) return;
        events.abort();
        cleanup();
        recorderRef.current = null;
        setUnavailableReason('无法访问麦克风，请检查浏览器的麦克风权限，或改用上传音频文件');
        setState('unavailable');
      }
    })();
    return () => { disposed = true; events.abort(); cleanup(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 活动时间只用于提示采集滞后和不支持逐包计时的封装，不能把锁屏等待算成已录音频。
  const recordedMs = useRef(0);
  useEffect(() => {
    if (state !== 'recording' || micMuted) return;
    const start = performance.now();
    const update = () => setActiveSeconds(Math.floor((recordedMs.current + performance.now() - start) / 1000));
    const id = window.setInterval(update, 500);
    const onVisibility = () => {
      update();
      release?.();
      release = keepRecordingScreenAwake();
    };
    let release = keepRecordingScreenAwake();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisibility);
      release?.();
      recordedMs.current += performance.now() - start;
      setActiveSeconds(Math.floor(recordedMs.current / 1000));
    };
  }, [state, micMuted]);

  // 完成阶段单独计时：用户最容易把这段网络确认误判为卡死。
  useEffect(() => {
    if (state !== 'finalizing') return;
    const id = window.setInterval(() => setFinalizingSeconds(value => value + 1), 1000);
    return () => window.clearInterval(id);
  }, [state]);

  // 滚动波形绘制
  useEffect(() => {
    if (state !== 'recording' && state !== 'paused') return;
    // 按帧采样峰值，仅在波形有新的一格时读取样式、重绘画布。
    const analyser = analyserRef.current;
    const data = analyser && new Uint8Array(analyser.fftSize);
    let bucketPeak = 0;
    let bucketStart = performance.now();
    let painted = false;
    const draw = () => {
      if (state === 'recording') rafRef.current = requestAnimationFrame(draw);
      if (document.hidden) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      if (analyser && data && state === 'recording') {
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sum += v * v;
        }
        const level = Math.min(1, Math.sqrt(sum / data.length) * 3);
        bucketPeak = Math.max(bucketPeak, level);
        peakLevelRef.current = Math.max(peakLevelRef.current, level);
        const now = performance.now();
        if (now - bucketStart >= WAVEFORM_BUCKET_MS) {
          levelsRef.current.push(bucketPeak);
          bucketPeak = 0;
          bucketStart = now;
          if (levelsRef.current.length > 600) levelsRef.current.shift();
        } else if (painted) return;
      } else if (painted) return;
      painted = true;
      const g = canvas.getContext('2d');
      if (!g) return;
      const { width, height } = canvas;
      g.clearRect(0, 0, width, height);
      // 颜色从 token 读，浅深两档与作用域皮肤自动一致
      const computed = window.getComputedStyle(canvas);
      const activeColor = computed.color;
      const idleColor = computed.getPropertyValue('--border-subtle').trim() || activeColor;
      const barW = 7;
      const gap = 6;
      const maxBars = Math.floor(width / (barW + gap));
      const slice = levelsRef.current.slice(-maxBars);
      const frozen = stateRef.current === 'paused';
      for (let i = 0; i < maxBars; i++) {
        const x = i * (barW + gap);
        const recorded = i < slice.length;
        const level = recorded ? Math.max(0.08, slice[i]) : 0.06;
        const h = Math.max(4, level * height);
        g.fillStyle = recorded && !frozen ? activeColor : idleColor;
        g.fillRect(x, (height - h) / 2, barW, h);
      }
    };
    rafRef.current = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafRef.current);
  }, [state]);

  // 录音中拦截关闭/刷新：给用户一次反悔机会（即使强关，分片已在保险箱，下次可恢复）
  useEffect(() => {
    if (state !== 'recording' && state !== 'paused' && state !== 'finalizing') return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [state]);

  const togglePause = () => {
    const rec = recorderRef.current;
    if (!rec) return;
    setInputIssue(null);
    if (rec.state === 'recording') {
      // 先冲刷尾帧再切换 recorder.state；回调门禁仍看到 recording，暂停前的
      // 最后不足一帧样本不会被 shouldForwardLivePcm 当成暂停数据丢弃。
      liveCaptureRef.current?.pause();
      flushRecording(rec);
      rec.pause();
      setState('paused');
    } else if (rec.state === 'paused') {
      rec.resume();
      liveCaptureRef.current?.resume();
      setState('recording');
    }
  };

  const paused = state === 'paused';
  /*
   * 断线重连的等待期在 socket 内部记作 'connecting'，但用户看到的现实是
   * 「字幕断了、N 秒后再试」——稿面 cap-A2 画的正是这一刻（不可用 + 倒计时同屏）。
   * 只认 'degraded' 的话，这段等待会显示成「连接中」，倒计时也没地方落。
   */
  const liveView = (liveTranscriptState === 'degraded' || liveRetryAt != null)
    ? 'degraded' as const
    : liveTranscriptState;
  const captureChips = describeCaptureChips({
    localBytes,
    uploadedBytes: protectedBytes,
    protection: liveProtection,
    paused,
    vaultPersisted,
  });
  const liveTranscriptTitle = describeLiveTranscriptTitle({
    state: liveView,
    paused,
    expanded: liveTranscriptExpanded,
    sentenceCount: liveSentences.length,
  });
  const retryCountdown = describeRetryCountdown(liveRetryAt, retryNow);

  // 实时原文是一整段累计文本，「第几句」「这句几点出现的」都要在这里算出来
  useEffect(() => {
    setLiveSentences(prev => advanceLiveSentenceLog(prev, liveTranscript, elapsedRef.current));
  }, [liveTranscript]);

  // 设备自检结论每秒更新一次就够；跟着绘制帧走会把整棵树每秒重渲染六十次
  useEffect(() => {
    if (state !== 'recording' && state !== 'paused') return;
    const id = window.setInterval(() => setPeakLevel(peakLevelRef.current), 1000);
    return () => window.clearInterval(id);
  }, [state]);

  // 倒计时只在真有一次已排期的重连时才走秒
  useEffect(() => {
    if (liveRetryAt == null) return;
    setRetryNow(Date.now());
    const id = window.setInterval(() => setRetryNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [liveRetryAt]);

  const body = state === 'unavailable' ? (
    /*
      稿面 v2-S8：一枚锁、一句「需要麦克风权限」、一段说清「还能做什么」的正文，
      再给两颗按钮。此前只有一颗「上传音频文件」——没有权限的人第一反应是
      「怎么给权限」，那条路没有出口，他就卡在这一屏了。
    */
    <div
      /*
        稿面 v2-S8 这块是一张**白底描边卡**。平铺在页面底色上时，它与页面其它内容
        之间没有任何边界，读起来像一段说明文字而不是一个需要处理的状态。
      */
      // 垂直方向走 auto 外边距：`self-start` 把这张矮卡钉在顶上，底下空出约六成屏，
      // 读起来像页面只加载了一半（S8 判分记的这处）；而父级默认的 stretch 又会把卡面
      // 拉到上千像素高。auto 外边距两头都躲开——比容器矮就居中，比容器高就退回顶部对齐，
      // 不会把抬头顶出滚动区。
      className="mx-auto my-auto flex w-full max-w-[360px] flex-col gap-4 rounded-xl px-5 py-6"
      style={{ background: 'var(--bg-card)', border: '1px solid var(--border-faint)' }}
    >
      <div className="flex items-center gap-2.5">
        <Lock size={20} style={{ color: 'var(--text-primary)' }} aria-hidden />
        <p className="text-[19px] font-bold text-token-primary">需要麦克风权限</p>
      </div>
      <p className="text-[13px] leading-relaxed text-token-secondary">
        系统已拒绝麦克风访问，无法开始录音。你仍可以上传已有音频文件获得完整转录能力。
      </p>
      {/* 浏览器给的原话保留在下面一行：它比通用文案更能定位到底卡在哪一层 */}
      {unavailableReason && (
        <p className="text-[12px] leading-relaxed text-token-muted">{unavailableReason}</p>
      )}
      <div className="flex flex-wrap items-center gap-2.5">
        <button
          type="button"
          onClick={() => setPermissionHelpOpen(value => !value)}
          aria-expanded={permissionHelpOpen}
          className="flex min-h-11 cursor-pointer items-center justify-center rounded-lg px-5 text-[14px] font-semibold"
          style={{ background: 'var(--button-primary-bg)', color: 'var(--button-primary-fg)' }}>
          前往系统设置
        </button>
        <button
          type="button"
          onClick={() => { onClose(); onPickFile(targetStoreId || storeId); }}
          data-testid="recording-unavailable-upload"
          className="flex min-h-11 cursor-pointer items-center justify-center rounded-lg px-5 text-[14px] font-semibold"
          style={{ background: 'var(--bg-card)', border: '1px solid var(--border-default)', color: 'var(--text-primary)' }}>
          上传文件
        </button>
      </div>
      {/*
        网页开不了系统设置面板——浏览器没有这个 API。所以这颗按钮兑现的是
        「告诉你在哪一格里改」，而不是假装能替你打开它（no-rootless-tree）。
      */}
      {permissionHelpOpen && (
        <div
          className="rounded-lg px-3.5 py-3 text-[12px] leading-relaxed"
          style={{ background: 'var(--bg-card)', border: '1px solid var(--border-faint)', color: 'var(--text-secondary)' }}>
          <p className="mb-1.5 font-semibold text-token-primary">网页无法替你打开系统设置，路径在这里：</p>
          <p>浏览器：地址栏左侧的锁形图标 → 网站设置 → 麦克风 → 允许，然后刷新本页。</p>
          <p className="mt-1">macOS：系统设置 → 隐私与安全性 → 麦克风 → 勾选你的浏览器。</p>
          <p className="mt-1">Windows：设置 → 隐私和安全性 → 麦克风 → 允许桌面应用访问。</p>
        </div>
      )}
    </div>
  ) : state === 'finalizing' ? (
    <div
      data-testid="recording-finalizing-panel"
      aria-live="polite"
      className="mx-auto flex min-h-full w-full max-w-[380px] flex-col items-center justify-center gap-5 py-8 text-center">
      <motion.div
        className="flex h-20 w-20 items-center justify-center rounded-3xl"
        style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-faint)' }}
        animate={{ borderColor: ['var(--border-faint)', 'var(--accent-primary)', 'var(--border-faint)'] }}
        transition={{ duration: 2.2, repeat: Infinity }}>
        <MapSpinner size={28} />
      </motion.div>
      <div>
        <p className="text-[18px] font-semibold text-token-primary">{waitingForNetwork ? '录音已结束，等待联网' : '正在创建录音结果'}</p>
        <p className="mt-2 text-[12px] leading-relaxed text-token-muted">
          {waitingForNetwork
            ? vaultPersisted ? '录音已暂存本机。保持本页打开，联网后会自动补传。' : '本机未能完整保存，请保持本页打开并恢复网络。'
            : finalizationStage === 1
            ? '正在锁定最后一段声音，避免结束瞬间漏字。'
            : finalizationStage === 2
              ? '正在核对并补传最后的录音分片。'
              : '录音已经安全保存，正在创建可立即播放的结果页。'}
        </p>
        <p className="mt-2 text-[11px] tabular-nums text-token-muted">
          已等待 {formatElapsed(finalizingSeconds)}{!waitingForNetwork && ' · 正在确认保存进度'}
        </p>
      </div>

      <div
        className="w-full rounded-xl p-4"
        style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-faint)' }}
        aria-label="录音完成进度">
        <div className="grid grid-cols-3 gap-2">
          {[
            { label: '锁定录音', stage: 1, icon: Check },
            { label: '完成上传', stage: 2, icon: CloudUpload },
            { label: '创建结果页', stage: 3, icon: FileCheck2 },
          ].map(({ label, stage, icon: Icon }) => {
            const done = finalizationStage > stage;
            const active = finalizationStage === stage;
            return (
              <div key={label} className="flex min-w-0 flex-col items-center">
                <span
                  className="flex h-8 w-8 items-center justify-center rounded-full"
                  style={{
                    background: done ? 'var(--semantic-success-soft)' : 'var(--bg-primary)',
                    color: done ? 'var(--semantic-success-text)' : active ? 'var(--accent-primary)' : 'var(--text-muted)',
                    border: '1px solid var(--border-faint)',
                  }}>
                  {active && !done ? <MapSpinner size={13} /> : <Icon size={14} />}
                </span>
                <span className="mt-2 text-[10px] leading-4 text-token-muted">{label}</span>
              </div>
            );
          })}
        </div>
        <div className="mt-3 h-1.5 overflow-hidden rounded-full" style={{ background: 'var(--bg-tertiary)' }}>
          <span
            className="block h-full rounded-full transition-all duration-300 motion-reduce:transition-none"
            style={{
              width: `${finalizationStage === 1 ? 20 : finalizationStage === 2 ? 62 : 92}%`,
              background: 'var(--accent-primary)',
            }}
          />
        </div>
      </div>

      {waitingForNetwork && !vaultPersisted && (
        <Button variant="secondary" onClick={() => {
          const url = URL.createObjectURL(new Blob(chunksRef.current, { type: mimeRef.current }));
          const link = document.createElement('a');
          link.href = url;
          link.download = fileNameRef.current;
          link.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
        }}>下载录音备份</Button>
      )}
      {waitingForNetwork && vaultPersisted ? (
        <Button variant="ghost" onClick={() => {
          finishModeRef.current = 'abandon';
          onClose();
        }}>保留草稿，稍后在本库恢复</Button>
      ) : <p className="text-[11px] leading-relaxed text-token-muted">
        {waitingForNetwork ? '请勿刷新或关闭页面' : '保存后可直接回放，确认录音内容。'}
      </p>}
    </div>
  ) : null;

  const capturing = state === 'recording' || paused;
  const currentSentence = liveView === 'live' ? liveSentences.at(-1) : undefined;
  const marked = marks.some(m => currentSentence
    ? matchesRecordingMark(m, currentSentence)
    : !m.sentence && m.atSec === elapsed);
  const title = storeOptions.find(o => o.id === targetStoreId)?.name || storeName || '当前知识库';
  const summary = recordingSyncSummary({
    localBytes, uploadedBytes: protectedBytes, protection: liveProtection, paused, vaultPersisted,
  });
  const issue = state === 'recording' ? inputIssue : null;
  const systemPaused = issue === 'paused';
  const canResume = paused || systemPaused;
  const deckMode = state === 'recording' && (issue || micMuted) ? 'paused' : state;
  const showLockHint = !returned && state === 'recording' && !micMuted && !issue && activeSeconds < 6;
  // 历史时长差只在结束时提醒核对，不能据此认定回到前台后仍没收音。
  const lagging = audioMs !== null && activeSeconds - elapsed >= 4;
  const timeLabel = audioMs === null ? '录制用时' : '已录音频';
  const inputWarning = interrupted ? '系统已停止麦克风，请点「结束录音」保存已录部分'
    : systemPaused ? '系统暂停了录音，请点「继续」恢复收音'
    : issue === 'muted' ? '麦克风暂时不可用，请检查是否静音或被其他应用占用'
    : issue === 'stalled' ? '还没收到新音频，请检查麦克风。若仍未恢复，请先结束录音并保存。'
    : null;
  const deferred = returned && liveView === 'degraded' && retryCountdown === null;
  const warning = inputWarning ?? (offline ? '网络已断开，联网后自动补传'
    : liveView === 'degraded' && !deferred
      ? [degradedAtSec == null ? '实时原文暂不可用' : `实时转写在 ${formatElapsed(degradedAtSec)} 中断`,
          retryCountdown ?? '结束后补转写'].join(' · ')
      : null);
  const askClose = () => {
    if (state === 'finalizing') return;
    if (state === 'unavailable') { onClose(); return; }
    if (capturing) setPanel('discard');
    else stopRecorder('discard');
  };
  const discard = (pick: boolean) => {
    if (!canDiscardRecording(finalizationLockedRef.current)) return;
    setPanel(null);
    stopRecorder('discard');
    if (pick) onPickFile(targetStoreId || storeId);
  };
  const keys = (
    <div className="recording-actions">
      <div className="keys">
        <button className="key hold" disabled={!capturing || interrupted} aria-label={interrupted ? '麦克风已停止' : canResume ? '继续录音' : '暂停录音'} onClick={togglePause}>
          {interrupted ? <><Pause />已停</> : canResume ? <><Play />继续</> : <><Pause />暂停</>}
        </button>
        <button className="key mark" disabled={!capturing} aria-pressed={marked}
          aria-label={marked ? '取消当前标记' : '标记当前录音'}
          onClick={() => setMarks(prev => toggleRecordingMark(prev, currentSentence, elapsed))}>
          <Bookmark fill={marked ? 'currentColor' : 'none'} />{marked ? '已标' : '标记'}
        </button>
        <button className="key end" disabled={!capturing} aria-label="结束录音并转成文字"
          onClick={() => setPanel('finish')}><Square />结束录音</button>
      </div>
    </div>
  );
  const more = panel === 'more';
  const silent = panel === 'finish' && peakLevelRef.current < 0.02;
  const panelTitle = panel === 'status' ? '录音状态' : more ? '更多操作'
    : panel === 'finish' ? '结束录音并转成笔记？' : panel === 'pick' ? '放弃录音并上传文件？' : '放弃本次录音？';

  return (
    <Modal.Root open onOpenChange={open => { if (!open && !panel) askClose(); }}>
      <Modal.Portal>
        <Modal.Overlay className="recorder-backdrop">
          <Modal.Content className="field-recorder" aria-describedby={undefined}
            data-mode={deckMode} data-focus={liveTranscriptExpanded && !body}
            onOpenAutoFocus={event => {
              // 默认聚焦容器，避免自动选中透明的原生下拉框。
              event.preventDefault();
              (event.target as HTMLElement).focus({ preventScroll: true });
            }}
            onEscapeKeyDown={event => {
              if (liveTranscriptExpanded && !panel) {
                event.preventDefault();
                setLiveTranscriptExpanded(false);
              }
            }}>
            <header>
              <Modal.Title>录音转笔记</Modal.Title>
              <span className="slash" aria-hidden>/</span>
              <label className="destination">
                <BookOpen /><span>{title}</span>
                {storeOptions.length > 0 && <>
                  <ChevronDown />
                  <select aria-label="选择保存到哪个知识库" value={targetStoreId}
                    onChange={event => { void changeDestination(event.target.value); }}
                    disabled={state === 'finalizing' || changingDestination}>
                    {storeOptions.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
                  </select>
                </>}
              </label>
              <button className="more" disabled={state === 'finalizing'} aria-label="更多操作"
                aria-expanded={more} onClick={() => setPanel('more')}><MoreHorizontal /></button>
              <button className="close" disabled={state === 'finalizing'} aria-label="取消录音"
                onClick={askClose}><X /></button>
            </header>
            {body ? <div className="flex min-h-0 flex-1 overflow-y-auto overscroll-contain px-4">{body}</div> :
              <div className="workspace">
                <div className="console">
                  <div className="hardware">
                    <div className="machine recording-deck" data-testid="recording-state" data-state={state} data-interrupted={interrupted}>
                      <div className="face" aria-hidden>
                        <TapeLandscape />
                        <div className="label"><i className="lamp" />FIELD NOTES / A <b>60</b></div>
                        <div className="transport reels" data-testid="recording-waveform">
                          <div className="spool"><i className="rotor" /></div>
                          <canvas ref={canvasRef} width={468} height={128} />
                          <div className="spool"><i className="rotor" /></div>
                        </div>
                        <div className="scale" />
                      </div>
                      <div className="counter">
                        <time data-testid="recording-elapsed" title={timeLabel}>{formatElapsed(elapsed)}</time>
                        <div className="vents" />
                        <span className="state" role="status">
                          {state === 'requesting' ? <><MapSpinner size={14} />请求麦克风权限</>
                            : interrupted ? <><AlertTriangle />录音中断</>
                            : canResume ? <><Pause />已暂停</>
                            : issue ? <><AlertTriangle />收音异常</>
                            : micMuted ? <><Pause />等待收音</> : <><Mic />正在录音</>}
                        </span>
                      </div>
                    </div>
                  </div>
                  <button className="sync" data-alert={summary.warning} onClick={() => setPanel('status')}
                    aria-describedby={showLockHint ? 'recording-lock-hint' : undefined}
                    aria-label="查看录音状态" data-testid="recording-guard-chips">
                    <span>
                      {summary.warning ? <AlertTriangle /> : <ShieldCheck />}
                      {summary.text}<ChevronRight />
                    </span>
                    {summary.progress != null && <span role="progressbar" aria-label="上传进度"
                      aria-valuenow={summary.progress} className="line"><i style={{ width: `${summary.progress}%` }} /></span>}
                    {showLockHint && <span id="recording-lock-hint" className="text-[12px] leading-4 text-token-muted">
                      锁屏可能暂停收音，解锁后会自动检查
                    </span>}
                  </button>
                  {!stacked && !liveTranscriptExpanded && keys}
                </div>
                <RecordingTranscript sentences={liveSentences} marks={marks} title={liveTranscriptTitle}
                  message={liveTranscriptMessage} warning={warning} deferred={deferred} expanded={liveTranscriptExpanded}
                  active={state === 'recording' && liveView === 'live'}
                  onExpand={() => setLiveTranscriptExpanded(value => !value)} />
                {(stacked || liveTranscriptExpanded) && keys}
              </div>}
            <Dialog open={panel !== null && state !== 'finalizing'}
              onOpenChange={open => { if (!open) setPanel(null); }}
              maxWidth={400} zIndex={110} title={panelTitle} contentClassName="recorder-options"
              content={panel === 'status' ? (
                <div className="recorder-details">
                  <p>{recordingName} · {title}</p>
                  <p>{timeLabel} {formatElapsed(elapsed)} · {audioMs === null ? '实际时长以回放为准' : '按已收到的音频分片计时'}</p>
                  <p data-testid="recording-mic-health" data-alert={!!inputWarning}>{inputWarning ?? (paused ? '已手动暂停，点「继续」恢复录音。'
                    : micMuted ? '等待收音' : describeMicHealth(peakLevel, elapsed))}</p>
                  {captureChips.map(chip => <p key={chip.key} data-alert={chip.tone === 'warning'}>{chip.label}</p>)}
                  {localBytes > 0 && <p>已上传 {formatCapturedSize(protectedBytes)} / {formatCapturedSize(localBytes)}</p>}
                  {!paused && !inputWarning && <p>锁屏或切到后台可能暂停收音。返回后会自动检查，未恢复时会提醒你。</p>}
                  {liveProtection === 'local' && <p>暂时无法上传，网络恢复后会自动补传。</p>}
                  <p>{liveTranscriptTitle}</p>
                </div>
              ) : more ? (
                <div className="recorder-options-list">
                  <button onClick={() => capturing ? setPanel('pick') : discard(true)}><FileUp />上传已有音频文件</button>
                  <button onClick={askClose}><X />放弃本次录音</button>
                </div>
              ) : (
                <div className="recorder-details">
                  {panel === 'finish' ? <>
                    <p>{timeLabel} {formatElapsed(elapsed)} · 保存至「{title}」</p>
                    {lagging && <p data-alert="true">录音时长短于录制用时，保存后请核对回放。</p>}
                    {marks.length > 0 && <p>本次的 {marks.length} 处标记仅供现场回看。如需保留，请返回标记列表复制。</p>}
                    {silent && <p data-alert="true">整段录音几乎没有检测到声音，转录可能失败。请检查麦克风。</p>}
                  </> : <p>放弃后，本次录音和标记将无法恢复。</p>}
                </div>
              )}
              actions={panel && !more && panel !== 'status' ? <>
                <Button variant="ghost" onClick={() => setPanel(null)}>返回录音</Button>
                {panel === 'finish'
                  ? <Button variant="primary" onClick={() => { setPanel(null); stopRecorder('complete'); }}>
                      {silent ? '仍要转成文字' : '结束并转成笔记'}
                    </Button>
                  : <Button variant="danger" onClick={() => discard(panel === 'pick')}>
                      {panel === 'pick' ? '放弃并选择文件' : '放弃录音'}
                    </Button>}
              </> : undefined}
            />
          </Modal.Content>
        </Modal.Overlay>
      </Modal.Portal>
    </Modal.Root>
  );
}
