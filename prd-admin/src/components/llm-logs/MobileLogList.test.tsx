// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MobileLogList } from './MobileLogList';

it('keeps the state and the source visible when token counts are absent, and opens the selected log', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const onOpen = vi.fn();
  const entry = { id: 'trace', requestId: 'req', model: 'speech', provider: 'provider', startedAt: '2026-01-02T04:23:00Z', status: 'failed', durationMs: 145, appCallerCodeDisplayName: '转录工作台' };
  try {
    await act(async () => root.render(<MobileLogList view="generations" rows={[entry]} apps={[]} sessions={[]} onOpen={onOpen} />));
    expect(host.textContent).toContain('失败');
    expect(host.textContent).toContain('转录工作台');
    expect(host.textContent).toContain('145ms');
    expect(host.textContent).not.toContain('tokens');
    host.querySelector('button')?.click();
    expect(onOpen).toHaveBeenCalledWith('trace');
    await act(async () => root.render(<MobileLogList view="upstream" rows={[{ ...entry, statusCode: 502 }]} apps={[]} sessions={[]} onOpen={onOpen} />));
    expect(host.textContent).toContain('HTTP 502');
    expect(host.textContent).toContain('provider');
  } finally {
    await act(async () => root.unmount());
  }
});
