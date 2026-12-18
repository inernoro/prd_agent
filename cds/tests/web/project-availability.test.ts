import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { trackBranchSnapshot } from '../../web/src/pages/BranchListPage';
import { ApiError } from '../../web/src/lib/api.js';
import { projectUnavailable } from '../../web/src/lib/project-availability.js';
import { listReadError } from '../../web/src/lib/list-read.js';
import { reduceBranchListState } from '../../web/src/lib/branch-list-state.js';

describe('项目读取失败的界面语义', () => {
  it('已删除项目明确返回列表，不引导检测技术栈', () => {
    expect(projectUnavailable(new ApiError(404, {}, 'not found'))).toContain('项目不存在或已删除');
  });
  it('无权限不泄露项目存在性，暂时失败留给刷新重试', () => {
    expect(projectUnavailable(new ApiError(403, {}, 'forbidden'))).toContain('登录和项目权限');
    expect(projectUnavailable(new ApiError(502, {}, 'gateway', undefined, true))).toBeNull();
    expect(projectUnavailable(new Error('offline'))).toBeNull();
  });
});

const page = fs.readFileSync(new URL('../../web/src/pages/BranchListPage.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('BranchListPage.tsx', page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function declaration(name: string) {
  const node = ast.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
  if (!node) throw new Error(`Missing production function: ${name}`);
  return node.getText(ast);
}
function callback(name: string) {
  const component = ast.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'ProjectBranchList');
  if (!component) throw new Error('Missing production ProjectBranchList');
  let found: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name &&
        node.initializer && ts.isCallExpression(node.initializer)) found = node.initializer.arguments[0];
    ts.forEachChild(node, visit);
  };
  visit(component);
  if (!found) throw new Error(`Missing production callback: ${name}`);
  return found.getText(ast);
}

// 执行真实页面回调；HTTP结果与React状态setter是边界夹具，不代浏览器验收。
async function runLoad(name: 'refresh' | 'confirmEmptyBranchList' | 'refreshLiveBranches', project: unknown, branches: unknown[] | Error = [], warm: boolean | 'empty' = false,
  extras?: (url: string, signal: AbortSignal) => Promise<unknown>) {
  const old = { id: 'kept', projectId: 'current-project', status: 'running' };
  let state: any = warm ? {
    status: 'ok', project: { id: 'current-project', name: '原项目', branchCount: warm === 'empty' ? 0 : 1 },
    branches: warm === 'empty' ? [] : [old], lastKnownGoodBranches: warm === 'empty' ? [] : [old], remoteBranches: [],
  } : { status: 'loading' };
  const requests: string[] = [];
  const ctx: any = {
    ApiError, projectUnavailable, listReadError, reduceBranchListState, projectId: 'current-project', authPending: false, canManageConsole: Boolean(extras), AbortController, supplementalRead: { current: null },
    refreshVersion: { current: 0 }, pendingSnapshots: { current: new Set() }, trackBranchSnapshot,
    setState: (next: any) => { state = typeof next === 'function' ? next(state) : next; },
    apiRequest: async (url: string, init?: {signal: AbortSignal}) => {
      requests.push(url);
      if (url.split('?')[0] === '/api/projects/current-project') {
        if (project instanceof Error) throw project;
        return project;
      }
      if (url.startsWith('/api/branches?')) {
        if (branches instanceof Error) throw branches;
        return { branches };
      }
      if (url.includes('/preview-mode')) return { mode: 'multi' };
      if (extras && (url.startsWith('/api/infra?') || url.includes('/build-profiles'))) return extras(url, init!.signal);
      if (url.includes('/build-profiles')) return { profiles: [] };
      return {};
    },
    confirmEmptyBranchList: async () => {},
  };
  vm.createContext(ctx);
  const code = ['applyBranchListAction', 'fallbackProjectSummary', 'branchReadDenied'].map(declaration).join('\n') +
    `\nglobalThis.load = ${callback(name)}; globalThis.readInfrastructure = ${callback("readInfrastructure")};`;
  vm.runInContext(ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText, ctx);
  let controller: AbortController | undefined;
  const reload = async (forceLive = false) => {
    await ctx.load(false, forceLive);
    controller?.abort();
    controller = new AbortController();
    if (state.infraRequest) ctx.readInfrastructure(state.infraRequest, controller.signal);
  };
  await reload();
  return { state, requests, current: () => state, reload };
}

function envNoticeHarness(state: unknown, kind: 'missing-required' | 'pending-env') {
  let effect: ts.CallExpression | undefined;
  let availability = '';
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect' &&
        node.arguments[0]?.getText(ast).includes(`:${kind}:`)) effect = node;
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'projectNoticesAvailable') {
      availability = `const ${node.getText(ast)};`;
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  if (!effect) throw new Error(`Missing production notice effect: ${kind}`);
  const notices: any[] = [];
  let previousDependencies: unknown[] | undefined;
  const ctx = {
    state, projectId: 'current-project', noticeProject: { name: '原项目', slug: 'old-project' },
    pendingEnvKeys: ['TEST_ONLY'], missingRequiredKeys: ['TEST_ONLY'],
    window: { dispatchEvent: (event: any) => notices.push(event.detail) },
    CustomEvent: class { constructor(public type: string, public detail: unknown) { Object.assign(this, detail); } },
    displayName: (project: any) => project.name,
    projectEnvSettingsHref: () => '/project/current-project/settings',
    useEffect: (callback: () => void, dependencies: unknown[]) => {
      if (!previousDependencies || dependencies.some((value, i) => !Object.is(value, previousDependencies![i]))) {
        previousDependencies = [...dependencies];
        callback();
      }
    },
  };
  const code = ts.transpileModule(`(() => { ${availability} ${effect.getText(ast)}; })();`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  vm.createContext(ctx);
  const render = (next: unknown) => { ctx.state = next; vm.runInContext(code, ctx); };
  render(state);
  return { notices, render };
}

function runEnvNotice(state: unknown, kind: 'missing-required' | 'pending-env') {
  return envNoticeHarness(state, kind).notices;
}

describe('项目权威失效后不发布配置死链通知', () => {
  for (const kind of ['missing-required', 'pending-env'] as const) {
    it(`${kind} 分支更新不重发，可用性恢复仍正常提醒`, () => {
      const state = { status: 'ok', project: { id: 'current-project' }, branches: [] };
      const harness = envNoticeHarness(state, kind);
      for (let i = 0; i < 3; i++) harness.render({ ...state, branches: [{ id: `updated-${i}` }] });
      expect(harness.notices).toHaveLength(1);
      harness.render({ ...state, projectWarning: 'gateway' });
      harness.render({ status: 'unavailable', message: 'not found' });
      expect(harness.notices).toHaveLength(1);
      harness.render(state);
      expect(harness.notices).toHaveLength(2);
    });
    it(`${kind} 在权威失败后即使缓存项目和配置键仍存在也不发通知`, async () => {
      for (const status of [401, 403, 404]) {
        const { state } = await runLoad('refresh', new ApiError(status, {}, 'unavailable'), [], true);
        expect(runEnvNotice(state, kind)).toEqual([]);
      }
    });
    it(`${kind} 保留真实可用项目提醒并抑制元信息降级提醒`, async () => {
      const { state } = await runLoad('refresh', { id: 'current-project', name: '真实项目', branchCount: 0 });
      const notices = runEnvNotice(state, kind);
      expect(notices).toHaveLength(1);
      expect(notices[0].id).toBe(`branch:current-project:${kind}:TEST_ONLY`);
      expect(runEnvNotice({ ...state, projectWarning: 'gateway' }, kind)).toEqual([]);
    });
  }
});

describe('真实分支页项目读取回调', () => {
  it('配置挂起时列表和基础设施独立可用，新一轮取消旧请求，迟到结果不能覆盖新快照', async () => {
    let resolveSlow!: (data: unknown) => void;
    const pending = new Promise(resolve => { resolveSlow = resolve; });
    const signals: AbortSignal[] = [];
    const project = { id: 'current-project', name: 'test', branchCount: 1,
      branchPreview: { mode: 'port', address: { previewDomain: 'preview.test' } } };
    const result = await runLoad('refresh', project, [{ id: 'live', projectId: project.id }], false, async (url, signal) => {
      if (url.startsWith('/api/infra?')) return { services: [{ id: 'mysql' }] };
      signals.push(signal);
      return signals.length === 1 ? pending : { profiles: [{ id: 'latest' }] };
    });
    expect(result.requests.some(url => url.endsWith('/preview-mode') || url.startsWith('/api/config'))).toBe(false);
    expect(result.current()).toMatchObject({ status: 'ok', previewMode: 'port', buildProfilesLoaded: false,
      branches: [{ id: 'live' }], config: { previewDomain: 'preview.test' } });
    await vi.waitFor(() => expect(result.current().hasSchemafulInfra).toBe(true));
    await result.reload();
    expect(signals[0].aborted).toBe(true);
    await vi.waitFor(() => expect(result.current().buildProfilesLoaded).toBe(true));
    resolveSlow({ profiles: [{ id: 'stale' }] });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(result.current().buildProfiles).toEqual([{ id: 'latest' }]);
  });
  it('手动刷新会强制核对当前项目的基础设施，上一轮迟到的结果不能覆盖它', async () => {
    let release!: (data: unknown) => void;
    const pending = new Promise(resolve => { release = resolve; });
    const signals: AbortSignal[] = [];
    const project = { id: 'current-project', branchPreview: { mode: 'multi', address: {} } };
    const result = await runLoad('refresh', project, [], false, async (url, signal) => {
      if (!url.startsWith('/api/infra?')) return { profiles: [] };
      signals.push(signal);
      return signals.length === 1 ? pending : { services: [{ id: 'redis' }] };
    });
    await result.reload(true);
    expect(signals[0].aborted).toBe(true);
    expect(result.requests.filter(url => url.startsWith('/api/infra?'))).toEqual([
      '/api/infra?project=current-project&live=false', '/api/infra?project=current-project&live=true',
    ]);
    await vi.waitFor(() => expect(result.current().infraServices).toEqual([{ id: 'redis' }]));
    release({ services: [{ id: 'mysql' }] });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(result.current()).toMatchObject({ hasSchemafulInfra: false, infraServices: [{ id: 'redis' }] });
  });
  it('普通成员首读和刷新都不能发出设施请求，构建配置仍正常读取', async () => {
    const result = await runLoad('refresh', { id: 'current-project', branchPreview: { mode: 'multi', address: {} } });
    await result.reload();
    expect(result.requests.filter(url => url.startsWith('/api/build-profiles?'))).toHaveLength(2);
    expect(result.requests.some(url => url.startsWith('/api/infra?'))).toBe(false);
    expect(result.current()).toMatchObject({ status: 'ok', infraServices: [], hasSchemafulInfra: false });
  });
  it('配置失败保持未知，老版本项目响应仍从原接口读取地址和模式', async () => {
    const result = await runLoad('refresh', { id: 'current-project', name: 'test' }, [], false, async () => {
      throw new Error('temporary failure');
    });
    expect(result.requests).toContain('/api/projects/current-project/preview-mode');
    expect(result.requests).toContain('/api/config?view=preview-address');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(result.current()).toMatchObject({ status: 'ok', buildProfilesLoaded: false, previewMode: 'multi' });
  });

  for (const name of ['refresh', 'confirmEmptyBranchList'] as const) {
    for (const status of [401, 403, 404]) {
      it(`${name} 对权威${status}撤销可操作项目状态`, async () => {
        const { state, requests } = await runLoad(name, new ApiError(status, {}, 'unavailable'), [], true);
        expect(requests).toContain(name === 'refresh' ? '/api/projects/current-project?view=branch-list' : '/api/projects/current-project');
        expect(state.status).toBe('unavailable');
        expect(state).not.toHaveProperty('project');
        expect(state).not.toHaveProperty('branches');
        expect(state.message).toContain(status === 404 ? '项目不存在或已删除' : '登录和项目权限');
      });
    }
    it(`${name} 暂时元信息失败仍保留已确认分支`, async () => {
      const kept = { id: 'kept', projectId: 'current-project', status: 'running' };
      const { state } = await runLoad(name, new ApiError(502, {}, 'gateway', undefined, true), [kept], true);
      expect(state.status).toBe('ok');
      expect(state.branches).toEqual([kept]);
      expect(state.projectWarning).toContain('服务暂时不可用，请稍后重试');
      expect(state.projectWarning).not.toMatch(/HTTP|502|gateway/);
    });
  }
  it('首屏耗尽重试后结束加载，有有效快照才允许静默保留', async () => {
    const failure = new ApiError(503, '', 'gateway', undefined, true);
    const project = { id: 'current-project' };
    const cold = await runLoad('refresh', project, failure);
    expect(cold.state).toMatchObject({ status: 'error', failure: { resource: 'branches', httpStatus: 503 } });
    expect(cold.requests).toHaveLength(2);
    const warm = await runLoad('refresh', project, failure, true);
    expect(warm.state).toMatchObject({ status: 'ok', branches: [{ id: 'kept' }] });
  });
  for (const name of ['refresh', 'confirmEmptyBranchList', 'refreshLiveBranches'] as const) {
    it.each([401, 403])(`${name} 分支读取明确返回 %i 时不保留上一次的可操作卡片`, async status => {
      const { state } = await runLoad(name, { id: 'current-project' }, new ApiError(status, {}, 'forbidden', '1234abcd'), true);
      expect(state).toMatchObject({ status: 'unavailable', failure: { resource: 'branches', requestId: '1234abcd', httpStatus: status } });
      expect(state.message).not.toMatch(/HTTP|401|403|forbidden/);
      expect(state).not.toHaveProperty('branches');
    });
  }
  it.each([[408, '等待超时'], [429, '请求过于频繁'], [503, '服务暂时不可用'], [504, '等待超时']] as const)(
    '读取异常 %i 只在诊断中保留状态，普通用户获得恢复建议', (status, reason) => {
      for (const source of ['projects', 'project', 'branches'] as const) {
        const result = listReadError(source, new ApiError(status, {}, 'gateway /api/branches', '1234abcd'));
        expect(result.message).toContain(reason);
        expect(result.message).toContain('请稍后');
        expect(result.message).not.toMatch(/HTTP|\d|gateway|\/api/);
        expect(result.failure).toEqual({ resource: source, httpStatus: status, requestId: '1234abcd' });
      }
    });
  it('首次元信息失败且无分支时不构造新项目引导', async () => {
    const { state } = await runLoad('refresh', new Error('offline'));
    expect(state.status).toBe('error');
    expect(state.message).toContain('项目读取失败');
  });
  it('临时元信息失败与空列表不能抹掉已确认分支', async () => {
    const { state } = await runLoad('refresh', new ApiError(502, {}, 'gateway', undefined, true), [], true);
    expect(state.status).toBe('ok');
    expect(state.branches.map((b: any) => b.id)).toEqual(['kept']);
    expect(state.lastKnownGoodBranches.map((b: any) => b.id)).toEqual(['kept']);
    expect(state.projectWarning).toContain('服务暂时不可用，请稍后重试');
  });
  it('临时元信息失败仍保留已确认的真实空项目', async () => {
    const { state } = await runLoad('refresh', new ApiError(502, {}, 'gateway', undefined, true), [], 'empty');
    expect(state.status).toBe('ok');
    expect(state.branches).toEqual([]);
    expect(state.lastKnownGoodBranches).toEqual([]);
    expect(state.projectWarning).toContain('服务暂时不可用，请稍后重试');
  });
  it('真实项目成功读取仍正常显示确认的空项目', async () => {
    const { state } = await runLoad('refresh', { id: 'current-project', name: '真实项目', branchCount: 0 });
    expect(state.status).toBe('ok');
    expect(state.project.name).toBe('真实项目');
    expect(state.branches).toEqual([]);
  });
});
