import { memo, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  resolveBoardFrameSrcDoc,
  type DesignBoardFrame,
  type DesignBoardFramePreviewMeta,
} from '../../../../src/shared/design-board';

/**
 * 真实 HTML 微缩预览缩略图（供「全部稿件」全景卡与「演示底部放映滚轮小地图」共用）。
 * - 未进入视口或无 HTML 正文时渲染高对比主题色骨架兜底，绝不退化成纯白空框；
 * - 进入视口附近后通过 IntersectionObserver + ResizeObserver 按容器真实像素等比缩放挂载只读沙箱 iframe，
 *   让 30–70 屏多纸张草稿既 100% 呈现真实界面画面，又保持流畅低内存占用。
 */
export const BoardFrameThumb = memo(function BoardFrameThumb({
  frame,
  meta,
  variant,
  fallbackTitle,
}: {
  frame: DesignBoardFrame;
  meta: DesignBoardFramePreviewMeta;
  variant: 'card' | 'reel';
  fallbackTitle?: string;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const hasRenderableSource = Boolean(frame.html || frame.template) && !frame.htmlOmitted;
  const [inView, setInView] = useState(() => typeof IntersectionObserver === 'undefined');
  const [boxWidth, setBoxWidth] = useState(0);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    setLoaded(false);
  }, [frame.id, frame.html, frame.template]);

  useEffect(() => {
    const el = hostRef.current;
    if (!el || !hasRenderableSource) return undefined;

    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0) {
        setBoxWidth(prev => (Math.abs(prev - rect.width) > 0.5 ? rect.width : prev));
      }
    };
    measure();

    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      ro.observe(el);
    }

    if (typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return () => ro?.disconnect();
    }

    const scrollRoot = variant === 'reel' ? el.closest<HTMLElement>('.db-present-reel-track') : null;
    const margin = variant === 'reel' ? '20% 60% 20% 60%' : '25% 25% 25% 25%';
    let idleTimer: number | null = null;
    const io = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          io.disconnect();
          if (variant === 'reel') {
            // 在轨道外 60% 视口宽处提前触发预加载，并轻微延后 120ms 错开滑行动画主线程高峰
            idleTimer = window.setTimeout(() => setInView(true), 120);
          } else {
            setInView(true);
          }
        }
      },
      { root: scrollRoot, rootMargin: margin },
    );
    io.observe(el);

    return () => {
      if (idleTimer !== null) window.clearTimeout(idleTimer);
      io.disconnect();
      ro?.disconnect();
    };
  }, [hasRenderableSource, variant]);

  const srcDoc = useMemo(() => {
    if (!hasRenderableSource || !inView) return '';
    return resolveBoardFrameSrcDoc(frame);
  }, [hasRenderableSource, inView, frame.id, frame.html, frame.template, frame.code, frame.title, frame.file, frame.width, frame.height]);

  const frameW = Math.max(120, frame.width || 1280);
  const frameH = Math.max(120, frame.height || 800);
  const scale = boxWidth > 0 ? Number((boxWidth / frameW).toFixed(4)) : 0;
  const showIframe = Boolean(srcDoc && scale > 0);

  const bg = meta.bg || (meta.dark ? '#14161c' : '#f5f2ec');
  const surface = meta.surface || (meta.dark ? '#1e212b' : '#ffffff');
  const accent = meta.accent || (meta.dark ? '#fb923c' : '#e05d26');
  const ink = meta.ink || (meta.dark ? '#f4f4f5' : '#292524');

  const iframeVars = {
    '--db-thumb-fw': String(frameW),
    '--db-thumb-fh': String(frameH),
    '--db-thumb-scale': String(scale),
  } as CSSProperties;

  return (
    <div
      ref={hostRef}
      className={`db-live-thumb db-live-thumb--${variant}`}
      data-thumb-live={showIframe ? 'true' : undefined}
      data-thumb-loaded={loaded ? 'true' : undefined}
      style={{ background: bg }}
    >
      {/* 兜底骨架：加载完成前或无 HTML 时保持清晰真实配色轮廓，绝不白屏 */}
      <div className="db-live-thumb-fallback" aria-hidden="true">
        {variant === 'reel' ? (
          <>
            <i className="db-present-reel-thumb-bar" style={{ background: accent }} />
            <span className="db-present-reel-thumb-card" style={{ background: surface }} />
          </>
        ) : (
          <>
            <div className="db-all-mini-chrome" style={{ background: surface }}>
              <span className="db-all-mini-dot" style={{ background: accent }} />
              <span className="db-all-mini-line" style={{ background: ink, opacity: 0.28, width: '48%' }} />
            </div>
            <div className="db-all-mini-body">
              <div className="db-all-mini-card" style={{ background: surface }}>
                <span className="db-all-mini-heading" style={{ color: ink }}>
                  {meta.headings?.[0] || fallbackTitle || frame.title}
                </span>
                <span className="db-all-mini-bar" style={{ background: accent, opacity: 0.8 }} />
              </div>
            </div>
          </>
        )}
      </div>

      {showIframe && (
        <iframe
          className="db-live-thumb-iframe"
          title=""
          aria-hidden="true"
          tabIndex={-1}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          scrolling="no"
          srcDoc={srcDoc}
          style={iframeVars}
          data-loaded={loaded ? 'true' : undefined}
          onLoad={() => setLoaded(true)}
        />
      )}
    </div>
  );
});
