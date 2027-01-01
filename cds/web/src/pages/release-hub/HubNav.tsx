/** 项目里的四种看法：一行分段（电脑和手机同一排），选中那格原地浮起来，字重和宽度不变，文字不横跳 */
import type { ReactNode } from 'react';

export type HubView = 'home' | 'versions' | 'environments' | 'orders';
const VIEWS: Array<[HubView, string, string]> = [['home', '概览', 'main 和正式环境各是哪一版'], ['versions', '版本对照', '每一版在哪些环境上、还差哪'], ['environments', '环境', '每个环境现在跑什么、健不健康'], ['orders', '发布单', '分波、审批、实时输出']];

export function HubNav({ view, onView, children }: { view: HubView; onView: (view: HubView) => void; children?: ReactNode }): JSX.Element {
  return (
    <div className="cds-bl-toolbar !flex-nowrap justify-between" data-mobile-toolbar>
      <div role="radiogroup" aria-label="看法" data-view-switch={view} className="flex min-w-0 gap-0.5 rounded-[0.625rem] bg-[hsl(var(--surface-sunken))] p-0.5 max-sm:w-full">
        {VIEWS.map(([id, name, hint]) => (
          <button key={id} type="button" role="radio" aria-checked={view === id} title={hint} data-view={id} onClick={() => onView(id)}
            className={`rh-tab inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 max-sm:flex-1 max-sm:px-1 ${view === id ? 'bg-[hsl(var(--surface-raised))] text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>
            {name}
          </button>
        ))}
      </div>
      {children ? <div className="flex shrink-0 items-center gap-2 max-sm:hidden">{children}</div> : null}
    </div>
  );
}
