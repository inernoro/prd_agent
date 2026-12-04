import { apiRequest } from '@/services/real/apiClient';
import { api } from '@/services/api';
import { connectSse } from '@/lib/useSseStream';
import type {
  CreateEmergenceTreeContract,
  EmergenceDetail,
  EmergenceHandoff,
  EmergenceLens,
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

export const createEmergenceTreeReal: CreateEmergenceTreeContract = (input) =>
  apiRequest(api.emergence.trees.create(), { method: 'POST', body: input });

export const listEmergenceTreesReal = (page = 1, pageSize = 20) =>
  apiRequest<{ items: EmergenceTreeSummary[]; total: number }>(`${api.emergence.trees.list()}?page=${page}&pageSize=${pageSize}`);

export const getEmergenceTreeReal = (treeId: string) =>
  apiRequest<EmergenceDetail>(api.emergence.trees.detail(e(treeId)));

export const updateEmergenceTreeReal = (treeId: string, body: UpdateEmergenceTreeInput) =>
  apiRequest<{ updated: boolean }>(api.emergence.trees.detail(e(treeId)), { method: 'PUT', body });

export const deleteEmergenceTreeReal = (treeId: string) =>
  apiRequest<{ deleted: boolean }>(api.emergence.trees.detail(e(treeId)), { method: 'DELETE' });

// ── 材料 ──

export const addEmergenceMaterialsReal = (treeId: string, entryIds: string[]) =>
  apiRequest<{ skipped: string[] }>(api.emergence.trees.materials(e(treeId)), { method: 'POST', body: { entryIds } });

export const addEmergenceUploadReal = (treeId: string, title: string, text: string) =>
  apiRequest<{ added: boolean }>(api.emergence.trees.uploads(e(treeId)), { method: 'POST', body: { title, text } });

export const removeEmergenceMaterialReal = (treeId: string, materialId: string) =>
  apiRequest<{ removed: boolean }>(api.emergence.trees.material(e(treeId), e(materialId)), { method: 'DELETE' });

export const readEmergenceMaterialReal = (treeId: string, materialId: string) =>
  apiRequest<EmergenceMaterialText>(api.emergence.trees.material(e(treeId), e(materialId)));

// ── 方向 ──

export const updateEmergenceNodeReal = (nodeId: string, body: UpdateEmergenceNodeInput) =>
  apiRequest<{ updated: boolean }>(api.emergence.nodes.update(e(nodeId)), { method: 'PUT', body });

export const deleteEmergenceNodeReal = (nodeId: string) =>
  apiRequest<{ deletedCount: number }>(api.emergence.nodes.delete(e(nodeId)), { method: 'DELETE' });

// ── 生成 ──

/** 同一次点击（含断网后的重试）用同一个 clientRequestId，不会跑两次 */
export const startEmergenceRunReal = (treeId: string, input: StartEmergenceRunInput, clientRequestId: string) =>
  apiRequest<{ run: EmergenceRun | null; treeId: string; probeId?: string }>(api.emergence.trees.runs(e(treeId)), {
    method: 'POST', body: { ...input, clientRequestId }, headers: { 'Idempotency-Key': clientRequestId },
  });

export const getEmergenceRunReal = (runId: string) =>
  apiRequest<{ run: EmergenceRun }>(api.emergence.runs.detail(e(runId)));

export const cancelEmergenceRunReal = (runId: string) =>
  apiRequest<{ cancelled: boolean }>(api.emergence.runs.cancel(e(runId)), { method: 'POST', body: {} });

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

export const listEmergenceLensesReal = () => apiRequest<{ items: EmergenceLens[] }>(api.emergence.lenses.list());

export const addEmergenceLensesReal = (items: Omit<EmergenceLens, 'id' | 'own'>[]) =>
  apiRequest<{ items: EmergenceLens[] }>(api.emergence.lenses.list(), { method: 'POST', body: { items } });

export const removeEmergenceDeckReal = (deck: string) =>
  apiRequest<{ items: EmergenceLens[] }>(api.emergence.lenses.removeDeck(), { method: 'POST', body: { deck } });

/** firm 加固，grow 单独做一条，drop 不算问题 */
export const settleEmergenceProbeReal = (probeId: string, how: 'firm' | 'grow' | 'drop') =>
  apiRequest<{ settled: boolean; nodeId?: string }>(api.emergence.probes.settle(e(probeId)), { method: 'POST', body: { how } });

// ── 作品 ──

export const makeEmergenceWorkReal = (nodeId: string, kind: EmergenceWorkKind) =>
  apiRequest<{ work: EmergenceWork }>(api.emergence.nodes.works(e(nodeId)), { method: 'POST', body: { kind } });

export const getEmergenceHandoffReal = (workId: string) =>
  apiRequest<EmergenceHandoff>(api.emergence.works.detail(e(workId)));

/** 这张网页是不是从涌现来的。不是就返回 null */
export const getEmergenceHandoffBySiteReal = (siteId: string) =>
  apiRequest<EmergenceHandoff | null>(api.emergence.works.bySite(e(siteId)));

export const changeEmergenceStoreReal = (workId: string, storeId: string) =>
  apiRequest<EmergenceHandoff>(api.emergence.works.store(e(workId)), { method: 'PUT', body: { storeId } });

/** 这篇条目是不是从涌现存下来的。不是就返回 null */
export const getEmergenceHandoffByEntryReal = (entryId: string) =>
  apiRequest<EmergenceHandoff | null>(api.emergence.works.byEntry(e(entryId)));

/** 试一次：写一件的结果，null 是还没试 */
export const markEmergenceTrialReal = (workId: string, rowId: string, held: boolean | null) =>
  apiRequest<{ work: EmergenceWork }>(api.emergence.works.trial(e(workId)), { method: 'PUT', body: { rowId, held } });

/** 试一次：结果写回方向 */
export const settleEmergenceTrialReal = (workId: string) =>
  apiRequest<{ work: EmergenceWork }>(api.emergence.works.settleTrial(e(workId)), { method: 'POST' });

/** 方案现在的全文 */
export const getEmergencePlanReal = (workId: string) =>
  apiRequest<{ markdown: string }>(api.emergence.works.plan(e(workId)));
