/* 占位：正式实现向服务端取网页正文再注入 base 地址，预览容器不允许改 base。这里直接给演示网页，缩略图组件本身仍是正式实现 */
import { demoHtml, demoSites } from '../fixtures';

export interface SitePreviewHtmlSite {
  id: string; siteUrl: string; entryFile?: string; wrappedAssetType?: string | null; pdfAssetUrl?: string; pdfFilePaths?: readonly string[];
  contentShape?: 'self-contained-html' | 'multi-file'; requiresPreviewBridge?: boolean; shareAccess?: { token: string; password?: string };
}
export function useSitePreviewHtml(site: SitePreviewHtmlSite | null, enabled: boolean) {
  const found = enabled ? demoSites.find(s => s.id === site?.id) : undefined;
  return { srcDoc: found ? demoHtml(found) : null, error: null, loading: false, retry: () => undefined };
}
