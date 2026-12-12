/* Agent Key 管理原型入口：直接运行正式 CDS Web（基线 8b70ddf3c）的系统设置页和项目列表，挂在正式的 ConsoleLayout（AppShell）里；
 * 本版改动的文件在 src/overrides/，构建时替换原文件；数据来自 src/data-design.ts（经 src/fixtures.ts 换成接口形状）。只用于预览，不属于源码差异。
 *
 * 画面地址写在 # 后面，例如 #/cds-settings#access-keys、#/cds-settings?project=prd-agent#access-keys。
 * 需要点击才能到的状态用 demo 参数，由本入口按正式控件依次点击（与 CDS 的 entryActions 同一做法）：
 *   demo=detail      展开「签发于 2026-04-18 10:32」（来源未记录、旧版完整权限）
 *   demo=sign        打开签发，选 prd-agent、读写加设计稿发布、7 天，填名称
 *   demo=sign-all    打开签发，选全部项目
 *   demo=ask         打开签发，切到「让 Agent 申请」，选 prd-agent
 *   demo=receipt     按 sign 的选择签发，显示回执
 *   demo=card-menu   项目列表里打开 prd-agent 的项目菜单 */
import { useEffect, useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { ConsoleLayout } from '@/components/layout/AppShell';
import { CdsSettingsPage } from '@/pages/CdsSettingsPage';
import { ProjectListPage } from '@/pages/ProjectListPage';
import '@/index.css';
import { installPreviewFixtures } from './fixtures';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(find: () => T | null | undefined, timeout = 6000): Promise<T | null> {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const hit = find(); if (hit) return hit; await wait(80); }
  return null;
}
const byText = (selector: string, text: string) => [...document.querySelectorAll<HTMLElement>(selector)].find((el) => el.textContent?.trim().startsWith(text)) ?? null;
/* React 受控输入：走原生 setter 再发 input 事件，和真人输入一致 */
function typeInto(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/* 受控下拉：同样走原生 setter，再发 change 事件 */
function choose(select: HTMLSelectElement | null, value: string) {
  if (!select) return;
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

async function openSign(scope: 'project' | 'all' | 'ask') {
  (await until(() => byText('button', '签发新 Key')))?.click();
  await until(() => document.querySelector('[role="dialog"]'));
  if (scope === 'ask') { byText('[role="dialog"] button[aria-pressed]', '让 Agent 申请')?.click(); await wait(80); }
  const access = await until(() => document.querySelector<HTMLSelectElement>('[role="dialog"] select[aria-label="能访问"]:not([disabled])'));
  choose(access, scope === 'all' ? '::all' : 'prd-agent');
  if (scope !== 'project') return;
  (await until(() => byText('[role="dialog"] button', '再加上工程规划')))?.click();
  (await until(() => byText('[role="dialog"] [aria-label="设计稿"] button', '看和发布')))?.click();
  byText('[role="dialog"] [aria-label="有效期"] button', '7 天')?.click();
  const name = document.querySelector<HTMLInputElement>('[role="dialog"] input[placeholder^="写给谁用"]');
  if (name) typeInto(name, 'Claude Code 部署和发设计稿');
}

async function runDemo(demo: string | null) {
  await until(() => document.querySelector('[data-agent-key-id], [aria-label$="项目操作"]'));
  if (demo === 'detail') (await until(() => document.querySelector<HTMLElement>('[data-agent-key-id="0f3d2a61"] button[aria-expanded]')))?.click();
  if (demo === 'sign') await openSign('project');
  if (demo === 'sign-all') await openSign('all');
  if (demo === 'ask') await openSign('ask');
  if (demo === 'receipt') {
    await openSign('project');
    await wait(150);
    byText('[role="dialog"] button:not([aria-pressed])', '签发')?.click();
    await until(() => document.querySelector('[aria-label="本次签发结果"]'));
  }
  if (demo === 'card-menu') {
    /* 项目菜单在 pointerdown 时打开（与真人按下一致），只发 click 打不开 */
    const trigger = await until(() => document.querySelector<HTMLElement>('[aria-label="prd-agent 项目操作"]'));
    trigger?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
    trigger?.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
    if (!(await until(() => document.querySelector('[role="menuitem"]'), 800))) trigger?.click();
    await until(() => document.querySelector('[role="menuitem"]'));
  }
  await wait(250);
}

/** 系统设置的页签读真实地址的 #hash；原型的 # 用来放画面路由，所以在渲染前把路由里的页签写回真实地址 */
function SettingsEntry() {
  const location = useLocation();
  if (location.hash && window.location.hash !== location.hash) history.replaceState(null, '', window.location.pathname + window.location.search + location.hash);
  return <CdsSettingsPage />;
}

/** 画面就绪：跑完 demo 的点击后写 data-cds-design-ready，CDS 的 entryReadySelector 等它 */
function Ready() {
  const location = useLocation(); const done = useRef('');
  useLayoutEffect(() => { document.documentElement.removeAttribute('data-cds-design-ready'); }, [location.pathname]);
  useEffect(() => {
    const key = location.pathname + location.search;
    if (done.current === key) return; done.current = key;
    const demo = new URLSearchParams(location.search).get('demo');
    void runDemo(demo).then(() => document.documentElement.setAttribute('data-cds-design-ready', demo ?? location.pathname));
  }, [location]);
  return null;
}

function HashSync() {
  const navigate = useNavigate(); const location = useLocation();
  useEffect(() => {
    const on = () => { const h = window.location.hash.slice(1); if (h.startsWith('/') && h !== location.pathname + location.search + location.hash) navigate(h); };
    window.addEventListener('hashchange', on); return () => window.removeEventListener('hashchange', on);
  }, [location, navigate]);
  return null;
}

installPreviewFixtures();
const requestedTheme = new URLSearchParams(window.location.search).get('theme');
if (requestedTheme === 'light' || requestedTheme === 'dark') {
  try { localStorage.setItem('cds_theme', requestedTheme); sessionStorage.removeItem('cds_theme'); } catch { /* 隐私模式 */ }
  document.documentElement.dataset.theme = requestedTheme; document.documentElement.style.colorScheme = requestedTheme;
}
const entry = (() => { const h = window.location.hash.slice(1); return h.startsWith('/') ? h : '/cds-settings#access-keys'; })();
const node = document.getElementById('root');
if (node) createRoot(node).render(<MemoryRouter initialEntries={[entry]}><HashSync /><Ready /><Routes>
  <Route element={<ConsoleLayout />}>
    <Route path="/cds-settings" element={<SettingsEntry />} />
    <Route path="/project-list" element={<ProjectListPage />} />
    <Route path="*" element={<Navigate to="/cds-settings#access-keys" replace />} />
  </Route>
</Routes></MemoryRouter>);
