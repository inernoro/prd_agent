import { describe, expect, it } from 'vitest';
import type { SubmissionDetail } from '@/services/real/submissions';
import { alternateWorkImage, submissionAssets } from './submissionMedia';

const detail: SubmissionDetail = {
  submission: {
    id: 'submission', title: '公开作品', imageAssetId: 'chosen', coverUrl: '/cover', coverWidth: 20, coverHeight: 20,
    contentType: 'visual', ownerUserName: '作者', ownerUserId: 'u', createdAt: '', likeCount: 0, viewCount: 0, likedByMe: false,
  },
  relatedAssets: ['latest', 'chosen'].map((id) => ({ id, url: '/' + id, width: 10, height: 10, createdAt: '' })),
};

describe('首页和广场按点击的作品打开', () => {
  it('按投稿图片编号定位，不误开工作区最后一张，保留文章配图顺序', () => {
    expect(submissionAssets(detail).map((item) => item.id)).toEqual(['chosen', 'latest']);
    const article = { ...detail, submission: { ...detail.submission, contentType: 'literary' as const } };
    expect(submissionAssets(article).map((item) => item.id)).toEqual(['latest', 'chosen']);
  });
  it('超出关联图片上限时保留原投稿封面，旧数据能按封面定位', () => {
    expect(submissionAssets({ ...detail, relatedAssets: [] })[0].url).toBe('/cover');
    const submission = { ...detail.submission, imageAssetId: undefined, coverUrl: '/chosen' };
    expect(submissionAssets({ ...detail, submission }).map((item) => item.id)).toEqual(['chosen', 'latest']);
  });
  it('只对两处配置中的公开作品读取同一文件', () => {
    const current = 'https://new.example';
    const old = 'https://old.example';
    const key = '/data/visual-agent/img/id-7.jpg';
    expect(alternateWorkImage(old + key, current, old)).toBe(current + key);
    expect(alternateWorkImage(current + key, current, old)).toBe(old + key);
    for (const url of [old + key + '?x=1', old + key + '#a', old + '/other.jpg', 'https://outside.example' + key]) {
      expect(alternateWorkImage(url, current, old)).toBeNull();
    }
    expect(alternateWorkImage(old + key, '', old)).toBeNull();
  });
});
