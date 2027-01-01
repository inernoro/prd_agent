import { useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * 跟随实际排版后的高度（包括合并显示的短句、图片和表格）。用户向上翻阅时不抢位置。
 * 传入会话 / 本人发送的轮次作 resetKey，不能用逐包变化的全文。
 */
export function useFollowAnswer(viewport: RefObject<HTMLElement>, resetKey: string | number | undefined) {
  const last = useRef<{ node: HTMLElement; key: typeof resetKey; disconnect: () => void }>();
  useLayoutEffect(() => {
    const node = viewport.current;
    if (last.current?.node === node && last.current.key === resetKey) return;
    last.current?.disconnect();
    last.current = undefined;
    if (!node) return;
    let following = true;
    const scroll = () => {
      if (following) node.scrollTop = node.scrollHeight;
    };
    const track = () => { following = node.scrollHeight - node.clientHeight - node.scrollTop <= 32; };
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scroll);
    const watch = () => {
      sizes?.disconnect();
      sizes?.observe(node);
      for (const child of node.children) sizes?.observe(child);
      scroll();
    };
    const changes = new MutationObserver(watch);
    changes.observe(node, { childList: true, subtree: !sizes, characterData: !sizes });
    node.addEventListener('scroll', track, { passive: true });
    watch();
    last.current = { node, key: resetKey, disconnect: () => {
      changes.disconnect();
      sizes?.disconnect();
      node.removeEventListener('scroll', track);
    } };
  });
  useLayoutEffect(() => () => {
    last.current?.disconnect();
    last.current = undefined;
  }, []);
}
