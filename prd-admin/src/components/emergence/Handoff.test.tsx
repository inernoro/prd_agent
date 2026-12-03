// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import type { EmergenceHandoff } from '@/services/contracts/emergence';

vi.mock('@/services', () => ({ changeEmergenceStore: vi.fn(), getEmergenceHandoff: vi.fn(), getEmergenceHandoffBySite: vi.fn(), readEmergenceMaterial: vi.fn() }));
vi.mock('@/services/real/documentStore', () => ({ listDocumentStoresWithPreview: vi.fn() }));
import { HandoffStrip } from './Handoff';

it('交代和材料分开摆，材料里只有引用的原文', () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const handoff: EmergenceHandoff = {
    work: { id: 'w', treeId: 't', nodeId: 'n', kind: 'web', title: '标题', state: 'draft', stateLabel: '还没开始', createdAt: '' },
    nodeTitle: '让客户自己选', rounds: 2, description: '', task: '做一张选型页', audience: '第一次来的客户', unknown: '客户看不看得懂参数', request: '', notes: [{ id: 'k', kind: 'limit', text: '不改现有页面' }],
    refs: [{ materialId: 'a', paragraph: 3, materialTitle: '客户访谈', quote: '我不知道该选哪个', hash: 'h' }],
  };
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  act(() => root.render(<MemoryRouter><HandoffStrip handoff={handoff} /></MemoryRouter>));
  const brief = host.querySelector('dl')!.textContent!, quotes = host.querySelector('.emw-evidence')!.textContent!;
  expect(brief).toContain('客户看不看得懂参数');
  expect(brief).toContain('限制不改现有页面');
  expect(brief).not.toContain('我不知道该选哪个');
  expect(quotes).toContain('我不知道该选哪个');
  expect(quotes).not.toContain('做一张选型页');
  expect(quotes).not.toContain('不改现有页面');
  act(() => root.unmount());
  host.remove();
});
