// 两个弹窗均由多个入口按需挂载，没有固定的 Dialog.Trigger。
// 选择模板后由输入区接管焦点，不能被弹窗卸载时的默认行为覆盖。
export function restorePickerFocus(event: Event, trigger?: HTMLButtonElement) {
  event.preventDefault();
  if (trigger?.isConnected && !trigger.disabled && document.activeElement === document.body) {
    trigger.focus({ preventScroll: true });
  }
}
