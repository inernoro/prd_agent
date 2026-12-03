import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { AcceptanceView } from '@/lib/acceptance-api';

export const ACCEPTANCE_LAYOUT_CLASS = 'flex h-full min-h-0 flex-col gap-3';

export type InspectionView = Exclude<AcceptanceView, 'reports'>;

/**
 * 功能巡检的三步。它们不是并列的四个页面：没有清单就没有检查，没有检查就没有对比。
 * 所以只在巡检页内部出现，且只有真有内容时才出现（见 inspectionStage）。
 */
export const INSPECTION_STEPS: Array<{ id: InspectionView; label: string; purpose: string }> = [
  { id: 'templates', label: '功能清单', purpose: '写下最重要的功能、操作步骤和通过标准。清单可以反复使用。' },
  { id: 'tasks', label: '每轮检查', purpose: '按清单开一轮，由智能体或同事领取，逐项填写结果和证据。' },
  { id: 'matrix', label: '历次对比', purpose: '每个功能一行、每轮一列，看出哪些功能时好时坏。' },
];

/**
 * 当前该给用户看哪一屏。空数据不再让用户在三个空页面之间来回点：
 * 什么都没有就只讲「这是什么、从哪开始」；还没跑过任何一轮时，对比没有意义，落到每轮检查。
 */
export function inspectionStage(view: InspectionView, facts: { templates: number; tasks: number; taskId?: string; editing?: boolean }): InspectionView | 'start' {
  if (facts.taskId) return view;
  if (!facts.templates && !facts.tasks) return facts.editing ? 'templates' : 'start';
  return view === 'matrix' && !facts.tasks ? 'tasks' : view;
}

/** 代码未就绪时页面壳也画这一行，返回按钮未接线即不可操作。 */
export function InspectionHeader({ onBack, children }: { onBack?: () => void; children?: ReactNode }): JSX.Element {
  return <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2" aria-label="功能巡检">
    <Button variant="ghost" size="icon" className="-ml-1 h-[3.25rem] w-[3.25rem] shrink-0 [&_svg]:size-7 lg:h-8 lg:w-8 lg:[&_svg]:size-5" aria-label="返回验收报告" title="返回验收报告" disabled={!onBack} onClick={onBack}><ArrowLeft /></Button>
    <h1 className="text-lg font-semibold">功能巡检</h1>
    <p className="min-w-[14rem] flex-1 text-sm text-muted-foreground">用同一张清单，定期检查正式环境里最重要的功能还能不能用。</p>
    {children}
  </header>;
}

export function InspectionTabs({ view, counts, onChange, action }: { view: InspectionView; counts: { templates: number; tasks: number }; onChange: (view: InspectionView) => void; action?: ReactNode }): JSX.Element {
  return <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
    <nav className="inline-flex flex-wrap gap-1 rounded-md border border-[hsl(var(--hairline))] p-1" aria-label="功能巡检步骤">{INSPECTION_STEPS.filter((step) => step.id !== 'matrix' || counts.tasks > 0).map((step) => (
      <Button key={step.id} size="sm" variant={view === step.id ? 'secondary' : 'ghost'} aria-current={view === step.id ? 'page' : undefined} title={step.purpose} onClick={() => onChange(step.id)}>{step.label}{step.id === 'matrix' ? null : <span className="font-mono text-[0.6875rem] text-muted-foreground">{counts[step.id]}</span>}</Button>
    ))}</nav>
    {action}
  </div>;
}

/** 还没有任何巡检数据时唯一的一屏：说清它和验收报告的区别、三步怎么走、现在点哪里。 */
export function InspectionStart({ children }: { children: ReactNode }): JSX.Element {
  return <section className="flex flex-col gap-5 rounded-lg border border-[hsl(var(--hairline))] bg-card p-6" aria-label="开始功能巡检">
    <div className="max-w-3xl space-y-1.5">
      <h2 className="text-lg font-semibold">还没有巡检记录</h2>
      <p className="text-sm text-muted-foreground">验收报告看「这一次改动做好了没有」，功能巡检看「老功能现在还能不能用」。</p>
    </div>
    <ol className="grid gap-3 md:grid-cols-3">{INSPECTION_STEPS.map((step, index) => (
      <li key={step.id} className="flex gap-3 rounded-md bg-[hsl(var(--surface-sunken))] p-4">
        <span className="font-mono text-lg font-semibold text-primary" aria-hidden="true">{index + 1}</span>
        <span className="space-y-1"><b className="block text-sm font-semibold">{step.label}</b><span className="block text-sm text-muted-foreground">{step.purpose}</span></span>
      </li>
    ))}</ol>
    <div className="flex flex-wrap items-center gap-3">{children}</div>
  </section>;
}
