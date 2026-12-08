import { cn } from '@/lib/cn';
import { toast as toastApi, useToastStore, type Toast as ToastModel } from '@/lib/toast';
import { CheckCircle2, XCircle, Info, AlertTriangle, LoaderCircle, X } from 'lucide-react';
import { glassToast } from '@/lib/glassStyles';

const icons = {
  success: CheckCircle2,
  error: XCircle,
  info: Info,
  warning: AlertTriangle,
};

/** 提示是一张白纸，只有图标带颜色；颜色走 token，深浅两套都看得清。 */
const colors = {
  success: 'var(--accent-fg-success)',
  error: 'var(--accent-fg-error)',
  info: 'var(--accent-fg-info)',
  warning: 'var(--accent-fg-warning)',
};

export function ToastContainer() {
  const toasts = useToastStore((s) => s.toasts);

  // 停在页头下面：报错要一直留到人关掉，压在右上角就把页头的按钮挡到点不了
  return (
    <div className="fixed right-4 top-20 z-[9999] flex flex-col gap-2 pointer-events-none">
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} />
      ))}
    </div>
  );
}

function ToastItem({ toast }: { toast: ToastModel }) {
  const Icon = toast.loading ? LoaderCircle : icons[toast.type];
  const color = colors[toast.type];

  const handleClose = () => toastApi.close(toast.id);

  const handleActionClick = () => {
    try {
      toast.action?.onClick();
    } finally {
      handleClose();
    }
  };

  return (
    <div
      className={cn(
        'pointer-events-auto min-w-[320px] max-w-[420px] rounded-xl p-4 shadow-lg',
        'flex items-start gap-3 transition-all duration-300',
        toast.leaving ? 'opacity-0 translate-x-8' : 'opacity-100 translate-x-0'
      )}
      style={glassToast}
      role={toast.type === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => toastApi.hold(toast.id)}
      onMouseLeave={() => toastApi.release(toast.id)}
    >
      <Icon
        size={20}
        className={toast.loading ? 'animate-spin' : undefined}
        style={{ color, flexShrink: 0, marginTop: 2 }}
      />

      <div className="flex-1 min-w-0">
        <div className="font-semibold text-[13px] text-token-primary mb-1">{toast.title}</div>
        {toast.message && (
          <div className="select-text whitespace-pre-wrap break-words text-[13px] leading-relaxed text-token-secondary">{toast.message}</div>
        )}
      </div>

      {toast.action && (
        <button
          onClick={handleActionClick}
          className="flex-shrink-0 px-2.5 h-7 rounded-lg text-[12px] font-medium hover-bg-soft transition-colors"
          style={{ background: 'var(--bg-secondary)', color }}
        >
          {toast.action.label}
        </button>
      )}

      <button
        onClick={handleClose}
        className="flex-shrink-0 p-1 rounded-lg hover-bg-soft transition-colors"
        aria-label="关闭"
      >
        <X size={14} style={{ color: 'var(--text-secondary)' }} />
      </button>
    </div>
  );
}
