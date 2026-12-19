import type { ReactNode } from 'react';
import { HashRouter, MemoryRouter, Navigate, Route, Routes } from 'react-router-dom';
import Layout from './components/Layout';
import NotFound from './pages/NotFound';
import { routes } from './routes';

// 平时用 HashRouter：子路径预览时刷新不会 404。
// 导出到 CDS 画板时（npm run board）页面跑在沙箱里，没有正常的网址，HashRouter 会报错，
// 导出脚本会写入 __IDEA_BOARD_ROUTE__，这里改用内存路由并从那一页开始。
// 页面只在 routes.ts 里注册，这里不要直接加 Route。
const boardRoute = (window as { __IDEA_BOARD_ROUTE__?: string }).__IDEA_BOARD_ROUTE__;

function Router({ children }: { children: ReactNode }) {
  return boardRoute ? <MemoryRouter initialEntries={[boardRoute]}>{children}</MemoryRouter> : <HashRouter>{children}</HashRouter>;
}

export default function App() {
  return (
    <Router>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<Navigate to="/home" replace />} />
          {routes.map(({ path, page: Page }) => (
            <Route key={path} path={path} element={<Page />} />
          ))}
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </Router>
  );
}
