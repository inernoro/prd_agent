import type { EnvChangeLogEntry } from '../types.js';

/**
 * 变更留痕与项目配置存放在同一份 MongoDB 文档里，而单份文档上限为 16 MiB。
 * 留痕一旦撑满，项目的任何保存都会失败，包括部署受理，所以只允许它占用一半。
 */
export const ENV_AUDIT_MAX_BYTES = 8 * 1024 * 1024;

const rowBytes = (row: EnvChangeLogEntry) => Buffer.byteLength(JSON.stringify(row)) + 1;

/** 整体替换会重新提交全部键，其中没变化的键不构成变更。单键写入仍保留用户的明确动作。 */
function dropUnchangedFacts(row: EnvChangeLogEntry): EnvChangeLogEntry {
  if (row.op !== 'bulk-replace' || !row.facts?.some(fact => fact.disposition === 'unchanged')) return row;
  return { ...row, facts: row.facts.filter(fact => fact.disposition !== 'unchanged') };
}

/**
 * 收敛留痕体积：先去掉整体替换里没变化的键，仍超限时从最旧的记录开始移除。
 * 移除时多让出四分之一空间，避免之后每次写入都触发清理。最新一条始终保留。
 * 无需收敛时返回原数组，调用方据此判断是否要保存。
 */
export function compactEnvironmentAudit(entries: EnvChangeLogEntry[], maxBytes = ENV_AUDIT_MAX_BYTES):
  { entries: EnvChangeLogEntry[]; removed: number } {
  const slim = entries.map(dropUnchangedFacts);
  const changed = slim.some((row, index) => row !== entries[index]);
  const sizes = slim.map(rowBytes);
  let total = sizes.reduce((sum, size) => sum + size, 0);
  let removed = 0;
  if (total > maxBytes) {
    const target = maxBytes * 0.75;
    while (total > target && removed < slim.length - 1) total -= sizes[removed++]!;
  }
  return { entries: removed ? slim.slice(removed) : changed ? slim : entries, removed };
}
