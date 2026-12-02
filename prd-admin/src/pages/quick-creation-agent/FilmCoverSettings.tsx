import { useState } from 'react';
import { Image } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { changeQuickCreationCover, readQuickCreationBundle } from '@/services/real/quickCreation';
import type { QcRun } from './types';

export function FilmCoverSettings({ run, onSaved }: { run: QcRun; onSaved: (updated: QcRun) => void }) {
  const [sceneCount, setSceneCount] = useState(0);
  const [scene, setScene] = useState(run.cover?.scene ?? 1);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const open = async () => {
    setBusy(true);
    setMessage('');
    try {
      const bundle = await readQuickCreationBundle(run.id);
      setSceneCount(bundle.scenes.length);
    } catch {
      setMessage('暂时没读到分幕，请重试');
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    setMessage('');
    try {
      const response = await changeQuickCreationCover(run.id, scene);
      if (!response.success) { setMessage(response.error.message || '封面没有更换，请重试'); return; }
      setSceneCount(0);
      setMessage('封面已更新');
      onSaved(response.data);
    } catch {
      setMessage('暂时无法确认封面是否已更换，请刷新后查看');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm" data-qc="film-cover-settings">
      <span className="text-xs text-token-secondary">{run.cover?.scene && run.cover.scene > 1
        ? `封面 · 第 ${run.cover.scene - 1} 幕` : '封面 · 片头'}</span>
      {sceneCount > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2">封面取自
            <select value={scene} onChange={event => setScene(Number(event.target.value))} disabled={busy}
              className="min-h-11 rounded-md border border-token-subtle bg-[var(--bg-card)] px-2 text-token-primary">
              {Array.from({ length: sceneCount }, (_, index) => (
                <option key={index} value={index + 1}>{index === 0 ? '片头' : `第 ${index} 幕`}</option>
              ))}
            </select>
          </label>
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void save()}>{busy ? '正在取封面' : '保存封面'}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setSceneCount(0); setMessage(''); }}>取消</Button>
        </div>
      ) : <Button size="sm" variant="ghost" className="max-md:min-h-11" disabled={busy} onClick={() => void open()}>
        <Image size={14} aria-hidden />{busy ? '正在读取分幕' : '换一张封面'}
      </Button>}
      {message && <p className="m-0 text-xs text-token-secondary" role="status">{message}</p>}
    </div>
  );
}
