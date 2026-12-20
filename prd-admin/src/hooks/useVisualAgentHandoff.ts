import { useEffect, useState } from 'react';
import { prepareVisualUpload, requireVisualAsset } from '@/lib/visualUpload';
import { parseVisualAgentHandoff, takeVisualReference, type ParsedVisualAgentHandoff } from '@/lib/visualAgentHandoff';
import { toast } from '@/lib/toast';
import { uploadVisualAgentWorkspaceAsset } from '@/services';
import type { ImageAsset } from '@/services/contracts/visualAgent';

type Transfer = {
  workspaceId: string;
  handoff: ParsedVisualAgentHandoff;
  status: 'uploading' | 'ready' | 'failed';
  asset?: ImageAsset;
};

async function uploadReference(workspaceId: string, handoff: ParsedVisualAgentHandoff, original: File) {
  const prepared = await prepareVisualUpload(original, handoff.imageSize);
  return requireVisualAsset(await uploadVisualAgentWorkspaceAsset({
    id: workspaceId,
    ...prepared,
    idempotencyKey: `home_ref_${workspaceId}`,
  }));
}

/** 两个编辑器只消费一次交接包。未拿到原图或上传失败时保留提示词，禁止自动生成。 */
export function useVisualAgentHandoff(workspaceId: string) {
  const [transfer, setTransfer] = useState<Transfer | null>(null);
  useEffect(() => {
    if (!workspaceId) return;
    const key = `visual_agent_init_${workspaceId}`;
    try {
      const stored = sessionStorage.getItem(key);
      if (!stored) return;
      sessionStorage.removeItem(key);
      const handoff = parseVisualAgentHandoff(stored);
      if (!handoff?.prompt.text) return;
      if (!handoff.hasLocalImage) {
        setTransfer({ workspaceId, handoff, status: 'ready' });
        return;
      }
      const file = takeVisualReference(workspaceId);
      if (!file) {
        setTransfer({ workspaceId, handoff, status: 'failed' });
        return;
      }
      setTransfer({ workspaceId, handoff, status: 'uploading' });
      void uploadReference(workspaceId, handoff, file).then(asset => {
        const ready = {
          ...handoff,
          assetId: asset.id,
          imageSize: asset.width && asset.height ? { w: asset.width, h: asset.height } : handoff.imageSize,
          prompt: { ...handoff.prompt, inlineImage: { src: asset.url, name: file.name || '参考图' } },
        };
        setTransfer(prev => prev?.handoff === handoff ? { workspaceId, handoff: ready, status: 'ready', asset } : prev);
      }).catch(() => {
        setTransfer(prev => prev?.handoff === handoff ? { ...prev, status: 'failed' } : prev);
      });
    } catch {
      toast.error('无法读取首页输入，这次没有发送');
    }
  }, [workspaceId]);
  return transfer?.workspaceId === workspaceId ? transfer : null;
}
