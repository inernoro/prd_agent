import type { ReactNode } from 'react';
import { BookOpen } from 'lucide-react';

export function AskHeading({ id, title, source, subtitle, icon, children }: {
  id?: string; title?: string; source: string; subtitle: string; icon?: ReactNode; children: ReactNode;
}) {
  return <div className="ask-heading">
    {icon ?? <BookOpen size={15} className="shrink-0 text-token-secondary" aria-hidden="true" />}
    <div className="ask-heading-label">
      <strong id={id}>{title ?? source}</strong>
      {subtitle && subtitle !== source && <div title={subtitle}>{subtitle}</div>}
    </div>
    {children}
  </div>;
}
