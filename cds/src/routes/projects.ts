import { githubExpressConflict, githubExpressLocked, validExpressDefaults } from '../services/github-express-policy.js';
import {assertConfigOnlyInfraStorage} from '../services/fresh-catalog-storage-plan.js';
import { processNetworkTeardowns, branchTeardownNetworkNames } from '../services/network-teardown.js';
import { DOCKER_LOG_LIMIT_FLAGS } from '../services/docker-log-policy.js';
import { addressWriteLocked } from '../services/preview-address-settings.js';
import { bootstrapRepository, MAX_PROJECT_NAME_LENGTH } from '../services/bootstrap-target.js';
/**
 * Projects API router.
 *
 * P1 (initial shell) served a single hard-coded "default" project.
 *
 * P4 Part 1 taught the router to read StateService.getProjects() and
 * rely on the migration that auto-creates a "legacy default" project.
 *
 * P4 Part 2 (this commit) wires up real creation and deletion:
 *   - POST /api/projects   → validates input, generates id + slug,
 *                            creates a dedicated docker network
 *                            (`cds-proj-<id>`), persists via
 *                            StateService.addProject(). Rolls the
 *                            network back if the save fails.
 *   - DELETE /api/projects/:id → refuses the legacy project, removes
 *                            the docker network, then removes the
 *                            state entry via StateService.removeProject().
 *
 * P4 Part 3 will thread projectId into Branch/BuildProfile/InfraService/
 * RoutingRule so that project-scoped listings and deletes cascade
 * correctly.
 *
 * See doc/design.cds.multi-project.md,
 * doc/plan.cds.multi-project-phases.md P4.
 */

import express, { Router } from 'express';
import { normalizeProjectProfileDependencies } from '../services/project-profile-dependencies.js';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { StorageProvisionService } from '../services/storage-provision.js';
import { infraStoragePlan,stableStorageVolumeName } from '../services/deployment-storage-plan.js';
import { StateService } from '../services/state.js';
import { cdsEventsBus } from '../services/cds-events-bus.js';
import { waitForFlushWithTimeout, type BoundedFlushResult } from '../services/bounded-flush.js';
import { hasActiveGrant } from '../services/identity.js';
import { trustedClusterIdentity } from '../services/cluster-identity-context.js';
import { detectStack, detectModules, detectDatabaseInitialization, type StackDetection } from '../services/stack-detector.js';
import { buildCacheMounts } from '../services/cache-catalog.js';
import { processTeardownTombstones, computeCdsInstanceId } from '../services/orphan-container-reaper.js';
import { dropReplicaDb } from '../services/replica-db-clone.js';
import { retainedDedicatedContainers } from '../services/db-ledger.js';
import { discoverComposeFiles, parseCdsCompose } from '../services/compose-parser.js';
import { deriveEnvMetaForVars } from '../services/env-classifier.js';
import { planImportedEnvSeedWrites } from '../services/config-authority.js';
import { ProjectFilesService, ProjectFileError, type ProjectFilePayload } from '../services/project-files.js';
import { repoNameFromGitRef, projectReservedIdentifiers, projectResourceNamespace } from '../services/preview-slug.js';
import { buildPreviewUrlForProject } from '../services/comment-template.js';
import { occupiedHostOwners, projectBranchPublishedHosts, projectBranchPublishedServiceHosts } from '../services/preview-entrypoints.js';
import { projectIdentityActorFromRequest, projectIdentityResponse, projectIdentityVersion, publicIdentityRecord } from '../services/project-identity-history.js';
import { isSafeGitRef } from '../services/github-webhook-dispatcher.js';
import { resolveProjectScope } from '../services/project-scope.js';
import { isMachineCaller } from '../services/machine-caller.js';
import { legacySkillPreflight } from '../services/cdscli-version.js';
import {
  buildPrebuiltGateRejection,
  findNonPrebuiltDefaultModes,
  isAgentGatedRequest,
  isAgentPrebuiltOnly,
} from '../services/agent-prebuilt-gate.js';
import { summarizeRepoSharing, type RepoSharingSummary } from '../services/repo-sharing.js';
import { inferProjectScope, inferProfileScope, declaredScopeSources } from '../services/build-scope-inference.js';
import { resolveActorFromRequest } from '../services/actor-resolver.js';
import { normalizeBranchGroups } from '../services/branch-groups.js';
import { getLatestResourceUsage, type ProjectResourceUsage } from '../services/resource-usage-sampler.js';
import { applyDefaultDeployModesToBranch, assertValidDefaultDeployModes, InvalidDefaultDeployModeError } from '../services/deploy-runtime.js';
import { ensureDockerNetworkWithReclaim } from '../services/docker-network-reclaim.js';
import { mergeGitAuthEnv, resolveGitAuthEnv } from '../services/git-auth-env.js';
import type { GitHubAppClient } from '../services/github-app-client.js';
import {
  getInfraCatalogEntry,
  infraCatalogIds,
  instanceConnectionEnv,
  recommendedVolumePathsFromCatalog,
  sanitizeDbName,
  type InfraPresetDefinition,
} from '../services/infra-catalog.js';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import * as nodeOs from 'node:os';
import { spawn } from 'node:child_process';
import type { IShellExecutor, Project, BranchEntry, ProjectAgentProfile, CdsConfig, AgentKey, AgentKeyAccess, BuildProfile, InfraService } from '../types.js';
import { isAgentKeyExpiryDays, isLegacyProjectAgentKey, type ProjectAgentKeyIssuer, type ProjectAgentKeyPermissions } from '../shared/project-agent-key.js';
import { combinedOutput } from '../types.js';
import { workloadCgroupFlags } from '../services/workload-cgroup.js';
import { isAuthenticatedHuman, isHumanSystemOwner, verifiedHumanAccountId, type HumanAuthContext } from '../services/human-auth.js';
import { buildAgentKeyCatalog, deriveAgentKeySource, parseRequestedKeyExpiry } from '../services/agent-key-catalog.js';
import { canHumanAccessProject, isScopedHuman, supportsHumanProjectGrant } from '../services/human-project-access.js';
import { projectIcon } from '../services/project-icon.js';
import { dtsCredentialAllowed } from '../services/dts-access.js';
import type { AgentActivityStore } from '../services/agent-activity-store.js';

type OnboardingRuntime = NonNullable<Project['onboardingRuntime']>;
type OnboardingService = NonNullable<Project['onboardingServices']>[number];

const ONBOARDING_RUNTIMES = new Set<OnboardingRuntime>([
  'auto',
  'node',
  'python',
  'dotnet',
  'java',
  'go',
  'rust',
  'php',
  'static',
  'dockerfile',
  'custom',
]);
// Valid preset IDs derive from the infra-catalog SSOT (services/infra-catalog.ts).
const INFRA_PRESETS = new Set(infraCatalogIds());

function requestUserId(req: unknown): string | undefined {
  const value = (req as { cdsUser?: { id?: unknown } }).cdsUser?.id;
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export interface ProjectsRouterDeps {
  registryCredentials?: { clear(projectId: string): boolean };
  workspaceDemoProject?: () => string | undefined;
  stateService: StateService;
  /** Shell for docker network create/inspect/rm. Injectable for tests. */
  shell: IShellExecutor;
  /** Root CDS config — unused in Part 2 but reserved for Part 3 when we derive per-project paths. */
  config?: CdsConfig;
  /** GitHub App client for project-scoped installation tokens during private-repo clone. */
  githubApp?: GitHubAppClient | null;
  agentActivity?: Pick<AgentActivityStore, 'recent'>;
  /** Kept for backward compat with P1 callers; ignored. */
  legacyProjectName?: string;
}

/**
 * Stable identifier of the migration-created legacy project. Exported
 * so tests can assert on it and the frontend can special-case it for
 * labelling and to hide the delete button.
 */
export const LEGACY_PROJECT_ID = 'default';

/**
 * Maximum length of `Project.name` we accept on POST. Long names would
 * overflow the UI card and the docker network name derivation.
 */
const MAX_NAME_LENGTH = MAX_PROJECT_NAME_LENGTH;

/**
 * Regex for acceptable slugs. Matches kebab/alphanumeric and forbids
 * leading/trailing dashes. Kept permissive enough that the user can
 * pass their own slug, strict enough to be URL- and docker-safe.
 */
const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$|^[a-z0-9]$/;

/**
 * Derive a URL-friendly slug from a free-form project name. Same
 * algorithm as CdsConfig.repoRoot → projectSlug in StateService so
 * legacy and newly-created projects use a consistent slug style.
 */
function slugifyName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50) || 'project';
}

/**
 * Generate a short, stable-across-restarts-until-deletion project id.
 * We use a 12-char hex (6 random bytes) — collision-free enough for a
 * single-node CDS with at most a few dozen projects, and short enough
 * to embed into the docker network name without wrapping.
 */
function generateProjectId(): string {
  return randomBytes(6).toString('hex');
}

/** Derive the dedicated docker network name for a project. */
function dockerNetworkFor(projectId: string): string {
  return `cds-proj-${projectId}`;
}

/**
 * P4 Part 18 (Phase E audit fix #9): strip userinfo (user:password@)
 * from a git URL before storing or echoing it. This prevents the
 * common footgun where a user pastes
 *   https://token:x-oauth-basic@github.com/foo/bar.git
 * and we persist the token to state.json in plain text.
 *
 * We keep http/https/ssh/file URLs parseable via the standard URL
 * class, and fall back to a regex for the SSH shorthand
 * (git@github.com:foo/bar.git) which the URL class doesn't parse.
 */
export function _redactUrlUserInfo(raw: string): string {
  if (!raw) return raw;
  try {
    const u = new URL(raw);
    if (u.username || u.password) {
      u.username = '';
      u.password = '';
    }
    return u.toString();
  } catch {
    // Not a URL the standard parser understands — keep it as-is.
    // SSH shorthand (git@host:path) has no userinfo concept, it's
    // just the user the remote expects. No redaction needed.
    return raw;
  }
}

/**
 * P4 Part 18 (Phase E audit fix #1): rewrite a public github.com
 * HTTPS URL to include the Device Flow access token so private repos
 * clone successfully.
 *
 * Rules:
 *   - URL must be https://github.com/... (any other host is left alone)
 *   - URL must not already carry userinfo (we don't override explicit
 *     credentials because the user might be intentionally testing)
 *   - token must be non-empty
 * Returns the original URL when any rule fails.
 *
 * The token is only used in the ephemeral shell argument — NEVER
 * persisted to state.json (which stores the original `gitRepoUrl`).
 */
export function _injectGithubTokenIfPossible(raw: string, token: string | undefined): string {
  if (!token) return raw;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw;
  }
  if (u.protocol !== 'https:') return raw;
  if (u.hostname !== 'github.com' && !u.hostname.endsWith('.github.com')) return raw;
  if (u.username || u.password) return raw;
  // GitHub recommends `x-access-token` as the username for Device-Flow
  // tokens on HTTPS clones. See
  // https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens
  u.username = 'x-access-token';
  u.password = token;
  return u.toString();
}

/**
 * Does the given URL look like an HTTPS github.com clone URL?
 * Used by the UF-01 preflight check in the clone route.
 */
export function _isGithubHttpsUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  return u.hostname === 'github.com' || u.hostname.endsWith('.github.com');
}

/**
 * Extract "owner/repo" from common GitHub clone URL formats.
 *
 * This lets project creation auto-bind the repo for webhook routing
 * when the user picked or pasted a GitHub URL. Installation id can be
 * filled later from the incoming webhook payload; routing only needs
 * repository.full_name.
 */
export function _githubFullNameFromCloneUrl(raw: string): string | undefined {
  if (!raw) return undefined;
  const clean = _redactUrlUserInfo(raw.trim());
  let ownerRepo = '';
  try {
    const u = new URL(clean);
    if (u.hostname !== 'github.com' && !u.hostname.endsWith('.github.com')) return undefined;
    ownerRepo = u.pathname.replace(/^\/+/, '').replace(/\.git$/i, '');
  } catch {
    const m = clean.match(/^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/i);
    if (m) ownerRepo = m[1];
  }
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(ownerRepo)) return undefined;
  return ownerRepo;
}

/**
 * Translate a raw git clone stderr blob into a Chinese actionable
 * message when it matches known "no credentials available" patterns.
 * Returns the original message on no-match. Used by the UF-01 fix in
 * the clone route so users hitting a private-repo clone without a
 * Device Flow token see a clear "please sign in first" instead of
 * the bare english "could not read Username" error.
 */
export function _mapGitCloneError(rawMsg: string, isGithubUrl: boolean, hasDeviceToken: boolean): string {
  const msg = rawMsg || '';
  const looksLikeAuthProblem =
    /could not read Username/i.test(msg) ||
    /terminal prompts disabled/i.test(msg) ||
    /Authentication failed/i.test(msg) ||
    /remote: Repository not found/i.test(msg);
  if (!looksLikeAuthProblem) return msg;
  if (isGithubUrl && !hasDeviceToken) {
    return (
      '无法访问该 GitHub 仓库:未登录 GitHub。\n' +
      '请点击 Settings → GitHub 完成 Device Flow 登录,或在创建对话框内点击"使用 GitHub 登录",然后重试克隆。\n\n' +
      '原始 git 错误:\n' + msg
    );
  }
  if (isGithubUrl && hasDeviceToken) {
    return (
      '已登录 GitHub 但仍无法访问该仓库。可能原因:\n' +
      '- 当前 token 的 scope 不包含该仓库(请确认授权时勾选了 repo)\n' +
      '- 该仓库属于未授权给 GitHub App 的组织\n' +
      '- token 已过期或被撤销(请在 Settings → GitHub 重新登录)\n\n' +
      '原始 git 错误:\n' + msg
    );
  }
  return msg;
}

/**
 * Format a plaintext Agent Key preview for display.
 * Returns `cdsp_<slug>_<first12>…<last4>` so the UI can show "this is the
 * one" without exposing the full secret. Only called at sign time when we
 * still have the plaintext in hand.
 */
function formatKeyPreview(plaintext: string): string {
  const lastUnderscore = plaintext.lastIndexOf('_');
  if (lastUnderscore < 0) return plaintext;
  const prefix = plaintext.slice(0, lastUnderscore + 1);
  const suffix = plaintext.slice(lastUnderscore + 1);
  if (suffix.length <= 16) return plaintext;
  return prefix + suffix.slice(0, 12) + '…' + suffix.slice(-4);
}

const bootstrapCreations = new WeakMap<StateService, Set<string>>();

/**
 * Mint a project-scoped `cdsp_` Agent Key and persist it under the project.
 * Plaintext layout: `cdsp_<slugHead12>_<base64url 32 bytes>`. Only the
 * sha256 is stored; the plaintext is returned once for the caller to relay.
 * Shared by POST /projects/:id/agent-keys and the create-project flow that
 * returns a scoped key to a create-only caller.
 */
function mintProjectAgentKey(
  stateService: StateService,
  project: Project,
  label: string,
  issuer: ProjectAgentKeyIssuer,
  createdBy?: string,
  { issuedByAccountId = null, issuedVia, issuedByGlobalKeyId, requesterAgentName, ...permissions }: ProjectAgentKeyPermissions
    & Pick<AgentKey, 'issuedByAccountId' | 'issuedVia' | 'issuedByGlobalKeyId' | 'requesterAgentName'> = {},
  expiresAt?: string,
): { keyId: string; plaintext: string; preview: string; expiresAt?: string } {
  const slugHead = project.slug.slice(0, 12).toLowerCase();
  const suffix = randomBytes(32).toString('base64url');
  const plaintext = `cdsp_${slugHead}_${suffix}`;
  const hash = createHash('sha256').update(plaintext).digest('hex');
  const keyId = randomBytes(4).toString('hex');
  const entry: AgentKey = {
    id: keyId,
    label,
    hash,
    scope: 'rw',
    ...(isLegacyProjectAgentKey(permissions) ? { projectAccess: 'rw' } : permissions),
    ...(expiresAt ? { expiresAt, expiryMode: 'fixed' } : {}),
    issuedByAccountId,
    createdAt: new Date().toISOString(),
    issuer,
    ...(issuedVia ? { issuedVia } : {}),
    ...(issuedByGlobalKeyId ? { issuedByGlobalKeyId } : {}),
    ...(requesterAgentName ? { requesterAgentName } : {}),
    createdBy: createdBy || undefined,
  };
  stateService.addAgentKey(project.id, entry);
  return { keyId, plaintext, preview: formatKeyPreview(plaintext), expiresAt };
}

function designApprovalReceipt(state: StateService, projectId: string, key: AgentKey) {
  if (key.designAccess !== 'publish' || !key.designAccessRequestId) return undefined;
  const approval = state.getAccessRequest(key.designAccessRequestId);
  if (!approval || (approval.kind ?? 'project') !== 'project' || approval.status !== 'approved'
    || approval.projectId !== projectId || approval.designAccess !== key.designAccess || approval.issuedKeyId !== key.id) {
    return undefined;
  }
  const { id, decidedAt, deliveredAt, issuedKeyPlaintext } = approval;
  if (!deliveredAt && !issuedKeyPlaintext) return undefined;
  return {
    requestId: id,
    approvedAt: decidedAt,
    deliveryStatus: deliveredAt ? 'delivered' : 'awaiting-collection',
    deliveredAt,
    usable: dtsCredentialAllowed(state, { kind: 'project-key', id: key.id }, projectId, 'design'),
  };
}

/**
 * 直接签发接口的签发人与通道。两样都认不出（实例关闭了登录）时不写通道，
 * 列表如实显示「来源未记录」：关闭登录的实例里真人在页面签发也没有会话。
 */
function agentKeySigner(req: import('express').Request): { issuer: ProjectAgentKeyIssuer; issuedVia?: AgentKey['issuedVia']; createdBy?: string } {
  const actor = req as typeof req & HumanAuthContext & {
    cdsProjectKey?: unknown; cdsAccess?: unknown; cdsPrincipal?: unknown; _aiSession?: unknown; cdsLegacyMachineAuth?: true;
  };
  const machine = actor.cdsProjectKey || actor.cdsAccess || actor.cdsPrincipal || actor._aiSession || actor.cdsLegacyMachineAuth;
  const account = !machine && isAuthenticatedHuman(req) ? actor.cdsUser : undefined;
  return {
    issuer: machine ? 'agent' : account ? 'user' : 'unknown',
    ...(machine ? { issuedVia: 'machine-api' as const } : account ? { issuedVia: 'console' as const } : {}),
    createdBy: account?.githubLogin || account?.login || account?.username,
  };
}

function newestAgentKeys<T extends { createdAt: string }>(entries: T[]): T[] {
  return [...entries].reverse().sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
}

/** 有效期两种写法二选一：expiresInDays（接口与脚本用的固定档位）、expiresAt（页面选的具体时间）。都不给 = 永久。 */
function agentKeyExpiry(body: { expiresInDays?: unknown; expiresAt?: unknown }, now: Date): { expiresAt?: string } | { error: string } {
  if (body.expiresInDays != null && body.expiresAt != null) return { error: '固定天数和失效时间请只选一种。' };
  if (body.expiresInDays != null) {
    return isAgentKeyExpiryDays(body.expiresInDays)
      ? { expiresAt: new Date(now.getTime() + body.expiresInDays * 86_400_000).toISOString() }
      : { error: '请选择永久、1 天、7 天、30 天或 90 天。' };
  }
  const requested = parseRequestedKeyExpiry(body.expiresAt, now.getTime());
  return typeof requested === 'object' ? requested : { expiresAt: requested };
}

/**
 * Minimal helper that enforces a project-key request can only touch its
 * own project. Returns null when access is allowed (or when the request
 * isn't using a project key at all), or a `{ status, body }` object for
 * the caller to `res.status(x).json(y)` on mismatch.
 *
 * This is NOT a middleware — we inline-call it at the top of the 5-6
 * write-heavy routes we care about. Read-only GETs don't need it.
 */
export function assertProjectAccess(
  req: {
    cdsProjectKey?: { projectId: string; keyId: string };
    cdsAccess?: { keyId: string; access: AgentKeyAccess };
  },
  targetProjectId: string | undefined,
): null | { status: number; body: Record<string, unknown> } {
  const projectKey = req.cdsProjectKey;
  // (1) 单项目 cdsp_ key —— 只能操作绑定的那个项目。
  if (projectKey) {
    if (!targetProjectId) return null; // no target to check against
    if (projectKey.projectId === targetProjectId) return null;
    return {
      status: 403,
      body: {
        error: 'project_mismatch',
        expected: projectKey.projectId,
        got: targetProjectId,
        message:
          '这把 key 只能操作 ' + projectKey.projectId + ' 项目，请让用户在目标项目页重新「授权 Agent」',
      },
    };
  }
  // (2) cdsg_ 全局 key 带作用域 —— 按 access.projects 放行。
  //   'all' → 放行所有;list → 仅列表内;[] → 不能碰任何现有项目(create-only)。
  //   存量 key 解析为 'all'(见 state.ts),故老部署零回归。
  const access = req.cdsAccess?.access;
  if (access) {
    if (!targetProjectId) return null; // 无具体项目目标,不在此拦
    if (access.projects === 'all') return null;
    if (Array.isArray(access.projects) && access.projects.includes(targetProjectId)) return null;
    return {
      status: 403,
      body: {
        error: 'project_out_of_scope',
        got: targetProjectId,
        message:
          '这把全局 Key 的授权范围不含项目 ' + targetProjectId +
          '。请在「签发全局 Key」面板勾选该项目或「操作所有现有项目」，或改用该项目的项目级 Key。',
      },
    };
  }
  // (3) bootstrap 静态 key / cookie auth —— 无作用域限制。
  return null;
}

/**
 * 拒绝任何机器 Agent Key（项目级 cdsp_ 或全局 cdsg_，无论作用域）调用密钥管理类
 * 端点（签发/吊销全局 key）。只有人类 cookie 登录或 bootstrap 静态 AI_ACCESS_KEY
 * 可以 —— 静态 key 不在 globalAgentKeys 里、不会被 stamp cdsProjectKey/cdsAccess，
 * 故对它返回 null(放行)。防止 create-only 全局 key 给自己升级成全权 key。
 */
export function assertNotMachineAgentKey(
  req: { cdsProjectKey?: unknown; cdsAccess?: unknown },
): null | { status: number; body: Record<string, unknown> } {
  if (!req.cdsProjectKey && !req.cdsAccess) return null;
  return {
    status: 403,
    body: {
      error: 'agent_key_cannot_mint_global',
      message:
        'Agent Key（项目级或全局级）无权签发/吊销全局通行证。请在浏览器登录 CDS，或使用 bootstrap AI_ACCESS_KEY 操作。',
    },
  };
}

/**
 * 无项目语境的管理员操作门卫（Codex P1，2026-07-09）。用于像 detect-runtime /
 * validate-runtime 这种「借服务器级 GitHub 凭据克隆任意仓库」的探针端点:它们没有
 * `:id` 目标项目,原来只挡 cdsProjectKey,但 create-only / 指定项目的 cdsg_ key 被
 * stamp 的是 cdsAccess → 仍能借服务器凭据读任意私有仓库。放行条件收敛为「真正的
 * 管理员」:人类 cookie / bootstrap 静态 key（无 stamp）或全权 'all' cdsg_ key。
 * 任何带作用域的机器 key（cdsp_ 或 projects!=='all' 的 cdsg_）一律 403。
 */
import { assertUnscopedAdmin } from '../services/unscoped-admin-guard.js';

export { assertUnscopedAdmin };

/**
 * 跨项目「清扫型」路由的作用域门卫（Codex P1，2026-07-09）。用于那些「不带 ?project=
 * 就遍历所有项目做副作用」的端点(如 branches 的 cleanup-stopped / cleanup-damaged-
 * containers)。原来只在 cdsProjectKey 存在时才锁项目,create-only / 指定项目的 cdsg_
 * key(cdsAccess)会跳过校验 → 跨项目批量删。
 *
 * 返回 { projectFilter, mismatch }:
 * - 人类 cookie / bootstrap / 全权 'all' cdsg_ → 原样返回 filter(可为 undefined = 清扫
 *   全部),放行。
 * - 单项目 cdsp_ → filter 缺省锁到自身项目,再 assertProjectAccess。
 * - 带作用域 cdsg_(projects 列表 / [])→ 必须显式带一个授权范围内的 ?project=,否则
 *   403(禁止清扫全部);带了就 assertProjectAccess 校验。
 */
export function assertScopedSweep(
  req: {
    cdsProjectKey?: { projectId: string; keyId: string };
    cdsAccess?: { keyId: string; access: AgentKeyAccess };
  },
  projectFilter: string | null | undefined,
): { projectFilter?: string; mismatch?: { status: number; body: Record<string, unknown> } } {
  const projectKey = req.cdsProjectKey;
  const access = req.cdsAccess?.access;
  // 全权 / 人类 / bootstrap —— 无限制。
  if (!projectKey && (!access || access.projects === 'all')) {
    return { projectFilter: projectFilter ?? undefined };
  }
  // 带作用域的机器 key:必须锁定到唯一一个授权范围内的项目。
  let filter: string | undefined = projectFilter ?? undefined;
  if (!filter) {
    if (projectKey) {
      filter = projectKey.projectId; // cdsp_ 缺省锁到自身项目
    } else {
      return {
        mismatch: {
          status: 403,
          body: {
            error: 'scoped_key_requires_project_filter',
            message: '带作用域的全局 Key 不能跨项目批量操作，请带上 ?project=<projectId>（且需在授权范围内）。',
          },
        },
      };
    }
  }
  const m = assertProjectAccess(req, filter);
  if (m) return { mismatch: m };
  return { projectFilter: filter };
}

/**
 * Roll-up runtime stats rendered on the project list card so the user
 * can tell at a glance whether a project is alive without clicking in.
 *
 * - branchCount: total branches in the project (including cold / error)
 * - runningBranchCount: branches with at least one running service
 * - runningServiceCount: sum of services in `running` state across branches
 * - lastDeployedAt: max(lastDeployAt) across branches. Do not use
 *   lastAccessedAt here: it is a deploy-attempt/LRU clock and can move
 *   without a successful deploy. null when no branch has a success stamp.
 *   Cached values from state.json — not a live docker check.
 */
interface ProjectStats {
  branchCount: number;
  runningBranchCount: number;
  appServiceCount: number;
  runningServiceCount: number;
  appServices: Array<{
    id: string;
    name?: string;
    branch: string;
    status?: string;
    runningCount?: number;
    dockerImage?: string;
    command?: string;
    workDir?: string;
    containerPort?: number;
  }>;
  infraServiceCount: number;
  runningInfraServiceCount: number;
  infraServices: Array<{
    id: string;
    name?: string;
    status?: string;
    dockerImage?: string;
  }>;
  lastDeployedAt: string | null;
}

const EMPTY_STATS: ProjectStats = {
  branchCount: 0,
  runningBranchCount: 0,
  appServiceCount: 0,
  runningServiceCount: 0,
  appServices: [],
  infraServiceCount: 0,
  runningInfraServiceCount: 0,
  infraServices: [],
  lastDeployedAt: null,
};

/** 同仓兄弟项目：界面要能点进去，所以带上 id 和名字。 */
interface RepoSiblingRef {
  id: string;
  name: string;
  /** 该项目声明的构建范围并集；空 = 未声明 = 每次推送都重建它 */
  scope: string[];
}

interface ProjectSummary extends Project, ProjectStats {
  githubExpressLocked?: boolean;
  identityVersion: string;
  iconData?: string;
  /** 2026-06-23：项目级实时资源占用（CPU/内存/构建频次），由采样器周期写入。 */
  resourceUsage?: ProjectResourceUsage | null;
  /**
   * 2026-09-02：这个仓库还喂着哪些别的项目。
   *
   * 只在同仓项目 >= 2 时出现 —— 单项目仓库不该看见任何多项目字样，否则等于
   * 给所有人凭空加一个要理解的概念。只发给浏览器会话：机器凭据可能只被授权
   * 了本项目，不该顺带认识仓库里的别的项目。
   */
  repoSharing?: (RepoSharingSummary & {
    siblings: RepoSiblingRef[];
    /**
     * 本项目还没声明范围时，系统看出来的建议。有它，界面就不必让用户从空白开始
     * ——直接说「看起来只关心 cds/**」并给一个采纳按钮。推断只做建议不自动生效，
     * 理由见 build-scope-inference.ts 顶部。
     */
    scopeSuggestion?: { scope: string[]; why: string } | null;
  }) | null;
}

function toSummary(project: Project, stats: ProjectStats, usage?: ProjectResourceUsage | null): ProjectSummary {
  // 分组只走专门的 /branch-groups 接口：项目列表被许多不相干的选择器、页面拉取，带上整份规则与钉入
  // 会让多项目列表膨胀到几 MB（Codex P2，PR #1647）。
  const { branchGroups: _branchGroups, ...rest } = projectIdentityResponse(project);
  return { ...rest, ...stats, ...(githubExpressLocked(project) ? {githubExpressLocked: true} : {}), resourceUsage: usage ?? null };
}

/** 项目卡片只取展示字段，避免每次刷新都复制并序列化环境历史、密钥和 Compose 配置。 */
function toCardSummary(project: Project, stats: ProjectStats, usage?: ProjectResourceUsage | null, branches?: BranchEntry[]): ProjectSummary {
  const {
    id, slug, name, aliasName, description, kind, legacyFlag, createdAt, updatedAt, mirror,
    githubRepoFullName, gitRepoUrl, gitDefaultBranch, cloneStatus, cloneError, autoDetectOnClone,
    paused, pausedAt, pauseReason,
  } = project;
  return {
    id, slug, name, aliasName, description, kind, legacyFlag, createdAt, updatedAt,
    mirror: mirror ? { source: mirror.source, capturedAt: mirror.capturedAt } : undefined,
    githubRepoFullName, gitRepoUrl: gitRepoUrl ? _redactUrlUserInfo(gitRepoUrl) : undefined,
    gitDefaultBranch, cloneStatus, cloneError, autoDetectOnClone, paused, pausedAt, pauseReason,
    iconData: projectIcon(project, false, branches), identityVersion: projectIdentityVersion(project), ...stats, resourceUsage: usage ?? null,
  };
}

function projectActivityOrder(
  a: Pick<ProjectSummary, 'legacyFlag' | 'runningServiceCount' | 'lastDeployedAt'>,
  b: Pick<ProjectSummary, 'legacyFlag' | 'runningServiceCount' | 'lastDeployedAt'>,
): number {
  return Number(Boolean(b.legacyFlag)) - Number(Boolean(a.legacyFlag))
    || b.runningServiceCount - a.runningServiceCount
    || (b.lastDeployedAt || '').localeCompare(a.lastDeployedAt || '');
}

/** 把最近一次资源采样快照转成 projectId → usage 的查找表（无快照时空表）。 */
function resourceUsageLookup(): Map<string, ProjectResourceUsage> {
  const snapshot = getLatestResourceUsage();
  return new Map((snapshot?.projects || []).map((p) => [p.projectId, p]));
}

async function resolveRemoteDefaultBranch(shell: IShellExecutor, repoPath: string): Promise<string | null> {
  const headResult = await shell.exec(
    'git symbolic-ref --short refs/remotes/origin/HEAD',
    { cwd: repoPath, timeout: 5_000 },
  );
  if (headResult.exitCode !== 0) return null;
  return headResult.stdout.trim().replace(/^origin\//, '') || null;
}

/**
 * SECURITY P1 (2026-05-09): mask plaintext values in `customEnv` /
 * `defaultEnv` when the caller is NOT this project's owner.
 *
 * Audit P1 PoC: `curl -H "X-AI-Access-Key: $static" /api/projects` returned
 * customEnv with ROOT_ACCESS_PASSWORD / JWT_SECRET / GITHUB_PAT / the
 * AI_ACCESS_KEY itself in plaintext. Static keys, cdsg_ global keys, and
 * unscoped sessions are NOT project owners — they get the key names but
 * not the values. Project-scoped cdsp_ keys (matching project) and human
 * cookie sessions get the real values.
 *
 * We replace each value with `***[masked]***` so the UI can still render
 * "X env vars configured" and the user knows which keys exist, but no
 * machine credential walks away with the secret material.
 */
function hasOwnerAccess(req: unknown, projectId: string): boolean {
  const r = req as {
    cdsProjectKey?: { projectId: string };
  };
  if (isHumanSystemOwner(req)) return true;
  if (!isScopedHuman(req) && r.cdsProjectKey?.projectId === projectId) return true;
  return false;
}

function maskEnvMap(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!env) return env;
  const out: Record<string, string> = {};
  for (const k of Object.keys(env)) out[k] = '***[masked]***';
  return out;
}

function maskProjectSummary<T extends ProjectSummary>(req: unknown, summary: T): T {
  if (hasOwnerAccess(req, summary.id)) return summary;
  if (isScopedHuman(req)) {
    // Members need card/workbench metadata, not the persisted Project object.
    // A finite projection also keeps future credential fields private by default.
    const keys = [
      'id', 'slug', 'name', 'aliasName', 'identityVersion', 'iconData', 'description', 'kind', 'legacyFlag',
      'createdAt', 'updatedAt', 'deliveryMode', 'gitRepoUrl', 'githubRepoFullName',
      'gitDefaultBranch', 'defaultBranch', 'cloneStatus', 'resourceChipDisplay',
      'paused', 'pausedAt', 'pauseReason', 'branchCount', 'runningBranchCount',
      'appServiceCount', 'runningServiceCount', 'infraServiceCount', 'runningInfraServiceCount',
      'lastDeployedAt', 'resourceUsage',
    ] satisfies Array<keyof ProjectSummary>;
    return {
      ...Object.fromEntries(keys.map(key => [key, summary[key]])),
      gitRepoUrl: summary.gitRepoUrl ? _redactUrlUserInfo(summary.gitRepoUrl) : undefined,
      appServices: summary.appServices.map(service => ({
        id: service.id, name: service.name, branch: service.branch, status: service.status,
        runningCount: service.runningCount, dockerImage: service.dockerImage, containerPort: service.containerPort,
      })),
      infraServices: summary.infraServices.map(service => ({
        id: service.id, name: service.name, status: service.status, dockerImage: service.dockerImage,
      })),
    } as T;
  }
  return {
    ...summary,
    customEnv: maskEnvMap(summary.customEnv),
    defaultEnv: maskEnvMap(summary.defaultEnv),
  };
}

/**
 * 分组保存请求体上限。校验能接受的最大请求约 2.4MB（30 组 × 200 个 320 字符的钉入 id + 每组 20 条
 * 需要转义的 100 字规则），钉入 id 限定为无需 JSON 转义的字符，才让这个上界可推；用例里有最坏情形的实测。
 */
export const BRANCH_GROUPS_BODY_LIMIT = '4mb';

/**
 * 这个请求是不是分组保存（全局 JSON 解析器要对它放行，交给路由自带的大上限解析器）。
 * 判据必须与 Express 路由的实际匹配一致：Express 默认大小写不敏感、接受末尾斜杠；
 * 只认精确小写路径的话，`/branch-groups/` 这类路由照样接的请求会先被全局 100kb 上限拦成 413（Codex P2，PR #1647）。
 */
export function isBranchGroupsSaveRequest(method: string, path: string): boolean {
  return method === 'PUT' && /^\/api\/projects\/[^/]+\/branch-groups\/?$/i.test(path);
}

/** 分组保存等落盘的上限：与分支状态落盘同一个环境变量口径（CDS_BRANCH_STATE_FLUSH_TIMEOUT_MS）。 */
function branchGroupsFlushTimeoutMs(): number {
  const raw = Number(process.env.CDS_BRANCH_STATE_FLUSH_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return 30_000;
  return Math.max(100, Math.min(raw, 30_000));
}

export function createProjectsRouter(deps: ProjectsRouterDeps): Router {
  const router = Router();
  const { stateService, shell, config } = deps;

  // ── 项目作用域统一门卫（Codex P1，2026-07-09）──
  //
  // create-only / 指定项目的 cdsg_ key 声称"碰不到未授权的现有项目"。但作用域
  // 校验以前只发生在少数显式调 assertProjectAccess() 的写路由里,像
  // PUT /projects/:id/preview-mode、/comment-template、POST /projects/:id/files
  // 等没调的就是漏洞 —— 一把 projects:[] 的 key 仍能改现有项目状态。
  //
  // 这里加一道**路由级门卫**:任何对 /projects/:id[/...] 的请求在进入具体
  // handler 前,统一按 :id 做 assertProjectAccess。只保护写请求会让列表看起来
  // 已隔离,但机器 key 仍可直达其它项目详情或密钥元数据,形成读侧越权。
  // 只收紧"带作用域的机器 key":未授权/cookie 人类/bootstrap 静态 key 没有
  // cdsProjectKey/cdsAccess stamp → assertProjectAccess 返回 null → 照常放行,
  // 故不影响公开的授权申请路由与人类操作。POST /projects(建项目,无 :id)不匹配
  // 本正则,由其自身的 canCreateProjects 校验把关。
  router.use((req, res, next) => {
    const m = /^\/(?:api\/)?projects\/([^/?]+)/.exec(req.path);
    if (!m) {
      next();
      return;
    }
    let targetProjectId: string;
    try {
      targetProjectId = decodeURIComponent(m[1]);
    } catch {
      targetProjectId = m[1];
    }
    // 对外路径允许使用项目 slug，但 Agent Key 保存的是规范 project id。
    // 鉴权必须先做同一套解析，否则“自己的项目用 slug 访问”会被误判成跨项目。
    const canonicalProjectId = stateService.getProject(targetProjectId)?.id ?? targetProjectId;
    const mismatch = assertProjectAccess(
      req as unknown as {
        cdsProjectKey?: { projectId: string; keyId: string };
        cdsAccess?: { keyId: string; access: AgentKeyAccess };
      },
      canonicalProjectId,
    );
    if (mismatch) {
      res.status(mismatch.status).json(mismatch.body);
      return;
    }
    next();
  });

  /**
   * 这个项目和谁共用一个仓库。同仓项目少于两个时返回 null（界面据此什么都不显示）。
   *
   * 不给机器凭据算：一把只被授权了本项目的凭据，不该顺带认识仓库里的其它项目，
   * 更不该看到它们的环境变量撞在了哪个 key 上。
   *
   * 判据是「有没有出示机器凭据」，不是「是不是 cookie 会话」—— 后者看着更直白，
   * 但 `CDS_AUTH_MODE=disabled` 的实例根本不签会话，`_cdsCookieAuth` 永远是假，
   * 于是真人用浏览器打开也什么都看不到。机器凭据一律走 header，浏览器走 cookie，
   * 所以按 header 判在每种鉴权模式下都成立。
   */
  /**
   * 仓库根下的一级目录 —— 划范围时的候选。读不到就返回空数组：给不出候选是可以的，
   * 编一份假的目录清单不行（用户会照着它填一个不存在的路径）。
   */
  function listRepoTopLevelDirs(projectId: string): string[] {
    const root = stateService.getProjectSourceRoot(projectId, config?.repoRoot || '');
    if (!root) return [];
    try {
      return nodeFs.readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
        .map((e) => e.name)
        .sort();
    } catch {
      return [];
    }
  }

  function repoSharingFor(req: unknown, project: Project): ProjectSummary['repoSharing'] {
    if (isMachineCaller(req) || isScopedHuman(req)) return null;
    const repoFullName = project.githubRepoFullName;
    if (!repoFullName) return null;
    const siblings = stateService.findProjectsByRepoFullName(repoFullName)
      .filter(p => canHumanAccessProject(req, stateService, p.id));
    if (siblings.length < 2) return null;
    const facts = siblings.map((p) => ({
      id: p.id,
      name: p.name,
      scope: resolveProjectScope(stateService.getBuildProfilesForProject(p.id)),
      // 必须取 getCustomEnv（继承的全局 + 旧 bucket + project.customEnv），不能取裸
      // project.customEnv（2026-09-02 Codex P2）：真正注入容器的是前者，按后者比对会
      // 漏掉「两个项目都继承同一个全局库地址」和存量项目那一整类真实共享。
      // 仓库里早有同样的先例（state.ts getCustomEnv 上方那条 Bugbot 注释）。
      env: stateService.getCustomEnv(p.id),
    }));
    const summary = summarizeRepoSharing(facts);
    if (!summary) return null;
    // 只在本项目自己没划范围时才算建议：已经划过的不需要被劝。
    const selfScope = facts.find((f) => f.id === project.id)?.scope || [];
    let scopeSuggestion: { scope: string[]; why: string } | null = null;
    if (selfScope.length === 0) {
      const inferred = inferProjectScope(stateService.getBuildProfilesForProject(project.id));
      if (inferred && inferred.guessedCount > 0) {
        scopeSuggestion = { scope: inferred.scope, why: inferred.why };
      }
    }
    return {
      ...summary,
      siblings: facts.map((f) => ({ id: f.id, name: f.name, scope: f.scope })),
      scopeSuggestion,
    };
  }

  function previewBranchesFor(project: Project, projectBranches?: readonly BranchEntry[]) {
    return project.kind === 'shared-service' ? []
      : (projectBranches ?? stateService.getBranchesForProject(project.id)).filter(branch => !branch.archive);
  }

  function statsFor(project: Project, projectBranches?: readonly BranchEntry[]): ProjectStats {
    const branches = previewBranchesFor(project, projectBranches);
    let runningBranchCount = 0;
    let appServiceCount = 0;
    let runningServiceCount = 0;
    let lastDeployedAt: string | null = null;
    const appServiceMap = new Map<string, ProjectStats['appServices'][number]>();
    const profilesById = new Map(stateService.getBuildProfilesForProject(project.id).map((profile) => [profile.id, profile]));
    const infra = stateService.getInfraServicesForProject(project.id);
    const runningInfra = infra.filter((service) => service.status === 'running').length;
    for (const b of branches) {
      const services = Object.values(b.services || {});
      appServiceCount += services.length;
      const runningHere = services.filter((s) => s.status === 'running').length;
      if (runningHere > 0) runningBranchCount++;
      runningServiceCount += runningHere;
      for (const service of services) {
        if (service.status === 'running') {
          const existing = appServiceMap.get(service.profileId);
          if (existing) {
            existing.runningCount = (existing.runningCount || 1) + 1;
          } else {
            const profile = profilesById.get(service.profileId);
            appServiceMap.set(service.profileId, {
              id: service.profileId,
              name: profile?.name,
              branch: b.branch,
              status: service.status,
              runningCount: 1,
              dockerImage: profile?.dockerImage,
              command: profile?.command,
              workDir: profile?.workDir,
              containerPort: profile?.containerPort,
            });
          }
        }
      }
      if (b.lastDeployAt && (!lastDeployedAt || b.lastDeployAt > lastDeployedAt)) {
        lastDeployedAt = b.lastDeployAt;
      }
    }
    return {
      branchCount: branches.length,
      runningBranchCount,
      appServiceCount,
      runningServiceCount,
      appServices: Array.from(appServiceMap.values()).sort((a, b) => a.id.localeCompare(b.id)),
      infraServiceCount: infra.length,
      runningInfraServiceCount: runningInfra,
      infraServices: infra.map((service) => ({
        id: service.id,
        name: service.name,
        status: service.status,
        dockerImage: service.dockerImage,
      })),
      lastDeployedAt,
    };
  }

  /**
   * Idempotent docker network create. If the network already exists
   * (exit code 0 from `docker network inspect`) this is a no-op.
   * Otherwise we run `docker network create` and throw on failure so
   * the caller can roll back the state mutation.
   */
  async function ensureDockerNetwork(name: string): Promise<void> {
    await ensureDockerNetworkWithReclaim(shell, name);
  }

  /**
   * Remove a docker network. Best-effort: we log on failure but don't
   * block the state deletion, because a dangling network is far less
   * harmful than a zombie project entry that the user can't remove.
   */
  async function removeDockerNetwork(name: string): Promise<{ ok: boolean; detail?: string }> {
    // Check existence first so we don't emit a spurious error on a
    // re-attempted delete.
    const inspect = await shell.exec(`docker network inspect ${name}`);
    if (inspect.exitCode !== 0) return { ok: true, detail: 'network already gone' };
    const rm = await shell.exec(`docker network rm ${name}`);
    if (rm.exitCode !== 0) {
      return { ok: false, detail: combinedOutput(rm) };
    }
    return { ok: true };
  }

  function autoProfileHandle(detection: StackDetection): 'api' | 'web' | 'app' {
    if (detection.framework === 'nextjs' || detection.framework === 'remix' || detection.framework === 'vite-react') {
      return 'web';
    }
    if (
      detection.framework === 'express' ||
      detection.framework === 'nestjs' ||
      detection.framework === 'django' ||
      detection.framework === 'fastapi' ||
      detection.framework === 'flask' ||
      detection.framework === 'rails'
    ) {
      return 'api';
    }
    if (['nodejs', 'python', 'go', 'rust', 'java', 'ruby', 'php'].includes(detection.stack)) {
      return 'api';
    }
    return 'app';
  }

  function profileIdSlug(raw: string): string {
    return raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 42) || 'project';
  }

  function nextAutoProfileId(project: Project, handle: string): string {
    const allIds = new Set(stateService.getBuildProfiles().map((p) => p.id));
    const slug = profileIdSlug(projectResourceNamespace(project));
    const shortId = profileIdSlug(project.id).slice(0, 12) || 'project';
    const candidates = [handle, `${slug}-${handle}`, `${shortId}-${handle}`];
    for (const candidate of candidates) {
      if (!allIds.has(candidate)) return candidate;
    }
    for (let i = 2; i <= 99; i++) {
      const candidate = `${slug}-${handle}-${i}`;
      if (!allIds.has(candidate)) return candidate;
    }
    return `${shortId}-${handle}-${Date.now().toString(36)}`;
  }

  function composeAutoCommand(detection: StackDetection): string {
    const install = detection.installCommand?.trim();
    const build = detection.buildCommand?.trim();
    const run = detection.runCommand?.trim();
    const parts: string[] = [];
    if (install) parts.push(install);
    if (build && (!run || !run.includes(build))) parts.push(build);
    if (run) parts.push(run);
    return parts.join(' && ');
  }

  function defaultCacheMountsFor(image: string): BuildProfile['cacheMounts'] {
    // SSOT: services/cache-catalog.ts。覆盖 node/dotnet/java(.m2+.gradle)/go/rust/python，
    // 新增栈只改 catalog 一处。Java 缓存挂载固化后不再每次重新下载依赖（任务 3）。
    const mounts = buildCacheMounts(image, stateService.getCacheBase());
    return mounts.length > 0 ? mounts : undefined;
  }

  function recommendedVolumePathsForImage(image: string): string[] | null {
    // Catalog-driven (SSOT: services/infra-catalog.ts) with a heuristic fallback
    // for user-supplied custom images that are not in the catalog.
    return recommendedVolumePathsFromCatalog(image);
  }

  function recommendedInfraVolumes(project: Project, infraId: string, image: string): InfraService['volumes'] {
    const paths = recommendedVolumePathsForImage(image);
    if (!paths) return [];
    const prefix = project.legacyFlag ? infraId : `${projectResourceNamespace(project).slice(0, 12)}-${infraId}`;
    return paths.map((containerPath, idx) => ({
      name: `cds-${prefix}-data${idx === 0 ? '' : `-${idx + 1}`}`,
      containerPath,
      type: 'volume' as const,
    }));
  }

  function makeSecret(bytes = 10): string {
    return randomBytes(bytes).toString('hex');
  }

  function createInfraPreset(_project: Project, presetId: string, opts?: { dbName?: string }): InfraPresetDefinition | null {
    // SSOT: services/infra-catalog.ts. Generate this preset's secrets, then let the
    // catalog entry build the concrete container env + app-visible connection strings.
    // opts.dbName threads a user-chosen database name into env + connection strings.
    const entry = getInfraCatalogEntry(presetId);
    if (!entry) return null;
    const secrets: Record<string, string> = {};
    for (const key of entry.secretKeys || []) {
      secrets[key] = makeSecret();
    }
    const built = entry.build(secrets, opts);
    return {
      id: entry.id,
      name: entry.name,
      dockerImage: entry.dockerImage,
      containerPort: entry.containerPort,
      env: built.env,
      envVars: built.envVars,
      command: entry.command,
      entrypoint: entry.entrypoint,
      labels: entry.labels,
    };
  }

  async function applyInfraPresets(
    project: Project,
    presetIds: string[],
    configMap?: Record<string, { dbName?: string; initSql?: string }>,
    extraInstances?: Array<{ presetId: string; dbName?: string; initSql?: string }>,
    provision?: {assertCurrent:()=>void;allocated:string[];strictFresh?:boolean},
  ): Promise<string[]> {
    // 实例请求清单:每个被选预设的第 1 个实例(presetIds) + 额外同类型实例(extraInstances,第 2+ 个)。
    const requests: Array<{ presetId: string; dbName?: string; initSql?: string }> = [];
    for (const presetId of Array.from(new Set(presetIds.filter((id) => INFRA_PRESETS.has(id))))) {
      const cfg = configMap?.[presetId];
      requests.push({ presetId, dbName: cfg?.dbName, initSql: cfg?.initSql });
    }
    for (const ex of extraInstances || []) {
      const entry = getInfraCatalogEntry(ex.presetId);
      // 额外同类型实例仅对"可命名库"的预设(数据库)开放——其连接串 host 才能被安全改写到实例别名。
      if (entry && entry.supportsDbName && INFRA_PRESETS.has(ex.presetId)) {
        requests.push({ presetId: ex.presetId, dbName: ex.dbName, initSql: ex.initSql });
      }
    }
    if (requests.length === 0) return [];
    const existing = stateService.getInfraServicesForProject(project.id);
    const existingIds = new Set(existing.map((service) => service.id));
    if (provision) {
      provision.assertCurrent();
      const plannedCounts=new Map<string,number>();
      // Explicit new-only is retry-safe and never increments past an existing birth.
      // Ordinary UI keeps its additional-DB/singleton-noop contract; NEW IDs still
      // receive the identical first-allocation protocol, never an R allocator.
      if (!provision.strictFresh) for (const service of existing) {
        const base=service.basePresetId||service.id;
        plannedCounts.set(base,(plannedCounts.get(base)||0)+1);
      }
      const plannedNew: typeof requests = [];
      for(const request of requests){
        if(provision.strictFresh && existing.some(row=>(row.basePresetId||row.id)===request.presetId))
          throw new Error('storage_provision_unconfirmed');
        const index=plannedCounts.get(request.presetId)||0;
        if(index>0&&!getInfraCatalogEntry(request.presetId)?.supportsDbName)continue;
        plannedCounts.set(request.presetId,index+1);
        const id=index?`${request.presetId}-${index+1}`:request.presetId;
        // A held/unpublished original ID is NOT counted as an existing instance.
        // Its birth blocks this exact request; do not skip it or choose a new ID.
        if(existingIds.has(id)||stateService.getStorageBirthsForService(project.id,id).length)
          throw new Error('storage_provision_unconfirmed');
        plannedNew.push(request);
      }
      const needsStorage=plannedNew.some(r=>recommendedVolumePathsForImage(getInfraCatalogEntry(r.presetId)!.dockerImage)?.length);
      if(needsStorage&&(!config?.storageInstanceId||!config.repoRoot))throw new Error('storage_provision_unconfirmed');
      provision.assertCurrent();
    }
    const countByPreset = new Map<string, number>();
    for (const service of existing) {
      const base = service.basePresetId || service.id;
      countByPreset.set(base, (countByPreset.get(base) || 0) + 1);
    }

    const applied: string[] = [];
    const envMeta = stateService.getEnvMeta(project.id);
    for (const req of requests) {
      const idx = countByPreset.get(req.presetId) || 0; // 0-based:0=第一个实例(沿用原行为)
      // 单例型基建(缓存/队列/搜索/对象存储等非数据库)不支持同类型多实例:它们的容器自我广播地址
      // (如 Kafka 的 KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://kafka:9092、controller quorum=1@kafka:9093)
      // 和连接串都写死为基础别名,第 2 个实例会与第 1 个串号。仅"可命名库"的数据库预设(supportsDbName)
      // 的连接串带可改写的 `@host:` 段,才能安全多实例。这一守卫覆盖所有创建路径(含重复调用
      // infra-presets 时由 existing 计数推出的 idx>0),不止 extraInstances 那一处入口。
      if (idx > 0 && !getInfraCatalogEntry(req.presetId)?.supportsDbName) continue;
      const instanceId = idx === 0 ? req.presetId : `${req.presetId}-${idx + 1}`;
      countByPreset.set(req.presetId, idx + 1);
      if (existingIds.has(instanceId)) continue;
      const dbName = req.dbName ? sanitizeDbName(req.dbName) : undefined;
      const initSql = req.initSql && req.initSql.trim() ? req.initSql.trim() : undefined;
      const preset = createInfraPreset(project, req.presetId, { dbName });
      if (!preset) continue;
      const containerName = project.legacyFlag
        ? `cds-infra-${instanceId}`
        : `cds-infra-${projectResourceNamespace(project).slice(0, 12)}-${instanceId}`;
      const service: InfraService = {
        id: instanceId,
        basePresetId: req.presetId,
        projectId: project.id,
        name: idx === 0 ? preset.name : `${preset.name} #${idx + 1}`,
        dockerImage: preset.dockerImage,
        containerPort: preset.containerPort,
        hostPort: stateService.allocatePort(config?.portStart || 10000),
        containerName,
        status: 'stopped',
        volumes: recommendedInfraVolumes(project, instanceId, preset.dockerImage),
        env: preset.env || {},
        ...(dbName ? { dbName } : {}),
        ...(initSql ? { initSql } : {}),
        ...(preset.command ? { command: preset.command } : {}),
        // entrypoint 与 command 必须一起落库。只落 command 的话，nats / memcached 这类
        // 「命令是 sh 片段、entrypoint 被覆盖成 sh」的预设会把 `-c '...'` 直接交给
        // 镜像原本的 ENTRYPOINT（nats 那个是二进制），容器起都起不来——
        // 而这在 catalog 里完全看不出来（建了一半，形状 2）。
        ...(preset.entrypoint ? { entrypoint: preset.entrypoint } : {}),
        createdAt: new Date().toISOString(),
      };
      if (provision && service.volumes?.length) {
        provision.assertCurrent();service.scope='project';
        service.volumes=(service.volumes||[]).map((volume,index)=>{
          if(volume.type!=='volume')throw new Error('storage_provision_unconfirmed');
          const storage={version:1 as const,instanceId:config!.storageInstanceId!,projectId:project.id,scope:'project-shared' as const,
            serviceId:service.id,mountKey:index?`data-${index+1}`:'data',purpose:'persistent' as const};
          return {...volume,name:stableStorageVolumeName(storage),storage};
        });
        await new StorageProvisionService(stateService,shell,config!).provisionNewInfra(service,infraStoragePlan(service,config!),`storage_${randomUUID()}`,provision.assertCurrent);
        provision.allocated.push(service.id);provision.assertCurrent();
      } else stateService.addInfraService(service);
      applied.push(service.id);
      // 连接串:第 1 个实例零改动;第 2+ 个加 _N 后缀 + host 改写到实例别名(纯函数,见单测)。
      const connEnv = instanceConnectionEnv(preset.envVars || {}, req.presetId, instanceId, idx);
      for (const [envKey, envValue] of Object.entries(connEnv)) {
        stateService.setCustomEnvVar(envKey, envValue, project.id);
        envMeta[envKey] = {
          kind: 'infra-derived',
          hint: `${service.name} 连接串，由 CDS 创建基础设施时生成`,
        };
      }
      if(provision){
        stateService.setEnvMeta(project.id,envMeta);
        // Connections live on the split project document. The next P's global
        // birth ACK cannot persist them: settle this successful item first.
        stateService.save([{kind:'projects',id:project.id},{kind:'global'}]);
        await stateService.flush();provision.assertCurrent();
      }
    }
    if (Object.keys(envMeta).length > 0) {
      stateService.setEnvMeta(project.id, envMeta);
    }
    if (applied.length > 0) {
      stateService.save([{ kind: 'projects', id: project.id }, { kind: 'global' }]);
    }
    if (provision) { provision.assertCurrent();await stateService.flush();provision.assertCurrent(); }
    return applied;
  }

  /** Parse the per-infra `infraConfigs` map (presetId -> { dbName, initSql }) from a request body. */
  function parseInfraConfigs(raw: unknown): Record<string, { dbName?: string; initSql?: string }> | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const out: Record<string, { dbName?: string; initSql?: string }> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const cfg = value as { dbName?: unknown; initSql?: unknown };
      const entry: { dbName?: string; initSql?: string } = {};
      if (typeof cfg.dbName === 'string' && cfg.dbName.trim()) entry.dbName = cfg.dbName.trim();
      if (typeof cfg.initSql === 'string' && cfg.initSql.trim()) entry.initSql = cfg.initSql.trim();
      if (entry.dbName || entry.initSql) out[key] = entry;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  /** Parse the `infraExtra` array (additional same-type DB instances → 2nd+ instance) from a request body. */
  function parseInfraExtra(raw: unknown): Array<{ presetId: string; dbName?: string; initSql?: string }> | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out: Array<{ presetId: string; dbName?: string; initSql?: string }> = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const it = item as { presetId?: unknown; dbName?: unknown; initSql?: unknown };
      if (typeof it.presetId !== 'string' || !it.presetId.trim()) continue;
      out.push({
        presetId: it.presetId.trim(),
        dbName: typeof it.dbName === 'string' && it.dbName.trim() ? it.dbName.trim() : undefined,
        initSql: typeof it.initSql === 'string' && it.initSql.trim() ? it.initSql.trim() : undefined,
      });
    }
    return out.length > 0 ? out : undefined;
  }

  function runtimeProfilePreset(project: Project, service?: OnboardingService): BuildProfile | null {
    const runtime = service?.runtime || project.onboardingRuntime;
    if (!runtime || runtime === 'auto') return null;
    if (runtime === 'dockerfile') return null;
    const id = nextAutoProfileId(project, service?.id || (runtime === 'custom' ? 'app' : 'api'));
    const customImage = ((service?.dockerImage || project.onboardingDockerImage) || '').trim();
    const customCommand = ((service?.command || project.onboardingCommand) || '').trim();
    const customPort = service?.port && service.port > 0
      ? service.port
      : project.onboardingPort && project.onboardingPort > 0
        ? project.onboardingPort
        : undefined;
    const presets: Record<Exclude<OnboardingRuntime, 'auto' | 'custom' | 'dockerfile'>, { name: string; image: string; command: string; port: number }> = {
      node: {
        name: 'Node.js 服务',
        image: customImage || 'node:20-alpine',
        command: customCommand || 'corepack enable && (pnpm install --frozen-lockfile || npm install) && (pnpm start || npm run start)',
        port: customPort || 3000,
      },
      python: {
        name: 'Python 服务',
        image: customImage || 'python:3.12-slim',
        command: customCommand || 'pip install -r requirements.txt && (python app.py || python main.py)',
        port: customPort || 8000,
      },
      dotnet: {
        name: '.NET 服务',
        image: customImage || 'mcr.microsoft.com/dotnet/sdk:8.0',
        command: customCommand || 'dotnet restore && dotnet run --urls http://0.0.0.0:${PORT}',
        port: customPort || 5000,
      },
      java: {
        name: 'Java 服务',
        image: customImage || 'maven:3.9-eclipse-temurin-21',
        command: customCommand || 'mvn -DskipTests package && java -jar target/*.jar',
        port: customPort || 8080,
      },
      go: {
        name: 'Go 服务',
        image: customImage || 'golang:1.23-alpine',
        command: customCommand || 'go mod download && go run .',
        port: customPort || 8080,
      },
      rust: {
        name: 'Rust 服务',
        image: customImage || 'rust:1.82-slim',
        command: customCommand || 'cargo run --release',
        port: customPort || 8080,
      },
      php: {
        name: 'PHP 服务',
        image: customImage || 'php:8.3-cli',
        command: customCommand || 'php -S 0.0.0.0:${PORT} -t public',
        port: customPort || 8000,
      },
      static: {
        name: '静态站点',
        image: customImage || 'node:20-alpine',
        command: customCommand || 'corepack enable && (pnpm install --frozen-lockfile || npm install) && (pnpm build || npm run build) && npx serve -s dist -l ${PORT}',
        port: customPort || 4173,
      },
    };
    const resolved = runtime === 'custom'
      ? {
          name: '自定义服务',
          image: customImage,
          command: customCommand,
          port: customPort || 8080,
        }
      : presets[runtime];
    if (!resolved.image || !resolved.command) return null;
    return {
      id,
      name: service?.name || resolved.name,
      projectId: project.id,
      dockerImage: resolved.image,
      workDir: '.',
      containerPort: resolved.port,
      command: resolved.command,
      env: { PORT: String(resolved.port) },
      ...(service?.role === 'backend' ? { pathPrefixes: ['/api/'] } : {}),
      ...(service?.role === 'frontend' ? { pathPrefixes: ['/'] } : {}),
      // 后台任务(worker,"无 HTTP 入口")就绪探测走 noHttp:跳过 HTTP "/" 探测,只 TCP 探活
      // 端口。否则 deploy 的 waitForReadiness 会按 HTTP 探测一直 ECONNRESET 直到超时,把活着的
      // worker 误判为部署失败(PR #711 review)。绑定健康/TCP 端口的 worker 即就绪;完全不监听
      // 端口的纯 worker 仍需 startupSignal(见 debt.cds.md「CDS 绝对可视化一键部署 · 工程债务与待补台账」)。
      ...(service?.role === 'worker' ? { readinessProbe: { noHttp: true } } : {}),
      ...(defaultCacheMountsFor(resolved.image) ? { cacheMounts: defaultCacheMountsFor(resolved.image) } : {}),
    };
  }

  function applyRuntimeHintProfiles(
    project: Project,
    sendEvent: (event: string, data: unknown) => void,
  ): boolean {
    const serviceHints = Array.isArray(project.onboardingServices)
      ? project.onboardingServices.filter((service) => service.runtime && service.runtime !== 'auto')
      : [];
    const profiles = serviceHints.length > 0
      ? serviceHints.map((service) => runtimeProfilePreset(project, service)).filter((profile): profile is BuildProfile => Boolean(profile))
      : [runtimeProfilePreset(project)].filter((profile): profile is BuildProfile => Boolean(profile));
    if (profiles.length === 0) return false;
    for (const profile of profiles) {
      stateService.addBuildProfile(profile);
    }
    stateService.save([{ kind: 'projects', id: project.id }, { kind: 'global' }]);
    sendEvent('progress', {
      line: `[profile] 已按所选应用服务创建 ${profiles.length} 个构建配置: ${profiles.map((profile) => profile.name).join('、')}`,
    });
    sendEvent('profile', {
      status: 'created',
      source: 'runtime-hint',
      profileId: profiles[0].id,
      profileIds: profiles.map((profile) => profile.id),
      dockerImage: profiles[0].dockerImage,
      containerPort: profiles[0].containerPort,
      command: profiles[0].command,
    });
    return true;
  }

  /**
   * Import a `cds-compose.yml` file straight into the project: parse via
   * parseCdsCompose() and apply the resulting buildProfiles + infraServices
   * + customEnv. Mirrors the logic of POST /api/pending-imports/:id/approve
   * but runs inline as part of clone — for the case where the user is the
   * one initiating the action (no human approval needed).
   *
   * Returns true when at least one profile/infra/env entry was applied;
   * false on parse failure so the caller can fall through to heuristic
   * stack detection.
   */
  function importCdsComposeFromFile(
    project: Project,
    composePath: string,
    sendEvent: (event: string, data: unknown) => void,
  ): boolean {
    let yamlText: string;
    try {
      yamlText = nodeFs.readFileSync(composePath, 'utf-8');
    } catch (err) {
      sendEvent('progress', { line: `[detect] 读取 ${nodePath.basename(composePath)} 失败：${(err as Error).message}` });
      return false;
    }

    const parsed = parseCdsCompose(yamlText);
    if (!parsed) {
      sendEvent('progress', { line: `[detect] ${nodePath.basename(composePath)} 解析失败，回退到启发式扫描` });
      return false;
    }

    const idSuffix = project.legacyFlag ? '' : `-${projectResourceNamespace(project)}`;

    const repoRoot = nodePath.resolve(project.repoPath || nodePath.dirname(composePath));
    const composeRoot = nodePath.dirname(nodePath.resolve(composePath));

    function inferRunnableComposeProfile(candidate: BuildProfile): BuildProfile {
      const hasCommand = Boolean(candidate.command?.trim());
      const hasSyntheticImage = candidate.dockerImage.startsWith('cds-build-');
      if (hasCommand && !hasSyntheticImage) return candidate;

      const sourceRoot = nodePath.resolve(composeRoot, candidate.workDir || '.');
      const isInsideRepo = sourceRoot === repoRoot || sourceRoot.startsWith(`${repoRoot}${nodePath.sep}`);
      if (!isInsideRepo) {
        sendEvent('progress', { line: `[profile] ${candidate.id} 的构建目录超出项目范围，保留 Compose 原配置` });
        return candidate;
      }

      const detection = detectStack(sourceRoot, { preferManifest: true });
      if (detection.stack === 'unknown' || detection.stack === 'dockerfile') return candidate;

      const command = hasCommand ? candidate.command : composeAutoCommand(detection);
      const dockerImage = hasSyntheticImage ? detection.dockerImage : candidate.dockerImage;
      const cacheMounts = candidate.cacheMounts?.length
        ? candidate.cacheMounts
        : defaultCacheMountsFor(dockerImage);
      sendEvent('progress', {
        line: `[profile] ${candidate.id} 未声明完整启动配置，已从 ${detection.stack} 项目清单自动补全`,
      });
      return {
        ...candidate,
        dockerImage,
        command: command || candidate.command,
        ...(cacheMounts ? { cacheMounts } : {}),
      };
    }

    // ── BuildProfiles ──
    const appliedProfiles: string[] = [];
    // id 加项目后缀后，depends_on / cds.calls 里的 compose 服务名由同一个助手对齐（与导入审批同一份规则）
    const scopedProfiles: BuildProfile[] = normalizeProjectProfileDependencies(
      parsed.buildProfiles.map((candidate) => ({
        ...inferRunnableComposeProfile(candidate as BuildProfile),
        id: `${candidate.id}${idSuffix}`,
        projectId: project.id,
      })),
      idSuffix,
    );
    // Throw to the existing finite auto-config error path; do not fall through
    // into heuristic imports after a retained-storage refusal.
    assertConfigOnlyInfraStorage(parsed.infraServices,new Set(stateService.getInfraServicesForProject(project.id).map(s=>s.id)));
    stateService.assertBuildProfileBatchStorageAllowed(scopedProfiles);
    for (const scoped of scopedProfiles) {
      const existing = stateService.getBuildProfile(scoped.id);
      if (existing) {
        stateService.updateBuildProfile(scoped.id, scoped);
      } else {
        stateService.addBuildProfile(scoped);
      }
      appliedProfiles.push(scoped.id);
      sendEvent('progress', {
        line: `[profile] 已创建 ${scoped.id}: ${scoped.dockerImage} · ${(scoped.command || '').slice(0, 60)}${(scoped.command || '').length > 60 ? '…' : ''}`,
      });
    }

    // ── Env vars (project-scoped; approved provider-contract values are authoritative) ──
    const existingEnv = stateService.getCustomEnv(project.id);
    const appliedEnvKeys: string[] = [];
    for (const write of planImportedEnvSeedWrites(parsed.envVars || {}, existingEnv)) {
      stateService.setCustomEnvVar(write.key, write.value, project.id);
      appliedEnvKeys.push(write.key);
    }
    if (appliedEnvKeys.length > 0) {
      sendEvent('progress', {
        line: `[env] 已注入 ${appliedEnvKeys.length} 个项目环境变量${appliedEnvKeys.some((k) => /TODO|请填写/i.test(parsed.envVars?.[k] || '')) ? '（含占位 TODO，请到项目设置补全）' : ''}`,
      });
    }

    // Phase 8 — env metadata + defaultEnv 同步落库
    // metadata 决定 deploy 是否 block + UI 弹窗如何展示;defaultEnv 给新分支继承
    //
    // F6 fix(2026-05-01 onboarding UAT)— 当 yml 没声明 x-cds-env-meta 段时,
    // 之前直接跳过 setEnvMeta,导致前端 EnvSetupDialog 收到 envMeta={} 无法
    // 做三色分类显示,用户面对一堆 env 不知道哪个必填。
    // 现改为 deriveEnvMetaForVars 兜底:对每个 envVar 用 classifyEnvKind 推断
    // (TODO 占位符 → required,${VAR} → infra-derived,密钥 key 空值 → required,
    // 其它 → auto)。yml 已声明的 explicit meta 优先,fallback 只填补缺失项。
    const explicitMeta = parsed.envMeta || {};
    const derivedMeta = deriveEnvMetaForVars(parsed.envVars || {}, explicitMeta);
    if (Object.keys(derivedMeta).length > 0) {
      stateService.setEnvMeta(project.id, derivedMeta);
      // 内部密钥（generate: secret）导入即由 CDS 生成，不让用户去造一把再粘回来。
      stateService.ensureGeneratedEnvKeys(project.id);
      const requiredCount = Object.values(derivedMeta).filter((m) => m.kind === 'required').length;
      const autoCount = Object.values(derivedMeta).filter((m) => m.kind === 'auto').length;
      const derivedCount = Object.values(derivedMeta).filter((m) => m.kind === 'infra-derived').length;
      const explicitCount = Object.keys(explicitMeta).length;
      const inferredCount = Object.keys(derivedMeta).length - explicitCount;
      const source = inferredCount === 0
        ? 'yml 显式声明'
        : explicitCount === 0
          ? 'CDS 自动推断'
          : `${explicitCount} yml + ${inferredCount} 自动推断`;
      sendEvent('progress', {
        line: `[env-meta] ${requiredCount} 项必填用户 / ${autoCount} 项 CDS 自动生成 / ${derivedCount} 项基础设施推导(${source})`,
      });
    }
    // 项目级默认 env 模板:用于新分支创建时拷贝(导入时 customEnv 也是同一份)
    if (Object.keys(parsed.envVars || {}).length > 0) {
      stateService.setDefaultEnv(project.id, parsed.envVars || {});
    }

    // ── Infra services ──
    const existingInfraIds = new Set(
      stateService.getInfraServicesForProject(project.id).map((s) => s.id),
    );
    const appliedInfra: string[] = [];
    for (const def of parsed.infraServices) {
      if (!def.id || !def.dockerImage || !def.containerPort) continue;
      if (existingInfraIds.has(def.id)) continue;
      const containerName = project.legacyFlag
        ? `cds-infra-${def.id}`
        : `cds-infra-${projectResourceNamespace(project).slice(0, 12)}-${def.id}`;
      const service: InfraService = {
        id: def.id,
        projectId: project.id,
        name: def.name || def.id,
        dockerImage: def.dockerImage,
        containerPort: def.containerPort,
        hostPort: stateService.allocatePort(10000),
        containerName,
        status: 'stopped',
        volumes: def.volumes || [],
        env: def.env || {},
        // command / entrypoint 必须跟着落库。
        //
        // 解析器读得出、序列化器写得回，唯独这里建服务时把它俩丢了——一条只断在
        // 中间的往返链（形状 2）。丢了之后有两件事静默坏掉：容器起来时没有那条
        // 启动命令（`redis-server --requirepass ...` 直接退化成裸 redis），
        // 而认证判据看不到启动参数，会把这台库判成「没配认证」。
        // 后者更坏：它不报错，只是让凭据一个都发不出去（台账 E80）。
        ...(def.command !== undefined ? { command: def.command } : {}),
        ...(def.entrypoint !== undefined ? { entrypoint: def.entrypoint } : {}),
        // restartPolicy 同理：yaml 里写了 `restart: always` 却在导入时丢掉，
        // 容器会按兜底的 on-failure:3 跑，而 yaml 看起来明明声明过。
        ...(def.restartPolicy !== undefined ? { restartPolicy: def.restartPolicy } : {}),
        healthCheck: def.healthCheck,
        createdAt: new Date().toISOString(),
      };
      stateService.addInfraService(service);
      appliedInfra.push(service.id);
      sendEvent('progress', {
        line: `[infra] 已创建 ${service.id} (${service.dockerImage}) → 端口 ${service.containerPort}`,
      });
    }

    stateService.save([{ kind: 'projects', id: project.id }, { kind: 'global' }]);
    sendEvent('progress', {
      line: `[detect] 完成：${appliedProfiles.length} 个构建配置 · ${appliedInfra.length} 个基础设施 · ${appliedEnvKeys.length} 个环境变量`,
    });
    sendEvent('profile', {
      status: 'cds-compose-applied',
      source: nodePath.basename(composePath),
      appliedProfiles,
      appliedInfra,
      appliedEnvKeys,
    });
    return appliedProfiles.length > 0 || appliedInfra.length > 0 || appliedEnvKeys.length > 0;
  }

  /**
   * Create one BuildProfile from a single StackDetection and persist it.
   * Returns true if the profile was successfully created. The auto-profile
   * id is namespaced by handle (api / web / app) so multi-module clones
   * end up with stable, predictable ids like `web-1`, `api-1`.
   */
  function createSingleProfile(
    project: Project,
    detection: StackDetection,
    subPath: string,
    sendEvent: (event: string, data: unknown) => void,
  ): boolean {
    const handle = autoProfileHandle(detection);
    const profileId = nextAutoProfileId(project, handle);
    const containerPort = detection.containerPort || 8080;
    const command = composeAutoCommand(detection);
    if (!command) {
      sendEvent('progress', { line: `[profile] [${subPath}] 未生成运行命令，跳过` });
      return false;
    }
    const profile: BuildProfile = {
      id: profileId,
      name: subPath === '.' ? profileId : `${profileId}-${subPath}`,
      projectId: project.id,
      dockerImage: detection.dockerImage,
      workDir: detection.workDir || '.',
      containerPort,
      command,
      env: { PORT: String(containerPort) },
      ...(handle === 'api' ? { pathPrefixes: ['/api/'] } : {}),
      ...(defaultCacheMountsFor(detection.dockerImage) ? { cacheMounts: defaultCacheMountsFor(detection.dockerImage) } : {}),
    };
    stateService.addBuildProfile(profile);
    stateService.save([{ kind: 'projects', id: project.id }, { kind: 'global' }]);
    sendEvent('progress', {
      line: `[profile] 已创建构建配置 ${profile.id} (${profile.name}): ${profile.dockerImage} · ${profile.command}`,
    });
    sendEvent('profile', {
      status: 'created',
      profileId: profile.id,
      subPath,
      stack: detection.stack,
      framework: detection.framework || null,
      dockerImage: profile.dockerImage,
      containerPort,
      command,
    });
    return true;
  }

  /**
   * Last-resort fallback when no manifest files were found anywhere.
   * If the repo ships a root Dockerfile or docker-compose.* we still
   * create a manual-setup placeholder profile so the user has a non-zero
   * starting point to edit, instead of being stuck on "尚未配置构建配置"
   * with no obvious path forward.
   */
  function composeFallbackDetection(repoPath: string): StackDetection | null {
    // 2026-06-20：ESM 模块运行时无 require()，原先 require('node:fs'/'node:path')
    // 真实运行会抛 "require is not defined"。复用文件顶部已 import 的 nodeFs/nodePath。
    const fs = nodeFs;
    const path = nodePath;
    const composeNames = [
      'docker-compose.yml',
      'docker-compose.yaml',
      'compose.yml',
      'compose.yaml',
      'docker-compose.dev.yml',
      'docker-compose.dev.yaml',
    ];
    const hasDockerfile = fs.existsSync(path.join(repoPath, 'Dockerfile'));
    const composeFile = composeNames.find((name) => fs.existsSync(path.join(repoPath, name)));
    if (!hasDockerfile && !composeFile) return null;
    return {
      stack: 'dockerfile',
      confidence: 0.5,
      dockerImage: 'ubuntu:24.04',
      runCommand: '# 请在项目设置 → 构建配置中填写实际启动命令',
      workDir: '.',
      containerPort: 8080,
      signals: hasDockerfile ? ['Dockerfile'] : [],
      summary: composeFile
        ? `仅找到 ${composeFile}，已建立占位构建配置，请在项目设置中补全镜像与命令`
        : '仅找到 Dockerfile，已建立占位构建配置，请在项目设置中补全镜像与命令',
      manualSetupRequired: false,
    };
  }

  function autoConfigureClonedProject(
    project: Project,
    repoPath: string,
    sendEvent: (event: string, data: unknown) => void,
  ): void {
    projectIcon({ ...project, repoPath }, true);
    try {
      const existing = stateService.getBuildProfilesForProject(project.id);
      if (existing.length > 0) {
        sendEvent('progress', {
          line: `[profile] 已有 ${existing.length} 个构建配置，跳过自动创建`,
        });
        sendEvent('profile', { status: 'skipped', reason: 'profiles_exist', count: existing.length });
        return;
      }

      // ── Detection priority (high → low) ──
      // 1. cds-compose.yml at repo root — most precise signal possible:
      //    user (or /cds-scan) hand-curated services + infra + env vars.
      //    If present, parse it inline and create everything in one shot;
      //    skip the heuristic stack scan entirely.
      // 2. Heuristic stack scan (monorepo-aware via detectModules).
      // 3. Dockerfile / docker-compose fallback placeholder.
      sendEvent('progress', { line: '[detect] 扫描代码仓库…' });

      const composeFiles = discoverComposeFiles(repoPath);
      const cdsComposePath = composeFiles.find((p) => /cds-compose\.ya?ml$/.test(p));
      if (cdsComposePath) {
        sendEvent('progress', { line: `[detect] 发现 ${nodePath.basename(cdsComposePath)}，按 CDS Compose 导入` });
        const ok = importCdsComposeFromFile(project, cdsComposePath, sendEvent);
        if (ok) return;
        // Parse failed — fall through to heuristic detection below.
      }

      // Phase 8.7 — 即使没有 cds-compose.yml,只要 docker-compose.yml 含相对 mount
      // (./xxx:/app)就当 CDS Compose 解析(parseCdsCompose 已支持标准 compose)。
      // 这样用户带着自己的 docker-compose.yml 项目过来也能直接跑,不强制先生成
      // cds-compose.yml。注意:此时 envMeta 是空(没 x-cds-env-meta 段),即不弹
      // env 配置弹窗 — 用户原项目假定 env 已自洽。
      const dockerComposePath = composeFiles.find((p) =>
        /docker-compose(\.[\w-]+)?\.ya?ml$/.test(p) || /(^|\/)compose\.ya?ml$/.test(p),
      );
      if (dockerComposePath && !cdsComposePath) {
        sendEvent('progress', { line: `[detect] 发现 ${nodePath.basename(dockerComposePath)}，尝试按标准 Compose 直接导入` });
        const ok = importCdsComposeFromFile(project, dockerComposePath, sendEvent);
        if (ok) return;
        // 解析失败(无 app service / 无 CDS 扩展)→ fall through 走 heuristic
        sendEvent('progress', { line: `[detect] ${nodePath.basename(dockerComposePath)} 不含可识别的应用 service,fallback 到栈扫描` });
      }

      // Railway-style onboarding: when the user selected application
      // services in the first-run dialog, create launchable profiles
      // even if the repo has no cds-compose.yml yet. This keeps "new
      // project → pick frontend/backend → deploy" continuous instead
      // of ending on an empty canvas that requires a settings detour.
      const hasOnboardingServices = Array.isArray((project as Project).onboardingServices)
        && ((project as Project).onboardingServices || []).some((service) => service.runtime && service.runtime !== 'auto');
      if (hasOnboardingServices || ((project as Project).onboardingRuntime && (project as Project).onboardingRuntime !== 'auto')) {
        const created = applyRuntimeHintProfiles(project, sendEvent);
        if (created) return;
        sendEvent('progress', {
          line: (project as Project).onboardingRuntime === 'dockerfile'
            ? '[profile] 选择 Dockerfile 模式，继续扫描仓库中的 Dockerfile / compose 文件'
            : '[profile] 应用服务提示不完整，继续尝试自动识别',
        });
      }

      // Bug N fix(2026-05-10) — heuristic stack scan / Dockerfile placeholder
      // 默认关闭。背景:cdscli scan 是用户在本地仔细审视后产物,服务端 onboard
      // 自动 detect 反而 race condition 生成 4 个 ghost profile(jdk-only,命名
      // 后缀 -2 / -3),用户后续 `cdscli import` 还要去手动删,体验极差。
      //
      // 触发开关:project.autoDetectOnClone === true 才允许走启发式扫描。
      // 默认 false:onboard 完成后只有 cds-compose.yml / docker-compose.yml 这两
      // 条精确路径会建 profile;什么都没有 → 留给 cdscli scan 接手。
      // 老项目(已有 profile)由顶部 `existing.length > 0` 守门,本次修改不影响。
      const autoDetectEnabled = (project as { autoDetectOnClone?: boolean }).autoDetectOnClone === true
        || (project as Project).onboardingRuntime === 'dockerfile'
        || (((project as Project).onboardingServices || []).some((service) => service.runtime === 'dockerfile'));
      if (!autoDetectEnabled) {
        sendEvent('progress', {
          line: '[profile] 未发现 cds-compose.yml / docker-compose.yml — 自动栈扫描默认关闭(避免与 cdscli scan 冲突),保留为手动配置',
        });
        sendEvent('profile', { status: 'skipped', reason: 'auto_detect_disabled' });
        return;
      }

      // Monorepo-aware detection: when the root directory has no
      // recognisable stack (common for our own monorepos like prd_agent
      // that nest packages under prd-admin/, cds/web/, etc.) we walk one
      // level of subdirectories so each module gets its own profile.
      const modules = detectModules(repoPath);

      if (modules.length === 0) {
        // Try to fall back to a docker-compose-driven profile when the
        // repo has no manifest files but does ship a Dockerfile or
        // docker-compose.* at the root. This is the same "still
        // launchable" path the legacy UX assumed.
        const fallback = composeFallbackDetection(repoPath);
        if (fallback) {
          sendEvent('progress', { line: `[detect] ${fallback.summary}` });
          createSingleProfile(project, fallback, '.', sendEvent);
          return;
        }
        sendEvent('progress', { line: '[profile] 未识别出已知栈，保留为手动配置' });
        sendEvent('profile', { status: 'skipped', reason: 'unknown_stack' });
        return;
      }

      // Single-module detection: behave like the original code path.
      if (modules.length === 1 && modules[0].subPath === '.') {
        const detection = modules[0].detection;
        sendEvent('progress', { line: `[detect] ${detection.summary || detection.stack}` });
        if (detection.manualSetupRequired) {
          sendEvent('progress', { line: `[profile] ${detection.summary || '需要手动配置镜像'}` });
          sendEvent('profile', { status: 'skipped', reason: 'manual_setup_required', detection });
          return;
        }
        createSingleProfile(project, detection, '.', sendEvent);
        return;
      }

      // Multi-module monorepo: announce each module then create one
      // profile per usable detection. Modules requiring manual setup
      // (e.g. raw Dockerfile placeholders) are reported but skipped.
      sendEvent('progress', { line: `[detect] 识别为 monorepo，命中 ${modules.length} 个模块` });
      let created = 0;
      let skipped = 0;
      for (const mod of modules) {
        sendEvent('progress', { line: `[detect] ${mod.detection.summary}` });
        if (mod.detection.manualSetupRequired) {
          sendEvent('progress', { line: `[profile] [${mod.subPath}] 需要手动配置镜像，跳过` });
          skipped += 1;
          continue;
        }
        const ok = createSingleProfile(project, mod.detection, mod.subPath, sendEvent);
        if (ok) created += 1;
        else skipped += 1;
      }
      sendEvent('profile', {
        status: 'multi-created',
        moduleCount: modules.length,
        createdCount: created,
        skippedCount: skipped,
      });
      return;
    } catch (err) {
      sendEvent('progress', {
        line: `[profile] 自动配置失败，保留为手动配置: ${(err as Error).message || String(err)}`,
      });
      sendEvent('profile', { status: 'error', message: (err as Error).message || String(err) });
    }
  }

  // GET /api/projects — list projects visible to the current caller.
  // Project-scoped keys must only discover their bound project; browser
  // sessions, bootstrap keys and unscoped callers retain the full list.
  //
  // Wrapped in try/catch so an unexpected exception inside
  // statsFor (e.g. a malformed branch entry in state.json)
  // surfaces a clear 500 with diagnostics instead of bubbling out as
  // an opaque Express default response. Without this, the dashboard
  // showed the unhelpful "加载项目列表失败：HTTP 400" with no clue
  // what triggered the failure.
  router.get('/projects', (req, res) => {
    try {
      const projectScope = (
        req as unknown as { cdsProjectKey?: { projectId: string } }
      ).cdsProjectKey?.projectId;
      // 用户级凭证（cdsu_）走到这条路由时只被盖了 cdsPrincipal，上面那句按项目级
      // 凭证过滤对它一律不生效 —— 它会看到**全部**项目的仓库地址与配置摘要。
      // 这条路由是身份层放行的「发现自己能干什么」入口，所以可见范围必须等于
      // 它的授权范围：判据与自愈签发同一条（未撤销的授权算数）。
      const principalId = (
        req as unknown as { cdsPrincipal?: { principalId: string } }
      ).cdsPrincipal?.principalId;
      const grants = principalId ? stateService.getProjectGrants() : [];
      const credentialId = (req as unknown as { cdsPrincipal?: { credentialId: string } }).cdsPrincipal?.credentialId;
      const credential = stateService.getUserCredentials().find(c => c.id === credentialId);
      const projectIds = credential?.projectIds;
      if (credential?.memberScoped && projectIds?.length === 1) {
        Object.assign(req, { cdsMemberDevice: { projectId: projectIds[0], principalId: credential.principalId } });
      }
      const projects = stateService
        .getProjects()
        .filter((project) => canHumanAccessProject(req, stateService, project.id))
        .filter((project) => !projectScope || project.id === projectScope)
        .filter((project) => !principalId || (trustedClusterIdentity(req)
          ? trustedClusterIdentity(req)!.principalProjects?.includes(project.id) === true
          : hasActiveGrant(grants, principalId, project.id)))
        .filter((project) => !projectIds || projectIds.includes(project.id));
      if (req.query.view === 'grant-picker') {
        res.json({ projects: projects.filter(supportsHumanProjectGrant).map(project => ({
          id: project.id, name: project.aliasName || project.name, repository: project.githubRepoFullName,
        })) });
        return;
      }
      // 分支页按项目名称排序，无需扫描分支、计算资源或同仓关系。
      if (req.query.view === 'branch-switcher') {
        res.json({ projects: projects.map(({ id, slug, name, aliasName, githubRepoFullName }) => ({
          id, slug, name, aliasName, githubRepoFullName,
        })) });
        return;
      }
      // A project detail needs one scoped lookup. A list would otherwise scan all
      // branches for each project. Only keep entries for projects visible to this caller.
      const branchesByProject = new Map<string, BranchEntry[]>();
      for (const project of projects) {
        if (project.kind !== 'shared-service') branchesByProject.set(project.id, []);
      }
      if (branchesByProject.size > 0) {
        for (const branch of stateService.getAllBranches()) {
          branchesByProject.get(branch.projectId || LEGACY_PROJECT_ID)?.push(branch);
        }
      }
      const demoId = deps.workspaceDemoProject?.();
      if (req.query.view === 'workspace-picker') {
        const options = projects.map(project => {
          const { id, name, aliasName, legacyFlag } = project;
          const { runningServiceCount, lastDeployedAt } = statsFor(project, branchesByProject.get(id));
          const mirror = project.mirror && (!isScopedHuman(req) || hasOwnerAccess(req, id)) ? true : undefined;
          return { id, name, aliasName, mirror, legacyFlag, runningServiceCount, lastDeployedAt };
        }).sort(projectActivityOrder).map(({ id, name, aliasName, mirror }) => ({ id, name, aliasName, mirror }));
        const workspaceDemoProjectId = demoId === undefined ? undefined
          : options.some(project => project.id === demoId && !project.mirror) ? demoId : null;
        res.json({ projects: options, workspaceDemoProjectId });
        return;
      }
      const summarize = req.query.view === 'cards' ? toCardSummary : toSummary;
      const usageMap = resourceUsageLookup();
      // SECURITY P1 (2026-05-09): mask customEnv/defaultEnv for non-owners.
      // Static AI_ACCESS_KEY / cdsg_ global key callers get key names but
      // not values. cdsp_ project key (matching) and cookie auth bypass.
      const summaries = projects.map((p) => {
        const branches = branchesByProject.get(p.id);
        const summary = maskProjectSummary(req, summarize(p, statsFor(p, branches), usageMap.get(p.id) || null, branches));
        summary.repoSharing = repoSharingFor(req, p);
        return summary;
      });
      // Sort: legacy pinned first (existing UX), then by runtime liveness
      // so projects with running services bubble up — useful once you
      // have many projects and only a few are active.
      summaries.sort(projectActivityOrder);
      const skillMaintenance = legacySkillPreflight(req);
      if (skillMaintenance && !req.query.view) {
        for (const item of summaries) Object.assign(item, { skillMaintenance });
      }
      const workspaceDemoProjectId = demoId === undefined ? undefined
        : summaries.some(project => project.id === demoId && !project.mirror) ? demoId : null;
      res.json({ projects: summaries, total: summaries.length, canManageProjects: !isScopedHuman(req), workspaceDemoProjectId });
    } catch (err) {
      const msg = (err as Error)?.message || String(err);
      // eslint-disable-next-line no-console
      console.error('[projects] GET /api/projects failed:', err);
      res.status(500).json({
        error: 'projects_list_failed',
        message: `项目列表读取失败: ${msg}`,
      });
    }
  });

  // GET /api/projects/:id — project detail.
  router.get('/projects/:id', (req, res) => {
    try {
      const project = stateService.getProject(req.params.id);
      if (!project) {
        res.status(404).json({
          error: 'project_not_found',
          message: `Project '${req.params.id}' does not exist.`,
        });
        return;
      }
      if (req.query.view === 'agent-setup') {
        const key = (req as typeof req & { cdsProjectKey?: { projectId: string; keyId: string } }).cdsProjectKey;
        const environment = req.query.environment;
        res.set('Cache-Control', 'private, no-store');
        if (!key || key.projectId !== project.id || (environment !== 'local' && environment !== 'cloud')) {
          res.status(403).json({ error: 'project_key_required' });
          return;
        }
        // The digest is a consistency check, never a credential. Do not send
        // repository names, project details or settings to a mismatched checkout.
        const declared = project.githubRepoFullName
          ? bootstrapRepository('https://github.com/' + project.githubRepoFullName) : null;
        const repository = project.gitRepoUrl ? bootstrapRepository(project.gitRepoUrl) : declared;
        if (!repository || (project.githubRepoFullName && declared !== repository)) {
          res.status(409).json({ error: 'repository_unavailable' });
          return;
        }
        if (req.query.repositoryHash !== createHash('sha256').update(repository).digest('hex')) {
          res.status(409).json({ error: 'repository_mismatch' });
          return;
        }
        if (!stateService.recordProjectSetupRead(project.id, key.keyId, environment)) {
          res.status(403).json({ error: 'project_key_required' });
          return;
        }
        res.json({ id: project.id, verified: true });
        return;
      }
      // 保留原项目详情的权限检查和旧客户端协议。页头只读列表需要的字段，
      // 不组装环境变量、图标、服务明细、仓库共享关系或全站用量。
      const branchPreview = req.query.view === 'branch-list' && config ? {
        mode: stateService.getPreviewModeFor(project.id),
        address: {
          workerPort: config.workerPort, mainDomain: config.mainDomain,
          previewDomain: config.previewDomain || config.rootDomains?.[0],
        },
      } : undefined;
      if (req.query.view === 'branch-list' && req.query.projection === 'header') {
        const { id, slug, name, aliasName, gitDefaultBranch, defaultBranch, cloneStatus, resourceChipDisplay } = project;
        res.json({
          id, slug, name, aliasName, gitDefaultBranch, defaultBranch, cloneStatus, resourceChipDisplay, branchPreview,
          cloneError: hasOwnerAccess(req, id) ? project.cloneError : undefined,
          branchCount: previewBranchesFor(project).length,
        });
        return;
      }
      const summary = maskProjectSummary(req, toSummary(project, statsFor(project), resourceUsageLookup().get(project.id) || null));
      summary.repoSharing = repoSharingFor(req, project);
      // CDS-CLI-007 / #551 (a)：识别"半成品"项目（cloneStatus=error 或 git
      // 项目缺 repoPath）并在响应里附 recovery 指引，避免 Agent 反复尝试
      // clone 却拿不到具体下一步。这里只读不写，不会引入额外副作用。
      let recovery: { state: string; nextActions: string[]; hint: string } | undefined;
      if (!isScopedHuman(req) && project.gitRepoUrl && project.cloneStatus === 'error') {
        recovery = {
          state: 'clone_failed',
          nextActions: [
            `POST /api/projects/${project.id}/clone — 直接重试，CDS 会清理残留目录后重新 git clone`,
            `DELETE /api/projects/${project.id} — 如果该项目无法恢复且不需要保留`,
          ],
          hint: project.cloneError
            ? `上次 clone 失败原因：${project.cloneError}`
            : '上次 clone 失败但未记录详细原因；重试一次会暴露完整 stderr。',
        };
      } else if (!isScopedHuman(req) && project.gitRepoUrl && !project.repoPath) {
        // #551 (a) 旧项目场景：git 项目但 repoPath 为空。clone 端点会自动 backfill。
        const reposBase = config?.reposBase;
        recovery = {
          state: 'legacy_no_repo_path',
          nextActions: [
            `POST /api/projects/${project.id}/clone — 服务端会自动派生 repoPath 并 clone`,
          ],
          hint: reposBase
            ? `该项目可能在 reposBase 配置之前创建。CDS 当前 reposBase=${reposBase}，clone 时会自动 backfill repoPath=${reposBase}/${project.id}。`
            : 'CDS 仍未配置 reposBase，请先在 .cds.env 设置 CDS_REPOS_BASE 后重试。',
        };
      }
      res.json({ ...summary, skillMaintenance: legacySkillPreflight(req),
        ...(recovery ? { recovery } : {}), ...(branchPreview ? { branchPreview } : {}) });
    } catch (err) {
      const msg = (err as Error)?.message || String(err);
      // eslint-disable-next-line no-console
      console.error(`[projects] GET /api/projects/${req.params.id} failed:`, err);
      res.status(500).json({
        error: 'project_detail_failed',
        message: `项目详情读取失败: ${msg}`,
      });
    }
  });

  // GET /api/projects/:id/recent-auto-deploys?limit=N — webhook 自动部署最近 N 条
  //
  // 用户痛点(2026-05-04 UX 验证):"GitHub 关联"卡片只显示 "已关联 / 自动部署
  // 开启",**没有"它真的在工作"的证据**。webhook_delivery_logs 集合还没落地,
  // 但已有数据可以推断:branch.githubInstallationId 非空 = 由 webhook 创建,
  // 按 lastDeployAt 排序就是最近自动部署。
  router.get('/projects/:id/recent-auto-deploys', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }
    const limit = Math.max(1, Math.min(20, parseInt(String(req.query.limit || '5'), 10) || 5));
    const branches = stateService.getBranchesForProject(project.id);
    const autoDeployed = branches
      .filter((b) => typeof b.githubInstallationId === 'number')
      .map((b) => ({
        branchId: b.id,
        branch: b.branch,
        status: b.status,
        lastDeployAt: b.lastDeployAt || b.createdAt,
        installationId: b.githubInstallationId,
      }))
      .sort((l, r) => new Date(r.lastDeployAt || 0).getTime() - new Date(l.lastDeployAt || 0).getTime())
      .slice(0, limit);
    res.json({
      projectId: project.id,
      total: branches.filter((b) => typeof b.githubInstallationId === 'number').length,
      items: autoDeployed,
    });
  });

  // ── 2026-04-27 边界整理（.claude/rules/scope-naming.md）：
  // 把 preview-mode / comment-template 提到 RESTful per-project 路径。
  // 老路径 /api/preview-mode、/api/comment-template 保留兼容（不在此处），
  // 但响应里加 deprecation 字段提醒前端切到这两条新路由。
  // ──

  router.get('/projects/:id/preview-mode', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }
    res.json({ mode: stateService.getPreviewModeFor(req.params.id) });
  });

  router.put('/projects/:id/preview-mode', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }
    const { mode } = (req.body || {}) as { mode?: string };
    if (mode !== 'simple' && mode !== 'port' && mode !== 'multi') {
      res.status(400).json({ error: "mode 必须是 'simple' | 'port' | 'multi'" });
      return;
    }
    stateService.setProjectPreviewMode(req.params.id, mode);
    stateService.save();
    const labels: Record<string, string> = { simple: '简洁', port: '端口直连', multi: '子域名' };
    res.json({ message: `预览模式已切换为：${labels[mode]}`, mode });
  });

  // ── 项目 Agent 角色声明 ──
  //
  // 上手助手生成上手包时把角色写到这里，项目选择列表再读回来显示。
  // 纯展示用途，不参与鉴权；写入受本文件顶部的 /projects/:id 路由级门卫保护。

  router.get('/projects/:id/agent-profile', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }
    res.json({ ok: true, profile: stateService.getProjectAgentProfile(req.params.id) });
  });

  router.put('/projects/:id/agent-profile', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }
    const body = (req.body || {}) as Partial<ProjectAgentProfile>;
    const roles: ProjectAgentProfile['role'][] = ['pm', 'owner', 'domain-expert', 'dev', 'qa'];
    const experiences: ProjectAgentProfile['experience'][] = ['newcomer', 'experienced'];
    if (!roles.includes(body.role as ProjectAgentProfile['role'])) {
      res.status(400).json({ error: 'invalid_role', message: `role 必须是：${roles.join(' | ')}` });
      return;
    }
    if (!experiences.includes(body.experience as ProjectAgentProfile['experience'])) {
      res.status(400).json({
        error: 'invalid_experience',
        message: `experience 必须是：${experiences.join(' | ')}`,
      });
      return;
    }
    // 技能只作展示，长度和内容都设上限，避免一次声明把项目记录撑大。
    const skills = Array.isArray(body.skills)
      ? body.skills
        .filter((key): key is string => typeof key === 'string' && /^[a-z0-9-]{1,64}$/.test(key))
        .slice(0, 40)
      : [];
    const cardTitle = typeof body.cardTitle === 'string' ? body.cardTitle.slice(0, 40) : undefined;
    const profile: ProjectAgentProfile = {
      role: body.role as ProjectAgentProfile['role'],
      experience: body.experience as ProjectAgentProfile['experience'],
      skills,
      ...(cardTitle ? { cardTitle } : {}),
      declaredAt: new Date().toISOString(),
      source: 'agent-starter',
    };
    if (!stateService.setProjectAgentProfile(req.params.id, profile)) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }
    stateService.save();
    res.json({ ok: true, profile });
  });

  /**
   * 分支列表的自定义分组（2026-09-29）：项目级、项目内所有人共享一套。
   *
   * PUT 整体替换并带乐观并发：请求里的 baseUpdatedAt 是客户端上次看到的版本，
   * 与服务端当前不一致说明别人刚改过——返回 409 和最新版本，由界面提示后重放，
   * 不让两个人的编辑互相静默覆盖。首次保存 baseUpdatedAt 传 null。
   */
  router.get('/projects/:id/branch-groups', (req, res) => {
    const settings = stateService.getProjectBranchGroups(req.params.id);
    if (!settings) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }
    // 父实例镜像来的项目（预览实例里）只读：分组跟着镜像刷新走，这里改了父实例收不到、下次刷新还会被盖掉。
    const readOnly = Boolean(stateService.getProject(req.params.id)?.mirror);
    res.json({ ok: true, ...settings, readOnly });
  });

  // 同一项目的分组写入排成一条链：落盘要 await，期间第二个请求若先读到还没确认落盘的新版本、
  // 而前一个随后失败回滚，就会把第二个的结果一起冲掉（Codex P1，PR #1647）。
  const branchGroupWriteChains = new Map<string, Promise<void>>();
  // 整份分组每次都整体重发：上限内的合法配置（30 组 × 200 钉入 × 20 条规则）可达数百 KB，
  // 超过全局 100kb 的 JSON 上限会在进路由前就被 413，之后这个项目再也改不了分组（Codex P2，PR #1647）。
  // 全局解析器对这条路径放行（server.ts），这里用自带的解析器，上限按最大合法配置留足余量。
  const branchGroupsJsonParser = express.json({ limit: BRANCH_GROUPS_BODY_LIMIT });
  router.put('/projects/:id/branch-groups', branchGroupsJsonParser, (req, res) => {
    // 按解析后的项目 id 分队：同一项目用 id 或 slug（大小写不同）访问时必须进同一条队（Codex P2，PR #1647）
    const key = stateService.getProject(req.params.id)?.id ?? String(req.params.id);
    // 排队期间客户端已断开（放弃或重试）：轮到它时直接跳过，不让死请求占着队列等满一轮落盘超时（Codex P2，PR #1647）
    let abandoned = false;
    res.on('close', () => { if (!res.writableEnded) abandoned = true; });
    const previous = branchGroupWriteChains.get(key) || Promise.resolve();
    const run = previous.then(() => (abandoned ? undefined : putBranchGroups(req, res))).catch((err) => {
      console.error('[branch-groups] 保存分组时出现未处理的异常', err);
      if (!res.headersSent) res.status(500).json({ error: 'persist_failed', message: '分组没有保存：服务端出错，请稍后重试' });
    });
    branchGroupWriteChains.set(key, run);
    void run.finally(() => {
      if (branchGroupWriteChains.get(key) === run) branchGroupWriteChains.delete(key);
    });
  });

  async function putBranchGroups(req: import('express').Request, res: import('express').Response): Promise<void> {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }
    if (project.mirror) {
      res.status(409).json({
        error: 'mirror_read_only',
        message: '这是从父实例镜像来的只读项目，分组要在父实例上改；这里改了父实例收不到，下次镜像刷新也会被覆盖',
      });
      return;
    }
    const mismatch = assertProjectAccess(
      req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } },
      project.id,
    );
    if (mismatch) {
      res.status(mismatch.status).json(mismatch.body);
      return;
    }
    const body = (req.body || {}) as { groups?: unknown; baseUpdatedAt?: unknown };
    // 整份替换共享的分组，版本号必须带：不带就跳过并发检查，等于允许静默覆盖别人刚存的修改
    // （Codex P2，PR #1647）。第一次保存（还没有分组）显式传 null。
    if (!Object.prototype.hasOwnProperty.call(body, 'baseUpdatedAt')
      || (body.baseUpdatedAt !== null && typeof body.baseUpdatedAt !== 'string')) {
      res.status(400).json({
        error: 'validation',
        field: 'baseUpdatedAt',
        message: '缺少 baseUpdatedAt：填上读取分组时拿到的 updatedAt，第一次保存（还没有分组）填 null',
      });
      return;
    }
    const current = stateService.getProjectBranchGroups(project.id);
    const normalized = normalizeBranchGroups(body.groups);
    // 提交的内容与已存的完全相同（归一化后比较）：不写、不推进版本号、不改修改人，直接回当前版本。
    // 否则 Agent 直接调接口的空保存会凭空推进版本号，让别人并发的真实修改撞 409、修改记录谎称改过；
    // 成功响应丢了之后原样重试（带着旧 baseUpdatedAt）也会被判冲突——而那份内容其实已经是现状（Codex P2，PR #1647）。
    if (normalized.ok && current && JSON.stringify(normalized.groups) === JSON.stringify(current.groups)) {
      res.json({ ok: true, unchanged: true, ...current });
      return;
    }
    if ((body.baseUpdatedAt ?? null) !== (current?.updatedAt ?? null)) {
      res.status(409).json({
        error: 'stale',
        message: '分组刚被别人改过，已返回最新版本；请在最新版本上重新修改',
        latest: current,
      });
      return;
    }
    if (!normalized.ok) {
      res.status(400).json({ error: 'validation', field: normalized.field, message: normalized.message });
      return;
    }
    // 修改人：Agent / 系统调用记执行者（ai:<name> / system:<x>）；真人优先记登录名，编辑器里好认。
    // 按服务端鉴权盖下的凭据标记判定 Agent，而不是再去认请求头的各种写法：CDS 签发的两种 Agent Key
    // （项目级 cdsp_ → cdsProjectKey，全局 cdsg_ → cdsAccess）无论用哪种头传来，鉴权通过后都会盖上。
    // 通用 actor 解析只认 x-ai-access-key / x-cds-ai-token 两个头，其余写法会被记成真人（Codex P2 两条，PR #1647）；
    // 让通用解析认全所有凭据写法是全局改动，记在 debt.cds.md。
    // 身份只认服务端鉴权盖下的标记，不认调用方自己带的请求头：`x-cds-trigger` / `x-ai-impersonate`
    // 谁都能加，已登录的真人带上它们就能把修改人伪造成 system:* 或任意 AI（Codex P2，PR #1647）。
    // 所以 Agent / 系统署名只在确有 Agent 凭据时采用（此时 AI 名字取请求头里的自报名，凭据本身已被鉴权）。
    const resolvedActor = resolveActorFromRequest(req as any);
    const authStamps = req as unknown as { cdsProjectKey?: unknown; cdsAccess?: unknown };
    const viaAgentKey = Boolean(authStamps.cdsProjectKey || authStamps.cdsAccess);
    const actor = viaAgentKey ? (resolvedActor.startsWith('ai') ? resolvedActor : 'ai') : 'user';
    // CdsUser 上是 githubLogin（本地账号与 username 同值）/ username，没有 login 字段（Codex P2，PR #1647）。
    const cdsUser = (req as unknown as { cdsUser?: { githubLogin?: string; username?: string } }).cdsUser;
    const login = cdsUser?.githubLogin || cdsUser?.username;
    // 版本号必须严格递增：同一毫秒内的两次写入若拿到同一个时间戳，持旧版本的客户端就能绕过 409
    // （Codex P2，PR #1647）。撞上或落后于上一版时顺延 1 毫秒。
    const previousAt = current?.updatedAt ? Date.parse(current.updatedAt) : Number.NaN;
    const nowMs = Date.now();
    const settings = {
      groups: normalized.groups,
      updatedAt: new Date(Number.isFinite(previousAt) && nowMs <= previousAt ? previousAt + 1 : nowMs).toISOString(),
      updatedBy: actor === 'user' && login ? login : actor,
    };
    // 落盘确认之后才回成功：各存储都是延迟写（save 只排队，磁盘 / 数据库错误要到 flush 才浮出来），
    // 只 try save() 会先回 200、再在后台丢数据（Codex P1，PR #1647）。
    // 落盘失败或超时就把内存里的分组与版本号恢复成保存前，否则接口报失败、界面说已撤回，
    // 下一次 GET 或冲突判定却看到这份「没存成」的分组（Codex P2，PR #1647）。
    const previousGroups = project.branchGroups;
    const previousProjectUpdatedAt = project.updatedAt;
    const requestId = String((req as unknown as { cdsRequestId?: string }).cdsRequestId || req.headers['x-cds-request-id'] || '').trim() || null;
    const logFailure = (err: unknown) => {
      // 原始错误只进服务端日志：里面可能有文件路径、数据库细节（Codex P1，PR #1647）
      console.error(`[branch-groups] 项目 ${project.id} 的分组落盘失败（request ${requestId || '-'}）`, err);
    };
    stateService.setProjectBranchGroups(project.id, settings);
    // 记下这次写入盖上的项目时间戳：等落盘期间别的接口（改名、改配置）也可能推进它，
    // 回滚时只在它仍是这次写入的值时才恢复，否则会把别人的更新时间倒拨回去（Codex P2，PR #1647）
    const ownProjectUpdatedAt = stateService.getProject(project.id)?.updatedAt;
    let flushResult: BoundedFlushResult;
    try {
      stateService.save();
      flushResult = await waitForFlushWithTimeout(() => stateService.flush(), branchGroupsFlushTimeoutMs(), logFailure);
    } catch (err) {
      logFailure(err);
      flushResult = 'failed';
    }
    if (flushResult !== 'flushed') {
      const live = stateService.getProject(project.id);
      if (live) {
        if (previousGroups === undefined) delete live.branchGroups;
        else live.branchGroups = previousGroups;
        if (live.updatedAt === ownProjectUpdatedAt) live.updatedAt = previousProjectUpdatedAt;
      }
      // 把恢复后的状态也写一次并等它落盘，覆盖掉可能稍后才落下去的那份新版本。只有这次落盘确认了，
      // 才能对用户说「已恢复」；没确认就如实说存储里是哪一版不确定（Codex P1，PR #1647）。
      let restoreResult: BoundedFlushResult;
      try {
        stateService.save();
        restoreResult = await waitForFlushWithTimeout(() => stateService.flush(), branchGroupsFlushTimeoutMs(), logFailure);
      } catch (err) {
        logFailure(err);
        restoreResult = 'failed';
      }
      const restored = restoreResult === 'flushed';
      const cause = flushResult === 'timeout' ? '写入存储超时' : '写入存储失败';
      res.status(flushResult === 'timeout' ? 503 : 500).json({
        error: 'persist_failed',
        restored,
        message: restored
          ? `分组没有保存：${cause}，已恢复为保存前的版本，请稍后重试`
          : `分组没有保存：${cause}，恢复为保存前版本的写入也没能确认完成，存储里暂时可能是任一版本；请稍后刷新，以读到的为准`,
        requestId,
      });
      return;
    }
    res.json({ ok: true, ...settings });
  }

  router.get('/projects/:id/comment-template', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }
    const current = stateService.getCommentTemplateFor(req.params.id);
    res.json({
      ok: true,
      body: current?.body || '',
      updatedAt: current?.updatedAt || null,
      isDefault: !current || !current.body,
    });
  });

  router.put('/projects/:id/comment-template', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }
    const { body } = (req.body || {}) as { body?: string };
    if (body !== undefined && typeof body !== 'string') {
      res.status(400).json({ ok: false, message: 'body 必须是字符串' });
      return;
    }
    const trimmedBody = (body ?? '').slice(0, 16 * 1024);
    const settings = { body: trimmedBody, updatedAt: new Date().toISOString() };
    stateService.setProjectCommentTemplate(req.params.id, settings);
    stateService.save();
    res.json({ ok: true, body: settings.body, updatedAt: settings.updatedAt });
  });

  /**
   * PUT /api/projects/:id/paused — 暂停 / 恢复一个项目（2026-06-23）。
   *
   * body: { paused: boolean, reason?: string }
   *
   * 暂停（paused=true）= 冻结整个项目：
   *   - webhook（push/PR/delete/comment）一律忽略（isEventEnabled 闸门）
   *   - 手动 / 自动 deploy 一律 423（branches.ts 兜底闸门）
   *   - reconciler 不再重试该项目的 stale dispatch
   *   - 立即停止该项目所有分支正在运行的容器（释放 CPU/内存）
   * 恢复（paused=false）= 解冻，但**不自动重新部署**（用户手动 deploy）。
   *
   * 容器停止走内部自调 POST /branches/:id/stop（复用全部停止逻辑：远端执行器、
   * 操作租约、归因、计数），fire-and-forget 不阻塞响应——暂停标记本身是同步落库的，
   * 新构建立刻被拦；容器停止由前端轮询反映。
   */
  /**
   * GET /api/projects/:id/scope-options —— 划范围这件事的全部备选。
   *
   * 为的是让界面不要摆一个空文本框。用户面对空框要先想「填什么」、填完还要担心
   * 「填得对不对」，而这两个问题系统本来就有答案：仓库里有哪些目录是可以列的，
   * 每个服务待在哪个目录是能从启动命令看出来的。所以这里一次给全：真实目录清单 +
   * 每个服务的建议 + 建议的依据，界面只需要把建议预勾上。
   */
  router.get('/projects/:id/scope-options', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found', message: `项目 '${req.params.id}' 不存在` });
      return;
    }
    const profiles = stateService.getBuildProfilesForProject(project.id);
    const suggestion = inferProjectScope(profiles);
    res.json({
      repoDirs: listRepoTopLevelDirs(project.id),
      suggestion: suggestion
        ? { scope: suggestion.scope, why: suggestion.why, guessedCount: suggestion.guessedCount }
        : null,
      profiles: profiles.map((profile) => {
        const guess = inferProfileScope(profile);
        const sources = declaredScopeSources(profile);
        return {
          id: profile.id,
          name: profile.name || profile.id,
          // 已声明的与建议的分开给：界面要区分「这是你定过的」和「这是我猜的」，
          // 混成一个值就没法让用户判断该不该信。
          declared: guess?.source === 'declared' ? guess.scope : [],
          suggested: guess && guess.source !== 'declared' ? guess.scope : [],
          why: guess?.why || '',
          // 范围声明在部署模式上时（compose 的 cds.build-scope 带上来的就是这种），
          // 这个对话框写的是 profile 顶层字段，改了也盖不掉模式那份 —— 判定取并集，
          // 于是「清空」清不掉、「改窄」反而变宽。所以这种一律只读，别让界面说谎。
          editable: sources.onDeployModes.length === 0,
          declaredOnDeployModes: sources.onDeployModes,
          // 顶层也声明过时同样要端出去：判定取的是「顶层 ∪ 各模式」的并集，只渲染
          // 模式那一半，顶层那些路径就成了**看不见却照样生效**的声明——用户看着
          // 对话框以为范围就是模式里那几条，实际推到顶层路径照样重建
          // （2026-09-02 Codex P2）。改不了是另一回事，看不见不行。
          declaredOnProfile: sources.onProfile,
        };
      }),
    });
  });

  /**
   * POST /api/projects/:id/scope-options/apply —— 一键采纳建议。
   *
   * 只写那些**自己没声明过**的服务：已经定过的是人做的决定，不能被一次猜覆盖。
   */
  router.post('/projects/:id/scope-options/apply', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found', message: `项目 '${req.params.id}' 不存在` });
      return;
    }
    const profiles = stateService.getBuildProfilesForProject(project.id);
    const suggestion = inferProjectScope(profiles);
    if (!suggestion || suggestion.guessedCount === 0) {
      res.status(409).json({
        error: 'no_suggestion',
        message: '没有可采纳的建议：要么每个服务都已经声明过范围，要么有服务看不出待在哪个目录。',
      });
      return;
    }
    const applied: Array<{ profileId: string; scope: string[] }> = [];
    for (const entry of suggestion.perProfile) {
      if (!entry.guess || entry.guess.source === 'declared') continue;
      stateService.updateBuildProfile(entry.profileId, { buildScope: entry.guess.scope });
      applied.push({ profileId: entry.profileId, scope: entry.guess.scope });
    }
    stateService.save();
    res.json({ applied, scope: suggestion.scope });
  });

  router.put('/projects/:id/paused', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found', message: `Project '${req.params.id}' does not exist.` });
      return;
    }
    const mismatch = assertProjectAccess(
      req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } },
      project.id,
    );
    if (mismatch) {
      res.status(mismatch.status).json(mismatch.body);
      return;
    }
    const { paused, reason } = (req.body || {}) as { paused?: boolean; reason?: string };
    if (typeof paused !== 'boolean') {
      res.status(400).json({ error: 'validation', field: 'paused', message: 'paused 必须是布尔值' });
      return;
    }
    if (reason !== undefined && typeof reason !== 'string') {
      res.status(400).json({ error: 'validation', field: 'reason', message: 'reason 必须是字符串' });
      return;
    }

    const actor = resolveActorFromRequest(req as any);
    const updated = stateService.setProjectPaused(project.id, paused, {
      by: actor,
      reason: reason?.slice(0, 200),
    });
    if (!updated) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }

    // 收集需要停止的运行分支（仅暂停时）。
    let stoppingBranchIds: string[] = [];
    if (paused) {
      const branches = stateService.getBranchesForProject(project.id);
      stoppingBranchIds = branches
        .filter((b) =>
          Object.values(b.services || {}).some(
            (s) => s.status === 'running' || s.status === 'starting' || s.status === 'building' || s.status === 'restarting',
          ),
        )
        .map((b) => b.id);
    }

    res.json({
      ok: true,
      paused: updated.paused === true,
      pausedAt: updated.pausedAt || null,
      pausedBy: updated.pausedBy || null,
      pauseReason: updated.pauseReason || null,
      stoppingBranches: stoppingBranchIds,
      message: paused
        ? `项目「${updated.aliasName || updated.name}」已暂停，正在停止 ${stoppingBranchIds.length} 个分支的容器。`
        : `项目「${updated.aliasName || updated.name}」已恢复，需手动重新部署分支。`,
    });

    // 暂停：后台停止所有运行容器（不阻塞响应；前端轮询会反映停止结果）。
    if (paused && stoppingBranchIds.length > 0) {
      const masterPort = config?.masterPort;
      if (masterPort) {
        for (const branchId of stoppingBranchIds) {
          void fetch(`http://127.0.0.1:${masterPort}/api/branches/${encodeURIComponent(branchId)}/stop`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-CDS-Internal': '1',
              'X-CDS-Trigger': 'system',
              'X-CDS-Source-Project-Id': project.id,
              'X-CDS-Source-Branch-Id': branchId,
            },
            body: JSON.stringify({ reason: '项目已暂停，自动停止容器' }),
          }).catch((err) => {
            // eslint-disable-next-line no-console
            console.warn(`[project-pause] stop ${branchId} failed: ${(err as Error).message}`);
          });
        }
      } else {
        // eslint-disable-next-line no-console
        console.warn('[project-pause] masterPort 未配置，跳过容器停止（暂停标记已生效）');
      }
    }
  });

  /**
   * GET /api/cds-system/resource-usage — 项目级资源占用排行（2026-06-23）。
   *
   * 系统级运维视图：把最近一次采样快照（每项目 CPU/内存/运行容器 + 近 1h/24h
   * 构建频次）join 上项目名与暂停状态，前端据此排序揪出「CPU 大户 / 反复构建大户」
   * 并一键暂停。返回 sampledAt=null 表示采样器尚未产出首个快照（刚启动）。
   */
  router.get('/cds-system/resource-usage', (_req, res) => {
    const snapshot = getLatestResourceUsage();
    const projectById = new Map(stateService.getProjects().map((p) => [p.id, p]));
    const rows = (snapshot?.projects || []).map((usage) => {
      const project = projectById.get(usage.projectId);
      return {
        ...usage,
        name: project ? project.aliasName || project.name : usage.projectId,
        paused: project?.paused === true,
      };
    });
    res.json({
      sampledAt: snapshot?.sampledAt ?? null,
      intervalMs: snapshot?.intervalMs ?? null,
      totals: snapshot?.totals ?? { cpuPercent: 0, memUsedMB: 0, runningContainers: 0 },
      projects: rows,
    });
  });

  // 项目级：对已存在项目按基建目录(infra-catalog SSOT)应用预设，生成真随机密码 +
  // 自动注入连接环境变量(与一键部署同一条 applyInfraPresets 路径)。拓扑页「新增基础设施」
  // 选预设时走这里，而不是手填 change-me 占位。custom 镜像仍走 POST /api/infra。
  router.post('/projects/:id/infra-presets', async (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }
    // 创建基础设施会生成密码并写入项目环境变量,属于项目级写操作。项目级 key 不得跨项目应用预设。
    const mismatch = assertProjectAccess(
      req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } },
      project.id,
    );
    if (mismatch) {
      res.status(mismatch.status).json(mismatch.body);
      return;
    }
    const body = (req.body || {}) as { presetIds?: unknown; infraConfigs?: unknown; infraExtra?: unknown; initializeStorage?: unknown };
    if(body.initializeStorage!==undefined && body.initializeStorage!=='new-only'){res.status(400).json({error:'storage_provision_input_invalid'});return}
    const presetIds = (Array.isArray(body.presetIds) ? body.presetIds : [])
      .filter((id): id is string => typeof id === 'string');
    if (presetIds.length === 0) {
      res.status(400).json({ error: 'presetIds 必须是非空字符串数组（基建目录 id，见 GET /api/infra/catalog）' });
      return;
    }
    const unknown = presetIds.filter((id) => !INFRA_PRESETS.has(id));
    if (unknown.length > 0) {
      res.status(400).json({ error: `未知基建预设: ${unknown.join(', ')}（见 GET /api/infra/catalog）` });
      return;
    }
    // The catalog UI already authorizes creation of fresh preset resources.
    // Absence of the optional flag must not publish unallocated stable storage.
    const allocated:string[]=[];
    const instance=config?.storageInstanceId,repoRoot=config?.repoRoot,identity=JSON.stringify([project.id,project.slug,project.legacyFlag]);
    const assertCurrent=()=>{
      if(req.aborted||res.destroyed||assertProjectAccess(req as any,project.id)||stateService.getProject(project.id)!==project||project.paused
        ||JSON.stringify([project.id,project.slug,project.legacyFlag])!==identity||config?.storageInstanceId!==instance||config?.repoRoot!==repoRoot)throw new Error('storage_provision_unconfirmed');
    };
    try {
      const applied = await applyInfraPresets(project,presetIds,parseInfraConfigs(body.infraConfigs),parseInfraExtra(body.infraExtra),{assertCurrent,allocated,strictFresh:body.initializeStorage==='new-only'});
      const services = stateService.getInfraServicesForProject(project.id).filter((s) => applied.includes(s.id));
      res.json({applied,services,storageMode:allocated.length?'allocated':'not-required'});
    } catch {
      res.status(409).json({error:'storage_provision_unconfirmed',allocated,recoveryRequired:true});
    }
  });

  // 试运行验证(配置闭环):用一次性容器在真实仓库上测「镜像 + 启动命令 + 端口」能否跑通。
  // 验证 → 流式日志 → 不行就地改命令/镜像 → 再验证 → 绿灯才正式部署。容器跑完即销毁,临时目录清理。
  router.post('/validate-runtime', async (req, res) => {
    // 安全(PR #711 P1):本接口在"项目创建前"用服务器级 GitHub Device Flow 凭据克隆任意
    // gitRepoUrl + 跑任意 command + 回流容器日志。项目级 agent key 没有可授权的目标项目/仓库,
    // 放行等于让低权限 key 借服务器凭据克隆并 cat 出任意私有仓库内容。故仅管理员/控制台会话
    // 或全权 'all' 全局 key 可调用;项目级 cdsp_ 与带作用域的 cdsg_ 一律 403(Codex P1)。
    {
      const guard = assertUnscopedAdmin(req as unknown as { cdsProjectKey?: unknown; cdsAccess?: { keyId: string; access: AgentKeyAccess } });
      if (guard) { res.status(guard.status).json(guard.body); return; }
    }
    const body = (req.body || {}) as { gitRepoUrl?: string; gitRef?: string; image?: string; command?: string; port?: number };
    const gitRepoUrl = (body.gitRepoUrl || '').trim();
    const gitRef = (body.gitRef || '').trim();
    const image = (body.image || '').trim();
    const command = (body.command || '').trim();
    const port = Number(body.port) || 0;
    const q = (s: string) => `'${String(s).replace(/'/g, `'\\''`)}'`;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: string, data: unknown): void => { try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* client gone */ } };
    const logTail: string[] = [];
    const log = (line: string): void => { logTail.push(line); if (logTail.length > 80) logTail.shift(); send('log', { line }); };
    // 失败时从日志里认出常见根因,把"退出码 X"升级成可操作的提示。
    const diagnose = (): string => {
      const t = logTail.join('\n');
      if (/Could not read package\.json|ENOENT.*package\.json|no such file.*package\.json/i.test(t)) return ' 提示:/app 里没有 package.json——可能不是 Node 项目,或代码在子目录(把命令改成 cd 子目录 && ...)。';
      if (/Could not open requirements|requirements\.txt.*No such file|No such file.*requirements/i.test(t)) return ' 提示:没找到 requirements.txt——可能不是 Python 项目,或代码在子目录。';
      if (/no Go files in/i.test(t)) return ' 提示:/app 下没有 Go 主包——代码可能在子目录(cd 子目录 && go run .),或这不是 Go 项目。';
      if (/MSB1003|NETSDK\d|Specify a project or solution|no project or solution/i.test(t)) return ' 提示:.NET 没找到工程文件或 SDK 版本不匹配——核对镜像 SDK 版本与代码目录。';
      if (/EADDRINUSE|address already in use/i.test(t)) return ' 提示:端口被占用,换个端口试试。';
      if (/not found|command not found/i.test(t)) return ' 提示:镜像里缺这个命令/工具链——换一个自带它的镜像。';
      return '';
    };

    if (!gitRepoUrl) { send('error', { message: '试运行需要 Git 仓库 URL——要在真实代码上测命令。请先在上面填仓库地址。' }); res.end(); return; }
    if (!image) { send('error', { message: '请填 Docker 镜像(或在运行环境选一个具体运行时带出镜像)。' }); res.end(); return; }
    if (!command) { send('error', { message: '请填启动命令(或选具体运行时带出默认命令)。' }); res.end(); return; }
    if (gitRef && !isSafeGitRef(gitRef)) { send('error', { message: `分支名不合法: ${gitRef}` }); res.end(); return; }

    // 私有仓库:复用正式 clone 路径的 Device Flow token 注入(_injectGithubTokenIfPossible),
    // 否则从 GitHub 选择器选了私有库的用户在创建项目前根本跑不了试运行。maskTok 用于把日志里
    // 可能出现的 token 脱敏(git 自身一般会脱敏,这里是纵深防御)。
    const deviceToken = stateService.getGithubDeviceAuth(requestUserId(req))?.token;
    const authedCloneUrl = _injectGithubTokenIfPossible(gitRepoUrl, deviceToken);
    const maskTok = (s: string): string => (deviceToken ? s.split(deviceToken).join('***') : s);
    const token = randomBytes(5).toString('hex');
    const containerName = `cds-validate-${token}`;
    const baseDir = nodePath.join(nodeOs.tmpdir(), `cds-validate-${token}`);
    const cloneDir = nodePath.join(baseDir, 'app');
    const cleanup = async (): Promise<void> => {
      try { await shell.exec(`docker rm -f ${containerName} 2>/dev/null`, { timeout: 20000 }); } catch { /* noop */ }
      try { nodeFs.rmSync(baseDir, { recursive: true, force: true }); } catch { /* noop */ }
    };

    try {
      send('step', { step: 'clone', status: 'running', title: '浅克隆仓库…' });
      const cloneRes = await shell.exec(`git clone --depth 1 ${gitRef ? `--branch ${q(gitRef)} ` : ''}${q(authedCloneUrl)} ${q(cloneDir)}`, { timeout: 120000 });
      if (cloneRes.exitCode !== 0) {
        send('step', { step: 'clone', status: 'error', title: '克隆失败' });
        log(maskTok(combinedOutput(cloneRes)).slice(-1500));
        send('result', { verdict: 'fail', summary: '仓库克隆失败——检查 URL / 分支 / 访问权限。' });
        await cleanup(); res.end(); return;
      }
      send('step', { step: 'clone', status: 'done', title: '克隆完成' });

      send('step', { step: 'pull', status: 'running', title: `拉取镜像 ${image}…` });
      const pullRes = await shell.exec(`docker pull ${q(image)}`, { timeout: 240000 });
      if (pullRes.exitCode !== 0) {
        send('step', { step: 'pull', status: 'error', title: '拉取镜像失败' });
        log(combinedOutput(pullRes).slice(-1500));
        send('result', { verdict: 'fail', summary: `镜像 ${image} 拉取失败——检查镜像名是否正确。` });
        await cleanup(); res.end(); return;
      }
      send('step', { step: 'pull', status: 'done', title: '镜像就绪' });

      send('step', { step: 'run', status: 'running', title: '创建容器 + 装载代码(docker cp)…' });
      // 用 sh -c(不是 sh -lc):login shell 会重置 PATH,导致 golang/rust 等把工具放 ENV PATH 的镜像 "go: not found"。
      const createRes = await shell.exec(
        `docker create ${DOCKER_LOG_LIMIT_FLAGS.join(' ')} --name ${containerName} --label cds.validate=1 --memory=1536m --cpus=1.5 ${workloadCgroupFlags().map((f) => `${f} `).join('')}${port ? `-e PORT=${port} ` : ''}${q(image)} sh -c ${q(`cd /app && ${command}`)}`,
        { timeout: 30000 },
      );
      if (createRes.exitCode !== 0) {
        send('step', { step: 'run', status: 'error', title: '容器创建失败' });
        log(combinedOutput(createRes).slice(-1500));
        send('result', { verdict: 'fail', summary: '容器无法创建——多半是镜像名或命令格式问题。' });
        await cleanup(); res.end(); return;
      }
      // 关键:用 docker cp 把克隆好的代码拷进 /app,而不是 bind-mount。容器化 CDS 用宿主 docker socket 时,
      // `-v 主机路径` 指向的是宿主机文件系统(空的),挂进去是空目录 → 所有真实仓库都 "找不到 package.json"。
      // docker cp 由 docker CLI 直接从 CDS 容器内读文件流给目标容器,不依赖宿主路径一致性。
      const cpRes = await shell.exec(`docker cp ${q(cloneDir)} ${containerName}:/`, { timeout: 90000 });
      if (cpRes.exitCode !== 0) {
        send('step', { step: 'run', status: 'error', title: '装载代码失败' });
        log(combinedOutput(cpRes).slice(-1500));
        send('result', { verdict: 'fail', summary: '代码装载进容器失败。' });
        await cleanup(); res.end(); return;
      }
      const startRes = await shell.exec(`docker start ${containerName}`, { timeout: 30000 });
      if (startRes.exitCode !== 0) {
        send('step', { step: 'run', status: 'error', title: '容器启动失败' });
        log(combinedOutput(startRes).slice(-1500));
        send('result', { verdict: 'fail', summary: '容器无法启动。' });
        await cleanup(); res.end(); return;
      }
      send('step', { step: 'run', status: 'done', title: '容器已启动,跟踪日志 + 端口探活(最多 150s,有结论就提前结束)…' });
      const startedAt = Date.now();
      const MAX_MS = 150000;

      const inspectState = async (): Promise<{ running: boolean; exitCode: number }> => {
        const r = await shell.exec(`docker inspect -f '{{.State.Running}} {{.State.ExitCode}}' ${containerName}`, { timeout: 8000 });
        const [run, ec] = (r.stdout || '').trim().split(/\s+/);
        return { running: run === 'true', exitCode: Number(ec || '0') };
      };
      const probePort = async (): Promise<boolean> => {
        if (!port) return false;
        const hex = port.toString(16).toUpperCase().padStart(4, '0');
        // 首选 /proc/net/tcp:任何 Linux 容器都有,不依赖镜像里有没有 wget/curl(slim/distroless 常没有,
        // 否则像 python:slim 跑 Flask 明明起来了却被误判"端口未响应")。st=0A 表示 LISTEN。
        const proc = await shell.exec(`docker exec ${containerName} sh -c ${q('cat /proc/net/tcp /proc/net/tcp6 2>/dev/null')}`, { timeout: 8000 }).catch(() => null);
        if (proc && proc.exitCode === 0) {
          for (const line of (proc.stdout || '').split('\n')) {
            const cols = line.trim().split(/\s+/);
            if (cols.length >= 4 && (cols[1] || '').toUpperCase().endsWith(`:${hex}`) && cols[3] === '0A') return true;
          }
        }
        // 兜底:镜像若带 wget/curl,再做一次真实 HTTP 请求
        const http = await shell.exec(
          `docker exec ${containerName} sh -c ${q(`(wget -qO- -T2 http://127.0.0.1:${port} >/dev/null 2>&1 || curl -sf -m2 http://127.0.0.1:${port} >/dev/null 2>&1) && echo CDSPORTOK || true`)}`,
          { timeout: 8000 },
        ).catch(() => null);
        return Boolean(http && (http.stdout || '').includes('CDSPORTOK'));
      };

      let verdict: 'pass' | 'warn' | 'fail' | null = null;
      let summary = '';
      await new Promise<void>((resolve) => {
        const proc = spawn('docker', ['logs', '-f', containerName], { stdio: ['ignore', 'pipe', 'pipe'] });
        const onData = (b: Buffer): void => { for (const line of b.toString().split('\n')) { if (line.trim()) log(line); } };
        proc.stdout.on('data', onData);
        proc.stderr.on('data', onData);
        let stopped = false;
        const finish = (): void => { if (stopped) return; stopped = true; clearTimeout(timer); clearInterval(poll); try { proc.kill('SIGKILL'); } catch { /* noop */ } resolve(); };
        const timer = setTimeout(finish, MAX_MS);
        const poll = setInterval(() => { void (async (): Promise<void> => {
          try {
            const st = await inspectState();
            if (!st.running) {
              verdict = st.exitCode === 0 ? 'warn' : 'fail';
              summary = st.exitCode === 0
                ? '命令跑完就退出了——若这是常驻服务说明它没起住(可能少了 serve/start);若只是一次性构建则正常。'
                : `命令以退出码 ${st.exitCode} 失败——照上面日志改命令或镜像后再试一次。`;
              finish();
              return;
            }
            if (port && (await probePort())) {
              verdict = 'pass';
              summary = `容器常驻且端口 ${port} 已响应——这套配置能跑通。`;
              finish();
            }
          } catch { /* 容器可能正忙,继续等 */ }
        })(); }, 5000);
        proc.on('close', () => finish());
        proc.on('error', () => finish());
      });

      send('step', { step: 'probe', status: 'running', title: '复核容器状态 + 端口…' });
      if (verdict === null) {
        const st = await inspectState();
        if (st.running) {
          const portOk = await probePort();
          verdict = portOk ? 'pass' : 'warn';
          summary = portOk
            ? `容器常驻且端口 ${port} 已响应——这套配置能跑通。`
            : (port ? `容器还活着没崩,但端口 ${port} 暂未响应(可能仍在安装/构建,或端口填错)。看上面日志确认,需要就改端口再试。` : '容器常驻未崩(没填端口,跳过端口探活)。');
        } else {
          verdict = st.exitCode === 0 ? 'warn' : 'fail';
          summary = st.exitCode === 0 ? '命令跑完就退出了——常驻服务的话说明没起住。' : `命令以退出码 ${st.exitCode} 失败——照日志改命令/镜像后再试。`;
        }
      }
      send('step', { step: 'probe', status: verdict === 'pass' ? 'done' : 'warning', title: '检查完成' });
      send('result', { verdict, summary: verdict === 'pass' ? summary : summary + diagnose(), elapsedMs: Date.now() - startedAt });
    } catch (err) {
      send('error', { message: (err as Error).message });
    } finally {
      await cleanup();
      try { res.end(); } catch { /* noop */ }
    }
  });

  type DetectedRuntimeService = {
    id: string;
    name: string;
    role: 'frontend' | 'backend' | 'worker';
    runtime: string;
    dockerImage: string;
    command: string;
    port: number;
    summary?: string;
    stack?: string;
    confidence?: number;
    signals?: string[];
    databaseInit?: ReturnType<typeof detectDatabaseInitialization>[number] | null;
    databaseInitCandidates?: ReturnType<typeof detectDatabaseInitialization>;
    manualSetupRequired?: boolean;
  };

  type DetectedRuntimeConfig = {
    services: DetectedRuntimeService[];
    infraPresets: string[];
  };

  function inferRuntimeFromProfile(profile: { dockerImage?: string; command?: string }): string {
    const command = (profile.command || '').trim();
    const text = `${profile.dockerImage || ''} ${command}`.toLowerCase();
    if (text.includes('dotnet') || text.includes('aspnet')) return 'dotnet';
    if (text.includes('node') || text.includes('pnpm') || text.includes('npm ') || text.includes('vite')) return 'node';
    if (text.includes('python') || text.includes('pip ')) return 'python';
    if (text.includes('maven') || text.includes('java ')) return 'java';
    if (text.includes('golang') || /\bgo\s+(run|build|mod)\b/.test(text)) return 'go';
    if (text.includes('rust') || text.includes('cargo ')) return 'rust';
    if (text.includes('php')) return 'php';
    if (!command) return 'dockerfile';
    return 'custom';
  }

  function quoteShellPath(value: string): string {
    if (/^[A-Za-z0-9_./-]+$/.test(value)) return value;
    return `'${value.replace(/'/g, `'\\''`)}'`;
  }

  function commandFromProfile(profile: { command?: string; workDir?: string }): string {
    const command = (profile.command || '').trim();
    if (!command) return '';
    const workDir = (profile.workDir || '.').trim().replace(/^\.\//, '');
    if (!workDir || workDir === '.') return command;
    return `cd ${quoteShellPath(workDir)} && ${command}`;
  }

  function roleFromProfile(profile: { pathPrefixes?: string[]; readinessProbe?: { noHttp?: boolean } }): 'frontend' | 'backend' | 'worker' {
    if (profile.readinessProbe?.noHttp) return 'worker';
    const prefixes = profile.pathPrefixes || [];
    if (prefixes.some((prefix) => prefix === '/' || prefix === '/*')) return 'frontend';
    return 'backend';
  }

  function detectedRuntimeConfigFromCdsCompose(repoDir: string): DetectedRuntimeConfig {
    const composePath = ['cds-compose.yml', 'cds-compose.yaml']
      .map((file) => nodePath.join(repoDir, file))
      .find((file) => nodeFs.existsSync(file));
    if (!composePath) return { services: [], infraPresets: [] };
    const parsed = parseCdsCompose(nodeFs.readFileSync(composePath, 'utf-8'));
    if (!parsed) return { services: [], infraPresets: [] };
    const infraPresets = parsed.infraServices
      .map((service) => service.id)
      .filter((id) => INFRA_PRESETS.has(id));
    const services = parsed.buildProfiles.map((profile) => ({
      id: slugifyName(profile.id),
      name: profile.name || profile.id,
      role: roleFromProfile(profile),
      runtime: inferRuntimeFromProfile(profile),
      dockerImage: profile.dockerImage || '',
      command: commandFromProfile(profile),
      port: profile.containerPort || 8080,
      summary: `[${nodePath.basename(composePath)}] ${profile.id} · ${profile.dockerImage}`,
      stack: 'compose',
      confidence: 0.95,
      signals: [nodePath.basename(composePath), `services.${profile.id}`],
      databaseInit: null,
      databaseInitCandidates: [],
      manualSetupRequired: false,
    }));
    return { services, infraPresets };
  }

  // 波5 无 Agent 接入:把「扫描一个目录 → 返回检测到的应用服务」抽成共享纯逻辑,
  // 供 3 处复用:detect-runtime(URL 浅克隆后扫)、detect-preview(扫项目已 clone 的
  // worktree,不再重复克隆)、以及未来的 onboarding 向导。只读,不写任何状态。
  const stackToRuntime: Record<string, string> = { nodejs: 'node', python: 'python', go: 'go', rust: 'rust', java: 'java', php: 'php', dockerfile: 'dockerfile', ruby: 'custom', unknown: 'auto' };
  function buildDetectedServicesFromDir(dir: string) {
    const composeConfig = detectedRuntimeConfigFromCdsCompose(dir);
    const composeServices = composeConfig.services;
    const modules = composeServices.length > 0 ? [] : detectModules(dir);
    const services: DetectedRuntimeService[] = composeServices.length > 0 ? composeServices : modules.map((m, i) => {
      const d = m.detection;
      const sub = m.subPath && m.subPath !== '.' ? m.subPath : '';
      const inner = [d.installCommand, d.suggestedBuildCommand || d.buildCommand, d.suggestedRunCommand || d.runCommand].filter(Boolean).join(' && ');
      const command = sub ? `cd ${sub} && ${inner}` : inner;
      const fw = d.framework || '';
      const isFrontend = /vite|react|vue|svelte|astro/i.test(fw) || (d.stack === 'nodejs' && /\bserve\b|\bdist\b/.test(inner) && !/nest|express|fastify|next/i.test(fw));
      return {
        id: sub ? slugifyName(sub) : (i === 0 ? 'app' : `service-${i + 1}`),
        name: sub || (i === 0 ? '应用服务' : `应用服务 ${i + 1}`),
        role: isFrontend ? 'frontend' : 'backend',
        runtime: stackToRuntime[d.stack] || 'auto',
        dockerImage: d.dockerImage || '',
        command,
        port: d.containerPort || (isFrontend ? 4173 : 8080),
        summary: d.summary,
        stack: d.stack,
        confidence: typeof d.confidence === 'number' ? d.confidence : 0,
        signals: Array.isArray(d.signals) ? d.signals.slice(0, 6) : [],
        databaseInit: d.databaseInit || null,
        databaseInitCandidates: d.databaseInitCandidates || [],
        manualSetupRequired: Boolean(d.manualSetupRequired),
      };
    });
    const databaseInitCandidates = [
      ...detectDatabaseInitialization(dir),
      ...modules.flatMap((m) => m.detection.databaseInitCandidates || []),
    ];
    return {
      services,
      moduleCount: modules.length,
      databaseInit: databaseInitCandidates[0] || null,
      databaseInitCandidates,
      infraPresets: composeConfig.infraPresets,
    };
  }

  // 检测并回填:仓库 URL → 浅克隆 → 复用 detectModules(monorepo 感知)识别栈 → 返回每个模块的建议
  // 服务配置(镜像/命令/端口),前端据此把应用服务一键填好,取代"按运行时猜测的默认",减少第一次点红。
  router.post('/detect-runtime', async (req, res) => {
    // 安全(PR #711 P1 + Codex P1):同 validate-runtime——用服务器级 GitHub 凭据克隆任意仓库。
    // 仅管理员 / 控制台会话或全权 'all' 全局 key 可调用;cdsp_ 与带作用域的 cdsg_ 一律 403。
    {
      const guard = assertUnscopedAdmin(req as unknown as { cdsProjectKey?: unknown; cdsAccess?: { keyId: string; access: AgentKeyAccess } });
      if (guard) { res.status(guard.status).json(guard.body); return; }
    }
    const body = (req.body || {}) as { gitRepoUrl?: string; gitRef?: string };
    const gitRepoUrl = (body.gitRepoUrl || '').trim();
    const gitRef = (body.gitRef || '').trim();
    if (!gitRepoUrl) { res.status(400).json({ error: '需要 Git 仓库 URL 才能检测。' }); return; }
    if (gitRef && !isSafeGitRef(gitRef)) { res.status(400).json({ error: `分支名不合法: ${gitRef}` }); return; }
    const q = (s: string) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    // 私有仓库:同试运行,复用正式 clone 的 Device Flow token 注入(_injectGithubTokenIfPossible)。
    const deviceToken = stateService.getGithubDeviceAuth(requestUserId(req))?.token;
    const authedCloneUrl = _injectGithubTokenIfPossible(gitRepoUrl, deviceToken);
    const maskTok = (s: string): string => (deviceToken ? s.split(deviceToken).join('***') : s);
    const token = randomBytes(5).toString('hex');
    const dir = nodePath.join(nodeOs.tmpdir(), `cds-detect-${token}`);
    try {
      const clone = await shell.exec(`git clone --depth 1 ${gitRef ? `--branch ${q(gitRef)} ` : ''}${q(authedCloneUrl)} ${q(dir)}`, { timeout: 120000 });
      if (clone.exitCode !== 0) { res.status(400).json({ error: '克隆失败——检查 URL / 分支 / 访问权限。', detail: maskTok(combinedOutput(clone)).slice(-400) }); return; }
      res.json(buildDetectedServicesFromDir(dir));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    } finally {
      try { nodeFs.rmSync(dir, { recursive: true, force: true }); } catch { /* noop */ }
    }
  });

  // 波5 无 Agent 接入 — 已 clone 项目的「事后」栈检测(race-free)
  //
  // 背景:autoConfigureClonedProject 里启发式栈扫描默认关闭(避免与 cdscli scan
  // 并发生成 ghost profile)。后果:没有 cds-compose.yml、也没在建项目时勾选应用
  // 服务的项目(如 webhook 自动 clone / 建时未 detect)clone 后停在「保留为手动
  // 配置」空态,纯 UI 用户(产品经理)无路可走。
  //
  // 这里补两条 race-free 路径:preview 只读扫已 clone 的 worktree(不重复克隆、
  // 不写状态),apply 由用户显式确认后才建 profile(用户发起 = 无 ghost race)。

  // GET /api/projects/:id/detect-preview — 只读扫描项目已 clone 的 worktree
  router.get('/projects/:id/detect-preview', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'project_not_found' }); return; }
    const repoRoot = stateService.getProjectSourceRoot(project.id, deps.config?.repoRoot || '');
    if (!repoRoot || !nodeFs.existsSync(repoRoot)) {
      res.status(409).json({ error: 'repo_not_ready', message: '项目仓库尚未克隆完成,暂无法扫描。请等待 clone 完成后重试。' });
      return;
    }
    const existingProfiles = stateService.getBuildProfilesForProject(project.id).length;
    try {
      const result = buildDetectedServicesFromDir(repoRoot);
      res.json({ projectId: project.id, hasProfiles: existingProfiles > 0, existingProfileCount: existingProfiles, ...result });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // POST /api/projects/:id/detect-apply — 用户确认后按检测结果建构建配置(幂等)
  // body: { services: Array<{ id?, name?, runtime, command?, dockerImage?, port? }> }
  router.post('/projects/:id/detect-apply', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'project_not_found' }); return; }
    // 只对「空项目」开放:已有 profile 说明已配置好,再 apply 会撞 id / 造重复。
    // 精确匹配 autoConfigureClonedProject 顶部的 existing.length>0 守门语义。
    const existing = stateService.getBuildProfilesForProject(project.id);
    if (existing.length > 0) {
      res.status(409).json({ error: 'profiles_exist', message: `项目已有 ${existing.length} 个构建配置;如需重配请先在项目设置删除后再检测。` });
      return;
    }
    const body = (req.body || {}) as { services?: Array<Partial<OnboardingService>> };
    const picked = Array.isArray(body.services)
      ? body.services.filter((s) => s && s.runtime && s.runtime !== 'auto' && s.runtime !== 'dockerfile')
      : [];
    if (picked.length === 0) {
      res.status(400).json({ error: 'no_applicable_services', message: '没有可创建的应用服务(需带明确 runtime,dockerfile/auto 走其它路径)。' });
      return;
    }
    const created: BuildProfile[] = [];
    for (const svc of picked) {
      const profile = runtimeProfilePreset(project, svc as OnboardingService);
      if (profile) {
        stateService.addBuildProfile(profile);
        created.push(profile);
      }
    }
    if (created.length === 0) {
      res.status(400).json({ error: 'no_profiles_created', message: '所选服务无法生成构建配置(runtime 不受支持?)。' });
      return;
    }
    stateService.save();
    res.status(201).json({
      projectId: project.id,
      created: created.map((p) => ({ id: p.id, name: p.name, dockerImage: p.dockerImage, command: p.command, containerPort: p.containerPort })),
    });
  });

  // PR_C.4: 项目活动日志（供 UI 渲染时间线 / 浮窗）。
  router.get('/projects/:id/identity-history', (req, res) => {
    if (!isAuthenticatedHuman(req) || isMachineCaller(req)) {
      res.status(403).json({ error: 'human_required', message: '请使用已登录的人类账号查看项目设置记录。' }); return;
    }
    const project = stateService.getProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'project_not_found' }); return; }
    const mismatch = assertProjectAccess(req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } }, project.id);
    if (mismatch) { res.status(mismatch.status).json(mismatch.body); return; }
    if (!canHumanAccessProject(req, stateService, project.id)) {
      res.status(403).json({ error: 'project_forbidden', message: '没有权限查看此项目的设置记录。' }); return;
    }
    const entries = [...(project.identityHistory || [])].reverse();
    const before = typeof req.query.before === 'string' ? req.query.before : '';
    const cursor = before ? entries.findIndex((entry) => entry.id === before) : -1;
    if (before && cursor < 0) { res.status(400).json({ error: 'invalid_cursor', message: '记录位置已失效，请刷新后重试。' }); return; }
    const page = entries.slice(cursor + 1, cursor + 51);
    res.json({ records: page.map(publicIdentityRecord), nextCursor: cursor + 51 < entries.length ? page.at(-1)?.id : null,
      coverage: project.identityHistory?.[0]?.kind === 'created' ? 'since-creation' : 'since-baseline' });
  });

  // limit 默认 50，最大 200（与 ring buffer 上限一致，避免一次拉爆）。
  router.get('/projects/:id/activity-logs', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found' });
      return;
    }
    const limitRaw = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 50;
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 50;
    const sinceIso = typeof req.query.since === 'string' ? req.query.since : undefined;
    const logs = stateService.getActivityLogs(project.id, { limit, sinceIso });
    res.json({ projectId: project.id, logs, total: logs.length });
  });

  // POST /api/projects — real creation (P4 Part 2).
  //
  // Request body: { name, slug?, description?, gitRepoUrl? }
  // Responses:
  //   201 { project }          — success
  //   400 { error: 'validation', field, message }
  //   409 { error: 'duplicate', field }
  //   500 { error: 'docker', message } — docker create failed
  router.post('/projects', async (req, res) => {
    const userCredentialId = (req as unknown as { cdsPrincipal?: { credentialId: string } }).cdsPrincipal?.credentialId;
    if (stateService.getUserCredentials().find(c => c.id === userCredentialId)?.projectIds) {
      res.status(403).json({ error: 'recovery_credential_project_only', message: '恢复凭据只能连接已核对的原项目，不能创建项目。' }); return;
    }
    // 建项目授权判定。注意:单项目作用域的 cdsg_ key 现在也会 stamp cdsProjectKey
    // (作为 cdsp_ 别名继承逐路由防护,见 server.ts stampSingleProjectScope),所以这里
    // **必须先看 cdsAccess**:凡带 cdsAccess 的一律按 access.canCreateProjects 判定,
    // 只有既无 cdsAccess、又有 cdsProjectKey 的「纯 cdsp_ 项目 key」才走 project_key 分支。
    const callerAccess = (req as unknown as { cdsAccess?: { keyId: string; access: AgentKeyAccess } }).cdsAccess;
    if (callerAccess) {
      // cdsg_ 全局 key —— 只有勾了「允许创建新项目」的才放行。存量 key 解析为全权
      // (canCreateProjects:true),故不回归;create-only / all-projects / 单项目+建项目 都能建。
      if (callerAccess.access.canCreateProjects !== true) {
        res.status(403).json({
          error: 'global_key_cannot_create',
          message: '这把全局 Key 未勾选「允许创建新项目」，无权创建项目。请在「签发全局 Key」面板勾选该权限后重签。',
        });
        return;
      }
    } else if ((req as unknown as { cdsProjectKey?: unknown }).cdsProjectKey) {
      // 纯项目级 cdsp_ key —— 绑定单一项目,不得创建新项目。
      res.status(403).json({
        error: 'project_key_cannot_create',
        message: 'Project-scoped Agent Key 无权创建新项目；请改用勾选了「允许创建新项目」的全局 Key，或在 CDS 管理页手动新建。',
      });
      return;
    }

    const body = (req.body || {}) as Partial<{
      name: string;
      slug: string;
      description: string;
      gitRepoUrl: string;
      gitDefaultBranch: string;
      // F11(2026-05-03 沙盒模式)— 当 composeYaml 提供且没 gitRepoUrl 时,
      // 跳过 git clone,直接用 user 提供的 yaml + 可选 projectFiles 在
      // reposBase 本地 init 一个 git 仓库,kind 标 'manual'。
      // 用途:demo / quick-prototype 不需要 push GitHub 就能跑。
      composeYaml: string;
      projectFiles: ProjectFilePayload[];
      autoDetectOnClone: boolean;
      /** 显式确认「和已有项目共用同一个仓库」。不带则遇到已绑定就不绑，只回报实情。 */
      allowSharedRepo: boolean;
      inheritGlobalEnv: boolean;
      infraPresets: string[];
      infraConfigs: Record<string, { dbName?: string; initSql?: string }>;
      infraExtra: Array<{ presetId: string; dbName?: string; initSql?: string }>;
      customEnv: Record<string, string>;
      onboardingRuntime: OnboardingRuntime;
      onboardingDockerImage: string;
      onboardingCommand: string;
      onboardingPort: number;
      onboardingServices: Array<Partial<OnboardingService> & { enabled?: boolean }>;
    }>;

    if (Object.hasOwn(body, 'aliasSlug') || Object.hasOwn(body, 'previewIdentifier')) {
      res.status(400).json({ error: 'obsolete_project_slug_field', field: 'slug',
        message: '项目只保留一个 slug。请刷新设置页面，或改为提交 slug 字段。' });
      return;
    }
    // — Validation —
    const name = (body.name || '').trim();
    if (!name) {
      res.status(400).json({ error: 'validation', field: 'name', message: '项目名称不能为空' });
      return;
    }
    if (name.length > MAX_NAME_LENGTH) {
      res.status(400).json({
        error: 'validation',
        field: 'name',
        message: `项目名称长度不能超过 ${MAX_NAME_LENGTH}`,
      });
      return;
    }

    // P4 Part 18 (Phase E audit fix #9): redact embedded userinfo
    // before persisting. Users who paste tokens in the URL by mistake
    // still get a working project, but the token never hits state.json.
    // Private repo auth should go through the Device Flow token
    // (injected at clone time via _injectGithubTokenIfPossible).
    const rawGitRepoUrl = typeof body.gitRepoUrl === 'string' ? body.gitRepoUrl.trim() : undefined;
    const gitRepoUrl = rawGitRepoUrl ? _redactUrlUserInfo(rawGitRepoUrl) : undefined;
    const creationKey = callerAccess ? stateService.getGlobalAgentKeys().find((key) => key.id === callerAccess.keyId) : undefined;
    if (creationKey?.oneTime) {
      if (creationKey.revokedAt) {
        res.status(403).json({ error: 'bootstrap_consumed', message: '一次建项目授权已失效，请连接原项目。' });
        return;
      }
      const target = creationKey.creationTarget;
      if (!target || name !== target.name || bootstrapRepository(rawGitRepoUrl) !== target.repository) {
        res.status(403).json({ error: 'bootstrap_target_mismatch', message: '本次授权只能创建批准的项目和仓库。请恢复原目标；需要更换目标时重新申请。' });
        return;
      }
    }
    let activeCreations = bootstrapCreations.get(stateService);
    if (!activeCreations) { activeCreations = new Set(); bootstrapCreations.set(stateService, activeCreations); }
    const creationKeyId = creationKey?.oneTime ? creationKey.id : undefined;
    if (creationKeyId && activeCreations.has(creationKeyId)) {
      res.status(409).json({ error: 'bootstrap_in_progress', message: '这条申请正在创建项目，请等待原操作完成，不要重复创建。' });
      return;
    }
    if (creationKeyId) activeCreations.add(creationKeyId);
    try {
    const githubCredentialUserId = requestUserId(req);
    const hasCurrentUserGithubCredential = Boolean(
      githubCredentialUserId && stateService.getGithubDeviceAuth(githubCredentialUserId),
    );
    const repoSlugFromGitUrl = repoNameFromGitRef(gitRepoUrl);

    // Track whether the slug was explicitly supplied by the caller.
    // When the caller leaves slug blank, we derive it from the project
    // git URL's repo name first, then project name, and silently auto-suffix on collision (-2, -3, ...) so
    // pasting a Git URL whose repo name happens to match an existing
    // project just works. When the caller supplies an explicit slug,
    // we keep the strict 409 behaviour so the user knows their pick
    // collided.
    const slugProvidedExplicitly = Boolean((body.slug || '').trim());
    const baseSlug = slugProvidedExplicitly
      ? (body.slug as string).trim().toLowerCase()
      : (repoSlugFromGitUrl || slugifyName(name));
    if (!SLUG_REGEX.test(baseSlug)) {
      res.status(400).json({
        error: 'validation',
        field: 'slug',
        message: 'slug 只能包含小写字母、数字和短横线，且不能以短横线开头或结尾',
      });
      return;
    }
    // 2026-04-22 规则：禁止再用 'default' 作为项目 id，避免和遗留迁移项目冲突，
    // 也避免「default」被当成兜底值到处蔓延（就是用户在抱怨的老问题）。
    if (baseSlug === LEGACY_PROJECT_ID) {
      res.status(400).json({
        error: 'validation',
        field: 'slug',
        message: 'slug 不能为 "default"（保留给遗留迁移占位）。请用项目真实名称的派生 slug，例如 my-app。',
      });
      return;
    }

    const githubRepoFullName = gitRepoUrl ? _githubFullNameFromCloneUrl(gitRepoUrl) : undefined;
    // 一个仓库喂多个项目（2026-09-02）：默认维持既有行为 —— 仓库已被别的项目绑走
    // 时不写绑定，建项目本身照常成功。改成直接报错会打断既有自动化，而静默丢掉
    // 绑定又让用户完全不知道发生了什么，所以取第三条路：**照旧不绑，但把实情
    // 回给调用方**，界面据此当场问「你是要加入，还是填错了仓库」。
    // 调用方明确知道自己在干什么时，带 allowSharedRepo 直接绑上。
    const repoLinkedProjects = githubRepoFullName
      ? stateService.findProjectsByRepoFullName(githubRepoFullName)
      : [];
    const allowSharedRepo = body.allowSharedRepo === true;
    const githubRepoAlreadyLinked = repoLinkedProjects.length > 0 && !allowSharedRepo
      ? repoLinkedProjects[0]
      : undefined;
    const description = typeof body.description === 'string' ? body.description.trim() : undefined;
    const gitDefaultBranch = typeof body.gitDefaultBranch === 'string' && body.gitDefaultBranch.trim()
      ? body.gitDefaultBranch.trim()
      : undefined;
    const autoDetectOnClone = body.autoDetectOnClone === true;
    if (body.inheritGlobalEnv !== undefined && typeof body.inheritGlobalEnv !== 'boolean') {
      res.status(400).json({
        error: 'validation',
        field: 'inheritGlobalEnv',
        message: 'CDS 全局变量继承开关必须是布尔值',
      });
      return;
    }
    const requestedRuntime = typeof body.onboardingRuntime === 'string' && ONBOARDING_RUNTIMES.has(body.onboardingRuntime)
      ? body.onboardingRuntime
      : 'auto';
    const onboardingDockerImage = typeof body.onboardingDockerImage === 'string' ? body.onboardingDockerImage.trim() : '';
    const onboardingCommand = typeof body.onboardingCommand === 'string' ? body.onboardingCommand.trim() : '';
    const onboardingPort = Number.isFinite(body.onboardingPort) && Number(body.onboardingPort) > 0
      ? Number(body.onboardingPort)
      : undefined;
    if (requestedRuntime === 'custom' && (!onboardingDockerImage || !onboardingCommand)) {
      res.status(400).json({
        error: 'validation',
        field: 'onboardingRuntime',
        message: '选择自定义运行环境时必须填写 Docker 镜像和启动命令',
      });
      return;
    }
    const onboardingServices = Array.isArray(body.onboardingServices)
      ? body.onboardingServices
          .filter((service) => service && service.enabled !== false)
          .map((service, index): OnboardingService => {
            const role = service.role === 'frontend' || service.role === 'backend' || service.role === 'worker' || service.role === 'app'
              ? service.role
              : index === 0
                ? 'frontend'
                : 'backend';
            const runtime = typeof service.runtime === 'string' && ONBOARDING_RUNTIMES.has(service.runtime)
              ? service.runtime
              : 'auto';
            return {
              id: typeof service.id === 'string' && service.id.trim()
                ? slugifyName(service.id.trim())
                : role,
              name: typeof service.name === 'string' && service.name.trim()
                ? service.name.trim()
                : role === 'frontend'
                  ? '前端服务'
                  : role === 'backend'
                    ? '后端服务'
                    : '应用服务',
              role,
              runtime,
              dockerImage: typeof service.dockerImage === 'string' && service.dockerImage.trim() ? service.dockerImage.trim() : undefined,
              command: typeof service.command === 'string' && service.command.trim() ? service.command.trim() : undefined,
              port: Number.isFinite(service.port) && Number(service.port) > 0 ? Number(service.port) : undefined,
            };
          })
      : [];
    const invalidCustomService = onboardingServices.find((service) =>
      service.runtime === 'custom' && (!service.dockerImage || !service.command),
    );
    if (invalidCustomService) {
      res.status(400).json({
        error: 'validation',
        field: 'onboardingServices',
        message: `${invalidCustomService.name} 选择自定义运行环境时必须填写 Docker 镜像和启动命令`,
      });
      return;
    }
    const infraPresets = Array.isArray(body.infraPresets)
      ? body.infraPresets.filter((id): id is string => typeof id === 'string')
      : [];

    // Resolve the final slug. Auto-derived slugs walk -2, -3, ... on
    // collision so the user never has to manually disambiguate when
    // pasting a URL whose repo name matches an existing project (the
    // common case: legacy "prd-agent" project + a fresh Git repo also
    // named prd_agent). Capped at 99 attempts so a corrupted state
    // can't hang the request.
    const existingProjects = stateService.getProjects();
    const takenSlugs = new Set(existingProjects.flatMap((p) => projectReservedIdentifiers(p)));
    let slug = baseSlug;
    if (takenSlugs.has(slug)) {
      if (slugProvidedExplicitly) {
        res.status(409).json({ error: 'duplicate', field: 'slug', message: `slug '${slug}' 已被占用` });
        return;
      }
      let suffix = 2;
      while (takenSlugs.has(`${baseSlug}-${suffix}`) && suffix < 100) suffix++;
      const candidate = `${baseSlug}-${suffix}`;
      if (takenSlugs.has(candidate)) {
        res.status(409).json({ error: 'duplicate', field: 'slug', message: `slug '${baseSlug}' 已被占用，且自动追加序号也未能找到空闲位` });
        return;
      }
      slug = candidate;
    }
    const slugAutoAdjusted = slug !== baseSlug;

    // — Build the new project —
    const now = new Date().toISOString();
    const id = generateProjectId();
    const network = dockerNetworkFor(id);
    // P4 Part 18 (G1.3): when a gitRepoUrl is supplied AND CDS has
    // been configured with a reposBase, stamp the new project with a
    // per-project repoPath and mark cloneStatus='pending'. The actual
    // `git clone` happens out-of-band via POST /api/projects/:id/clone
    // so the create request stays fast. When reposBase isn't set we
    // leave repoPath undefined and the project falls back to the
    // legacy single-repo root at every worktree call-site — this is
    // what pre-G1 CDS installs will see.
    const reposBase = config?.reposBase;
    const willClone = Boolean(gitRepoUrl && reposBase);

    // F11 沙盒模式判定:有 composeYaml 但没 gitRepoUrl(不能两个都有 — 二选一)
    const composeYaml = typeof body.composeYaml === 'string' ? body.composeYaml.trim() : '';
    const projectFilesPayload: ProjectFilePayload[] = Array.isArray(body.projectFiles) ? body.projectFiles : [];
    const isSandbox = composeYaml.length > 0 && !gitRepoUrl;
    if (composeYaml.length > 0 && gitRepoUrl) {
      res.status(400).json({
        error: 'validation',
        field: 'composeYaml',
        message: 'composeYaml 与 gitRepoUrl 互斥:有 git 仓库就走 clone 路径,沙盒模式不需要 gitRepoUrl',
      });
      return;
    }
    // Fail fast when a git repo is requested but reposBase is unavailable.
    // With the auto-default in config.ts this should be rare, but guard
    // against environments where the default directory couldn't be created.
    if (gitRepoUrl && !reposBase) {
      res.status(503).json({
        error: 'reposBase_missing',
        message: 'CDS 未配置源码仓库根目录（reposBase），无法 clone 外部 git 仓库。',
        fixAction: '在 CDS 服务端设置环境变量 CDS_REPOS_BASE=<path>（如 /root/cds/.cds-repos）并重启 CDS。',
        settingsUrl: '/cds-settings',
      });
      return;
    }
    if (isSandbox && !reposBase) {
      res.status(503).json({
        error: 'reposBase_missing',
        message: 'CDS 未配置 reposBase,沙盒模式无法定位本地仓库目录(检查 .cds.env)',
        fixAction: '在 CDS 服务端设置环境变量 CDS_REPOS_BASE=<path> 并重启 CDS。',
        settingsUrl: '/cds-settings',
      });
      return;
    }

    const newProject: Project = {
      id,
      slug,
      name,
      description,
      kind: isSandbox ? 'manual' : 'git',
      gitRepoUrl: gitRepoUrl || undefined,
      ...(gitRepoUrl && hasCurrentUserGithubCredential
        ? { githubCredentialUserId }
        : {}),
      gitDefaultBranch: gitDefaultBranch || undefined,
      ...(githubRepoFullName && !githubRepoAlreadyLinked
        ? {
            githubRepoFullName,
            githubAutoDeploy: true,
            githubLinkedAt: now,
          }
        : {}),
      dockerNetwork: network,
      legacyFlag: false,
      createdAt: now,
      updatedAt: now,
      ...(body.inheritGlobalEnv === true ? { inheritGlobalEnv: true } : {}),
      ...(willClone ? { autoDetectOnClone } : {}),
      ...(willClone || isSandbox
        ? {
            onboardingRuntime: requestedRuntime,
            onboardingDockerImage: onboardingDockerImage || undefined,
            onboardingCommand: onboardingCommand || undefined,
            onboardingPort,
            ...(onboardingServices.length > 0 ? { onboardingServices } : {}),
          }
        : {}),
      ...(willClone
        ? {
            repoPath: `${reposBase}/${id}`,
            cloneStatus: 'pending' as const,
          }
        : {}),
      ...(isSandbox
        ? {
            // 沙盒项目跳过 clone:repoPath 立即指向本地 init 的仓库,
            // cloneStatus='ready' 让 deploy 路径直接放行。
            repoPath: `${reposBase}/${id}`,
            cloneStatus: 'ready' as const,
          }
        : {}),
    };

    // — Side effects with rollback —
    //
    // Create the docker network first. If that fails, nothing is
    // persisted and the user can retry. If the state save fails after
    // the network exists, we attempt to roll the network back so the
    // user isn't left with an orphaned network blocking future creates
    // with the same id.
    try {
      await ensureDockerNetwork(network);
    } catch (err) {
      res.status(500).json({
        error: 'docker',
        message: (err as Error).message,
      });
      return;
    }

    if (creationKeyId && creationKey?.revokedAt) {
      await removeDockerNetwork(network).catch(() => { /* 仅清理本次新建网络 */ });
      res.status(403).json({ error: 'bootstrap_revoked', message: '创建期间授权已撤销，未创建项目。请重新申请。' });
      return;
    }

    try {
      stateService.addProject(newProject, { ...projectIdentityActorFromRequest(req),
        slugSource: slugProvidedExplicitly ? 'explicit' : repoSlugFromGitUrl ? 'repository' : 'name' });
    } catch (err) {
      // Rollback the network we just created. Best-effort — we log the
      // rollback result but still return the original save error so the
      // caller knows why the request failed.
      await removeDockerNetwork(network).catch(() => { /* already reported */ });
      res.status(500).json({
        error: 'state_save_failed',
        message: (err as Error).message,
      });
      return;
    }
    // 真实项目已保存即消费授权，即使后续签发项目密钥失败也不能再创建副本。
    if (creationKeyId) {
      stateService.revokeGlobalAgentKey(creationKeyId);
      // 后续基础设施配置可能等待或保留项目后失败；先记录已经发生的创建事实。
      const accessRequest = stateService.listAccessRequests().find(item =>
        item.kind === 'bootstrap' && item.status === 'approved' && item.issuedKeyId === creationKeyId);
      if (accessRequest) {
        stateService.updateAccessRequest(accessRequest.id, {
          createdProject: { id: newProject.id, name: newProject.name, createdAt: newProject.createdAt },
        });
        cdsEventsBus.publish('access-request.progress', { requestId: accessRequest.id, stage: 'project-created', projectId: newProject.id });
      }
    }

    // 少绕路:创建弹窗就地粘贴的项目环境变量,在建项目时一并写入(不必等克隆后再单独配)。
    const userEnvEntries: Array<[string, string]> = [];
    if (body.customEnv && typeof body.customEnv === 'object') {
      for (const [key, value] of Object.entries(body.customEnv)) {
        if (typeof value !== 'string') continue;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue; // 合法 env key
        stateService.setCustomEnvVar(key, value, newProject.id);
        userEnvEntries.push([key, value]);
      }
    }
    const allocatedPresetStorage: string[] = [];
    const presetInstance = config?.storageInstanceId, presetRepoRoot = config?.repoRoot;
    const presetIdentity = JSON.stringify([newProject.id,newProject.slug,newProject.legacyFlag]);
    const assertFreshPresetsCurrent = () => {
      if (req.aborted || res.destroyed || stateService.getProject(newProject.id) !== newProject || newProject.paused
        || assertProjectAccess(req as any,newProject.id)
        || JSON.stringify([newProject.id,newProject.slug,newProject.legacyFlag]) !== presetIdentity
        || config?.storageInstanceId !== presetInstance || config?.repoRoot !== presetRepoRoot)
        throw new Error('storage_provision_unconfirmed');
    };
    let appliedInfraPresets: string[];
    try {
      appliedInfraPresets = await applyInfraPresets(newProject, infraPresets,
        parseInfraConfigs(body.infraConfigs), parseInfraExtra(body.infraExtra),
        {assertCurrent:assertFreshPresetsCurrent,allocated:allocatedPresetStorage,strictFresh:true});
    } catch {
      // Keep the new project/network and every original birth, including uncertain P.
      // Never roll back allocated volumes or silently allocate a new project on retry.
      res.status(409).json({error:'storage_provision_unconfirmed',project:newProject,
        allocated:allocatedPresetStorage,recoveryRequired:true});
      return;
    }
    // applyInfraPresets 也会写 DATABASE_URL/REDIS_URL 等连接串,会覆盖用户同名粘贴值
    // (基建预设的连接串指向刚创建的容器,优先生效)。但不能"静默"覆盖——收集被覆盖的 key
    // 回传前端 + console.warn,让用户知道粘贴的外部连接串被基建生成值取代了(PR #711 review)。
    const finalEnv = stateService.getCustomEnv(newProject.id);
    const infraEnvOverrides = userEnvEntries
      .filter(([key, value]) => finalEnv[key] !== undefined && finalEnv[key] !== value)
      .map(([key]) => key);
    if (infraEnvOverrides.length > 0) {
      console.warn(`[projects] 基础设施预设的连接串覆盖了用户粘贴的项目环境变量: ${infraEnvOverrides.join(', ')} (项目 ${newProject.id});应用将使用基建生成的连接串。`);
    }

    // F11 — 沙盒模式 bootstrap:在 reposBase/<projectId>/ 本地 init 一个
    // git 仓库,写 cds-compose.yml + projectFiles[],模拟"clone 完成"状态,
    // 让后续 worktree 创建 / deploy 与正常 clone 项目走同一条路径。
    if (isSandbox && reposBase) {
      const repoPath = `${reposBase}/${id}`;
      try {
        await initSandboxRepo(repoPath, composeYaml, projectFilesPayload, shell);
        // autoConfigure 解析新写入的 cds-compose.yml 自动建 BuildProfile / InfraService。
        // 用 no-op sender 吞 SSE 事件(POST /projects 不是 SSE)。
        autoConfigureClonedProject(newProject, repoPath, () => { /* no-op */ });
      } catch (err) {
        // 半成品状态:project + network 已建,但 sandbox bootstrap 失败。
        // 回滚 project + network,告诉用户错误。
        try {
          stateService.removeProject(id);
          await stateService.waitForProjectRemoval(id);
        } catch {
          res.status(500).json({ error: 'state_save_failed', message: '项目回滚尚未成功保存，已保留项目及网络，请稍后重试删除' });
          return;
        }
        await removeDockerNetwork(network).catch(() => { /* 已记录 */ });
        if (err instanceof ProjectFileError) {
          res.status(err.status).json({
            error: 'sandbox_bootstrap_failed',
            field: err.field,
            message: err.message,
          });
          return;
        }
        res.status(500).json({
          error: 'sandbox_bootstrap_failed',
          message: (err as Error).message,
        });
        return;
      }
    }

    // 若调用方是「只能建项目」的全局 Key(access 未覆盖到这个新项目),当场给它签一把
    // 新项目的 cdsp_ scoped key 一并返回 —— 这样 create-only key 永远碰不到现有项目,
    // 每个新建项目发一把独立、隔离的 key,建完即可接着操作它刚建的项目(2026-07-09 统一
    // 授权模型:创建时返回 scoped key)。access.projects === 'all' 的全权 key 本就能操作
    // 所有项目,无需再发。
    // 身份层（2026-09-01）：建项目 = 自动写一条「创建型」项目授权。
    //
    // 这是自愈链路的起点：有了这条授权，同一主体日后换机器、挪目录、重新 clone
    // 导致仓库里的凭据文件丢了，都能当场补一张项目级凭证，全程零人工 —— 而不是
    // 像今天这样「钥匙没了等于身份没了，重新申请重新批」。
    //
    // 判据刻意是「在不在授权名单里」而不是「是不是我建的」：创建只是拿到授权的
    // 一种方式，页面批准是另一种，两者写进同一张表、往后一视同仁。
    const creatorPrincipal = (req as unknown as { cdsPrincipal?: { principalId: string } }).cdsPrincipal;
    if (creatorPrincipal) {
      try {
        stateService.addProjectGrant({
          id: `pg_${randomBytes(6).toString('hex')}`,
          projectId: newProject.id,
          principalId: creatorPrincipal.principalId,
          origin: 'created',
          grantedAt: new Date().toISOString(),
        });
      } catch {
        // 授权写失败不阻断建项目本身：项目已建好，管理员仍可在权限总览里补授权。
      }
    }

    let issuedProjectKey: { keyId: string; plaintext: string; preview: string } | undefined;
    if (callerAccess && callerAccess.access.projects !== 'all') {
      const already = Array.isArray(callerAccess.access.projects)
        && callerAccess.access.projects.includes(newProject.id);
      if (!already) {
        try {
          const parentKey = stateService.getGlobalAgentKeys().find((key) => key.id === callerAccess.keyId);
          issuedProjectKey = mintProjectAgentKey(
            stateService,
            newProject,
            `建项目时签发 ${new Date().toISOString().replace('T', ' ').slice(0, 16)}`,
            'agent',
            undefined,
            {
              issuedByAccountId: verifiedHumanAccountId(req) ?? creationKey?.issuedByAccountId ?? null,
              issuedVia: 'project-create',
              issuedByGlobalKeyId: callerAccess.keyId,
              ...(parentKey?.requesterAgentName ? { requesterAgentName: parentKey.requesterAgentName } : {}),
            },
            creationKey?.oneTime ? undefined : creationKey?.expiresAt,
          );
        } catch {
          // 签发失败不阻断建项目本身:项目已建好,用户仍可去项目卡手动签 key。
          issuedProjectKey = undefined;
        }
      }
    }

    res.status(201).json({
      project: toSummary(newProject, EMPTY_STATS),
      // Surface the auto-suffix so the frontend can show a friendly
      // toast like "已自动调整 slug 为 prd-agent-2 (原 slug 已被占用)".
      slugAutoAdjusted: slugAutoAdjusted ? { from: baseSlug, to: slug } : undefined,
      // F11 — 告诉前端这是沙盒项目,UI 可显示"沙盒"标签 + 提示"想要持久化请关联 GitHub"
      sandbox: isSandbox || undefined,
      infraPresetsApplied: appliedInfraPresets,
      // 被基建连接串覆盖的用户环境变量 key(非空时前端可提示"你粘贴的 X 被自动生成的连接串取代")。
      infraEnvOverrides: infraEnvOverrides.length > 0 ? infraEnvOverrides : undefined,
      // 仓库已被别的项目绑走时把实情回给调用方：本项目**没有**绑上，
      // 界面据此当场问「你是要和它们共用这个仓库，还是填错了」。
      // 绝大多数情况是填错，所以默认不绑；真要共用，带 allowSharedRepo 重来一次。
      //
      // 机器凭据只告诉它「没绑上、为什么」，不报兄弟项目的 id 与名字（2026-09-02
      // Codex P2）：一把 create-only 的钥匙读不到别的项目，这里端出来就绕开了同一
      // 份隔离判据（见 isMachineCaller）——同一个 PR 里一边加隔离一边开后门。
      repoAlreadyLinked: githubRepoAlreadyLinked
        ? {
            repoFullName: githubRepoFullName,
            projects: isMachineCaller(req) ? [] : repoLinkedProjects.map((p) => ({
              id: p.id,
              name: p.name,
              // 同上：已划范围的兄弟不会每次推送都重建，确认文案要分档
              scoped: resolveProjectScope(stateService.getBuildProfilesForProject(p.id)).length > 0,
            })),
            projectCount: repoLinkedProjects.length,
          }
        : undefined,
      // 给 create-only 全局 Key 返回的新项目 scoped key(明文只此一次)。cdscli 建项目后
      // 可直接切到这把 key 做后续部署/操作。全权 key 或人类 cookie 建项目时不返回。
      issuedProjectKey,
    });
    } finally {
      if (creationKeyId) activeCreations.delete(creationKeyId);
    }
  });

  /**
   * F11 helper — 在 reposBase 本地 init 一个新仓库,写 cds-compose.yml
   * + projectFiles[],并 git add + commit + 自指 origin。
   *
   * 自指 origin (git remote add origin <self path>) 的目的:
   * 后续 WorktreeService.add() 调 `git fetch origin <branch>` +
   * `git worktree add ... origin/<branch>`,这两步对正常 clone 项目走 GitHub,
   * 对沙盒项目"走自己"。这样 worktree / pull 路径不需要为沙盒分支特判。
   *
   * Bugbot fix(2026-05-04 PR #523):任何步失败都 `rm -rf repoPath` 清理
   * 半成品目录;之前只有 mkdir 后没清理,留 orphan dir。
   * 文件校验也改成 mkdir *之前* 跑(走 ProjectFilesService.validatePayload),
   * 大文件 / 非法路径不会留下空 git repo。
   */
  async function initSandboxRepo(
    repoPath: string,
    composeYaml: string,
    extraFiles: ProjectFilePayload[],
    shellExec: IShellExecutor,
  ): Promise<void> {
    // 不能复用已有目录(避免覆盖之前 deploy 残留);上层 slug 校验已确保唯一。
    if (nodeFs.existsSync(repoPath)) {
      throw new ProjectFileError(
        409,
        'repo_path_exists',
        `沙盒目录 ${repoPath} 已存在;新沙盒项目应该走全新 slug`,
      );
    }

    const allFiles: ProjectFilePayload[] = [
      { relativePath: 'cds-compose.yml', content: composeYaml },
      ...extraFiles,
    ];
    const filesService = new ProjectFilesService(stateService, config);

    // 先校验文件 payload 全部合法(纯静态检查,不创目录),
    // 任何路径/大小问题立即抛出 — 不会留下空目录或空 git repo。
    // Bugbot fix(2026-05-04 第六轮):捕获 resolved 列表传给后续
    // writeFilesAtPath 走 preValidated,避免二次校验冗余。
    const preValidated = filesService.validatePayload(repoPath, allFiles);

    // 校验通过后才动 fs;任何步失败 catch 里 rm -rf。
    let dirCreated = false;
    try {
      const mkParent = await shellExec.exec(`mkdir -p "${repoPath}"`);
      if (mkParent.exitCode !== 0) {
        throw new Error(`创建 sandbox 目录失败: ${combinedOutput(mkParent)}`);
      }
      dirCreated = true;
      const initRes = await shellExec.exec('git init -b main', { cwd: repoPath });
      if (initRes.exitCode !== 0) {
        throw new Error(`git init 失败: ${combinedOutput(initRes)}`);
      }
      // 写文件(校验已在前面跑过,preValidated 跳过二次校验,只做实际 IO)。
      await filesService.writeFilesAtPath(repoPath, allFiles, {
        requireExist: false,
        preValidated,
      });

      // 配 commit author(用户没装 git config 也能 commit)。
      await shellExec.exec(
        'git config user.email cds@miduo.local && git config user.name CDS',
        { cwd: repoPath },
      );
      const addRes = await shellExec.exec('git add .', { cwd: repoPath });
      if (addRes.exitCode !== 0) {
        throw new Error(`git add 失败: ${combinedOutput(addRes)}`);
      }
      const commitRes = await shellExec.exec('git commit -m "CDS sandbox init"', { cwd: repoPath });
      if (commitRes.exitCode !== 0) {
        throw new Error(`git commit 失败: ${combinedOutput(commitRes)}`);
      }
      // 自指 origin:之后 worktree 路径走 origin/main 也能命中。
      const remoteRes = await shellExec.exec(`git remote add origin "${repoPath}"`, { cwd: repoPath });
      if (remoteRes.exitCode !== 0) {
        throw new Error(`git remote add origin 失败: ${combinedOutput(remoteRes)}`);
      }
      // 触发一次 fetch 让 origin/main 引用就位。
      const fetchRes = await shellExec.exec('git fetch origin main', { cwd: repoPath });
      if (fetchRes.exitCode !== 0) {
        throw new Error(`git fetch origin main 失败: ${combinedOutput(fetchRes)}`);
      }
    } catch (err) {
      if (dirCreated) {
        // best-effort:清不掉只 warn,主错误仍抛出
        try { await shellExec.exec(`rm -rf "${repoPath}"`); } catch { /* ignore */ }
      }
      throw err;
    }
  }

  // PUT /api/projects/:id — patch mutable project fields.
  //
  // 名称、唯一 slug 和仓库来源的实际变化保存独立记录。
  // slug 可修改，历史入口与既有资源保持兼容；id、kind、legacyFlag、
  // dockerNetwork、createdAt 仍不可编辑，避免失去已有资源的归属。
  router.put('/projects/:id', async (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({
        error: 'project_not_found',
        message: `Project '${req.params.id}' does not exist.`,
      });
      return;
    }
    const mismatch = assertProjectAccess(
      req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } },
      project.id,
    );
    if (mismatch) {
      res.status(mismatch.status).json(mismatch.body);
      return;
    }

    const body = (req.body || {}) as Partial<{
      name: string;
      aliasName: string;
      slug: string;
      expectedIdentityVersion: string;
      description: string;
      gitRepoUrl: string;
      autoSmokeEnabled: boolean;
      agentPrebuiltOnly: boolean;
      agentKeyCollaboration: boolean;
      resourceChipDisplay: {
        icon?: boolean;
        name?: boolean;
        port?: boolean;
      };
      defaultDeployModes: Record<string, string>;
      autoPublishAfterMinutes: number;
      autoStopAfterMinutes: number;
      deployReadinessFloorSeconds: number;
      inheritGlobalEnv: boolean;
      githubBotPushFilterEnabled: boolean;
      // PR_D.3: 5 个 per-event toggle，对应 Project.githubEventPolicy
      githubEventPolicy: {
        push?: boolean;
        delete?: boolean;
        prClose?: boolean;
        prOpen?: boolean;
        slashCommand?: boolean;
      };
    }>;

    if (body.slug !== undefined && addressWriteLocked(stateService)) {
      res.status(409).json({ error: 'address_busy', message: '地址设置正在保存，请稍后重新加载后重试。' }); return;
    }

    if (body.expectedIdentityVersion !== undefined &&
        body.expectedIdentityVersion !== projectIdentityVersion(project)) {
      res.status(409).json({ error: 'settings_changed', message: '项目设置已被其他操作修改。请刷新页面，核对最新值后重新保存。' });
      return;
    }
    if (Object.hasOwn(body, 'aliasSlug') || Object.hasOwn(body, 'previewIdentifier')) {
      res.status(400).json({ error: 'obsolete_project_slug_field', field: 'slug',
        message: '项目只保留一个 slug。请刷新设置页面，或改为提交 slug 字段。' });
      return;
    }
    // Validate name when supplied
    if (body.name !== undefined) {
      const trimmed = String(body.name).trim();
      if (!trimmed) {
        res.status(400).json({ error: 'validation', field: 'name', message: '项目名称不能为空' });
        return;
      }
      if (trimmed.length > MAX_NAME_LENGTH) {
        res.status(400).json({
          error: 'validation',
          field: 'name',
          message: `项目名称长度不能超过 ${MAX_NAME_LENGTH}`,
        });
        return;
      }
    }

    // Validate aliasName when supplied. Empty string = clear the alias.
    if (body.aliasName !== undefined) {
      const trimmed = String(body.aliasName).trim();
      if (trimmed.length > MAX_NAME_LENGTH) {
        res.status(400).json({
          error: 'validation',
          field: 'aliasName',
          message: `显示别名长度不能超过 ${MAX_NAME_LENGTH}`,
        });
        return;
      }
    }

    if (body.slug !== undefined) {
      const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : '';
      if (!slug || !SLUG_REGEX.test(slug) || (slug !== project.slug && slug.length > 50)) {
        res.status(400).json({ error: 'validation', field: 'slug', message: '请填写有效的项目 slug：最多 50 个小写字母、数字或短横线，不能以短横线开头或结尾。' });
        return;
      }
      const collision = stateService.getProjects().find((p) => p.id !== project.id && projectReservedIdentifiers(p).includes(slug));
      if (collision) {
        res.status(409).json({ error: 'duplicate', field: 'slug', message: `项目 slug「${slug}」已被项目「${collision.name}」使用或保留，请换一个。` });
        return;
      }
      if (slug !== project.slug) {
        const roots = config?.rootDomains?.length ? config.rootDomains : (config?.previewDomain ? [config.previewDomain] : []);
        const branches = stateService.getAllBranches();
        for (const branch of branches.filter(entry => entry.projectId === project.id)) {
          const profiles = stateService.getEffectiveProfilesForBranch(branch);
          const before = new Set(projectBranchPublishedHosts(branch, project, profiles, roots));
          const others = branches.filter(entry => entry.id !== branch.id);
          const occupied = occupiedHostOwners(branches, roots);
          for (const other of others) {
            for (const host of projectBranchPublishedHosts(other, stateService.getProject(other.projectId), stateService.getEffectiveProfilesForBranch(other), roots)) {
              if (!occupied.has(host)) occupied.set(host, other.id);
            }
          }
          const nextProject = { ...project, slug };
          const serviceHosts = new Set(projectBranchPublishedServiceHosts(branch, nextProject, profiles, roots));
          const conflict = projectBranchPublishedHosts(branch, nextProject, profiles, roots)
            .find(host => !before.has(host) && occupied.has(host) && (occupied.get(host) !== branch.id || serviceHosts.has(host)));
          if (conflict) {
            res.status(409).json({ error: 'preview_host_conflict', field: 'slug',
              message: '此项目 slug 会与已有分支入口冲突，设置没有保存。请换一个 slug。' });
            return;
          }
        }
      }
    }

    const patch: Partial<Pick<Project, 'name' | 'aliasName' | 'slug' | 'description' | 'gitRepoUrl' | 'autoSmokeEnabled' | 'agentPrebuiltOnly' | 'agentKeyCollaboration' | 'resourceChipDisplay' | 'githubEventPolicy' | 'githubBotPushFilterEnabled' | 'defaultDeployModes' | 'autoPublishAfterMinutes' | 'autoStopAfterMinutes' | 'deployReadinessFloorSeconds' | 'inheritGlobalEnv'>> = {};
    if (body.agentKeyCollaboration !== undefined) {
      const denied = assertUnscopedAdmin(req as Parameters<typeof assertUnscopedAdmin>[0]);
      if (denied) { res.status(denied.status).json(denied.body); return; }
      if (typeof body.agentKeyCollaboration !== 'boolean') {
        res.status(400).json({ error: 'validation', field: 'agentKeyCollaboration', message: '项目凭据共享开关必须是布尔值' });
        return;
      }
      patch.agentKeyCollaboration = body.agentKeyCollaboration;
    }
    if (body.inheritGlobalEnv !== undefined) {
      if (project.agentKeyCollaboration) {
        const denied = assertUnscopedAdmin(req as Parameters<typeof assertUnscopedAdmin>[0]);
        if (denied) { res.status(denied.status).json(denied.body); return; }
      }
      if (typeof body.inheritGlobalEnv !== 'boolean') {
        res.status(400).json({
          error: 'validation',
          field: 'inheritGlobalEnv',
          message: 'CDS 全局变量继承开关必须是布尔值',
        });
        return;
      }
      patch.inheritGlobalEnv = body.inheritGlobalEnv;
    }
    if ((patch.agentKeyCollaboration ?? project.agentKeyCollaboration) && (patch.inheritGlobalEnv ?? project.inheritGlobalEnv)) {
      res.status(409).json({ error: 'project_scope_conflict', message: '共享项目凭据时，请使用项目自己的环境变量。' });
      return;
    }
    if (body.gitRepoUrl !== undefined && body.gitRepoUrl !== project.gitRepoUrl && project.agentKeyCollaboration) {
      const presented = (req as { cdsProjectKey?: { keyId: string } }).cdsProjectKey;
      const key = presented && stateService.getAgentKeys(project.id).find(entry => entry.id === presented.keyId);
      if (presented && (!key || !key.projectAccess && !isLegacyProjectAgentKey(key))) {
        res.status(403).json({ error: 'repository_binding_required', message: '此操作会重新绑定 CDS 的仓库连接，请使用原有仓库管理授权' });
        return;
      }
    }
    // PR_D.3: 合并 5 个 toggle 到 githubEventPolicy（partial patch — 仅
    // 对显式传入的 key 更新，不影响其它 key）。
    if (body.githubEventPolicy && typeof body.githubEventPolicy === 'object') {
      const incoming = body.githubEventPolicy;
      const existing = project.githubEventPolicy || {};
      const merged: NonNullable<Project['githubEventPolicy']> = { ...existing };
      const allowedKeys = ['push', 'delete', 'prClose', 'prOpen', 'slashCommand'] as const;
      for (const k of allowedKeys) {
        if (incoming[k] !== undefined) merged[k] = incoming[k] === true;
      }
      patch.githubEventPolicy = merged;
    }
    if (body.githubBotPushFilterEnabled !== undefined) {
      if (typeof body.githubBotPushFilterEnabled !== 'boolean') {
        res.status(400).json({
          error: 'validation',
          field: 'githubBotPushFilterEnabled',
          message: '机器人提交过滤开关必须是布尔值',
        });
        return;
      }
      patch.githubBotPushFilterEnabled = body.githubBotPushFilterEnabled;
    }
    if (body.autoSmokeEnabled !== undefined) {
      // Booleans come in as true / false / 'true' / 'false' depending on
      // the UI; coerce everything truthy but 'false' into a real boolean.
      patch.autoSmokeEnabled = body.autoSmokeEnabled === true || body.autoSmokeEnabled === 'true' as unknown as boolean;
    }
    if (body.agentPrebuiltOnly !== undefined) {
      // Agent 极速版门禁的开关本身只能由真人改：机器凭据能关掉它，门禁就形同虚设。
      // 与 agent-prebuilt-gate.ts 同一口径（isMachineCaller），不看 X-CDS-Trigger——
      // 没有任何内部派发需要改这个开关。
      if (isMachineCaller(req)) {
        res.status(403).json({
          error: 'agent_prebuilt_only_human_only',
          message: '「Agent 只允许极速版部署」开关只能由真人在项目设置页修改，Agent 凭据不得开启或关闭。',
        });
        return;
      }
      patch.agentPrebuiltOnly = body.agentPrebuiltOnly === true || body.agentPrebuiltOnly === 'true' as unknown as boolean;
    }
    if (body.resourceChipDisplay !== undefined) {
      const incoming = body.resourceChipDisplay;
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
        res.status(400).json({ error: 'validation', field: 'resourceChipDisplay', message: '资源标签显示设置格式不正确' });
        return;
      }
      const next = {
        icon: incoming.icon !== false,
        name: incoming.name === true,
        port: incoming.port !== false,
      };
      if (!next.icon && !next.name && !next.port) {
        res.status(400).json({ error: 'validation', field: 'resourceChipDisplay', message: '资源标签至少要显示图标、名称、端口中的一项' });
        return;
      }
      patch.resourceChipDisplay = next;
    }
    if (body.defaultDeployModes !== undefined) {
      const incoming = body.defaultDeployModes;
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
        res.status(400).json({ error: 'validation', field: 'defaultDeployModes', message: '默认部署模式格式不正确' });
        return;
      }
      const next: Record<string, string> = {};
      const projectProfiles = stateService.getBuildProfilesForProject(project.id);
      const profilesById = new Map(projectProfiles.map((profile) => [profile.id, profile]));
      for (const [profileId, rawMode] of Object.entries(incoming)) {
        if (typeof rawMode !== 'string') continue;
        const profile = profilesById.get(profileId);
        if (!profile) {
          res.status(400).json({ error: 'validation', field: 'defaultDeployModes', message: `构建配置 "${profileId}" 不属于当前项目` });
          return;
        }
        const mode = rawMode.trim();
        if (mode && !profile.deployModes?.[mode]) {
          const available = Object.keys(profile.deployModes || {}).join(', ') || '无';
          res.status(400).json({ error: 'validation', field: 'defaultDeployModes', message: `构建配置 "${profileId}" 不存在部署模式 "${mode}"，可用: ${available}` });
          return;
        }
        next[profileId] = mode;
      }
      // Agent 极速版门禁：项目默认会在建分支时拷贝进覆盖、align-deploy-modes 会刷进全部分支，
      // 之后豁免的 webhook 部署就会在宿主上编译——机器凭据不得把它写成非极速版（Codex PR #1513 P1）。
      if (isAgentPrebuiltOnly(project) && isAgentGatedRequest(req)) {
        const violations = findNonPrebuiltDefaultModes(projectProfiles, next, { coverAllProfiles: true });
        if (violations.length > 0) {
          res.status(409).json(buildPrebuiltGateRejection(project, projectProfiles, violations, { operation: 'project-default' }));
          return;
        }
      }
      if (githubExpressLocked(project) && !validExpressDefaults(projectProfiles, next)) {
        res.status(409).json(githubExpressConflict);
        return;
      }
      patch.defaultDeployModes = next;
    }
    // 自动切发布版保留为项目级单值；autoStopAfterMinutes 仅兼容旧 API，
    // 运行时已由系统级 SchedulerService 接管，不再在 AutoLifecycle 执行。
    // 限制 [0, 1440]（24 小时）防止配错。0 = 关闭。
    for (const field of ['autoPublishAfterMinutes', 'autoStopAfterMinutes'] as const) {
      if (body[field] === undefined) continue;
      const raw = body[field];
      const num = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(num) || num < 0 || num > 1440) {
        res.status(400).json({ error: 'validation', field, message: `${field} 必须是 0~1440 之间的整数（0 = 关闭）` });
        return;
      }
      patch[field] = Math.floor(num);
    }
    // 项目级「发布探活下限」覆盖（秒）。0 = 用系统默认；上限 3600s（1h）。
    if (body.deployReadinessFloorSeconds !== undefined) {
      const raw = body.deployReadinessFloorSeconds;
      const num = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(num) || num < 0 || num > 3600) {
        res.status(400).json({ error: 'validation', field: 'deployReadinessFloorSeconds', message: '发布探活下限必须是 0~3600 秒（0 = 用系统默认）' });
        return;
      }
      patch.deployReadinessFloorSeconds = Math.floor(num);
    }
    if (body.name !== undefined) patch.name = String(body.name).trim();
    // 空显示别名恢复项目名称；项目 slug 不再存在第二份覆盖字段。
    if (body.aliasName !== undefined) {
      const trimmed = String(body.aliasName).trim();
      patch.aliasName = trimmed === '' ? undefined : trimmed;
    }
    if (body.slug !== undefined) patch.slug = body.slug.trim().toLowerCase();
    if (body.description !== undefined) patch.description = String(body.description).trim();
    if (body.gitRepoUrl !== undefined) patch.gitRepoUrl = String(body.gitRepoUrl).trim();

    if (githubExpressLocked(project) && 'gitRepoUrl' in patch && patch.gitRepoUrl !== project.gitRepoUrl) {
      res.status(409).json(githubExpressConflict);
      return;
    }
    const beforeSave = structuredClone(project);
    let writtenProject: Project | undefined;
    let applied: Project | undefined;
    let flushResult: BoundedFlushResult = 'failed';
    try {
      try {
        stateService.updateProject(project.id, patch, projectIdentityActorFromRequest(req));
      } finally {
        // save 可在安装新对象之后同步抛错，异常路径也必须取得本次恢复依据。
        writtenProject = stateService.getProject(project.id);
        applied = writtenProject ? { ...writtenProject } : undefined;
      }
      flushResult = await waitForFlushWithTimeout(() => stateService.flush(), 5000);
    } catch (err) {
      console.error(`[project-settings] 项目 ${project.id} 保存失败`, err);
    }
    if (flushResult !== 'flushed') {
      let reverted = false;
      let restoreConfirmed = false;
      try {
        if (writtenProject && applied) {
          reverted = stateService.restoreProjectSettingsUpdate(project.id, beforeSave, applied, Object.keys(patch) as Array<keyof Project>, writtenProject);
          restoreConfirmed = await waitForFlushWithTimeout(() => stateService.flush(), 5000) === 'flushed';
        }
      } catch (err) {
        console.error(`[project-settings] 项目 ${project.id} 恢复写入未确认`, err);
      }
      res.status(503).json({ error: 'state_save_pending', restored: reverted && restoreConfirmed,
        message: restoreConfirmed
          ? reverted ? '设置没有保存，已恢复保存前的版本。请稍后重试。' : '本次保存未确认，期间收到的最新修改已保留。请重新加载后核对。'
          : '设置保存及恢复写入尚未确认，存储版本暂时不确定。请等待存储恢复后核对，暂时不要重复修改。',
      });
      return;
    }

    const updated = stateService.getProject(project.id)!;
    res.json({ project: toSummary(updated, statsFor(updated)) });
  });

  // POST /api/projects/:id/align-deploy-modes — 2026-06-23 强制把项目「默认运行模式」
  // 对齐到**所有已有分支**（写入每个分支的 profileOverrides.activeDeployMode）。
  //
  // 默认运行模式（project.defaultDeployModes）原本只在「建分支时」拷贝一次,已有分支
  // 不受影响。本端点让用户一键把现有分支全部对齐到当前默认（如全切极速版）。
  //
  // 重要（debt.cds.ci-prebuilt #8 宿主容量）：**只写配置,不批量重部署**。同时重启
  // 大量分支容器（尤其极速版要逐个 docker pull 镜像）会压垮共享宿主。对齐后各分支
  // 在「下次部署」时按新模式生效；需立即生效的分支单独在分支详情里重部署。
  router.post('/projects/:id/align-deploy-modes', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) { res.status(404).json({ error: 'not_found' }); return; }
    // 项目级写操作：必须校验调用方（项目 scope Agent Key）有权访问本项目,
    // 否则项目 A 的 key 可改写项目 B 的全部分支运行模式（Bugbot/Codex review）。
    const mismatch = assertProjectAccess(
      req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } },
      project.id,
    );
    if (mismatch) {
      res.status(mismatch.status).json(mismatch.body);
      return;
    }
    // 从没保存过默认（undefined）才拒绝；保存成空表是合法的「全部跟随构建配置基线」。
    if (!project.defaultDeployModes) {
      res.status(400).json({ error: 'no_defaults', message: '项目未设置默认运行模式,请先在项目设置选好默认模式再对齐' });
      return;
    }
    const defaults = project.defaultDeployModes;
    const profiles = stateService.getBuildProfilesForProject(project.id);
    try {
      assertValidDefaultDeployModes(defaults, profiles);
    } catch (err) {
      if (!(err instanceof InvalidDefaultDeployModeError)) throw err;
      res.status(409).json({ error: err.message, code: err.code });
      return;
    }
    // Agent 极速版门禁：对齐会把项目默认刷进全部分支，默认里有源码模式就等于让 Agent 把
    // 整个项目的分支都切成源码编译，拒绝（真人在页面上对齐不受限）。表里没有的 profile 对齐后
    // 回到基线，基线是源码同样算（coverAllProfiles）。
    if (isAgentPrebuiltOnly(project) && isAgentGatedRequest(req)) {
      const violations = findNonPrebuiltDefaultModes(profiles, defaults, { coverAllProfiles: true });
      if (violations.length > 0) {
        res.status(409).json(buildPrebuiltGateRejection(project, profiles, violations, { operation: 'project-default' }));
        return;
      }
    }
    if (githubExpressLocked(project) && !validExpressDefaults(profiles, defaults)) {
      res.status(409).json(githubExpressConflict);
      return;
    }
    const branches = stateService.getBranchesForProject(project.id);
    // Validate the complete batch against unchanged live declarations. Applying
    // defaults to a live branch first would make the retained-storage comparison
    // see the candidate as its own original and skip admission.
    const candidates = new Map(branches.map(branch => {
      const candidate = structuredClone(branch);
      applyDefaultDeployModesToBranch(candidate, defaults, profiles);
      for (const profile of profiles) {
        if (!Object.prototype.hasOwnProperty.call(defaults, profile.id)) {
          const override = candidate.profileOverrides?.[profile.id];
          if (override) delete override.activeDeployMode;
        }
      }
      return [branch.id, candidate] as const;
    }));
    try {
      stateService.assertProfileStorageDeclarationsPreserved(
        stateService.getAllBranches().map(branch => candidates.get(branch.id) || branch),
      );
    } catch (error) {
      res.status(409).json({ error: 'storage_retained_profile_mutation_refused', message: (error as Error).message });
      return;
    }
    const aligned: Array<{ branchId: string; modes: Record<string, string> }> = [];
    for (const branch of branches) {
      // 对齐前记录各 profile 当前激活模式,用于判定本次对齐是否真的改了模式。
      const prevModes: Record<string, string> = {};
      for (const profile of profiles) {
        prevModes[profile.id] = branch.profileOverrides?.[profile.id]?.activeDeployMode || '';
      }
      // 复用 SSOT 写入逻辑（建分支与 webhook 自动建分支同款）
      const candidate = candidates.get(branch.id)!;
      const modes: Record<string, string> = {};
      let modeChanged = false;
      for (const profile of profiles) {
        const ov = candidate.profileOverrides?.[profile.id];
        if (!Object.prototype.hasOwnProperty.call(defaults, profile.id)) {
          // 2026-10-08：表里没有 = 「跟随构建配置」。新分支不会拷这一项，所以对齐也要把分支覆盖里
          // 残留的模式清掉、回到基线；只跳过会让页面写着「跟随（极速版）」而存量分支仍停在 dev。
          if (branch.profileOverrides?.[profile.id]?.activeDeployMode === undefined) continue;
          stateService.setBranchProfileOverride(branch.id, profile.id, ov || {});
          modes[profile.id] = profile.activeDeployMode || '';
          modeChanged = true;
          continue;
        }
        if (!ov) continue;
        stateService.setBranchProfileOverride(branch.id, profile.id, ov);
        modes[profile.id] = ov.activeDeployMode || '';
        if ((ov.activeDeployMode || '') !== (prevModes[profile.id] || '')) modeChanged = true;
      }
      // 模式真的变了才清 CI 徽章状态（Bugbot: align leaves stale CI badges）：
      // align 只写 override、不部署,旧的 ciImageStatus/ciTargetSha 等若不清,卡片会
      // 显示与新模式不符的「等待 CI / CI 失败」直到下次 push。模式未变则不动(避免清掉
      // 正在 in-flight 等待的极速版分支状态)。CI 字段在下次 express push 时重新 stamp。
      if (modeChanged && branch.ciImageStatus !== undefined) {
        stateService.updateBranchGithubMeta(branch.id, {
          ciImageStatus: undefined,
          ciTargetSha: undefined,
          ciWorkflowConclusion: undefined,
          ciWorkflowRunUrl: undefined,
        });
      }
      aligned.push({ branchId: branch.id, modes });
    }
    stateService.save();
    res.json({
      aligned: aligned.length,
      branches: aligned,
      defaultDeployModes: defaults,
      note: '已把默认运行模式写入全部分支配置；为避免同时重部署压垮宿主，未触发批量重启，各分支下次部署生效。需立即生效的分支请单独重部署。',
    });
  });

  // POST /api/projects/:id/files — upload arbitrary text files into a branch worktree.
  //
  // 用途(F12 / 2026-05-03 收尾):
  //   - 用户在 EnvSetupDialog 看到 mysql/postgres infra 时上传 init.sql,
  //     CDS 把文件写到 `<worktreeBase>/<projectId>/<branch>/<relativePath>`,
  //     下次 deploy docker 自动挂到 /docker-entrypoint-initdb.d/。
  //   - 也可被 cdscli 命令封装供脚本上传任意配置文件。
  //
  // 不会:
  //   - git commit / git push(用户负责);文档说明"未提交的本地改动会
  //     在下次 git pull 出现冲突"。
  //   - 接受二进制(只支持 utf-8 文本字段);二进制文件需另开 multipart 端点。
  //
  // 限额(常量见 ProjectFilesService 顶部):
  //   - 单文件 ≤ 256KB,单次 ≤ 1MB,最多 50 个,路径深度 ≤ 10
  //   - 路径段只允许 [A-Za-z0-9_.-],禁止 .. / 绝对路径 / 反斜杠 / 控制符
  //
  // Body: { branch?: string, files: [{ relativePath, content }] }
  // - branch 缺省:project.defaultBranch || 'main'
  router.post('/projects/:id/files', async (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({
        error: 'project_not_found',
        message: `Project '${req.params.id}' does not exist.`,
      });
      return;
    }
    const body = (req.body || {}) as Partial<{
      branch: string;
      files: ProjectFilePayload[];
    }>;
    const branch = (
      body.branch ||
      project.gitDefaultBranch ||
      (project as { defaultBranch?: string }).defaultBranch ||
      'main'
    ).trim();
    const files = Array.isArray(body.files) ? body.files : [];
    const filesService = new ProjectFilesService(stateService, config);
    try {
      const result = await filesService.writeFiles(project.id, branch, files);
      // 不回响内容(可能含 secret);只返写入清单 + 大小 + 路径。
      res.json({
        projectId: project.id,
        branch,
        worktreePath: result.worktreePath,
        written: result.written.map((w) => ({
          relativePath: w.relativePath,
          bytes: w.bytes,
        })),
        totalBytes: result.totalBytes,
        warning:
          'CDS 已把文件写入 worktree;若想被 git 历史保留请手动 git commit + push,' +
          '否则下次 git pull 可能因本地未提交改动失败。',
      });
    } catch (err) {
      if (err instanceof ProjectFileError) {
        res.status(err.status).json({
          error: err.code,
          field: err.field,
          message: err.message,
        });
        return;
      }
      res.status(500).json({
        error: 'unknown',
        message: (err as Error).message,
      });
    }
  });

  // POST /api/projects/:id/clone — run the async git clone (P4 Part 18 G1.3).
  //
  // Contract:
  //   Trigger: POST /api/projects/:id/clone  (SSE response)
  //   Events:
  //     event: start     { projectId, gitRepoUrl, repoPath }
  //     event: progress  { line }             — one line of git clone output
  //     event: complete  { projectId, repoPath }
  //     event: error     { message }
  //
  // The clone is called only once per project — the endpoint refuses
  // if cloneStatus is already 'cloning' or 'ready' so repeated clicks
  // don't spawn parallel git processes. To re-clone after an error,
  // the client PATCHes cloneStatus back to 'pending' first (or just
  // retries if cloneStatus is currently 'error').
  //
  // This endpoint intentionally leaves the repoPath in place on
  // failure so the operator can inspect it. Successful clone flips
  // cloneStatus → 'ready' and the branch deploy path becomes usable
  // via StateService.getProjectRepoRoot().
  router.post('/projects/:id/clone', async (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({
        error: 'project_not_found',
        message: `Project '${req.params.id}' does not exist.`,
      });
      return;
    }
    const cloneMismatch = assertProjectAccess(
      req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } },
      project.id,
    );
    if (cloneMismatch) {
      res.status(cloneMismatch.status).json(cloneMismatch.body);
      return;
    }
    if (!project.gitRepoUrl) {
      res.status(400).json({
        error: 'no_git_url',
        message: '项目未配置 gitRepoUrl，无法克隆。',
      });
      return;
    }
    // #551 (a) backfill：对于在 reposBase=null 时创建的旧项目，project.repoPath
    // 为空。reposBase 现在已配置时（PR #546 默认 ${repoRoot}/.cds-repos），可以
    // 从 reposBase + project.id 派生标准路径并 persist 回 store，让 clone 接着走。
    // 这样不需要让用户重建项目。
    if (!project.repoPath) {
      const reposBase = config?.reposBase;
      if (reposBase && project.id) {
        const derivedRepoPath = nodePath.resolve(reposBase, project.id);
        // eslint-disable-next-line no-console
        console.log(
          `[project] backfilled repoPath=${derivedRepoPath} for project id=${project.id} ` +
          `(legacy project created without reposBase, now reposBase=${reposBase})`,
        );
        stateService.updateProject(project.id, {
          repoPath: derivedRepoPath,
          cloneStatus: project.cloneStatus || 'pending',
        });
        // Mutate the in-memory copy too so the rest of this handler sees it.
        project.repoPath = derivedRepoPath;
        if (!project.cloneStatus) project.cloneStatus = 'pending';
      } else {
        res.status(400).json({
          error: 'no_repo_path',
          message: 'CDS 未配置 reposBase（见 exec_cds.sh），无法确定克隆目标路径。',
          hint: '若该项目是在 reposBase 修复前创建的，请先在 CDS 系统设置或 .cds.env 中确认 CDS_REPOS_BASE 已生效，再重试。',
        });
        return;
      }
    }
    if (project.cloneStatus === 'cloning') {
      res.status(409).json({
        error: 'already_cloning',
        message: '该项目正在克隆中，请等待当前任务结束或刷新状态。',
      });
      return;
    }
    if (project.cloneStatus === 'ready') {
      res.status(409).json({
        error: 'already_ready',
        message: '该项目已克隆完成。如需重新克隆请先删除 repoPath 目录。',
      });
      return;
    }

    // Open SSE immediately so the client sees "cloning" as soon as
    // the request is accepted, even before mkdir returns.
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'close',
      'X-Accel-Buffering': 'no',
    });

    const sendEvent = (event: string, data: unknown): void => {
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        /* client disconnected — update below still runs via server authority */
      }
    };

    const repoPath = project.repoPath;
    const gitUrl = project.gitRepoUrl;

    // Private GitHub repositories prefer the project's GitHub App
    // installation token. Device Flow remains a compatibility fallback.
    // Authentication is passed through git's ephemeral extraheader env,
    // never embedded into the command, SSE output, or persisted URL.
    //
    // Also (audit fix #9): the displayed gitUrl in events is the
    // ORIGINAL user-supplied URL, but we DO redact any embedded
    // userinfo before logging so pasted credentials don't leak into
    // the SSE log or state.json.
    const displayUrl = _redactUrlUserInfo(gitUrl);
    const cloneCredentialUserId = project.githubCredentialUserId || requestUserId(req);
    if (
      !project.githubCredentialUserId
      && cloneCredentialUserId
      && stateService.getGithubDeviceAuth(cloneCredentialUserId)
    ) {
      stateService.updateProject(project.id, { githubCredentialUserId: cloneCredentialUserId });
      project.githubCredentialUserId = cloneCredentialUserId;
    }
    const gitAuth = await resolveGitAuthEnv({
      repoRoot: repoPath,
      config,
      stateService,
      githubApp: deps.githubApp,
      deviceAuthUserId: cloneCredentialUserId,
    });

    // UF-01 preflight: when the URL points at github.com but we have
    // no Device Flow token, warn the user up-front. For public repos
    // this is harmless (we still attempt the clone), but for private
    // repos the bare URL will fail with
    //   fatal: could not read Username for 'https://github.com'
    // and the user sees an english git error with no actionable hint.
    // We emit a 'progress' warning now and map the error below.
    const isGithubUrl = _isGithubHttpsUrl(gitUrl);
    const needsAuthHint = isGithubUrl && gitAuth.source === 'none';

    try {
      stateService.updateProject(project.id, {
        cloneStatus: 'cloning',
        cloneError: undefined,
      });
      sendEvent('start', {
        projectId: project.id,
        gitRepoUrl: displayUrl,
        repoPath,
      });
      if (needsAuthHint) {
        sendEvent('progress', {
          line: '警告：未检测到该项目可用的 GitHub App 授权或 GitHub 登录。若这是私有仓库,请先在设置中授权该仓库后重试。',
        });
      }

      // Ensure parent directory exists (reposBase / …)
      const lastSep = repoPath.lastIndexOf('/');
      const parentDir = lastSep > 0 ? repoPath.substring(0, lastSep) : '.';
      const mkdir = await shell.exec(`mkdir -p "${parentDir}"`);
      if (mkdir.exitCode !== 0) {
        throw new Error(`创建父目录失败: ${combinedOutput(mkdir)}`);
      }

      // Clean up a stale target dir if one exists (e.g. from a
      // previous errored clone). The cloneStatus guard above already
      // refuses 'ready', so we can only land here in 'pending' /
      // 'error' — both safe to blow away.
      const check = await shell.exec(`test -d "${repoPath}"`);
      if (check.exitCode === 0) {
        sendEvent('progress', { line: `清理残留目录: ${repoPath}` });
        const rm = await shell.exec(`rm -rf "${repoPath}"`);
        if (rm.exitCode !== 0) {
          throw new Error(`清理残留目录失败: ${combinedOutput(rm)}`);
        }
      }

      // Run the clone with streaming. git clone prints to stderr by
      // default but the MockShellExecutor's onData fires for both,
      // which is fine because the SSE stream is a cat of everything.
      // Always use `displayUrl` in the echoed shell line so tokens
      // don't leak into the SSE stream.
      sendEvent('progress', { line: `$ git clone ${displayUrl} ${repoPath}` });
      const clone = await shell.exec(
        `git clone "${displayUrl}" "${repoPath}"`,
        mergeGitAuthEnv({
          timeout: 10 * 60 * 1000, // 10 minutes max; cancel any stuck clone
          onData: (chunk: string) => {
            // git often emits carriage-return progress updates for
            // "Receiving objects: 34%" etc. Split on both \n and \r
            // so the SSE client sees incremental updates instead of
            // a single giant line at the end.
            for (const line of chunk.split(/[\r\n]/)) {
              const trimmed = line.trim();
              if (trimmed) sendEvent('progress', { line: trimmed });
            }
          },
        }, gitAuth),
      );

      if (clone.exitCode !== 0) {
        const rawErr = (combinedOutput(clone) || 'git clone failed').trim();
        // UF-01: translate "could not read Username" into a clear,
        // actionable Chinese message pointing the user at Device Flow.
        const errMsg = _mapGitCloneError(rawErr, isGithubUrl, gitAuth.source !== 'none');
        stateService.updateProject(project.id, {
          cloneStatus: 'error',
          cloneError: errMsg,
        });
        sendEvent('error', { message: errMsg });
        res.end();
        return;
      }

      stateService.updateProject(project.id, {
        cloneStatus: 'ready',
        cloneError: undefined,
      });
      const gitDefaultBranch = await resolveRemoteDefaultBranch(shell, repoPath);
      if (gitDefaultBranch) {
        stateService.updateProject(project.id, { gitDefaultBranch });
        project.gitDefaultBranch = gitDefaultBranch;
        sendEvent('progress', { line: `远程默认分支: ${gitDefaultBranch}` });
      }
      autoConfigureClonedProject(project, repoPath, sendEvent);
      sendEvent('complete', { projectId: project.id, repoPath });
    } catch (err) {
      const errMsg = (err as Error).message || String(err);
      stateService.updateProject(project.id, {
        cloneStatus: 'error',
        cloneError: errMsg,
      });
      sendEvent('error', { message: errMsg });
    } finally {
      res.end();
    }
  });

  // DELETE /api/projects/:id — real deletion (P4 Part 2).
  //
  // Cascading branch/profile cleanup will happen in P4 Part 3 once
  // those entities carry projectId. For now a project is just a
  // top-level entry plus a docker network, so deletion touches only
  // those two things.
  router.delete('/projects/:id', async (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({
        error: 'project_not_found',
        message: `Project '${req.params.id}' does not exist.`,
      });
      return;
    }
    const delMismatch = assertProjectAccess(
      req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } },
      project.id,
    );
    if (delMismatch) {
      res.status(delMismatch.status).json(delMismatch.body);
      return;
    }
    if (project.legacyFlag) {
      res.status(403).json({
        error: 'legacy_protected',
        message: '默认项目不可删除。',
      });
      return;
    }

    // Before tombstones, state cascade or native teardown: preserve retained storage ownership.
    try { stateService.assertProjectStorageRemovalAllowed(project.id); }
    catch (error) { res.status(409).json({error:'storage_retained_service_delete_refused',message:(error as Error).message}); return; }

    // 2026-07-15（用户实锤修复）：删项目必须连带容器。此前"容器故意不清理"
    // 导致已删项目的 infra / app 容器永远留在宿主上吃 CPU（单日取证 68 个
    // 孤儿容器）。顺序修正：**先收容器、后删网络**——网络上还挂着容器时
    // `docker network rm` 必然失败（active endpoints），旧实现先删网络等于
    // 僵尸网络 + 僵尸容器双输。
    //
    // 在 state cascade 之前先抄下本项目的全部容器名（cascade 之后就查不到了）。
    const projectBranches = stateService
      .getAllBranches()
      .filter((b) => (b.projectId || 'default') === project.id);
    const appContainerNames = projectBranches
      .flatMap((b) => Object.values(b.services || {}).map((s) => s.containerName))
      .filter((n): n is string => Boolean(n));
    // getInfraServicesForProject 已排除系统级 infra（如 cds-state-mongo，CDS
    // 自身状态库）——removeProject 的 cascade 同样保护它，物理清理必须镜像该口径。
    const infraContainerNames = stateService
      .getInfraServicesForProject(project.id)
      .map((s) => s.containerName)
      .filter((n): n is string => Boolean(n));
    // 外部访问代理容器（Codex P1）：删项目也要停掉，否则公网端口一直暴露已删资源。
    const proxyContainerNames = projectBranches
      .flatMap((b) => stateService.getResourceExternalAccessForBranch(project.id, b.id))
      .map((p) => p.proxyContainerName)
      .filter((n): n is string => Boolean(n));
    // 复制集级联（Codex P1，2026-07-26）：成员容器不在 b.services 快照里；专用隔离
    // 实例（cds-rsdb-*）更是只记在 replicaDbSnapshots 台账、没有 cds.branch.id /
    // cds.type=app label——项目一删台账即失，孤儿收割器（只认 cds.type=app）永远
    // 看不见它们，删一个带隔离库的项目就永久漏跑一个数据库容器。两类都进墓碑；
    // 专用实例另在异步段先走 dropReplicaDb（docker rm -f -v，连匿名数据卷一起清），
    // 墓碑仅作 rm -f 兜底。共享库里的 _rs_ 隔离库无需单独 drop——承载它们的项目级
    // infra 容器本身就在墓碑清单里，随项目一起消失。
    const replicaMemberContainerNames = projectBranches
      .flatMap((b) => Object.values(b.replicaSets || {}))
      .flatMap((rs) => rs.members.map((m) => m.containerName))
      .filter((n): n is string => Boolean(n));
    const replicaDbSnapshots = projectBranches.flatMap((b) => b.replicaDbSnapshots || []);
    // 分支删除默认保留派生库（数据台账，2026-09-03）：分支没了、快照也没了，台账里的孤儿条目
    // 是专用隔离实例唯一的登记处——不把它们也列进来，删项目就永久漏跑一个带数据卷的容器（Codex P1）。
    const ledgerEntries = stateService.getDbLedger(project.id);
    const ledgerDedicatedContainers = retainedDedicatedContainers(ledgerEntries);
    const dedicatedDbContainerNames = [...new Set([
      ...replicaDbSnapshots.map((s) => s.dedicatedContainer).filter((n): n is string => Boolean(n)),
      ...ledgerDedicatedContainers,
    ])];
    const teardownContainers = [...new Set([
      ...appContainerNames,
      ...infraContainerNames,
      ...proxyContainerNames,
      ...replicaMemberContainerNames,
      ...dedicatedDbContainerNames,
    ])];

    // 墓碑必须**先于** removeProject 落库（Codex P2）：若 tombstone 写在
    // removeProject 之后，两次写之间进程被杀 / save 失败时，state 已无项目/分支、
    // 也无墓碑，收割器的补偿路径彻底断（删最后一个项目时尤其致命）。先写墓碑，
    // 再删项目，即使删项目那步失败，收割器也能按墓碑收敛。
    let summary: ReturnType<typeof stateService.removeProject>;
    try {
      const requestedAt = new Date().toISOString();
      if (teardownContainers.length > 0) {
        // 专用隔离实例（cds-rsdb-*）的数据在匿名卷里、装的是生产派生克隆——墓碑
        // 必须标注「连卷删」（Codex 第三十二轮 P1），否则 rm -f 之后卷会永久失去
        // 追踪：敏感数据留着、盘一直占着，孤儿扫描也看不到它。
        const volumeBearing = new Set(dedicatedDbContainerNames);
        stateService.addContainerTeardownTombstones(
          teardownContainers.map((containerName) => ({
            containerName,
            projectId: project.id,
            requestedAt,
            ...(volumeBearing.has(containerName) ? { removeVolumes: true } : {}),
          })),
        );
      }

      // worktree 桶墓碑（Codex PR #1275 三轮 P2）：删项目不删磁盘上的 worktree 目录，
      // 而孤儿对账为了不误删「迁移自扁平布局的遗留 worktree」只在已知项目桶下枚举。
      // 项目 id 一从台账消失，那个桶就再也进不去，里面已无人认领的 worktree 永久占盘。
      // 与容器墓碑同理必须**先于** removeProject 落库：两次写之间进程被杀时，
      // 至少墓碑还在，回收路径不断。
      stateService.addDeletedProjectWorktreeBucket(project.id);
      // cascade 前保存本项目分支网络的明确删除意图；不扫描其他项目。
      stateService.addNetworkTeardowns(projectBranches.flatMap(b =>
        branchTeardownNetworkNames(b).map(name => ({ name, projectId: project.id }))));

      // P4 Part 17 (G8 fix): cascade-remove branches/profiles/infra/routing
      // belonging to this project so deleting a project no longer leaves
      // orphans in state.json. The state service returns a summary so we
      // can hand it back to the operator (and the next agent log replay
      // can spot what was lost).
      summary = stateService.removeProject(project.id);
      await stateService.waitForProjectRemoval(project.id);
    } catch (err) {
      // removeProject 失败 = 项目仍存活（容器仍归它所有）。回滚刚写的墓碑，
      // 否则收割器会按残留墓碑 rm -f 一个未被删除项目的在用容器（Codex P2）。
      for (const containerName of teardownContainers) {
        try { stateService.removeContainerTeardownTombstone(containerName); } catch { /* best-effort */ }
      }
      for (const b of projectBranches) for (const name of branchTeardownNetworkNames(b))
        try { stateService.removeNetworkTeardown(name, project.id); } catch { /* best-effort */ }
      let compensationConfirmed = true;
      try { await stateService.flush(); } catch { compensationConfirmed = false; }
      res.status(500).json({
        error: 'state_save_failed',
        message: compensationConfirmed ? (err as Error).message : '删除未完成，恢复状态尚未保存，请稍后重试',
        compensationConfirmed,
      });
      return;
    }

    // Only discard the vault after durable deletion. A failed delete keeps its credentials.
    let credentialCleanupFailed = false;
    try { if (!project.mirror) deps.registryCredentials?.clear(project.id); }
    catch {
      credentialCleanupFailed = true;
      console.warn(`[projects] 项目 ${project.id} 已删除，镜像凭据清理失败，请检查凭据存储。`);
    }
    cdsEventsBus.publish('access-request.progress', { projectId: project.id, stage: 'project-deleted' });

    // 容器 + 网络的物理清理放后台异步跑（不拖慢 DELETE 响应到多秒级）。
    // 墓碑已在 removeProject 之前落库，异步段崩溃 / docker 暂不可用时收割器
    // 按墓碑补偿重试（含「删最后一个项目、state 已空」的场景）。
    const dockerNetwork = project.dockerNetwork;
    void (async () => {
      // 专用隔离实例先走 dropReplicaDb（rm -f -v，匿名数据卷一并清除）；失败留给
      // 墓碑兜底（墓碑 rm -f 不带 -v，卷会残留，但容器不会漏跑）。
      const dedicatedToDrop = [
        ...replicaDbSnapshots.filter((s) => s.dedicatedContainer),
        // 台账孤儿：只剩容器名与库名，够 dropReplicaDb 走「整容器 rm -f -v」那条路
        ...ledgerEntries
          .filter((e) => e.status !== 'dropped' && e.dedicatedContainer && !replicaDbSnapshots.some((s) => s.dedicatedContainer === e.dedicatedContainer))
          .map((e) => ({ id: e.snapshotId ?? e.id, profileId: e.profileId ?? '', memberId: e.memberId ?? '', engine: e.engine, sourceDb: e.sourceDb ?? '', dbName: e.dbName, infraContainer: e.infraContainer, dedicatedContainer: e.dedicatedContainer, clonedAt: e.createdAt })),
      ];
      for (const snapshot of dedicatedToDrop) {
        if (!snapshot.dedicatedContainer) continue;
        try {
          await dropReplicaDb(snapshot, {});
        } catch (err) {
          console.warn(`[projects] 删除项目 ${project.id} 的专用隔离实例 ${snapshot.dedicatedContainer} 清理失败（墓碑会兜底 rm 容器）: ${(err as Error).message}`);
        }
      }
      try {
        await processTeardownTombstones({ shell, state: stateService, instanceId: config?.repoRoot ? computeCdsInstanceId(config.repoRoot) : undefined });
      } catch (err) {
        console.warn(`[projects] 删除项目 ${project.id} 的墓碑清理异常（收割器会重试）: ${(err as Error).message}`);
      }
      await processNetworkTeardowns(shell, stateService);
      if (dockerNetwork) {
        const result = await removeDockerNetwork(dockerNetwork);
        if (!result.ok) {
          console.warn(
            `[projects] failed to remove docker network ${dockerNetwork}: ${result.detail}`,
          );
        }
      }
      console.log(
        `[projects] 项目 ${project.id} 物理清理完成: ${teardownContainers.length} 个容器` +
        (dockerNetwork ? ` + 网络 ${dockerNetwork}` : ''),
      );
    })().catch(err => console.warn(`[projects] 网络清理稍后重试: ${(err as Error).message}`));

    const totalCascade =
      summary.branches.length +
      summary.buildProfiles.length +
      summary.infraServices.length +
      summary.routingRules.length;
    if (totalCascade > 0) {
      // eslint-disable-next-line no-console
      console.log(
        `[projects] cascade-removed for project ${project.id}: ` +
          `${summary.branches.length} branches, ` +
          `${summary.buildProfiles.length} buildProfiles, ` +
          `${summary.infraServices.length} infraServices, ` +
          `${summary.routingRules.length} routingRules`,
      );
    }

    res.status(200).json({
      ok: true,
      projectId: project.id,
      cascade: summary,
      ...(credentialCleanupFailed ? { warning: '项目已删除，镜像凭据尚未清理，请联系系统管理员检查凭据存储。' } : {}),
      // 容器/网络物理清理在后台进行；这里如实告知调度了哪些（expectation-management）。
      containerTeardown: {
        scheduled: teardownContainers,
        network: dockerNetwork ?? null,
      },
    });
  });

  // ── Project-scoped Agent Keys ──
  //
  // POST /api/projects/:id/agent-keys — sign a new project-bound agent key
  //   body: { label?: string, projectAccess?, planningAccess?, designAccess? }
  //   201 { keyId, plaintext, preview }  (plaintext shown ONCE, never stored)
  //
  // GET /api/projects/:id/agent-keys — list metadata (no plaintext, no hash)
  //
  // DELETE /api/projects/:id/agent-keys/:keyId — revoke (200 / 404)
  //
  // See doc rule no-rootless-tree + CLAUDE.md §6 — plaintext is the root
  // users bootstrap their Agent with; CDS never caches or echoes it again.

  router.post('/projects/:id/agent-keys', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({
        error: 'project_not_found',
        message: `Project '${req.params.id}' does not exist.`,
      });
      return;
    }
    // Project-key holders may only sign keys for their own project.
    const mismatch = assertProjectAccess(
      req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } },
      project.id,
    );
    if (mismatch) {
      res.status(mismatch.status).json(mismatch.body);
      return;
    }

    const body = (req.body || {}) as { label?: unknown; projectAccess?: unknown; planningAccess?: unknown; designAccess?: unknown; expiresInDays?: unknown; expiresAt?: unknown };
    if (body.projectAccess !== undefined && body.projectAccess !== 'rw' && body.projectAccess !== 'admin') {
      return res.status(400).json({ error: 'invalid_project_access', message: '请选择项目读写或项目管理员权限。' });
    }
    if (body.planningAccess !== undefined && body.planningAccess !== 'read' && body.planningAccess !== 'propose') {
      return res.status(400).json({ error: 'invalid_planning_access', message: '请选择工程规划只读或提案权限' });
    }
    if (body.designAccess !== undefined && body.designAccess !== 'read' && body.designAccess !== 'feedback' && body.designAccess !== 'publish') {
      return res.status(400).json({ error: 'invalid_design_access', message: '请选择设计只读、实施反馈或稿件发布权限' });
    }
    if ((body.projectAccess === 'admin' || body.planningAccess || body.designAccess) && !isHumanSystemOwner(req)) {
      return res.status(403).json({ error: 'owner_required', message: '请由登录 CDS 的系统管理员签发所选权限的项目密钥。' });
    }
    const now = new Date();
    const expiry = agentKeyExpiry(body, now);
    if ('error' in expiry) return res.status(400).json({ error: 'invalid_key_expiry', message: expiry.error });
    const requestedExpiry = expiry.expiresAt;
    // Label: auto-generate from timestamp when the user didn't supply one.
    const defaultLabel =
      '签发于 ' +
      now.toISOString().replace('T', ' ').slice(0, 16);
    const label = typeof body.label === 'string' && body.label.trim()
      ? body.label.trim().slice(0, 100)
      : defaultLabel;

    const actor = req as typeof req & {
      cdsAccess?: { keyId: string };
      cdsProjectKey?: { keyId: string };
    };
    const projectParent = actor.cdsProjectKey && stateService.getAgentKeys(project.id).find(key => key.id === actor.cdsProjectKey?.keyId);
    const globalParent = actor.cdsAccess && stateService.getGlobalAgentKeys().find(key => key.id === actor.cdsAccess?.keyId);
    const parentExpiry = globalParent?.expiresAt ?? (projectParent?.expiryMode === 'fixed' ? projectParent.expiresAt : undefined);
    const expiresAt = parentExpiry && (!requestedExpiry || parentExpiry < requestedExpiry) ? parentExpiry : requestedExpiry;
    const { issuer, issuedVia, createdBy } = agentKeySigner(req);

    let minted: ReturnType<typeof mintProjectAgentKey>;
    try {
      minted = mintProjectAgentKey(stateService, project, label, issuer, createdBy, {
        projectAccess: body.projectAccess, planningAccess: body.planningAccess, designAccess: body.designAccess,
        issuedByAccountId: verifiedHumanAccountId(req), issuedVia,
      }, expiresAt);
    } catch (err) {
      res.status(500).json({
        error: 'state_save_failed',
        message: (err as Error).message,
      });
      return;
    }

    res.status(201).set('Cache-Control', 'private, no-store').json(minted);
  });

  router.get('/projects/:id/agent-keys', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({
        error: 'project_not_found',
        message: `Project '${req.params.id}' does not exist.`,
      });
      return;
    }
    const entries = newestAgentKeys(stateService.getAgentKeys(project.id));
    res.json({
      canIssueRestrictedPermissions: isHumanSystemOwner(req),
      keys: entries.map((e) => ({
        id: e.id,
        label: e.label,
        scope: e.scope,
        projectAccess: e.projectAccess,
        planningAccess: e.planningAccess,
        designAccess: e.designAccess,
        designApproval: designApprovalReceipt(stateService, project.id, e),
        setupRead: stateService.projectSetupRead(project.id, e),
        usable: stateService.agentKeyUsability(project.id, e).usable,
        createdAt: e.createdAt,
        createdBy: e.createdBy,
        issuer: deriveAgentKeySource(e).type,
        issuedByAccountId: e.issuedByAccountId,
        lastUsedAt: e.lastUsedAt,
        expiresAt: e.expiresAt,
        expiryMode: e.expiryMode,
        revokedAt: e.revokedAt,
        status: e.revokedAt ? 'revoked' : 'active',
      })),
    });
  });

  router.get('/projects/:id/agent-keys/:keyId/activity', async (req, res) => {
    const project = stateService.getProject(req.params.id);
    const key = project && stateService.getAgentKeys(project.id).find(row => row.id === req.params.keyId);
    if (!project || !key) return res.status(404).json({ error: 'key_not_found', message: '这个项目没有这把 Key' });
    const mismatch = assertProjectAccess(req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } }, project.id);
    if (mismatch) return res.status(mismatch.status).json(mismatch.body);
    try {
      const items = await deps.agentActivity?.recent(project.id, key.id, 50) ?? [];
      return res.set('Cache-Control', 'private, no-store').json({ keyId: key.id,
        items: items.map(({ id, kind, text, object, ok, at, firstAt, count }) => ({ id, kind, text, object, ok, at, firstAt, count })) });
    } catch {
      return res.status(503).json({ error: 'activity_unavailable', message: '暂时读不到读写记录，请稍后重试' });
    }
  });

  router.delete('/projects/:id/agent-keys/:keyId', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({
        error: 'project_not_found',
        message: `Project '${req.params.id}' does not exist.`,
      });
      return;
    }
    const mismatch = assertProjectAccess(
      req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } },
      project.id,
    );
    if (mismatch) {
      res.status(mismatch.status).json(mismatch.body);
      return;
    }
    const target = stateService.getAgentKeys(project.id).find(key => key.id === req.params.keyId);
    const callerKey = (req as typeof req & {
      cdsProjectKey?: ProjectAgentKeyPermissions;
    }).cdsProjectKey;
    if (target?.projectAccess === 'admin' && !isHumanSystemOwner(req) && callerKey?.projectAccess !== 'admin') {
      return res.status(403).json({ error: 'owner_required', message: '请联系 CDS 系统管理员或项目管理员吊销这把密钥。' });
    }
    const ok = stateService.revokeAgentKey(project.id, req.params.keyId);
    if (!ok) {
      res.status(404).json({
        error: 'key_not_found',
        message: `Agent key '${req.params.keyId}' not found in project.`,
      });
      return;
    }
    res.json({ ok: true, keyId: req.params.keyId });
  });

  // ── Global (cdsg_) Agent Keys ──
  //
  // POST /api/global-agent-keys — sign a new global key with an access scope
  //   body: { label?: string, access?: { canCreateProjects, projects: 'all'|string[] } }
  //     access omitted → 安全默认「只能创建新项目」{ canCreateProjects:true, projects:[] }。
  //   201 { keyId, plaintext, preview, access }
  //   400 when the requested access grants nothing (can't create AND no projects).
  //   403 when the caller is using a project-scoped key (those can't
  //       escalate their own scope; only cookie auth or the bootstrap
  //       AI_ACCESS_KEY may mint globals).
  //
  // GET /api/global-agent-keys — list metadata (no plaintext), each with resolved access
  // DELETE /api/global-agent-keys/:keyId — revoke
  //
  // Global keys use the `cdsg_` prefix (parallel to `cdsp_` for project
  // keys) so the auth middleware can route them without a projectId
  // lookup. See server.ts findGlobalAgentKeyForAuth path.

  router.post('/global-agent-keys', (req, res) => {
    // 任何机器 Agent Key（项目级 cdsp_ 或全局 cdsg_，无论作用域）都无权签发全局
    // 通行证 —— 否则一把 create-only 全局 key 就能给自己签一把 projects:'all' 的
    // 全权 key，绕过隔离模型(Codex P1)。签发全局 key 是密钥管理动作,只允许人类
    // cookie 登录或 bootstrap 静态 AI_ACCESS_KEY(静态 key 不进 globalAgentKeys、
    // 不会被 stamp cdsAccess,故这里放行)。
    const machineKey = assertNotMachineAgentKey(req as unknown as { cdsProjectKey?: unknown; cdsAccess?: unknown });
    if (machineKey) {
      res.status(machineKey.status).json(machineKey.body);
      return;
    }

    const body = (req.body || {}) as {
      label?: string;
      access?: { canCreateProjects?: unknown; projects?: unknown };
      expiresInDays?: unknown;
      expiresAt?: unknown;
    };
    const now = new Date();
    const expiry = agentKeyExpiry(body, now);
    if ('error' in expiry) return res.status(400).json({ error: 'invalid_key_expiry', message: expiry.error });
    const { expiresAt } = expiry;
    const defaultLabel = 'Global 签发于 ' + now.toISOString().replace('T', ' ').slice(0, 16);
    const label = typeof body.label === 'string' && body.label.trim()
      ? body.label.trim().slice(0, 100)
      : defaultLabel;

    // 解析授权作用域。省略 access → 安全默认「只能创建新项目」(用户诉求:签发全局 key
    // 默认只给创建项目,怕别人搞坏现有项目)。给了 access → 逐字段校验,projects 数组
    // 过滤成真实存在的项目 id,避免写入幽灵 id。
    let access: AgentKeyAccess;
    if (!body.access) {
      access = { canCreateProjects: true, projects: [] };
    } else {
      const canCreateProjects = body.access.canCreateProjects === true;
      let projects: 'all' | string[];
      if (body.access.projects === 'all') {
        projects = 'all';
      } else if (Array.isArray(body.access.projects)) {
        const requested = body.access.projects.filter((p): p is string => typeof p === 'string');
        // 只保留真实存在的项目 id(去重)。
        const valid = new Set(stateService.getProjects().map((p) => p.id));
        projects = Array.from(new Set(requested)).filter((id) => valid.has(id));
      } else {
        projects = [];
      }
      access = { canCreateProjects, projects };
    }

    // 授权为空(既不能建项目、也不含任何现有项目)的 key 毫无用处,直接拒绝,避免
    // 用户误签一把什么都干不了的 key。
    if (!access.canCreateProjects && access.projects !== 'all' && access.projects.length === 0) {
      res.status(400).json({
        error: 'empty_access',
        message: '授权范围为空:请至少勾选「允许创建新项目」或选择一个现有项目。',
      });
      return;
    }
    // 多项目(≥2)作用域暂不支持(Codex P1,2026-07-09):单项目 cdsg_ key 靠
    // stampSingleProjectScope 透明继承所有 cdsp_ 逐路由防护而全局安全;≥2 个项目
    // 无法用单一 cdsProjectKey 别名表达,需逐 router 补 cdsAccess 才安全,列为后续。
    // 现阶段只放行:create-only([]) / 单项目([a]) / 所有项目('all')。
    if (access.projects !== 'all' && access.projects.length > 1) {
      res.status(400).json({
        error: 'multi_project_scope_unsupported',
        message: '暂不支持「多个指定项目」的全局 Key。请选单个项目、所有项目，或仅「允许创建新项目」。多项目授权即将支持。',
      });
      return;
    }

    // Plaintext layout: cdsg_<base64url 32 bytes>. No slug head — global
    // keys have no project scope, so the auth path walks the full list
    // (small, bounded) looking for a hash match.
    const suffix = randomBytes(32).toString('base64url');
    const plaintext = `cdsg_${suffix}`;
    const hash = createHash('sha256').update(plaintext).digest('hex');
    const keyId = randomBytes(4).toString('hex');

    const entry = {
      id: keyId,
      label,
      hash,
      scope: 'rw' as const,
      access,
      ...(expiresAt ? { expiresAt } : {}),
      createdAt: now.toISOString(),
      ...agentKeySigner(req),
      issuedByAccountId: verifiedHumanAccountId(req) ?? null,
    };
    try {
      stateService.addGlobalAgentKey(entry);
    } catch (err) {
      res.status(500).json({
        error: 'state_save_failed',
        message: (err as Error).message,
      });
      return;
    }

    res.status(201).set('Cache-Control', 'private, no-store').json({
      keyId,
      plaintext,
      preview: formatKeyPreview(plaintext),
      access,
      expiresAt,
    });
  });

  // GET /api/global-agent-keys/catalog?project=<id> — Agent Key 管理页的合并列表。
  //
  // 项目级 + 全局 Key 一张表，服务端给出签发来源、与鉴权同口径的当前状态、
  // 项目名和到期方式（services/agent-key-catalog.ts）。挂在 global-agent-keys
  // 前缀下是刻意的：这个前缀已经接入成员拒绝（human-project-access 未知路由
  // 一律拒）、集群主节点统一授权（clusterAuthorityPath）和嵌入式小组件的硬拒绝
  // 清单，换一个新前缀就得在三处各补一次，漏一处就是一条越权读口。
  //
  // 它暴露全部项目的 Key 元数据，所以任何机器 Agent Key 都不能读（与签发、吊销
  // 全局 Key 同一道门）；人类系统所有者与 bootstrap 静态 Key 可读。
  router.get('/global-agent-keys/catalog', (req, res) => {
    const machineKey = assertNotMachineAgentKey(req as unknown as { cdsProjectKey?: unknown; cdsAccess?: unknown });
    if (machineKey) {
      res.status(machineKey.status).json(machineKey.body);
      return;
    }
    const projectId = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined;
    if (projectId && !stateService.getProject(projectId)) {
      res.status(404).json({ error: 'project_not_found', message: `项目 ${projectId} 不存在，请从项目列表重新进入。` });
      return;
    }
    res.json({ canIssueRestrictedPermissions: isHumanSystemOwner(req), keys: buildAgentKeyCatalog({ state: stateService, projectId }) });
  });

  router.get('/global-agent-keys', (_req, res) => {
    const entries = newestAgentKeys(stateService.getGlobalAgentKeys());
    res.json({
      canIssueRestrictedPermissions: isHumanSystemOwner(_req),
      keys: entries.map((e) => ({
        id: e.id,
        label: e.label,
        scope: e.scope,
        // 解析后的授权作用域(存量 key 无 access → 解析为全权 admin)。
        access: StateService.resolveGlobalAgentKeyAccess(e),
        createdAt: e.createdAt,
        createdBy: e.createdBy,
        issuer: deriveAgentKeySource(e).type,
        expiresAt: e.expiresAt,
        issuedByAccountId: e.issuedByAccountId,
        lastUsedAt: e.lastUsedAt,
        revokedAt: e.revokedAt,
        status: e.revokedAt ? 'revoked' : 'active',
      })),
    });
  });

  router.delete('/global-agent-keys/:keyId', (req, res) => {
    // 同签发:任何机器 Agent Key 都无权吊销全局通行证(密钥管理动作)。
    const machineKey = assertNotMachineAgentKey(req as unknown as { cdsProjectKey?: unknown; cdsAccess?: unknown });
    if (machineKey) {
      res.status(machineKey.status).json(machineKey.body);
      return;
    }
    const ok = stateService.revokeGlobalAgentKey(req.params.keyId);
    if (!ok) {
      res.status(404).json({
        error: 'key_not_found',
        message: `Global agent key '${req.params.keyId}' not found.`,
      });
      return;
    }
    res.json({ ok: true, keyId: req.params.keyId });
  });

  return router;
}
