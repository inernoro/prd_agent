// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { HostedSite } from '@/services/real/webPages';
import { SiteSelectionPanel } from './SiteContextPanel';

it('选中网页的缩略图与名称都打开站内预览，不触发访客链接或分享', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const site = { id: 'selected', title: '示例网页', files: [], totalSize: 123, updatedAt: '2026-12-01',
    coverImageUrl: '/cover.png' } as HostedSite;
  const open = vi.fn();
  const guest = vi.fn();
  const share = vi.fn();
  try {
    act(() => root.render(<SiteSelectionPanel site={site} links={[]} pauseLivePreview onOpenSite={open}
      onGuestPreview={guest} onCreateShare={share} onManageShares={vi.fn()} onClearSelection={vi.fn()} />));
    const thumbnail = host.querySelector<HTMLButtonElement>('.site-thumb button');
    const title = host.querySelector<HTMLButtonElement>('h2 button');
    expect(thumbnail?.getAttribute('aria-label')).toContain(site.title);
    expect(title?.textContent).toBe(site.title);
    act(() => thumbnail!.click());
    act(() => title!.click());
    expect(open.mock.calls).toEqual([[site], [site]]);
    expect(guest).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
