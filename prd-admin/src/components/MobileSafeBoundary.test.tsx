// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimAssetReload, isRecoverableAssetLoadError, MobileSafeBoundary } from './MobileSafeBoundary';
import { clearClientErrors, getClientErrors } from '@/lib/clientErrorReporter';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const memory = () => { const data = new Map<string, string>(); return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } }; };

describe('旧页面取不到新版文件', () => {
  it('认得出几种浏览器的说法，不把普通渲染错误当成它', () => {
    expect(isRecoverableAssetLoadError(new Error('Unable to preload CSS for /assets/katex-CotObXpr.css'))).toBe(true);
    expect(isRecoverableAssetLoadError(new Error("'text/html' is not a valid JavaScript MIME type."))).toBe(true);
    expect(isRecoverableAssetLoadError(new Error('Cannot read properties of undefined'))).toBe(false);
  });

  it('同一个标签页里每次发布都能自动刷新一次，短时间内不反复刷', () => {
    const storage = memory();
    expect(claimAssetReload(storage, 1_000_000)).toBe(true);
    expect(claimAssetReload(storage, 1_010_000)).toBe(false);
    expect(claimAssetReload(storage, 1_000_000 + 3_600_000)).toBe(true);
  });
});

describe('页面渲染抛错', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    sessionStorage.clear();
  });
  // 失败次数放在组件外面：重新挂载后才会变好，和「数据到得不齐」一样
  let failures = 0;
  function Page() {
    if (failures > 0) { failures -= 1; throw new Error("Cannot read properties of undefined (reading 'length')"); }
    return <p>正文</p>;
  }
  const show = (key: string) => act(async () => root.render(<MobileSafeBoundary resetKey={key}><Page /></MobileSafeBoundary>));

  it('偶然的一次自己恢复，用户看不到出错页', async () => {
    failures = 2; // React 开发模式下同一次失败会重试渲染一次
    await show('/a');
    expect(host.textContent).toBe('正文');
  });

  it('恢复不了才显示出错页，说明能怎么做；换一页就恢复', async () => {
    failures = 100;
    await show('/a');
    expect(host.querySelector('[data-page-error]')?.textContent).toContain('这一页没能打开');
    failures = 0;
    await show('/b');
    expect(host.textContent).toBe('正文');
  });

  function BrokenAsset(): never {
    throw new Error('Unable to preload CSS for /assets/Handoff-abc.css');
  }
  const switchPage = () => act(async () => root.render(
    <MobileSafeBoundary resetKey="/web-pages"><BrokenAsset /></MobileSafeBoundary>,
  ));

  it('切换页面恰好遇到预载失败，同一次导航只处理一次，不闪出手动错误页', async () => {
    failures = 0;
    await show('/');
    sessionStorage.clear();
    await switchPage();
    expect(getClientErrors().filter((e) => e.kind === 'render')).toHaveLength(1);
    expect(host.querySelector('[data-page-error]')).toBeNull();
    expect(claimAssetReload(sessionStorage)).toBe(false);
    await show('/other');
    expect(host.textContent).toBe('正文');
  });

  it('同一标签页恢复仍失败，说明可以刷新，展示可核对的编号，不误报发版或外露原始报错', async () => {
    sessionStorage.clear();
    expect(claimAssetReload(sessionStorage)).toBe(true);
    clearClientErrors();
    await switchPage();
    const alert = host.querySelector('[data-page-error]')!;
    const details = getClientErrors().find((e) => e.kind === 'render')!;
    expect(alert.textContent).toContain('刷新');
    expect(alert.textContent).not.toMatch(/新版本|Handoff|preload|\.css|https?:\/\//);
    expect(alert.textContent).toContain(details.id);
    expect(details.message).toContain('Handoff');
  });

  it('浏览器未执行整页刷新时，不让恢复等待一直持续', async () => {
    vi.useFakeTimers();
    sessionStorage.clear();
    await switchPage();
    expect(host.querySelector('[data-page-error]')).toBeNull();
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(host.querySelector('[data-page-error]')?.textContent).toContain('刷新');
  });

  it('受限的嵌入窗口读不到会话存储时仍能回首页', async () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => { throw new Error('denied'); });
    await switchPage();
    expect(host.querySelector('[data-page-error]')?.textContent).toContain('回首页');
  });
});
