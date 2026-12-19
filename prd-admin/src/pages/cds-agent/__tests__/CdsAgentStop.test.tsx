// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listInfraAgentSessions, stopInfraAgentSession } from '@/services/real/infraAgentSessions';
import { fail, ok } from '@/types/api';
import { toast } from '@/lib/toast';
import CdsAgentPage from '../CdsAgentPage';

vi.mock('@/components/ui/VideoLoader', () => ({ MapSpinner: () => null, MapSectionLoader: () => null }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() } }));
vi.mock('@/services/real/infraConnections', () => ({ listInfraConnections: async () => ({ success: false }) }));
vi.mock('@/services/real/infraAgentSessions', () => {
  const empty = async () => ({ success: true, data: { items: [] } });
  return {
    importDefaultInfraAgentRuntimeProfile: empty, listInfraAgentRuntimeProfiles: empty, listInfraAgentRuntimeProfileTemplates: empty,
    listInfraAgentRuntimeAdapterCompatibility: empty, getInfraAgentRuntimeAdapterMatrix: empty,
    getInfraAgentSlaDashboard: empty, getInfraAgentScheduleDashboard: empty,
    getInfraAgentGovernanceDashboard: empty, getInfraAgentRuntimeStatus: empty,
    listInfraAgentMessages: empty, listInfraAgentEvents: empty, getInfraAgentLogs: empty,
    streamInfraAgentEvents: () => new Promise(() => {}),
    listInfraAgentSessions: vi.fn(), stopInfraAgentSession: vi.fn(),
  };
});

type StopResult = Awaited<ReturnType<typeof stopInfraAgentSession>>;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  window.history.replaceState(null, '', '/cds-agent?viewMode=simple&sessionId=a');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  window.history.replaceState(null, '', '/');
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([true, false])('停止任务 A 期间切换到 B，A 的迟到回执不切换选择或污染诊断 success=%s', async success => {
  const items = ['a', 'b'].map(id => ({
    userId: 'author', connectionId: 'connection', partner: 'cds', cdsProjectId: 'project', cdsSessionId: 'cds-' + id,
    resourceCpuCores: 1, resourceMemoryMb: 1024, autoCleanupMinutes: 15, networkPolicy: 'restricted',
    toolPolicy: 'restricted', isArchived: false, manualTakeoverEnabled: false,
    id, traceId: 'trace-' + id, title: '工作区-' + id, updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(), timeoutSeconds: 900, runtime: 'open-design', status: 'running',
  }));
  vi.mocked(listInfraAgentSessions).mockResolvedValue(ok({ items }));
  let finish!: (res: StopResult) => void;
  vi.mocked(stopInfraAgentSession).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => root.render(<CdsAgentPage />));
  const heading = () => host.querySelector('h1')?.textContent;
  const button = (text: string) => Array.from(host.querySelectorAll('button')).find(el => el.textContent?.includes(text));
  expect(heading()).toBe('工作区-a');
  await act(async () => button('停止')!.click());
  expect(stopInfraAgentSession).toHaveBeenCalledWith('a');
  await act(async () => button('工作区-b')!.click());
  expect(heading()).toBe('工作区-b');
  await act(async () => finish(success
    ? ok({ item: { ...items[0], status: 'stopped' } })
    : fail('workspace_cleanup_unconfirmed', 'A 的停止失败详情')));
  expect(heading()).toBe('工作区-b');
  expect(host.textContent).not.toContain('A 的停止失败详情');
  expect(toast.error).not.toHaveBeenCalled();
});
