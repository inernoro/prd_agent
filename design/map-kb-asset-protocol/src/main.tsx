/* 正式设计稿入口：挂载于 MAP 正式 AppShell 内，分别呈现 3 处页面真实变更、概念协议边界与山野手机端视图。 */
import { demoApi } from './sandbox';
import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import AppShell from '@/layouts/AppShell';
import { useAuthStore } from '@/stores/authStore';
import { useDailyTipsStore } from '@/stores/dailyTipsStore';
import { useMobileThemeStore } from '@/stores/mobileThemeStore';
import { KbUploadPage } from './pages/KbUploadPage';
import { KbSharePanelPage } from './pages/KbSharePanelPage';
import { KbGuestCodePage } from './pages/KbGuestCodePage';
import { KbGuestGatePage } from './pages/KbGuestGatePage';
import { KbConceptsPage } from './pages/KbConceptsPage';
import { KbMobileUploadPage } from './pages/KbMobileUploadPage';
import '@/styles/tailwind.css';
import '@/styles/tokens.css';
import '@/styles/globals.css';

const MENU = [
  { appKey: 'kb-upload', path: '/kb/upload', label: '上传升级', description: '页面变更 01', icon: 'Library', group: 'tools', sortOrder: 1 },
  { appKey: 'kb-share-panel', path: '/kb/share-panel', label: '分享设置', description: '页面变更 02', icon: 'Globe', group: 'tools', sortOrder: 2 },
  { appKey: 'kb-guest-code', path: '/kb/guest-code', label: '提取码', description: '页面变更 03a', icon: 'FileText', group: 'tools', sortOrder: 3 },
  { appKey: 'kb-guest-gate', path: '/kb/guest-gate', label: '访客门禁', description: '页面变更 03b', icon: 'UserCog', group: 'tools', sortOrder: 4 },
  { appKey: 'kb-concepts', path: '/kb/concepts', label: '概念协议', description: '非新增页面说明', icon: 'Plug', group: 'tools', sortOrder: 5 },
  { appKey: 'kb-mobile-upload', path: '/kb/mobile-upload', label: '手机端', description: '山野移动端', icon: 'Smartphone', group: 'tools', sortOrder: 6 },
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
      <Route element={<AppShell />}>
        <Route path="/kb/upload" element={<KbUploadPage />} />
        <Route path="/kb/share-panel" element={<KbSharePanelPage />} />
        <Route path="/kb/guest-code" element={<KbGuestCodePage />} />
        <Route path="/kb/guest-gate" element={<KbGuestGatePage />} />
        <Route path="/kb/concepts" element={<KbConceptsPage />} />
        <Route path="/kb/mobile-upload" element={<KbMobileUploadPage />} />
        <Route path="*" element={<KbUploadPage />} />
      </Route>
    </Routes>
  </MemoryRouter>,
);
