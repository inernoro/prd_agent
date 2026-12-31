/**
 * 直出模式面板（双模式）
 *
 * 模式 A（输入模式）：走 props.externalRunId === undefined
 *   用户输入 prompt + 选参数 → 提交 → 内嵌轮询。独立使用时可直接挂在页面里。
 *
 * 模式 B（纯输出模式）：走 props.externalRunId !== undefined
 *   由外层（如统一入口页）已经创建好 run，panel 只负责展示 canvas + 进度 +
 *   完成后的 videoAssetUrl。输入区隐藏。
 *
 * 设计风格参考：Sora / Pika —— 黑色沉浸、单焦点画布、prompt 前置
 */
import { AiComposer, AiSubmitButton } from '@/components/design/AiComposer';
import React, { useCallback, useEffect, useState } from 'react';
import { Sparkles, Play, Download, RefreshCw, Wand2, Clock, Maximize2, AlertCircle, ChevronDown, ChevronUp, Zap, Scale, Crown, Monitor, Smartphone, Square } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/cn';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { toast } from '@/lib/toast';
import { formatVideoGenerationError } from '@/lib/videoGenerationError';
import { resolveApiUrl } from '@/services/real/apiClient';
import {
  createVideoGenRunReal,
  cancelVideoGenRunReal,
  createVideoGenDownloadTicketReal,
  getVideoGenRunReal,
} from '@/services/real/videoAgent';
import {
  OPENROUTER_VIDEO_MODELS,
  VIDEO_MODEL_TIERS,
  type VideoGenRun,
} from '@/services/contracts/videoAgent';

const TIER_ICONS = { economy: Zap, balanced: Scale, premium: Crown } as const;

type AspectRatio = '16:9' | '9:16' | '1:1';
type Resolution = '480p' | '720p' | '1080p';

const DURATION_OPTIONS = [5, 8, 10, 12, 15] as const;
const ASPECT_OPTIONS: { value: AspectRatio; label: string; icon: LucideIcon }[] = [
  { value: '16:9', label: '横屏 16:9', icon: Monitor },
  { value: '9:16', label: '竖屏 9:16', icon: Smartphone },
  { value: '1:1', label: '方形 1:1', icon: Square },
];
const RESOLUTION_OPTIONS: Resolution[] = ['480p', '720p', '1080p'];

const AUTO_MODEL = ''; // 空字符串 = 交由后端模型池自动选择

// 本地取消终止生成，不代表供应商收据已就绪；详情刷新只读，不会提交或查询供应商。
const shouldRefreshRun = (run: VideoGenRun) => !['Completed', 'Failed', 'Cancelled'].includes(run.status)
  || (run.status === 'Cancelled' && !!run.directVideoJobId && !run.directVideoReconciledAt);

export interface VideoGenDirectPanelProps {
  /** 外部已创建的 runId（纯输出模式），不传则启用完整输入模式 */
  externalRunId?: string;
  /** 外部传入后，点"再来一条"回调，通常外层用来回到输入 Hero */
  onReset?: () => void;
  /** 内部输入模式提交成功后回调，外层据此刷新历史列表 / 切换到查看新 run */
  onRunCreated?: (runId: string) => void;
}

export const VideoGenDirectPanel: React.FC<VideoGenDirectPanelProps> = ({ externalRunId, onReset, onRunCreated }) => {
  const isOutputOnly = !!externalRunId;

  const [prompt, setPrompt] = useState('');
  const [model, setModel] = useState<string>(AUTO_MODEL);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [duration, setDuration] = useState<number>(5);
  const [aspect, setAspect] = useState<AspectRatio>('16:9');
  const [resolution, setResolution] = useState<Resolution>('720p');

  const [result, setCurrentRun] = useState<VideoGenRun | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [createdRunId, setCreatedRunId] = useState<string>();
  const [stoppingId, setStoppingId] = useState<string>();
  const [refreshError, setRefreshError] = useState('');
  const runId = externalRunId || createdRunId;
  const currentRun = result?.id === runId ? result : null;
  const isActive = !!runId && (!currentRun || !['Completed', 'Failed', 'Cancelled'].includes(currentRun.status));
  const isCompleted = currentRun?.status === 'Completed' && !!currentRun.videoAssetUrl;
  const isFailed = currentRun?.status === 'Failed' || currentRun?.status === 'Cancelled';
  const isCancelled = currentRun?.status === 'Cancelled';

  const handleDownload = useCallback(async () => {
    if (!currentRun?.id || isDownloading) return;
    setIsDownloading(true);
    try {
      const response = await createVideoGenDownloadTicketReal(currentRun.id);
      if (!response.success || !response.data?.ticket) {
        throw new Error(response.error?.message || '视频下载失败，请稍后重试');
      }

      const form = document.createElement('form');
      form.method = 'POST';
      form.action = resolveApiUrl('/api/video-download');
      form.style.display = 'none';
      const ticketInput = document.createElement('input');
      ticketInput.type = 'hidden';
      ticketInput.name = 'ticket';
      ticketInput.value = response.data.ticket;
      form.appendChild(ticketInput);
      document.body.appendChild(form);
      form.submit();
      // Chromium 会把刚提交就移除的表单视为已取消导航；等待下载请求启动后再清理。
      window.setTimeout(() => form.remove(), 60_000);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '视频下载失败，请稍后重试');
    } finally {
      setIsDownloading(false);
    }
  }, [currentRun?.id, isDownloading]);

  // 外部选中与独立创建共用一个只读刷新循环。上一轮完成后再排下一轮，切换时丢弃迟到结果。
  useEffect(() => {
    if (externalRunId) setCreatedRunId(undefined);
    setRefreshError('');
    if (!runId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const res = await getVideoGenRunReal(runId);
        if (cancelled) return;
        if (res.success && res.data) {
          setCurrentRun(res.data);
          setRefreshError('');
          if (!shouldRefreshRun(res.data)) return;
        } else {
          setRefreshError(res.error?.message || '暂时无法读取任务进度');
        }
      } catch {
        if (!cancelled) setRefreshError('暂时无法读取任务进度');
      }
      if (!cancelled) timer = setTimeout(refresh, 3000);
    };
    void refresh();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [externalRunId, runId]);

  const handleStop = async () => {
    if (!runId || stoppingId === runId) return;
    setStoppingId(runId);
    try {
      const res = await cancelVideoGenRunReal(runId);
      if (res.success && res.data) return;
      toast.error(res.error?.message || '暂时无法停止生成');
    } catch {
      toast.error('暂时无法停止生成');
    }
    setStoppingId(id => id === runId ? undefined : id);
  };

  const handleGenerate = useCallback(async () => {
    const trimmed = prompt.trim();
    if (!trimmed) {
      toast.error('请先输入描述 prompt');
      return;
    }
    if (isSubmitting || isActive) return;

    setIsSubmitting(true);
    try {
      const res = await createVideoGenRunReal({
        directPrompt: trimmed,
        directVideoModel: model || undefined, // 空 → 交由后端模型池决定
        directAspectRatio: aspect,
        directResolution: resolution,
        directDuration: duration,
      });

      if (!res.success || !res.data) {
        toast.error(res.error?.message || '创建任务失败');
        setIsSubmitting(false);
        return;
      }

      const runId = res.data.runId;
      setCreatedRunId(runId);
      onRunCreated?.(runId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : '未知错误';
      toast.error(`提交失败：${msg}`);
    } finally {
      setIsSubmitting(false);
    }
  }, [prompt, model, aspect, resolution, duration, isSubmitting, isActive, onRunCreated]);

  const handleReset = useCallback(() => {
    setCreatedRunId(undefined);
    setStoppingId(undefined);
    setCurrentRun(null);
    // 纯输出模式下交给外层回调（通常是"回到输入 Hero"）
    if (isOutputOnly && onReset) {
      onReset();
    }
  }, [isOutputOnly, onReset]);

  const progressText = (() => {
    if (!currentRun) return runId ? '正在读取任务进度…' : '';
    if (currentRun.cancelRequested && isActive) return currentRun.directVideoJobId ? '已停止后续生成，当前视频正在收尾，可能仍产生费用' : '已请求取消，正在确认处理结果';
    if (currentRun.status === 'Cancelled') return !currentRun.directVideoJobId
      ? '已取消，尚未提交生成'
      : currentRun.directVideoReconciledAt ? '已取消，供应商任务已结束' : '已取消；供应商状态与费用尚未核定';
    if (currentRun.status === 'Queued') return '排队中…';
    if (currentRun.currentPhase === 'generation-recovery-blocked') return currentRun.errorMessage || '上次生成结果待核对，未自动重新提交';
    if (currentRun.currentPhase === 'videogen-submitting') return '正在提交到模型网关…';
    if (currentRun.currentPhase === 'videogen-polling') return 'AI 正在生成视频…';
    if (currentRun.status === 'Completed') return '生成完成';
    if (currentRun.status === 'Failed') return '生成失败';
    return currentRun.currentPhase || currentRun.status;
  })();
  const isRecoveryBlocked = currentRun?.currentPhase === 'generation-recovery-blocked';
  const canStop = isActive && !!currentRun && !isRecoveryBlocked;
  const stopPending = !!runId && (stoppingId === runId || currentRun?.cancelRequested);


  return (
    <div className="flex-1 min-h-0 flex flex-col items-center overflow-y-auto px-4 py-6" style={{ background: 'var(--bg-base)' }}>
      <div className="w-full max-w-[960px] flex flex-col gap-4">
        {/* ═══ 沉浸式画布 ═══ */}
        <div
          className="relative w-full aspect-video rounded-2xl overflow-hidden flex items-center justify-center"
          style={{
            background: 'var(--bg-elevated)',
            minHeight: isRecoveryBlocked ? 280 : undefined,
            border: '1px solid rgba(236, 72, 153, 0.18)',
            boxShadow: '0 10px 60px -10px rgba(236, 72, 153, 0.25), inset 0 1px 0 rgba(255, 255, 255, 0.04)',
          }}
        >
          {isCompleted && currentRun?.videoAssetUrl ? (
            <video
              src={currentRun.videoAssetUrl}
              controls
              autoPlay
              loop
              className="w-full h-full object-contain"
              style={{ background: '#000' }}
            />
          ) : isActive ? (
            <div className="flex flex-col items-center gap-4 px-6 text-center" style={{ color: 'var(--text-primary)' }}>
              {isRecoveryBlocked ? <AlertCircle size={32} /> : <MapSpinner size={32} />}
              <div className="text-base font-medium" data-testid="video-generation-stage">{progressText}</div>
              <div className="w-64 h-1.5 rounded-full overflow-hidden bg-token-nested" >
                <div
                  className="h-full transition-all duration-500"
                  style={{
                    width: `${currentRun?.phaseProgress ?? 0}%`,
                    background: 'linear-gradient(90deg, #ec4899 0%, #a855f7 100%)',
                  }}
                />
              </div>
              <div className="text-xs" style={{ color: 'var(--text-muted)' }} data-testid="video-generation-progress">
                {Math.max(0, Math.min(100, currentRun?.phaseProgress ?? 0))}%
              </div>
              <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                任务编号：{currentRun?.id.slice(0, 12)}…
              </div>
            </div>
          ) : isFailed ? (
            <div className="flex flex-col items-center gap-3 text-token-secondary px-6 text-center max-w-[640px]">
              <AlertCircle size={32} className={isCancelled ? 'text-token-muted' : 'text-rose-400'} />
              <div className="text-base font-medium">{isCancelled ? '已取消' : '生成失败'}</div>
              <div className="text-xs text-token-secondary whitespace-pre-wrap">
                {isCancelled ? progressText : formatVideoGenerationError(currentRun?.errorMessage, currentRun?.errorCode)}
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-3 text-token-secondary px-6 text-center">
              <Wand2 size={36} />
              <div className="text-base font-medium text-token-primary">AI 视频直出</div>
              <div className="text-xs max-w-[420px]">
                描述你想要的画面，Seedance / Wan / Veo / Sora 等视频大模型会在几分钟内生成 MP4 片段。
              </div>
            </div>
          )}

          {/* 角标 */}
          <div className="absolute top-3 left-3 flex items-center gap-1.5 text-[10px] font-mono px-2 py-1 rounded-md" style={{ color: 'var(--text-muted)', background: 'var(--bg-card)', backdropFilter: 'blur(8px)' }}>
            <span className="w-1.5 h-1.5 rounded-full" style={{ background: isRecoveryBlocked ? '#f59e0b' : isActive ? '#ec4899' : (isCompleted ? '#22c55e' : '#64748b') }} />
            {isRecoveryBlocked ? '待核对' : isActive ? '生成中' : isCompleted ? '已完成' : isCancelled ? '已取消' : isFailed ? '失败' : '待机'}
          </div>
        </div>

        {/* ═══ Prompt 输入（纯输出模式下整个隐藏） ═══ */}
        {!isOutputOnly && (
        <div
          className="rounded-xl p-4 flex flex-col gap-3"
          style={{
            background: 'var(--panel)',
            border: '1px solid var(--border-default)',
            boxShadow: 'var(--shadow-card)',
          }}
        >
          <AiComposer manuscript multilineOnly showLabel
            value={prompt} onChange={setPrompt}
            label="视频描述" placeholder="例：一只金毛犬在落日的海滩上奔跑追逐海浪，电影级光影，慢动作镜头……"
            sendLabel="立即生成" onSubmit={handleGenerate} disabled={!prompt.trim()}
            busy={isActive || isSubmitting} blocked={isActive || isSubmitting} hideSend={isCompleted || isFailed}
            onStop={canStop ? handleStop : undefined} stopPending={stopPending}
            busyLabel={isRecoveryBlocked ? '待核对' : isSubmitting ? '正在提交' : '读取中'} stopLabel="停止生成"
          />

          {/* ─── 模型档位（3 张卡片，默认推荐；展开"高级"才露出全量 7 个 OpenRouter 模型） ─── */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              {/* 自动档 */}
              <button
                onClick={() => setModel(AUTO_MODEL)}
                disabled={isActive || isSubmitting}
                className={cn(
                  'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs transition-colors',
                  model === AUTO_MODEL && 'ring-1 ring-inset ring-[var(--accent-primary)]'
                )}
                style={{
                  background: model === AUTO_MODEL ? 'rgba(236,72,153,0.14)' : 'var(--bg-base)',
                  border: '1px solid ' + (model === AUTO_MODEL ? 'rgba(236,72,153,0.4)' : 'var(--border-default)'),
                  color: model === AUTO_MODEL ? '#f472b6' : 'var(--text-primary)',
                }}
                title="由后端模型池按负载 / 健康度自动选择"
              >
                <Sparkles size={11} /> 自动
              </button>

              {/* 三档推荐 */}
              {VIDEO_MODEL_TIERS.map((t) => {
                const Icon = TIER_ICONS[t.tier];
                const active = model === t.modelId;
                return (
                  <button
                    key={t.tier}
                    onClick={() => setModel(t.modelId)}
                    disabled={isActive || isSubmitting}
                    className={cn(
                      'flex flex-col items-start gap-0.5 px-3 py-1.5 rounded-lg text-left transition-colors min-w-[120px]',
                      active && 'ring-1 ring-inset ring-[var(--accent-primary)]'
                    )}
                    style={{
                      background: active ? 'rgba(236,72,153,0.14)' : 'var(--bg-base)',
                      border: '1px solid ' + (active ? 'rgba(236,72,153,0.4)' : 'var(--border-default)'),
                      color: active ? '#f472b6' : 'var(--text-primary)',
                    }}
                    title={t.desc}
                  >
                    <span className="inline-flex items-center gap-1 text-xs font-medium">
                      <Icon size={11} />
                      {t.label}
                      <span className="ml-1 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        {t.tagline}
                      </span>
                    </span>
                    <span className="text-[10px] leading-tight" style={{ color: 'var(--text-muted)' }}>
                      {t.desc}
                    </span>
                  </button>
                );
              })}

              {/* 高级展开 */}
              <button
                onClick={() => setShowAdvanced((s) => !s)}
                disabled={isActive || isSubmitting}
                className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-[11px]"
                style={{ background: 'transparent', color: 'var(--text-muted)', border: '1px solid var(--border-default)' }}
                title="展开 OpenRouter 全量视频模型（含 Wan 2.7 / Seedance / Sora）"
              >
                高级 {showAdvanced ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
              </button>
            </div>

            {showAdvanced && (
              <div
                className="flex flex-col gap-1 rounded-lg p-2"
                style={{ background: 'var(--bg-base)', border: '1px dashed var(--border-default)' }}
              >
                <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                  不知道选什么？保持"自动"即可；需要指定型号时从下面挑选：
                </div>
                <select
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  disabled={isActive || isSubmitting}
                  className="text-xs rounded-md px-2 py-1.5"
                  style={{ background: 'var(--panel)', border: '1px solid var(--border-default)', color: 'var(--text-primary)' }}
                >
                  <option value={AUTO_MODEL}>自动（由模型池决定）</option>
                  {OPENROUTER_VIDEO_MODELS.map((m) => (
                    <option key={m.id} value={m.id}>{m.label}</option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {/* 参数栏 */}
          <div className="flex flex-wrap items-center gap-2">
            {/* 时长 */}
            <div className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs" style={{ background: 'var(--bg-base)', border: '1px solid var(--border-default)' }}>
              <Clock size={11} style={{ color: 'var(--text-muted)' }} />
              <select
                value={duration}
                onChange={(e) => setDuration(Number(e.target.value))}
                disabled={isActive || isSubmitting}
                className="bg-transparent outline-none"
                style={{ color: 'var(--text-primary)' }}
              >
                {DURATION_OPTIONS.map((d) => <option key={d} value={d}>{d}s</option>)}
              </select>
            </div>

            {/* 宽高比 */}
            <div className="flex rounded-lg overflow-hidden" style={{ border: '1px solid var(--border-default)' }}>
              {ASPECT_OPTIONS.map((opt) => {
                const AspectIcon = opt.icon;
                return (
                  <button
                    key={opt.value}
                    onClick={() => setAspect(opt.value)}
                    disabled={isActive || isSubmitting}
                    className={cn('px-2 py-1 text-xs transition-colors')}
                    style={{
                      background: aspect === opt.value ? 'rgba(236,72,153,0.18)' : 'var(--bg-base)',
                      color: aspect === opt.value ? '#f472b6' : 'var(--text-muted)',
                    }}
                    title={opt.label}
                  >
                    <span className="inline-flex items-center gap-1"><AspectIcon size={11} /> {opt.value}</span>
                  </button>
                );
              })}
            </div>

            {/* 分辨率 */}
            <div className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs" style={{ background: 'var(--bg-base)', border: '1px solid var(--border-default)' }}>
              <Maximize2 size={11} style={{ color: 'var(--text-muted)' }} />
              <select
                value={resolution}
                onChange={(e) => setResolution(e.target.value as Resolution)}
                disabled={isActive || isSubmitting}
                className="bg-transparent outline-none"
                style={{ color: 'var(--text-primary)' }}
              >
                {RESOLUTION_OPTIONS.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
            </div>

            <div className="flex-1" />

            {/* 完成后的动作 */}
            {(isCompleted || isFailed) && (
              <Button size="sm" variant="ghost" onClick={handleReset}>
                <RefreshCw size={12} /> 再来一条
              </Button>
            )}
            {isCompleted && currentRun?.videoAssetUrl && (
              <Button
                size="sm"
                variant="ghost"
                onClick={handleDownload}
                disabled={isDownloading}
              >
                <Download size={12} /> {isDownloading ? '下载中…' : '下载 MP4'}
              </Button>
            )}

          </div>

          {/* 费用 + 提示 */}
          <div className="text-[11px] text-token-muted flex items-center gap-3 flex-wrap">
            <span className="inline-flex items-center gap-1"><Clock size={11} /> 视频生成通常需要 1-3 分钟，离开页面也会继续执行</span>
            {currentRun?.directVideoCost != null && (
              <span>{currentRun.directVideoReconciledAt || currentRun.status === 'Completed' ? '本次费用' : '待核对费用'}：${currentRun.directVideoCost.toFixed(3)}</span>
            )}
            {isCancelled && currentRun.directVideoJobId && currentRun.directVideoCost == null && (
              <span>供应商未返回最终费用，不代表免费</span>
            )}
          </div>
        </div>
        )}

        {/* 纯输出模式的紧凑信息栏（没有输入区时，把关键信息展示在画布下方） */}
      {refreshError && <p role="status" className="text-xs">{refreshError}，正在重新读取原任务。</p>}
        {isOutputOnly && (
          <div
            className="rounded-xl p-3 flex items-center gap-3 flex-wrap text-xs"
            style={{ background: 'var(--panel)', border: '1px solid var(--border-default)' }}
          >
            {canStop && <AiSubmitButton showLabel busy onSubmit={handleGenerate} onStop={handleStop}
              stopPending={stopPending} stopLabel="停止生成" />}
            <span style={{ color: 'var(--text-muted)' }}>{progressText || '—'}</span>
            <div className="flex-1" />
            {currentRun?.directVideoCost != null && (
              <span style={{ color: 'var(--text-muted)' }}>
                {currentRun.directVideoReconciledAt || currentRun.status === 'Completed' ? '费用' : '待核对费用'} ${currentRun.directVideoCost.toFixed(3)}
              </span>
            )}
            {isCancelled && currentRun.directVideoJobId && currentRun.directVideoCost == null && (
              <span>供应商未返回最终费用，不代表免费</span>
            )}
            {(isCompleted || isFailed) && (
              <Button size="sm" variant="ghost" onClick={handleReset}>
                <RefreshCw size={12} /> 新任务
              </Button>
            )}
            {isCompleted && currentRun?.videoAssetUrl && (
              <Button
                size="sm"
                variant="ghost"
                onClick={handleDownload}
                disabled={isDownloading}
              >
                <Download size={12} /> {isDownloading ? '下载中…' : '下载 MP4'}
              </Button>
            )}
          </div>
        )}

        {/* 完成后的播放器信息 */}
        {isCompleted && currentRun?.videoAssetUrl && (
          <div className="text-[11px] text-token-muted text-center flex items-center justify-center gap-2">
            <Play size={12} /> 视频已保存到项目资产，可继续下载或复用
          </div>
        )}
      </div>
    </div>
  );
};

export default VideoGenDirectPanel;
