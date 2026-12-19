import { lazy, useEffect, type ComponentType } from 'react';
import { reportDashboardRenderError } from '@/lib/client-diagnostics';

// A rejected module request may stay rejected for the life of the document.
// A secondary tool must not tear down the workspace or discard unsaved edits.
export function PanelUnavailable({ label }: { label: string }) {
  useEffect(() => { reportDashboardRenderError(`面板代码加载失败 · ${label}`); }, [label]);
  return <div role="alert" className="flex flex-wrap items-center gap-2 p-3 text-sm text-muted-foreground">
    <span>{label}加载失败。请检查网络，保存其他编辑后刷新页面。</span>
    <button type="button" className="underline" onClick={() => window.location.reload()}>刷新页面</button>
  </div>;
}

// Only catch the import. Component render failures still use the application boundary.
export function deferredPanel<Module, Props extends object>(
  label: string, load: () => Promise<Module>, select: (module: Module) => ComponentType<Props>,
) {
  return lazy<ComponentType<Props>>(() => load().then(
    module => ({ default: select(module) }),
    () => ({ default: () => <PanelUnavailable label={label} /> }),
  ));
}
