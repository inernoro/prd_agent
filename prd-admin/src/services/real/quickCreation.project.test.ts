import { expect, it, vi } from 'vitest';
import { apiRequest } from './apiClient';
import { addTextAttachment, listQuickCreationWorks } from './quickCreation';

vi.mock('./apiClient', async importOriginal => ({
  ...await importOriginal<typeof import('./apiClient')>(), apiRequest: vi.fn(),
}));

it('按项目取作品，普通入口仍取本人作品，活动网页仍只取活动项', async () => {
  await listQuickCreationWorks({ projectSession: 'ride' });
  await listQuickCreationWorks();
  await listQuickCreationWorks({ activeWeb: true });
  expect(vi.mocked(apiRequest).mock.calls.map(([url]) => url)).toEqual([
    '/api/quick-creation/works?projectSession=ride', '/api/quick-creation/works', '/api/quick-creation/works?activeWeb=true',
  ]);
});

it('稿件带上原页面版本，不把页面代码传给创作接口', async () => {
  const input = { text: '骑行', project: { sessionId: 'ride', path: 'index.html', revision: 'review', commit: 'abc' } };
  await addTextAttachment(input);
  expect(vi.mocked(apiRequest).mock.calls.at(-1)?.[1]?.body).toEqual(input);
});
