// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ok, fail } from '@/types/api';
import { ProjectLessonLinks } from '../ProjectLessonLinks';
import ProjectLessonPage from '../ProjectLessonPage';
import { getProjectLessons, readProgress, saveProgress } from '@/services/real/projectLessons';

const lesson = { id: 'work', title: '实训课', version: 'test:v1', entryUrl: 'https://lesson.example.org/lesson.html' };
const state = vi.hoisted(() => ({ user: { userId: 'student', displayName: '学习者甲' }, authSessionEpoch: 12 }));
vi.mock('@/services/real/projectLessons', () => ({ getProjectLessons: vi.fn(), readProgress: vi.fn(), saveProgress: vi.fn() }));
vi.mock('@/stores/authStore', () => ({
  useAuthStore: Object.assign((select: (s: typeof state) => unknown) => select(state), { getState: () => state }),
}));
vi.mock('@/components/design/PageHeader', () => ({
  PageHeader: ({ meta }: { meta: ReactNode }) => <header>{meta}</header>,
}));
vi.mock('@/components/design/Button', () => ({ Button: 'button' }));
vi.mock('@/components/ui/VideoLoader', () => ({ MapSpinner: () => null }));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(getProjectLessons).mockReset().mockResolvedValue(ok({ items: [lesson] }));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.clearAllMocks();
  host.remove();
  vi.unstubAllGlobals();
});

const mount = (path = '/learn/work') => act(async () => root.render(
  <MemoryRouter initialEntries={[path]}>
    <Routes><Route path="/learn/:lessonId" element={<ProjectLessonPage />} /></Routes>
  </MemoryRouter>));

function requestProgress(source: Window | null, version = lesson.version) {
  return act(async () => {
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'map:lesson:request', id: crypto.randomUUID(), version, op: 'load' },
      origin: new URL(lesson.entryUrl).origin, source,
    }));
  });
}

it('使用服务器的课件地址，不接受链接中的替代地址或账号', async () => {
  await mount('/learn/work?url=https://example.org&userId=someone');
  const frame = host.querySelector('iframe')!;
  expect(frame.src).toBe(lesson.entryUrl + '?map=1');
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
  expect(frame.getAttribute('referrerpolicy')).toBe('origin');
  expect(host.textContent).toContain('学习者甲');
});

it('等待预览唤醒时不重复加载或误报失败，原窗口迟到的进度请求仍会生效', async () => {
  vi.useFakeTimers();
  vi.mocked(readProgress).mockResolvedValueOnce(ok({ revision: '1'.repeat(32), history: [], allowImport: false }));
  await mount();
  const frame = host.querySelector('iframe')!;
  expect(frame.hasAttribute('inert')).toBe(true);
  expect(frame.getAttribute('aria-hidden')).toBe('true');
  expect(frame.tabIndex).toBe(-1);
  expect(frame.hidden).toBe(false);
  act(() => vi.advanceTimersByTime(1999));
  expect(host.textContent).toContain('正在打开互动课');
  act(() => vi.advanceTimersByTime(1));
  expect(host.textContent).toContain('正在等待课程响应');
  act(() => vi.advanceTimersByTime(13999));
  expect(host.querySelector('button')).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(host.textContent).toContain('还没收到课程回应');
  expect(host.textContent).toContain('联系课程作者确认课件已发布');
  expect(host.textContent).toContain('重新打开课程');
  expect(host.textContent).not.toMatch(/未连接|404|控制台|分支/);
  act(() => vi.advanceTimersByTime(60_000));
  expect(host.querySelector('iframe')).toBe(frame);
  expect(frame.hasAttribute('inert')).toBe(true);
  expect(getProjectLessons).toHaveBeenCalledOnce();
  expect(readProgress).not.toHaveBeenCalled();
  await requestProgress(frame.contentWindow);
  expect(readProgress).toHaveBeenCalledTimes(1);
  expect(saveProgress).not.toHaveBeenCalled();
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(host.querySelector('iframe')).toBe(frame);
  expect(frame.hasAttribute('inert')).toBe(false);
  expect(frame.hasAttribute('aria-hidden')).toBe(false);
  expect(frame.hasAttribute('tabindex')).toBe(false);
});

it('外站加载完成或版本错误都不能打开画面，手动重试后只接受新窗口的进度请求', async () => {
  vi.useFakeTimers();
  vi.mocked(readProgress).mockResolvedValueOnce(ok({ revision: '1'.repeat(32), history: [], allowImport: false }));
  await mount();
  const first = host.querySelector('iframe')!;
  const oldWindow = first.contentWindow;
  first.dispatchEvent(new Event('load'));
  await requestProgress(oldWindow, 'old');
  act(() => vi.advanceTimersByTime(16000));
  expect(first.hasAttribute('inert')).toBe(true);
  await act(async () => host.querySelector('button')!.click());
  const next = host.querySelector('iframe')!;
  expect(next).not.toBe(first);
  expect(next.src).toBe(lesson.entryUrl + '?map=1');
  expect(next.hasAttribute('inert')).toBe(true);
  await requestProgress(oldWindow);
  expect(host.textContent).toContain('正在打开互动课');
  expect(readProgress).not.toHaveBeenCalled();
  await requestProgress(next.contentWindow);
  act(() => vi.advanceTimersByTime(16000));
  expect(next.hasAttribute('inert')).toBe(false);
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(readProgress).toHaveBeenCalledOnce();
  expect(saveProgress).not.toHaveBeenCalled();
});

it('未开放的项目没有可写入的页面', async () => {
  await mount('/learn/private');
  expect(host.textContent).toContain('课程未开放');
  expect(host.querySelector('iframe')).toBeNull();
});

it('目录读取失败可重试，失败时不落到访客记录', async () => {
  vi.mocked(getProjectLessons).mockResolvedValueOnce(fail('UNKNOWN', 'internal'));
  await mount();
  expect(host.textContent).not.toContain('internal');
  expect(host.querySelector('iframe')).toBeNull();
  await act(async () => host.querySelector('button')!.click());
  expect(host.querySelector('iframe')?.src).toBe(lesson.entryUrl + '?map=1');
});

it('其他项目不出现本课入口，当前提交预览地址一致才显示', async () => {
  await act(async () => root.render(<MemoryRouter><ProjectLessonLinks preview="https://other.example.org" /></MemoryRouter>));
  expect(host.querySelector('a')).toBeNull();
  await act(async () => root.render(<MemoryRouter><ProjectLessonLinks preview={lesson.entryUrl} /></MemoryRouter>));
  expect(host.querySelector('a')?.getAttribute('href')).toBe('/learn/work');
});
