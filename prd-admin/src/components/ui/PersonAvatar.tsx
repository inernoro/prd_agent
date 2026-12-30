import { useState } from 'react';
import { UserAvatar } from './UserAvatar';
import { resolveAvatarUrl } from '@/lib/avatar';
import { hueAccent, INK_HUES } from '@/lib/tileAccent';

const HUES = Object.values(INK_HUES);

/** 小头像：有照片用照片；没设或没取到就用名字的第一个字，不让一排人都变成同一个灰影子。 */
export function PersonAvatar({ name, file, size = 20 }: { name: string; file?: string | null; size?: number }) {
  const [failed, setFailed] = useState<string>();
  const shared = { width: size, height: size };
  if (file && failed !== file) {
    const src = /^https?:/.test(file) ? resolveAvatarUrl({ avatarUrl: file }) : resolveAvatarUrl({ avatarFileName: file });
    return <UserAvatar src={src} alt="" loading="lazy" onUnavailable={() => setFailed(file)} className="shrink-0 rounded-full object-cover" style={shared} />;
  }
  const label = name.trim();
  const hue = HUES[[...label].reduce((sum, char) => sum + char.codePointAt(0)!, 0) % HUES.length];
  const accent = hueAccent(hue);
  return (
    <span aria-hidden className="inline-grid shrink-0 place-items-center rounded-full font-semibold leading-none"
      style={{ ...shared, background: accent.border, color: accent.text, fontSize: Math.round(size * 0.5) }}>
      {[...label][0]?.toUpperCase() ?? '?'}
    </span>
  );
}
