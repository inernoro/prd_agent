import { Check, Globe, Users } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/design/Button';
import { listMyTeams, type TeamListItem } from '@/services/real/teams';
import { publishQuickCreationVideoToHome } from '@/services/real/quickCreation';
import type { QcRun } from '@/pages/quick-creation-agent/types';

export default function VideoHomePublish({ run, onPublished }: { run: QcRun; onPublished: (updated: QcRun) => void }) {
  const [editing, setEditing] = useState(false);
  const [teams, setTeams] = useState<TeamListItem[]>();
  const [teamId, setTeamId] = useState('');
  const [loadingTeams, setLoadingTeams] = useState(false);
  const [teamError, setTeamError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const liveTeam = teams?.find(row => row.team.id === run.videoHome?.teamId);

  useEffect(() => {
    if (!run.videoHome?.teamId || teams) return;
    let current = true;
    void listMyTeams().then(response => { if (current && response.success) setTeams(response.data.items); });
    return () => { current = false; };
  }, [run.videoHome?.teamId, teams]);

  const open = async () => {
    setEditing(true);
    setError('');
    setTeamError(false);
    setTeamId(run.videoHome?.teamId ?? '');
    setLoadingTeams(true);
    const response = await listMyTeams().finally(() => setLoadingTeams(false));
    if (!response.success) {
      setTeamError(true);
      return;
    }
    const available = response.data.items;
    setTeams(available);
    const previous = run.videoHome?.teamId;
    setTeamId(previous && available.some(row => row.team.id === previous)
      ? previous : !run.videoHome && available.length === 1 ? available[0].team.id : '');
  };

  const save = async () => {
    if (teamError) return;
    setSaving(true);
    setError('');
    const response = await publishQuickCreationVideoToHome(run.id, teamId || null).finally(() => setSaving(false));
    if (!response.success) {
      setError(response.error.message || '首页发布没有完成，请重试。');
      return;
    }
    onPublished(response.data);
    setEditing(false);
  };

  return (
    <div className="rounded-xl border border-token-subtle p-3" data-video-home-publish>
      {run.videoHome && (
        <div className="mb-2 flex flex-wrap items-center gap-2 text-sm font-medium">
          <Check size={15} aria-hidden />已发布到首页
          <span className="font-normal text-token-secondary">{liveTeam?.team.name ?? (run.videoHome.teamId ? '所选团队可见' : '仅自己可见')}</span>
          <Link to={`/videos?watch=${encodeURIComponent(run.id)}`} className="ml-auto text-sm text-token-secondary underline">在视频库查看</Link>
        </div>
      )}
      {editing ? (
        <div className="space-y-2">
          {loadingTeams ? <p role="status" className="text-sm text-token-secondary">正在读取可见范围</p> : !teamError && (
            <label className="block text-sm text-token-secondary">
              <span className="mb-1 flex items-center gap-2"><Users size={14} aria-hidden />谁可以预览</span>
              <select value={teamId} onChange={event => setTeamId(event.target.value)} disabled={saving}
                className="min-h-10 w-full rounded-md border border-token-subtle bg-[var(--bg-secondary)] px-2 text-token-primary">
                <option value="">仅自己</option>
                {teams?.map(({ team }) => <option key={team.id} value={team.id}>{team.name}</option>)}
              </select>
            </label>
          )}
          {teamError && <p role="status" className="text-sm text-token-secondary">暂时无法读取可见范围。<button type="button" className="ml-1 underline" onClick={() => void open()}>重新读取</button></p>}
          {error && <p role="alert" className="text-sm text-token-secondary">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" onClick={() => void save()} disabled={loadingTeams || teamError || saving}>
              {saving ? '正在发布' : '确认发布到首页'}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)} disabled={saving}>取消</Button>
          </div>
        </div>
      ) : (
        <Button variant={run.videoHome ? 'secondary' : 'primary'} size="sm" onClick={() => void open()} data-qc="publish-video-home">
          <Globe size={14} aria-hidden />{run.videoHome ? '调整可见范围' : '发布到首页'}
        </Button>
      )}
    </div>
  );
}
