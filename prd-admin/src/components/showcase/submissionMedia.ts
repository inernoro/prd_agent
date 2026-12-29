import type { RelatedAsset, SubmissionDetail } from '@/services/real/submissions';

/** 视觉投稿的关联列表按工作区倒序且有数量上限，第一张不一定是点开的作品。 */
export function submissionAssets({ submission, relatedAssets }: SubmissionDetail): RelatedAsset[] {
  if (submission.contentType === 'literary') return relatedAssets;
  const { imageAssetId, coverUrl, coverWidth, coverHeight, prompt, createdAt } = submission;
  let index = relatedAssets.findIndex((asset) => asset.id === imageAssetId);
  if (index < 0 && coverUrl) index = relatedAssets.findIndex((asset) => asset.url === coverUrl);
  if (index > 0) return [relatedAssets[index], ...relatedAssets.slice(0, index), ...relatedAssets.slice(index + 1)];
  if (index === 0 || !coverUrl) return relatedAssets;
  return [{ id: imageAssetId || submission.id, url: coverUrl, width: coverWidth, height: coverHeight, prompt, createdAt }, ...relatedAssets];
}

/** 只在两处已配置的公开图床之间重读同一作品文件。外链、带签名的链接和其他目录保持原样。 */
export function alternateWorkImage(src: string, current: string, legacy: string): string | null {
  const bases = [current, legacy].map((base) => base?.trim().replace(/\/+$/, ''));
  if (!bases[0] || !bases[1] || bases[0] === bases[1]) return null;
  try {
    if (bases.some((base) => {
      const url = new URL(base);
      return url.protocol !== 'https:' || url.username || url.password || url.search || url.hash;
    })) return null;
  } catch { return null; }
  const index = bases.findIndex((base) => src.startsWith(base + '/'));
  if (index < 0) return null;
  const key = src.slice(bases[index].length);
  if (!/^\/data\/(?:visual-agent|literary-agent|image-master)\/img\/[a-z0-9_-]+\.(?:png|jpe?g|webp|gif|avif)$/i.test(key)) return null;
  return bases[1 - index] + key;
}
