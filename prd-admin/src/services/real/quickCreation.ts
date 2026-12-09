import { apiDownload, apiRequest, resolveApiUrl } from '@/services/real/apiClient';
import { useAuthStore } from '@/stores/authStore';
import { connectSse } from '@/lib/useSseStream';
import { fail, type ApiResponse } from '@/types/api';
import type { AssetScope, CreateRunInput, DurationChoice, QcAspect, QcAsset, QcAttachment, QcBriefContext, QcBriefEvent, QcBriefSession, QcEstimate, QcNarrationChoice, QcNarrationOptions, QcPlayBundle, QcRun, QcSourceDefaults, QcSourceIdentity, QcSourceVideoJob, QcTemplate, QcTemplateCategory, QcTemplateSource, QcWork } from '@/pages/quick-creation-agent/types';

/**
 * 快速创作接口。生成在服务端排队与执行（Run/Worker），离开页面不取消；页面按任务编号恢复。
 * 统一走 apiRequest，响应以 success 判断；附件上传是 FormData，按约定直接 fetch。
 */
const base = '/api/quick-creation';

export function listQuickCreationTemplates(signal?: AbortSignal) {
  /* 风格库目录：分类、风格（含海报地址与风格说明位置）和来源授权，由服务端维护 */
  return apiRequest<{ items: QcTemplate[]; categories: QcTemplateCategory[]; source?: QcTemplateSource; browserFilm?: boolean }>(`${base}/templates`, { signal });
}

export function listQuickCreationWorks(options?: { activeWeb?: boolean }) {
  return apiRequest<{ items: QcWork[]; total: number }>(`${base}/works${options?.activeWeb ? '?activeWeb=true' : ''}`);
}

/* 产物按「我的 / 团队 / 作品广场」读取。 */
export function listQuickCreationAssets(scope: AssetScope | 'showcase', kind?: 'video') {
  return apiRequest<{ items: QcAsset[]; total: number }>(`${base}/assets?scope=${scope}${kind ? '&kind=video' : ''}`);
}

export function publishQuickCreationVideoToHome(runId: string, teamId: string | null) {
  return apiRequest<QcRun>(`${base}/runs/${encodeURIComponent(runId)}/video-home`, { method: 'PUT', body: { teamId } });
}

export function getQuickCreationRun(runId: string, signal?: AbortSignal) {
  return apiRequest<QcRun>(`${base}/runs/${encodeURIComponent(runId)}`, { signal });
}

export function readQuickCreationScenePreview(runId: string, index: number, revision: string, signal: AbortSignal) {
  return apiRequest<{ html: string }>(`${base}/runs/${encodeURIComponent(runId)}/scenes/${index}/preview?revision=${encodeURIComponent(revision)}`, { signal });
}

export function estimateQuickCreation(attachmentIds: string[], duration: DurationChoice, signal?: AbortSignal) {
  return apiRequest<QcEstimate>(`${base}/estimate`, { method: 'POST', body: { kind: 'video', attachmentIds, duration }, signal });
}

export function getQuickCreationSourceDefaults(source: QcSourceIdentity, signal?: AbortSignal) {
  const query = new URLSearchParams({ kind: source.kind, id: source.id });
  if (source.storeId) query.set('storeId', source.storeId);
  return apiRequest<QcSourceDefaults>(`${base}/source-defaults?${query}`, { signal });
}

export function listQuickCreationSourceJobs(kind: QcSourceIdentity['kind'], ids: string[], storeId?: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ kind, ids: ids.join(',') });
  if (storeId) query.set('storeId', storeId);
  return apiRequest<{ items: Record<string, QcSourceVideoJob> }>(`${base}/source-jobs?${query}`, { signal });
}

export function getQuickCreationPreferences(signal?: AbortSignal) {
  return apiRequest<{ aspect: QcAspect }>(`${base}/preferences`, { signal });
}

export function setQuickCreationPreferences(aspect: QcAspect) {
  return apiRequest<{ aspect: QcAspect }>(`${base}/preferences`, { method: 'PUT', body: { aspect } });
}

export function getQuickCreationNarration(signal?: AbortSignal) {
  return apiRequest<{ options: QcNarrationOptions | null }>(`${base}/narration`, { signal });
}

export function sampleQuickCreationNarration(choice: QcNarrationChoice) {
  return apiRequest<{ mime: string; audio: string }>(`${base}/narration/preview`, { method: 'POST', body: choice, timeoutMs: 65000 });
}

export function replaceQuickCreationNarration(runId: string, choice: QcNarrationChoice, trial: boolean) {
  const suffix = trial ? 'trial/narration' : 'narration';
  return apiRequest<QcRun>(`${base}/runs/${encodeURIComponent(runId)}/${suffix}`, { method: 'POST', body: choice });
}

export function addQuickCreationRunNote(runId: string, id: string, text: string) {
  return apiRequest<QcRun>(`${base}/runs/${encodeURIComponent(runId)}/notes`, { method: 'POST', body: { id, text } });
}

export function changeQuickCreationCover(runId: string, scene: number) {
  return apiRequest<QcRun>(`${base}/runs/${encodeURIComponent(runId)}/cover`, { method: 'POST', body: { scene }, timeoutMs: 65000 });
}

export function approveQuickCreationTrial(runId: string) {
  return apiRequest<QcRun>(`${base}/runs/${encodeURIComponent(runId)}/trial/approve`, {
    method: 'POST', body: {}, headers: { 'Idempotency-Key': `qc-trial-${runId}` },
  });
}

export async function readQuickCreationBundle(runId: string) {
  const result = await apiDownload(`${base}/runs/${encodeURIComponent(runId)}/film-bundle`, 'film-bundle.json');
  if (result.contentType.split(';')[0] !== 'application/json') throw new Error('影片播放包暂未就绪');
  return await result.blob.text().then(text => JSON.parse(text) as QcPlayBundle);
}

type CloudFilmExport = { status: 'none' | 'queued' | 'running' | 'failed' | 'done'; ahead: number; estimatedMinutes?: number; error?: string; downloadAvailable: boolean };

export function getCloudFilmExport(runId: string, signal?: AbortSignal) {
  return apiRequest<CloudFilmExport>(`${base}/runs/${encodeURIComponent(runId)}/export`, { signal });
}

export function queueCloudFilmExport(runId: string) {
  return apiRequest<CloudFilmExport>(`${base}/runs/${encodeURIComponent(runId)}/export`, { method: 'POST', body: {} });
}

export function downloadCloudFilmExport(runId: string, title: string) {
  return apiDownload(`${base}/runs/${encodeURIComponent(runId)}/export/file`, `${title}.mp4`);
}

export async function readQuickCreationPlayer(runId: string) {
  const result = await apiDownload(`${base}/runs/${encodeURIComponent(runId)}/film-bundle?player=true`, 'player.html');
  if (result.contentType.split(';')[0] !== 'text/html') throw new Error('影片播放器暂未就绪');
  return await result.blob.text();
}

export function createQuickCreationRun(input: CreateRunInput, filmComparison?: string, requestId?: string) {
  const key = requestId ?? (input.briefId ? `${input.briefId}-${input.briefRevision}` : null);
  const headers = key ? { 'Idempotency-Key': key } : undefined;
  const query = filmComparison ? `?filmComparison=${encodeURIComponent(filmComparison)}` : '';
  return apiRequest<QcRun>(`${base}/runs${query}`, { method: 'POST', body: input, headers });
}

export function getQuickCreationBrief(id: string, signal?: AbortSignal) {
  return apiRequest<QcBriefSession>(`${base}/brief/${encodeURIComponent(id)}`, { signal });
}

export function syncQuickCreationBrief(id: string, context: QcBriefContext) {
  return apiRequest<QcBriefSession>(`${base}/brief/${encodeURIComponent(id)}/context`, { method: 'POST', body: context });
}

export function streamQuickCreationBrief(id: string, body: {
  turnId: string; mode: 'message' | 'script'; text: string; context: QcBriefContext;
}, signal: AbortSignal, onEvent: (event: QcBriefEvent) => void) {
  return connectSse({
    url: resolveApiUrl(`${base}/brief/${encodeURIComponent(id)}/messages`), method: 'POST', body, signal,
    // A retry is a new transport attempt for the same durable conversation turn.
    headers: { 'Idempotency-Key': crypto.randomUUID(), 'X-Client': 'admin' },
    onEvent(event) {
      if (event.event && event.data) onEvent({ name: event.event, ...JSON.parse(event.data) } as QcBriefEvent);
    },
  });
}

export function reviseQuickCreationFilm(runId: string, input: { id: string; text: string; scene: number }) {
  return apiRequest<QcRun>(`${base}/runs/${encodeURIComponent(runId)}/revisions`, { method: 'POST', body: input });
}

/** 按任务当前支持的恢复动作提交，原稿与要求保存在原任务中。 */
export function retryQuickCreationRun(runId: string, input: { action: 'retry-unit' | 'retry-step' | 'skip-unit' | 'requeue' | 'resume'; unitIndex?: number; noteId?: string; note?: string }) {
  return apiRequest<QcRun>(`${base}/runs/${encodeURIComponent(runId)}/retry`, { method: 'POST', body: input });
}

/** 发布到网页托管；重试只上传，不会重新生成 */
export function publishQuickCreationRun(runId: string) {
  return apiRequest<QcRun>(`${base}/runs/${encodeURIComponent(runId)}/publish`, { method: 'POST', body: {} });
}

export function addKnowledgeAttachment(entryId: string, storeId?: string) {
  return apiRequest<QcAttachment>(`${base}/attachments/knowledge`, { method: 'POST', body: { entryId, storeId } });
}

export async function readQuickCreationFilm(runId: string, subtitleFreePreview = false) {
  const file = await apiDownload(`/api/design-artifacts/runs/${encodeURIComponent(runId)}/film.mp4${subtitleFreePreview ? '?preview=true' : ''}`, 'film.mp4');
  if (file.contentType.split(';')[0] !== 'video/mp4') {
    throw new Error('成片暂时无法读取');
  }
  return file.blob;
}

export async function readQuickCreationImage(attachmentId: string) {
  const result = await apiDownload(`${base}/attachments/${encodeURIComponent(attachmentId)}/image`, 'reference-image');
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(result.contentType.split(';')[0]))
    throw new Error('图片暂时无法读取');
  return result.blob;
}

export function readQuickCreationPage(siteId: string) {
  return apiRequest<{ siteUrl: string; html: string }>(`/api/web-pages/${encodeURIComponent(siteId)}/content`);
}

export function retryAttachmentRead(attachmentId: string) {
  return apiRequest<QcAttachment>(`${base}/attachments/${encodeURIComponent(attachmentId)}/read`, { method: 'POST', body: {} });
}

/** 粘贴的长正文作为一份稿件附件保存，输入框只留给「要求」 */
export function addTextAttachment(input: { name?: string; text: string }) {
  return apiRequest<QcAttachment>(`${base}/attachments/text`, { method: 'POST', body: input });
}

export const uploadQuickCreationAttachment = (file: File) => uploadQuickCreationFile<QcAttachment>('attachments', file);
export const uploadQuickCreationStyle = (file: File) => uploadQuickCreationFile<QcTemplate>('styles', file);

async function uploadQuickCreationFile<T>(route: 'attachments' | 'styles', file: File): Promise<ApiResponse<T>> {
  const token = useAuthStore.getState().token;
  const fd = new FormData();
  fd.append('file', file);
  try {
    const res = await fetch(resolveApiUrl(`${base}/${route}`), {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: fd,
      credentials: 'include',
    });
    if (res.status === 413) return fail('FILE_TOO_LARGE', '上传的文件太大，请缩小后再试');
    return (await res.json()) as ApiResponse<T>;
  } catch {
    return fail('NETWORK_ERROR', '上传没有完成，请检查网络后重试');
  }
}
