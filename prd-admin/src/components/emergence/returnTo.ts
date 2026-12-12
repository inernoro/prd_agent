import type { EmergenceWork } from '@/services/contracts/emergence';

/**
 * 从涌现的一条方向出去做网页、短片，做完关掉要回到那条方向，不停在接手页面的列表上。
 * 只认这个标签页里刚从涌现出去的那一件：从别处打开同一件作品，照旧回别处。
 * 存 sessionStorage：只在这个标签页有效，刷新接手页面也还记得从哪来。
 */
const KEY = 'emergence-return';

export const emergenceDirectionPath = (work: Pick<EmergenceWork, 'treeId' | 'nodeId'>) =>
  `/emergence?tree=${encodeURIComponent(work.treeId)}&node=${encodeURIComponent(work.nodeId)}`;

export function leaveEmergence(work: Pick<EmergenceWork, 'id' | 'treeId' | 'nodeId'>) {
  try { sessionStorage.setItem(KEY, JSON.stringify({ workId: work.id, path: emergenceDirectionPath(work) })); } catch { /* 存不下就照旧，不影响打开 */ }
}

/** 这件作品是从涌现出来的，就给回去的地址 */
export function emergenceReturn(workId?: string | null): string | undefined {
  if (!workId) return undefined;
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as { workId?: string; path?: string } | null;
    return saved?.workId === workId && saved.path?.startsWith('/emergence?') ? saved.path : undefined;
  } catch { return undefined; }
}

export function clearEmergenceReturn() {
  try { sessionStorage.removeItem(KEY); } catch { /* 无事可做 */ }
}
