// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EDIT_DIRECTIONS, EditRoundFooter, nextDirections } from './EditRoundFooter';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });

const show = (props: Partial<ComponentProps<typeof EditRoundFooter>>) => act(() => root.render(
  <EditRoundFooter rating={null} directions={[]} blocked={false} onRate={vi.fn()} onPick={vi.fn()} {...props} />));
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"], button[title="${label}"]`)!;

describe('每一轮修改后的方向', () => {
  it('只给三条没说过的，每多一轮换一批', () => {
    const first = nextDirections([], 1);
    expect(first).toHaveLength(3);
    expect(nextDirections([], 2)).not.toEqual(first);
    expect(nextDirections([], 1)).toEqual(first);

    const sent = [EDIT_DIRECTIONS[1].replace('。', ''), null, '把标题改短'];
    for (let round = 0; round < 10; round++) expect(nextDirections(sent, round)).not.toContain(EDIT_DIRECTIONS[1]);
    expect(nextDirections(EDIT_DIRECTIONS, 3)).toEqual([]);
  });

  it('点方向只交给输入框，点星星记分', async () => {
    const onPick = vi.fn();
    const onRate = vi.fn().mockResolvedValue(undefined);
    show({ directions: ['把标题改短'], onPick, onRate });
    act(() => button('把标题改短').click());
    expect(onPick).toHaveBeenCalledWith('把标题改短');
    await act(async () => button('评 4 分').click());
    expect(onRate).toHaveBeenCalledWith(4);
    expect(container.textContent).toContain('这一版改得怎么样？');
  });

  it('保存失败说出原因', async () => {
    show({ rating: 2, onRate: () => Promise.reject(new Error('这一版已经不在了')) });
    expect(container.textContent).toContain('已评 2 分');
    await act(async () => button('评 5 分').click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('这一版已经不在了');
  });
});
