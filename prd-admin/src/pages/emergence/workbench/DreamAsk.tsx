import { useState } from 'react';
import { Sparkles } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { useWorkbench } from './store';

/** 放开了想之前问一句往哪放开；不写就照现有的组合或方向自己去想 */
export function DreamAsk({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState('');
  const go = () => { const prompt = text.trim(); onClose(); void useWorkbench.getState().grow({ kind: 'dream', ...(prompt ? { prompt } : {}) }); };
  return <ResponsiveDialog open title="放开了想" maxWidth={520} onOpenChange={(open) => { if (!open) onClose(); }} content={
    <form className="emw-dream-ask" data-testid="dream-ask" onSubmit={(e) => { e.preventDefault(); go(); }}>
      <p>先不管现在能不能做到，假设已有的方向都做成了，再往前走一步会出现什么。</p>
      <input data-testid="dream-wish" autoFocus maxLength={200} value={text} placeholder="想往哪个方向放开（可以不写）" onChange={(e) => setText(e.target.value)} />
      <div><Button type="submit" variant="primary" data-testid="dream-go"><Sparkles size={15} />{text.trim() ? '往这边想' : '开始想'}</Button></div>
    </form>} />;
}
