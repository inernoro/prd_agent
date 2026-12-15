import { useState } from 'react';
import { Replace } from 'lucide-react';
import { useAuthStore } from '@/stores/authStore';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import {
  getSiteTextFragments, getRevisionPrivateSources, prepareSiteTextChange, publishHostedSiteRevision,
  rejectHostedSiteRevision,
} from '@/services/real/webPages';
import { runWithPrivateSourceGate, usePrivateSourceConfirmStore } from '../web-hosting/privateSourceConfirm';
import type { HostedReview } from '../web-hosting/useHostedReview';
import { MicroReplace } from './MicroReplace';

export async function publishTextChange(siteId: string, body: Parameters<typeof prepareSiteTextChange>[1]) {
  const prepared = await prepareSiteTextChange(siteId, body);
  if (!prepared.success) throw new Error(prepared.error?.message || '无法创建修改版本。');
  if (!('draftRevisionId' in prepared.data)) return prepared.data;
  const { draftRevisionId } = prepared.data;
  const gated = await runWithPrivateSourceGate({
    inspect: () => getRevisionPrivateSources(siteId, draftRevisionId),
    run: fingerprint => publishHostedSiteRevision(siteId, draftRevisionId, fingerprint),
    actionLabel: 'undoRevisionId' in body ? '撤回微替换' : '确认替换',
  });
  if (gated.status !== 'done') {
    const rejected = await rejectHostedSiteRevision(siteId, draftRevisionId);
    throw new Error(rejected.success ? '已取消发布，网页内容未变。' : '已取消发布，草稿仍在版本记录中。');
  }
  if (!gated.res.success) throw new Error(gated.res.error?.message || '网页发布未完成。');
  return gated.res.data;
}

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
  // 原生模态框会锁住下层页面，确认私有资料时暂时让出焦点并保留改写状态。
  const confirming = usePrivateSourceConfirmStore(s => !!s.current);
  if (!canWrite || review.historical) return null;
  const bridge = review.annotations;
  return <MicroReplace key={siteId} title={title} web startOpen={!!standaloneClose} standaloneClose={standaloneClose} disabled={review.loading || review.uploading}
    canGenerate={canGenerate} suspended={confirming}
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
        reader: { source: { kind: 'web', id: siteId }, version: contentVersion },
        apply: async (fragment, start, end, replacement) => {
          const saved = await publishTextChange(siteId, {
            contentVersion, offset: fragment.offset, original: fragment.text,
            replacement: fragment.text.slice(0, start) + replacement + fragment.text.slice(end),
          });
          review.acceptPublished(saved.site);
          const revision = saved.revision;
          return async () => {
            if (!revision.publishedContentVersion) throw new Error('无法确认当前网页版本，请查看版本记录。');
            const restored = await publishTextChange(siteId, {
              contentVersion: revision.publishedContentVersion, undoRevisionId: revision.id,
            });
            review.acceptPublished(restored.site);
          };
        },
      };
    }} />;
}
