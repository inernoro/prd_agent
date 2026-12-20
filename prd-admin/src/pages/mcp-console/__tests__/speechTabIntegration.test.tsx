// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import McpConsolePage from '../McpConsolePage';
import { getMcpConsoleOverview } from '@/services';
import { getSpeechSettings } from '@/services/real/mcpSpeech';
import { ok } from '@/types/api';

vi.mock('@/services', () => ({ getMcpConsoleOverview: vi.fn() }));
vi.mock('@/services/real/mcpSpeech', () => ({
  getSpeechCapabilities: async () => ok({ environment: 'preview', profiles: [] }),
  getSpeechSettings: vi.fn(async () => ok({ environment: 'preview', revision: 0, profiles: [], canManage: false })),
  listSpeechRuns: async () => ok({ items: [] }),
  listSpeechPresets: async () => ok({ items: [] }),
  getSpeechRun: async (id: string) => ok({ id, title: '配音样例', status: 'failed', text: '朗读稿', format: 'mp3', speed: 1, createdAt: '2026-11-09T00:00:00Z' }),
}));
vi.mock('../MapAgentSkillPanel', () => ({ MapAgentSkillPanel: () => null, useMapAgentSkillManifest: () => ({}) }));
vi.mock('../McpSummaryRail', () => ({ McpSummaryRail: () => null }));
vi.mock('../McpCallTrendChart', () => ({ McpCallTrendChart: () => null }));
vi.mock('../ConnectAgentDialog', () => ({ ConnectAgentDialog: ({ open }: { open: boolean }) => open ? <div role="dialog">接入客户端</div> : null }));
vi.mock('../QuotaEditorDialog', () => ({ QuotaEditorDialog: () => null }));
vi.mock('../RevokeClientDialog', () => ({ RevokeClientDialog: () => null }));

let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; document.body.innerHTML = ''; vi.unstubAllGlobals(); });

function Location() { return <output>{useLocation().search}</output>; }

async function renderConsole(path: string) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(getMcpConsoleOverview).mockResolvedValue({ success: true, error: null, data: {
    endpointUrl: 'https://map.example.test/mcp', clients: [], capabilities: [], recentCalls: [],
    hasHistory: false, today: { sinceUtc: '2026-11-09T00:00:00Z', calls: 0, failed: 0, denied: 0, images: 0, writes: 0 },
  } });
  const container = document.createElement('div'); document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<MemoryRouter initialEntries={[path]}><McpConsolePage /><Location /></MemoryRouter>));
  return container;
}

it('新版接入台保留语音历史深链，并能从客户端页签再次进入', async () => {
  const container = await renderConsole('/mcp-console?tab=speech&run=existing-run');
  expect(container.querySelector('.speech-history')).toBeTruthy();
  expect(container.querySelectorAll('header')).toHaveLength(1);
  expect(container.querySelector('button[aria-label="接入客户端"]')).toBeNull();
  const tab = (label: string) => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(item => item.textContent?.startsWith(label))!;
  await act(async () => tab('客户端').click());
  expect(container.textContent).toContain('当前没有已接入的客户端');
  expect(container.querySelector('button[aria-label="接入客户端"]')).toBeTruthy();
  expect(container.querySelector('output')?.textContent).toBe('?run=existing-run');
  await act(async () => tab('语音创作').click());
  expect(container.querySelector('.speech-history')).toBeTruthy();
  expect(container.querySelector('output')?.textContent).toContain('run=existing-run');
  expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('语音创作');
});

it('手机从任务深链逐级返回历史和工作台，回到工作台后恢复普通顶栏', async () => {
  const width = window.innerWidth;
  try {
    window.innerWidth = 375;
    window.dispatchEvent(new Event('resize'));
    const container = await renderConsole('/mcp-console?tab=speech&run=existing-run');
    expect(container.querySelector('.speech-detail')?.textContent).toContain('配音样例');
    await act(async () => container.querySelector<HTMLButtonElement>('header [aria-label="返回历史记录"]')!.click());
    expect(container.querySelector('.speech-library')).toBeTruthy();
    await act(async () => container.querySelector<HTMLButtonElement>('header [aria-label="返回创作工作台"]')!.click());
    expect(container.querySelector('output')?.textContent).toBe('?tab=speech');
    expect(container.querySelector('header [aria-label^="返回"]')).toBeNull();
  } finally {
    await act(async () => { window.innerWidth = width; window.dispatchEvent(new Event('resize')); });
  }
});

it.each([false, true])('手机打开配置深链，顶栏返回动作与实际管理权限一致（canManage=%s）', async canManage => {
  const width = window.innerWidth;
  try {
    window.innerWidth = 375;
    window.dispatchEvent(new Event('resize'));
    vi.mocked(getSpeechSettings).mockResolvedValueOnce(ok({ environment: 'preview', revision: 0, profiles: [], canManage }));
    const container = await renderConsole('/mcp-console?tab=speech&view=settings');
    expect(!!container.querySelector('.speech-setup')).toBe(canManage);
    const back = container.querySelector<HTMLButtonElement>('header [aria-label="返回创作工作台"]');
    expect(!!back).toBe(canManage);
    if (back) {
      await act(async () => back.click());
      expect(container.querySelector('output')?.textContent).toBe('?tab=speech');
      expect(container.querySelector('header [aria-label="返回创作工作台"]')).toBeNull();
    } else {
      expect(container.textContent).toContain('请联系管理员配置语音模型');
    }
  } finally {
    await act(async () => { window.innerWidth = width; window.dispatchEvent(new Event('resize')); });
  }
});

it('接入快捷入口只打开接入配置并清除一次性参数', async () => {
  const container = await renderConsole('/mcp-console?create=1&source=test');
  expect(container.querySelector('[role="dialog"]')?.textContent).toBe('接入客户端');
  expect(container.querySelector('output')?.textContent).toBe('?source=test');
});
