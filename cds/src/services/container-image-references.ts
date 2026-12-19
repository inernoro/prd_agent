/** Docker explicitly reported that this inspected container no longer exists. */
export class MissingInventoryContainer extends Error {
  constructor(readonly id: string) {
    super('容器身份查询失败，清单未确认，保留本轮镜像');
  }
}

/** Resolve every running/stopped container's native image ID to all aliases.
 * Query failure or a changing inventory is unknown, never an empty reference set.
 */
export async function containerImageReferences(read: (args: string[], timeoutMs: number) => Promise<string>): Promise<string[]> {
  const deadline = Date.now() + 30000;
  const query = async (args: string[]) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('容器引用盘点超过时限');
    const value = await read(args, remaining);
    if (Date.now() >= deadline) throw new Error('容器引用盘点超过时限');
    return value;
  };
  const inventory = async () => [...new Set((await query(['ps', '-aq', '--no-trunc'])).trim().split(/\s+/).filter(Boolean))].sort();
  // A disappearing short-lived container can invalidate a whole inspect batch.
  // Reuse only the new ID list. Rebuild all aliases from scratch, once, under
  // the same deadline. A second change or any ambiguous read still fails closed.
  let ids = await inventory();
  for (let pass = 0; pass < 2; pass++) {
    let refs: string[];
    try {
      refs = await inspectReferences(ids, query);
    } catch (error) {
      if (pass || !(error instanceof MissingInventoryContainer) || !ids.includes(error.id)) throw error;
      const next = await inventory();
      if (next.includes(error.id)) throw error;
      ids = next;
      continue;
    }
    const next = await inventory();
    if (next.join('\n') === ids.join('\n')) return refs;
    ids = next;
  }
  throw new Error('容器清单发生变化，保留本轮镜像');
}

function parse(value: string): Array<{ Id: string; Image: string; RepoTags: string[] | null }> {
  try {
    const rows = value.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    if (rows.some(row => typeof row?.Id !== 'string' || !row.Id)) throw new Error();
    return rows;
  } catch {
    // A JSON parser error can include part of the original daemon response.
    throw new Error('容器引用盘点返回无效数据，保留本轮镜像');
  }
}

async function inspectReferences(ids: string[], query: (args: string[]) => Promise<string>): Promise<string[]> {
  if (ids.length > 5000) throw new Error('容器引用盘点超过预算，保留镜像');
  const references = new Set<string>();
  const imageIds = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = ids.slice(offset, offset + 100);
    // Project only identity fields: container Env/command credentials never cross this boundary.
    const rows = parse(await query(['container', 'inspect', '--format', '{"Id":{{json .Id}},"Image":{{json .Image}}}', ...batch]));
    if (!Array.isArray(rows) || rows.length !== batch.length
      || rows.map(row => row.Id).sort().join('\n') !== batch.join('\n')) throw new Error('容器引用盘点不完整');
    for (const row of rows) {
      if (typeof row.Image !== 'string' || !row.Image) throw new Error('容器镜像身份未知');
      imageIds.add(row.Image); references.add(row.Image);
    }
  }
  const nativeIds = [...imageIds];
  for (let offset = 0; offset < nativeIds.length; offset += 100) {
    const batch = nativeIds.slice(offset, offset + 100).sort();
    const rows = parse(await query(['image', 'inspect', '--format', '{"Id":{{json .Id}},"RepoTags":{{json .RepoTags}}}', ...batch]));
    if (!Array.isArray(rows) || rows.length !== batch.length
      || rows.map(row => row.Id).sort().join('\n') !== batch.join('\n')) throw new Error('镜像别名盘点不完整');
    // Aliases are resolved from the native ID. A digest-only Config.Image must not
    // unnecessarily protect every other version in the repository.
    for (const row of rows) {
      if (row.RepoTags === null) continue; // Docker returns null for an untagged image.
      if (!Array.isArray(row.RepoTags) || row.RepoTags.some(ref => typeof ref !== 'string' || !ref)) {
        throw new Error('镜像别名盘点不完整');
      }
      for (const ref of row.RepoTags) references.add(ref);
    }
  }
  return [...references];
}
