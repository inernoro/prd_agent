import type { ReactNode } from 'react';
import { Sparkles } from 'lucide-react';

export function AskHeading({ id, title, subtitle, icon, children }: {
  id?: string; title?: string; subtitle: string; icon?: ReactNode; children: ReactNode;
}) {
  return <div className="ask-heading">
    {icon ?? <Sparkles size={16} style={{ color: 'var(--accent-primary)', flexShrink: 0 }} />}
    <div className="ask-heading-label">
      <strong id={id}>{title ?? '向我提问'}</strong>
      <div title={subtitle}>{subtitle}</div>
    </div>
    {children}
  </div>;
}
