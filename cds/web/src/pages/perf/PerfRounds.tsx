/* 登记优化：做了什么、针对哪些接口。效果由之后的 CDS 复测自动判定。 */
import { Button } from '@/components/ui/button';
import { useMemo, useState } from 'react';
import { Check } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { apiRequest } from '@/lib/api';
import { counted, fx, ratioOf, statusOf, type Api } from './board-model';

export function RoundDialog({ open, onOpenChange, projectId, apis, branch, onSaved }: {
  open: boolean; onOpenChange: (open: boolean) => void; projectId: string; apis: Api[]; branch?: string; onSaved: (message: string) => void;
}) {
  const [title, setTitle] = useState('');
  const [change, setChange] = useState('');
  const [query, setQuery] = useState('');
  const [keys, setKeys] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sorted = useMemo(() => apis.slice().sort((a, b) => (ratioOf(b) ?? 0) - (ratioOf(a) ?? 0)), [apis]);
  const shown = sorted.filter(a => !query.trim() || a.p.toLowerCase().includes(query.trim().toLowerCase()));
  const over = apis.filter(a => statusOf(a) === 'bad').map(a => a.key);
  const toggle = (key: string) => setKeys(k => k.includes(key) ? k.filter(x => x !== key) : [...k, key]);
  async function save() {
    setBusy(true); setError('');
    try {
      await apiRequest(`/api/projects/${encodeURIComponent(projectId)}/perf/rounds`,
        { method: 'POST', body: { title, change, keys, ...(branch ? { branch } : {}) }, retryTransient: false });
      setTitle(''); setChange(''); setKeys([]); setQuery('');
      onOpenChange(false);
      onSaved(`已登记「${title}」。点「CDS 复测」后会自动判定这次优化是否有效。`);
    } catch (e) { setError(e instanceof Error ? e.message : '登记没有保存'); }
    finally { setBusy(false); }
  }
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="pf-dialog" style={{ width: 'calc(100vw - 2rem)', maxWidth: '42rem', maxHeight: '88vh', overflowY: 'auto', overscrollBehavior: 'contain' }}>
      <DialogTitle>登记优化</DialogTitle>
      <DialogDescription>写清这次改了什么、针对哪些接口。效果由之后的 CDS 复测自动判定，不需要填数字。</DialogDescription>
      <label className="pf-field"><span>做了什么</span>
        <input className="pf-input" value={title} maxLength={80} onChange={e => setTitle(e.target.value)} placeholder="例如：订单列表加覆盖索引" aria-label="优化标题" /></label>
      <label className="pf-field"><span>改动说明 <small className="pf-muted">可选</small></span>
        <textarea className="pf-textarea pf-textarea--short" value={change} maxLength={600} onChange={e => setChange(e.target.value)}
          placeholder="改了哪里、预期哪些接口变快，方便以后回看" aria-label="改动说明" /></label>
      <div className="pf-field">
        <span>目标接口 <b className="pf-num">{keys.length}</b> <small className="pf-muted">按离标准远近排列</small></span>
        <div className="pf-pick-tools">
          <input className="pf-input" value={query} onChange={e => setQuery(e.target.value)} placeholder="按路径筛选" aria-label="筛选接口" />
          {over.length > 0 && <Button variant="outline" size="sm" onClick={() => setKeys(k => [...new Set([...k, ...over])])}>选中全部超标 {over.length}</Button>}
          {keys.length > 0 && <Button variant="ghost" size="sm" onClick={() => setKeys([])}>清空</Button>}
        </div>
        <ul className="pf-pick" aria-label="目标接口">{shown.map(a => <li key={a.key}>
          <label data-checked={keys.includes(a.key)}>
            <input type="checkbox" checked={keys.includes(a.key)} onChange={() => toggle(a.key)} />
            <span className="pf-method">{a.m}</span><span className="pf-mono pf-pick-path">{a.p}</span>
            <span className="pf-num" data-tone={counted(a) ? statusOf(a) : undefined}>{fx(ratioOf(a))}</span>
          </label>
        </li>)}</ul>
      </div>
      {branch && <p className="pf-muted pf-small">关联分支 {branch}（当前选中的复测分支）</p>}
      {error && <p className="pf-form-error" role="alert">{error}</p>}
      <div className="pf-dialog-foot">
        <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>取消</Button>
        <Button size="sm" disabled={busy || title.trim().length < 2 || !keys.length} onClick={save}>
          <Check aria-hidden />{busy ? '正在保存' : '登记'}</Button>
      </div>
    </DialogContent>
  </Dialog>;
}
