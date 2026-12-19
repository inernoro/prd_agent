import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { IdeaReceipt } from '../../../../src/shared/idea-flow';
import { ideaError, newRequestId, sendIdeaCommand, type IdeaInput } from './ideas-ui';

export type IdeaField = {
  name: string; label: string; kind: 'text' | 'textarea' | 'select' | 'number';
  options?: ReadonlyArray<{ value: string; label: string; hint?: string }>;
  required?: boolean; placeholder?: string; initial?: string; maxLength?: number; hint?: string;
};
export type IdeaAction = {
  key: string; title: string; description?: string; fields: IdeaField[]; submitLabel: string; danger?: boolean;
  build: (values: Record<string, string>) => IdeaInput;
};

/**
 * 一个动作一次请求编号：网络中断后再点「提交」沿用同一编号，服务端按编号去重，
 * 不会把一次审查记成两次。改了内容才换新编号。
 */
export function IdeaActionDialog({ projectId, action, onClose, onDone }: {
  projectId: string; action: IdeaAction | null; onClose: () => void; onDone: (receipt: IdeaReceipt, action: IdeaAction) => void;
}): JSX.Element {
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef({ id: '', body: '' });
  useEffect(() => {
    if (!action) return;
    setValues(Object.fromEntries(action.fields.map(field => [field.name, field.initial ?? field.options?.[0]?.value ?? ''])));
    setError('');
    request.current = { id: '', body: '' };
  }, [action]);
  if (!action) return <Dialog open={false} />;
  const missing = action.fields.find(field => field.required && !values[field.name]?.trim());
  const submit = async (): Promise<void> => {
    if (busy || missing) return;
    let input: IdeaInput;
    try { input = action.build(values); } catch (cause) { setError(cause instanceof Error ? cause.message : '填写的内容不完整'); return; }
    const body = JSON.stringify(input);
    if (request.current.body !== body) request.current = { id: newRequestId(), body };
    setBusy(true); setError('');
    try {
      const receipt = await sendIdeaCommand(projectId, input, request.current.id);
      onDone(receipt, action);
    } catch (cause) {
      setError(ideaError(cause));
    } finally { setBusy(false); }
  };
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className="max-w-lg">
      <DialogHeader>
        <DialogTitle>{action.title}</DialogTitle>
        {action.description ? <DialogDescription>{action.description}</DialogDescription> : null}
      </DialogHeader>
      <DialogBody>
        <form id={`idea-action-${action.key}`} className="space-y-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
          {action.fields.map(field => {
            const id = `idea-field-${action.key}-${field.name}`;
            const common = 'w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
            const value = values[field.name] ?? '';
            const set = (next: string) => setValues(current => ({ ...current, [field.name]: next }));
            const selected = field.options?.find(option => option.value === value);
            return <div key={field.name} className="space-y-1.5">
              <label htmlFor={id} className="text-sm font-medium text-foreground">{field.label}{field.required || field.kind === 'select' ? null : <span className="ml-1 text-xs font-normal text-muted-foreground">选填</span>}</label>
              {field.kind === 'select' ? <select id={id} className={common} value={value} onChange={event => set(event.target.value)}>
                {field.options?.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select> : field.kind === 'textarea' ? <textarea id={id} className={`${common} min-h-24`} value={value} maxLength={field.maxLength ?? 300}
                placeholder={field.placeholder} onChange={event => set(event.target.value)} />
                : <input id={id} className={common} value={value} inputMode={field.kind === 'number' ? 'numeric' : undefined}
                  maxLength={field.maxLength ?? 200} placeholder={field.placeholder} onChange={event => set(event.target.value)} />}
              {selected?.hint || field.hint ? <p className="text-xs text-muted-foreground">{selected?.hint ?? field.hint}</p> : null}
            </div>;
          })}
          {error ? <p role="alert" className="rounded-md border border-bad/40 bg-bad-soft px-3 py-2 text-sm text-bad">{error}</p> : null}
        </form>
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onClose}>取消</Button>
        <Button type="submit" form={`idea-action-${action.key}`} variant={action.danger ? 'destructive' : 'default'} disabled={busy || Boolean(missing)}>
          {busy ? '正在提交' : action.submitLabel}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
