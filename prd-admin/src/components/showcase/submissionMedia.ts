import type { RelatedAsset, SubmissionDetail } from '@/services/real/submissions';

/** 视觉投稿的关联列表按工作区倒序且有数量上限，第一张不一定是点开的作品。 */
export function submissionAssets({ submission, relatedAssets }: SubmissionDetail): RelatedAsset[] {
  if (submission.contentType === 'literary' && relatedAssets.length) return relatedAssets;
  const { imageAssetId, coverUrl, coverWidth, coverHeight, prompt, createdAt } = submission;
  let index = relatedAssets.findIndex((asset) => asset.id === imageAssetId);
  if (index < 0 && coverUrl) index = relatedAssets.findIndex((asset) => asset.url === coverUrl);
  if (index > 0) return [relatedAssets[index], ...relatedAssets.slice(0, index), ...relatedAssets.slice(index + 1)];
  if (index === 0 || !coverUrl) return relatedAssets;
  return [{ id: imageAssetId || submission.id, url: coverUrl, width: coverWidth, height: coverHeight, prompt, createdAt }, ...relatedAssets];
}
