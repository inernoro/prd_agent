// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiAnswer } from './AiAnswer';
import { AiTranscript } from './AiTranscript';

describe('统一回答区', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('只让新增短句渐显，旧段落不闪动，代码不插装饰字，回答完成立即补齐尾句', () => {
    const render = (text: string, streaming = true) =>
      act(() => root.render(<StrictMode><AiAnswer text={text} streaming={streaming} /></StrictMode>));
    const text = '**可用名额**已经核对。';
    render(text);
    const old = host.querySelector('strong .streaming-u');
    expect(old?.textContent).toBe('可用名额');
    render(text + '还');
    expect(host.textContent).not.toContain('还');
    const next = text + '还剩 24 个。\n\n`npm run dev`';
    render(next);
    act(() => vi.advanceTimersByTime(240));
    expect(host.querySelector('strong .streaming-u')).toBe(old);
    expect(host.querySelector('code')?.textContent).toBe('npm run dev');
    expect(host.querySelector('code .streaming-u, .streaming-text-caret')).toBeNull();
    render(next + '！', false);
    expect(host.textContent).toContain('npm run dev！');
    expect(host.querySelector('.streaming-u')).toBeNull();
  });

  it('表格和列表在流结束后仍然是结构化内容，回答中的标签不会执行', () => {
    act(() => root.render(<AiAnswer text={'|名称|数量|\n|---|---|\n|帽子|2|\n\n- 包\n- 水\n\n<script>unexpected()</script>'} />));
    expect(host.querySelector('.markdown-table-scroll td')?.textContent).toBe('帽子');
    expect(host.querySelectorAll('li')).toHaveLength(2);
    expect(host.querySelector('script')).toBeNull();
  });

  it('并排答复各自跟随。手动上滚后不会被拉回，滚回底部或主动追问才恢复跟随', () => {
    const observers = new Set<() => void>();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private cb: () => void) {}
      observe() { observers.add(this.cb); }
      disconnect() { observers.delete(this.cb); }
    });
    const render = (round: number) => act(() => root.render(<StrictMode>
      <AiTranscript resetKey={round}><div>一</div></AiTranscript>
      <AiTranscript resetKey={1}><div>二</div></AiTranscript>
    </StrictMode>));
    render(1);
    const [one, two] = Array.from(host.children);
    let height = 1000;
    for (const area of [one, two]) Object.defineProperties(area, {
      scrollHeight: { get: () => height }, clientHeight: { value: 320 },
    });
    const resize = () => observers.forEach(cb => cb());
    resize();
    expect(one.scrollTop).toBe(height);
    one.scrollTop = 100;
    one.dispatchEvent(new Event('scroll'));
    height += 240;
    resize();
    expect(one.scrollTop).toBe(100);
    expect(two.scrollTop).toBe(height);
    one.scrollTop = height - 328;
    one.dispatchEvent(new Event('scroll'));
    height += 120;
    resize();
    expect(one.scrollTop).toBe(height);
    one.scrollTop = 100;
    one.dispatchEvent(new Event('scroll'));
    render(2);
    expect(one.scrollTop).toBe(height);
    act(() => root.render(null));
    expect(observers.size).toBe(0);
  });
});
