import type { MarketplaceSkill, MixedMarketplaceItem } from '@/lib/marketplaceTypes';
import { systemDialog } from '@/lib/systemDialog';

/** 各类配置的字段不同，市场两种卡片共用这里的取值。 */

export function getCoverImageUrl(item: MixedMarketplaceItem): string | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const d = item.data as any;
  if (item.type === 'skill') return (d.coverImageUrl as string) || null;
  if (item.type === 'refImage') return (d.imageUrl as string) || null;
  if (item.type === 'watermark') return (d.previewUrl as string) || null;
  return null;
}

export function getDescriptionText(item: MixedMarketplaceItem): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const d = item.data as any;
  if (item.type === 'skill') return (d.description as string) || '';
  if (item.type === 'prompt') return ((d.content as string) || '').slice(0, 120);
  if (item.type === 'refImage') return (d.prompt as string) || '';
  if (item.type === 'watermark') return (d.text as string) || '';
  return '';
}

export function getTags(item: MixedMarketplaceItem): string[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((item.data as any).tags as string[]) || [];
}

export function getShareCount(item: MixedMarketplaceItem): number {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const d = item.data as any;
  return Number(d.shareCount ?? d.shareLinkCount ?? 0);
}

export function getDownloadCount(item: MixedMarketplaceItem): number {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const d = item.data as any;
  return Number(d.downloadCount ?? d.forkCount ?? 0);
}

export function getPreviewLink(item: MixedMarketplaceItem): { url: string; isHosted: boolean } | null {
  if (item.type !== 'skill') return null;
  const d = item.data as MarketplaceSkill;
  if (!d.previewUrl) return null;
  return { url: d.previewUrl, isHosted: d.previewSource === 'hosted_site' };
}

/** 下载前给配置起名；取消返回 null，留空沿用原名。 */
export async function promptForkName(displayName: string): Promise<string | null> {
  const name = await systemDialog.prompt({
    title: '拿来吧',
    message: '请为下载的配置命名',
    defaultValue: displayName,
    placeholder: '输入配置名称',
  });
  return name === null ? null : name || displayName;
}
