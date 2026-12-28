// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConnectAgentDialog } from '../ConnectAgentDialog';
import { createAgentApiKey } from '@/services';
import { deleteMcpClients } from '@/services/real/mcpConsole';
import { copyToClipboard } from '../clipboard';
import { toast } from '@/lib/toast';
import type { McpCapabilityDto } from '@/services/contracts/mcpConsole';

vi.mock('@/components/ui/Dialog', () => ({ Dialog: ({ content }: { content: ReactNode }) => <div>{content}</div> }));
vi.mock('@/services', () => ({
  createAgentApiKey: vi.fn().mockResolvedValue({
    success: true, data: { apiKey: 'sk-private-test', pairingCode: 't'.repeat(43), item: { id: 'key-test' } }, error: null,
  }),
}));
vi.mock('@/services/real/mcpConsole', () => ({
  deleteMcpClients: vi.fn().mockResolvedValue({
    success: true, data: { deleted: 1, deletedIds: ['key-first'], skipped: 0 }, error: null,
  }),
}));
vi.mock('../clipboard', () => ({ copyToClipboard: vi.fn().mockResolvedValue(true) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const knowledge: McpCapabilityDto = {
  key: 'knowledge', title: '知识库', summary: '读写知识',
  readScope: 'document-store:read', writeScope: 'document-store:write',
  availableToMe: true, writeAvailableToMe: true, writeNeedsApproval: false,
  granted: false, todayCalls: 0, tools: [],
};
const speech: McpCapabilityDto = {
  ...knowledge, key: 'speech', title: '语音配音', readScope: 'mcp-speech:read', writeScope: 'mcp-speech:generate',
};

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
    endpointUrl="https://map.example.test/api/mcp" capabilities={[knowledge, speech]}
  />));
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

function button(text: string) {
  const result = [...container.querySelectorAll('button')].find((item) => item.textContent?.includes(text));
  expect(result, `按钮“${text}”应可见`).toBeDefined();
  return result as HTMLButtonElement;
}

it('默认开启「禁删除」防破坏保护，一步复制参数化接入指令，无客户端页签与代码块', async () => {
  expect(container.querySelector('pre')).toBeNull();
  expect(button('禁删除').getAttribute('aria-checked')).toBe('true');
  await act(async () => button('复制接入指令').click());
  expect(createAgentApiKey).toHaveBeenCalledWith(expect.objectContaining({
    name: '我的办公智能体',
    scopeMode: 'auto',
    scopes: [],
    blockDestructive: true,
    includePairingCode: true,
  }));
  const copied = vi.mocked(copyToClipboard).mock.calls[0][0];
  expect(copied).toBe(`read https://map.example.test/api/official-skills/map-agent/SKILL.md?task=connect\n一次性配对码：${'t'.repeat(43)}`);
  expect(copied).not.toContain('?code=');
  expect(copied).not.toContain('sk-private-test');

  // 未改动设置时重复点击不重复创建密钥
  await act(async () => button('已复制接入指令').click());
  expect(createAgentApiKey).toHaveBeenCalledTimes(1);
});

it('切换「仅只读」签发服务端强制只读模式（auto + readOnly=true + blockDestructive=true）', async () => {
  await act(async () => button('仅只读').click());
  await act(async () => button('复制接入指令').click());
  expect(createAgentApiKey).toHaveBeenCalledWith(expect.objectContaining({
    scopeMode: 'auto',
    scopes: [],
    blockDestructive: true,
    readOnly: true,
  }));
});

it('切换「自选模块」仅授予勾选模块，并默认叠加防破坏保护', async () => {
  await act(async () => button('自选模块').click());
  // 默认全部勾选，取消语音配音后仅保留知识库
  await act(async () => button('语音配音').click());
  await act(async () => button('复制接入指令').click());
  expect(createAgentApiKey).toHaveBeenCalledWith(expect.objectContaining({
    scopeMode: 'manual',
    scopes: ['document-store:read', 'document-store:write'],
    blockDestructive: true,
  }));
});

it('自选模块取消勾选全部模块后保持空选并提示校验错误，不自动回填全选', async () => {
  await act(async () => button('自选模块').click());
  await act(async () => button('知识库').click());
  await act(async () => button('语音配音').click());
  await act(async () => button('复制接入指令').click());
  expect(createAgentApiKey).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith('至少选择一个模块', expect.any(String));
});

it('切换「全部权限」关闭防破坏保护', async () => {
  await act(async () => button('全部权限').click());
  await act(async () => button('复制接入指令').click());
  expect(createAgentApiKey).toHaveBeenCalledWith(expect.objectContaining({
    scopeMode: 'auto',
    scopes: [],
    blockDestructive: false,
  }));
});

it('临时分享接入只授予分享权限且有效期 1 天，并将分享路径附在指令里', async () => {
  const shareUrl = '/api/defect-agent/share/view/abc';
  await act(async () => root.render(<ConnectAgentDialog
    open onOpenChange={() => {}} onCreated={() => {}}
    endpointUrl="https://map.example.test/api/mcp" capabilities={[knowledge]} shareUrl={shareUrl}
  />));
  expect(container.textContent).not.toContain('权限范围（防破坏保护）');
  await act(async () => button('复制接入指令').click());
  expect(createAgentApiKey).toHaveBeenCalledWith(expect.objectContaining({
    scopeMode: 'manual',
    scopes: ['defect-agent:share'],
    ttlDays: 1,
    blockDestructive: true,
    includePairingCode: true,
  }));
  expect(vi.mocked(copyToClipboard).mock.calls[0][0]).toContain(shareUrl);
});

it('手动填表兜底按钮直接复制服务地址和密钥，无需展示原始代码', async () => {
  await act(async () => button('复制服务地址').click());
  expect(vi.mocked(copyToClipboard)).toHaveBeenLastCalledWith('https://map.example.test/api/mcp');
  await act(async () => button('复制密钥').click());
  expect(vi.mocked(copyToClipboard)).toHaveBeenLastCalledWith('sk-private-test');
});

it('并发点击复制接入指令与复制密钥时只签发一次凭证，不重复建表', async () => {
  let resolveCreate!: (value: Awaited<ReturnType<typeof createAgentApiKey>>) => void;
  vi.mocked(createAgentApiKey).mockImplementationOnce(() => new Promise((resolve) => { resolveCreate = resolve; }));

  await act(async () => {
    button('复制接入指令').click();
    button('复制密钥').click();
  });
  expect(createAgentApiKey).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolveCreate({
      success: true,
      data: { apiKey: 'sk-single-flight', pairingCode: 'p'.repeat(43), warning: '', item: { id: 'key-sf' } as never },
      error: null,
    });
  });
  expect(createAgentApiKey).toHaveBeenCalledTimes(1);
  expect(vi.mocked(copyToClipboard)).toHaveBeenCalledWith('sk-single-flight');
});

it('签发后更改权限档位重新复制时仅按服务端未配对且未使用条件清理旧密钥，绝不误删已上线客户端', async () => {
  vi.mocked(createAgentApiKey)
    .mockResolvedValueOnce({
      success: true,
      data: { apiKey: 'sk-first', pairingCode: 'a'.repeat(43), warning: '', item: { id: 'key-first' } as never },
      error: null,
    })
    .mockResolvedValueOnce({
      success: true,
      data: { apiKey: 'sk-second', pairingCode: 'b'.repeat(43), warning: '', item: { id: 'key-second' } as never },
      error: null,
    });

  await act(async () => button('全部权限').click());
  await act(async () => button('复制接入指令').click());
  expect(deleteMcpClients).not.toHaveBeenCalled();

  await act(async () => button('禁删除').click());
  await act(async () => button('复制接入指令').click());
  expect(deleteMcpClients).toHaveBeenCalledWith({
    keyIds: ['key-first'],
    unusedOnly: true,
    pendingOnly: true,
  });
});

it('剪贴板失败时使用多行文本框保留接入指令换行，复制密钥失败时同样展示可手动复制的明文密钥', async () => {
  vi.mocked(copyToClipboard).mockResolvedValue(false);

  await act(async () => button('复制接入指令').click());
  const promptBox = container.querySelector('textarea');
  expect(promptBox).not.toBeNull();
  expect(promptBox!.value).toContain('\n一次性配对码：');

  await act(async () => button('复制密钥').click());
  const keyBox = container.querySelector('textarea');
  expect(keyBox).not.toBeNull();
  expect(keyBox!.value).toBe('sk-private-test');
});
