// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PublishedPreviewFrame } from './PublishedPreviewFrame';
import { withAnnotationRuntime } from './useHostedAnnotations';

vi.mock('@/services/real/webPages', () => ({ buildApiUrl: (url: string) => url }));
const host = document.createElement('div');
const ref = createRef<HTMLIFrameElement>();
let root: ReturnType<typeof createRoot>;
let queue: FrameRequestCallback[];

beforeEach(() => {
  queue = [];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => queue.push(f));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
function show(publicationUrl?: string, srcDoc?: string, site = 'a') {
  act(() => root.render(<PublishedPreviewFrame ref={ref} key={site} frameKey={srcDoc ? 'inline' : 'direct'}
    pending={!srcDoc} srcDoc={srcDoc} sandbox="allow-scripts" publicationUrl={publicationUrl} />));
}
function paint() {
  act(() => { for (const fn of queue.splice(0)) fn(0); });
}
const frames = () => Array.from(host.querySelectorAll('iframe'));

it('加载期间保留正文，发布和撤回均在新版绘制后切换一次，原页面不能再交互', () => {
  show(undefined, '37');
  for (const [version, text] of [['v2', '55'], ['v3', '37']]) {
    const before = ref.current!;
    expect(before.style.colorScheme).toBe('light dark');
    show(version);
    expect(frames()).toEqual([before]);
    expect(ref.current).toBeNull();
    expect(before.style.pointerEvents).toBe('none');
    expect(before.getAttribute('sandbox')).toBe('allow-scripts');
    show(version, text);
    const next = ref.current!;
    expect(next).not.toBe(before);
    expect(frames()).toEqual([before, next]);
    expect(before.style.colorScheme).toBe('light dark');
    expect(next.style.colorScheme).toBe('light dark');
    expect(next.style.opacity).toBe('0');
    expect(next.style.transitionProperty).toBe('none');
    next.dispatchEvent(new Event('load'));
    paint();
    expect(before.isConnected).toBe(true);
    paint();
    expect(frames()).toEqual([next]);
    expect(next.getAttribute('srcdoc')).toBe(text);
    expect(next.style.opacity).toBe('');
    expect(next.style.colorScheme).toBe('light dark');
    expect(next.style.transitionProperty).toBe('none');
    expect(ref.current).toBe(next);
  }
});

it('换页或跳过中间的版本时，过期加载回调不能覆盖新页面', () => {
  show(undefined, '正文');
  show('v2', '旧改稿');
  ref.current!.dispatchEvent(new Event('load'));
  show('v3');
  paint(); paint();
  expect(frames()[0].getAttribute('srcdoc')).toBe('正文');
  show(undefined, undefined, 'b');
  expect(frames()).toHaveLength(1);
  expect(frames()[0].hasAttribute('srcdoc')).toBe(false);
});

it('只把有效的滚动位置带到新文档，受限制的文档沿用原预览策略', () => {
  expect(withAnnotationRuntime('<p>55</p>', 532.6)).toContain('data-reading-top="533"');
  expect(withAnnotationRuntime('<p>55</p>', Infinity)).not.toContain('data-reading-top');
  const limited = '<main data-map-artifact-mode="declarative-only">37</main>';
  expect(withAnnotationRuntime(limited, 120)).toBe(limited);
});
