import { useEffect, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { useAuthStore } from '@/stores/authStore';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import {
  getSiteTextFragments, getRevisionPrivateSources, prepareSiteTextChange, publishHostedSiteRevision,
  rejectHostedSiteRevision,
} from '@/services/real/webPages';
import { runWithPrivateSourceGate } from '../web-hosting/privateSourceConfirm';
import type { HostedReview } from '../web-hosting/useHostedReview';
import type { TextHit } from './rewriteSelection';
import type { EditOptions } from './MicroReplace';

export async function publishTextChange(siteId: string, body: Parameters<typeof prepareSiteTextChange>[1]) {
  const prepared = await prepareSiteTextChange(siteId, body);
  if (!prepared.success) throw new Error(prepared.error?.message || '无法创建修改版本。');
  if (!('draftRevisionId' in prepared.data)) return prepared.data;
  const { draftRevisionId } = prepared.data;
  const gated = await runWithPrivateSourceGate({
    inspect: () => getRevisionPrivateSources(siteId, draftRevisionId),
    run: fingerprint => publishHostedSiteRevision(siteId, draftRevisionId, fingerprint),
    actionLabel: 'undoRevisionId' in body ? '撤回 AI 改写' : '替换并发布',
  });
  if (gated.status !== 'done') {
    const rejected = await rejectHostedSiteRevision(siteId, draftRevisionId);
    throw new Error(rejected.success ? '已取消发布，网页内容未变。' : '已取消发布，草稿仍在版本记录中。');
  }
  if (!gated.res.success) throw new Error(gated.res.error?.message || '网页发布未完成。');
  return gated.res.data;
}

/** 更多菜单和问答里的入口复用同一份编辑状态。手机点选时才让出正文。 */
export function useSiteTextEdit(review: HostedReview, enabled: boolean, mountEditor: () => void, onShowSource?: () => void) {
  const [request, setRequest] = useState<{ siteId: string; hit?: TextHit }>();
  const [editing, setEditing] = useState(false);
  const wasEditing = useRef(false);
  useEffect(() => {
    // 问答开关或版本切换可能重挂载面板。已结束的外部点选不再重放。
    if (wasEditing.current && !editing) setRequest(undefined);
    wasEditing.current = editing;
  }, [editing]);
  const canGenerate = useAuthStore(s => hasEffectivePermission(s.permissions, 'ai-toolbox.use', s.isRoot));
  const canWrite = useAuthStore(s => s.isAuthenticated && hasEffectivePermission(s.permissions, 'web-pages.write', s.isRoot));
  const siteId = review.site?.id;
  const bridge = review.annotations;
  const edit: EditOptions | undefined = enabled && canWrite && !review.historical && siteId ? {
    sourceKey: siteId, web: true, canGenerate, disabled: review.loading || review.uploading,
    openRequest: request?.siteId === siteId ? request : undefined,
    initialHit: request?.siteId === siteId ? request.hit : undefined,
    startOpen: request?.siteId === siteId && !!request.hit,
    onEditingChange: setEditing, onShowSource, reveal: bridge.revealText,
    pickOnPage: bridge.ready ? picked => bridge.selectForEdit((anchor, locate, occurrence, choice) => {
      picked(anchor ? { text: (anchor.text || anchor.elementText).trim(), locate, occurrence, choice } : null);
    }) : undefined,
    load: async () => {
      const result = await getSiteTextFragments(siteId);
      if (!result.success) throw new Error(result.error?.message || '无法读取网页，请刷新重试。');
      const { contentVersion, fragments } = result.data;
      return {
        fragments, choices: result.data.choices,
        reader: { source: { kind: 'web', id: siteId }, version: contentVersion },
        apply: async (fragment, start, end, replacement) => {
          const group = fragment.choice;
          const saved = await publishTextChange(siteId, group ? {
            contentVersion, offset: group.offset,
            choice: { first: group.first, count: group.labels.length, from: group.type, to: group.type === 'radio' ? 'checkbox' : 'radio' },
          } : {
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
  const allowSelection = !!edit && !editing && !edit.disabled;
  const { setCanRewrite } = bridge;
  useEffect(() => {
    setCanRewrite(allowSelection);
    return () => setCanRewrite(false);
  }, [allowSelection, setCanRewrite]);
  const open = (hit?: TextHit) => {
    if (!siteId || !edit || edit.disabled || editing) return;
    setRequest({ siteId, hit });
    // 更多菜单只负责首次挂载，不把原来收起的提问栏展开。
    mountEditor();
  };
  return {
    edit, editing, onRewrite: allowSelection ? () => {
      const hit = bridge.selectedForEdit();
      if (hit) open(hit);
    } : undefined,
    menu: edit && <button type="button" role="menuitem" className="share-topbar-btn"
      disabled={edit.disabled || editing} onClick={() => open()}>
      <Sparkles size={15}/>AI 改写
    </button>,
  };
}
