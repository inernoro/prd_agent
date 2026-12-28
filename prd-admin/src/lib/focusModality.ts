/**
 * 全局焦点来源追踪（R-11 鼠键分离）。
 *
 * 浏览器在鼠标点击打开/关闭 Radix Dialog、DropdownMenu、Popover 并触发程序化 focus()
 * 时，常误判为 :focus-visible，导致用户头像、弹窗关闭按钮 × 或弹层外框冒出突兀焦点框。
 *
 * 本追踪器仅在真实键盘导航键（Tab / 方向键 / Home / End / PageUp / PageDown / F6）按下时
 * 将 html[data-focus-modality] 置为 "keyboard"；任意指针交互立刻切回 "pointer"。
 * 配套规则见 styles/base.css。
 */

const KEYBOARD_NAV_KEYS = new Set([
  'Tab',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'F6',
]);

let installed = false;

export function setFocusModality(modality: 'pointer' | 'keyboard', doc: Document = document): void {
  if (doc.documentElement.dataset.focusModality !== modality) {
    doc.documentElement.dataset.focusModality = modality;
  }
}

export function isKeyboardFocusModality(doc: Document = document): boolean {
  return doc.documentElement.dataset.focusModality === 'keyboard';
}

export function installFocusModalityTracker(win: Window = window, doc: Document = document): () => void {
  setFocusModality('pointer', doc);
  if (installed && win === window) return () => {};

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (!KEYBOARD_NAV_KEYS.has(event.key)) return;
    setFocusModality('keyboard', doc);
  };

  const onPointer = () => {
    setFocusModality('pointer', doc);
  };

  win.addEventListener('keydown', onKeyDown, true);
  win.addEventListener('pointerdown', onPointer, true);
  win.addEventListener('mousedown', onPointer, true);
  win.addEventListener('touchstart', onPointer, { capture: true, passive: true });
  if (win === window) installed = true;

  return () => {
    win.removeEventListener('keydown', onKeyDown, true);
    win.removeEventListener('pointerdown', onPointer, true);
    win.removeEventListener('mousedown', onPointer, true);
    win.removeEventListener('touchstart', onPointer, true);
    if (win === window) installed = false;
  };
}
