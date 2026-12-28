import { useState } from 'react';
import { Volume2 } from 'lucide-react';
import { Button } from '@/components/design/Button';

// 独立的预录素材。只有后端授权目录才能生成 NarrationChoice，播放样音绝不触发合成。
const examples = [
  { name: '小何2.0', description: '咬字清楚，适合讲解步骤。', takes: [
    { label: '自然聊天', file: 'xiaohe2-chat' },
  ] },
  { name: '小何3.0', description: '有气声和笑声，适合惊喜对白。', takes: [
    { label: '轻笑', file: 'xiaohe3-chuckles' },
    { label: '耳语', file: 'xiaohe3-whisper' },
    { label: '笑着撒娇', file: 'xiaohe3-sweet' },
  ] },
];

export function XiaoheSamples({ hasChoices = false }: { hasChoices?: boolean }) {
  const [track, setTrack] = useState<{ file: string; label: string }>();
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(!hasChoices);
  const select = (file: string, label: string) => {
    setFailed(false);
    setTrack(track?.file === file ? undefined : { file, label });
  };
  return <div data-qc="xiaohe-samples" className="mt-3 space-y-2 text-xs leading-5 text-token-secondary">
    <button type="button" aria-expanded={open} className="flex min-h-9 w-full items-center gap-1.5 text-token-primary max-md:min-h-11"
      onClick={() => { setOpen(!open); setTrack(undefined); setFailed(false); }}>
      <Volume2 size={15} aria-hidden />
      <span className="font-medium">小何样音</span>
      <span className="text-token-muted">不扣配音额度</span>
      <span className="ml-auto">{open ? '收起' : '展开'}</span>
    </button>
    {open && <>
      <p>「先闭上眼睛，数到三。猜猜，谁来啦？」</p>
      {examples.map(version => <div key={version.name} className="space-y-1">
        <p><strong className="mr-2 font-medium text-token-primary">{version.name}</strong>{version.description}</p>
        <div className="flex flex-wrap gap-1.5">
          {version.takes.map(take => <Button key={take.file} type="button" size="sm"
            className="max-md:min-h-11" aria-pressed={track?.file === take.file}
            aria-label={version.name + ' · ' + take.label} variant={track?.file === take.file ? 'primary' : 'secondary'}
            onClick={() => select(take.file, version.name + ' · ' + take.label)}>{take.label}</Button>)}
        </div>
      </div>)}
      {track && !failed && <audio key={track.file} controls autoPlay className="block h-10 w-full"
        aria-label={track.label + '样音'} src={'/quick-creation/voice/' + track.file + '.mp3'}
        onEnded={() => setTrack(undefined)} onError={() => setFailed(true)} />}
      {failed && <p role="alert">样音暂时无法播放，请稍后再试。</p>}
      <p className="text-token-muted">{hasChoices ? '试听不会更换成片的配音，请在音色列表中选择。' : '当前仅可试听样音。管理员启用对应版本后，可用于成片配音。'}</p>
    </>}
  </div>;
}
