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

/**
 * bg / border 是低透明度语义色，叠在 --toast-bg-base 上，暗浅两套主题都成立；
 * icon 是不透明前景（图标 + 动作按钮文字），必须走 token —— 500 档饱和色
 * 在浅色暖纸底上只有 1.9:1，看不清。见 tokens.css 的 --accent-fg-*。
 */
const colors = {
  success: {
    bg: 'rgba(34, 197, 94, 0.18)',
    border: 'rgba(34, 197, 94, 0.38)',
    icon: 'var(--accent-fg-success)',
  },
  error: {
    bg: 'rgba(239, 68, 68, 0.18)',
    border: 'rgba(239, 68, 68, 0.38)',
    icon: 'var(--accent-fg-error)',
  },
  info: {
    bg: 'rgba(59, 130, 246, 0.18)',
    border: 'rgba(59, 130, 246, 0.38)',
    icon: 'var(--accent-fg-info)',
  },
  warning: {
    bg: 'rgba(251, 146, 60, 0.18)',
    border: 'rgba(251, 146, 60, 0.38)',
    icon: 'var(--accent-fg-warning)',
  },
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
        'pointer-events-auto min-w-[320px] max-w-[420px] rounded-[16px] p-4 shadow-lg',
        'flex items-start gap-3 transition-all duration-300',
        toast.leaving ? 'opacity-0 translate-x-8' : 'opacity-100 translate-x-0'
      )}
      style={glassToast(color.bg, color.border)}
      role={toast.type === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => toastApi.hold(toast.id)}
      onMouseLeave={() => toastApi.release(toast.id)}
    >
      <Icon
        size={20}
        className={toast.loading ? 'animate-spin' : undefined}
        style={{ color: color.icon, flexShrink: 0, marginTop: 2 }}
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
          style={{ color: color.icon, border: `1px solid ${color.border}` }}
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
