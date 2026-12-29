import fs from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { timeMainThreadSection } from './main-thread-diagnostics.js';

/** 只认本进程上次成功提交的文件。目录被切换、文件被清除或改写时沿用完整保存。 */
export async function historyFileMatches(target: string, saved: BigIntStats): Promise<boolean> {
  const current = await fs.lstat(target, { bigint: true }).catch(() => undefined);
  return !!current && current.isFile() && current.ino === saved.ino && current.dev === saved.dev
    && current.size === saved.size && current.mtimeNs === saved.mtimeNs;
}

/** 保持原v1文件；逐目标序列化，异步写盘，避免整份历史同步复制和拼接。 */
export async function writeUptimeHistory<T>(
  target: string, savedAt: number, records: ReadonlyArray<T>,
  encode: (record: T, first: boolean) => Buffer[],
): Promise<BigIntStats | undefined> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp.${process.pid}.${randomUUID()}`;
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  let owned = false, committed = false;
  try {
    handle = await fs.open(tmp, 'wx', 0o600); owned = true;
    await handle.writeFile(`{"version":1,"savedAt":${JSON.stringify(savedAt)},"targets":[`);
    let index = 0;
    while (index < records.length) {
      const chunk = timeMainThreadSection('uptime.persist', () => {
        const started = performance.now();
        const parts: Buffer[] = [];
        let bytes = 0;
        const first = index;
        while (index < records.length && index - first < 16) {
          for (const part of encode(records[index], index === 0)) {
            parts.push(part); bytes += part.byteLength;
          }
          index++;
          if (performance.now() - started >= 8 || bytes >= 256 * 1024) break;
        }
        return parts;
      }, parts => parts.reduce((n, p) => n + p.byteLength, 0));
      let offset = 0;
      while (offset < chunk.length) {
        let { bytesWritten } = await handle.writev(chunk.slice(offset));
        if (!bytesWritten) throw new Error('存活历史写入未前进');
        while (offset < chunk.length && bytesWritten >= chunk[offset].length) {
          bytesWritten -= chunk[offset++].length;
        }
        if (bytesWritten > 0) chunk[offset] = chunk[offset].subarray(bytesWritten);
      }
      await yieldToLoop();
    }
    await handle.writeFile(']}');
    await handle.sync();
    // 从已同步的句柄取得身份，避免 rename 后查询命中别的文件。取不到不影响提交。
    const saved = await handle.stat({ bigint: true }).catch(() => undefined);
    await handle.close(); handle = undefined;
    await fs.rename(tmp, target); committed = true;
    return saved;
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (owned && !committed) await fs.unlink(tmp).catch(() => {});
  }
}
