import { describe, expect, it } from 'vitest';
import type { RouteRecord } from '../../src/forwarder/types.js';
import type { BranchEntry, Project } from '../../src/types.js';
import { widgetReadKind, widgetReadScope } from '../../src/services/widget-read-scope.js';

const project = { id: 'prd-agent', slug: 'map' } as Project;
const state = {
  getBranch: (id: string) => ({ id, projectId: project.id } as BranchEntry),
  getProject: (id: string) => id === project.id ? project : undefined,
};
const a3 = 'prd-agent-feat-llmgw-console-a3';
const host = 'llmgw-console-a3-feat-prd-agent-llmgw.example.test';
const route: RouteRecord = { _id: '1', host, branchId: a3, weight: 100, upstreamPort: 9100 };

describe('服务预览域的浮窗只读归属', () => {
  it.each([[host, a3], ['main-prd-agent-llmgw.example.test', 'prd-agent-main'],
    ['main-prd-agent.example.test', 'prd-agent-main']])('完整匹配 %s，支持同分支多副本', (name, id) => {
    const published = [{ ...route, host: name, branchId: id }, { ...route, _id: '2', host: name, branchId: id, upstreamPort: 9200 }];
    for (const path of ['/api/branches', '/api/branches/stream']) {
      const kind = widgetReadKind('GET', path + '?branch=' + id);
      expect(kind).toBe('branch');
      expect(widgetReadScope(name, kind!, { branch: id }, '', '', published, state))
        .toEqual({ projectId: project.id, projectSlug: project.slug });
    }
    expect(widgetReadScope(name, 'project', { project: project.id }, id, project.id, published, state)).toBeDefined();
  });

  it('未发布、停用、归属冲突或来源不一致均拒绝，不从域名后缀猜测', () => {
    const read = (routes: RouteRecord[], id = '', pid = '') =>
      widgetReadScope(host, 'branch', { branch: a3 }, id, pid, routes, state);
    expect(read([], a3, project.id)).toBeUndefined();
    expect(read([{ ...route, weight: 0 }])).toBeUndefined();
    expect(read([{ ...route, host: 'unrelated.example.test' }])).toBeUndefined();
    expect(read([route, { ...route, branchId: 'other' }])).toBeUndefined();
    expect(read([route], 'other')).toBeUndefined();
    expect(read([route], a3, 'other')).toBeUndefined();
    for (const flag of ['mirror', 'archive', 'deleting']) {
      expect(widgetReadScope(host, 'branch', { branch: a3 }, '', '', [route], {
        ...state, getBranch: id => ({ ...state.getBranch(id), [flag]: true }),
      })).toBeUndefined();
    }
    expect(widgetReadScope(host, 'branch', { branch: a3 }, '', '', [route], { ...state, getProject: () => undefined })).toBeUndefined();
  });

  it('转发器与直连都限制查询到当前分支和项目，拒绝省略、越界和重复参数', () => {
    for (const routes of [[route], undefined]) {
      const id = routes ? '' : a3;
      for (const query of [{}, { branch: 'prd-agent-main' }, { branch: [a3, a3] }, { branch: a3, project: 'other' }]) {
        expect(widgetReadScope(host, 'branch', query, id, '', routes, state)).toBeUndefined();
      }
      for (const query of [{}, { project: 'other' }, { project: [project.id] }]) {
        expect(widgetReadScope(host, 'project', query, id, '', routes, state)).toBeUndefined();
      }
    }
    expect(widgetReadScope(host, 'branch', { branch: a3 }, '', '', undefined, state)).toBeUndefined();
    expect(widgetReadScope(host, 'branch', { branch: a3 }, a3, project.id, undefined, state)).toBeDefined();
  });

  it('不扩展到写入、日志、身份或管理路由', () => {
    expect(widgetReadKind('GET', '/api/build-profiles?project=p')).toBe('project');
    expect(widgetReadKind('POST', '/api/branches')).toBeUndefined();
    for (const path of ['/api/branches/b/deploy', '/api/branches/b/container-logs', '/api/hosted-sso/panel/status',
      '/api/branches/stream-other', '/api/projects', '/api/self-update']) expect(widgetReadKind('GET', path)).toBeUndefined();
  });
});
