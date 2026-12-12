// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimAssetReload, isRecoverableAssetLoadError, MobileSafeBoundary } from './MobileSafeBoundary';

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
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); });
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
});
