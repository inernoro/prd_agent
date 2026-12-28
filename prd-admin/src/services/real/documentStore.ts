import { collectDocumentEntryPages, type DocumentEntryPage } from './documentEntryPages';
import { apiRequest } from '@/services/real/apiClient';
import { api } from '@/services/api';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';
import type {
  CreateDocumentStoreContract,
  ListDocumentStoresContract,
  GetDocumentStoreContract,
  UpdateDocumentStoreContract,
  DeleteDocumentStoreContract,
  AddDocumentEntryContract,
  ListDocumentEntriesContract,
  UpdateDocumentEntryContract,
  DeleteDocumentEntryContract,
} from '@/services/contracts/documentStore';

function documentUploadFailureMessage(value: unknown): string {
  return toUserReadableErrorMessage(value, {
    fallbackMessage: '文件上传未完成',
    recoveryMessage: '请检查文件是否完整后重新上传。',
  });
}

export function classifyDocumentUploadFailure(status: number, responseText: string) {
  if (status === 413) {
    return {
      code: 'DOCUMENT_TOO_LARGE',
      message: documentUploadFailureMessage({ code: 'DOCUMENT_TOO_LARGE', message: responseText }),
    };
  }
  return { code: 'UPLOAD_FAILED', message: documentUploadFailureMessage(responseText) };
}

export const createDocumentStoreReal: CreateDocumentStoreContract = async (input) => {
  return await apiRequest(api.documentStore.stores.create(), {
    method: 'POST',
    body: input,
  });
};

/**
 * 获取当前用户唯一的快捷知识库。服务端按用户稳定身份原子 find-or-create，
 * 不按名称匹配，因此用户重命名后仍会回到同一个库。
 */
export async function getOrCreateQuickCaptureStore() {
  return await apiRequest<import('@/services/contracts/documentStore').DocumentStore>(
    api.documentStore.stores.quickCapture(),
    { method: 'POST' },
  );
}

export interface CdsReportImportResult {
  total: number;
  imported: number;
  updated: number;
  skipped: number;
  failed: number;
  storeId: string;
  storeName: string;
  cdsBaseUrl: string;
  messages: string[];
}

/** 由 MAP 当前登录用户触发，把指定 CDS 验收报告保存进自己的镜像知识库。 */
export async function importCdsAcceptanceReport(input: {
  reportId: string;
  projectId?: string;
  sourceBaseUrl: string;
}) {
  return await apiRequest<CdsReportImportResult>(api.documentStore.stores.importCdsReports(), {
    method: 'POST',
    body: input,
  });
}

export const listDocumentStoresReal: ListDocumentStoresContract = async (page = 1, pageSize = 20) => {
  return await apiRequest(`${api.documentStore.stores.list()}?page=${page}&pageSize=${pageSize}`, {
    method: 'GET',
  });
};

export const getDocumentStoreReal: GetDocumentStoreContract = async (storeId) => {
  return await apiRequest(api.documentStore.stores.detail(storeId), {
    method: 'GET',
  });
};

export const updateDocumentStoreReal: UpdateDocumentStoreContract = async (storeId, input) => {
  return await apiRequest(api.documentStore.stores.detail(storeId), {
    method: 'PUT',
    body: input,
  });
};

export const deleteDocumentStoreReal: DeleteDocumentStoreContract = async (storeId) => {
  return await apiRequest(api.documentStore.stores.detail(storeId), {
    method: 'DELETE',
  });
};

export const addDocumentEntryReal: AddDocumentEntryContract = async (storeId, input) => {
  return await apiRequest(api.documentStore.entries.add(storeId), {
    method: 'POST',
    body: input,
  });
};

export const listDocumentEntriesReal: ListDocumentEntriesContract = async (storeId, page = 1, pageSize = 200, keyword) => {
  let url = `${api.documentStore.entries.list(storeId)}?page=${page}&pageSize=${pageSize}&all=true`;
  if (keyword) url += `&keyword=${encodeURIComponent(keyword)}`;
  return await apiRequest(url, { method: 'GET' });
};

/** 获取单条文档条目详情 */
export async function getDocumentEntry(entryId: string) {
  return await apiRequest<import('@/services/contracts/documentStore').DocumentEntry>(
    api.documentStore.entries.detail(entryId), { method: 'GET' });
}

/** 知识列表查询参数（产品知识库列表视图：分页 + 多维筛选） */
export interface KnowledgeEntriesQuery {
  page?: number;
  pageSize?: number;
  keyword?: string;
  searchContent?: boolean;
  /** 分类过滤；'__none__' = 未分类 */
  category?: string;
  tag?: string;
  versionId?: string;
  sourceType?: string;
}

/** 分页 + 筛选列出知识条目（知识库列表视图专用，all=true 跨文件夹平铺、不含文件夹） */
export async function listKnowledgeEntriesPaged(storeId: string, q: KnowledgeEntriesQuery = {}) {
  const params = new URLSearchParams({ page: String(q.page ?? 1), pageSize: String(q.pageSize ?? 20), all: 'true', excludeFolders: 'true' });
  if (q.keyword) params.set('keyword', q.keyword);
  if (q.searchContent) params.set('searchContent', 'true');
  if (q.category) params.set('category', q.category);
  if (q.tag) params.set('tag', q.tag);
  if (q.versionId) params.set('versionId', q.versionId);
  if (q.sourceType) params.set('sourceType', q.sourceType);
  return await apiRequest<{
    items: import('@/services/contracts/documentStore').DocumentEntry[];
    total: number;
    page: number;
    pageSize: number;
  }>(`${api.documentStore.entries.list(storeId)}?${params.toString()}`, { method: 'GET' });
}

/** 文档树与搜索共用游标遍历；首批可先展示，其余后台补齐。 */
export async function loadDocumentEntries(
  storeId: string,
  keyword?: string,
  searchContent = false,
  onFirstPage?: (page: DocumentEntryPage) => void,
) {
  return collectDocumentEntryPages(async cursor => {
    const params = new URLSearchParams({ all: 'true', navigation: 'true', pageSize: '2000' });
    if (keyword) params.set('keyword', keyword);
    if (searchContent) params.set('searchContent', 'true');
    if (cursor) params.set('cursor', cursor);
    return apiRequest<DocumentEntryPage>(`${api.documentStore.entries.list(storeId)}?${params}`, { method: 'GET' });
  }, onFirstPage);
}

/** 全部命中可达；读路径不触发索引回填或写权限。 */
export async function searchDocumentEntries(storeId: string, keyword: string, searchContent: boolean, cursor?: string) {
  const params = new URLSearchParams({ all: 'true', navigation: 'true', pageSize: '50', keyword });
  if (searchContent) params.set('searchContent', 'true');
  if (cursor) params.set('cursor', cursor);
  return apiRequest<DocumentEntryPage>(`${api.documentStore.entries.list(storeId)}?${params}`, { method: 'GET' });
}

export const updateDocumentEntryReal: UpdateDocumentEntryContract = async (entryId, input) => {
  return await apiRequest(api.documentStore.entries.update(entryId), {
    method: 'PUT',
    body: input,
  });
};

export const deleteDocumentEntryReal: DeleteDocumentEntryContract = async (entryId) => {
  return await apiRequest(api.documentStore.entries.delete(entryId), {
    method: 'DELETE',
  });
};

const TUTORIAL_GRAPH_PUBLISHER = 'llmgw-authoritative-tutorial';

export async function getTutorialLinkGraph(storeId: string) {
  const query = new URLSearchParams({ publisher: TUTORIAL_GRAPH_PUBLISHER });
  return await apiRequest<import('@/services/contracts/documentStore').TutorialLinkGraphSnapshot>(
    `${api.documentStore.stores.tutorialLinkGraph(storeId)}?${query.toString()}`,
    { method: 'GET' },
  );
}

export async function publishTutorialLinkGraph(storeId: string, draftSha256: string, publishedSha256?: string) {
  return await apiRequest<import('@/services/contracts/documentStore').TutorialLinkGraphSnapshot>(
    `${api.documentStore.stores.tutorialLinkGraph(storeId)}/publish`,
    {
      method: 'POST',
      body: {
        publisher: TUTORIAL_GRAPH_PUBLISHER,
        expectedDraftSha256: draftSha256,
        expectedPublishedSha256: publishedSha256 ?? null,
      },
    },
  );
}

export async function rollbackTutorialLinkGraph(storeId: string, versionId: string, publishedSha256: string) {
  return await apiRequest<import('@/services/contracts/documentStore').TutorialLinkGraphSnapshot>(
    `${api.documentStore.stores.tutorialLinkGraph(storeId)}/rollback`,
    {
      method: 'POST',
      body: {
        publisher: TUTORIAL_GRAPH_PUBLISHER,
        versionId,
        expectedPublishedSha256: publishedSha256,
      },
    },
  );
}

export async function resolveTutorialLinkRoute(route: string) {
  const query = new URLSearchParams({ publisher: TUTORIAL_GRAPH_PUBLISHER, route });
  return await apiRequest<import('@/services/contracts/documentStore').TutorialLinkRouteResolution>(
    `${api.documentStore.stores.tutorialLinkGraphResolve()}?${query.toString()}`,
    { method: 'GET' },
  );
}

export const SINGLE_SHOT_UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
const HASH_PRECOMPUTE_MAX_BYTES = 64 * 1024 * 1024;

async function tryComputeBrowserSha256(file: File): Promise<string | undefined> {
  if (file.size <= 0 || file.size > HASH_PRECOMPUTE_MAX_BYTES) return undefined;
  if (typeof crypto === 'undefined' || !crypto.subtle?.digest) return undefined;
  try {
    const buf = await file.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return undefined;
  }
}

export async function uploadLargeDocumentFileChunked(
  storeId: string,
  file: File,
  onProgress?: (percent: number, phase: DocumentFileUploadPhase) => void,
): Promise<import('@/types/api').ApiResponse<{
  entry: import('@/services/contracts/documentStore').DocumentEntry;
  attachmentId: string;
  documentId?: string;
  fileUrl: string;
}>> {
  onProgress?.(1, 'uploading');
  const sha256 = await tryComputeBrowserSha256(file);
  const initRes = await apiRequest<{
    instantMatched: boolean;
    sessionId?: string;
    chunkSizeBytes?: number;
    totalChunks?: number;
    uploadedChunkIndexes?: number[];
    entry?: import('@/services/contracts/documentStore').DocumentEntry;
    attachmentId?: string;
  }>(api.documentStore.entries.uploadSessionInit(storeId), {
    method: 'POST',
    body: {
      fileName: file.name,
      contentType: file.type || undefined,
      totalBytes: file.size,
      sha256,
    },
  });

  if (!initRes.success) {
    return {
      success: false,
      data: null as never,
      error: initRes.error ?? { code: 'UPLOAD_FAILED', message: '初始化分片上传失败' },
    };
  }

  if (initRes.data.instantMatched && initRes.data.entry) {
    onProgress?.(100, 'parsing');
    return {
      success: true,
      data: {
        entry: initRes.data.entry,
        attachmentId: initRes.data.attachmentId ?? initRes.data.entry.attachmentId ?? '',
        documentId: initRes.data.entry.documentId,
        fileUrl: `/api/document-store/entries/${encodeURIComponent(initRes.data.entry.id)}/download`,
      },
      error: null,
    };
  }

  const sessionId = initRes.data.sessionId;
  const chunkSize = initRes.data.chunkSizeBytes ?? 8 * 1024 * 1024;
  const totalChunks = initRes.data.totalChunks ?? Math.ceil(file.size / chunkSize);
  const alreadyUploaded = new Set(initRes.data.uploadedChunkIndexes ?? []);
  if (!sessionId || totalChunks <= 0) {
    return {
      success: false,
      data: null as never,
      error: { code: 'UPLOAD_FAILED', message: '上传会话返回参数不完整，请重试' },
    };
  }

  const { useAuthStore } = await import('@/stores/authStore');
  const token = useAuthStore.getState().token;

  for (let index = 0; index < totalChunks; index++) {
    if (!alreadyUploaded.has(index)) {
      const start = index * chunkSize;
      const end = Math.min(file.size, start + chunkSize);
      const slice = file.slice(start, end);
      const chunkForm = new FormData();
      chunkForm.append('file', slice, `chunk-${index}.part`);
      const chunkRes = await fetch(api.documentStore.entries.uploadSessionChunk(sessionId, index), {
        method: 'PUT',
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: chunkForm,
      });
      if (!chunkRes.ok) {
        const text = await chunkRes.text().catch(() => '');
        return {
          success: false,
          data: null as never,
          error: classifyDocumentUploadFailure(chunkRes.status, text),
        };
      }
    }
    const uploadedBytes = Math.min(file.size, (index + 1) * chunkSize);
    onProgress?.(Math.min(98, Math.max(1, Math.round((uploadedBytes / file.size) * 98))), 'uploading');
  }

  onProgress?.(99, 'parsing');
  const doneRes = await apiRequest<{
    entry: import('@/services/contracts/documentStore').DocumentEntry;
    attachmentId?: string;
  }>(api.documentStore.entries.uploadSessionComplete(sessionId), {
    method: 'POST',
    timeoutMs: 120_000,
  });

  if (!doneRes.success || !doneRes.data?.entry) {
    return {
      success: false,
      data: null as never,
      error: doneRes.error ?? { code: 'UPLOAD_FAILED', message: '合并分片文件失败，请重试' },
    };
  }

  onProgress?.(100, 'parsing');
  return {
    success: true,
    data: {
      entry: doneRes.data.entry,
      attachmentId: doneRes.data.attachmentId ?? doneRes.data.entry.attachmentId ?? '',
      documentId: doneRes.data.entry.documentId,
      fileUrl: `/api/document-store/entries/${encodeURIComponent(doneRes.data.entry.id)}/download`,
    },
    error: null,
  };
}

/**
 * 上传文件到文档空间（<= 20MB 走单次 multipart，> 20MB 自动走分片流式上传）。
 */
export async function uploadDocumentFile(storeId: string, file: File): Promise<import('@/types/api').ApiResponse<{
  entry: import('@/services/contracts/documentStore').DocumentEntry;
  attachmentId: string;
  documentId?: string;
  fileUrl: string;
}>> {
  if (file.size > SINGLE_SHOT_UPLOAD_MAX_BYTES) {
    return await uploadLargeDocumentFileChunked(storeId, file);
  }
  const { useAuthStore } = await import('@/stores/authStore');
  const token = useAuthStore.getState().token;
  const formData = new FormData();
  formData.append('file', file);

  const res = await fetch(api.documentStore.entries.upload(storeId), {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: formData,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    return { success: false, data: null as never, error: classifyDocumentUploadFailure(res.status, text) };
  }
  return await res.json();
}

export type DocumentFileUploadPhase = 'uploading' | 'parsing';

/** 请求体发送结束才进入解析；超过 20MB 自动走分片流式上传与实时进度。 */
export async function uploadDocumentFileWithProgress(
  storeId: string,
  file: File,
  onProgress: (percent: number, phase: DocumentFileUploadPhase) => void,
): Promise<import('@/types/api').ApiResponse<{
  entry: import('@/services/contracts/documentStore').DocumentEntry;
  attachmentId: string;
  documentId?: string;
  fileUrl: string;
}>> {
  if (file.size > SINGLE_SHOT_UPLOAD_MAX_BYTES) {
    return await uploadLargeDocumentFileChunked(storeId, file, onProgress);
  }
  const { useAuthStore } = await import('@/stores/authStore');
  const token = useAuthStore.getState().token;
  const formData = new FormData();
  formData.append('file', file);

  return await new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', api.documentStore.entries.upload(storeId));
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.min(99, Math.round((e.loaded / e.total) * 100)), 'uploading');
    };
    xhr.upload.onload = () => onProgress(99, 'parsing');
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const response = JSON.parse(xhr.responseText);
          if (response.success) onProgress(100, 'parsing');
          resolve(response);
          return;
        } catch { /* fallthrough */ }
      }
      resolve({
        success: false,
        data: null as never,
        error: classifyDocumentUploadFailure(xhr.status, xhr.responseText),
      });
    };
    xhr.onerror = () => resolve({
      success: false,
      data: null as never,
      error: { code: 'UPLOAD_FAILED', message: '网络错误，上传中断（文件仍在本机，可重试）' },
    });
    xhr.send(formData);
  });
}

export type RecordingUploadSession = {
  sessionId: string;
  nextChunkIndex: number;
  uploadedBytes: number;
  expiresAt: string;
};

/** 建立录音实时保护会话；后续分片必须按 index 顺序上传。 */
export async function startRecordingUpload(storeId: string, fileName: string, mimeType: string) {
  return await apiRequest<RecordingUploadSession>(
    api.documentStore.entries.recordingUploadStart(storeId),
    { method: 'POST', body: { fileName, mimeType }, timeoutMs: 15_000 },
  );
}

/** 上传单个二进制录音分片。FormData/JSON 都会改变原字节，因此直接 fetch。 */
export async function appendRecordingUploadChunk(sessionId: string, index: number, chunk: Blob) {
  const { useAuthStore } = await import('@/stores/authStore');
  const token = useAuthStore.getState().token;
  // 弱网可能只挂起请求而不报错。中断后由录音队列按原会话、原序号重传。
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timeout = window.setTimeout(abort, 15_000);
  window.addEventListener('offline', abort);
  try {
    const res = await fetch(api.documentStore.entries.recordingUploadChunk(sessionId, index), {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/octet-stream',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: await chunk.arrayBuffer(),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { success: false, data: null as never, error: { code: 'CHUNK_UPLOAD_FAILED', message: documentUploadFailureMessage(text) } } as import('@/types/api').ApiResponse<{
        accepted: boolean;
        duplicate: boolean;
        nextChunkIndex: number;
        uploadedBytes: number;
      }>;
    }
    return await res.json() as import('@/types/api').ApiResponse<{
      accepted: boolean;
      duplicate: boolean;
      nextChunkIndex: number;
      uploadedBytes: number;
    }>;
  } finally {
    window.clearTimeout(timeout);
    window.removeEventListener('offline', abort);
  }
}

/** 合并已确认分片并创建正常音频条目。重复调用会返回同一条目。 */
export async function completeRecordingUpload(sessionId: string, timeoutMs = 15_000) {
  return await apiRequest<{
    entry: import('@/services/contracts/documentStore').DocumentEntry;
    attachmentId?: string | null;
    documentId?: string;
    fileUrl?: string | null;
    sessionId: string;
    reused: boolean;
    archivePending?: boolean;
    audioProtected?: boolean;
    deferredTranscriptionRunId?: string | null;
  }>(api.documentStore.entries.recordingUploadComplete(sessionId), {
    method: 'POST',
    timeoutMs: Math.min(15_000, Math.max(1, timeoutMs)),
  });
}

/** 回读录音上传会话状态；用于 /complete 响应丢失时判断服务端是否已完成，避免重复上传。 */
export async function getRecordingUpload(sessionId: string, timeoutMs = 15_000) {
  return await apiRequest<{
    sessionId: string;
    status: 'uploading' | 'completing' | 'completed' | 'cancelled';
    nextChunkIndex: number;
    uploadedBytes: number;
    entryId: string | null;
    archiveStatus: 'none' | 'pending' | 'archiving' | 'completed';
    archiveAttempts: number;
    archiveError?: string | null;
    liveTranscriptStatus: 'pending' | 'active' | 'completed' | 'degraded';
    liveTranscript?: string | null;
    expiresAt: string;
  }>(api.documentStore.entries.recordingUploadStatus(sessionId), {
    method: 'GET',
    timeoutMs: Math.min(15_000, Math.max(1, timeoutMs)),
  });
}

/** 立即唤醒后台录音归档；服务恢复后无需等待下一轮退避。 */
export async function retryRecordingArchive(entryId: string) {
  return await apiRequest<{ queued: boolean; completed: boolean }>(
    api.documentStore.entries.recordingArchiveRetry(entryId),
    { method: 'POST' },
  );
}

/** 用户主动放弃时清理服务端临时录音分片。 */
export async function cancelRecordingUpload(sessionId: string) {
  return await apiRequest<{ deleted: boolean }>(
    api.documentStore.entries.recordingUploadStatus(sessionId),
    { method: 'DELETE' },
  );
}

/**
 * 替换已有条目的文件（原地替换，保留 Id / 标签 / 主文档 / 置顶）。
 * 注意：不能用 apiRequest（会 JSON.stringify body），直接 fetch。
 */
export async function replaceDocumentFile(entryId: string, file: File): Promise<import('@/types/api').ApiResponse<{
  entry: import('@/services/contracts/documentStore').DocumentEntry;
  attachmentId: string;
  documentId?: string;
  fileUrl: string;
}>> {
  const { useAuthStore } = await import('@/stores/authStore');
  const token = useAuthStore.getState().token;
  const formData = new FormData();
  formData.append('file', file);

  const res = await fetch(api.documentStore.entries.replace(entryId), {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: formData,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    return { success: false, data: null as never, error: { code: 'REPLACE_FAILED', message: documentUploadFailureMessage(text) } };
  }
  return await res.json();
}

/** 获取文档内容 */
export async function getDocumentContent(entryId: string) {
  return await apiRequest<{
    entryId: string;
    updatedAt?: string;
    title: string;
    content: string | null;
    contentType: string;
    fileUrl: string | null;
    hasContent: boolean;
  }>(api.documentStore.entries.content(entryId), { method: 'GET' });
}

/** 添加订阅源 */
export async function addSubscription(storeId: string, input: {
  title: string;
  description?: string;
  sourceUrl: string;
  syncIntervalMinutes?: number;
  tags?: string[];
}) {
  return await apiRequest<import('@/services/contracts/documentStore').DocumentEntry>(
    api.documentStore.entries.subscribe(storeId),
    { method: 'POST', body: input },
  );
}

/** 创建文件夹 */
export async function createFolder(storeId: string, name: string, parentId?: string) {
  return await apiRequest<import('@/services/contracts/documentStore').DocumentEntry>(
    api.documentStore.entries.folders(storeId),
    { method: 'POST', body: { name, parentId: parentId || null } },
  );
}

/** 设置/清除主文档 */
export async function setPrimaryEntry(storeId: string, entryId: string | null) {
  return await apiRequest<{ primaryEntryId: string | null }>(
    api.documentStore.stores.primaryEntry(storeId),
    { method: 'PUT', body: { entryId } },
  );
}

/** 置顶/取消置顶文档条目 */
export async function togglePinnedEntry(storeId: string, entryId: string, pin: boolean) {
  return await apiRequest<{ pinnedEntryIds: string[] }>(
    api.documentStore.stores.pinnedEntries(storeId),
    { method: 'PUT', body: { entryId, pin } },
  );
}

/** 获取文档空间列表（含最近文档预览） */
export async function listDocumentStoresWithPreview(
  page = 1,
  pageSize = 20,
  opts?: { scope?: 'mine' | 'team'; teamId?: string | null },
) {
  const sp = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (opts?.scope === 'team') {
    sp.set('scope', 'team');
    // teamId 缺省 = 跨团队聚合视图（我加入的所有团队的共享空间）
    if (opts.teamId) sp.set('teamId', opts.teamId);
  }
  return await apiRequest<{ items: import('@/services/contracts/documentStore').DocumentStoreWithPreview[]; total: number; page: number; pageSize: number }>(
    `${api.documentStore.stores.listWithPreview()}?${sp.toString()}`,
    { method: 'GET' },
  );
}

/** 移动文档条目到指定文件夹 */
export async function moveDocumentEntry(entryId: string, parentId: string | null) {
  return await apiRequest<{ moved: boolean }>(
    api.documentStore.entries.move(entryId),
    { method: 'PUT', body: { parentId } },
  );
}

/** 更新文档内容（在线编辑） */
export type DocumentChangeRange = { offset: number; beforeLength: number; afterLength: number; undo: boolean };

export async function updateDocumentContent(entryId: string, content: string, contentType?: string, expectedUpdatedAt?: string, textRange?: DocumentChangeRange) {
  return await apiRequest<{
    updated: boolean; updatedAt?: string; updatedBy?: string; updatedByName?: string;
    knowledgeIndex?: import('@/services/contracts/documentStore').KnowledgeIndexStatus | null;
  }>(
    api.documentStore.entries.content(entryId),
    { method: 'PUT', body: { content, contentType, expectedUpdatedAt, textRange } },
  );
}

/** 仅观察当前原文对应的索引状态，不重发索引或模型任务。 */
export async function getKnowledgeIndexStatus(entryId: string, signal?: AbortSignal) {
  return await apiRequest<import('@/services/contracts/documentStore').KnowledgeIndexStatus>(
    api.documentStore.entries.knowledgeIndex(entryId), { method: 'GET', signal },
  );
}

/** 基于知识库条目生成海报/教程/文案 HTML，并发布到网页托管 */
export async function publishDocumentEntryCreative(
  entryId: string,
  input: import('@/services/contracts/documentStore').KnowledgeCreativePublishInput,
) {
  return await apiRequest<import('@/services/contracts/documentStore').KnowledgeCreativePublishResult>(
    api.documentStore.entries.creativePublish(entryId),
    { method: 'POST', body: input },
  );
}

// ───────────────────────── 知识库版本控制 ─────────────────────────

export type DocumentEntryVersionMeta = {
  textChange?: import('../contracts/textChange').TextChangeDetail | null;
  id: string;
  versionNumber: number;
  charCount: number;
  sizeBytes: number;
  source: string;
  restoredFromVersionId?: string | null;
  createdBy: string;
  createdByName?: string | null;
  createdAt: string;
};

export type DocumentEntryVersionFull = DocumentEntryVersionMeta & { content: string };

/** 列出文档历史版本（倒序，不含正文） */
export async function listEntryVersions(entryId: string, page = 1, pageSize = 30) {
  return await apiRequest<{ items: DocumentEntryVersionMeta[]; total: number; page: number; pageSize: number }>(
    `${api.documentStore.entries.versions(entryId)}?page=${page}&pageSize=${pageSize}`,
  );
}

/** 取某个历史版本的完整正文 */
export async function getEntryVersion(entryId: string, versionId: string) {
  return await apiRequest<DocumentEntryVersionFull>(
    api.documentStore.entries.versionDetail(entryId, versionId),
  );
}

/** 恢复某个历史版本 */
export async function restoreEntryVersion(entryId: string, versionId: string) {
  return await apiRequest<{ restored: boolean; fromVersionNumber: number; updatedAt: string }>(
    api.documentStore.entries.versionRestore(entryId, versionId),
    { method: 'POST' },
  );
}

export type DocumentStoreSize = {
  storeId: string;
  entryCount: number;
  folderCount: number;
  documentBytes: number;
  attachmentBytes: number;
  imageBytes: number;
  imageCount: number;
  versionBytes: number;
  versionCount: number;
  totalBytes: number;
};

/** 知识库大小统计 */
export async function getStoreSize(storeId: string) {
  return await apiRequest<DocumentStoreSize>(api.documentStore.stores.size(storeId));
}

/** 设置文件夹内的主文档 */
export async function setFolderPrimaryChild(folderId: string, entryId: string | null) {
  return await apiRequest<{ primaryChildId: string | null }>(
    api.documentStore.entries.primaryChild(folderId),
    { method: 'PUT', body: { entryId } },
  );
}

/** 回填文档内容索引（供内容搜索使用） */
export async function rebuildContentIndex(storeId: string) {
  return await apiRequest<{ total: number; updated: number }>(
    api.documentStore.stores.rebuildContentIndex(storeId),
    { method: 'POST' },
  );
}

/** 获取所有公开知识库（首页/library 页用） */
export async function listPublicDocumentStores(page = 1, pageSize = 24, sort: 'hot' | 'new' | 'popular' | 'viewed' = 'hot') {
  return await apiRequest<{ items: import('@/services/contracts/documentStore').PublicDocumentStore[]; total: number; page: number; pageSize: number }>(
    `${api.documentStore.stores.publicList()}?page=${page}&pageSize=${pageSize}&sort=${sort}`,
    { method: 'GET', auth: false },
  );
}

/** 获取公开知识库详情 */
export async function getPublicDocumentStore(storeId: string) {
  return await apiRequest<import('@/services/contracts/documentStore').PublicStoreDetail>(
    api.documentStore.stores.publicDetail(storeId),
    { method: 'GET', auth: false },
  );
}

/** 获取公开知识库内文档列表 */
async function loadAnonymousDocumentEntries(url: string) {
  return collectDocumentEntryPages(cursor => {
    const params = new URLSearchParams({ pageSize: '2000' });
    if (cursor) params.set('cursor', cursor);
    return apiRequest<DocumentEntryPage>(`${url}?${params}`, { method: 'GET', auth: false });
  });
}

export async function listPublicStoreEntries(storeId: string) {
  return loadAnonymousDocumentEntries(api.documentStore.stores.publicEntries(storeId));
}

/** 公开空间的全文检索仍逐页复查 IsPublic。 */
export async function searchPublicStoreEntries(storeId: string, keyword: string, cursor?: string) {
  const params = new URLSearchParams({ pageSize: '50', keyword, searchContent: 'true' });
  if (cursor) params.set('cursor', cursor);
  return apiRequest<DocumentEntryPage>(`${api.documentStore.stores.publicEntries(storeId)}?${params}`, { method: 'GET', auth: false });
}

/** 获取公开文档内容 */
export async function getPublicEntryContent(entryId: string) {
  return await apiRequest<{
    entryId: string;
    title: string;
    content: string | null;
    contentType: string;
    fileUrl: string | null;
    hasContent: boolean;
  }>(api.documentStore.stores.publicEntryContent(entryId), { method: 'GET', auth: false });
}

/** 点赞知识库 */
export async function likeDocumentStore(storeId: string) {
  return await apiRequest<{ liked: boolean; likeCount: number }>(
    api.documentStore.stores.like(storeId),
    { method: 'POST' },
  );
}

/** 取消点赞 */
export async function unlikeDocumentStore(storeId: string) {
  return await apiRequest<{ liked: boolean; likeCount: number }>(
    api.documentStore.stores.like(storeId),
    { method: 'DELETE' },
  );
}

/** 收藏知识库 */
export async function favoriteDocumentStore(storeId: string) {
  return await apiRequest<{ favorited: boolean; favoriteCount: number }>(
    api.documentStore.stores.favorite(storeId),
    { method: 'POST' },
  );
}

/** 取消收藏 */
export async function unfavoriteDocumentStore(storeId: string) {
  return await apiRequest<{ favorited: boolean; favoriteCount: number }>(
    api.documentStore.stores.favorite(storeId),
    { method: 'DELETE' },
  );
}

/** 列出我收藏的知识库（含最近文档预览 + 店主信息） */
export async function listMyFavoriteDocumentStores() {
  return await apiRequest<{ items: import('@/services/contracts/documentStore').InteractionStoreCard[] }>(
    api.documentStore.stores.myFavorites(),
    { method: 'GET' },
  );
}

/**
 * 跨知识库的「最近」文档时间线。
 * 作用域（我的 ∪ 团队）与 isNew 判据都在后端算好，前端只渲染。
 */
export async function listRecentDocumentEntries(limit = 50) {
  return await apiRequest<{ items: import('@/services/contracts/documentStore').RecentDocumentEntry[] }>(
    api.documentStore.entries.recent(limit),
    { method: 'GET' },
  );
}

/** 列出我点赞的知识库（含最近文档预览 + 店主信息） */
export async function listMyLikedDocumentStores() {
  return await apiRequest<{ items: import('@/services/contracts/documentStore').InteractionStoreCard[] }>(
    api.documentStore.stores.myLikes(),
    { method: 'GET' },
  );
}

/**
 * 创建分享链接（entryId 非空 = 单篇文档分享）。
 * allocateShortLink 默认不传 = 不分配数字短链 /s/{seq}：数字短链全局自增可枚举，
 * 只在用户主动要时才生成（见 https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.platform.md「分享链接安全」）。
 */
async function buildShareAccessHeaders(accessCode?: string): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  try {
    const { useAuthStore } = await import('@/stores/authStore');
    const token = useAuthStore.getState().token;
    if (token) headers.Authorization = `Bearer ${token}`;
  } catch { /* ignore */ }
  const cleanCode = accessCode?.trim();
  if (cleanCode) headers['X-Share-Access-Code'] = cleanCode;
  return headers;
}

export async function createShareLink(
  storeId: string,
  input: {
    title?: string;
    description?: string;
    expiresInDays?: number;
    entryId?: string;
    allocateShortLink?: boolean;
    accessLevel?: import('@/services/contracts/documentStore').ShareAccessLevel;
    accessCode?: string;
    clearAccessCode?: boolean;
    allowDownload?: boolean;
  },
) {
  return await apiRequest<import('@/services/contracts/documentStore').DocumentStoreShareLink>(
    api.documentStore.stores.shareLinks(storeId),
    { method: 'POST', body: { ...input, expiresInDays: input.expiresInDays ?? 0 } },
  );
}

/** 为已有分享按需生成数字短链 /s/{seq}（用户主动点「生成数字短链」时才调） */
export async function ensureShareLinkShortSeq(linkId: string) {
  return await apiRequest<{ shortSeq: number }>(
    api.documentStore.stores.shareLinkShortSeq(linkId),
    { method: 'POST' },
  );
}

/** 解析公开分享视图（auth:false 避免匿名访客强制跳登录，同时自动携带已有登录令牌与提取码） */
export async function getDocStoreShareView(token: string, accessCode?: string) {
  const headers = await buildShareAccessHeaders(accessCode);
  return await apiRequest<import('@/services/contracts/documentStore').DocStoreShareView>(
    api.documentStore.stores.publicShare(token),
    { method: 'GET', auth: false, headers },
  );
}

/** 列出分享范围内的文档（支持登录门槛与提取码；单篇分享只返回该篇） */
export async function listDocStoreShareEntries(token: string, accessCode?: string) {
  const headers = await buildShareAccessHeaders(accessCode);
  const url = api.documentStore.stores.publicShareEntries(token);
  return collectDocumentEntryPages(async (cursor) => {
    const params = new URLSearchParams({ pageSize: '2000' });
    if (cursor) params.set('cursor', cursor);
    return apiRequest<DocumentEntryPage>(`${url}?${params}`, { method: 'GET', auth: false, headers });
  });
}

export async function searchDocStoreShareEntries(token: string, keyword: string, cursor?: string, accessCode?: string) {
  const headers = await buildShareAccessHeaders(accessCode);
  const params = new URLSearchParams({ pageSize: '50', keyword, searchContent: 'true' });
  if (cursor) params.set('cursor', cursor);
  return apiRequest<DocumentEntryPage>(`${api.documentStore.stores.publicShareEntries(token)}?${params}`, { method: 'GET', auth: false, headers });
}

/** 读取分享范围内某篇文档正文（支持登录门槛与提取码） */
export async function getDocStoreShareEntryContent(token: string, entryId: string, accessCode?: string) {
  const headers = await buildShareAccessHeaders(accessCode);
  return await apiRequest<{
    entryId: string;
    updatedAt?: string;
    title: string;
    content: string | null;
    contentType: string;
    fileUrl: string | null;
    hasContent: boolean;
  }>(api.documentStore.stores.publicShareEntryContent(token, entryId), { method: 'GET', auth: false, headers });
}

/** 读取分享范围内的整库图谱（支持登录门槛与提取码；单篇分享会被后端拒绝） */
export async function getDocStoreShareGraph(token: string, accessCode?: string) {
  const headers = await buildShareAccessHeaders(accessCode);
  return await apiRequest<import('@/services/real/mentions').StoreGraphResponse>(
    api.documentStore.stores.publicShareGraph(token),
    { method: 'GET', auth: false, headers },
  );
}

/** 列出分享链接 */
export async function listShareLinks(storeId: string) {
  return await apiRequest<{ items: import('@/services/contracts/documentStore').DocumentStoreShareLink[] }>(
    api.documentStore.stores.shareLinks(storeId),
    { method: 'GET' },
  );
}

/** 撤销分享链接 */
export async function revokeShareLink(linkId: string) {
  return await apiRequest<{ revoked: boolean }>(
    api.documentStore.stores.shareLinkDetail(linkId),
    { method: 'DELETE' },
  );
}

/** 添加 GitHub 目录订阅 */
export async function addGitHubSubscription(storeId: string, input: {
  githubUrl: string;
  title?: string;
  syncIntervalMinutes?: number;
  tags?: string[];
  includeGlob?: string;
}) {
  return await apiRequest<import('@/services/contracts/documentStore').DocumentEntry>(
    api.documentStore.entries.subscribeGithub(storeId),
    { method: 'POST', body: input },
  );
}

/** 批量添加 GitHub 目录订阅（登录 GitHub → 勾目录 → 一次开启同步） */
export async function addGitHubSubscriptionBatch(storeId: string, input: {
  owner: string;
  repo: string;
  branch?: string;
  directories: Array<{ path: string; title?: string }>;
  includeGlob?: string;
  tags?: string[];
  syncIntervalMinutes?: number;
}) {
  return await apiRequest<{
    created: Array<{ id: string; title: string; path: string; syncStatus: string }>;
    createdCount: number;
    skipped: Array<{ path: string; reason: string; entryId?: string }>;
    connectedLogin: string;
    owner: string;
    repo: string;
    branch: string;
  }>(
    api.documentStore.entries.subscribeGithubBatch(storeId),
    { method: 'POST', body: input },
  );
}

/** 手动触发同步 */
export async function triggerSync(entryId: string) {
  return await apiRequest<{ triggered: boolean }>(
    api.documentStore.entries.sync(entryId),
    { method: 'POST' },
  );
}

/** 获取订阅条目的最近同步日志（含当前订阅状态 + 下次同步时间） */
export async function listSubscriptionDetail(entryId: string, limit = 20) {
  return await apiRequest<import('@/services/contracts/documentStore').SubscriptionDetail>(
    `${api.documentStore.entries.syncLogs(entryId)}?limit=${limit}`,
    { method: 'GET' },
  );
}

/** 更新订阅可变状态：暂停/恢复 + 同步间隔 */
export async function updateSubscription(entryId: string, input: {
  isPaused?: boolean;
  syncIntervalMinutes?: number;
}) {
  return await apiRequest<import('@/services/contracts/documentStore').DocumentEntry>(
    api.documentStore.entries.subscriptionUpdate(entryId),
    { method: 'PATCH', body: input },
  );
}

// ── 知识库 Agent：字幕生成 + 文档再加工 ──

/** 发起字幕生成任务 */
export async function generateSubtitle(entryId: string) {
  return await apiRequest<{ runId: string; status: string; reused: boolean }>(
    api.documentStore.entries.generateSubtitle(entryId),
    { method: 'POST' },
  );
}

/** 录音转笔记的整理方式参数（SSOT：后端 TranscribeStyleRegistry） */
export type TranscribeStyleParams = {
  styleKey?: string;
  /** 补充背景（如"参会人：张三、李四"），仅帮助 AI 理解 */
  styleContext?: string;
  /** styleKey === 'custom' 时的自定义整理要求 */
  customPrompt?: string;
};

/**
 * 默认整理方式的 key。SSOT 是后端 `TranscribeStyleRegistry.DefaultKey`，
 * 这里是它的镜像——`transcriptDefaultStyleKey.test.ts` 直接读那份 C# 源码比对，
 * 后端改了这边不跟着改，测试会红（形状 3：判据抄成两份然后各自漂移）。
 */
export const DEFAULT_ORGANIZE_STYLE_KEY = 'general';

/** 发起录音转录。默认只保存 ASR 原文；显式传 styleKey 时才继续生成对应整理结果。 */
export async function transcribeEntry(entryId: string, style?: TranscribeStyleParams) {
  return await apiRequest<{ runId: string; status: string; reused: boolean }>(
    api.documentStore.entries.transcribe(entryId),
    { method: 'POST', body: style ?? {} },
  );
}

/** 录音转笔记可用的「整理方式」列表 */
export async function listTranscribeStyles() {
  return await apiRequest<{ items: { key: string; label: string; description: string }[] }>(
    api.documentStore.stores.transcribeStyles(),
    { method: 'GET' },
  );
}

/** 换个整理方式：对已完成的转录 run 按新风格重生成摘要（免重跑 ASR），原地更新笔记摘要节 */
export async function restyleTranscribeRun(runId: string, style: TranscribeStyleParams) {
  return await apiRequest<{ runId: string; status: string; reused: boolean }>(
    api.documentStore.stores.transcribeRestyle(runId),
    { method: 'POST', body: style },
  );
}

/** 保存用户校对后的转录原文，并更新同一录音文档的「转录全文」小节 */
export async function updateTranscribeTranscript(runId: string, transcriptText: string) {
  return await apiRequest<{ updated: boolean; transcriptText: string }>(
    api.documentStore.stores.transcribeTranscript(runId),
    { method: 'PUT', body: { transcriptText } },
  );
}

/** 获取再加工可用模板列表 */
export async function listReprocessTemplates() {
  return await apiRequest<{ items: import('@/services/contracts/documentStore').ReprocessTemplate[] }>(
    api.documentStore.stores.reprocessTemplates(),
    { method: 'GET' },
  );
}

/** 列出当前用户可调用的「再加工·智能体」（system 内置 + 自己创建的 personal） */
export async function listReprocessAgents() {
  return await apiRequest<{ items: import('@/services/contracts/documentStore').ReprocessAgent[] }>(
    api.documentStore.stores.reprocessAgents(),
    { method: 'GET' },
  );
}

/** 创建一个个人再加工智能体 */
export async function createReprocessAgent(input: {
  label: string;
  description?: string;
  systemPrompt: string;
}) {
  return await apiRequest<import('@/services/contracts/documentStore').ReprocessAgent>(
    api.documentStore.stores.reprocessAgents(),
    { method: 'POST', body: input },
  );
}

/** 删除一个自己的个人再加工智能体 */
export async function deleteReprocessAgent(id: string) {
  return await apiRequest<{ deleted: boolean }>(
    api.documentStore.stores.reprocessAgentDetail(id),
    { method: 'DELETE' },
  );
}

/** 发起文档再加工任务（旧接口，单轮兼容） */
export async function startReprocess(entryId: string, input: {
  templateKey: string;
  customPrompt?: string;
}) {
  return await apiRequest<{ runId: string; status: string; messageSeq?: number }>(
    api.documentStore.entries.reprocess(entryId),
    { method: 'POST', body: input },
  );
}

// 已删除（Bugbot Low 反馈）：
//   - sendReprocessChat：对应后端 /reprocess/chat 多轮端点，新架构走 streamDirectChat
//   - applyReprocessMessage：对应后端 /agent-runs/{id}/apply，新架构走 applyReprocessContent
// 后端端点保留向后兼容，但前端不再需要 wrapper。如未来其他模块要复用可重新导出。

/** 获取某文档的活跃再加工会话（含完整 messages）—— 用于重开抽屉时恢复历史对话 */
export async function getActiveReprocessRun(entryId: string) {
  return await apiRequest<import('@/services/contracts/documentStore').DocumentStoreAgentRun | null>(
    api.documentStore.entries.reprocessActiveRun(entryId),
    { method: 'GET' },
  );
}

// ── 智能体抽屉对话的后端持久化（关浏览器标签页/换设备都不丢；详见 DocumentStoreConversation.cs） ──

/** 读取某文档的智能体对话（含 messages / 暂存图 / 选中智能体），用于重开抽屉恢复 */
export async function getReprocessConversation(entryId: string) {
  return await apiRequest<import('@/services/contracts/documentStore').DocumentStoreConversation | null>(
    api.documentStore.entries.reprocessConversation(entryId),
    { method: 'GET' },
  );
}

/** 覆盖式保存某文档的智能体对话（去抖调用）。三个字段都是前端拥有形状的 JSON 字符串 */
export async function saveReprocessConversation(entryId: string, input: {
  messagesJson: string;
  pendingImagesJson: string;
  activeRefJson?: string | null;
}) {
  return await apiRequest<{ ok: boolean }>(
    api.documentStore.entries.reprocessConversation(entryId),
    { method: 'PUT', body: input },
  );
}

/** 清空某文档的智能体对话（"开启全新对话"） */
export async function clearReprocessConversation(entryId: string) {
  return await apiRequest<{ ok: boolean }>(
    api.documentStore.entries.reprocessConversation(entryId),
    { method: 'DELETE' },
  );
}

/** 写回任意内容到文档（不依赖 Run；用于通过 /ai-toolbox/direct-chat 直调拿回的内容） */
export async function applyReprocessContent(entryId: string, input: {
  mode: 'replace' | 'append' | 'new';
  content: string;
  title?: string;
  /** Phase 2：mode=new 时的目标目录（文件夹条目 id）；为空落在源文档同目录 */
  parentId?: string;
}) {
  return await apiRequest<{ mode: string; outputEntryId?: string; updatedEntryId?: string }>(
    api.documentStore.entries.reprocessApplyContent(entryId),
    { method: 'POST', body: input },
  );
}

/** Phase 2：知识库目录（文件夹）列表，供「另存到指定目录」选择器用 */
export interface DocStoreFolder {
  id: string;
  title: string;
  parentId?: string | null;
}
export async function getDocumentStoreFolders(storeId: string) {
  return await apiRequest<{ folders: DocStoreFolder[] }>(
    api.documentStore.entries.folders(storeId),
    { method: 'GET' },
  );
}

/** 获取 Agent Run 当前状态 */
export async function getAgentRun(runId: string) {
  return await apiRequest<import('@/services/contracts/documentStore').DocumentStoreAgentRun>(
    api.documentStore.stores.agentRun(runId),
    { method: 'GET' },
  );
}

/** 发起知识库一键生成双链任务（标题精确匹配 → 正文改写为 [[标题]]），进度走 agentRunStream SSE */
export async function startAutoLink(storeId: string) {
  return await apiRequest<{ runId: string; status: string; reused: boolean }>(
    api.documentStore.stores.autoLink(storeId),
    { method: 'POST' },
  );
}

/**
 * 查询某 entry 最近一次 Agent Run（按 kind 过滤）。
 * opts.status/requireOutput：查「最近一条完成且有产物」的 run —— restyle 失败 run 与
 * 原转录同 kind，不过滤会拿到失败 run 导致整理面板打不开（Codex P2）。
 */
export async function getLatestAgentRun(
  entryId: string,
  kind: 'subtitle' | 'reprocess' | 'transcribe',
  opts?: {
    status?: 'done' | 'failed' | 'running' | 'queued' | 'publishing';
    requireOutput?: boolean;
    ownUserOnly?: boolean;
  },
) {
  const params = new URLSearchParams({ kind });
  if (opts?.status) params.set('status', opts.status);
  if (opts?.requireOutput) params.set('requireOutput', 'true');
  if (opts?.ownUserOnly) params.set('ownUserOnly', 'true');
  return await apiRequest<import('@/services/contracts/documentStore').DocumentStoreAgentRun | null>(
    `${api.documentStore.entries.latestAgentRun(entryId)}?${params.toString()}`,
    { method: 'GET' },
  );
}

// ── 批次 C：浏览事件埋点 + 访客统计 ──

/** 记录一次浏览事件（进入文档时调用，返回 viewEventId 供后续补时长） */
export async function logEntryView(entryId: string, anonSessionToken?: string) {
  return await apiRequest<{ viewEventId: string }>(
    api.documentStore.entries.logView(entryId),
    { method: 'POST', body: { anonSessionToken: anonSessionToken ?? null } },
  );
}

/** 补写浏览时长（离开/切换文档时调用；推荐用 navigator.sendBeacon 走一次） */
export async function leaveEntryView(viewEventId: string, durationMs: number) {
  return await apiRequest<object>(
    api.documentStore.entries.leaveView(viewEventId),
    { method: 'POST', body: { durationMs } },
  );
}

/** 获取知识库访客统计（仅 owner） */
export async function listStoreViewEvents(storeId: string, limit = 50) {
  return await apiRequest<{
    stats: import('@/services/contracts/documentStore').DocumentStoreViewStats;
    events: import('@/services/contracts/documentStore').DocumentStoreViewEvent[];
  }>(
    `${api.documentStore.entries.storeViewEvents(storeId)}?limit=${limit}`,
    { method: 'GET' },
  );
}

/** 获取知识库访客聚合报表（仅 owner）。days 取值范围 1-365，tz 形如 "+08:00" */
export async function getStoreAnalytics(storeId: string, days = 30, tz?: string) {
  const qs = new URLSearchParams({ days: String(days) });
  if (tz) qs.set('tz', tz);
  return await apiRequest<import('@/services/contracts/documentStore').DocumentStoreAnalytics>(
    `${api.documentStore.entries.storeAnalytics(storeId)}?${qs.toString()}`,
    { method: 'GET' },
  );
}

/** 账号级访客总计（我名下所有知识库聚合，仅 owner 自己） */
export async function getStoresAnalyticsSummary() {
  return await apiRequest<import('@/services/contracts/documentStore').DocumentStoreAccountSummary>(
    api.documentStore.entries.storesAnalyticsSummary(),
    { method: 'GET' },
  );
}

/** 账号级访客聚合报表（我名下所有知识库，与单库报表同结构） */
export async function getAllStoresAnalytics(days = 30, tz?: string) {
  const qs = new URLSearchParams({ days: String(days) });
  if (tz) qs.set('tz', tz);
  return await apiRequest<import('@/services/contracts/documentStore').DocumentStoreAnalytics>(
    `${api.documentStore.entries.storesAnalyticsAll()}?${qs.toString()}`,
    { method: 'GET' },
  );
}

/** 账号级访客明细（我名下所有知识库最近访问，与单库 view-events 同结构） */
export async function listAllStoresViewEvents(limit = 50) {
  return await apiRequest<{
    stats: import('@/services/contracts/documentStore').DocumentStoreViewStats;
    events: import('@/services/contracts/documentStore').DocumentStoreViewEvent[];
  }>(
    `${api.documentStore.entries.storesViewEventsAll()}?limit=${limit}`,
    { method: 'GET' },
  );
}

// ── 批次 D：划词评论 ──

/** 创建划词评论 */
export async function createInlineComment(entryId: string, input: {
  selectedText: string;
  contextBefore?: string;
  contextAfter?: string;
  startOffset: number;
  endOffset: number;
  content: string;
}) {
  return await apiRequest<import('@/services/contracts/documentStore').DocumentInlineComment>(
    api.documentStore.entries.inlineComments(entryId),
    { method: 'POST', body: input },
  );
}

/**
 * 列出文档的划词评论。
 * owner / 公开库可直接读；私有库分享视图须传 shareToken（属于该 store + 未撤销 + 未过期）
 * 才能读到评论气泡（PR #685 Codex P1：避免知 entryId 即可枚举私有库评论）。
 */
export async function listInlineComments(entryId: string, shareToken?: string) {
  const base = api.documentStore.entries.inlineComments(entryId);
  const url = shareToken ? `${base}?shareToken=${encodeURIComponent(shareToken)}` : base;
  return await apiRequest<{
    items: import('@/services/contracts/documentStore').DocumentInlineComment[];
    canCreate: boolean;
    /** 当前查看者是否为库主（库主可删任意评论） */
    isOwner?: boolean;
    /** 当前查看者 userId（用于「作者可删自己评论」逐条判定）；匿名为 null */
    viewerUserId?: string | null;
  }>(
    url,
    { method: 'GET' },
  );
}

/** 删除划词评论（仅作者或 store owner） */
export async function deleteInlineComment(commentId: string) {
  return await apiRequest<{ deleted: boolean }>(
    api.documentStore.entries.inlineCommentDetail(commentId),
    { method: 'DELETE' },
  );
}

// ─────────────────────────────────────────────
// 划词 AI 局部改写（选区级 AI 编辑）
// ─────────────────────────────────────────────

export interface SelectionRewriteActionItem {
  key: string;
  label: string;
  description: string;
}

/** 列出划词改写的内置动作（后端 SSOT，前端只渲染 chips） */
export async function listSelectionRewriteActions() {
  return await apiRequest<{ items: SelectionRewriteActionItem[] }>(
    api.documentStore.entries.selectionRewriteActions(),
    { method: 'GET' },
  );
}

export interface SelectionRewriteStreamOptions {
  selectedText: string;
  contextBefore?: string;
  contextAfter?: string;
  startOffset?: number;
  endOffset?: number;
  /** DOM 选区前同文出现次数（0-based）：同文多处出现时服务端按它截取正确的上下文窗口 */
  occurrenceIndex?: number;
  /** DOM 全文同文出现总数（与正文统计交叉校验） */
  occurrenceTotal?: number;
  /** polish/concise/expand/formal/fix 或 custom */
  actionKey: string;
  /** actionKey=custom 时必填 */
  instruction?: string;
  onStart?: (info: { model?: string; platform?: string }) => void;
  onThinking?: (content: string) => void;
  onText: (content: string) => void;
  onError?: (message: string) => void;
  onDone?: () => void;
}

/**
 * 划词改写 SSE 直流。返回取消函数（abort fetch）。
 * 事件协议：start{model,platform} / thinking{content} / text{content} / done / error{message}
 */
export function streamSelectionRewrite(
  entryId: string,
  options: SelectionRewriteStreamOptions,
): () => void {
  const abortController = new AbortController();

  (async () => {
    try {
      const { useAuthStore } = await import('@/stores/authStore');
      const token = useAuthStore.getState().token;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      };
      if (token) headers.Authorization = `Bearer ${token}`;

      const response = await fetch(api.documentStore.entries.selectionRewrite(entryId), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          selectedText: options.selectedText,
          contextBefore: options.contextBefore,
          contextAfter: options.contextAfter,
          startOffset: options.startOffset ?? -1,
          endOffset: options.endOffset ?? -1,
          occurrenceIndex: options.occurrenceIndex ?? -1,
          occurrenceTotal: options.occurrenceTotal ?? -1,
          actionKey: options.actionKey,
          instruction: options.instruction,
        }),
        signal: abortController.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const reader = response.body?.getReader();
      if (!reader) throw new Error('No response body');

      const decoder = new TextDecoder();
      let buffer = '';
      let currentEvent = '';
      let currentData = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            currentData = line.slice(5).trim();
          } else if (line === '' && currentEvent && currentData) {
            try {
              const data = JSON.parse(currentData);
              if (currentEvent === 'start') {
                options.onStart?.({ model: data.model, platform: data.platform });
              } else if (currentEvent === 'thinking' && data.content) {
                options.onThinking?.(data.content);
              } else if (currentEvent === 'text' && data.content) {
                options.onText(data.content);
              } else if (currentEvent === 'error') {
                options.onError?.(data.message || '改写失败');
                return;
              } else if (currentEvent === 'done') {
                options.onDone?.();
                return;
              }
            } catch {
              // 忽略坏帧，继续读
            }
            currentEvent = '';
            currentData = '';
          }
        }
      }
      options.onDone?.();
    } catch (e) {
      if ((e as Error).name !== 'AbortError') {
        options.onError?.((e as Error).message || '网络异常');
      }
    }
  })();

  return () => abortController.abort();
}

export interface DocumentTrashItem {
  kind: 'entry' | 'store';
  id: string;
  title: string;
  storeId: string;
  storeName: string;
  deletedAt: string;
  deletedBy: string;
  expiresAt: string;
  canRestore: boolean;
  pending: boolean;
}

export function listDocumentTrash(storeId?: string) {
  const query = storeId ? `?storeId=${encodeURIComponent(storeId)}` : '';
  return apiRequest<{ items: DocumentTrashItem[]; retentionDays: number }>(`${api.documentStore.trash.list()}${query}`, { method: 'GET' });
}

export function restoreDocumentTrash(item: Pick<DocumentTrashItem, 'kind' | 'id'>) {
  return apiRequest(api.documentStore.trash.restore(item.kind, item.id), { method: 'POST' });
}

export function resumeDocumentTrash(item: Pick<DocumentTrashItem, 'kind' | 'id'>) {
  const url = item.kind === 'store' ? api.documentStore.stores.detail(item.id) : api.documentStore.entries.detail(item.id);
  return apiRequest(url, { method: 'DELETE' });
}
