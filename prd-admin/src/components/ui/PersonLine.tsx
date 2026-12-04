import type { ReactNode } from 'react';
import { PersonAvatar } from '@/components/ui/PersonAvatar';
import { RelativeTime } from '@/components/ui/RelativeTime';
import './person-line.css';

/** 一行「谁 做了什么 什么时候」，首页和海鲜市场共用。 */
export function PersonLine({ name, avatar, at, title, onClick, children }: {
  name: string;
  avatar?: string | null;
  at: string;
  title: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" className="person-line" onClick={onClick} title={title}>
      <PersonAvatar name={name} file={avatar} size={22} />
      <span className="person-line-text"><b>{name}</b> {children}</span>
      <time dateTime={at}><RelativeTime value={at} refreshIntervalMs={0} /></time>
    </button>
  );
}
