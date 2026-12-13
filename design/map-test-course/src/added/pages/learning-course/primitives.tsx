import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Button } from '@/components/design/Button';

/* 基础部件。动作按钮以 design/Button 为载体（框架规则 R-05），外观由 .lc-act 统一为胶囊。 */
export function Act({ tone = 'secondary', className = '', children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: 'primary' | 'secondary' | 'ghost'; children: ReactNode }) {
  return <Button variant={tone} className={`lc-act ${className}`} {...rest}>{children}</Button>;
}

export function Kicker({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`t-xs t-mute ${className}`}>{children}</div>;
}

/* 等待时显示页面形状的占位 */
export function SheetSkeleton({ label }: { label: string }) {
  return (
    <div className="lc-root h-full min-h-0" aria-busy="true" aria-label={label}>
      <div className="lc-col flex flex-col gap-6 pt-12">
        <div className="flex items-center gap-6"><div className="lc-skel" style={{ width: 72, height: 72, borderRadius: 999 }} /><div className="lc-skel" style={{ width: 360, height: 48 }} /></div>
        <div className="lc-skel" style={{ height: 22, width: '70%' }} />
        <div className="lc-skel" style={{ aspectRatio: '16 / 9' }} />
        <div className="t-xs t-mute">{label}</div>
      </div>
    </div>
  );
}

export function Busy() {
  return <span className="lc-dotpulse" aria-hidden />;
}
