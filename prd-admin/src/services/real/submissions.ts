import { apiRequest } from '@/services/real/apiClient';
import api from '@/services/api';

export interface SubmissionItem {
  id: string;
  title: string;
  contentType: 'visual' | 'literary';
  coverUrl: string;
  coverWidth: number;
  coverHeight: number;
  prompt?: string;
  ownerUserId: string;
  ownerUserName: string;
  ownerAvatarFileName?: string;
  likeCount: number;
  viewCount: number;
  likedByMe: boolean;
  createdAt: string;
  /** 排序与列表展示使用的最近有效内容时间；旧后端缺失时回退 createdAt。 */
  activityAt?: string;
}

export async function listPublicSubmissions(params?: {
  contentType?: string;
  ownerUserId?: string;
  /** 按作品名或作者找 */
  keyword?: string;
  skip?: number;
  limit?: number;
}) {
  const query = new URLSearchParams();
  if (params?.contentType) query.set('contentType', params.contentType);
  if (params?.ownerUserId) query.set('ownerUserId', params.ownerUserId);
  if (params?.keyword) query.set('keyword', params.keyword);
  if (params?.skip != null) query.set('skip', String(params.skip));
  if (params?.limit != null) query.set('limit', String(params.limit));
  const qs = query.toString();
  const url = api.submissions.public() + (qs ? `?${qs}` : '');
  return apiRequest<{ total: number; items: SubmissionItem[] }>(url);
}

export interface SubmissionCreator {
  ownerUserId: string;
  ownerUserName: string;
  ownerAvatarFileName?: string;
  submissionCount: number;
}

export async function listSubmissionCreators(params?: {
  contentType?: string;
  limit?: number;
}) {
  const query = new URLSearchParams();
  if (params?.contentType) query.set('contentType', params.contentType);
  if (params?.limit != null) query.set('limit', String(params.limit));
  const qs = query.toString();
  const url = api.submissions.creators() + (qs ? `?${qs}` : '');
  return apiRequest<{ creators: SubmissionCreator[] }>(url);
}

export interface RelatedAsset {
  id: string;
  url: string;
  width: number;
  height: number;
  prompt?: string;
  originalMarkerText?: string;
  articleInsertionIndex?: number;
  createdAt: string;
}

export interface ImageRefSnapshot {
  refId?: string;
  url?: string;
  label?: string;
  role?: string;
}

export interface GenerationInfo {
  modelName?: string;
  size?: string;
  promptText?: string;
  stylePrompt?: string;
  // 提示词
  systemPromptId?: string;
  systemPromptName?: string;
  systemPromptContent?: string;
  // 参考图
  hasReferenceImage?: boolean;
  hasInpainting?: boolean;
  referenceImageCount?: number;
  initImageUrl?: string;
  imageRefs?: ImageRefSnapshot[];
  referenceImageConfigId?: string;
  referenceImageConfigName?: string;
  // 水印
  watermarkConfigId?: string;
  watermarkName?: string;
  watermarkText?: string;
  watermarkFontKey?: string;
  watermarkFontSizePx?: number;
  watermarkOpacity?: number;
  watermarkAnchor?: string;
  watermarkOffsetX?: number;
  watermarkOffsetY?: number;
  watermarkPositionMode?: 'pixel' | 'ratio';
  watermarkIconEnabled?: boolean;
  watermarkBorderEnabled?: boolean;
  watermarkBackgroundEnabled?: boolean;
  watermarkRoundedBackgroundEnabled?: boolean;
  watermarkPreviewUrl?: string | null;
  watermarkForkCount?: number;
  watermarkOwnerUserName?: string;
  watermarkOwnerAvatarFileName?: string;
  // 溯源
  appKey?: string;
  configModelId?: string;
}

export interface SubmissionDetail {
  submission: SubmissionItem & { viewCount: number; workspaceId?: string; imageAssetId?: string };
  relatedAssets: RelatedAsset[];
  articleContent?: string;
  generationInfo?: GenerationInfo;
}

export async function getSubmissionDetail(id: string) {
  return apiRequest<SubmissionDetail>(api.submissions.detail(id));
}

export async function createSubmission(body: {
  contentType: string;
  trigger?: 'manual' | 'auto';
  title?: string;
  imageAssetId?: string;
  workspaceId?: string;
  isPublic?: boolean;
}) {
  return apiRequest<{ submission: SubmissionItem; created: boolean }>(
    api.submissions.create(),
    { method: 'POST', body },
  );
}

export async function autoSubmitImages(imageAssetIds: string[], trigger: 'auto' | 'manual' = 'auto') {
  return apiRequest<{ submitted: number }>(
    api.submissions.autoSubmit(),
    { method: 'POST', body: { imageAssetIds, trigger } },
  );
}

export async function toggleSubmissionVisibility(id: string, isPublic: boolean) {
  return apiRequest<{ id: string; isPublic: boolean }>(
    api.submissions.visibility(id),
    { method: 'PATCH', body: { isPublic } },
  );
}

export async function forkWatermarkFromSubmission(submissionId: string) {
  return apiRequest<{ id: string; name: string }>(
    `${api.submissions.detail(submissionId)}/fork-watermark`,
    { method: 'POST' },
  );
}

export async function deleteSubmission(id: string) {
  return apiRequest<{ deleted: boolean }>(
    api.submissions.delete(id),
    { method: 'DELETE' },
  );
}

export async function likeSubmission(id: string) {
  return apiRequest<{ likedByMe: boolean; count: number }>(
    api.submissions.like(id),
    { method: 'POST' },
  );
}

export async function unlikeSubmission(id: string) {
  return apiRequest<{ likedByMe: boolean; count: number }>(
    api.submissions.like(id),
    { method: 'DELETE' },
  );
}

export async function checkSubmission(params: { imageAssetId?: string; workspaceId?: string }) {
  const query = new URLSearchParams();
  if (params.imageAssetId) query.set('imageAssetId', params.imageAssetId);
  if (params.workspaceId) query.set('workspaceId', params.workspaceId);
  return apiRequest<{ submitted: boolean; submission?: SubmissionItem }>(
    api.submissions.check() + `?${query.toString()}`,
  );
}

/** 管理员撤稿 */
export async function adminWithdrawSubmission(id: string) {
  return apiRequest<{ deleted: boolean; submissionId: string }>(
    api.submissions.adminWithdraw(id),
    { method: 'DELETE' },
  );
}

/** 迁移：批量将指定用户的视觉创作素材投稿 */
export async function migrateVisualSubmissions(username = 'admin') {
  return apiRequest<{
    username: string;
    userId: string;
    totalAssets: number;
    alreadySubmitted: number;
    newlySubmitted: number;
  }>(
    api.submissions.migrate() + `?username=${encodeURIComponent(username)}`,
    { method: 'POST' },
  );
}

/** 迁移：批量将指定用户的文学创作 workspace 投稿 */
export async function migrateLiterarySubmissions(username = 'admin') {
  return apiRequest<{
    username: string;
    userId: string;
    totalWorkspaces: number;
    alreadySubmitted: number;
    newlySubmitted: number;
  }>(
    api.submissions.migrateLiterary() + `?username=${encodeURIComponent(username)}`,
    { method: 'POST' },
  );
}
