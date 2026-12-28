import { useEffect, useState, type RefObject } from 'react';

function revealInput(box: HTMLElement | null) {
  const at = document.activeElement;
  if (at?.matches('input, textarea') && box?.contains(at)) (at.closest('.emw-compose') ?? at).scrollIntoView({ block: 'nearest' });
}

/**
 * 手机键盘盖住这一块多高。键盘弹出时页面高度不变，只有能看到的那一段变矮，
 * 输入框下面的「提问」会被压在键盘后面，所以自己量出来让开。
 */
export function useKeyboardInset(area: RefObject<HTMLElement>, on: boolean): number {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const view = window.visualViewport, box = area.current, parent = box?.parentElement;
    if (!on || !view || !box || !parent) return;
    const read = () => {
      const typing = document.activeElement;
      /* 让开以后这一块会变矮，底边按父级量，免得越量越小 */
      const bottom = parent.getBoundingClientRect().bottom;
      const covered = typing?.matches('input, textarea') && box.contains(typing) ? Math.round(bottom - view.offsetTop - view.height) : 0;
      setInset(covered > 80 ? covered : 0);
    };
    /* 外壳也变矮时重算遮挡，不能重复扣高。仅键盘覆盖时，等工作台实际缩小后再把发送键滚进来。 */
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
      if (entries.some(entry => entry.target === parent)) read();
      revealInput(box);
    });
    observer?.observe(parent);
    observer?.observe(box);
    view.addEventListener('resize', read);
    view.addEventListener('scroll', read);
    document.addEventListener('focusin', read);
    document.addEventListener('focusout', read);
    return () => {
      observer?.disconnect();
      view.removeEventListener('resize', read);
      view.removeEventListener('scroll', read);
      document.removeEventListener('focusin', read);
      document.removeEventListener('focusout', read);
      setInset(0);
    };
  }, [area, on]);
  /* 变矮以后，正在写的那一行可能滚到外面去了。提问框连着它下面的「提问」一起滚进来 */
  useEffect(() => { if (on) revealInput(area.current); }, [area, on, inset]);
  return inset;
}
