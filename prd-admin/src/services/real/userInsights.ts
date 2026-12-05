import { apiRequest } from '@/services/real/apiClient';
import { api } from '@/services/api';
import type { ApiResponse } from '@/types/api';

/** 名单里的一个人（用于头像与名字），字段对齐后端 UserInsightsPersonRef */
export type InsightsPersonRef = {
  userId: string;
  username: string;
  displayName: string;
  userType: string;
  botKind?: string | null;
  avatarFileName?: string | null;
  avatarUrl?: string | null;
  createdAt: string;
  lastActiveAt?: string | null;
};

export type InsightsUserCount = { userId: string; count: number };

export type InsightsEvent = {
  id: string;
  createdAt: string;
  actorId: string;
  module: string;
  moduleLabel: string;
  actionLabel: string;
  targetId?: string | null;
  targetTitle?: string | null;
};

export type InsightsFeature = {
  module: string;
  label: string;
  users: number;
  actions: number;
  daily: number[];
  topUsers: InsightsUserCount[];
};

export type UserInsightsOverview = {
  generatedAt: string;
  /** 与各 daily 数组一一对应的日期（北京时间 yyyy-MM-dd），最后一天是今天 */
  dates: string[];
  members: {
    humans: number; bots: number; new30: number; active7: number; idle30: number;
    never: number; noPermission: number; noSso: number; disabled: number; locked: number;
  };
  active: { daily: number[]; today: number; yesterday: number; last7: number; prev7: number };
  llm: {
    dailyCalls: number[]; dailyFailed: number[]; dailyCostUsd: number[];
    last7Calls: number; prev7Calls: number; last7CostUsd: number; prev7CostUsd: number; unpricedCalls: number;
  };
  features: InsightsFeature[];
  topLlmUsers: InsightsUserCount[];
  newcomers: string[];
  idleUsers: string[];
  adminOps: InsightsEvent[];
  people: Record<string, InsightsPersonRef>;
};

export type UserInsightsAccount = {
  userId: string;
  username: string;
  displayName: string;
  role: string;
  status: 'Active' | 'Disabled';
  userType: string;
  botKind?: string | null;
  avatarFileName?: string | null;
  avatarUrl?: string | null;
  createdAt: string;
  lastLoginAt?: string | null;
  lastActiveAt?: string | null;
  isLocked: boolean;
  lockoutRemainingSeconds: number;
  systemRoleKey?: string | null;
  permAllowCount: number;
  permDenyCount: number;
  miduoSsoSubjectMasked?: string | null;
  miduoSsoBoundAt?: string | null;
  mustResetPassword: boolean;
};

export type UserInsightsPerson = {
  user: UserInsightsAccount;
  dates: string[];
  activeDays: number;
  llm: {
    calls: number; failed: number; inputTokens: number; outputTokens: number; costUsd: number; unpricedCalls: number;
    dailyCalls: number[]; dailyFailed: number[];
    byCaller: Array<{ name: string; count: number }>;
    recent: Array<{ id: string; startedAt: string; caller: string; model: string; durationMs?: number | null; status: string }>;
  };
  features: Array<{ module: string; label: string; count: number }>;
  imageRuns: number;
  images: number;
  defectsSubmitted: number;
  defectsReceived: number;
  groups: Array<{ groupId: string; name: string; memberCount: number }>;
  events: InsightsEvent[];
  people: Record<string, InsightsPersonRef>;
};

export type UserInsightsFeed = {
  items: InsightsEvent[];
  hasMore: boolean;
  modules: Array<{ key: string; label: string }>;
  people: Record<string, InsightsPersonRef>;
};

export function getUserInsightsOverviewReal(): Promise<ApiResponse<UserInsightsOverview>> {
  return apiRequest<UserInsightsOverview>(api.users.insightsOverview());
}

export function getUserInsightsPersonReal(userId: string): Promise<ApiResponse<UserInsightsPerson>> {
  return apiRequest<UserInsightsPerson>(api.users.insightsPerson(userId));
}

export function getUserInsightsFeedReal(params: { module?: string; before?: string; limit?: number }): Promise<ApiResponse<UserInsightsFeed>> {
  const q = new URLSearchParams();
  if (params.module) q.set('module', params.module);
  if (params.before) q.set('before', params.before);
  q.set('limit', String(params.limit ?? 40));
  return apiRequest<UserInsightsFeed>(`${api.users.insightsFeed()}?${q.toString()}`);
}
