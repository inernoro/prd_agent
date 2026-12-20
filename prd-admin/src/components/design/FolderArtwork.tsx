import { useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import './FolderArtwork.css';

const tones = ['sage', 'ink', 'sand'] as const;

type FolderArtworkProps =
  | { empty: true }
  | { empty?: false; identity: string; Icon?: LucideIcon; compact?: boolean };

/** 仅装饰。是否进入文件夹、是否展开内容仍由所在列表决定。 */
export function FolderArtwork(props: FolderArtworkProps) {
  const hash = props.empty ? 0 : [...props.identity].reduce((n, c) => (31 * n + c.charCodeAt(0)) | 0, 0);
  const Icon = !props.empty && props.Icon;
  const [pressed, setPressed] = useState(false);
  const release = () => setPressed(false);
  return (
    <span
      className="folder-artwork"
      data-tone={tones[Math.abs(hash) % tones.length]}
      data-size={props.empty ? 'empty' : props.compact ? 'compact' : 'regular'}
      aria-hidden="true"
      data-pressed={pressed || undefined}
      {...(Icon && {
        onPointerDown: () => setPressed(true),
        onPointerUp: release,
        onPointerLeave: release,
        onPointerCancel: release,
      })}
    >
      {!props.empty && <>
        <span className="folder-note" />
        <span className="folder-page" />
        <span className="folder-print" />
      </>}
      <span className="folder-pocket">{Icon && <Icon strokeWidth={1.9} />}</span>
    </span>
  );
}
