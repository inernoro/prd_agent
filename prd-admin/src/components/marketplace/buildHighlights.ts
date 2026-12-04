import type { MarketplaceSkill } from '@/lib/marketplaceTypes';
import type { MarketplaceSkillPickDto } from '@/services/contracts/marketplaceSkills';

export interface SkillEvent { skill: MarketplaceSkill; at: string; kind: '上架' | '更新' }

/**
 * 市场顶上那两栏放什么，全部来自真实数据：
 * 左边先放管理员的推荐；没人推荐时放下载最多的，并照实叫「大家在用」。
 * 右边是同事最近上架或更新的技能，每人只留最新一件，时间照实写。
 */
export function buildHighlights(skills: MarketplaceSkill[], picks: MarketplaceSkillPickDto[], limit = 3) {
  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  const picked = picks.flatMap((pick) => {
    const skill = byId.get(pick.skillId);
    return skill ? [{ skill, pick }] : [];
  }).slice(0, limit);
  const popular = picked.length ? [] : skills.filter((skill) => skill.downloadCount > 0)
    .sort((a, b) => b.downloadCount - a.downloadCount).slice(0, limit);
  const people = new Set<string>();
  const recent = skills.flatMap<SkillEvent & { time: number }>((skill) => {
    if (skill.ownerUserId === 'official' || !skill.ownerUserName) return [];
    const created = Date.parse(skill.createdAt);
    const updated = Date.parse(skill.contentUpdatedAt ?? '');
    const isUpdate = updated - created > 60_000;
    const time = isUpdate ? updated : created;
    if (!Number.isFinite(time)) return [];
    return [{ skill, time, at: isUpdate ? skill.contentUpdatedAt! : skill.createdAt, kind: isUpdate ? '更新' : '上架' }];
  }).sort((a, b) => b.time - a.time)
    .filter((event) => !people.has(event.skill.ownerUserId) && people.add(event.skill.ownerUserId))
    .slice(0, limit);
  return { picked, popular, recent };
}
