import { useState } from 'react';
import type { MarketplaceSkill } from '@/lib/marketplaceTypes';
import type { MarketplaceSkillPickDto } from '@/services/contracts/marketplaceSkills';
import { PersonAvatar } from '@/components/ui/PersonAvatar';
import { PersonLine } from '@/components/ui/PersonLine';
import { buildHighlights } from './buildHighlights';
import { SkillDetailModal } from './SkillDetailModal';
import { SkillGlyph } from './SkillGlyph';

/** 市场顶上的两栏：有人推荐什么，大家最近上架了什么。哪一栏没内容就不出现。 */
export function MarketplaceHighlights({ skills, picks }: { skills: MarketplaceSkill[]; picks: MarketplaceSkillPickDto[] }) {
  const [opened, setOpened] = useState<MarketplaceSkill | null>(null);
  const { picked, popular, recent } = buildHighlights(skills, picks);
  const left = picked.length ? picked : popular.map((skill) => ({ skill, pick: null }));
  if (!left.length && !recent.length) return null;

  return (
    <div className="mkt-highlights">
      {left.length > 0 && (
        <section aria-label={picked.length ? '推荐' : '大家在用'}>
          <h2>{picked.length ? '推荐' : '大家在用'}</h2>
          <ul>
            {left.map(({ skill, pick }) => (
              <li key={skill.id}>
                <button type="button" className="mkt-pick" onClick={() => setOpened(skill)} title={pick ? `${pick.pickedByName}：${pick.reason}` : skill.description}>
                  <span className="mkt-pick-icon"><SkillGlyph seed={skill.ownerUserId === 'official' ? skill.id : skill.title} /></span>
                  <span className="mkt-pick-text"><b>{skill.title}</b><span>{pick ? pick.reason : skill.description}</span></span>
                  {pick
                    ? <span className="mkt-pick-by"><PersonAvatar name={pick.pickedByName} file={pick.pickedByAvatar} size={18} />{pick.pickedByName}</span>
                    : <span className="mkt-pick-by">下载 {skill.downloadCount}</span>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {recent.length > 0 && (
        <section aria-label="最近">
          <h2>最近</h2>
          <ul>
            {recent.map(({ skill, at, kind }) => (
              <li key={skill.id}>
                <PersonLine name={skill.ownerUserName} avatar={skill.ownerUserAvatar} at={at} title={`${skill.ownerUserName}${kind}了${skill.title}`} onClick={() => setOpened(skill)}>
                  {kind}了「{skill.title}」
                </PersonLine>
              </li>
            ))}
          </ul>
        </section>
      )}
      {opened && <SkillDetailModal open skill={opened} onClose={() => setOpened(null)} />}
    </div>
  );
}
