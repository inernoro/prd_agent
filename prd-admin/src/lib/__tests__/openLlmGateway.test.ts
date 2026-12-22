import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stripComments } from '@/test-utils/sourceScan';
import { openLlmGateway } from '../openLlmGateway';

const state = vi.hoisted(() => ({ authSessionEpoch: 1, ticket: vi.fn(), error: vi.fn(), assign: vi.fn() }));
vi.mock('@/services', () => ({ createLlmGatewaySsoTicket: state.ticket }));
vi.mock('@/lib/toast', () => ({ toast: { error: state.error } }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: { getState: () => state } }));

const code = 'a'.repeat(43);
const success = { success: true, data: { code, console: { baseUrl: 'https://preview.example.test/' } } };
beforeEach(() => {
  vi.resetAllMocks();
  state.ticket.mockResolvedValue(success);
  vi.stubGlobal('window', { location: { assign: state.assign } });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('模型网关的统一入口', () => {
  it('语音扩容保留创作页并在新页打开已授权的目标', async () => {
    const tab = { opener: window, location: { href: 'about:blank', replace: vi.fn() }, close: vi.fn() };
    window.open = vi.fn().mockReturnValue(tab);
    await openLlmGateway('/logs?speechRate=1', { newTab: true });
    expect(tab.opener).toBeNull();
    expect(tab.location.replace).toHaveBeenCalledWith('https://preview.example.test/auth/map?returnTo=%2Flogs%3FspeechRate%3D1#code=' + code);
    expect(tab.close).not.toHaveBeenCalled();
    expect(state.assign).not.toHaveBeenCalled();
  });

  it('新页被拦截时不申请票据，授权失败时关闭空白页', async () => {
    window.open = vi.fn().mockReturnValue(null);
    await openLlmGateway('/logs?speechRate=1', { newTab: true });
    expect(state.ticket).not.toHaveBeenCalled();
    const tab = { opener: window, location: { href: 'about:blank', replace: vi.fn() }, close: vi.fn() };
    window.open = vi.fn().mockReturnValue(tab);
    state.ticket.mockResolvedValueOnce({ success: false });
    await openLlmGateway('/logs?speechRate=1', { newTab: true });
    expect(tab.close).toHaveBeenCalledTimes(1);
    expect(state.assign).not.toHaveBeenCalled();
  });

  it.each([undefined, '/requests?tab=usage', '/models'])('使用已发布入口并保留目标 %s', async route => {
    await openLlmGateway(route);
    const query = route ? '?returnTo=' + encodeURIComponent(route) : '';
    expect(state.assign).toHaveBeenCalledWith('https://preview.example.test/auth/map' + query + '#code=' + code);
    expect(state.error).not.toHaveBeenCalled();
  });

  it('不同入口连点只跳转一次，之后再点重新申请', async () => {
    await Promise.all([openLlmGateway(), openLlmGateway('/models')]);
    expect(state.ticket).toHaveBeenCalledTimes(1);
    expect(state.assign).toHaveBeenCalledTimes(1);
    await openLlmGateway('/models');
    expect(state.ticket).toHaveBeenCalledTimes(2);
  });

  it('登录切换后丢弃旧响应，不能影响新账号的跳转', async () => {
    let finish!: (result: typeof success) => void;
    state.ticket.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const previous = openLlmGateway('/models');
    state.authSessionEpoch++;
    await openLlmGateway();
    finish(success);
    await previous;
    expect(state.assign).toHaveBeenCalledTimes(1);
    expect(state.assign).toHaveBeenCalledWith('https://preview.example.test/auth/map#code=' + code);
    expect(state.error).not.toHaveBeenCalled();
  });

  it.each([
    ['LLM_GATEWAY_ACCESS_REQUIRED', '没有模型网关权限'],
    ['MAP_CDS_SESSION_INVALID', '重新一键登录'],
    ['MAP_GATEWAY_PREVIEW_REQUIRED', '缺少网关配置'],
  ])('拒绝时留在当前页并解释 %s', async (reason, expected) => {
    state.ticket.mockResolvedValueOnce({ success: false, error: { code: reason, message: 'internal detail' } });
    await openLlmGateway('/requests');
    expect(state.assign).not.toHaveBeenCalled();
    expect(state.error).toHaveBeenCalledWith('模型网关暂时无法打开', expect.stringContaining(expected));
  });

  it('未发布和请求失败时不跳转，失败后允许再次点击', async () => {
    state.ticket.mockResolvedValueOnce({ success: true, data: { code, console: { unavailableReason: '网关尚未发布' } } })
      .mockRejectedValueOnce(new Error('internal detail'));
    await openLlmGateway();
    expect(state.error).toHaveBeenLastCalledWith('模型网关暂时无法打开', '网关尚未发布');
    await openLlmGateway();
    expect(state.error).toHaveBeenLastCalledWith('模型网关暂时无法打开', '未能打开网关，请稍后重试。');
    expect(state.assign).not.toHaveBeenCalled();
    await openLlmGateway();
    expect(state.assign).toHaveBeenCalledTimes(1);
  });

  it('业务页面只能使用共享入口，避免新页面自行申请票据', () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    function callers(dir: string): string[] {
      return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return entry.name === '__tests__' ? [] : callers(path);
        if (!/\.tsx?$/.test(entry.name) || /\.(test|spec)\./.test(entry.name)) return [];
        const source = readFileSync(path, 'utf8');
        if (!source.includes('createLlmGatewaySsoTicket') || path === join(root, 'services', 'index.ts')) return [];
        return /\bcreateLlmGatewaySsoTicket\b/.test(stripComments(source)) ? [relative(root, path)] : [];
      });
    }
    expect(callers(root)).toEqual([join('lib', 'openLlmGateway.ts')]);
  });
});
