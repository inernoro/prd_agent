import { FolderArtwork } from '@/components/design/FolderArtwork';
import { useEffect, useState } from 'react';
import { Button } from '@/components/design/Button';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { formatDate } from '@/lib/dateUtils';
import { listMarketplaceSkillProjects } from '@/services';
import type { MarketplaceSkillDto, MarketplaceSkillProject } from '@/services/contracts/marketplaceSkills';

export function SkillProjectsDialog({ skill, onClose }: { skill: MarketplaceSkillDto; onClose: () => void }) {
  const [projects, setProjects] = useState<MarketplaceSkillProject[]>([]);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void listMarketplaceSkillProjects({ id: skill.id, offset }).then(res => {
      if (!active) return;
      if (res.success && res.data) {
        setProjects(previous => {
          if (offset === 0) return res.data.items;
          const seen = new Set(previous.map(project => project.projectName));
          return [...previous, ...res.data.items.filter(project => !seen.has(project.projectName))];
        });
        setHasMore(res.data.hasMore);
      } else {
        setError(res.error?.message || '项目列表加载失败');
      }
    }).catch(() => { if (active) setError('项目列表加载失败'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [skill.id, offset, attempt]);

  return (
    <ResponsiveDialog open onOpenChange={open => { if (!open) onClose(); }} title="使用项目" maxWidth={540} mobileHeight="full"
      description={`${skill.title} · 已登记项目的最近获取版本和时间`}
      contentStyle={{ maxHeight: 'min(520px, 85dvh)' }}
      content={(
        <>
          <ul className="mkt-project-rows">
            {projects.map(project => (
              <li key={project.projectName} className="mkt-project-row">
                <FolderArtwork identity={project.projectName} compact />
                <div className="min-w-0">
                  <div className="mkt-project-name">{project.projectName}</div>
                  <div className="mkt-project-meta">
                    <span>{project.version ? project.version.replace(/^v?/i, 'v') : '版本未标注'}</span>
                    <time dateTime={project.lastDownloadedAt}>{formatDate(project.lastDownloadedAt, 'YYYY-MM-DD HH:mm')}</time>
                  </div>
                </div>
              </li>
            ))}
          </ul>
          {loading && <p className="mkt-activity-status animate-pulse" role="status">正在加载项目…</p>}
          {error && <p className="mkt-activity-status" role="status">{error} <Button size="xs" onClick={() => setAttempt(attempt + 1)}>重试</Button></p>}
          {!loading && !error && projects.length === 0 && <p className="mkt-activity-status">下载技能时填写项目名后，项目会显示在这里。</p>}
        </>
      )}
      actions={hasMore && <Button size="sm" disabled={loading || Boolean(error)} onClick={() => setOffset(offset + 25)}>加载更多项目</Button>} />
  );
}
