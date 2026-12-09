import { apiRequest } from '@/services/real/apiClient';
import { api } from '@/services/api';
import type { ReviewPlanHead } from '@/services/real/reviewAgent';
import type { ApiResponse } from '@/types/api';
import { connectSse } from '@/lib/useSseStream';
import type {
  CreateEmergenceTreeContract,
  EmergenceDetail,
  EmergenceHandoff,
  EmergenceLens,
  EmergenceLensKind,
  EmergenceLensList,
  EmergenceSample,
  EmergenceMaterialText,
  EmergenceRun,
  EmergenceTreeSummary,
  EmergenceWork,
  EmergenceWorkKind,
  StartEmergenceRunInput,
  UpdateEmergenceNodeInput,
  UpdateEmergenceTreeInput,
} from '@/services/contracts/emergence';

const e = encodeURIComponent;

/** 说成功却什么都没带回来的，当成没读到。不然页面会一直停在「正在读取」 */
async function need<T>(path: string, options?: Parameters<typeof apiRequest<T>>[1]): Promise<ApiResponse<T>> {
  const result = await apiRequest<T>(path, options);
  return result.success && (result.data === null || typeof result.data !== 'object') ? { success: false, data: null, error: { code: 'EMPTY', message: '服务这会儿没有给出内容，可能正在换新版本，稍后重新读取' } } as unknown as ApiResponse<T> : result;
}

export const createEmergenceTreeReal: CreateEmergenceTreeContract = (input) =>
  need(api.emergence.trees.create(), { method: 'POST', body: input });

export const listEmergenceTreesReal = (page = 1, pageSize = 20, q = '') =>
  need<{ items: EmergenceTreeSummary[]; total: number }>(`${api.emergence.trees.list()}?page=${page}&pageSize=${pageSize}${q ? `&q=${e(q)}` : ''}`);

export const getEmergenceTreeReal = (treeId: string) =>
  need<EmergenceDetail>(api.emergence.trees.detail(e(treeId)));

export const updateEmergenceTreeReal = (treeId: string, body: UpdateEmergenceTreeInput) =>
  need<{ updated: boolean }>(api.emergence.trees.detail(e(treeId)), { method: 'PUT', body });

export const deleteEmergenceTreeReal = (treeId: string) =>
  need<{ deleted: boolean }>(api.emergence.trees.detail(e(treeId)), { method: 'DELETE' });

// ── 材料 ──

export const addEmergenceMaterialsReal = (treeId: string, entryIds: string[]) =>
  need<{ skipped: string[] }>(api.emergence.trees.materials(e(treeId)), { method: 'POST', body: { entryIds } });

export const addEmergenceUploadReal = (treeId: string, title: string, text: string) =>
  need<{ added: boolean }>(api.emergence.trees.uploads(e(treeId)), { method: 'POST', body: { title, text } });

export const removeEmergenceMaterialReal = (treeId: string, materialId: string) =>
  need<{ removed: boolean }>(api.emergence.trees.material(e(treeId), e(materialId)), { method: 'DELETE' });

export const readEmergenceMaterialReal = (treeId: string, materialId: string) =>
  need<EmergenceMaterialText>(api.emergence.trees.material(e(treeId), e(materialId)));

// ── 方向 ──

export const updateEmergenceNodeReal = (nodeId: string, body: UpdateEmergenceNodeInput) =>
  need<{ updated: boolean }>(api.emergence.nodes.update(e(nodeId)), { method: 'PUT', body });

// ── 生成 ──

/** 同一次点击（含断网后的重试）用同一个 clientRequestId，不会跑两次 */
export const startEmergenceRunReal = (treeId: string, input: StartEmergenceRunInput, clientRequestId: string) =>
  need<{ run: EmergenceRun | null; treeId: string; probeId?: string }>(api.emergence.trees.runs(e(treeId)), {
    method: 'POST', body: { ...input, clientRequestId }, headers: { 'Idempotency-Key': clientRequestId },
  });

export const cancelEmergenceRunReal = (runId: string) =>
  need<{ cancelled: boolean }>(api.emergence.runs.cancel(e(runId)), { method: 'POST', body: {} });

/**
 * 看着一次生成写完。断了就重连，重连上拿到的是当前的完整样子，不用补历史。
 * 返回时这次生成已经结束，或者调用方不看了。
 */
export async function watchEmergenceRunReal(runId: string, onSnapshot: (run: EmergenceRun) => void, signal: AbortSignal): Promise<void> {
  let ended = false;
  for (let wait = 800; !ended && !signal.aborted; wait = Math.min(wait * 1.6, 8000)) {
    const result = await connectSse({
      url: api.emergence.runs.stream(e(runId)),
      signal,
      onEvent: (event) => {
        if (!event.data) return;
        if (event.event === 'snapshot') { wait = 800; onSnapshot(JSON.parse(event.data) as EmergenceRun); }
        if (event.event === 'done' || event.event === 'error') ended = true;
      },
    });
    if (ended || signal.aborted || result.errorCode === 'UNAUTHORIZED' || result.errorCode === 'AUTH_SESSION_CHANGED') return;
    await new Promise<void>((resolve) => window.setTimeout(resolve, wait));
  }
}

// ── 论点和追问 ──

export const getEmergenceSampleReal = () => need<EmergenceSample>(api.emergence.sample());

export const listEmergenceLensesReal = () => need<EmergenceLensList>(api.emergence.lenses.list());

export const addEmergenceLensesReal = (items: Omit<EmergenceLens, 'id' | 'own' | 'kinds' | 'kindsGuessed'>[]) =>
  need<EmergenceLensList>(api.emergence.lenses.list(), { method: 'POST', body: { items } });

export const removeEmergenceDeckReal = (deck: string) =>
  need<EmergenceLensList>(api.emergence.lenses.removeDeck(), { method: 'POST', body: { deck } });

/** 改一张自己的牌属于哪几类推演 */
export const setEmergenceLensKindsReal = (lensId: string, kinds: EmergenceLensKind[]) =>
  need<EmergenceLensList>(api.emergence.lenses.kinds(e(lensId)), { method: 'POST', body: { kinds } });

/** 换一份置顶：传整份，按先后 */
export const pinEmergenceLensesReal = (lensIds: string[]) =>
  need<EmergenceLensList>(api.emergence.lenses.pins(), { method: 'POST', body: { lensIds } });

/** firm 补上（以后都带着），grow 拆出来单独想，drop 不算问题 */
export const settleEmergenceProbeReal = (probeId: string, how: 'firm' | 'grow' | 'drop') =>
  need<{ settled: boolean; nodeId?: string }>(api.emergence.probes.settle(e(probeId)), { method: 'POST', body: { how } });

// ── 作品 ──

export const makeEmergenceWorkReal = (nodeId: string, kind: EmergenceWorkKind) =>
  need<{ work: EmergenceWork }>(api.emergence.nodes.works(e(nodeId)), { method: 'POST', body: { kind } });

export const getEmergenceHandoffReal = (workId: string) =>
  need<EmergenceHandoff>(api.emergence.works.detail(e(workId)));

/** 这张网页是不是从涌现来的。不是就返回 null */
export const getEmergenceHandoffBySiteReal = (siteId: string) =>
  apiRequest<EmergenceHandoff | null>(api.emergence.works.bySite(e(siteId)));

export const changeEmergenceStoreReal = (workId: string, storeId: string) =>
  need<EmergenceHandoff>(api.emergence.works.store(e(workId)), { method: 'PUT', body: { storeId } });

/** 这篇条目是不是从涌现存下来的。不是就返回 null */
export const getEmergenceHandoffByEntryReal = (entryId: string) =>
  apiRequest<EmergenceHandoff | null>(api.emergence.works.byEntry(e(entryId)));

/** 试一次：写一件的结果，null 是还没试。finding 是试出来怎样或答案，不带就是没改 */
export const markEmergenceTrialReal = (workId: string, rowId: string, held: boolean | null, finding?: string) =>
  need<{ work: EmergenceWork }>(api.emergence.works.trial(e(workId)), { method: 'PUT', body: { rowId, held, finding } });

/** 试一次：结果写回方向 */
export const settleEmergenceTrialReal = (workId: string) =>
  need<{ work: EmergenceWork }>(api.emergence.works.settleTrial(e(workId)), { method: 'POST' });

/** 方案现在的全文。带上填好的文档头，只排不存 */
export const getEmergencePlanReal = (workId: string, head: ReviewPlanHead) =>
  need<{ markdown: string }>(api.emergence.works.plan(e(workId)), { method: 'POST', body: head });
