// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import type { McpClientDto } from '@/services/contracts/mcpConsole';
import { changeVoiceWriteGrant } from '@/services/real/mcpConsole';
import { VoiceWriteGrant } from '../VoiceWriteGrant';
import { eventText } from '../McpRelief';

vi.mock('@/services/real/mcpConsole', () => ({ changeVoiceWriteGrant: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
let host: HTMLDivElement;
let root: Root;
const refresh = vi.fn();
const client: McpClientDto = {
  keyId: 'test-key', name: '我的语音', keyPrefix: 'test', scopes: ['mcp-speech:generate'],
  scopeMode: 'auto', missingCapabilities: [], isActive: true, todayCalls: 0, dailyImageQuota: 50,
  dailyWriteQuota: 200, rateLimitPerMin: 60, todayImages: 0, todayWrites: 0, reliefRevision: 'rev',
};
const render = async (extra: Partial<McpClientDto>) => {
  await act(async () => root.render(<VoiceWriteGrant client={{ ...client, ...extra }} disabled={false} onChanged={refresh} />));
};
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  vi.clearAllMocks();
  vi.mocked(changeVoiceWriteGrant).mockResolvedValue({ success: true, data: { voiceGrant: null }, error: null });
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it('自动模式也不能自行登记，只接受独立的公钥和明确点击', async () => {
  await render({});
  expect(host.textContent).toBe('');
  await render({ canGrantVoice: true });
  const input = host.querySelector('input')!;
  const button = host.querySelector('button')!;
  const fill = async (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await fill('not-a-device-key');
  expect(button.disabled).toBe(true);
  const deviceCode = 'mq1.' + 'A'.repeat(87);
  await fill(deviceCode);
  expect(changeVoiceWriteGrant).not.toHaveBeenCalled();
  await act(async () => button.click());
  expect(changeVoiceWriteGrant).toHaveBeenCalledWith(expect.objectContaining({ keyId: client.keyId }), { deviceCode });
  expect(refresh).toHaveBeenCalledOnce();
});

it('撤权需确认，仅发送画面上的授权编号', async () => {
  await render({ voiceGrant: { id: 'grant-id', grantedAt: '2026-12-31' } });
  expect(host.textContent).toContain('test-key.grant-id');
  const click = async (text: string) => act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === text)!.click());
  await click('撤销独立授权');
  expect(changeVoiceWriteGrant).not.toHaveBeenCalled();
  await click('确认撤销授权');
  expect(changeVoiceWriteGrant).toHaveBeenCalledWith(expect.objectContaining({ keyId: client.keyId }), { revokeId: 'grant-id' });
  expect(refresh).toHaveBeenCalledOnce();
});

it('授权记录和真正放行分开显示', () => {
  const e = { id: 'e', kind: 'write' as const, actorName: '本人', at: '2026-12-31', voiceGrantId: 'g' };
  expect(eventText({ ...e, action: 'voice-grant' })).toContain('上限未变');
  expect(eventText({ ...e, action: 'boost', before: 200, after: 500 })).toContain('200 → 500');
  expect(eventText({ ...e, action: 'voice-revoke', before: 500, after: 200 })).toContain('500 → 200');
});
