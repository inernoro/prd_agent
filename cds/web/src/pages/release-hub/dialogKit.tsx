/*
 * 发布中心弹窗和小零件的统一外观，照 CDS 界面规范（.design/cds-public-v3/rules.md）：
 *   - 弹窗是一张没有硬边的悬浮纸卡（R-20），头部、底栏、字段之间都不画线，靠留白分开（R-05）；
 *   - 次要按钮、输入框、下拉都是浅底无描边（R-06），一个弹窗只有一个实心橙按钮；
 *   - 颜色只给状态：通过 / 提醒 / 拦住用软底小标，句子本身不上色；
 *   - 提交号、版本号用等宽字；打开时焦点落在弹窗本身，不让某个按钮一打开就亮外圈。
 * 字号、手机上的触区和贴底抽屉写在 release-hub.css，这里不逐处写手机尺寸。
 */
import './release-hub.css';
import type { ReactNode } from 'react';
import { DialogDescription, DialogTitle } from '@/components/ui/dialog';

export const TXT = {
  title: 'text-lg font-semibold tracking-normal',
  body: 'text-sm',
  strong: 'text-sm font-medium',
  meta: 'text-xs',
  label: 'text-sm font-semibold',
};
/** 所有弹窗共用：电脑上居中的纸卡，手机上贴底的抽屉（整宽、顶上一根 36×4 的把手） */
export const SHEET = "rh rh-sheet max-md:!top-auto max-md:!bottom-0 max-md:!translate-y-0 max-md:!w-full max-md:!max-w-none max-md:before:mx-auto max-md:before:mt-2 max-md:before:block max-md:before:h-1 max-md:before:w-9 max-md:before:shrink-0 max-md:before:rounded-full max-md:before:bg-[hsl(var(--hairline-strong))] max-md:before:content-['']";
/** 手机底部那个主按钮：整个抽屉里唯一 44 高的 */
export const CTA = 'max-sm:!h-[3.25rem] max-sm:flex-1 max-sm:rounded-xl';

/** 左右留白：电脑 1.25rem，手机 1rem（和分支页手机版一样） */
export const PADX = 'px-5 max-sm:px-4';

/** 打开时焦点放在弹窗本身（键盘按 Tab 再进去），不在第一个按钮上亮外圈 */
export function calmOpen(event: Event): void {
  event.preventDefault();
  (event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
}

export function DialogHead({ title, desc, sub, right }: { title: ReactNode; desc?: ReactNode; sub?: ReactNode; right?: ReactNode }): JSX.Element {
  return (
    <header className="flex shrink-0 items-start gap-3 pb-2 pl-5 pr-14 pt-5 max-sm:pl-4 max-sm:pt-3">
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
  return <footer className={`flex shrink-0 flex-wrap items-center justify-between gap-2 px-5 pb-5 pt-3 max-sm:px-4 max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))] ${className}`}>{children}</footer>;
}

/** 字段表：左边名字、右边值，靠留白分开，同一块浅底 */
export function Rows({ children, className = '' }: { children: ReactNode; className?: string }): JSX.Element {
  return <div className={`flex flex-col gap-0.5 rounded-lg bg-[hsl(var(--surface-sunken)/0.6)] ${className}`}>{children}</div>;
}

export function Row({ label, children, id }: { label: ReactNode; children: ReactNode; id?: string }): JSX.Element {
  return (
    <div className="flex min-h-11 min-w-0 items-center gap-3 pl-3.5 pr-1.5">
      <span id={id} className={`w-10 shrink-0 text-muted-foreground max-sm:w-12 ${TXT.body}`}>{label}</span>
      <div className="flex min-w-0 flex-1 items-center">{children}</div>
    </div>
  );
}

const PILL: Record<'ok' | 'warn' | 'bad' | 'muted' | 'info', string> = {
  ok: 'bg-ok-soft text-ok',
  warn: 'bg-warn-soft text-warn',
  bad: 'bg-bad-soft text-bad',
  muted: 'bg-[hsl(var(--surface-sunken))] text-muted-foreground',
  info: 'bg-primary/10 text-primary',
};

/** 状态小标：和监控中心的 StatusPill 同一种样子 */
export function Pill({ tone, icon, children, ...rest }: { tone: keyof typeof PILL; icon?: ReactNode; children: ReactNode } & Record<`data-${string}`, string | number | boolean | undefined>): JSX.Element {
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium [&_svg]:h-3 [&_svg]:w-3 ${PILL[tone]}`} {...rest}>
      {icon}{children}
    </span>
  );
}

/** 小段标题：正文里分段用，不加编号框 */
export function Section({ title, aside, children, className = '' }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }): JSX.Element {
  return (
    <section className={`flex min-w-0 flex-col gap-2 ${className}`}>
      <h3 className="flex items-baseline justify-between gap-2 text-sm font-semibold">{title}{aside ? <span className={`${TXT.meta} font-normal text-muted-foreground`}>{aside}</span> : null}</h3>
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
          className="rh-tab min-h-8 rounded-md px-3 text-sm font-medium text-muted-foreground max-sm:flex-1 max-sm:whitespace-nowrap max-sm:px-1 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 aria-checked:bg-[hsl(var(--surface-raised))] aria-checked:text-foreground aria-checked:shadow-sm">
          {o.label}
        </button>
      ))}
    </div>
  );
}
