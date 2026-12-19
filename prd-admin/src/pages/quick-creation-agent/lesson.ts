import type { QcAttachment } from './types';

export function lessonEntries(items: QcAttachment[]) {
  if (items.length === 0 || items.length > 3) return null;
  const result = [];
  const seen = new Set<string>();
  for (const item of items) {
    const source = item.knowledge;
    if (item.status !== 'ready' || item.kind !== 'kb' || !source?.storeId || !source.entryId
      || seen.has(source.entryId)) return null;
    result.push({ attachmentId: item.id, storeId: source.storeId, entryId: source.entryId });
    seen.add(source.entryId);
  }
  return result;
}
