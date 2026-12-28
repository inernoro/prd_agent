// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { installFocusModalityTracker, isKeyboardFocusModality } from './focusModality';

describe('focusModality 全局鼠键分离', () => {
  it('默认处于 pointer 态，仅导航键切到 keyboard，普通打字与点击切回 pointer', () => {
    const cleanup = installFocusModalityTracker(window, document);
    try {
      expect(document.documentElement.dataset.focusModality).toBe('pointer');
      expect(isKeyboardFocusModality(document)).toBe(false);

      // 普通打字或 Esc 不应激活键盘焦点环
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(isKeyboardFocusModality(document)).toBe(false);

      // 真实按 Tab 立刻切入 keyboard 态
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      expect(document.documentElement.dataset.focusModality).toBe('keyboard');
      expect(isKeyboardFocusModality(document)).toBe(true);

      // 任意鼠标点击立刻恢复 pointer 态
      window.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      expect(document.documentElement.dataset.focusModality).toBe('pointer');
      expect(isKeyboardFocusModality(document)).toBe(false);
    } finally {
      cleanup();
    }
  });
});
