import { useState } from 'react';
import { Replace } from 'lucide-react';
import { useAuthStore } from '@/stores/authStore';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import { getSiteTextFragments, changeSiteText } from '@/services/real/webPages';
import type { HostedReview } from '../web-hosting/useHostedReview';
import { MicroReplace } from './MicroReplace';

/** 编辑者无需先为访客开启问答，也能在更多菜单中直接改字。 */
export function useSiteTextEdit(review: HostedReview, enabled: boolean, hidePanels: () => void) {
  const [editing, setEditing] = useState(false);
  const canWrite = useAuthStore(s => hasEffectivePermission(s.permissions, 'web-pages.write', s.isRoot));
  const available = enabled && canWrite && !review.historical;
  return {
    menu: available && <button type="button" role="menuitem" className="share-topbar-btn"
      disabled={review.loading || review.uploading} onClick={() => setEditing(true)}><Replace size={15}/>微替换</button>,
    dialog: available && editing && review.site && <SiteMicroReplace review={review}
      siteId={review.site.id} title={review.site.title} standaloneClose={() => setEditing(false)}
      setAskOpen={open => { if (!open) hidePanels(); }} />,
  };
}

export function SiteMicroReplace({ review, siteId, title, setAskOpen, standaloneClose }: {
  standaloneClose?: () => void;
  review: HostedReview; siteId: string; title: string; setAskOpen: (open: boolean) => void;
}) {
  const canGenerate = useAuthStore(s => hasEffectivePermission(s.permissions, 'ai-toolbox.use', s.isRoot));
  const canWrite = useAuthStore(s => hasEffectivePermission(s.permissions, 'web-pages.write', s.isRoot));
  if (!canWrite || review.historical) return null;
  const bridge = review.annotations;
  return <MicroReplace key={siteId} title={title} web startOpen={!!standaloneClose} standaloneClose={standaloneClose} disabled={review.loading || review.uploading}
    canGenerate={canGenerate}
    pickOnPage={bridge.ready ? picked => {
      setAskOpen(false);
      return bridge.selectForEdit(anchor => {
        setAskOpen(true);
        picked(anchor ? anchor.text || anchor.elementText : null);
      });
    } : undefined}
    load={async () => {
      const result = await getSiteTextFragments(siteId);
      if (!result.success) throw new Error(result.error?.message || '无法读取网页，请刷新重试。');
      const { contentVersion, fragments } = result.data;
      return {
        fragments,
        apply: async (fragment, start, end, replacement) => {
          const saved = await changeSiteText(siteId, {
            contentVersion, offset: fragment.offset, original: fragment.text,
            replacement: fragment.text.slice(0, start) + replacement + fragment.text.slice(end),
          });
          if (!saved.success) throw new Error(saved.error?.message || '网页保存未完成。');
          review.acceptPublished(saved.data.site);
          const revision = saved.data.revision;
          return async () => {
            if (!revision.publishedContentVersion) throw new Error('无法确认当前网页版本，请查看版本记录。');
            const restored = await changeSiteText(siteId, {
              contentVersion: revision.publishedContentVersion, undoRevisionId: revision.id,
            });
            if (!restored.success) throw new Error(restored.error?.message || '网页撤回未完成。');
            review.acceptPublished(restored.data.site);
          };
        },
      };
    }} />;
}
