// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { AssetLibrary } from './AssetLibrary';

it('失去目录中的历史风格后，仍能从产物打开已完成的影片', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onOpen = vi.fn();
  const asset = { id: 'film', runId: 'legacy-run', title: '历史成片', kind: 'video' as const,
    templateId: 'retired-style', ownerName: '我', mine: true, publishStatus: 'done' as const, updatedAt: '2026-12-08' };
  try {
    await act(async () => root.render(<AssetLibrary assets={[asset]} loading={false} scope="mine"
      templates={[]} onScopeChange={vi.fn()} onOpen={onOpen} onUseStyle={vi.fn()} onOpenHosting={vi.fn()} />));
    expect(host.textContent).toContain('历史成片');
    expect(host.querySelector('[data-qc="asset-use-style"]')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-qc="asset-open"]')!.click());
    expect(onOpen).toHaveBeenCalledWith(asset);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
