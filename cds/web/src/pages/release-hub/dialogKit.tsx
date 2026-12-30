/*
 * 发布中心弹窗的统一外观。照着 CDS 里做得好的两页（分支、监控）定的规矩：
 *
 *   - 字号只用三档：标题 text-lg、正文 text-sm、说明 text-xs；状态小标（Pill）例外。
 *   - 头部 = 标题 + 一句说明（监控中心的弹窗就是这样），正文和底栏的左右留白一样（px-5）。
 *   - 不套盒子：字段是一张带细分隔线的表，检查结果、提醒是正文里的行，不再一层框里再一层框。
 *   - 颜色只给状态：通过 / 提醒 / 拦住用小标表示，句子本身不上色。
 *   - 提交号、版本号用等宽字（分支页的分支名、端口也是等宽）。
 *   - 打开时焦点落在弹窗本身，不在某个按钮上——不然一打开就有个按钮带着橙色外圈，像是出了错。
 *
 * 手机上字号整体提一档（CDS 根字号 13.6px，电脑上的 text-sm 只有 11.9px，拿到手机上太小）：
 *   标题 17px、正文 15px、说明 13px、小标 11px；左右留白 16px；底部主按钮通栏。只写在 max-sm 里，电脑上不变。
 */
import type { ReactNode } from 'react';
import { DialogDescription, DialogTitle } from '@/components/ui/dialog';

/** 字号：电脑沿用 CDS 的三档，手机提一档（正文不小于 15px） */
export const TXT = {
  title: 'text-lg font-semibold leading-6 tracking-normal max-sm:text-[1.25rem] max-sm:leading-7',
  body: 'text-sm max-sm:text-[1.1rem] max-sm:leading-6',
  strong: 'text-[0.9375rem] font-medium max-sm:text-[1.1rem]',
  meta: 'text-xs max-sm:text-[0.9375rem] max-sm:leading-5',
  label: 'text-xs font-medium text-muted-foreground max-sm:text-[0.9375rem]',
};
/**
 * 手机上所有弹窗都是贴底的抽屉：整宽、上面两个圆角、顶上一根小把手；右上角关闭放大到 3.25rem（拇指够得着、不误点）。
 * 电脑上不受影响（全写在 max-sm 里）。
 */
export const SHEET = "max-sm:!top-auto max-sm:!bottom-0 max-sm:!translate-y-0 max-sm:!w-full max-sm:!max-w-none max-sm:rounded-b-none max-sm:rounded-t-2xl max-sm:border-b-0 max-sm:before:mx-auto max-sm:before:mt-2 max-sm:before:block max-sm:before:h-1 max-sm:before:w-9 max-sm:before:shrink-0 max-sm:before:rounded-full max-sm:before:bg-[hsl(var(--hairline-strong))] max-sm:before:content-[''] max-sm:[&>button.absolute]:right-1 max-sm:[&>button.absolute]:top-1.5 max-sm:[&>button.absolute]:flex max-sm:[&>button.absolute]:size-[3.25rem] max-sm:[&>button.absolute]:items-center max-sm:[&>button.absolute]:justify-center";

/** 左右留白：电脑 1.25rem，手机 1rem（和分支页手机版一样） */
export const PADX = 'px-5 max-sm:px-4';

/** 打开时焦点放在弹窗本身（键盘按 Tab 再进去），不在第一个按钮上亮外圈 */
export function calmOpen(event: Event): void {
  event.preventDefault();
  (event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
}

export function DialogHead({ title, desc, sub, right, plain = false }: { title: ReactNode; desc?: ReactNode; sub?: ReactNode; right?: ReactNode; plain?: boolean }): JSX.Element {
  return (
    <header className={`flex shrink-0 items-start gap-3 py-4 pl-5 pr-14 max-sm:pl-4 max-sm:pr-16 ${plain ? '' : 'border-b border-[hsl(var(--hairline))]'}`}>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <DialogTitle className={TXT.title}>{title}</DialogTitle>
        {desc ? <DialogDescription className={`${TXT.meta} leading-5 text-muted-foreground`}>{desc}</DialogDescription> : null}
        {sub}
      </div>
      {right}
    </header>
  );
}

/** 底栏：手机上留出底部安全区 */
export function DialogFoot({ children, className = '' }: { children: ReactNode; className?: string }): JSX.Element {
  return <footer className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[hsl(var(--hairline))] px-5 py-3 max-sm:px-4 max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))] ${className}`}>{children}</footer>;
}

/** 字段表：左边名字、右边值，细线分开；整张表一个外框 */
export function Rows({ children, className = '' }: { children: ReactNode; className?: string }): JSX.Element {
  return <div className={`flex flex-col divide-y divide-[hsl(var(--hairline))] rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))] ${className}`}>{children}</div>;
}

export function Row({ label, children, id }: { label: ReactNode; children: ReactNode; id?: string }): JSX.Element {
  return (
    <div className="flex min-h-11 min-w-0 items-center gap-3 pl-3.5 pr-1.5 max-sm:min-h-[3.25rem]">
      <span id={id} className={`w-10 shrink-0 text-muted-foreground max-sm:w-12 ${TXT.body}`}>{label}</span>
      <div className="flex min-w-0 flex-1 items-center">{children}</div>
    </div>
  );
}

const PILL: Record<'ok' | 'warn' | 'bad' | 'muted' | 'info', string> = {
  ok: 'border-ok/40 bg-ok-soft text-ok',
  warn: 'border-warn/40 bg-warn-soft text-warn',
  bad: 'border-bad/40 bg-bad-soft text-bad',
  muted: 'border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-sunken))] text-muted-foreground',
  info: 'border-primary/40 bg-primary/10 text-primary',
};

/** 状态小标：和监控中心的 StatusPill 同一种样子 */
export function Pill({ tone, icon, children, ...rest }: { tone: keyof typeof PILL; icon?: ReactNode; children: ReactNode } & Record<`data-${string}`, string | number | boolean | undefined>): JSX.Element {
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[0.6875rem] font-medium leading-4 max-sm:text-[0.8125rem] max-sm:leading-5 [&_svg]:h-3 [&_svg]:w-3 ${PILL[tone]}`} {...rest}>
      {icon}{children}
    </span>
  );
}

/** 小段标题：正文里分段用，不加编号框 */
export function Section({ title, aside, children, className = '' }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }): JSX.Element {
  return (
    <section className={`flex min-w-0 flex-col gap-2 ${className}`}>
      <h3 className="flex items-baseline justify-between gap-2 text-sm font-semibold max-sm:text-[1.1rem]">{title}{aside ? <span className={`${TXT.meta} font-normal text-muted-foreground`}>{aside}</span> : null}</h3>
      {children}
    </section>
  );
}

/** 分段选择：和页头「版本 / 环境 / 发布单」切换同一种样子（底色槽 + 选中那格浮起来），不用一排橙框按钮 */
export function Segmented<T extends string | number>({ options, value, onChange, label, data }: {
  options: Array<{ value: T; label: ReactNode; attrs?: Record<string, string> }>; value: T; onChange: (v: T) => void; label: string; data?: string;
}): JSX.Element {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex w-fit max-w-full flex-wrap gap-0.5 self-start max-sm:flex max-sm:w-full max-sm:flex-nowrap rounded-lg bg-[hsl(var(--surface-sunken))] p-0.5" data-segmented={data}>
      {options.map((o) => (
        <button key={String(o.value)} type="button" role="radio" aria-checked={o.value === value} onClick={() => onChange(o.value)} {...o.attrs}
          className="min-h-8 rounded-md px-3 text-sm text-muted-foreground max-sm:flex-1 max-sm:whitespace-nowrap max-sm:px-1 max-sm:text-[1.1rem] outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 aria-checked:bg-[hsl(var(--surface-raised))] aria-checked:font-medium aria-checked:text-foreground aria-checked:shadow-sm max-sm:min-h-[3.25rem]">
          {o.label}
        </button>
      ))}
    </div>
  );
}
