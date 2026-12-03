// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GlassCard } from '../GlassCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * 「圈圈套圈圈」（用户 2026-12-03）：卡片里再放卡片，两圈同心描边加两层投影。
 * 只在共用组件里收一次，几百处嵌套才会一起变；哪天有人把描边加回来，这里会红。
 */
describe('嵌套的 GlassCard 只留一块浅底', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it('外层有边，里层没有边也没有投影', () => {
    act(() => root.render(<GlassCard className="outer"><GlassCard className="inner" glow variant="gold">内容</GlassCard></GlassCard>));
    const outer = host.querySelector<HTMLElement>('.outer')!;
    const inner = host.querySelector<HTMLElement>('.inner')!;
    expect(outer.getAttribute('style')).toContain('var(--glass-border');
    expect(inner.style.border).toContain('transparent');
    expect(inner.style.boxShadow).toBe('none');
    expect(inner.style.background).toBe('var(--nested-block-bg)');
  });

  it('调用方自己传的边框仍然生效：报错、选中这类边框是信息，不是装饰', () => {
    act(() => root.render(<GlassCard><GlassCard className="inner" style={{ border: '1px solid red' }}>内容</GlassCard></GlassCard>));
    expect(host.querySelector<HTMLElement>('.inner')!.style.border).toContain('red');
  });
});
