import { apiRequest } from '@/services/real/apiClient';
import { api } from '@/services/api';

/**
 * 共用 GitHub 连接中心的前端服务层。
 *
 * 后端 /api/github/* 只要求登录态 —— 任何用户都能连自己的 GitHub 账号，
 * token 加密存在他自己名下，能看到哪些仓库由 GitHub 决定，本系统不代管。
 */

/**
 * 连接**当下**还能不能用。
 * connected 只说明库里存过记录；用户在 GitHub 那边撤销授权后它仍是 true。
 * unknown 是「没问出结论」（网络抖动等），不得当成已失效——那会把正常连接误判掉。
 */
export type GitHubConnectionUsability = 'usable' | 'revoked' | 'unknown';

export interface GitHubAuthStatus {
  connected: boolean;
  /** 未连接时为 null；已连接时是后端真打一次 GitHub 得到的三态 */
  usable?: GitHubConnectionUsability | null;
  /** 管理员是否配置了 OAuth App；false 时前端要直说"管理员没配"，不要让用户空点 */
  oauthConfigured: boolean;
  login?: string | null;
  avatarUrl?: string | null;
  scopes?: string | null;
  connectedAt?: string | null;
  lastUsedAt?: string | null;
}

export interface GitHubDeviceFlowStart {
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string | null;
  intervalSeconds: number;
  expiresInSeconds: number;
  flowToken: string;
}

export type GitHubDeviceFlowPollStatus = 'pending' | 'slow_down' | 'expired' | 'denied' | 'done';

export interface GitHubRepository {
  id: number;
  fullName: string;
  owner: string;
  repo: string;
  description?: string | null;
  isPrivate: boolean;
  defaultBranch?: string | null;
  htmlUrl?: string | null;
  updatedAt?: string | null;
  ownerAvatarUrl?: string | null;
}

export interface GitHubBranch {
  name: string;
  protected: boolean;
}

export interface GitHubDirectoryNode {
  /** 仓库内路径；空串表示仓库根目录 */
  path: string;
  name: string;
  parentPath: string | null;
  depth: number;
  /** 直属该目录的 Markdown 文件数（同步是单层的，不含子目录） */
  markdownCount: number;
  fileCount: number;
  /** 是否默认预勾选（doc / docs 目录及其含 Markdown 的子目录） */
  recommended: boolean;
}

export interface GitHubDirectoryScan {
  owner: string;
  repo: string;
  branch: string;
  truncated: boolean;
  totalDirectories: number;
  directories: GitHubDirectoryNode[];
  recommendedPaths: string[];
}

export function getGitHubAuthStatus() {
  return apiRequest<GitHubAuthStatus>(api.github.auth.status(), { method: 'GET' });
}

export function startGitHubDeviceFlow() {
  return apiRequest<GitHubDeviceFlowStart>(api.github.auth.deviceStart(), { method: 'POST' });
}

export function pollGitHubDeviceFlow(flowToken: string) {
  return apiRequest<{ status: GitHubDeviceFlowPollStatus; login?: string; avatarUrl?: string }>(
    api.github.auth.devicePoll(),
    { method: 'POST', body: { flowToken } },
  );
}

/**
 * 断开并删除当前用户存着的 GitHub 连接（token 密文一并删掉），并请后端去 GitHub 撤销授权。
 *
 * revoked=false 表示**本地删了、GitHub 那边没撤掉**，此时 revokeHint 里是给用户的下一步；
 * 界面必须把它说出来，不能因为「本地删成功了」就报一个干净的成功（形状 10：静默降级）。
 */
/**
 * 本地这一侧发生了什么。三态而不是布尔：「没删成」有两种完全相反的来路——
 * 本来就没有，或你在别处刚连上、后端给你留着了——界面要据此说两句相反的话。
 */
export type GitHubDisconnectOutcome = 'removed' | 'nothing-to-remove' | 'replaced-meanwhile';

export function disconnectGitHub() {
  return apiRequest<{
    outcome: GitHubDisconnectOutcome;
    revoked: boolean;
    revokeHint?: string | null;
  }>(api.github.auth.disconnect(), { method: 'DELETE' });
}

export function listGitHubRepositories(query?: string, page = 1, pageSize = 30) {
  return apiRequest<{ items: GitHubRepository[]; page: number; pageSize: number; hasMore: boolean }>(
    api.github.repositories(query, page, pageSize),
    { method: 'GET' },
  );
}

export function listGitHubBranches(owner: string, repo: string) {
  return apiRequest<{ owner: string; repo: string; items: GitHubBranch[] }>(
    api.github.branches(owner, repo),
    { method: 'GET' },
  );
}

export interface GitHubDocumentNode {
  path: string;
  name: string;
  type: 'file' | 'dir';
  size?: number | null;
  sha?: string | null;
}

export function listGitHubDocuments(owner: string, repo: string, branch: string, path: string, signal?: AbortSignal) {
  return apiRequest<{ items: GitHubDocumentNode[] }>(
    api.github.tree(owner, repo, path, branch) + '&documentsOnly=true', { method: 'GET', signal },
  );
}

/** 扫描整个仓库的目录，返回可勾选清单 + 默认预勾选路径（所有 doc / docs 目录，递归） */
export function scanGitHubDocDirectories(owner: string, repo: string, branch?: string) {
  return apiRequest<GitHubDirectoryScan>(
    api.github.docDirectories(owner, repo, branch),
    { method: 'GET' },
  );
}
