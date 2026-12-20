import type { Request } from 'express';
import type { PlanningActor } from '../shared/engineering-planning.js';
import type { CdsUser } from '../domain/auth.js';
import type { StateService } from './state.js';
import { canHumanAccessProject } from './human-project-access.js';
import { isAuthenticatedHuman } from './human-auth.js';
import { dtsCredentialAllowed } from './dts-access.js';
import type { DesignAuthor } from '../shared/design-workspace.js';
import type { AgentKey, Project } from '../types.js';

export function normalizeJointRepoKey(
  project: Pick<Project, 'githubRepoFullName' | 'gitRepoUrl' | 'mirror'> | undefined,
): string | undefined {
  if (!project || project.mirror) return undefined;
  const fullName = project.githubRepoFullName?.trim().toLowerCase();
  if (fullName) return fullName;
  const rawUrl = project.gitRepoUrl?.trim();
  if (!rawUrl) return undefined;
  const sshMatch = /^git@([^:]+):(.+?)(?:\.git)?\/?$/i.exec(rawUrl);
  if (sshMatch) {
    const host = sshMatch[1]!.toLowerCase();
    const repoPath = sshMatch[2]!.replace(/^\/+|\/+$/g, '').toLowerCase();
    return host === 'github.com' ? repoPath : `${host}/${repoPath}`;
  }
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const repoPath = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').toLowerCase();
    if (!repoPath) return undefined;
    return host === 'github.com' ? repoPath : `${host}/${repoPath}`;
  } catch {
    return rawUrl.replace(/\.git\/?$/i, '').replace(/\/+$/g, '').toLowerCase() || undefined;
  }
}

/**
 * 解析同仓联合项目组（一个仓库绑定多个 CDS 项目时，所有联合项目成员均享有画板访问与编辑权限）。
 */
export function resolveJointBoardProjectIds(state: StateService, projectId: string): string[] {
  const target = state.getProject(projectId);
  if (!target) return [projectId];
  const repoKey = normalizeJointRepoKey(target);
  if (!repoKey) return [target.id];
  const matched = state
    .getProjects()
    .filter(candidate => normalizeJointRepoKey(candidate) === repoKey)
    .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || '') || a.id.localeCompare(b.id))
    .map(candidate => candidate.id);
  if (!matched.includes(target.id)) matched.push(target.id);
  return matched.length ? matched : [target.id];
}

/**
 * 解析同仓联合项目的画板存储槽位列表：
 * 同仓项目统一写入稳定的仓库级主槽位 `repo:<normalizedRepoKey>`（仅占一份存储且不受项目顺序或单个项目删除影响），
 * 同时在读取时兼容合并各联合项目下的历史遗留槽位，确保已有画板与版本快照零丢失。
 */
export function resolveJointBoardStorageSlots(state: StateService, projectId: string): string[] {
  const target = state.getProject(projectId);
  if (!target) return [projectId];
  const repoKey = normalizeJointRepoKey(target);
  if (!repoKey) return [target.id];
  return [`repo:${repoKey}`, ...resolveJointBoardProjectIds(state, projectId)];
}

export function designProjectKeyAuthor(credential: AgentKey): DesignAuthor {
  const kind = credential.designAccess === 'publish' ? 'design-agent'
    : credential.designAccess === 'feedback' ? 'impl-agent' : 'agent';
  return { id: credential.principalId ?? `project-key:${credential.designPublisherKeyId ?? credential.id}`, label: credential.label, kind };
}

export function designProjectKeyOwnerUserId(credential: AgentKey): string | undefined {
  const principal = credential.principalId?.trim();
  if (principal?.startsWith('human:')) {
    const boundUserId = principal.slice('human:'.length).trim();
    if (boundUserId) return boundUserId;
  }
  const issuedBy = typeof credential.issuedByAccountId === 'string' ? credential.issuedByAccountId.trim() : '';
  return issuedBy || undefined;
}

export function resolveEngineeringPlanningAccess(req: Request, state: StateService, projectId: string,
  workspace: 'planning' | 'design' = 'planning'): (PlanningActor & { gitPublishOnly?: true; requireGitSource?: true; feedback?: true;
    designRole?: 'design-agent' | 'impl-agent'; ownerUserId?: string }) | null {
  const project = state.getProject(projectId);
  if (!project || project.id !== projectId || project.mirror) return null;
  const request = req as Request & {
    cdsProjectKey?: { projectId: string; keyId: string };
    cdsAccess?: unknown;
    cdsPrincipal?: unknown;
    _aiSession?: unknown;
    cdsUser?: CdsUser;
  };
  const key = request.cdsProjectKey;
  if (key) {
    if (key.projectId !== projectId || !dtsCredentialAllowed(state, { kind: 'project-key', id: key.keyId }, projectId, workspace)) return null;
    const credential = state.getAgentKeys(projectId).find(item => item.id === key.keyId);
    if (!credential) return null;
    const designAuthor = workspace === 'design' ? designProjectKeyAuthor(credential) : undefined;
    const designRole = designAuthor?.kind === 'design-agent' || designAuthor?.kind === 'impl-agent' ? designAuthor.kind : undefined;
    const keyOwnerId = designProjectKeyOwnerUserId(credential);
    const identity = { kind: 'agent' as const, id: designAuthor?.id ?? credential.principalId ?? `project-key:${credential.id}`,
      label: credential.label, ...(designRole ? { designRole } : {}), ...(keyOwnerId ? { ownerUserId: keyOwnerId } : {}) };
    if (project.agentKeyCollaboration) {
      return { ...identity, permissions: ['read', 'propose', 'write'], projectCollaborator: true,
        ...(workspace === 'design' && credential.designAccess === 'publish' ? { requireGitSource: true } : {}) };
    }
    if (workspace === 'design' && credential.designAccess) {
      if (credential.designAccess === 'publish') return { ...identity, permissions: ['read', 'write'], gitPublishOnly: true };
      return { ...identity, permissions: ['read'], ...(credential.designAccess === 'feedback' ? { feedback: true } : {}) };
    }
    return {
      ...identity,
      permissions: credential.planningAccess === 'read' ? ['read'] : credential.planningAccess === 'propose'
        ? ['read', 'propose'] : ['read', 'propose', 'write'],
    };
  }
  if (request.cdsAccess || request.cdsPrincipal || request._aiSession || !isAuthenticatedHuman(req)
    || !request.cdsUser?.id || request.cdsUser.id === 'anonymous' || request.cdsUser.status === 'disabled'
    || !canHumanAccessProject(req, state, projectId)) return null;
  return {
    kind: 'human',
    id: request.cdsUser.id,
    label: request.cdsUser.name || request.cdsUser.username || request.cdsUser.id,
    permissions: ['read', 'propose', 'write', 'approve'],
    ...(project.agentKeyCollaboration ? { projectCollaborator: true } : {}),
  };
}
