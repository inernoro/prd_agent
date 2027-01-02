import type { LoginMethod, LoginPageSettings } from './auth';
import type { ApiResponse } from '@/types/api';
import type { AdminUser, PagedResult, UserRole, UserStatus } from '@/types/admin';

export type GetUsersParams = {
  page: number;
  pageSize: number;
  search?: string;
  role?: UserRole;
  status?: UserStatus;
};

export type GetUsersContract = (params: GetUsersParams) => Promise<ApiResponse<PagedResult<AdminUser>>>;
export type UpdateUserRoleContract = (userId: string, role: UserRole) => Promise<ApiResponse<true>>;
export type UpdateUserStatusContract = (userId: string, status: UserStatus) => Promise<ApiResponse<true>>;
export type UpdateUserPasswordContract = (userId: string, password: string) => Promise<ApiResponse<true>>;
export type UpdateUserAvatarContract = (userId: string, avatarFileName: string | null) => Promise<ApiResponse<{ userId: string; avatarFileName?: string | null; avatarUrl?: string | null; updatedAt?: string }>>;
export type UpdateUserDisplayNameContract = (userId: string, displayName: string) => Promise<ApiResponse<{ userId: string; displayName: string; updatedAt?: string }>>;
export type UnlockUserContract = (userId: string) => Promise<ApiResponse<true>>;

export type GenerateInviteCodesContract = (count: number) => Promise<ApiResponse<{ codes: string[] }>>;

export type ForceExpireTargets = Array<'admin' | 'desktop'>;
export type ForceExpireUserContract = (userId: string, targets: ForceExpireTargets) => Promise<ApiResponse<{ userId: string; targets: string[] }>>;

export type CreateAdminUserInput = {
  username: string;
  password: string;
  role: UserRole;
  displayName?: string;
  miduoSsoSubjectType?: 'mobile' | 'wework_userid' | 'employeeNo';
  miduoSsoSubjectValue?: string;
};

export type CreateAdminUserResponse = {
  userId: string;
  username: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  createdAt: string;
};

export type CreateAdminUserContract = (input: CreateAdminUserInput) => Promise<ApiResponse<CreateAdminUserResponse>>;

export type BulkCreateAdminUsersItem = CreateAdminUserInput;

export type BulkCreateAdminUsersResponse = {
  requestedCount: number;
  createdCount: number;
  failedCount: number;
  createdItems: CreateAdminUserResponse[];
  failedItems: Array<{ username: string; code: string; message: string }>;
};

export type BulkCreateAdminUsersContract = (items: BulkCreateAdminUsersItem[]) => Promise<ApiResponse<BulkCreateAdminUsersResponse>>;

// 用户简要资料（用于卡片悬浮展示）
export type UserProfileGroupItem = {
  groupId: string;
  name: string;
  memberCount: number;
};

export type UserProfileAgentUsageItem = {
  appKey: string;
  usageCount: number;
};

export type UserProfileDefectStats = {
  /** 收到的缺陷数（被指派给我的） */
  receivedCount: number;
  /** 提交的缺陷数（我报告的） */
  submittedCount: number;
};

/** 海鲜市场配置统计项 */
export type UserProfileMarketplaceItem = {
  /** 配置类型: watermark, prompt, refImage */
  configType: 'watermark' | 'prompt' | 'refImage';
  /** 发布数量 */
  publishedCount: number;
  /** 被下载数量 */
  downloadedCount: number;
};

export type UserProfileResponse = {
  userId: string;
  username: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  userType: string;
  botKind?: string | null;
  avatarFileName?: string | null;
  avatarUrl?: string | null;
  createdAt: string;
  lastLoginAt?: string | null;
  lastActiveAt?: string | null;
  isLocked: boolean;
  groups: UserProfileGroupItem[];
  agentUsage: UserProfileAgentUsageItem[];
  /** 生成的图片总数（最近30天） */
  totalImageCount: number;
  /** 生图任务总数（最近30天） */
  totalRunCount: number;
  /** 缺陷统计（最近30天） */
  defectStats?: UserProfileDefectStats | null;
  /** 海鲜市场统计 */
  marketplaceStats?: UserProfileMarketplaceItem[] | null;
};

export type GetUserProfileContract = (userId: string) => Promise<ApiResponse<UserProfileResponse>>;

export type AccountConfirmation = { operationId: string; confirmation: string };
export type BulkDeleteUsersResponse = {
  operationId: string;
  items: { userId: string; result: string }[];
  requestedCount: number;
  deletedCount: number;
};

export type BulkDeleteUsersContract = (userIds: string[], review: AccountConfirmation) => Promise<ApiResponse<BulkDeleteUsersResponse>>;

export type LoginPageUpdate = { page: LoginPageSettings; passwordLoginDisabled: boolean };
export type UpdateLoginPageContract = (input: LoginPageUpdate) => Promise<ApiResponse<LoginPageUpdate>>;

export type MiduoSsoConfig = {
  deployment: string;
  loginPage?: LoginPageSettings | null;
  availableMethods: LoginMethod[];
  enabled: boolean;
  baseUrl: string;
  appCode: string;
  hasAppSecret: boolean;
  redirectUri: string;
  label: string;
  subjectType: 'mobile' | 'wework_userid' | 'employeeNo';
  passwordLoginDisabled: boolean;
  passwordLoginBreakGlassEnabled?: boolean;
};

export type UpdateMiduoSsoConfigInput = Omit<MiduoSsoConfig, 'deployment' | 'loginPage' | 'availableMethods' | 'passwordLoginBreakGlassEnabled'> & {
  appSecret?: string;
};

export type MiduoSsoBindingImportResponse = {
  requestedCount: number;
  importedCount: number;
  failedCount: number;
  importedItems: Array<{ username: string; displayName: string; subjectMasked: string }>;
  failedItems: Array<{ line: string; username?: string | null; code: string; message: string }>;
};

export type GetMiduoSsoConfigContract = () => Promise<ApiResponse<MiduoSsoConfig>>;
export type UpdateMiduoSsoConfigContract = (input: UpdateMiduoSsoConfigInput) => Promise<ApiResponse<MiduoSsoConfig>>;
export type ImportMiduoSsoBindingsContract = (text: string, subjectType?: MiduoSsoConfig['subjectType']) => Promise<ApiResponse<MiduoSsoBindingImportResponse>>;

export type ForceExpireAllResponse = { expiredCount: number };
export type ForceExpireAllContract = () => Promise<ApiResponse<ForceExpireAllResponse>>;
