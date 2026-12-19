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
describe('GlassCard 内容靠底色分组，浮层和状态提示保留边框', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  const styleOf = (selector: string) => host.querySelector<HTMLElement>(selector)!.style;

  it('页面里的一段内容没有底、没有边、没有左右留白，里面的小块只留浅底', () => {
    act(() => root.render(<GlassCard className="outer"><GlassCard className="inner" variant="subtle">内容</GlassCard></GlassCard>));
    expect(styleOf('.outer').background).toBe('');
    expect(styleOf('.outer').border).toContain('transparent');
    expect(host.querySelector('.outer')!.className).not.toMatch(/(^| )p-/);
    expect(styleOf('.inner').border).toContain('transparent');
    expect(styleOf('.inner').boxShadow).toBe('none');
    expect(styleOf('.inner').background).toBe('var(--nested-block-bg)');
  });

  it('知识库同款交互卡、点击卡和可拖卡共用无描边样式，保留键盘焦点', () => {
    act(() => root.render(<>
      <GlassCard className="kb-store-card" interactive>知识库</GlassCard>
      <GlassCard className="click" onClick={() => {}}>卡</GlassCard>
      <GlassCard className="drag" draggable>拖动</GlassCard>
    </>));
    for (const selector of ['.kb-store-card', '.click', '.drag']) {
      const card = host.querySelector<HTMLElement>(selector)!;
      expect(card.classList.contains('surface-interactive')).toBe(true);
      expect(card.classList.contains('glass-blur-pseudo')).toBe(false);
      expect(card.style.border).toBe('');
      expect(card.style.boxShadow).toBe('');
    }
    const kb = host.querySelector<HTMLElement>('.kb-store-card')!;
    expect(kb.tabIndex).toBe(0);
    expect(kb.classList.contains('no-focus-ring')).toBe(false);
  });

  it('浮层和固定暗色画布保留独立表面，内容卡允许显式标记选中', () => {
    act(() => root.render(<>
      <GlassCard className="float" floating>弹窗</GlassCard>
      <GlassCard className="canvas" tone="dark" interactive>画布</GlassCard>
      <GlassCard className="selected" interactive style={{ border: '1px solid red' }}>选中</GlassCard>
    </>));
    for (const selector of ['.float', '.canvas']) {
      expect(host.querySelector(selector)!.getAttribute('style')).toContain('var(--glass-border');
      expect(host.querySelector(selector)!.getAttribute('style')).toContain('var(--glass-bg-start');
    }
    expect(styleOf('.selected').border).toContain('red');
  });

  it('调用方自己传的边框仍然生效：报错、选中这类边框是信息，不是装饰', () => {
    act(() => root.render(<GlassCard><GlassCard className="inner" style={{ border: '1px solid red' }}>内容</GlassCard></GlassCard>));
    expect(host.querySelector<HTMLElement>('.inner')!.style.border).toContain('red');
  });
});
