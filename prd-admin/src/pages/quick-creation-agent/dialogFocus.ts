// 两个弹窗均由多个入口按需挂载，没有固定的 Dialog.Trigger。
// 选择模板后由输入区接管焦点，不能被弹窗卸载时的默认行为覆盖。
export function restorePickerFocus(event: Event, trigger?: HTMLButtonElement) {
  event.preventDefault();
  if (trigger?.isConnected && !trigger.disabled && document.activeElement === document.body) {
    trigger.focus({ preventScroll: true });
  }
}

// Radix 在 effect 中登记弹层。焦点刚移入、登记尚未完成时，
// 只接住当前弹窗尚未被处理的 Escape，沿用原来的取消条件。
export function handlePickerEscape(event: React.KeyboardEvent<HTMLDivElement>, close: () => void) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || event.repeat) return;
  if (!(event.target instanceof Element) || event.target.closest('[role="dialog"],[role="alertdialog"]') !== event.currentTarget) return;
  event.preventDefault();
  event.stopPropagation();
  close();
}
