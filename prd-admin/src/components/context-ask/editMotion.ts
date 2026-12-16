/** 只使用选中时保存、提交时复核的真实位置。无法定位时，原句内仍然有完整对照。 */
export type EditTarget = () => DOMRect | null;

export function showEditLocation(area: HTMLElement | null, locate?: EditTarget) {
  if (!area) return;
  const source = area.querySelector<HTMLElement>('.micro-change');
  if (!source) return;
  let cleanup: (() => void) | undefined;
  try {
    const review = area.closest<HTMLElement>('.micro-review');
    if (review) {
      const rect = source.getBoundingClientRect(), view = review.getBoundingClientRect();
      if (rect.top < view.top || rect.top > view.bottom - 28) review.scrollTop += rect.top - view.top - 12;
    }
    if (!locate || !area.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const target = locate();
    const card = area.closest('.context-ask-input')?.getBoundingClientRect();
    if (!target || !card || !target.width || !target.height || target.right > card.left || target.left < 0
      || target.top < 0 || target.bottom > window.innerHeight) return;

    // 同一组前后值落到选区旁边，不遮住选中的句子。长改稿与多处变动只在原句演示，避免截断或指错。
    if (area.querySelectorAll('.micro-change').length !== 1) return;
    const from = source.getBoundingClientRect();
    if (from.height > 44 || from.width <= 0 || from.width > 280) return;
    const flight = document.createElement('div');
    flight.setAttribute('aria-hidden', 'true');
    flight.className = 'micro-flight';
    flight.appendChild(source.cloneNode(true));
    const anchor = document.createElement('div');
    anchor.className = 'micro-anchor';
    anchor.setAttribute('aria-hidden', 'true');
    Object.assign(anchor.style, {
      left: target.left + 'px', top: target.top + 'px', width: target.width + 'px', height: target.height + 'px',
    });
    document.body.append(anchor, flight);
    const timeout = window.setTimeout(() => clear(), 9000);
    const clear = () => {
      window.clearTimeout(timeout);
      flight.remove(); anchor.remove();
      window.removeEventListener('scroll', clear, true);
      window.removeEventListener('resize', clear);
    };
    cleanup = clear;
    const width = flight.offsetWidth, height = flight.offsetHeight;
    const beside = target.right + width + 20 < card.left;
    const x = beside ? target.right + 10 : Math.max(8, Math.min(card.left - width - 8, target.left + (target.width - width) / 2));
    const y = beside ? target.top + (target.height - height) / 2 : target.top > height + 8 ? target.top - height - 6 : target.bottom + 6;
    if (width > card.left - 16 || y < 0 || y + height > window.innerHeight || height > 66) { clear(); return; }
    flight.style.left = x + 'px';
    flight.style.top = y + 'px';
    const dx = from.left + (from.width - width) / 2 - x;
    const dy = from.top + (from.height - height) / 2 - y;
    window.addEventListener('scroll', clear, true);
    window.addEventListener('resize', clear);
    // 与提交并行，只有保存响应能触发「已替换」。页面移动时立即收走定位。
    const landing = flight.animate([
      { transform: `translate(${dx}px,${dy}px) scale(.82)` },
      { transform: 'translate(0,0)' },
    ], { duration: 500, easing: 'cubic-bezier(.25,.7,.25,1)' });
    void landing.finished.catch(clear);
    // 旧版实际可见的时间受网络影响。等服务器确认，再为正文换帧留出观察时间。
    const complete = () => {
      if (!flight.isConnected) return;
      const options = { delay: 1400, duration: 240 };
      const fade = [{ opacity: 1 }, { opacity: 0 }];
      try {
        anchor.animate(fade, options);
        void flight.animate(fade, options).finished.then(clear, clear);
      } catch { clear(); }
    };
    return { clear, complete };
  } catch {
    // 动画被系统取消也不影响版本校验和写入。
    cleanup?.();
  }
}
