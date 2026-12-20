// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { BookOpen } from 'lucide-react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FolderArtwork } from '../FolderArtwork';

const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('轻触只反馈，滚动打断或松开都收起，点击仍由外层打开一次', () => {
  const open = vi.fn();
  act(() => root.render(<button onClick={open}><FolderArtwork identity="library" Icon={BookOpen} />文档</button>));
  const folder = host.querySelector<HTMLElement>('.folder-artwork')!;
  expect(folder.getAttribute('aria-hidden')).toBe('true');
  expect(folder.querySelector('.folder-pocket svg')).not.toBeNull();
  for (const event of ['pointercancel', 'pointerout', 'pointerup']) {
    act(() => { folder.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    expect(folder.dataset.pressed).toBe('true');
    act(() => { folder.dispatchEvent(new Event(event, { bubbles: true })); });
    expect(folder.dataset.pressed).toBeUndefined();
  }
  expect(open).not.toHaveBeenCalled();
  act(() => folder.click());
  expect(open).toHaveBeenCalledTimes(1);
});

it('项目和知识库按同一标识稳定取色，空夹不展示纸页', () => {
  act(() => root.render(<>
    <FolderArtwork identity="calendar" Icon={BookOpen} />
    <FolderArtwork identity="calendar" compact />
    <FolderArtwork empty />
  </>));
  const [library, project, empty] = host.querySelectorAll<HTMLElement>('.folder-artwork');
  expect(project.dataset.tone).toBe(library.dataset.tone);
  expect(project.querySelector('.folder-page')).not.toBeNull();
  expect(empty.querySelector('.folder-page')).toBeNull();
});
