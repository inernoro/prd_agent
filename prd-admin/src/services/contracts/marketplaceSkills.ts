/**
 * 海鲜市场「技能」板块 API 合约。
 *
 * v1：纯分享，用户上传 zip 包 → 后端存 SKILL.md 预览 + 可选 LLM 自动生成 30 字摘要
 * 未来挂执行引擎时扩展 `manifestVersion` / `entryPoint` 字段即可。
 */

import type { ApiResponse } from '@/types/api';

/**
 * 海鲜市场卡片通用基础字段（与 `marketplaceTypes.tsx` 的 `MarketplaceItemBase` 对齐）
 * 后端 `MarketplaceSkillsController.ToDto` 产出这些字段，供市场列表的 `MarketplaceTile` 消费
 */
export interface MarketplaceSkillDto {
  // === 通用海鲜市场字段 ===
  id: string;
  /** 所有下载次数（等同于 forkCount，满足 MarketplaceItemBase 契约） */
  forkCount: number;
  createdAt: string;
  updatedAt?: string;
  /** 内容编辑时间；旧记录为空时使用上传时间，不能用包含收藏/下载活动的 updatedAt 替代。 */
  contentUpdatedAt?: string | null;
  ownerUserId: string;
  ownerUserName: string;
  ownerUserAvatar?: string | null;

  // === 技能专属字段 ===
  title: string;
  /** 语义化版本号。用户上传技能来自 SKILL.md frontmatter；官方虚拟技能由后端目录提供。 */
  version?: string | null;
  description: string;
  iconEmoji: string;
  /** 封面图 CDN URL，空则走 iconEmoji 兜底 */
  coverImageUrl?: string | null;
  /** 预览地址：作者设置的展示 URL（托管站点或外部 URL） */
  previewUrl?: string | null;
  /** 预览地址来源：external | hosted_site */
  previewSource?: 'external' | 'hosted_site' | null;
  /** 若 previewSource=hosted_site，对应的 HostedSite.id */
  previewHostedSiteId?: string | null;
  tags: string[];
  /**
   * 条目形态：`skill` 单个技能 / `bundle` 角色套装（一条命令装齐一个角色的全部技能）。
   * 仅官方注入条目会带；用户上传的技能不带该字段，按 `skill` 处理。
   */
  kind?: 'skill' | 'bundle';
  /** 角色归属（pm / dev / qa），供市场按角色筛选；用户上传技能暂不带角色 */
  roles?: string[];
  /** kind=bundle 时：套装包含的技能 key（已递归展开依赖） */
  includes?: string[];
  /** kind=bundle 时：套装含多少个技能 */
  skillCount?: number;
  /** kind=bundle 时：装完第一步该做什么 */
  firstStep?: string | null;
  zipUrl: string;
  zipSizeBytes: number;
  originalFileName: string;
  hasSkillMd: boolean;
  downloadCount: number;
  projectCount?: number;
  /** 有效公开分享链接数量 */
  shareCount: number;
  favoriteCount: number;
  isFavoritedByCurrentUser: boolean;
}

/** 管理员的一条推荐，14 天后自动撤下 */
export interface MarketplaceSkillPickDto {
  skillId: string;
  reason: string;
  pickedByName: string;
  pickedByAvatar?: string | null;
  pickedAt: string;
}

export interface MarketplaceSkillTagCount {
  tag: string;
  count: number;
}

// === Contracts ===

export type MarketplaceSkillScope = 'all' | 'favorites' | 'mine';

export type ListMarketplaceSkillsContract = (input: {
  keyword?: string;
  sort?: 'hot' | 'new';
  tag?: string;
  scope?: MarketplaceSkillScope;
}) => Promise<ApiResponse<{ items: MarketplaceSkillDto[] }>>;

/** 当前用户收藏的技能列表（供"我的空间"消费） */
export type ListMyFavoriteSkillsContract = () => Promise<
  ApiResponse<{ items: MarketplaceSkillDto[] }>
>;

export type GetMarketplaceSkillTagsContract = () => Promise<
  ApiResponse<{ tags: MarketplaceSkillTagCount[] }>
>;

export interface MarketplaceSkillProject {
  projectName: string;
  version?: string | null;
  lastDownloadedAt: string;
}

export type ListMarketplaceSkillProjectsContract = (input: {
  id: string;
  offset?: number;
}) => Promise<ApiResponse<{ items: MarketplaceSkillProject[]; hasMore: boolean }>>;

export type UploadMarketplaceSkillContract = (input: {
  file: File;
  /** 为空则使用文件名（去扩展名）兜底 */
  title?: string;
  /** 为空则先规则提取 SKILL.md → 失败兜底 LLM 30 字摘要 → 回退到标题 */
  description?: string;
  iconEmoji?: string;
  tags?: string[];
  /** 封面图（可选）— 上传后落对象存储，卡片展示用 */
  coverImage?: File;
  /** 预览地址 URL；external 时必填，hosted_site 时可传空由后端解析 */
  previewUrl?: string;
  /** 预览地址来源：external（自填 URL）/ hosted_site（选 HostedSite） */
  previewSource?: 'external' | 'hosted_site';
  /** previewSource === 'hosted_site' 时必填 */
  previewHostedSiteId?: string;
}) => Promise<ApiResponse<{ item: MarketplaceSkillDto }>>;

export type UpdateMarketplaceSkillContract = (input: {
  id: string;
  title?: string;
  description?: string;
  iconEmoji?: string;
  tags?: string[];
  coverImage?: File;
  removeCover?: boolean;
  previewUrl?: string;
  previewSource?: 'external' | 'hosted_site' | 'none';
  previewHostedSiteId?: string;
}) => Promise<ApiResponse<{ item: MarketplaceSkillDto }>>;

export type ForkMarketplaceSkillContract = (input: {
  id: string;
  /** 与其他市场类型签名对齐（此处被忽略） */
  name?: string;
  projectName?: string;
}) => Promise<ApiResponse<{ downloadUrl: string; fileName: string; item: MarketplaceSkillDto }>>;

export type FavoriteMarketplaceSkillContract = (input: {
  id: string;
}) => Promise<ApiResponse<{ item: MarketplaceSkillDto }>>;

export type UnfavoriteMarketplaceSkillContract = (input: {
  id: string;
}) => Promise<ApiResponse<{ item: MarketplaceSkillDto }>>;

export type DeleteMarketplaceSkillContract = (input: {
  id: string;
}) => Promise<ApiResponse<{ deleted: boolean }>>;

// === 公开分享 ===

export interface MarketplaceSkillShareLinkDto {
  token: string;
  skillId: string;
  skillTitle: string;
  viewCount: number;
  createdByName?: string | null;
  createdAt: string;
  expiresAt?: string | null;
}

export type CreateMarketplaceSkillShareContract = (input: {
  id: string;
  /** 有效天数；不传 = 永久 */
  expiresInDays?: number;
}) => Promise<ApiResponse<{ shareLink: MarketplaceSkillShareLinkDto; shareUrl: string }>>;

/** 公开分享页返回的技能只读快照（仅公开字段，无 owner 敏感信息） */
export interface PublicSharedSkillDto {
  id: string;
  title: string;
  description: string;
  iconEmoji: string;
  coverImageUrl?: string | null;
  tags: string[];
  zipUrl: string;
  zipSizeBytes: number;
  originalFileName: string;
  hasSkillMd: boolean;
}

export interface ViewSkillShareData {
  token: string;
  skillTitle: string;
  createdByName?: string | null;
  skill: PublicSharedSkillDto;
}
