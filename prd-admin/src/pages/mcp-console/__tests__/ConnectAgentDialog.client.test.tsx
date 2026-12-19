// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConnectAgentDialog } from '../ConnectAgentDialog';
import { createAgentApiKey } from '@/services';
import { copyToClipboard } from '../clipboard';
import type { McpCapabilityDto } from '@/services/contracts/mcpConsole';

vi.mock('@/components/ui/Dialog', () => ({ Dialog: ({ content }: { content: ReactNode }) => <div>{content}</div> }));
vi.mock('@/services', () => ({
  createAgentApiKey: vi.fn().mockResolvedValue({
    success: true, data: { apiKey: 'sk-private-test', pairingCode: 't'.repeat(43), item: { id: 'key-test' } }, error: null,
  }),
  getMcpVisibleTools: vi.fn().mockResolvedValue({ success: true, data: { toolCount: 0, tools: [], isActive: true }, error: null }),
}));
vi.mock('../clipboard', () => ({ copyToClipboard: vi.fn().mockResolvedValue(true) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

let container: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.clearAllMocks();
  await act(async () => root.render(<ConnectAgentDialog
    open onOpenChange={() => {}} onCreated={() => {}}
    endpointUrl="https://map.example.test/api/mcp" capabilities={[]}
  />));
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

function button(text: string) {
  const result = [...container.querySelectorAll('button')].find((item) => item.textContent === text);
  expect(result, `按钮“${text}”应可见`).toBeDefined();
  return result as HTMLButtonElement;
}

it('发钥匙前即可选择 WorkBuddy，名称随客户端切换，复制内容同时带上技能', async () => {
  expect(container.querySelector('input')?.value).toBe('我的 Codex');
  expect(button('Codex').getAttribute('aria-pressed')).toBe('true');
  await act(async () => button('WorkBuddy').click());
  expect(container.querySelector('input')?.value).toBe('我的 WorkBuddy');
  await act(async () => button('生成接入配置').click());
  expect(createAgentApiKey).toHaveBeenCalledWith(expect.objectContaining({
    name: '我的 WorkBuddy', scopeMode: 'auto', scopes: [], includePairingCode: true,
  }));
  expect(container.querySelector('details')?.open).toBe(false);
  expect(container.textContent).toContain('streamableHttp');
  await act(async () => button('复制接入短口令').click());
  const copied = vi.mocked(copyToClipboard).mock.calls[0][0];
  expect(copied).toContain('read https://map.example.test/api/official-skills/map-agent/SKILL.md');
  expect(copied).toContain('WorkBuddy');
  expect(copied).toContain('t'.repeat(43));
  expect(copied).not.toContain('sk-private-test');
});

it('临时接入只授予分享权限，并把目标随口令带给客户端', async () => {
  const shareUrl = '/api/defect-agent/share/view/abc';
  await act(async () => root.render(<ConnectAgentDialog open onOpenChange={() => {}} onCreated={() => {}}
    endpointUrl="https://map.example.test/api/mcp" capabilities={[]} shareUrl={shareUrl} />));
  expect(container.textContent).not.toContain('高级设置');
  await act(async () => button('生成接入配置').click());
  expect(createAgentApiKey).toHaveBeenCalledWith(expect.objectContaining({
    scopeMode: 'manual', scopes: ['defect-agent:share'], ttlDays: 1, includePairingCode: true,
  }));
  await act(async () => button('复制接入短口令').click());
  expect(vi.mocked(copyToClipboard).mock.calls[0][0]).toContain(shareUrl);
});

it('用户自定义名称后切换客户端不会覆盖名称', async () => {
  const input = container.querySelector('input') as HTMLInputElement;
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setValue?.call(input, '产品团队的助手');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('WorkBuddy').click());
  expect(input.value).toBe('产品团队的助手');
});

it('勾选一个菜单时默认授权账号可用的读取和写入操作', async () => {
  const knowledge: McpCapabilityDto = {
    key: 'knowledge', title: '知识库', summary: '读写知识',
    readScope: 'document-store:read', writeScope: 'document-store:write',
    availableToMe: true, writeAvailableToMe: true, writeNeedsApproval: false,
    granted: false, todayCalls: 0, tools: [],
  };
  const marketplace: McpCapabilityDto = {
    ...knowledge, key: 'marketplace', title: '技能市场', readScope: 'marketplace.skills:read', writeScope: null,
  };
  await act(async () => root.render(<ConnectAgentDialog
    open onOpenChange={() => {}} onCreated={() => {}}
    endpointUrl="https://map.example.test/api/mcp" capabilities={[knowledge, marketplace]}
  />));
  await act(async () => button('高级设置').click());
  const toggles = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  const menu = (title: string) => toggles.find(input => input.closest('label')?.textContent?.includes(title))!;
  await act(async () => menu('知识库').click());
  await act(async () => menu('技能市场').click());
  await act(async () => menu('知识库').click());
  await act(async () => button('生成接入配置').click());
  expect(createAgentApiKey).toHaveBeenCalledWith(expect.objectContaining({
    scopeMode: 'manual',
    scopes: ['document-store:read', 'document-store:write'],
  }));
});
