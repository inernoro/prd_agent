import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import { apiRequest } from './apiClient';
import { getEmergenceHandoffBySiteReal, readEmergenceMaterialReal } from './emergence';

/** 预览换版那几分钟，/api 会落到网页外壳上：状态是 200，内容是 index.html */
const answer = (body: string, type: string) => vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': type } })));

describe('说成功却没有数据', () => {
  beforeEach(() => { vi.stubGlobal('window', { location: { origin: 'http://localhost', pathname: '/' } }); useAuthStore.setState({ token: 't', isAuthenticated: true } as never); });
  afterEach(() => { vi.unstubAllGlobals(); useAuthStore.setState({ token: null, isAuthenticated: false } as never); });

  it('给回来的是网页，当成服务不可用', async () => {
    answer('<!doctype html><html><body><div id="root"></div></body></html>', 'text/html');
    const result = await apiRequest('/api/x');
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('SERVER_UNAVAILABLE');
    expect(result.error?.message).not.toContain('<');
  });
  it('直接返回数据的旧接口照旧', async () => {
    answer('{"a":1}', 'application/json');
    expect(await apiRequest('/api/x')).toMatchObject({ success: true, data: { a: 1 } });
  });
  it('涌现的读取要有内容；查一件东西是不是从涌现来的，空就是不是', async () => {
    answer('{"success":true,"data":null,"error":null}', 'application/json');
    expect((await readEmergenceMaterialReal('t', 'm')).success).toBe(false);
    expect((await getEmergenceHandoffBySiteReal('s')).success).toBe(true);
  });
});
