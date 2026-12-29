import { useState, type ImgHTMLAttributes } from 'react';
import { ImageOff } from 'lucide-react';

type Props = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'onError'> & {
  src: string;
  alt: string;
  primary?: boolean;
  onExpand?: (url: string) => void;
  promptText?: string;
};

/** 原图失败仍由全局资源错误探针记录。仅按用户操作重试原地址，不把另一张图当成当前作品。 */
export function WorkImage(props: Props) {
  return <Source key={props.src} {...props} />;
}

function Source({ src, primary, onExpand, promptText, alt, ...props }: Props) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) {
    if (!primary) {
      return <span role="img" aria-label="图片暂不可用" data-work-image="unavailable"
        className="grid h-full min-h-10 place-items-center text-token-muted"><ImageOff size={18} /></span>;
    }
    return (
      <div data-work-image="unavailable" className="w-full text-sm text-token-secondary">
        <button type="button" onClick={() => setFailed(false)} disabled={!src}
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
  const image = <img {...props} src={src} alt={alt} data-work-image="original" onError={() => setFailed(true)} />;
  if (!onExpand) return image;
  return <button type="button" className="flex w-full justify-center" aria-label="放大查看作品"
    onClick={() => onExpand(src)}>{image}</button>;
}
