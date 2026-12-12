// @vitest-environment jsdom
import { createRoot } from 'react-dom/client';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { SkillContentBrowser } from './SkillContentBrowser';
import { toast } from '@/lib/toast';

vi.mock('@/stores/authStore', () => ({ useAuthStore: { getState: () => ({}) } }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/hooks/useBreakpoint', () => ({ useIsMobile: () => false }));

it('在技能包内打开相对链接并定位案例，缺失文件不跳走，站外链接照常打开', async () => {
  const zip = new JSZip();
  zip.file('demo/SKILL.md', '[清单](./references/list.md)');
  zip.file('demo/references/list.md', '[案例](../cases.md#case-12)');
  zip.file('demo/cases.md', '<a id="case-12" name="old-case"></a>\n\n[旧书签](#old-case) [缺失](missing.md) [外站](https://example.org)');
  const bytes = await zip.generateAsync({ type: 'uint8array' });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => bytes })));
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  const scroll = vi.fn();
  const original = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scroll;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const findLink = (text: string) => Array.from(host.querySelectorAll('a')).find(link => link.textContent === text);
  function open(text: string) {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    findLink(text)!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }
  try {
    root.render(<SkillContentBrowser zipUrl="/api/test.zip" />);
    await vi.waitFor(() => expect(findLink('清单')).toBeDefined());
    open('清单');
    await vi.waitFor(() => expect(findLink('案例')).toBeDefined());
    expect(host.textContent).toContain('list.md');
    open('案例');
    await vi.waitFor(() => expect(findLink('缺失')).toBeDefined());
    expect(scroll).toHaveBeenCalledOnce();
    expect(scroll.mock.contexts[0]).toBe(host.querySelector('[id$="case-12"]'));
    open('旧书签');
    expect(scroll).toHaveBeenCalledTimes(2);
    expect(scroll.mock.contexts[1]).toBe(host.querySelector('[name="user-content-old-case"]'));
    expect(findLink('外站')?.target).toBe('_blank');
    open('缺失');
    expect(toast.error).toHaveBeenCalledOnce();
    expect(findLink('外站')).toBeDefined();
    expect(fetch).toHaveBeenCalledOnce();
  } finally {
    root.unmount();
    host.remove();
    HTMLElement.prototype.scrollIntoView = original;
    vi.unstubAllGlobals();
  }
});
