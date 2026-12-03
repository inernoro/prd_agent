import { useEffect, useState } from 'react';
import { ArrowUp, FileText, Plus, X } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import type { EmergenceRef } from '@/services/contracts/emergence';
import { citedRefs, paragraphCount, refKey, usesOf } from './model';
import { Bloom } from './FlatArt';
import { tone } from './pieces';
import { ScopePicker } from './ScopePicker';
import { DirectionFace } from './Stars';
import { growingRun, useSession, useWorkbench } from './store';

/** 点开花盘看到的：目标是什么，参考了哪几份材料，哪一段被谁用了。底部可以再长一个主方向 */
export function OriginPanel({ onClose }: { onClose: () => void }) {
  const session = useSession();
  const patch = useWorkbench((s) => s.patch), grow = useWorkbench((s) => s.grow), waiting = useWorkbench((s) => s.busy);
  const [adding, setAdding] = useState(false);
  const [wish, setWish] = useState('');
  useEffect(() => () => patch({ lit: undefined }), [patch]);
  const cited = citedRefs(session), total = paragraphCount(session), busy = waiting || Boolean(growingRun(session));
  const go = () => { if (wish.trim() && !busy) { void grow({ kind: 'root', prompt: wish.trim() }); setWish(''); } };
  const open = (ref: EmergenceRef) => patch({ reading: ref });
  return (
    <div className="emw-panel emw-roots" data-testid="origin-panel">
      <header><Bloom /><h2>{session.origin?.title}</h2><Button variant="ghost" size="sm" aria-label="收起目标" onClick={onClose}><X size={16} /></Button></header>
      <div className="emw-panel-body">
        <div className="emw-roots-sum"><p>参考了 {session.materials.length} 份材料，{total} 段，用上 <b>{cited.length}</b> 段。</p>
          {session.canEdit && <Button variant="ghost" size="sm" data-testid="add-source" onClick={() => setAdding(true)}><Plus size={15} />放进新材料</Button>}</div>
        {session.materials.map((m) => {
          const mine = cited.filter((r) => r.materialId === m.id).sort((a, b) => a.paragraph - b.paragraph);
          return <section key={m.id} style={tone(session, m.id)}>
            <h3><button type="button" onClick={() => open({ materialId: m.id, paragraph: 1, materialTitle: m.title, quote: '', hash: '' })}><FileText size={14} aria-hidden />{m.title}</button>
              <small>{m.state === 'ok' ? `${m.paragraphs} 段` : m.message}</small></h3>
            <ul className="emw-root-list">{mine.map((ref) => { const uses = usesOf(session, ref); return <li key={refKey(ref)}><button type="button" data-testid="root-ref" disabled={!ref.quote}
              onMouseEnter={() => patch({ lit: ref })} onMouseLeave={() => patch({ lit: undefined })} onFocus={() => patch({ lit: ref })} onBlur={() => patch({ lit: undefined })} onClick={() => open(ref)}>
              <i aria-hidden /><span><q>{ref.quote || '你没有权限查看这份材料'}</q><small>{uses.slice(0, 5).map((d) => <DirectionFace key={d.id} session={session} direction={d} size={15} />)}{uses.length ? `${uses.length} 条方向用到` : '目标用到'}</small></span></button></li>; })}</ul>
          </section>;
        })}
      </div>
      {session.canEdit && <footer className="emw-say" data-testid="root-composer">
        <div className="emw-say-box emw-say-line"><label><span className="sr-only">想要什么方向</span><input data-testid="root-wish" value={wish} placeholder="再长一个方向，说一句想要什么" onChange={(e) => setWish(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) go(); }} /></label>
          <div><button type="button" className="emw-say-go" data-testid="root-go" aria-label={busy ? '正在长' : '长出来'} disabled={busy || !wish.trim()} onClick={go}>{busy ? <MapSpinner size={15} /> : <ArrowUp size={18} aria-hidden />}</button></div></div>
      </footer>}
      {adding && <ScopePicker onClose={() => setAdding(false)} />}
    </div>
  );
}
