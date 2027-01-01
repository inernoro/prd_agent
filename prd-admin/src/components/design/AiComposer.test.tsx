// @vitest-environment jsdom
import { act, createRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiComposer, type AiComposerProps, AiComposerFrame } from './AiComposer';

describe('统一 AI 输入', () => {
  let host: HTMLDivElement;
  let root: Root;
  const send = vi.fn();
  const stop = vi.fn();
  const input = () => host.querySelector('textarea')!;
  const button = () => host.querySelector<HTMLButtonElement>('.ai-submit')!;
  const props = { value: '还有哪些限制', onChange: vi.fn(), placeholder: '继续问', onSubmit: send };
  const render = (overrides: Partial<AiComposerProps> = {}) => {
    act(() => root.render(<AiComposer {...props} {...overrides} />));
  };
  const key = (options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options });
    act(() => { input().dispatchEvent(event); });
    return event.defaultPrevented;
  };
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.resetAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('长稿末尾输入让操作区留在视野内，清空、读前文或切换焦点不会拉动页面', () => {
    let report: () => void = () => { throw new Error('缺少高度观察'); };
    const cleanup = vi.fn();
    vi.stubGlobal('CSS', { supports: () => true });
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { report = cb; }
      observe() {}
      disconnect = cleanup;
    });
    render({ manuscript: true });
    const text = input();
    const frame = host.querySelector<HTMLElement>('.ai-composer')!;
    const reveal = vi.fn();
    frame.scrollIntoView = reveal;
    let height = 92;
    Object.defineProperty(text, 'clientHeight', { get: () => height });
    report();
    text.focus();
    text.setSelectionRange(text.value.length, text.value.length);
    height = 260;
    report();
    expect(reveal).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    report();
    height = 92;
    report();
    text.setSelectionRange(0, 0);
    height = 168;
    report();
    text.blur();
    text.setSelectionRange(text.value.length, text.value.length);
    height = 260;
    report();
    expect(reveal).toHaveBeenCalledTimes(1);
    render();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('浏览器不支持内容自适应高度时，长稿仍由稿件样式限制最大高度', () => {
    vi.stubGlobal('CSS', { supports: () => false });
    render({ manuscript: true });
    Object.defineProperty(input(), 'scrollHeight', { value: 260 });
    render({ manuscript: true, value: '一段需要校对的长稿' });
    expect(input().style.height).toBe('260px');
    render({ value: '一段需要校对的长稿' });
    expect(input().style.height).toBe('116px');
  });

  it('教程直接指向文本框和操作按钮，变为停止时不丢失目标', () => {
    const tour = { inputTourId: 'prompt', submitTourId: 'submit' };
    render({ tour });
    expect(host.querySelector('[data-tour-id="prompt"]')).toBe(input());
    const target = host.querySelector('[data-tour-id="submit"]');
    expect(target).toBe(button());
    render({ tour, busy: true, onStop: stop });
    expect(host.querySelector('[data-tour-id="submit"]')).toBe(target);
    expect(target?.getAttribute('aria-label')).toBe('停止回答');
  });

  it('原位改变发送、停止和等待确认状态，手动停止不受空草稿限制', () => {
    render();
    const field = input();
    const submit = button();
    field.focus();
    act(() => submit.click());
    expect(send).toHaveBeenCalledOnce();
    render({ busy: true, disabled: true, onStop: stop, value: '' });
    expect(button()).toBe(submit);
    expect(input()).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(submit.getAttribute('aria-label')).toBe('停止回答');
    expect(submit.disabled).toBe(false);
    key();
    expect(stop).not.toHaveBeenCalled();
    act(() => submit.click());
    expect(stop).toHaveBeenCalledOnce();
    render({ busy: true, onStop: stop, stopPending: true });
    expect(submit.disabled).toBe(true);
    act(() => submit.click());
    expect(stop).toHaveBeenCalledOnce();
    render({ busy: true, busyLabel: '正在提交' });
    expect(button()).toBe(submit);
    expect(submit.getAttribute('aria-label')).toBe('正在提交');
    expect(submit.disabled).toBe(true);
    render({ value: '草稿' });
    expect(button()).toBe(submit);
    expect(submit.getAttribute('aria-label')).toBe('发送');
    expect(send).toHaveBeenCalledOnce();
  });

  it('中文选词、组合键、按住回车和点击两次都不会多发', () => {
    vi.useFakeTimers();
    render();
    act(() => { input().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    key();
    act(() => { input().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
    key();
    vi.advanceTimersByTime(85);
    key({ isComposing: true });
    key({ keyCode: 229 });
    key({ shiftKey: true });
    key({ altKey: true });
    key({ repeat: true });
    expect(send).not.toHaveBeenCalled();
    expect(key()).toBe(true);
    act(() => { button().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })); });
    expect(send).toHaveBeenCalledOnce();
  });

  it('手机软键盘回车换行，独立点击发送，外接键盘可用快捷键', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(pointer: coarse)' }));
    render();
    expect(key()).toBe(false);
    expect(send).not.toHaveBeenCalled();
    act(() => button().click());
    expect(send).toHaveBeenCalledOnce();
    key({ metaKey: true });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('无文字时允许已选技能或附件单独发送，操作按钮不会被工具选择触发', () => {
    function Example() {
      const [chosen, setChosen] = useState(false);
      return <AiComposer {...props} value="" disabled={!chosen}
        leading={<button type="button" onClick={() => setChosen(true)}>选技能</button>}
        context={chosen && <span>@monthly-report</span>} />;
    }
    act(() => root.render(<Example />));
    expect(button().disabled).toBe(true);
    act(() => host.querySelector('button')!.click());
    expect(host.textContent).toContain('@monthly-report');
    expect(send).not.toHaveBeenCalled();
    expect(button().disabled).toBe(false);
    key();
    expect(send).toHaveBeenCalledOnce();
  });

  it('菜单先消费回车，但不能越过禁止编辑或忙碌状态', () => {
    const menu = vi.fn();
    render({ disabled: true, onEnter: menu });
    key();
    expect(menu).toHaveBeenCalledWith(false);
    render({ blocked: true, onEnter: menu });
    key();
    render({ busy: true, onEnter: menu });
    key();
    expect(menu).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it('长稿保留普通回车，明确点击或约定的 Ctrl / ⌘ + Enter 才执行', () => {
    render({ manuscript: true, submitOnModifier: true });
    expect(key()).toBe(false);
    expect(key({ ctrlKey: true })).toBe(true);
    expect(key({ metaKey: true })).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    render({ manuscript: true, multilineOnly: true });
    expect(key({ ctrlKey: true })).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    act(() => button().click());
    expect(send).toHaveBeenCalledTimes(3);
    render({ hideSend: true });
    key();
    expect(button()).toBeNull();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('外部定位、选区、粘贴和业务键盘处理不会丢失', () => {
    const ref = createRef<HTMLTextAreaElement>();
    const paste = vi.fn();
    render({ inputRef: ref, textareaProps: { onPaste: paste, onKeyDown: e => e.preventDefault() } });
    expect(ref.current).toBe(input());
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), '解释 @月报');
      input().setSelectionRange(4, 4);
      input().dispatchEvent(new Event('input', { bubbles: true }));
      input().dispatchEvent(new Event('paste', { bubbles: true }));
    });
    expect(props.onChange).toHaveBeenCalledWith('解释 @月报', 4);
    expect(paste).toHaveBeenCalledOnce();
    key();
    expect(send).not.toHaveBeenCalled();
  });

  it('表单按钮只提交一次，富文本使用相同的点击区和停止规则', () => {
    const form = vi.fn();
    const show = (busy = false) => act(() => root.render(
      <form onSubmit={e => { e.preventDefault(); form(); }}>
        <AiComposerFrame onSubmit={send} busy={busy} onStop={stop} submitProps={{ type: 'submit' }}>
          <div contentEditable role="textbox" />
        </AiComposerFrame>
      </form>));
    show();
    act(() => button().click());
    expect(form).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    show(true);
    act(() => button().click());
    expect(form).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });
});
