import { createHash } from 'node:crypto';

type Retirement = {
  extraProfiles?: { id?: string }[];
  retiredExtraCount?: number;
  retiredExtraDigest?: string;
};

// Retired declarations stay at the end of the existing array. The checkpoint
// is constant-size. A changed order may never silently reactivate a service.
export function retirementDigest(ids: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex');
}

export function retiredExtraIds(branch: Retirement | undefined): string[] {
  if (!branch || (branch.retiredExtraCount === undefined && branch.retiredExtraDigest === undefined)) return [];
  const n = branch.retiredExtraCount ?? 0;
  const rows = branch.extraProfiles || [];
  if (!Number.isSafeInteger(n) || n < 1 || n > rows.length) throw new Error('分支退役数量与声明不一致');
  const ids = rows.slice(-n).map(p => p.id || '');
  if (ids.some(id => !id) || branch.retiredExtraDigest !== retirementDigest(ids)) {
    throw new Error('分支退役标识与保留声明不一致');
  }
  return ids;
}
