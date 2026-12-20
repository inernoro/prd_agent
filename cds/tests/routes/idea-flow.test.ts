import { describe, expect, it } from 'vitest';
import { normalizedIdeaPath } from '../../src/routes/idea-flow.js';
import { projectKeyAllowsRequest, resolveApiLabel } from '../../src/server.js';

const projectId = 'idea-repo';
const state = { getProject: (id: string) => (id === projectId ? { id: projectId, agentKeyCollaboration: false } : undefined) } as never;
const allows = (key: Record<string, unknown>, method: string, path: string) =>
  projectKeyAllowsRequest({ method, path, query: {} } as never, { keyId: 'k', projectId, ...key } as never, state);

describe('想法流程路由', () => {
  it('路径归一：看板、命令、详情、同步、推草稿', () => {
    expect(normalizedIdeaPath(`/api/projects/${projectId}/ideas`)).toBe('/api/projects/:projectId/ideas');
    expect(normalizedIdeaPath(`/api/projects/${projectId}/ideas/commands`)).toBe('/api/projects/:projectId/ideas/commands');
    expect(normalizedIdeaPath(`/api/projects/${projectId}/ideas/IDEA-001`)).toBe('/api/projects/:projectId/ideas/:ideaId');
    expect(normalizedIdeaPath(`/_cds/api/projects/${projectId}/ideas/IDEA-001/sync?x=1`)).toBe('/api/projects/:projectId/ideas/:ideaId/sync');
    expect(normalizedIdeaPath(`/api/projects/${projectId}/ideas/IDEA-001/drafts`)).toBe('/api/projects/:projectId/ideas/:ideaId/drafts');
    expect(normalizedIdeaPath(`/api/projects/${projectId}/ideas/IDEA-001/connect`)).toBe('/api/projects/:projectId/ideas/:ideaId/connect');
    expect(normalizedIdeaPath(`/api/projects/${projectId}/ideas/IDEA-001/other`)).toBeUndefined();
  });

  it('项目凭据：都能读；能提交命令的是项目读写、设计、规划提案凭据；只读规划凭据不能写', () => {
    const board = `/api/projects/${projectId}/ideas`;
    const commands = `${board}/commands`;
    for (const key of [{ projectAccess: 'rw' }, { designAccess: 'publish' }, { planningAccess: 'propose' }]) {
      expect(allows(key, 'GET', board)).toBe(true);
      expect(allows(key, 'POST', commands)).toBe(true);
      expect(allows(key, 'POST', `${board}/IDEA-001/drafts`)).toBe(true);
    }
    expect(allows({ planningAccess: 'read' }, 'POST', `${board}/IDEA-001/drafts`)).toBe(false);
    expect(allows({ planningAccess: 'read' }, 'GET', `${board}/IDEA-001/sync`)).toBe(true);
    expect(allows({ planningAccess: 'read' }, 'POST', commands)).toBe(false);
    expect(allows({ projectAccess: 'rw' }, 'POST', `${board}/IDEA-001/connect`)).toBe(false);
    expect(allows({ projectAccess: 'rw' }, 'DELETE', board)).toBe(false);
    expect(allows({ projectAccess: 'rw' }, 'GET', `/api/projects/other/ideas`)).toBe(false);
  });

  it('Activity 面板有中文标签', () => {
    expect(resolveApiLabel('GET', `/api/projects/${projectId}/ideas`)).toBe('查看想法看板');
    expect(resolveApiLabel('POST', `/api/projects/${projectId}/ideas/commands`)).toBe('提交想法变更');
    expect(resolveApiLabel('GET', `/api/projects/${projectId}/ideas/IDEA-001`)).toBe('查看想法详情');
    expect(resolveApiLabel('GET', `/api/projects/${projectId}/ideas/IDEA-001/sync`)).toBe('同步想法状态');
    expect(resolveApiLabel('POST', `/api/projects/${projectId}/ideas/IDEA-001/drafts`)).toBe('推送想法设计草稿');
    expect(resolveApiLabel('GET', `/api/projects/${projectId}/ideas/IDEA-001/connect`)).toBe('查看想法接入进度');
  });
});
