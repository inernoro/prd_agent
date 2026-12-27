import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { apiRequest } from '@/lib/api';
import { speedKinds, type SpeedStandards } from '../../../../src/shared/speed';

/** 全局标准：所有项目共用一把尺。 */
export function StandardsDialog({ open, onOpenChange, value, canEdit, onSaved }: {
  open: boolean; onOpenChange: (v: boolean) => void; value: SpeedStandards; canEdit: boolean; onSaved: () => void;
}) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setDraft({}); setError(''); } }, [open]);
  const changed = speedKinds.filter(k => draft[k.kind] !== undefined && Number(draft[k.kind]) * 1000 !== value[k.kind]);

  async function save() {
    setBusy(true); setError('');
    try {
      const body = Object.fromEntries(changed.map(k => [k.kind, Math.round(Number(draft[k.kind]) * 1000)]));
      await apiRequest('/api/speed/standards', { method: 'PUT', body, retryTransient: false });
      onSaved(); onOpenChange(false);
    } catch (e) { setError(e instanceof Error ? e.message : '没有保存，请重试'); } finally { setBusy(false); }
  }

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="sp-dialog" frame style={{ width: '35rem', maxWidth: '35rem' }}>
      <div className="sp-d-head"><DialogTitle asChild><h2>什么算慢</h2></DialogTitle><DialogDescription>4 次里有 1 次超过下面的时间就算慢，所有项目共用</DialogDescription></div>
      <div className="sp-d-body"><ul className="sp-stds">{speedKinds.map(k => <li key={k.kind}>
        <span><b>{k.name}</b><small>{k.about}</small></span>
        {canEdit ? <label><input type="number" inputMode="decimal" min={0.05} max={600} step={0.1} aria-label={`${k.name}，秒`}
          value={draft[k.kind] ?? String(value[k.kind] / 1000)} onChange={e => setDraft(d => ({ ...d, [k.kind]: e.target.value }))} />秒</label>
          : <strong>{value[k.kind] / 1000} 秒</strong>}</li>)}</ul></div>
      {canEdit && <div className="sp-d-foot"><span role={error ? 'alert' : undefined}>{error || (changed.length ? '保存后历史曲线也按新标准重算' : '')}</span>
        <Button disabled={!changed.length || busy} onClick={() => void save()}>保存</Button></div>}
    </DialogContent>
  </Dialog>;
}
