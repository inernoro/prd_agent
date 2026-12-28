import { apiMultipartRequest, apiRequest } from './apiClient';
import { api } from '@/services/api';
import type { ApiResponse } from '@/types/api';
import type { ModelGroupForApp } from '@/types/modelGroup';
import type {
  AddVisualAgentMessageContract,
  AddVisualAgentWorkspaceMessageContract,
  CreateVisualAgentSessionContract,
  CreateVisualAgentWorkspaceContract,
  DeleteVisualAgentAssetContract,
  DeleteVisualAgentWorkspaceContract,
  GetVisualAgentCanvasContract,
  GetVisualAgentSessionContract,
  GetVisualAgentWorkspaceCanvasContract,
  GetVisualAgentWorkspaceDetailContract,
  ListVisualAgentWorkspaceMessagesContract,
  ListVisualAgentWorkspacesContract,
  SaveVisualAgentCanvasContract,
  SaveVisualAgentWorkspaceCanvasContract,
  SaveVisualAgentWorkspaceViewportContract,
  UpdateVisualAgentWorkspaceContract,
  ListVisualAgentSessionsContract,
  UploadVisualAgentWorkspaceAssetContract,
  DeleteVisualAgentWorkspaceAssetContract,
  RefreshVisualAgentWorkspaceCoverContract,
  UploadImageAssetContract,
  CreateWorkspaceImageGenRunContract,
  ReconcileWorkspaceCanvasContract,
  ImageAsset,
  VisualAgentCanvas,
  VisualAgentMessage,
  VisualAgentSession,
  VisualAgentWorkspace,
} from '../contracts/visualAgent';

export const createVisualAgentSessionReal: CreateVisualAgentSessionContract = async (input) => {
  return await apiRequest<{ session: VisualAgentSession }>(api.visualAgent.imageMaster.sessions.list(), {
    method: 'POST',
    body: { title: input.title },
  });
};

export const listVisualAgentSessionsReal: ListVisualAgentSessionsContract = async (input) => {
  const limit = input?.limit ?? 20;
  return await apiRequest<{ items: VisualAgentSession[] }>(`${api.visualAgent.imageMaster.sessions.list()}?limit=${encodeURIComponent(String(limit))}`, {
    method: 'GET',
  });
};

export const getVisualAgentSessionReal: GetVisualAgentSessionContract = async (input) => {
  const qs = new URLSearchParams();
  if (input.messageLimit != null) qs.set('messageLimit', String(input.messageLimit));
  if (input.assetLimit != null) qs.set('assetLimit', String(input.assetLimit));
  const q = qs.toString();
  return await apiRequest<{ session: VisualAgentSession; messages: VisualAgentMessage[]; assets: ImageAsset[] }>(
    `${api.visualAgent.imageMaster.sessions.byId(encodeURIComponent(input.id))}${q ? `?${q}` : ''}`,
    {
      method: 'GET',
    }
  );
};

export const addVisualAgentMessageReal: AddVisualAgentMessageContract = async (input) => {
  return await apiRequest<{ message: VisualAgentMessage }>(api.visualAgent.imageMaster.sessions.messages(encodeURIComponent(input.sessionId)), {
    method: 'POST',
    body: { role: input.role, content: input.content },
  });
};

export const uploadImageAssetReal: UploadImageAssetContract = async (input) => {
  return await apiRequest<{ asset: ImageAsset }>(api.visualAgent.imageMaster.assets.upload(), {
    method: 'POST',
    body: {
      data: input.data,
      sourceUrl: input.sourceUrl,
      prompt: input.prompt,
      width: input.width,
      height: input.height,
    },
  });
};

export const deleteVisualAgentAssetReal: DeleteVisualAgentAssetContract = async (input) => {
  return await apiRequest<{ deleted: boolean }>(api.visualAgent.imageMaster.assets.byId(encodeURIComponent(input.id)), {
    method: 'DELETE',
  });
};

export const getVisualAgentCanvasReal: GetVisualAgentCanvasContract = async (input) => {
  return await apiRequest<{ canvas: VisualAgentCanvas | null }>(api.visualAgent.imageMaster.sessions.canvas(encodeURIComponent(input.id)), {
    method: 'GET',
  });
};

export const saveVisualAgentCanvasReal: SaveVisualAgentCanvasContract = async (input) => {
  const headers: Record<string, string> = {};
  const idem = String(input.idempotencyKey ?? '').trim();
  if (idem) headers['Idempotency-Key'] = idem;
  return await apiRequest<{ canvas: VisualAgentCanvas }>(api.visualAgent.imageMaster.sessions.canvas(encodeURIComponent(input.id)), {
    method: 'PUT',
    headers,
    body: {
      schemaVersion: input.schemaVersion ?? 1,
      payloadJson: input.payloadJson,
    },
  });
};

export const listVisualAgentWorkspacesReal: ListVisualAgentWorkspacesContract = async (input) => {
  const limit = input?.limit ?? 20;
  const skip = input?.skip ?? 0;
  const params = new URLSearchParams({ limit: String(limit), skip: String(skip) });
  return await apiRequest<{ items: VisualAgentWorkspace[]; hasMore?: boolean }>(
    `${api.visualAgent.imageMaster.workspaces.list()}?${params.toString()}`,
    { method: 'GET' }
  );
};

export const createVisualAgentWorkspaceReal: CreateVisualAgentWorkspaceContract = async (input) => {
  const headers: Record<string, string> = {};
  const idem = String(input.idempotencyKey ?? '').trim();
  if (idem) headers['Idempotency-Key'] = idem;
  return await apiRequest<{ workspace: VisualAgentWorkspace }>(api.visualAgent.imageMaster.workspaces.list(), {
    method: 'POST',
    headers,
    body: {
      title: input.title,
      scenarioType: input.scenarioType,
    },
  });
};

export const updateVisualAgentWorkspaceReal: UpdateVisualAgentWorkspaceContract = async (input) => {
  const headers: Record<string, string> = {};
  const idem = String(input.idempotencyKey ?? '').trim();
  if (idem) headers['Idempotency-Key'] = idem;
  return await apiRequest<{ workspace: VisualAgentWorkspace }>(api.visualAgent.imageMaster.workspaces.byId(encodeURIComponent(input.id)), {
    method: 'PUT',
    headers,
    body: {
      title: input.title,
      memberUserIds: input.memberUserIds,
      coverAssetId: input.coverAssetId,
      suppressAutoSubmit: input.suppressAutoSubmit,
      articleContent: input.articleContent,
      scenarioType: input.scenarioType,
      folderName: input.folderName,
      selectedPromptId: input.selectedPromptId,
      stylePrompt: input.stylePrompt,
    },
  });
};

export const deleteVisualAgentWorkspaceReal: DeleteVisualAgentWorkspaceContract = async (input) => {
  const headers: Record<string, string> = {};
  const idem = String(input.idempotencyKey ?? '').trim();
  if (idem) headers['Idempotency-Key'] = idem;
  return await apiRequest<{ deleted: boolean }>(api.visualAgent.imageMaster.workspaces.byId(encodeURIComponent(input.id)), {
    method: 'DELETE',
    headers,
  });
};

export const generateVisualAgentWorkspaceTitleReal = async (workspaceId: string, prompt: string) => {
  return await apiRequest<{ title: string }>(api.visualAgent.imageMaster.workspaces.generateTitle(encodeURIComponent(workspaceId)), {
    method: 'POST',
    body: { prompt },
  });
};

export const getVisualAgentWorkspaceDetailReal: GetVisualAgentWorkspaceDetailContract = async (input) => {
  const qs = new URLSearchParams();
  if (input.messageLimit != null) qs.set('messageLimit', String(input.messageLimit));
  if (input.assetLimit != null) qs.set('assetLimit', String(input.assetLimit));
  const q = qs.toString();
  return await apiRequest<{
    workspace: VisualAgentWorkspace;
    messages: VisualAgentMessage[];
    assets: ImageAsset[];
    canvas: VisualAgentCanvas | null;
    viewport?: { z: number; x: number; y: number; updatedAt?: string } | null;
  }>(
    `${api.visualAgent.imageMaster.workspaces.detail(encodeURIComponent(input.id))}${q ? `?${q}` : ''}`,
    { method: 'GET' }
  );
};

export const saveVisualAgentWorkspaceViewportReal: SaveVisualAgentWorkspaceViewportContract = async (input) => {
  const headers: Record<string, string> = {};
  const idem = String(input.idempotencyKey ?? '').trim();
  if (idem) headers['Idempotency-Key'] = idem;
  return await apiRequest<{ viewport: { z: number; x: number; y: number; updatedAt?: string } }>(
    api.visualAgent.imageMaster.workspaces.viewport(encodeURIComponent(input.id)),
    {
      method: 'PUT',
      headers,
      body: { z: input.z, x: input.x, y: input.y },
    }
  );
};

export const addVisualAgentWorkspaceMessageReal: AddVisualAgentWorkspaceMessageContract = async (input) => {
  return await apiRequest<{ message: VisualAgentMessage }>(api.visualAgent.imageMaster.workspaces.messages(encodeURIComponent(input.id)), {
    method: 'POST',
    body: { role: input.role, content: input.content },
  });
};

export const listVisualAgentWorkspaceMessagesReal: ListVisualAgentWorkspaceMessagesContract = async (input) => {
  const qs = new URLSearchParams();
  if (input.before) qs.set('before', input.before);
  if (input.limit != null) qs.set('limit', String(input.limit));
  const q = qs.toString();
  return await apiRequest<{ messages: VisualAgentMessage[]; hasMore: boolean }>(
    `${api.visualAgent.imageMaster.workspaces.messages(encodeURIComponent(input.id))}${q ? `?${q}` : ''}`,
    { method: 'GET' }
  );
};

export const getVisualAgentWorkspaceCanvasReal: GetVisualAgentWorkspaceCanvasContract = async (input) => {
  return await apiRequest<{ canvas: VisualAgentCanvas | null }>(api.visualAgent.imageMaster.workspaces.canvas(encodeURIComponent(input.id)), {
    method: 'GET',
  });
};

export const saveVisualAgentWorkspaceCanvasReal: SaveVisualAgentWorkspaceCanvasContract = async (input) => {
  const headers: Record<string, string> = {};
  const idem = String(input.idempotencyKey ?? '').trim();
  if (idem) headers['Idempotency-Key'] = idem;
  return await apiRequest<{ canvas: VisualAgentCanvas }>(api.visualAgent.imageMaster.workspaces.canvas(encodeURIComponent(input.id)), {
    method: 'PUT',
    headers,
    body: { schemaVersion: input.schemaVersion ?? 1, payloadJson: input.payloadJson },
  });
};

export const uploadVisualAgentWorkspaceAssetReal: UploadVisualAgentWorkspaceAssetContract = async (input) => {
  const headers: Record<string, string> = {};
  const idem = String(input.idempotencyKey ?? '').trim();
  if (idem) headers['Idempotency-Key'] = idem;
  const file = input.file;
  if (file) {
    return apiMultipartRequest<{ asset: ImageAsset }>(api.visualAgent.imageMaster.workspaces.assetFile(encodeURIComponent(input.id)), {
      headers,
      createFormData: () => {
        const form = new FormData();
        form.append('file', file);
        form.append('prompt', input.prompt || file.name);
        if (input.width) form.append('width', String(input.width));
        if (input.height) form.append('height', String(input.height));
        return form;
      },
    });
  }
  return await apiRequest<{ asset: ImageAsset }>(api.visualAgent.imageMaster.workspaces.assets(encodeURIComponent(input.id)), {
    method: 'POST',
    headers,
    body: {
      data: input.data,
      sourceUrl: input.sourceUrl,
      prompt: input.prompt,
      width: input.width,
      height: input.height,
      articleInsertionIndex: input.articleInsertionIndex,
      originalMarkerText: input.originalMarkerText,
    },
  });
};

export const createWorkspaceImageGenRunReal: CreateWorkspaceImageGenRunContract = async ({ id, input, idempotencyKey }) => {
  const headers: Record<string, string> = {};
  const idem = String(idempotencyKey ?? '').trim();
  if (idem) headers['Idempotency-Key'] = idem;
  return await apiRequest<{ runId: string }>(api.visualAgent.imageMaster.workspaces.imageGenRuns(encodeURIComponent(id)), {
    method: 'POST',
    headers,
    body: input,
  });
};

export const reconcileVisualAgentWorkspaceCanvasReal: ReconcileWorkspaceCanvasContract = async ({ id, dryRun }) => {
  const qs = dryRun ? '?dryRun=true' : '';
  return await apiRequest(`${api.visualAgent.imageMaster.workspaces.canvasReconcile(encodeURIComponent(id))}${qs}`, {
    method: 'POST',
  });
};

export const deleteVisualAgentWorkspaceAssetReal: DeleteVisualAgentWorkspaceAssetContract = async (input) => {
  return await apiRequest<{ deleted: boolean }>(
    api.visualAgent.imageMaster.workspaces.asset(encodeURIComponent(input.id), encodeURIComponent(input.assetId)),
    { method: 'DELETE' }
  );
};

export const refreshVisualAgentWorkspaceCoverReal: RefreshVisualAgentWorkspaceCoverContract = async (input) => {
  const headers: Record<string, string> = {};
  const idem = String(input.idempotencyKey ?? '').trim();
  if (idem) headers['Idempotency-Key'] = idem;
  const limit = input.limit ?? 6;
  return await apiRequest<{ workspace: VisualAgentWorkspace }>(
    `${api.visualAgent.imageMaster.workspaces.coverRefresh(encodeURIComponent(input.id))}?limit=${encodeURIComponent(String(limit))}`,
    { method: 'POST', headers }
  );
};

// -------- 文章配图场景专用接口 --------

export async function* generateArticleMarkersReal(input: {
  id: string;
  articleContent: string;
  userInstruction?: string;
  idempotencyKey?: string;
  insertionMode?: 'legacy' | 'anchor';
  positionStrategy?: 'auto' | 'per-h1' | 'per-h2' | 'user-anchor';
  modelId?: string;
}): AsyncIterable<{ type: string; text?: string; fullText?: string; message?: string; index?: number; mode?: string; markerCount?: number; size?: string; anchor?: string }> {
  const headers: Record<string, string> = {
    Accept: 'text/event-stream',
    'Content-Type': 'application/json',
  };

  const idem = String(input.idempotencyKey ?? '').trim();
  if (idem) headers['Idempotency-Key'] = idem;

  // 从 authStore 获取 token
  const { useAuthStore } = await import('@/stores/authStore');
  const token = useAuthStore.getState().token;
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(`${import.meta.env.VITE_API_BASE_URL || ''}${api.visualAgent.imageMaster.workspaces.article.generateMarkers(encodeURIComponent(input.id))}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      articleContent: input.articleContent,
      userInstruction: input.userInstruction,
      insertionMode: input.insertionMode,
      positionStrategy: input.positionStrategy,
      modelId: input.modelId || undefined,
    }),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error('No response body');

  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const data = line.slice(6);
          if (data.trim()) {
            try {
              const parsed = JSON.parse(data);
              yield parsed;
            } catch {
              // ignore parse errors
            }
          }
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function extractArticleMarkersReal(input: {
  id: string;
  articleContentWithMarkers: string;
}) {
  return await apiRequest<{ markers: Array<{ index: number; text: string; startPos: number; endPos: number }> }>(
    api.visualAgent.imageMaster.workspaces.article.extractMarkers(encodeURIComponent(input.id)),
    {
      method: 'POST',
      body: {
        articleContentWithMarkers: input.articleContentWithMarkers,
      },
    }
  );
}

export async function exportArticleReal(input: {
  id: string;
  useCdn: boolean;
  exportFormat?: string;
}) {
  return await apiRequest<{ content: string; format: string; assetCount: number }>(
    api.visualAgent.imageMaster.workspaces.article.export(encodeURIComponent(input.id)),
    {
      method: 'POST',
      body: {
        useCdn: input.useCdn,
        exportFormat: input.exportFormat,
      },
    }
  );
}

export async function updateArticleMarkerReal(params: {
  workspaceId: string;
  markerIndex: number;
  draftText?: string;
  status?: string;
  runId?: string;
  generationRequestId?: string;
  errorMessage?: string;
  planItem?: { prompt: string; count: number; size?: string };
  url?: string;
}) {
  const { workspaceId, markerIndex, ...body } = params;
  return await apiRequest<{ marker: unknown }>(
    api.visualAgent.imageMaster.workspaces.article.marker(encodeURIComponent(workspaceId), markerIndex),
    {
      method: 'PATCH',
      body,
    }
  );
}

/**
 * 获取模型适配信息（尺寸选项等）
 * 调用 /api/visual-agent/image-gen/adapter-info?modelId=xxx
 */
export async function getVisualAgentAdapterInfoReal(modelId: string) {
  return await apiRequest<import('../contracts/models').ModelAdapterInfo>(api.visualAgent.imageGen.adapterInfo(modelId));
}

// 补齐 ModelGroup 基类中的可选/默认字段，与 modelGroups.ts 的 mapGroupFromApi 保持一致
function normalizeImageGenPools(res: ApiResponse<ModelGroupForApp[]>): ApiResponse<ModelGroupForApp[]> {
  if (res.success && res.data) {
    res.data = res.data.map((g: any) => ({
      ...g,
      modelType: String(g?.modelType ?? '').trim(),
      isDefaultForType: !!g?.isDefaultForType,
      code: g?.code || '',
      priority: g?.priority ?? 50,
      strategyType: g?.strategyType ?? 0,
      isSystemGroup: !!g?.isDefaultForType,
      resolutionType: g?.resolutionType ?? 'DefaultPool',
      isDedicated: !!g?.isDedicated,
      isDefault: !!g?.isDefault,
      isLegacy: !!g?.isLegacy,
    })) as ModelGroupForApp[];
  }
  return res;
}

/**
 * 获取视觉创作所有生图场景的逻辑模型列表。旧环境由后端返回模型池兼容投影。
 * 调用 /api/visual-agent/image-gen/models
 */
export async function getVisualAgentImageGenModelsReal() {
  return normalizeImageGenPools(await apiRequest<ModelGroupForApp[]>(api.visualAgent.imageGen.models()));
}

/**
 * 仅文生图(text2img)可用的逻辑模型——分镜台关键帧等纯文生图场景用，
 * 避免合并列表里的 img2img/vision-only 池被选中后让每帧都失败。
 * 调用 /api/visual-agent/image-gen/models/text2img
 */
export async function getVisualAgentText2ImgModelsReal() {
  return normalizeImageGenPools(await apiRequest<ModelGroupForApp[]>(api.visualAgent.imageGen.modelsText2Img()));
}

// ========== Visual Agent 域内日志查询（避免跨权限调用 /api/logs/llm）==========

function toLogsQuery(params?: Record<string, any>): string {
  if (!params) return '';
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v != null && v !== '') sp.set(k, String(v));
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}

export async function getVisualAgentLogsReal(params?: any) {
  return await apiRequest<any>(`${api.visualAgent.imageGen.logs()}${toLogsQuery(params)}`, { method: 'GET' });
}

export async function getVisualAgentLogsMetaReal() {
  return await apiRequest<any>(api.visualAgent.imageGen.logsMeta(), { method: 'GET' });
}

export async function getVisualAgentLogDetailReal(id: string) {
  return await apiRequest<any>(api.visualAgent.imageGen.logDetail(id), { method: 'GET' });
}
