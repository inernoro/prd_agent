import { forwardRef, useEffect, useRef, useState, type ComponentPropsWithoutRef } from 'react';

type Props = ComponentPropsWithoutRef<'iframe'> & {
  frameKey: string;
  publicationUrl?: string;
  pending: boolean;
};

/**
 * 仅在当前页面微替换或撤回时保留上一帧。旧页只负责显示，不能接收输入、
 * 标注消息或新版的下载指令。新页按原有的选源、沙箱规则加载一次，绘制后原位接手。
 */
export const PublishedPreviewFrame = forwardRef<HTMLIFrameElement, Props>(function PublishedPreviewFrame(
  { frameKey, publicationUrl, pending, src, srcDoc, sandbox, onLoad, ...props }, ref,
) {
  const next = { key: frameKey + ':' + (publicationUrl ?? ''), src, srcDoc, sandbox, publicationUrl };
  const [shown, setShown] = useState(next);
  const swapping = !!publicationUrl && publicationUrl !== shown.publicationUrl && !!(shown.src || shown.srcDoc);
  // 减少动态效果会给所有元素设置极短的过渡时间，旧帧撤下的瞬间新帧仍可能透明一帧。
  // 这里已有双缓冲，必须在同一次绘制里直接切换可见性。
  const frameStyle = { ...props.style, transitionProperty: 'none' };
  const paint = useRef(0);
  useEffect(() => () => cancelAnimationFrame(paint.current), []);

  // 站点切换、历史版本、首次加载等路径不能沿用旧正文。
  if (!swapping && (shown.key !== next.key || shown.src !== src || shown.srcDoc !== srcDoc || shown.sandbox !== sandbox)) {
    setShown(next);
  }
  return <>
    {swapping && <iframe key={shown.key} className={props.className} title={props.title} tabIndex={-1}
      aria-hidden="true" style={{ ...frameStyle, pointerEvents: 'none' }}
      sandbox={shown.sandbox} src={shown.src} srcDoc={shown.srcDoc} />}
    {!(swapping && pending) && <iframe key={next.key} {...props} ref={ref}
      src={src} srcDoc={srcDoc} sandbox={sandbox}
      aria-hidden={swapping || undefined} tabIndex={swapping ? -1 : props.tabIndex}
      style={swapping ? { ...frameStyle, position: 'absolute', inset: 0, opacity: 0, pointerEvents: 'none' } : frameStyle}
      onLoad={event => {
        onLoad?.(event);
        if (!swapping) return;
        const frame = event.currentTarget;
        cancelAnimationFrame(paint.current);
        paint.current = requestAnimationFrame(() => {
          paint.current = requestAnimationFrame(() => {
            if (frame.isConnected) setShown(next);
          });
        });
      }} />}
  </>;
});
