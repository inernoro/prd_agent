import type { MarketplaceSkill } from '@/lib/marketplaceTypes';
import type { MarketplaceSkillPickDto } from '@/services/contracts/marketplaceSkills';

const DAY = 24 * 60 * 60 * 1000;
/** 「最近」只说最近的事；两个月前的上架放在这里，反而让人觉得没人来 */
const RECENT_WINDOW = 60 * DAY;

export interface SkillEvent { skill: MarketplaceSkill; at: string; kind: '上架' | '更新' }

/**
 * 市场顶上那两栏放什么，全部来自真实数据：
 * 左边先放管理员的推荐；没人推荐时放下载最多的，并照实叫「大家在用」。
 * 右边是同事最近上架或更新的技能，每个技能一行。
 */
export function buildHighlights(skills: MarketplaceSkill[], picks: MarketplaceSkillPickDto[], now = Date.now(), limit = 3) {
  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  const picked = picks.flatMap((pick) => {
    const skill = byId.get(pick.skillId);
    return skill ? [{ skill, pick }] : [];
  }).slice(0, limit);
  const popular = picked.length ? [] : skills.filter((skill) => skill.downloadCount > 0)
    .sort((a, b) => b.downloadCount - a.downloadCount).slice(0, limit);
  const recent = skills.flatMap<SkillEvent & { time: number }>((skill) => {
    if (skill.ownerUserId === 'official' || !skill.ownerUserName) return [];
    const created = Date.parse(skill.createdAt);
    const updated = Date.parse(skill.contentUpdatedAt ?? '');
    const isUpdate = updated - created > 60_000;
    const time = isUpdate ? updated : created;
    if (!(now - time < RECENT_WINDOW)) return [];
    return [{ skill, time, at: isUpdate ? skill.contentUpdatedAt! : skill.createdAt, kind: isUpdate ? '更新' : '上架' }];
  }).sort((a, b) => b.time - a.time).slice(0, limit);
  return { picked, popular, recent };
}
