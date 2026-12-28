// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { BrowseLinks, useHomeApps } from './HomeApps';

const state = vi.hoisted(() => ({ permissions: [] as string[], isRoot: false }));
vi.mock('@/stores/authStore', () => ({ useAuthStore: (pick: (s: typeof state) => unknown) => pick(state) }));
vi.mock('@/app/navRegistry', () => ({ NAV_REGISTRY: [{ path: '/cds-agent', permission: 'access' }] }));

afterEach(() => vi.unstubAllGlobals());

it('手机浏览允许普通学员直达项目选择，完整工具始终受独立权限控制', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const open = vi.fn();
  const host = document.createElement('div');
  const root = createRoot(host);
  function Panel() {
    const { canOpen } = useHomeApps('student');
    return <BrowseLinks canOpen={canOpen} openRoute={open} />;
  }
  const render = (...permissions: string[]) => {
    state.permissions = permissions;
    act(() => root.render(<Panel />));
    return Array.from(host.querySelectorAll('button'));
  };
  try {
    expect(render()).toHaveLength(0);
    const learner = render('access');
    expect(learner.map(button => button.textContent)).toEqual(['项目创作']);
    learner[0].click();
    expect(open).toHaveBeenLastCalledWith('/cds-agent?choose=1');
    const creator = render('access', 'ai-toolbox.use');
    expect(creator.map(button => button.textContent)).toEqual(['项目创作', '全部工具']);
    creator[1].click();
    expect(open).toHaveBeenLastCalledWith('/ai-toolbox');
  } finally {
    act(() => root.unmount());
  }
});
