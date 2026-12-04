import { useEffect, useState, type RefObject } from 'react';

/**
 * 手机键盘盖住这一块多高。键盘弹出时页面高度不变，只有能看到的那一段变矮，
 * 输入框下面的「提问」会被压在键盘后面，所以自己量出来让开。
 */
export function useKeyboardInset(area: RefObject<HTMLElement>, on: boolean): number {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const view = window.visualViewport;
    if (!on || !view) return;
    const read = () => {
      const typing = document.activeElement, box = area.current;
      /* 让开以后这一块会变矮，底边按父级量，免得越量越小 */
      const bottom = box?.parentElement?.getBoundingClientRect().bottom;
      const covered = box && bottom !== undefined && typing instanceof HTMLElement && box.contains(typing) && typing.matches('input, textarea') ? Math.round(bottom - view.offsetTop - view.height) : 0;
      setInset(covered > 80 ? covered : 0);
    };
    view.addEventListener('resize', read);
    view.addEventListener('scroll', read);
    document.addEventListener('focusin', read);
    document.addEventListener('focusout', read);
    return () => { view.removeEventListener('resize', read); view.removeEventListener('scroll', read); document.removeEventListener('focusin', read); document.removeEventListener('focusout', read); setInset(0); };
  }, [area, on]);
  /* 变矮以后，正在写的那一行可能滚到外面去了。提问框连着它下面的「提问」一起滚进来 */
  useEffect(() => { const at = document.activeElement; if (inset) (at?.closest('.emw-compose') ?? at)?.scrollIntoView({ block: 'nearest' }); }, [inset]);
  return inset;
}
