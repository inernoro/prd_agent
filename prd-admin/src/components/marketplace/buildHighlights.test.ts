import { describe, expect, it } from 'vitest';
import type { MarketplaceSkill } from '@/lib/marketplaceTypes';
import { buildHighlights } from './buildHighlights';

const skill = (id: string, extra: Partial<MarketplaceSkill> = {}) => ({
  id, title: id, ownerUserId: 'u', ownerUserName: '林晓', downloadCount: 0, createdAt: '2026-12-01T00:00:00Z', ...extra,
}) as MarketplaceSkill;
const pick = (skillId: string) => ({ skillId, reason: '好用', pickedByName: '周远', pickedAt: '2026-12-03T00:00:00Z' });

describe('市场顶上的推荐和最近', () => {
  it('有人推荐就放推荐，已经下架的不放，没人推荐才用下载最多的顶上', () => {
    const skills = [skill('a', { downloadCount: 3 }), skill('b', { downloadCount: 9 }), skill('c')];
    expect(buildHighlights(skills, [pick('gone'), pick('a')]).picked.map((item) => item.skill.id)).toEqual(['a']);
    expect(buildHighlights(skills, [pick('a')]).popular).toEqual([]);
    expect(buildHighlights(skills, []).popular.map((item) => item.id)).toEqual(['b', 'a']);
  });

  it('最近按上架或更新时间排序，同一人上传的多个技能分别展示', () => {
    const { recent } = buildHighlights([
      skill('官方', { ownerUserId: 'official' }), skill('同一个人的旧作', { createdAt: '2026-06-01T00:00:00Z' }),
      skill('新'), skill('改', { ownerUserId: 'v', createdAt: '2026-06-01T00:00:00Z', contentUpdatedAt: '2026-12-03T00:00:00Z' }),
    ], []);
    expect(recent.map((item) => `${item.skill.id}${item.kind}`)).toEqual(['改更新', '新上架', '同一个人的旧作上架']);
  });
});
