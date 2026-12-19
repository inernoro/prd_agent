import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Button } from '@/components/design/Button';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { ReadAgain } from '@/components/emergence/ReadAgain';
import { systemDialog } from '@/lib/systemDialog';
import { LiveStage } from './LiveStage';
import { LiveJoin } from './LiveJoin';
import { projectRoom, useLiveSession } from './useLiveSession';

export function LiveDesk({ id, stage }: { id: string; stage: boolean }) {
  const [, setParams] = useSearchParams();
  const { room, busy, error, refresh, write } = useLiveSession(id, stage);
  const projected = useMemo(() => stage && room?.owner ? projectRoom(room) : undefined, [room, stage]);
  const [closeError, showError] = useState('');
  const exit = () => setParams(stage && room?.treeId ? { tree: room.treeId } : {}, { replace: true });
  if (!room) return <div className="flex h-full flex-col gap-5 justify-center items-center p-4">
    {error ? <ReadAgain text={error} onRetry={refresh} /> : <MapSectionLoader text="正在进入现场" />}
    <Button onClick={exit}>返回涌现</Button>
  </div>;
  if (!projected) return <LiveJoin room={room} busy={busy} send={write} onExit={exit}
    onOpen={tree => setParams({ tree })} error={error} refresh={refresh} />;
  const close = async () => {
    if (busy || room.closed) return;
    if (await systemDialog.confirm({ title: '结束现场共创？', message: '所有人将停止投稿、补充和接手。正在涌现的想法会继续完成，之后还可以回看。',
      confirmText: '结束共创', cancelText: '继续共创', tone: 'danger' })) showError(await write());
  };
  const joinUrl = new URL('/emergence?' + new URLSearchParams({ join: id }), window.location.origin).href;
  return <>
    <LiveStage room={projected} joinUrl={joinUrl} onExit={exit} onClose={() => void close()} />
    {(error || closeError) && <div className="emw-live-status" role="alert">
      <ReadAgain text={closeError || error} onRetry={() => { showError(''); refresh(); }} />
    </div>}
  </>;
}
