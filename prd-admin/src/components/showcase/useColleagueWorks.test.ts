import { describe, expect, it } from 'vitest';
import type { SubmissionItem } from '@/services/real/submissions';
import { pickColleagueWorks } from './useColleagueWorks';

const work = (id: string, ownerUserId: string, activityAt: string, extra: Partial<SubmissionItem> = {}): SubmissionItem => ({
  id, ownerUserId, ownerUserName: ownerUserId, title: id, contentType: 'visual', coverUrl: '', coverWidth: 0, coverHeight: 0,
  likeCount: 0, viewCount: 0, likedByMe: false, createdAt: '2026-01-01T00:00:00Z', activityAt, ...extra,
});

describe('同事最近做的', () => {
  it('不列自己，每人只留最新一件，最近的在前', () => {
    const items = [work('旧', 'a', '2026-12-01T00:00:00Z'), work('我的', 'me', '2026-12-04T00:00:00Z'),
      work('乙', 'b', '2026-12-02T00:00:00Z'), work('新', 'a', '2026-12-03T00:00:00Z')];
    expect(pickColleagueWorks(items, 'me', 5).map((item) => item.id)).toEqual(['新', '乙']);
    expect(pickColleagueWorks(items, 'me', 1).map((item) => item.id)).toEqual(['新']);
  });

  it('没有名字或标题的不列，没取到时是空列表', () => {
    expect(pickColleagueWorks([work('', 'a', ''), work('x', 'b', '', { ownerUserName: ' ' })], undefined, 5)).toEqual([]);
    expect(pickColleagueWorks(undefined, 'me', 5)).toEqual([]);
  });
});
