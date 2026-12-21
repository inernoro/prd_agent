// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CloudProjectActions } from '../CloudProjectActions';
import { ok } from '@/types/api';

const source = vi.hoisted(() => vi.fn());
vi.mock('@/services/real/infraAgentSessions', () => ({ getProjectSource: source }));
vi.mock('@/components/ui/ResponsiveDialog', () => ({
  ResponsiveDialog: ({ open, content, actions }: { open: boolean; content: ReactNode; actions: ReactNode }) =>
    open ? <>{content}{actions}</> : null,
}));
vi.mock('@/components/ui/VideoLoader', () => ({ MapSpinner: () => null }));

type Props = ComponentProps<typeof CloudProjectActions>;
const connections = ['course', 'bike'].map(id => ({
  id, partnerName: id, projectId: id + '-pool', codeProjectId: id, codeRuntimeProfileId: id,
  partnerBaseUrl: 'https://cds.example.org', partner: 'cds', status: 'active',
})) as Props['connections'];
const projectProfiles = [{
  id: 'course', runtime: 'claude-sdk', protocol: 'anthropic', baseUrl: 'https://example.org', hasApiKey: true,
}] as Props['projectProfiles'];
const course = (available: boolean) => ok({ gitRepository: 'group/course', gitRef: 'codex/sandbox', available });
let host: HTMLDivElement;
let root: Root;
function button(label: string) {
  const target = [...host.querySelectorAll('button')].find(el => el.textContent === label);
  if (!target) throw new Error(label);
  return target;
}
async function choose(id: string) {
  const select = host.querySelector('select')!;
  await act(async () => {
    select.value = id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  source.mockReset();
  host = document.createElement('div');
  root = createRoot(host);
  await act(async () => root.render(<CloudProjectActions connections={connections} profile={null}
    projectProfiles={projectProfiles} connectionError="" busy={false} ready={false} onSelect={vi.fn()} />));
  await act(async () => button('接入轻应用').click());
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it('等待选项目时不报模型告警，仓库读取失败可以重试，环境就绪后才允许创建', async () => {
  expect(source).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain('模型');
  expect(button('创建开发对话').disabled).toBe(true);
  source.mockRejectedValueOnce(new Error()).mockResolvedValueOnce(course(false)).mockResolvedValueOnce(course(true));
  await choose('course');
  expect(host.textContent).toContain('暂时无法读取项目仓库');
  expect(host.textContent).not.toContain('模型');
  await act(async () => button('重新读取仓库').click());
  expect(host.textContent).toContain('group/course');
  expect(host.textContent).toContain('编程环境暂未就绪');
  expect(button('创建开发对话').disabled).toBe(true);
  await act(async () => button('重新检查编程环境').click());
  expect(button('创建开发对话').disabled).toBe(false);
  expect(host.querySelector('input')?.value).toBe('codex/sandbox');
  expect(source.mock.calls).toEqual([['course'], ['course'], ['course']]);
});

it('切换仓库后忽略旧响应，已选择且确实缺少模型的项目仍显示告警', async () => {
  let finish!: (value: ReturnType<typeof course>) => void;
  source.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(ok({ gitRepository: 'group/bike', gitRef: 'codex/ride', available: true }));
  await choose('course');
  expect(host.textContent).toContain('正在读取项目仓库');
  await choose('bike');
  await act(async () => finish(course(true)));
  expect(host.textContent).not.toContain('group/course');
  expect(host.textContent).toContain('group/bike');
  expect(host.textContent).toContain('编程模型暂不可用');
  expect(button('创建开发对话').disabled).toBe(true);
});
