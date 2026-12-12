/* 稿件入口：把要演示的页面挂进正式 AppShell。画面地址写在 # 后面，例如 #/example/list。
 * 换成自己的页面时：改的正式文件放 src/overrides/ 并在 prototype.json 登记，演示数据用 demoApi 登记。 */
import { demoApi } from './sandbox';
import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import AppShell from '@/layouts/AppShell';
import { useAuthStore } from '@/stores/authStore';
import { useMobileThemeStore } from '@/stores/mobileThemeStore';
import { ListExample } from './ListExample';
import { WorkspaceExample } from './WorkspaceExample';
import '@/styles/tailwind.css';
import '@/styles/tokens.css';
import '@/styles/globals.css';

const MENU = [
  { appKey: 'example-list', path: '/example/list', label: '资料', description: '示例列表页', icon: 'FileText', group: 'tools', sortOrder: 1 },
  { appKey: 'example-workspace', path: '/example/workspace', label: '资料详情', description: '示例两栏页', icon: 'FolderOpen', group: 'tools', sortOrder: 2 },
];
demoApi(/\/menu-catalog/, () => ({ items: MENU }));

/* CDS 画布用 ?theme= 指定主题 */
const theme = new URLSearchParams(window.location.search).get('theme') === 'dark' ? 'dark' : 'light';
document.documentElement.dataset.theme = theme;
useMobileThemeStore.setState({ mode: theme });
useAuthStore.setState({
  isAuthenticated: true, token: 'demo', permissions: ['access'], permissionsLoaded: true, menuCatalog: MENU, menuCatalogLoaded: true,
  user: { userId: 'demo', username: 'demo', displayName: '示例成员', role: 'ADMIN' },
} as never);

const routeOf = () => window.location.hash.slice(2) && window.location.hash.slice(1) || '/example/list';
function FollowHash() {
  const navigate = useNavigate();
  useEffect(() => {
    const follow = () => navigate(routeOf());
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, [navigate]);
  return null;
}

createRoot(document.getElementById('root')!).render(
  <MemoryRouter initialEntries={[routeOf()]}>
    <FollowHash />
    <Routes>
      <Route element={<AppShell />}>
        <Route path="/example/workspace" element={<WorkspaceExample />} />
        <Route path="*" element={<ListExample />} />
      </Route>
    </Routes>
  </MemoryRouter>,
);
