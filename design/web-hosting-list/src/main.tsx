/* 原型入口（只用于原型，不进源码差异）：在正式 AppShell 里挂载正式的网页托管页，改动在 src/overrides 与 src/added。
 * 构建：node <技能根>/cds/scripts/design/prototype-build.mjs --dir design/web-hosting-list --checkout <仓库根> */
import { demoTheme } from './env';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { MemoryRouter, Navigate, Route, Routes } from 'react-router-dom';
import '@/styles/tailwind.css';
import '@/styles/tokens.css';
import '@/styles/globals.css';
import AppShell from '@/layouts/AppShell';
import WebPagesPage from '@/pages/WebPagesPage';
import { useAuthStore } from '@/stores/authStore';
import { useMobileThemeStore } from '@/stores/mobileThemeStore';

/* 菜单目录与服务端 AdminMenuCatalog 的侧栏分组一致（prd-api/src/PrdAgent.Core/Security/AdminMenuCatalog.cs） */
const menu = [
  ['home', '/', '首页', 'Home', 1, 'home'], ['ai-toolbox', '/ai-toolbox', 'AI 百宝箱', 'Sparkles', 10, 'tools'],
  ['executive', '/executive', '团队洞察', 'BarChart3', 25, 'tools'], ['marketplace', '/marketplace', '探索市场', 'Store', 30, 'personal'],
  ['my-assets', '/my-assets', '我的资源', 'FolderHeart', 40, 'personal'], ['web-pages', '/web-pages', '网页托管', 'Globe', 45, 'personal'],
  ['document-store', '/document-store', '知识库', 'Library', 46, 'personal'], ['settings', '/settings', '设置', 'Settings', 70, 'admin'],
].map(([appKey, path, label, icon, sortOrder, group]) => ({ appKey, path, label, icon, sortOrder, group, description: null }));

useAuthStore.setState({
  isAuthenticated: true, token: 'prototype', permissions: ['access', 'web-pages.read', 'web-pages.write'], permissionsLoaded: true, isRoot: false,
  menuCatalog: menu as never, menuCatalogLoaded: true,
  user: { userId: 'u-demo', username: 'zhouyan', displayName: '周妍', role: 'PM' } as never,
} as never);
useMobileThemeStore.setState({ mode: demoTheme === 'light' ? 'light' : 'dark' });

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <MemoryRouter initialEntries={[{ pathname: '/web-pages', state: { webPagesEntry: 'library' } }]}>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="/web-pages" element={<WebPagesPage />} />
          <Route path="*" element={<Navigate to="/web-pages" replace />} />
        </Route>
      </Routes>
    </MemoryRouter>
  </React.StrictMode>,
);

/* 「选中多行」画面：#/list/folder/selected 打开时替人勾上两行。CDS 的画面入口只能点按钮，勾选框走这里 */
if (location.hash.endsWith('/selected')) {
  const timer = setInterval(() => {
    const boxes = ['s03', 's04'].map(id => document.querySelector<HTMLInputElement>(`[data-hosted-site-id=${id}] [data-site-select]`));
    if (boxes.some(box => !box)) return;
    clearInterval(timer);
    boxes.forEach(box => { if (!box!.checked) box!.click(); });
  }, 60);
}
