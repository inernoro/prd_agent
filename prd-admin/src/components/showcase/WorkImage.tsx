import { useState, type ImgHTMLAttributes } from 'react';
import { ImageOff } from 'lucide-react';
import { useAuthStore } from '@/stores/authStore';
import { alternateWorkImage } from './submissionMedia';

type Props = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'onError'> & { src: string; alt: string; primary?: boolean; onExpand?: (url: string) => void };

/** 缩略图和详情都不显示破图。主图可手动重试，失败时仍能切到其他图片与正文。 */
export function WorkImage(props: Props) {
  return <Source key={props.src} {...props} />;
}

function Source({ src, primary, onExpand, alt, ...props }: Props) {
  const [failed, setFailed] = useState<string[]>([]);
  const alternate = useAuthStore((state) => failed.length ? alternateWorkImage(src, state.cdnBaseUrl, state.legacyCdnBaseUrl) : null);
  const url = failed.length ? alternate : src;
  if (!url || failed.includes(url)) {
    if (!primary) return <span className="grid h-full min-h-10 place-items-center text-token-muted" aria-label="图片暂不可用"><ImageOff size={18} /></span>;
    return (
      <button type="button" onClick={() => setFailed([])} className="flex min-h-32 w-full flex-col items-center justify-center gap-2 text-sm text-token-secondary">
        <ImageOff size={24} /> 图片未加载，点此重试
      </button>
    );
  }
  const image = <img {...props} src={url} alt={alt} onError={() => setFailed((previous) => [...previous, url])} />;
  if (!onExpand) return image;
  return <button type="button" className="flex w-full justify-center" aria-label="放大查看作品"
    onClick={() => onExpand(url)}>{image}</button>;
}
