/** Fixed instance probe. Never return the full serverStatus (host, topology, process details). */
export const mongoMemoryScript = [
  'const status = db.adminCommand({serverStatus: 1});',
  'const cache = status.wiredTiger?.cache;',
  // mongosh keeps BSON Long counters as objects. Normalize them before JSON loses their numeric type.
  'const metric = v => typeof v === "number" ? v : (v?._bsontype === "Long" ? v.toNumber() : null);',
  'JSON.stringify({',
  'residentMiB: metric(status.mem?.resident),',
  'usedBytes: metric(cache?.["bytes currently in the cache"]),',
  'maxBytes: metric(cache?.["maximum bytes configured"]),',
  'dirtyBytes: metric(cache?.["tracked dirty bytes in the cache"]),',
  'pagesRead: metric(cache?.["pages read into cache"]),',
  'pagesWritten: metric(cache?.["pages written from cache"])',
  '})',
].join(' ');

export function mongoMemorySample(input: unknown) {
  const values = input as Record<string, unknown> | undefined;
  const metric = (key: string) => {
    const n = values?.[key];
    return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
  };
  const rssMiB = metric('residentMiB');
  const wiredTiger = {
    usedBytes: metric('usedBytes'), maxBytes: metric('maxBytes'), dirtyBytes: metric('dirtyBytes'),
    pagesRead: metric('pagesRead'), pagesWritten: metric('pagesWritten'),
  };
  if (rssMiB === null && Object.values(wiredTiger).every(n => n === null)) return null;
  return {
    scope: 'instance', sampledAt: new Date().toISOString(), rssMiB, rssSource: 'serverStatus.mem.resident',
    wiredTiger, partial: rssMiB === null || Object.values(wiredTiger).some(n => n === null),
  };
}

// Page size is still bounded. Probe one extra row in mongosh, never expose it as part of the page.
export function mongoOffset(value: unknown): number {
  const offset = typeof value === 'string' && /^\d{1,6}$/.test(value) ? Number(value) : value;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 100_000) {
    throw new Error('MongoDB 翻页起点必须为 0 至 100000 的整数，请缩小查询范围。');
  }
  return offset;
}

export function mongoPageScript(cursor: string, limit: number, offset: number) {
  return `const rows = (${cursor}).skip(${offset}).limit(${limit + 1}).toArray(); ` +
    `JSON.stringify({documents: rows.slice(0, ${limit}), hasMore: rows.length > ${limit}})`;
}

export function mongoPage(data: unknown, limit: number, offset: number) {
  const page = data as { documents?: unknown[]; hasMore?: boolean };
  if (!Array.isArray(page?.documents) || typeof page.hasMore !== 'boolean') {
    throw new Error('MongoDB 未返回有效分页结果，请重试。');
  }
  const hasMore = page.hasMore && page.documents.length === limit;
  const capped = hasMore && offset + limit > 100_000;
  return { documents: page.documents.slice(0, limit), offset, limit, hasMore, capped,
    nextOffset: hasMore && !capped ? offset + limit : null };
}
