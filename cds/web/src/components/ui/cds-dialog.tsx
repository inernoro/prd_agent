import { createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { TriangleAlert } from 'lucide-react';
import { ConsoleAuthContext } from '@/lib/consoleAuthContext';
import { CdsGem } from '@/components/brand/CdsGem';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './dialog';

interface Decision {
  title: string;
  description: string;
  detail?: string;
  accept?: string;
  danger?: boolean;
}
interface InputDecision extends Decision {
  initial: string;
  validate?: (text: string) => string | undefined;
}

type Request = Decision & {
  input?: InputDecision;
  notice?: boolean;
  id: number;
  finish: (answer: string | null) => void;
};
type Open = (options: Omit<Request, 'id' | 'finish'>, signal: AbortSignal) => Promise<string | null>;
const OpenDialog = createContext<Open | null>(null);

export function DecisionMark({ danger }: { danger?: boolean }) {
  return danger
    ? <TriangleAlert className="dd-warning" aria-hidden />
    : <CdsGem className="dd-mark" aria-hidden />;
}

// A pending decision belongs to its caller. Leaving the page, changing object
// or switching accounts must never carry an old confirmation into the new scope.
export function useCdsDialog(scope?: string) {
  const open = useContext(OpenDialog);
  const auth = useContext(ConsoleAuthContext).status;
  const owner = useMemo(() => ({ lifetime: null as AbortController | null }), [scope, auth?.user?.id, auth?.user?.username, auth?.user?.role]);
  useLayoutEffect(() => {
    const lifetime = new AbortController();
    owner.lifetime = lifetime;
    return () => lifetime.abort();
  }, [owner]);

  return useMemo(() => {
    function ask(options: Parameters<Open>[0]) {
      const signal = owner.lifetime?.signal;
      if (!signal || signal.aborted) return Promise.resolve(null);
      if (!open) throw new Error('CDS 弹窗尚未初始化，请重新加载页面。');
      return open(options, signal);
    }
    return {
      confirm: async (options: Decision) => (await ask(options)) !== null,
      input: (options: InputDecision) => ask({ ...options, input: options }),
      notice: (options: Decision) => ask({ ...options, notice: true }),
    };
  }, [open, owner]);
}

export function CdsDialogProvider({ children }: { children: ReactNode }) {
  const [queue, setQueue] = useState<Request[]>([]);
  const sequence = useRef(0);
  const open: Open = useCallback((options, signal) => new Promise<string | null>(resolve => {
    const id = ++sequence.current;
    let settled = false;
    function cancel() { finish(null); }
    function finish(value: string | null) {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', cancel);
      setQueue(current => current.filter(item => item.id !== id));
      resolve(signal.aborted ? null : value);
    }
    signal.addEventListener('abort', cancel, { once: true });
    setQueue(current => [...current, { ...options, id, finish }]);
  }), []);
  const current = queue[0];
  return <OpenDialog.Provider value={open}>
    {children}
    {current && <DecisionDialog key={current.id} request={current} />}
  </OpenDialog.Provider>;
}

function DecisionDialog({ request }: { request: Request }) {
  const { title, description, detail, input, danger, notice, finish } = request;
  const [value, setValue] = useState(input?.initial ?? '');
  const [error, setError] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const safe = useRef<HTMLButtonElement>(null);
  const feedbackId = useId();
  const cancel = () => finish(null);
  const submit = () => {
    const problem = input?.validate?.(value);
    if (problem) {
      setError(problem);
      field.current?.focus();
      return;
    }
    finish(value);
  };

  return <Dialog open onOpenChange={next => { if (!next) cancel(); }}>
    <DialogContent frame className="cds-decision z-[300]" overlayClassName="cds-decision-shade z-[300]"
      data-danger={!!danger}
      onOpenAutoFocus={event => {
        event.preventDefault();
        (field.current ?? safe.current)?.focus({ preventScroll: true });
        field.current?.select();
      }}>
      <div className="min-h-0 overflow-y-auto overscroll-contain">
        <div className="dd-head pr-6">
          <DecisionMark danger={danger} />
          <DialogTitle className="dd-title">{title}</DialogTitle>
        </div>
        <DialogDescription className="dd-copy">{description}</DialogDescription>
        {detail && <div className="dd-detail">{detail}</div>}
        {input && <>
          <input ref={field} className="dd-field" aria-label={title} value={value} autoComplete="off"
            aria-invalid={!!error} aria-describedby={error ? feedbackId : undefined}
            onChange={event => { setValue(event.target.value); setError(''); }}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.repeat) {
                event.preventDefault();
                submit();
              }
            }} />
          <p id={feedbackId} className="dd-error" role="alert">{error}</p>
        </>}
      </div>
      <div className="dd-actions shrink-0">
        {!notice && <button ref={safe} type="button" className="dd-btn" onClick={cancel}>取消</button>}
        <button ref={notice ? safe : undefined} type="button" className="dd-btn" data-primary onClick={submit}>
          {request.accept ?? (notice ? '知道了' : input ? '保存' : '确认')}
        </button>
      </div>
    </DialogContent>
  </Dialog>;
}
