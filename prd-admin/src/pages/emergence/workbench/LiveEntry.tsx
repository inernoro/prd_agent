import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Radio, History } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { Dialog } from '@/components/ui/Dialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { readLiveList, startLiveRoom, type LiveSummary } from '@/services/real/emergenceLive';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';
import { LiveContext } from './liveContext';
import './liveEntry.css';

export function LiveProvider({ userId, treeId, children }: { userId?: string; treeId: string; children: ReactNode }) {
  const [, setParams] = useSearchParams();
  const [rooms, setRooms] = useState<LiveSummary[]>([]);
  const [node, start] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    if (!treeId || !userId) return;
    mounted.current = true;
    const controller = new AbortController();
    let pending = false;
    const read = async () => {
      if (pending || document.visibilityState === 'hidden') return;
      pending = true;
      try {
        const result = await readLiveList(treeId, controller.signal);
        if (controller.signal.aborted || !result.success) return;
        setRooms(result.data.items.filter(item => item.treeId === treeId));
      } finally { pending = false; }
    };
    void read();
    document.addEventListener('visibilitychange', read);
    return () => {
      mounted.current = false;
      controller.abort();
      document.removeEventListener('visibilitychange', read);
    };
  }, [treeId, userId]);
  const open = (live: string) => setParams({ live });
  const confirm = async () => {
    if (lock.current || !node || !userId) return;
    lock.current = true;
    setError('');
    setBusy(true);
    try {
      const result = await startLiveRoom(treeId, node);
      if (!result.success) throw result.error;
      if (mounted.current) open(result.data.id);
    } catch (e) {
      setError(toUserReadableErrorMessage(e, { fallbackMessage: '未能进入会场', recoveryMessage: '请回到原树，核对成品后再试' }));
    } finally { setBusy(false); lock.current = false; }
  };
  return <LiveContext.Provider value={userId && treeId ? { rooms, start, open } : null}>
    {children}
    {node && <Dialog open onOpenChange={show => { if (!show && !busy) { start(''); setError(''); } }}
      title="开启现场共创？" contentClassName="surface-tone-dark" maxWidth={462}
      content={<div className="emw-live-consent">
        <p>大屏和扫码入场的人会看到这棵树最初的那句话和成品标题。请先确认可以现场展示。</p>
        <p>参与者自行决定是否公开。只有公开的想法会出现在大屏上，供智能体归类、其他人接手。</p>
        {error && <p role="alert">{error}</p>}
      </div>}
      actions={<>
        <Button disabled={busy} onClick={() => { start(''); setError(''); }}>取消</Button>
        <Button variant="primary" data-testid="live-confirm" disabled={busy} onClick={() => void confirm()}>
          {busy ? <><MapSpinner size={16} />正在进场</> : '确认并打开大屏'}
        </Button>
      </>} />}
  </LiveContext.Provider>;
}

export function LiveEntry({ nodeId, place }: { nodeId: string; place: 'shelf' | 'panel' | 'preview' | 'list' }) {
  const live = useContext(LiveContext);
  if (!live) return null;
  const rooms = live.rooms.filter(room => room.nodeId === nodeId);
  const active = rooms.find(room => !room.closed);
  const Tag = place === 'panel' ? 'li' : 'div';
  return <Tag className="emw-live-entry nodrag" onClick={e => e.stopPropagation()}>
    {rooms.map((room, i) => <Button key={room.id} data-testid="live-reopen" data-room={room.id} size="sm"
      variant={room.closed ? 'ghost' : 'secondary'} onClick={() => live.open(room.id)}>
      {room.closed ? <History size={15} /> : <Radio size={15} />}
      {room.closed ? '共创回顾' + (rooms.length > 1 ? ' ' + (rooms.length - i) : '') : '回到现场共创'} · {room.count} 条
    </Button>)}
    {!active && <Button data-testid={'live-start-' + place} size="sm" onClick={() => live.start(nodeId)}>
      <Radio size={15} />{rooms.length ? '再开一场' : '现场共创'}
    </Button>}
  </Tag>;
}
