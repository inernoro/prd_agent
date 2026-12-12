import { apiRequest } from './apiClient';
import { api } from '@/services/api';
import { useAuthStore } from '@/stores/authStore';
import type { ApiResponse } from '@/types/api';
import type {
  CreateMarketplaceSkillShareContract,
  DeleteMarketplaceSkillContract,
  FavoriteMarketplaceSkillContract,
  ForkMarketplaceSkillContract,
  GetMarketplaceSkillTagsContract,
  ListMarketplaceSkillProjectsContract,
  ListMarketplaceSkillsContract,
  ListMyFavoriteSkillsContract,
  MarketplaceSkillDto,
  MarketplaceSkillPickDto,
  UnfavoriteMarketplaceSkillContract,
  UpdateMarketplaceSkillContract,
  UploadMarketplaceSkillContract,
  ViewSkillShareData,
} from '@/services/contracts/marketplaceSkills';

function getApiBaseUrl() {
  return ((import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '').trim().replace(/\/+$/, '');
}

function joinUrl(base: string, path: string) {
  const b = base.replace(/\/+$/, '');
  const p = path.replace(/^\/+/, '');
  if (!b) return `/${p}`;
  return `${b}/${p}`;
}

/**
 * 列出海鲜市场公开的技能包
 */
export const listMarketplaceSkillsReal: ListMarketplaceSkillsContract = async (input) => {
  const params = new URLSearchParams();
  if (input.keyword) params.append('keyword', input.keyword);
  if (input.sort) params.append('sort', input.sort);
  if (input.tag) params.append('tag', input.tag);
  if (input.scope && input.scope !== 'all') params.append('scope', input.scope);
  const qs = params.toString();
  const url = qs ? `${api.marketplaceSkills.list()}?${qs}` : api.marketplaceSkills.list();
  const res = await apiRequest<{ items: MarketplaceSkillDto[]; projectCounts?: Record<string, number> }>(url, { method: 'GET' });
  if (res.success && res.data?.projectCounts) {
    const counts = res.data.projectCounts;
    return { ...res, data: { items: res.data.items.map(skill => ({
      ...skill, projectCount: counts[skill.id] ?? 0,
    })) } };
  }
  return res;
};

export const listMarketplaceSkillProjectsReal: ListMarketplaceSkillProjectsContract = ({ id, offset = 0 }) => {
  return apiRequest(`${api.marketplaceSkills.projects(encodeURIComponent(id))}?offset=${offset}`, { method: 'GET' });
};

/**
 * 聚合所有公开技能标签（按使用频次降序）
 */
export const getMarketplaceSkillTagsReal: GetMarketplaceSkillTagsContract = async () => {
  return await apiRequest(api.marketplaceSkills.tags(), { method: 'GET' });
};

/** 还在有效期里的推荐，新的在前 */
export const listMarketplaceSkillPicksReal = () =>
  apiRequest<{ items: MarketplaceSkillPickDto[] }>(api.marketplaceSkills.picks(), { method: 'GET' });

/** 推荐一个技能并写一句理由（仅管理员）；再推荐一次就是更新 */
export const pickMarketplaceSkillReal = (input: { id: string; reason: string }) =>
  apiRequest<{ item: MarketplaceSkillPickDto }>(api.marketplaceSkills.pick(encodeURIComponent(input.id)), { method: 'PUT', body: { reason: input.reason } });

export const unpickMarketplaceSkillReal = (input: { id: string }) =>
  apiRequest<{ id: string }>(api.marketplaceSkills.pick(encodeURIComponent(input.id)), { method: 'DELETE' });

/**
 * 当前用户收藏的技能列表（供"我的空间 → 我收藏的技能"消费）
 */
export const listMyFavoriteSkillsReal: ListMyFavoriteSkillsContract = async () => {
  return await apiRequest(api.marketplaceSkills.favorites(), { method: 'GET' });
};

/**
 * 上传 zip 技能包。走 FormData，不走 apiRequest（后者会把 body JSON 序列化）。
 */
export const uploadMarketplaceSkillReal: UploadMarketplaceSkillContract = async (input) => {
  const token = useAuthStore.getState().token;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const fd = new FormData();
  fd.append('file', input.file);
  if (input.title) fd.append('title', input.title);
  if (input.description) fd.append('description', input.description);
  if (input.iconEmoji) fd.append('iconEmoji', input.iconEmoji);
  if (input.tags && input.tags.length > 0) {
    fd.append('tagsJson', JSON.stringify(input.tags));
  }
  if (input.coverImage) fd.append('coverImage', input.coverImage);
  if (input.previewSource) fd.append('previewSource', input.previewSource);
  if (input.previewUrl) fd.append('previewUrl', input.previewUrl);
  if (input.previewHostedSiteId) fd.append('previewHostedSiteId', input.previewHostedSiteId);

  const rawBase = ((import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '').trim().replace(/\/+$/, '');
  const url = rawBase ? `${rawBase}${api.marketplaceSkills.upload()}` : api.marketplaceSkills.upload();
  const res = await fetch(url, { method: 'POST', headers, body: fd });
  const text = await res.text();
  try {
    return JSON.parse(text) as ApiResponse<{ item: MarketplaceSkillDto }>;
  } catch {
    return {
      success: false,
      data: null as never,
      error: { code: 'INVALID_FORMAT', message: `响应解析失败（HTTP ${res.status}）` },
    };
  }
};

export const updateMarketplaceSkillReal: UpdateMarketplaceSkillContract = async (input) => {
  const token = useAuthStore.getState().token;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const fd = new FormData();
  if (input.title != null) fd.append('title', input.title);
  if (input.description != null) fd.append('description', input.description);
  if (input.iconEmoji != null) fd.append('iconEmoji', input.iconEmoji);
  if (input.tags) fd.append('tagsJson', JSON.stringify(input.tags));
  if (input.coverImage) fd.append('coverImage', input.coverImage);
  if (input.removeCover) fd.append('removeCover', 'true');
  if (input.previewSource != null) fd.append('previewSource', input.previewSource);
  if (input.previewUrl) fd.append('previewUrl', input.previewUrl);
  if (input.previewHostedSiteId) fd.append('previewHostedSiteId', input.previewHostedSiteId);

  const rawBase = ((import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '').trim().replace(/\/+$/, '');
  const url = rawBase
    ? `${rawBase}${api.marketplaceSkills.byId(encodeURIComponent(input.id))}`
    : api.marketplaceSkills.byId(encodeURIComponent(input.id));
  const res = await fetch(url, { method: 'PATCH', headers, body: fd });
  const text = await res.text();
  try {
    return JSON.parse(text) as ApiResponse<{ item: MarketplaceSkillDto }>;
  } catch {
    return {
      success: false,
      data: null as never,
      error: { code: 'INVALID_FORMAT', message: `响应解析失败（HTTP ${res.status}）` },
    };
  }
};

/**
 * 「拿来吧」：计数 +1 并返回 zip 下载 URL。
 * 本函数同时触发浏览器下载，让海鲜市场的通用 Fork 按钮"即点即下"。
 */
export const forkMarketplaceSkillReal: ForkMarketplaceSkillContract = async (input) => {
  const res = await apiRequest<{ downloadUrl: string; projectDownloadUrl?: string; fileName: string; item: MarketplaceSkillDto }>(
    api.marketplaceSkills.fork(encodeURIComponent(input.id)),
    { method: 'POST', body: {} },
  );
  if (res.success && res.data?.downloadUrl) {
    let downloadUrl = res.data.downloadUrl;
    const projectName = input.projectName?.trim();
    if (projectName) {
      if (!res.data.projectDownloadUrl) {
        return { success: false, data: null, error: { code: 'PROJECT_DOWNLOAD_UNAVAILABLE', message: '当前服务暂不支持登记项目' } };
      }
      try {
        const apiBase = new URL(getApiBaseUrl() || '/', window.location.origin);
        const archiveUrl = new URL(res.data.projectDownloadUrl, apiBase.origin);
        if (archiveUrl.origin !== apiBase.origin) {
          return { success: false, data: null, error: { code: 'INVALID_FORMAT', message: '技能下载地址与当前站点不一致' } };
        }
        // PathBase 由 API 返回。网关在转发时去掉前缀的场景由客户端配置补齐。
        const apiPrefix = apiBase.pathname.replace(/\/+$/, '');
        if (apiPrefix && !archiveUrl.pathname.startsWith(`${apiPrefix}/`)) {
          archiveUrl.pathname = `${apiPrefix}${archiveUrl.pathname}`;
        }
        const response = await fetch(archiveUrl, {
          cache: 'no-store',
          redirect: 'error',
          headers: { 'X-Marketplace-Project': encodeURIComponent(projectName) },
        });
        if (!response.ok) {
          const error = await response.json().catch(() => null);
          return { success: false, data: null, error: error?.error ?? { code: 'DOWNLOAD_FAILED', message: `技能包下载失败（HTTP ${response.status}）` } };
        }
        if (!response.headers.get('content-type')?.startsWith('application/zip')) {
          return { success: false, data: null, error: { code: 'INVALID_FORMAT', message: '服务返回的文件格式有误，请稍后重试' } };
        }
        downloadUrl = URL.createObjectURL(await response.blob());
        const objectUrl = downloadUrl;
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
      } catch {
        return { success: false, data: null, error: { code: 'DOWNLOAD_FAILED', message: '技能包下载失败，请稍后重试' } };
      }
    }
    // 触发浏览器下载：新开窗口，浏览器按 Content-Disposition 或 URL 自行保存
    try {
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = res.data.fileName || 'skill.zip';
      a.rel = 'noopener noreferrer';
      a.target = '_blank';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch {
      // 降级：直接打开
      window.open(downloadUrl, '_blank', 'noopener,noreferrer');
    }
  }
  return res;
};

export const favoriteMarketplaceSkillReal: FavoriteMarketplaceSkillContract = async (input) => {
  return await apiRequest(api.marketplaceSkills.favorite(encodeURIComponent(input.id)), {
    method: 'POST',
    body: {},
  });
};

export const unfavoriteMarketplaceSkillReal: UnfavoriteMarketplaceSkillContract = async (input) => {
  return await apiRequest(api.marketplaceSkills.unfavorite(encodeURIComponent(input.id)), {
    method: 'POST',
    body: {},
  });
};

export const deleteMarketplaceSkillReal: DeleteMarketplaceSkillContract = async (input) => {
  return await apiRequest(api.marketplaceSkills.byId(encodeURIComponent(input.id)), {
    method: 'DELETE',
    emptyResponseData: { deleted: true },
  });
};

/**
 * 生成技能的公开免登录分享链接（需登录创建）。
 */
export const createMarketplaceSkillShareReal: CreateMarketplaceSkillShareContract = async (input) => {
  return await apiRequest(api.marketplaceSkills.share(encodeURIComponent(input.id)), {
    method: 'POST',
    body: input.expiresInDays != null ? { expiresInDays: input.expiresInDays } : {},
  });
};

/**
 * 公开分享页读取技能只读快照。
 * 走 raw fetch（非 apiRequest），避免 401 自动跳转 —— 此端点匿名可访问；
 * 已登录时附带 token 以便后端做访问者归属。
 */
export async function viewSkillShare(token: string): Promise<ApiResponse<ViewSkillShareData>> {
  const url = joinUrl(getApiBaseUrl(), api.marketplaceSkills.publicShare(encodeURIComponent(token)));
  const headers: Record<string, string> = { Accept: 'application/json' };
  const authToken = useAuthStore.getState().token;
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  try {
    const res = await fetch(url, { headers });
    const json = await res.json();
    return json as ApiResponse<ViewSkillShareData>;
  } catch {
    return { success: false, data: null as never, error: { code: 'NETWORK_ERROR', message: '网络请求失败' } };
  }
}
