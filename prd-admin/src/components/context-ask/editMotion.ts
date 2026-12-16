/** 只用选中时保存的真实位置。选区失效、被对话遮住或不可见时就在原句上演示替换。 */
export type EditTarget = () => DOMRect | null;

export async function showEditLocation(area: HTMLElement | null, locate?: EditTarget) {
  if (!area?.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const change = area.querySelector('ins') ?? area.querySelector('del');
  if (!change) return;
  try {
    const review = area.closest<HTMLElement>('.micro-review');
    if (review) {
      const rect = change.getBoundingClientRect(), view = review.getBoundingClientRect();
      if (rect.top < view.top || rect.bottom > view.bottom) review.scrollTop += rect.top - view.top - 12;
    }
    const from = change.getBoundingClientRect();
    const target = locate?.();
    const card = area.closest('.context-ask-input')?.getBoundingClientRect();
    if (target && card && target.width && target.height && target.right <= card.left && target.left >= 0
      && target.top >= 0 && target.bottom <= window.innerHeight) {
      const chip = document.createElement('span');
      chip.className = 'micro-flight';
      chip.textContent = (change.textContent ?? '').slice(0, 48);
      document.body.appendChild(chip);
      try {
        const x = Math.min(from.left, window.innerWidth - chip.offsetWidth - 8);
        const y = from.top;
        const dx = Math.max(4, target.left + (target.width - chip.offsetWidth) / 2) - x;
        const dy = target.top + (target.height - chip.offsetHeight) / 2 - y;
        chip.style.left = x + 'px';
        chip.style.top = y + 'px';
        await chip.animate([{ transform: 'translate(0,0)' },
          { transform: 'translate(' + dx + 'px,' + dy + 'px)', offset: .82 },
          { transform: 'translate(' + dx + 'px,' + dy + 'px)', opacity: .65 }],
        { duration: 540, easing: 'cubic-bezier(.22,.7,.2,1)' }).finished;
      } finally { chip.remove(); }
      return;
    }
    await Promise.all(Array.from(area.querySelectorAll('del,ins'), el => el.animate(
      el.tagName === 'DEL' ? [{ opacity: 1 }, { opacity: .15 }] :
        [{ boxShadow: '0 0 0 3px var(--semantic-success-border)' }, { boxShadow: '0 0 0 0 transparent' }],
      { duration: 380, easing: 'ease-out' }).finished));
  } catch {
    // 动画被系统取消时仍由版本校验决定写入结果。
  }
}
