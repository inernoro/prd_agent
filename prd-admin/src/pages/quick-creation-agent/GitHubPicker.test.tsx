// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import GitHubPicker from './GitHubPicker';

const api = vi.hoisted(() => ({
  auth: vi.fn(), repos: vi.fn(), branches: vi.fn(), files: vi.fn(), add: vi.fn(), navigate: vi.fn(),
  projects: vi.fn(), source: vi.fn(), profiles: vi.fn(), sessions: vi.fn(), create: vi.fn(),
}));
vi.mock('@/stores/authStore', () => ({ useAuthStore: { getState: () => ({ user: { userId: 'me' } }) } }));
vi.mock('react-router-dom', async importOriginal => ({
  ...await importOriginal<typeof import('react-router-dom')>(), useNavigate: () => api.navigate,
}));
vi.mock('../document-store/GitHubSyncWizard', () => ({ ConnectStep: () => <span>连接账号</span> }));
vi.mock('@/services/real/quickCreation', () => ({ addGitHubDocument: api.add }));
vi.mock('@/services/real/githubConnect', () => ({
  getGitHubAuthStatus: api.auth, listGitHubRepositories: api.repos, listGitHubBranches: api.branches,
  listGitHubDocuments: api.files,
}));
vi.mock('@/services/real/infraConnections', () => ({ listCodeProjects: api.projects }));
vi.mock('@/services/real/infraAgentSessions', () => ({
  listInfraAgentRuntimeProfiles: api.profiles, getProjectSource: api.source,
  listInfraAgentSessions: api.sessions, createInfraAgentSession: api.create,
}));
const ok = (data: unknown) => ({ success: true, data });
const items = (...rows: unknown[]) => ok({ items: rows });
const path = 'README.md';
const file = { path, name: path, type: 'file', size: 2345, sha: 'a'.repeat(40) };
const source = { gitRepository: 'org/project', gitRef: 'codex/work', available: true };
const connection = { id: 'project-test', partner: 'cds', partnerBaseUrl: 'https://cds.example.org', status: 'active',
  partnerName: '开发', projectId: 'app', codeRuntimeProfileId: 'agent' };
const session = { id: 'abc', userId: 'me', connectionId: 'project-test', clientApp: 'map-cloud-app',
  cdsProjectId: 'app', runtimeProfileId: 'agent', toolPolicy: 'code-writable-confirm', ...source, updatedAt: '2026-12-19', title: '现有项目' };
const close = vi.fn();
const pick = vi.fn();
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  api.auth.mockResolvedValue(ok({ connected: true }));
  api.repos.mockResolvedValue(items(...['project', 'other'].map(repo => ({ id: repo, owner: 'org', repo, fullName: 'org/' + repo, defaultBranch: 'main' }))));
  api.files.mockResolvedValue(items(file));
  api.branches.mockResolvedValue(items({ name: 'dev/test' }));
  api.add.mockImplementation(async github => ok({ id: 'document', github }));
  api.projects.mockResolvedValue(items({ ...connection, id: 'shared' }, connection));
  api.source.mockResolvedValue(ok(source));
  api.profiles.mockResolvedValue(items({ id: 'agent', hasApiKey: true, baseUrl: '/agent', runtime: 'claude-sdk', protocol: 'anthropic' }));
  api.sessions.mockResolvedValue(items(session, { ...session, id: 'b', title: '他人', userId: 'other' },
    { ...session, id: 'c', title: '其他仓库', gitRepository: 'org/other' }));
  api.create.mockResolvedValue(ok({ item: session }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
const open = (code = false, allowCode = true) => act(async () => root.render(
  <GitHubPicker userId="me" allowCode={allowCode} startCode={code} ask="在地图上画出线路" onPick={pick} onClose={close} />));
const confirm = () => document.querySelector<HTMLButtonElement>('[data-qc="github-confirm"]')!;
async function click(text: string) {
  const all = Array.from(document.querySelectorAll('button'));
  const button = all.find(b => b.textContent === text) ?? all.find(b => b.textContent?.includes(text));
  expect(button?.disabled, text).toBe(false);
  await act(async () => button!.click());
}

it('切换仓库和分支时清空选择，主分支不在列表时仍能选，按确认后才导入', async () => {
  await open();
  await click('org/other');
  await click(path);
  await click('org/project');
  expect(confirm().disabled).toBe(true);
  await click(path);
  await click('main');
  expect(confirm().disabled).toBe(true);
  expect(document.body.textContent).toContain('默认');
  await click('dev/test');
  expect(document.querySelector('[aria-label="GitHub 仓库"]')?.textContent).toContain('默认分支 main');
  expect(document.querySelector('[aria-label="选择分支，当前为dev/test"]')).not.toBeNull();
  await click(path);
  expect(api.add).not.toHaveBeenCalled();
  await click('放入稿件');
  expect(api.add.mock.calls).toEqual([[{ owner: 'org', repo: 'project', branch: 'dev/test', path, sha: file.sha }]]);
  expect(pick).toHaveBeenCalledOnce();
  expect(api.projects).not.toHaveBeenCalled();
});
it('文件更新后清空过时的选择，不把新内容混入当前稿件', async () => {
  api.add.mockResolvedValue({ success: false, error: { code: 'GITHUB_DOCUMENT_CHANGED', message: '文档更新了' } });
  await open();
  await click('org/project');
  await click(path);
  await click('放入稿件');
  expect(pick).not.toHaveBeenCalled();
  expect(confirm().disabled).toBe(true);
  expect(document.body.textContent).toContain('文档更新了');
});
it('浏览中授权失效时停在重新连接，避免反复加载仓库', async () => {
  api.repos.mockResolvedValueOnce({ success: false, error: { code: 'GITHUB_TOKEN_EXPIRED' } });
  await open();
  expect(document.body.textContent).toContain('连接账号');
  expect(api.auth).toHaveBeenCalledOnce();
  expect(api.repos).toHaveBeenCalledOnce();
  expect(confirm().disabled).toBe(true);
});
it('已附稿件时只允许继续添加文档，取消不发送也不创建附件', async () => {
  await open(true, false);
  expect(document.body.textContent).not.toContain('修改代码');
  await click('org/project');
  await click(path);
  await click('取消');
  expect(close).toHaveBeenCalledOnce();
  expect(api.add).not.toHaveBeenCalled();
  expect(api.create).not.toHaveBeenCalled();
});
it('只展示本人的专用连接和同一分支的对话，续改时不创建新对话', async () => {
  await open(true);
  expect(api.source.mock.calls).toEqual([['project-test']]);
  expect(document.body.textContent).not.toMatch(/他人|其他仓库/);
  await click('现有项目');
  await click('继续对话');
  expect(api.create).not.toHaveBeenCalled();
  expect(api.navigate).toHaveBeenCalledWith('/cds-agent?sessionId=abc', { state: {
    githubStart: { user: 'me', id: 'abc', ask: '在地图上画出线路' },
  } });
});
it('编程池暂不可用时仍能打开同一项目原对话核对恢复，不能创建', async () => {
  api.source.mockResolvedValue(ok({ ...source, available: false }));
  await open(true);
  expect(confirm().disabled).toBe(true);
  expect(document.body.textContent).toContain('恢复进度');
  expect(document.body.textContent).not.toMatch(/他人|其他仓库|新建开发对话/);
  await click('现有项目');
  await click('继续对话');
  expect(api.create).not.toHaveBeenCalled();
  expect(api.navigate).toHaveBeenCalledWith('/cds-agent?sessionId=abc', expect.anything());
});
it('重新检查失败时清空此前选择，不使用旧项目继续操作', async () => {
  api.source.mockResolvedValueOnce(ok({ ...source, available: false }));
  await open(true);
  await click('现有项目');
  expect(confirm().disabled).toBe(false);
  api.source.mockResolvedValueOnce({ success: false });
  await click('重新检查');
  expect(confirm().disabled).toBe(true);
  expect(document.body.textContent).not.toContain('现有项目');
  expect(api.create).not.toHaveBeenCalled();
  expect(api.navigate).not.toHaveBeenCalled();
});
it('文档读取授权无法指定代码分支，创建时使用已配对项目并要求提交确认', async () => {
  await open();
  await click('org/other');
  await click(path);
  await click('修改代码');
  expect(api.create).not.toHaveBeenCalled();
  await click('新建对话');
  expect(api.add).not.toHaveBeenCalled();
  expect(api.create).toHaveBeenCalledWith(expect.objectContaining({
    connectionId: 'project-test', runtimeProfileId: 'agent', toolPolicy: 'code-writable-confirm',
    gitRef: 'codex/work', gitRepository: 'org/project',
  }));
  expect(api.navigate).toHaveBeenCalledOnce();
});
it('未绑定开发分支时不把默认分支当作修改目标', async () => {
  api.source.mockResolvedValue(ok({ ...source, gitRef: 'main' }));
  await open(true);
  expect(confirm().disabled).toBe(true);
  expect(api.create).not.toHaveBeenCalled();
  expect(api.auth).not.toHaveBeenCalled();
});
it('项目创建结果不一致时禁止打开其他仓库的对话', async () => {
  api.create.mockResolvedValue(ok({ item: { ...session, gitRepository: 'other/repo' } }));
  await open(true);
  await click('新建对话');
  expect(api.navigate).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('暂时无法确认');
});
