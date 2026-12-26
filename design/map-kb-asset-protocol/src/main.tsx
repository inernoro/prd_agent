/* 正式设计稿入口：后台页面挂在正式 AppShell 内，访客分享页按真实 /s/lib/:token 形态独立呈现。 */
import { demoApi } from './sandbox';
import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import AppShell from '@/layouts/AppShell';
import { useAuthStore } from '@/stores/authStore';
import { useDailyTipsStore } from '@/stores/dailyTipsStore';
import { useMobileThemeStore } from '@/stores/mobileThemeStore';
import { KbUploadPage } from './pages/KbUploadPage';
import { KbGuestSharePage } from './pages/KbGuestSharePage';
import { KbMobileUploadPage } from './pages/KbMobileUploadPage';
import '@/styles/tailwind.css';
import '@/styles/tokens.css';
import '@/styles/globals.css';

/* 沿用 MAP 正式侧栏菜单结构，不新增独立网盘导航项 */
const MENU = [
  { appKey: 'home', path: '/', label: '首页', description: null, icon: 'LayoutDashboard', group: 'home', sortOrder: 1 },
  { appKey: 'ai-toolbox', path: '/ai-toolbox', label: '百宝箱', description: null, icon: 'Sparkles', group: 'tools', sortOrder: 10 },
  { appKey: 'workflow-agent', path: '/workflow-agent', label: '工作流', description: null, icon: 'Workflow', group: 'tools', sortOrder: 20 },
  { appKey: 'web-pages', path: '/web-pages', label: '网页托管', description: null, icon: 'Globe', group: 'personal', sortOrder: 45 },
  { appKey: 'document-store', path: '/kb/upload', label: '知识库', description: null, icon: 'Library', group: 'personal', sortOrder: 46 },
  { appKey: 'settings', path: '/settings', label: '设置', description: null, icon: 'UserCog', group: 'admin', sortOrder: 70 },
];

demoApi(/\/menu-catalog/, () => ({ items: MENU }));
demoApi(/\/notifications/, () => ({ items: [], unreadCount: 0 }));
demoApi(/\/daily-tips|\/preferences|\/permissions|\/system-info|\/homepage|\/unread/, () => ({ items: [], unreadCount: 0 }));

const theme = new URLSearchParams(window.location.search).get('theme') === 'dark' ? 'dark' : 'light';
document.documentElement.dataset.theme = theme;
document.documentElement.dataset.perfMode = 'performance';
useMobileThemeStore.setState({ mode: theme });
useDailyTipsStore.setState({ loaded: true, items: [], dismissed: [] } as never);
useAuthStore.setState({
  isAuthenticated: true,
  token: 'demo',
  permissions: ['access'],
  permissionsLoaded: true,
  menuCatalog: MENU,
  menuCatalogLoaded: true,
  user: { userId: 'demo', username: 'demo', displayName: '示例成员甲', role: 'ADMIN' },
} as never);

const routeOf = () => (window.location.hash.slice(2) ? window.location.hash.slice(1) : '/kb/upload');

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
      {/* 访客公开分享页：无后台左侧导航栏，与真实 LibraryShareViewPage 一致 */}
      <Route path="/kb/guest-code" element={<KbGuestSharePage initialState="code" />} />
      <Route path="/kb/guest-login" element={<KbGuestSharePage initialState="login" />} />
      <Route path="/kb/guest-team" element={<KbGuestSharePage initialState="team" />} />
      <Route path="/kb/guest-readonly" element={<KbGuestSharePage initialState="readonly" />} />

      {/* 后台知识库工作区与弹窗：挂载于正式 AppShell */}
      <Route element={<AppShell />}>
        <Route path="/kb/upload" element={<KbUploadPage />} />
        <Route path="/kb/share-modal" element={<KbUploadPage defaultShareOpen />} />
        <Route path="/kb/mobile-upload" element={<KbMobileUploadPage />} />
        <Route path="*" element={<KbUploadPage />} />
      </Route>
    </Routes>
  </MemoryRouter>,
);
