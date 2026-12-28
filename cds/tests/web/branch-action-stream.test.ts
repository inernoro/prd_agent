import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { postSse } from '../../web/src/lib/api';

afterEach(() => vi.unstubAllGlobals());

describe('分支操作共用控制面请求，不在打开详情时加载独立部署脚本', () => {
  it.each([
    'pages/BranchListPage', 'pages/BranchDetailPage', 'components/BranchDetailDrawer',
    'components/branch/ReferencesPanel', 'components/branch/BranchServiceMaintenanceBar',
  ])('%s 使用同一个传输实现', file => {
    const code = fs.readFileSync(path.resolve('web/src', file + '.tsx'), 'utf8');
    expect(/import \{[^}]*\bpostSse\b[^}]*\} from '@\/lib\/api'/.test(code)).toBe(true);
    expect(/function (?:postSse|parseSseBlock)\(/.test(code)).toBe(false);
  });

  it.each([
    ['cds.example.org', false, '/_cds/api/branches/demo/deploy'],
    ['preview.example.org', true, '/api/branches/demo/deploy'],
    ['localhost', false, '/api/branches/demo/deploy'],
  ] as const)('在 %s 保留目标、凭据、进度和并入回执', async (hostname, child, url) => {
    vi.stubGlobal('window', { location: { hostname }, __CDS_PREVIEW_INSTANCE__: child });
    const bytes = new TextEncoder().encode(': ping\n\nevent: step\ndata: 开始\n\nevent: complete\ndata: {"operationStatus":"joined"}\n\n');
    const body = new ReadableStream({ start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    } });
    const send = vi.fn().mockResolvedValue(new Response(body));
    vi.stubGlobal('fetch', send);
    const receive = vi.fn();
    await postSse('/api/branches/demo/deploy', {}, receive);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(url, expect.objectContaining({
      method: 'POST', body: '{}', credentials: 'include',
      headers: expect.objectContaining({ Accept: 'text/event-stream' }),
    }));
    expect(receive.mock.calls).toEqual([['step', '开始'], ['complete', { operationStatus: 'joined' }]]);
  });

  it.each([400, 401, 403, 503])('失败 %i 不重放操作', async status => {
    const send = vi.fn().mockResolvedValue(new Response('{"message":"refused"}', {
      status, headers: { 'x-cds-request-id': 'demo' },
    }));
    vi.stubGlobal('fetch', send);
    const receive = vi.fn();
    await expect(postSse('/api/cleanup-orphans?project=app', {}, receive))
      .rejects.toMatchObject({ status, message: 'refused', requestId: 'demo' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(receive).not.toHaveBeenCalled();
  });

  it('响应途中断开不会再次部署', async () => {
    const stream = new ReadableStream({ pull(controller) { controller.error(new Error('lost')); } });
    const send = vi.fn().mockResolvedValue(new Response(stream));
    vi.stubGlobal('fetch', send);
    await expect(postSse('/api/branches/demo/deploy', {}, vi.fn())).rejects.toThrow('lost');
    expect(send).toHaveBeenCalledTimes(1);
  });
});
