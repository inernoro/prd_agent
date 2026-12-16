import { useState } from 'react';
import { Replace } from 'lucide-react';
import { useAuthStore } from '@/stores/authStore';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import {
  getSiteTextFragments, getRevisionPrivateSources, prepareSiteTextChange, publishHostedSiteRevision,
  rejectHostedSiteRevision,
} from '@/services/real/webPages';
import { runWithPrivateSourceGate } from '../web-hosting/privateSourceConfirm';
import type { HostedReview } from '../web-hosting/useHostedReview';
import type { EditOptions } from './MicroReplace';

export async function publishTextChange(siteId: string, body: Parameters<typeof prepareSiteTextChange>[1]) {
  const prepared = await prepareSiteTextChange(siteId, body);
  if (!prepared.success) throw new Error(prepared.error?.message || '无法创建修改版本。');
  if (!('draftRevisionId' in prepared.data)) return prepared.data;
  const { draftRevisionId } = prepared.data;
  const gated = await runWithPrivateSourceGate({
    inspect: () => getRevisionPrivateSources(siteId, draftRevisionId),
    run: fingerprint => publishHostedSiteRevision(siteId, draftRevisionId, fingerprint),
    actionLabel: 'undoRevisionId' in body ? '撤回微替换' : '替换并发布',
  });
  if (gated.status !== 'done') {
    const rejected = await rejectHostedSiteRevision(siteId, draftRevisionId);
    throw new Error(rejected.success ? '已取消发布，网页内容未变。' : '已取消发布，草稿仍在版本记录中。');
  }
  if (!gated.res.success) throw new Error(gated.res.error?.message || '网页发布未完成。');
  return gated.res.data;
}

/** 更多菜单和问答里的入口复用同一份编辑状态。手机点选时才让出正文。 */
export function useSiteTextEdit(review: HostedReview, enabled: boolean, narrow: boolean, setOpen: (visible: boolean) => void) {
  const [request, setRequest] = useState(0);
  const canGenerate = useAuthStore(s => hasEffectivePermission(s.permissions, 'ai-toolbox.use', s.isRoot));
  const canWrite = useAuthStore(s => s.isAuthenticated && hasEffectivePermission(s.permissions, 'web-pages.write', s.isRoot));
  const siteId = review.site?.id;
  const bridge = review.annotations;
  const edit: EditOptions | undefined = enabled && canWrite && !review.historical && siteId ? {
    sourceKey: siteId, web: true, canGenerate, disabled: review.loading || review.uploading,
    openRequest: request, reveal: narrow ? undefined : bridge.revealText,
    pickOnPage: bridge.ready ? picked => {
      if (narrow) setOpen(false);
      return bridge.selectForEdit((anchor, locate) => {
        if (narrow) setOpen(true);
        picked(anchor ? anchor.text || anchor.elementText : null, narrow ? undefined : locate);
      });
    } : undefined,
    load: async () => {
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
          const { id, publishedContentVersion } = saved.revision;
          return {
            version: publishedContentVersion ?? undefined,
            undo: async expected => {
              const restored = await publishTextChange(siteId, { contentVersion: expected, undoRevisionId: id });
              review.acceptPublished(restored.site);
              return restored.revision.publishedContentVersion ?? undefined;
            },
          };
        },
      };
    },
  } : undefined;
  return {
    edit,
    menu: edit && <button type="button" role="menuitem" className="share-topbar-btn"
      disabled={edit.disabled} onClick={() => { setOpen(true); setRequest(n => n + 1); }}>
      <Replace size={15}/>微替换
    </button>,
  };
}
