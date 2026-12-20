/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MobilePageTitle } from '@/components/mobile/pageTitle';
import { PageHeader } from '../PageHeader';

vi.mock('@/components/daily-tips/TipsEntryButton', () => ({ TipsEntryButton: () => null }));

it('只在手机顶栏接管标题时收起页内标题，并在页面切换时还原', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const setTitle = vi.fn();
  const back = vi.fn();
  try {
    const render = (title: string, mobile: boolean) => act(() => root.render(
      <MobilePageTitle.Provider value={mobile ? setTitle : null}>
        <PageHeader title={title} onBack={back} actions={<button>提交方案</button>} />
      </MobilePageTitle.Provider>,
    ));
    render('产品评审', true);
    expect(setTitle).toHaveBeenLastCalledWith(expect.objectContaining({ title: '产品评审' }));
    expect(host.querySelector('h1')!.classList.contains('sr-only')).toBe(true);
    expect(host.querySelector('.toolbar-actions')!.textContent).toBe('提交方案');
    expect(host.querySelector('[aria-label="返回"]')).toBeNull();
    setTitle.mock.lastCall![0].back.run();
    expect(back).toHaveBeenCalledOnce();
    render('提交方案', true);
    expect(setTitle).toHaveBeenLastCalledWith(expect.objectContaining({ title: '提交方案' }));
    render('提交方案', false);
    expect(setTitle).toHaveBeenLastCalledWith(null);
    expect(host.querySelector('h1')!.classList.contains('sr-only')).toBe(false);
    render('产品评审', true);
    act(() => root.render(null));
    expect(setTitle).toHaveBeenLastCalledWith(null);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
