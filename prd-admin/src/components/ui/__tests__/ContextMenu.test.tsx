// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ContextMenu, { menuTiers, type ContextMenuItem } from '../ContextMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

const run = vi.fn();
const items: ContextMenuItem[] = [
  { key: 'delete', label: '删除', danger: true, onClick: run },
  { key: 'star', label: '知识星球', rare: true, onClick: run },
  { key: 'rename', label: '重命名', onClick: run },
  { key: 'trash', label: '回收站', rare: true, onClick: run },
];
const labels = () => [...document.querySelectorAll('[role="menuitem"]')].map(node => node.textContent);

it('常用在前，冷门收进「更多」，危险操作垫底；点「更多」才展开且菜单不关', async () => {
  const onClose = vi.fn();
  await act(async () => root.render(<ContextMenu items={items} x={10} y={10} onClose={onClose} />));
  expect(labels()).toEqual(['重命名', '更多', '删除']);
  await act(async () => (document.querySelector('[aria-expanded="false"]') as HTMLButtonElement).click());
  expect(labels()).toEqual(['重命名', '知识星球', '回收站', '删除']);
  expect(onClose).not.toHaveBeenCalled();
});

it('冷门只有一项时不折叠', () => {
  const tiers = menuTiers(items.filter(item => item.key !== 'trash'));
  expect(tiers.common.map(item => item.key)).toEqual(['star', 'rename']);
  expect(tiers.rare).toEqual([]);
});
