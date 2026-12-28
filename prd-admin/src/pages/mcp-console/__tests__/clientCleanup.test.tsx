// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import McpConsolePage from '../McpConsolePage';
import { RevokeClientDialog } from '../RevokeClientDialog';
import { deleteAgentApiKey, getMcpConsoleOverview, revokeAgentApiKey } from '@/services';
import { deleteMcpClients, disableMcpClients } from '@/services/real/mcpConsole';
import type { McpClientDto } from '@/services/contracts/mcpConsole';

vi.mock('@/services', () => ({
  getMcpConsoleOverview: vi.fn(),
  deleteAgentApiKey: vi.fn().mockResolvedValue({ success: true, data: { deleted: true }, error: null }),
  revokeAgentApiKey: vi.fn().mockResolvedValue({ success: true, data: { item: null }, error: null }),
}));
vi.mock('@/services/real/mcpConsole', () => ({
  deleteMcpClients: vi.fn().mockResolvedValue({ success: true, data: { deleted: 2, deletedIds: ['u1', 'u2'], skipped: 0 }, error: null }),
  disableMcpClients: vi.fn().mockResolvedValue({ success: true, data: { disabled: 1, skipped: 0 }, error: null }),
  revokeMcpClients: vi.fn(),
  changeMcpLimit: vi.fn(),
}));
vi.mock('../MapAgentSkillPanel', () => ({ MapAgentSkillPanel: () => null, useMapAgentSkillManifest: () => ({}) }));
vi.mock('../McpCallTrendChart', () => ({ McpCallTrendChart: () => null }));
vi.mock('../ConnectAgentDialog', () => ({ ConnectAgentDialog: () => null }));
vi.mock('../QuotaEditorDialog', () => ({ QuotaEditorDialog: () => null }));
vi.mock('@/components/ui/PrdLoader', () => ({ PrdLoader: () => <span>加载中</span> }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const baseClient: McpClientDto = {
  keyId: 'c1', name: '主力智能体', keyPrefix: 'sk-ak-111', scopes: [], scopeMode: 'auto',
  blockDestructive: true, missingCapabilities: [], isActive: true, todayCalls: 3,
  dailyImageQuota: 50, dailyWriteQuota: 200, rateLimitPerMin: 60, todayImages: 0, todayWrites: 1,
  lastUsedAt: '2026-12-26T00:00:00Z',
};
const unusedClient1: McpClientDto = {
  ...baseClient, keyId: 'u1', name: '未接入草稿 1', keyPrefix: 'sk-ak-u01',
  todayCalls: 0, todayWrites: 0, lastUsedAt: null, cleanupReason: 'unused',
  pendingPairExpiresAt: new Date(Date.now() + 36 * 3_600_000).toISOString(),
};
const unusedClient2: McpClientDto = {
  ...baseClient, keyId: 'u2', name: '未接入草稿 2', keyPrefix: 'sk-ak-u02',
  todayCalls: 0, todayWrites: 0, lastUsedAt: null, cleanupReason: 'unused',
};

let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(getMcpConsoleOverview).mockResolvedValue({
    success: true,
    error: null,
    data: {
      endpointUrl: 'https://map.example.test/api/mcp',
      clients: [baseClient, unusedClient1, unusedClient2],
      revokedClients: [],
      capabilities: [],
      recentCalls: [],
      hasHistory: true,
      today: { sinceUtc: '2026-12-26T00:00:00Z', calls: 3, images: 0, writes: 1, denied: 0, failed: 0 },
    },
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<MemoryRouter><McpConsolePage /></MemoryRouter>));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const findButton = (text: string) =>
  [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes(text)) as HTMLButtonElement | undefined;

it('展示防破坏徽标与待接入 48 小时自动清理倒计时，并支持一键清理未使用条目', async () => {
  expect(host.textContent).toContain('禁删除');
  expect(host.textContent).toContain('待接入 · 剩余');
  expect(host.textContent).toContain('清理未使用（2）');

  await act(async () => findButton('清理未使用（2）')!.click());
  expect(document.body.textContent).toContain('一键清理未使用条目');
  expect(document.body.textContent).toContain('从列表永久移除');

  await act(async () => findButton('确认删除 2 个条目')!.click());
  expect(deleteMcpClients).toHaveBeenCalledWith({ keyIds: ['u1', 'u2'], unusedOnly: true });
});

it('受控打开 RevokeClientDialog 且 defaultMode=disable 时重置为停用模式，不误走永久删除', async () => {
  const onOpenChange = vi.fn();
  const onRevoked = vi.fn();
  await act(async () => root.render(
    <RevokeClientDialog client={null} open={false} defaultMode="delete" onOpenChange={onOpenChange} onRevoked={onRevoked} />,
  ));
  await act(async () => root.render(
    <RevokeClientDialog client={baseClient} open defaultMode="disable" onOpenChange={onOpenChange} onRevoked={onRevoked} />,
  ));
  expect(document.body.textContent).toContain('确认停用凭证');
  await act(async () => findButton('确认停用凭证')!.click());
  expect(revokeAgentApiKey).toHaveBeenCalledWith({ id: baseClient.keyId });
  expect(deleteAgentApiKey).not.toHaveBeenCalled();
});

it('支持勾选多个客户端条目进行彻底删除或仅停用凭证', async () => {
  const cb1 = host.querySelector<HTMLInputElement>('input[aria-label="选择 主力智能体"]')!;
  const cb2 = host.querySelector<HTMLInputElement>('input[aria-label="选择 未接入草稿 1"]')!;
  await act(async () => { cb1.click(); cb2.click(); });
  expect(host.textContent).toContain('已勾选 2 个客户端');

  await act(async () => findButton('删除所选（2）')!.click());
  expect(document.body.textContent).toContain('彻底删除条目');
  expect(document.body.textContent).toContain('仅停用凭证');
  await act(async () => findButton('确认删除 2 个条目')!.click());
  expect(deleteMcpClients).toHaveBeenCalledWith({ keyIds: ['c1', 'u1'] });

  // 验证仅停用凭证模式
  const cb3 = host.querySelector<HTMLInputElement>('input[aria-label="选择 主力智能体"]')!;
  await act(async () => cb3.click());
  await act(async () => findButton('仅停用凭证')!.click());
  await act(async () => findButton('确认停用 1 个凭证')!.click());
  expect(disableMcpClients).toHaveBeenCalledWith(['c1']);
});
