import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Button } from '@/components/design/Button';
import type { MarketplaceSkill } from '@/lib/marketplaceTypes';
import type { MarketplaceSkillPickDto } from '@/services/contracts/marketplaceSkills';
import { PersonAvatar } from '@/components/ui/PersonAvatar';
import { PersonLine } from '@/components/ui/PersonLine';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { buildHighlights } from './buildHighlights';
import { SkillDetailModal } from './SkillDetailModal';
import { SkillGlyph } from './SkillGlyph';

/** 市场顶上的两栏：有人推荐什么，大家最近上架了什么。哪一栏没内容就不出现。 */
export function MarketplaceHighlights({ skills, picks, downloadingId, onDownload }: {
  skills: MarketplaceSkill[];
  picks: MarketplaceSkillPickDto[];
  downloadingId: string | null;
  onDownload: (id: string) => Promise<void>;
}) {
  const [opened, setOpened] = useState<MarketplaceSkill | null>(null);
  const [expanded, setExpanded] = useState<'left' | 'recent' | null>(null);
  const previewLimit = useIsMobile() ? 2 : 3;
  const { picked, popular, recent } = buildHighlights(skills, picks, skills.length);
  const left = picked.length ? picked : popular.map((skill) => ({ skill, pick: null }));
  const leftTitle = picked.length ? '推荐' : '大家在用';
  if (!left.length && !recent.length) return null;

  const openSkill = (skill: MarketplaceSkill) => {
    setExpanded(null);
    setOpened(skill);
  };

  const leftRows = (limit: number) => (
    <ul className="mkt-highlight-list">
      {left.slice(0, limit).map(({ skill, pick }) => (
        <li key={skill.id}>
          <button type="button" className="mkt-pick" onClick={() => openSkill(skill)} title={pick ? `${pick.pickedByName}：${pick.reason}` : skill.description}>
            <span className="mkt-pick-icon"><SkillGlyph seed={skill.ownerUserId === 'official' ? skill.id : skill.title} /></span>
            <span className="mkt-pick-text"><b>{skill.title}</b><span>{pick ? pick.reason : skill.description}</span></span>
            {pick
              ? <span className="mkt-pick-by"><PersonAvatar name={pick.pickedByName} file={pick.pickedByAvatar} size={18} />{pick.pickedByName}</span>
              : <span className="mkt-pick-by">下载 {skill.downloadCount}</span>}
          </button>
        </li>
      ))}
    </ul>
  );

  const recentRows = (limit: number) => (
    <ul className="mkt-highlight-list">
      {recent.slice(0, limit).map(({ skill, at, kind }) => (
        <li key={skill.id}>
          <PersonLine name={skill.ownerUserName} avatar={skill.ownerUserAvatar} at={at} title={`${skill.ownerUserName}${kind}了${skill.title}`} onClick={() => openSkill(skill)}>
            {kind}了「{skill.title}」
          </PersonLine>
        </li>
      ))}
    </ul>
  );

  const heading = (title: string, count: number, section: 'left' | 'recent') => (
    <div className="mkt-highlight-heading">
      <h2>{title}</h2>
      {count > previewLimit && (
        <Button size="xs" variant="ghost" className="mkt-highlight-more" aria-label={`${title} · 更多`} onClick={() => setExpanded(section)}>
          更多 <ChevronRight size={13} aria-hidden="true" />
        </Button>
      )}
    </div>
  );

  return (
    <div className="mkt-highlights">
      {left.length > 0 && (
        <section aria-label={leftTitle}>
          {heading(leftTitle, left.length, 'left')}
          {leftRows(previewLimit)}
        </section>
      )}
      {recent.length > 0 && (
        <section aria-label="最近">
          {heading('最近', recent.length, 'recent')}
          {recentRows(previewLimit)}
        </section>
      )}
      {expanded && (
        <ResponsiveDialog open onOpenChange={open => { if (!open) setExpanded(null); }}
          title={expanded === 'left' ? leftTitle : '最近'} maxWidth={680} mobileHeight="full"
          contentStyle={{ maxHeight: 'min(600px, 85dvh)' }}
          content={expanded === 'left' ? leftRows(left.length) : recentRows(recent.length)} />
      )}
      {opened && <SkillDetailModal open skill={opened} downloading={downloadingId === opened.id}
        onDownload={() => onDownload(opened.id)} onClose={() => setOpened(null)} />}
    </div>
  );
}
