// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { getMcpConsoleOverview } from '@/services';
import { ok } from '@/types/api';
import McpConsolePage from '../McpConsolePage';

vi.mock('@/services', () => ({
  getMcpConsoleOverview: vi.fn(),
  createAgentApiKey: async () => ok({ apiKey: 'synthetic', pairingCode: 't'.repeat(43), item: { id: 'test' } }),
  getMcpVisibleTools: async () => ok({ toolCount: 0, tools: [], isActive: true }),
}));
vi.mock('../MapAgentSkillPanel', () => ({ MapAgentSkillPanel: () => null, useMapAgentSkillManifest: () => ({}) }));

it.each([
  [30, '配对码自生成起 30 分钟内有效，仅能使用一次。'],
  [undefined, '配对码仅能使用一次，请尽快完成配对。'],
] as const)('接入指南和生成结果都使用服务端的配对码有效期（%s 分钟）', async (minutes, notice) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(getMcpConsoleOverview).mockResolvedValue(ok({
    endpointUrl: 'https://map.example.test/api/mcp', pairingCodeLifetimeMinutes: minutes,
    clients: [], capabilities: [], recentCalls: [], hasHistory: false,
    today: { sinceUtc: '2026-12-26T00:00:00Z', calls: 0, failed: 0, denied: 0, images: 0, writes: 0 },
  }));
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const dialog = () => document.querySelector('[role="dialog"]')!;
  const click = async (text: string) => {
    const button = [...dialog().querySelectorAll('button')].find(b => b.textContent === text);
    expect(button, text).toBeDefined();
    await act(async () => button!.click());
  };
  try {
    await act(async () => root.render(<MemoryRouter initialEntries={['/mcp-console']}><McpConsolePage /></MemoryRouter>));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="接入指南"]')!.click());
    expect(dialog().textContent).toContain(notice);
    await click('接入客户端');
    await click('生成接入配置');
    expect(dialog().textContent).toContain(notice);
    expect(dialog().textContent).toContain('复制接入短口令');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
