import { useEffect, useState, type ImgHTMLAttributes } from 'react';
import { ImageOff, LoaderCircle } from 'lucide-react';

type Props = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'onError'> & {
  src: string;
  alt: string;
  primary?: boolean;
  onUnavailable?: () => void;
  onExpand?: (url: string) => void;
  promptText?: string;
};

/** 原图失败仍由全局资源错误探针记录。仅按用户操作重试原地址，不把另一张图当成当前作品。 */
export function WorkImage(props: Props) {
  return <Source key={props.src} {...props} />;
}

function Source({ src, primary, onUnavailable, onExpand, promptText, alt, fetchPriority, ...props }: Props) {
  const [state, setState] = useState<'loading' | 'slow' | 'ready' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const waiting = !!onExpand && !!src && state === 'loading';
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setState(prev => prev === 'loading' ? 'slow' : prev), 6000);
    return () => window.clearTimeout(timer);
  }, [waiting]);
  const retry = () => {
    setState('loading');
    setAttempt(n => n + 1);
  };
  if (!src || state === 'failed') {
    if (!primary) {
      return <span role="img" aria-label="图片暂不可用" data-work-image="unavailable"
        className="grid h-full min-h-10 place-items-center text-token-muted"><ImageOff size={18} /></span>;
    }
    return (
      <div data-work-image="unavailable" className="w-full text-sm text-token-secondary">
        <button type="button" onClick={retry} disabled={!src}
          className="flex min-h-28 w-full flex-col items-center justify-center gap-2 rounded-xl bg-token-nested">
          <ImageOff size={22} />{src ? '图片未加载，点此重试' : '没有可用的图片地址'}
        </button>
        {promptText && (
          <div className="mt-4">
            <div className="mb-1 text-xs text-token-muted">创作提示词</div>
            <p className="line-clamp-4 leading-relaxed">{promptText}</p>
          </div>
        )}
      </div>
    );
  }
  const onError = () => { setState('failed'); onUnavailable?.(); };
  // React 18 透传原生图片优先级时使用小写 HTML 属性名。
  const priority = { fetchpriority: onExpand ? 'high' : fetchPriority };
  if (!onExpand) return <img {...props} {...priority} src={src} alt={alt} data-work-image="original" onError={onError} />;
  const ready = state === 'ready';
  return (
    <button type="button" disabled={waiting} aria-busy={!ready}
      aria-label={ready ? '放大查看作品' : waiting ? '正在加载图片' : '重新加载图片'}
      className="relative flex w-full items-center justify-center aria-busy:min-h-[min(38dvh,18rem)]"
      onClick={ready ? () => onExpand(src) : retry}>
      <img key={attempt} {...props} src={src} alt={alt} data-work-image="original" {...priority}
        onError={onError} onLoad={event => { setState('ready'); props.onLoad?.(event); }} />
      {!ready && <span className="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-xl bg-token-nested text-sm text-token-secondary">
        <LoaderCircle size={20} className="motion-safe:animate-spin" aria-hidden />
        {waiting ? '正在加载图片' : '图片加载较慢，点此重试'}
      </span>}
    </button>
  );
}
