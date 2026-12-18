import { lazy, Suspense, useEffect, useRef } from 'react';
import type { MonitoringDialogProps } from './MonitoringDialog';

// Keep the fallback independent of operations.css. A failed asset must not
// reject the branch or project route, or unmount the list behind the panel.
function Notice({ onOpenChange, failed }: Pick<MonitoringDialogProps, 'onOpenChange'> & { failed?: boolean }) {
  const close = useRef(onOpenChange);
  close.current = onOpenChange;
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) close.current(false);
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, []);
  return (
    <div className="fixed right-4 top-4 z-[100] flex max-w-[calc(100vw-2rem)] items-center gap-3 rounded-lg border bg-background p-4 text-sm shadow-lg">
      <span role={failed ? 'alert' : 'status'}>
        {failed ? '运维面板加载失败。请刷新页面后重试。' : '正在加载运维面板'}
      </span>
      <button type="button" className="shrink-0 rounded px-2 py-1 hover:bg-muted" onClick={() => onOpenChange(false)}>关闭</button>
    </div>
  );
}

function Failed(props: MonitoringDialogProps) {
  return <Notice failed onOpenChange={props.onOpenChange} />;
}

const load = () => import('./MonitoringDialog').then(
  module => ({ default: module.MonitoringDialog }),
  () => ({ default: Failed }),
);
let pending: ReturnType<typeof load> | undefined;
const shared = () => pending ??= load();
const Panel = lazy(shared);

// Share the actual import with a subsequent click. No project data is read on hover.
export function warmMonitoringDialog() {
  void shared();
}

export function MonitoringDialog(props: MonitoringDialogProps) {
  if (!props.open) return null;
  return (
    <Suspense fallback={<Notice onOpenChange={props.onOpenChange} />}>
      <Panel {...props} />
    </Suspense>
  );
}
