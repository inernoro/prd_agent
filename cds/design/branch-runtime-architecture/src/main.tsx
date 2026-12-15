/* 分支运行架构优化原型入口（V1 定稿版）：
 * 直接运行正式 CDS Web 的 ConsoleLayout（AppShell）+ BranchListPage + BranchDetailDrawer，
 * 自动打开目标分支抽屉并切到「运行」页签，支持通过 ?demo=default|unref|iso-draft|replica|project
 * 确定性直达各核心业务状态，用于 CDS 缩略图采集、多视口状态审计（G-13）与交接自动验真（G-12）。 */
import { useEffect, useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { ConsoleLayout } from '@/components/layout/AppShell';
import { BranchListPage } from '@/pages/BranchListPage';
import '@/index.css';
import './preview-host.css';
import { DEMO_PROJECT, TARGET_BRANCH_ID } from './data-design';
import { installPreviewFixtures } from './fixtures';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

async function until<T>(find: () => T | null | undefined, timeout = 8000): Promise<T | null> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const hit = find();
    if (hit) return hit;
    await wait(35);
  }
  return null;
}

const byText = (selector: string, text: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find((el) => el.textContent?.trim() === text) ?? null;

async function ensureRunDrawerReady(demo: string) {
  // 1. 等待分支卡片出现，若抽屉尚未打开则点击目标分支卡片打开详情抽屉
  if (!document.querySelector('[data-testid="replica-set-panel"]')) {
    const existingRunTab = byText('nav button', '运行');
    if (!existingRunTab) {
      const card = await until(() =>
        document.querySelector<HTMLElement>(`[data-branch-card-id="${TARGET_BRANCH_ID}"]`),
      );
      card?.click();
    }
    const runTab = await until(() => byText('nav button', '运行'));
    runTab?.click();
  }

  // 2. 等待复制集与运行架构主面板渲染就绪
  await until(() => document.querySelector('[data-testid="replica-set-panel"]'));

  // 3. 按 demo 参数确定性驱动到目标演示态
  if (demo === 'project') {
    document.querySelector<HTMLElement>('[data-testid="mode-project-btn"]')?.click();
    await until(() => document.querySelector('[data-testid="runtime-project-stage"]'));
  } else {
    document.querySelector<HTMLElement>('[data-testid="mode-container-btn"]')?.click();
    await until(() => document.querySelector('[data-testid="runtime-zoom-stage"]'));

    if (demo === 'unref') {
      if (!document.querySelector('[data-infra-card="redis-pr1716"]')) {
        const toggleBtn = await until(() => document.querySelector<HTMLElement>('[data-testid="toggle-unref-infra"]'));
        toggleBtn?.click();
        await until(() => document.querySelector('[data-infra-card="redis-pr1716"]'));
      }
    } else if (demo === 'iso-draft') {
      if (!document.querySelector('[data-infra-card^="iso-"]')) {
        const isoBtn = await until(() => document.querySelector<HTMLElement>('[data-testid="isolate-db-btn"]'));
        isoBtn?.click();
        await until(() => document.querySelector('[data-infra-card^="iso-"]'));
      }
    } else if (demo === 'replica') {
      if (!document.querySelector('[data-testid="plan-draft-item"]')) {
        const addBtn = await until(() => document.querySelector<HTMLElement>('[data-testid="add-replica-api"]'));
        addBtn?.click();
        await until(() => document.querySelector('[data-testid="plan-draft-item"]'));
      }
    }
  }

  await nextFrame();
  await nextFrame();
}

function Ready() {
  const location = useLocation();
  const done = useRef('');
  useLayoutEffect(() => {
    document.documentElement.removeAttribute('data-cds-design-ready');
  }, [location.pathname, location.search]);

  useEffect(() => {
    const key = location.pathname + location.search;
    if (done.current === key) return;
    done.current = key;
    const params = new URLSearchParams(location.search);
    const outerParams = new URLSearchParams(window.location.search);
    const demo = (params.get('demo') || outerParams.get('demo') || 'default').toLowerCase();
    void ensureRunDrawerReady(demo).then(() => {
      document.documentElement.setAttribute('data-cds-design-ready', demo);
    });
  }, [location]);
  return null;
}

function HashSync() {
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    const on = () => {
      const h = window.location.hash.slice(1);
      if (h.startsWith('/') && h !== location.pathname + location.search + location.hash) navigate(h);
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, [location, navigate]);
  return null;
}

installPreviewFixtures();

const requestedTheme = new URLSearchParams(window.location.search).get('theme');
if (requestedTheme === 'light' || requestedTheme === 'dark') {
  try {
    localStorage.setItem('cds_theme', requestedTheme);
    sessionStorage.removeItem('cds_theme');
  } catch {
    /* 沙箱环境忽略 */
  }
  document.documentElement.dataset.theme = requestedTheme;
  document.documentElement.style.colorScheme = requestedTheme;
} else if (!document.documentElement.dataset.theme) {
  document.documentElement.dataset.theme = 'dark';
  document.documentElement.style.colorScheme = 'dark';
}

const defaultRoute = `/branches/${DEMO_PROJECT.id}`;
const entry = (() => {
  const h = window.location.hash.slice(1);
  return h.startsWith('/') ? h : defaultRoute;
})();

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <MemoryRouter initialEntries={[entry]}>
      <HashSync />
      <Ready />
      <Routes>
        <Route element={<ConsoleLayout />}>
          <Route path="/branches/:projectId" element={<BranchListPage />} />
          <Route path="*" element={<Navigate to={defaultRoute} replace />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}
